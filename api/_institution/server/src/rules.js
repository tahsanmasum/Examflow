'use strict';
/* Who may read and write what on the institution server.

   These mirror ExamFlow's Firestore security rules (firestore.rules), so the
   app behaves the same as on the cloud, and add the institutional checks:

   · Teacher allowlist: creating, listing, editing and deleting exams, and
     grading, need a signed-in account whose email is on the institution's
     approved teacher list. A teacher ID on its own grants nothing.
   · Licence: creating a new exam, or changing an existing exam's questions,
     settings or schedule (which includes publishing and reopening), needs an
     Active or Expiring Soon licence. Ending an exam early, moving it to the
     trash and restoring it stay possible, and so do student attempts, grading,
     results and exports. Nothing is ever deleted because a licence lapsed.
   · Tighter than the cloud: attempts can only be listed by exam token or
     switch code (never the whole table) unless you are the institution admin,
     and a new attempt must point at an exam that exists. */

const { BY_KEY, examNeeds } = require('./features-core');
const G = require('./grade');
const { SID_RE } = require('./attempt-core');
const MAX_DOC = 1048576; // same 1 MiB limit as Firestore, so the app's own size checks still fit
const ID_RE = /^[^/\u0000-\u001f]{1,300}$/;
const FIELD_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const COLLECTIONS = new Set(['exams', 'examKeys', 'sessions', 'teachers', 'feedback', 'meta', 'camShots', 'examLive']);
// v48: fields only the server (grading) or the exam's teacher may write on an attempt. A student's
// browser that sends them (an old or doctored page) has them silently dropped.
const GRADE_FIELDS = ['score', 'pct', 'scoreSource', 'graded', 'gradedAt', 'writtenMarks', 'mcqScore', 'review', 'otp'];
// v48: fields a student can never change once the attempt exists.
const FIXED_FIELDS = ['examToken', 'teacherUid', 'otpHash', 'switchCode', 'studentId', 'id'];
// v49.2: only these camera snapshot images are stored (plain base64 pictures: nothing that can break out of an <img>)
const IMG_RE = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;
const MAX_SHOTS = 60;                                         // separate snapshot documents per attempt
const validShot = x => isObj(x) && typeof x.img === 'string' && x.img.length <= 60000 && IMG_RE.test(x.img);
const FEEDBACK_FIELDS = new Set(['name', 'institute', 'type', 'message', 'teacherEmail', 'createdAt', 'at']);
// Exam fields that may change while the licence is not active (ending early, trash, restore).
const MGMT_FIELDS = new Set(['_trashed', '_trashedAt', 'endTime', 'reopened', 'savedAt', 'updatedAt']);

class Denied extends Error { constructor(msg, code = 403, reason) { super(msg); this.status = code; this.reason = reason || 'denied'; } }
const deny = (msg, code, reason) => { throw new Denied(msg, code, reason); };

const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
const str = (v, max) => typeof v === 'string' && v.length <= max;

/** Firestore-style merge: nested maps merge, everything else replaces. Applies special values. */
function mergeDoc(base, patch, merge) {
  const out = merge && isObj(base) ? { ...base } : {};
  for (const [k, v] of Object.entries(patch || {})) {
    if (isObj(v) && v.__ef === 'inc') out[k] = (typeof out[k] === 'number' ? out[k] : 0) + Number(v.by || 0);
    else if (isObj(v) && v.__ef === 'ts') out[k] = Date.now();
    else if (isObj(v) && v.__ef === 'del') delete out[k];
    else if (merge && isObj(v) && isObj(out[k])) out[k] = mergeDoc(out[k], v, true);
    else out[k] = resolveSpecial(v);
  }
  return out;
}
function resolveSpecial(v) {
  if (Array.isArray(v)) return v.map(resolveSpecial);
  if (isObj(v)) {
    if (v.__ef === 'ts') return Date.now();
    if (v.__ef === 'inc') return Number(v.by || 0);
    const o = {}; for (const [k, x] of Object.entries(v)) o[k] = resolveSpecial(x); return o;
  }
  return v;
}
function changedFields(a, b) {
  const keys = new Set([...Object.keys(a || {}), ...Object.keys(b || {})]); const out = [];
  for (const k of keys) if (JSON.stringify(a ? a[k] : undefined) !== JSON.stringify(b ? b[k] : undefined)) out.push(k);
  return out;
}

class Rules {
  constructor({ db, config, auth, licence, sync }) { this.db = db; this.config = config; this.auth = auth; this.licence = licence; this.sync = sync; }
  /* v47: features and limits GHUM set for this institution (its package, overrides and kill switches). */
  needFeatures(next, prev) {
    if (!this.sync) return;
    const on = this.sync.features(); const had = new Set(prev ? examNeeds(prev) : []);
    for (const k of examNeeds(next)) if (!had.has(k) && on[k] === false) {
      const f = BY_KEY[k]; deny(`${f ? f.name : k} ${f && /s$/.test(f.name) ? 'are' : 'is'} not available at this institution (set by GHUM in its ExamFlow package or switched off). Ask your exam office.`, 403, 'feature_off');
    }
  }
  needActiveSlot(id) {
    if (!this.sync) return;
    const max = this.sync.limits().maxActiveExams; if (!max) return;
    const now = Date.now();
    const n = this.db.query('exams', [], 100000).filter(d => d.id !== id && !d.data._trashed && !d.data._draft && (Number(d.data.endTime) > now || d.data.reopened === true)).length;
    if (n >= max) deny(`This institution's ExamFlow package allows ${max} open or upcoming exams at a time, and ${n} are open or scheduled. End or delete one first, or ask your exam office.`, 403, 'limit_active_exams');
  }

  ctx(user) {
    const email = user ? user.email : null;
    const entry = email ? this.auth.allowEntry(email) : null;
    return { user, uid: user ? user.uid : null, email, admin: !!(email && this.config.admins.includes(email)), teacher: entry, teacherId: entry ? entry.teacher_id : null };
  }
  needTeacher(c, what) {
    if (!c.user) deny('Sign in first.', 401, 'unauthenticated');
    if (!c.teacher) deny(`Your account (${c.email}) is not on this institution's approved teacher list, so you can't ${what}. Ask your exam office to add your teacher ID.`, 403, 'not_allowlisted');
  }
  async needLicence(what) {
    const st = await this.licence.fresh();
    if (!st.canCreateExams) deny(`The institution's ExamFlow licence is ${st.status}, so you can't ${what} right now. Existing exams, grading and results still work. ${st.message || ''}`.trim(), 403, 'licence_' + String(st.status).toLowerCase().replace(/\s+/g, '_'));
    return st;
  }
  checkIds(col, id) {
    if (!COLLECTIONS.has(col)) deny('Unknown collection.', 403, 'collection');
    if (id !== undefined && !ID_RE.test(String(id))) deny('Invalid document id.', 400, 'bad_id');
  }

  // ── reads ──
  async get(c, col, id) {
    this.checkIds(col, id);
    if (col === 'exams' || col === 'sessions' || col === 'meta' || col === 'examKeys' || col === 'camShots' || col === 'examLive') return;  // decided per document in view()
    if (col === 'teachers') { if (c.uid === id || c.admin) return; deny('You can only read your own profile.'); }
    if (col === 'feedback') { if (c.admin) return; deny('Only the institution admin can read feedback.'); }
  }
  /** v48: what the caller may see of one document (null = not found). Throws when they may not read it. */
  view(c, col, id, doc) {
    if (!doc) { if (col === 'examKeys' && !c.admin && !c.teacher) deny('Only the exam\'s teacher can read its answer key.', 403, 'not_owner'); return null; }
    if (col === 'examKeys') { if (c.admin || (c.teacher && doc.teacherUid === c.uid)) return doc; deny('Only the exam\'s teacher can read its answer key.', 403, 'not_owner'); }
    if (col === 'camShots') { if (c.admin || (c.teacher && doc.teacherUid === c.uid)) return doc; deny('Only the exam\'s teacher can see camera snapshots.', 403, 'not_owner'); }
    if (col === 'exams') {
      if (c.admin || (c.user && doc.teacherUid === c.uid)) return doc;
      const o = { ...doc };                                  // students: never the answer key (exams saved by older browsers)
      if (Array.isArray(o.questions)) o.questions = G.splitKeys(o.questions).questions;
      return o;
    }
    if (col === 'sessions') {
      if (SID_RE.test(id)) return doc;                        // unguessable attempt ID: its holder may read it
      if (c.admin || (c.user && doc.teacherUid && doc.teacherUid === c.uid)) return doc;
      const exam = doc.examToken ? this.db.getDoc('exams', doc.examToken) : null;
      if (c.user && exam && exam.teacherUid === c.uid) return doc;
      deny('Older attempts can only be opened by their teacher.', 403, 'legacy_session');
    }
    return doc;
  }
  async query(c, col, where) {
    this.checkIds(col);
    for (const w of where) {
      if (!Array.isArray(w) || w.length !== 3 || w[1] !== '==' || !FIELD_RE.test(w[0])) deny('Only equality filters on simple fields are supported.', 400, 'bad_query');
      if (!['string', 'number', 'boolean'].includes(typeof w[2]) && w[2] !== null) deny('Invalid filter value.', 400, 'bad_query');
    }
    const eq = f => { const w = where.find(x => x[0] === f); return w ? w[2] : undefined; };
    if (c.admin) return;
    if (col === 'exams') {
      if (!c.user) deny('Sign in first.', 401, 'unauthenticated');
      if (eq('teacherUid') !== undefined && eq('teacherUid') === c.uid) { this.needTeacher(c, 'open your exams'); return; }
      deny('Exams can only be listed by their own teacher.', 403, 'exam_list');
    }
    if (col === 'sessions' || col === 'examKeys' || col === 'camShots') {
      // v48: a teacher lists their own attempts / keys; students use /api/attempt instead (no listing).
      if (c.user && eq('teacherUid') !== undefined && eq('teacherUid') === c.uid) { this.needTeacher(c, 'see attempts'); return; }
      deny(col === 'sessions' ? 'Attempts can only be listed by their own teacher.' : 'Only the exam\'s teacher can read its answer key.', 403, col === 'sessions' ? 'session_list' : 'not_owner');
    }
    if (col === 'meta') return;
    deny('Only the institution admin can list this.', 403, 'admin_only');
  }

  // ── writes ── returns the document to store (null to delete)
  async write(c, col, id, op, data, merge) {
    this.checkIds(col, id);
    if (op !== 'delete' && !isObj(data)) deny('Document data must be an object.', 400, 'bad_data');
    if (op !== 'delete') for (const k of Object.keys(data)) if (!FIELD_RE.test(k)) deny('Invalid field name: ' + k, 400, 'bad_field');
    const existing = this.db.getDoc(col, id);
    const next = op === 'delete' ? null : mergeDoc(existing, data, merge && !!existing);
    if (next && Buffer.byteLength(JSON.stringify(next)) > MAX_DOC) deny('This document is larger than 1 MB. Use fewer or smaller pictures.', 413, 'too_large');
    const fn = this['w_' + col]; const r = await fn.call(this, c, id, op, existing, next, { patch: data, merge: !!merge });
    return r === undefined ? next : r;
  }
  async w_exams(c, id, op, ex, next) {
    if (op === 'delete') {
      if (!ex) return;
      if (c.admin) return;
      this.needTeacher(c, 'delete exams');
      if (ex.teacherUid !== c.uid) deny('You can only delete your own exams.', 403, 'not_owner');
      return;
    }
    if (!ex) {
      this.needTeacher(c, 'create exams');
      if (next.teacherUid !== c.uid) deny('A new exam must belong to you.', 403, 'owner_mismatch');
      // v48: a deleted exam's code can't be taken over while its attempts are still stored.
      if (this.db.query('sessions', [['examToken', '==', id]], 200).some(d => d.data.teacherUid && d.data.teacherUid !== c.uid)) deny('This exam code is still in use by another teacher\'s attempts. Create the exam again to get a new code.', 409, 'code_in_use');
      await this.needLicence('create new exams');
      this.needFeatures(next, null);
      if (!next._draft) this.needActiveSlot(id);
      return;
    }
    if (!c.admin) {
      this.needTeacher(c, 'change exams');
      if (ex.teacherUid !== c.uid || next.teacherUid !== c.uid) deny('You can only change your own exams.', 403, 'not_owner');
    }
    const changed = changedFields(ex, next);
    if (!changed.length) return;
    if (changed.every(k => MGMT_FIELDS.has(k)) && next.reopened !== true
        && !(changed.includes('endTime') && Number(next.endTime) > Math.max(Number(ex.endTime) || 0, Date.now() + 120000))) {
      return; // ending early / trash / restore never need a licence
    }
    await this.needLicence('edit, publish or reopen exams');
    this.needFeatures(next, ex);
    if ((ex._draft && !next._draft) || (next.reopened === true && ex.reopened !== true)) this.needActiveSlot(id);
  }
  async w_sessions(c, id, op, ex, next, w) {
    // v49.5: the same size limits as the cloud rules (attemptShapeOk / attemptTextOk)
    const shape = d => { const isMap = v => !!v && typeof v === 'object' && !Array.isArray(v);
      if (Object.keys(d).length > 100) return false;
      for (const k of ['answers', 'writtenAnswers']) if (d[k] !== undefined && !(isMap(d[k]) && Object.keys(d[k]).length <= 5000)) return false;
      if (d.violations !== undefined && !(Array.isArray(d.violations) && d.violations.length <= 3000)) return false;
      if (d.qSnapshot !== undefined && !(Array.isArray(d.qSnapshot) && d.qSnapshot.length <= 5000)) return false;
      const TEXT = { name: 200, studentId: 100, section: 200, dept: 200, session: 200, date: 40, course: 300 };
      for (const [k, max] of Object.entries(TEXT)) if (d[k] !== undefined && !(typeof d[k] === 'string' && d[k].length <= max)) { if (!ex || JSON.stringify(ex[k]) !== JSON.stringify(d[k])) return false; }
      return true; };
    if (op !== 'delete' && next && !(c.admin || (ex && c.user && c.teacher && (ex.teacherUid || '') === c.uid)) && !shape(next)) deny('This attempt is too large or has fields that are too long.', 400, 'too_large');
    const ownerUid = ex ? (ex.teacherUid || (this.db.getDoc('exams', ex.examToken) || {}).teacherUid) : null;
    const isOwner = !!(c.user && c.teacher && ownerUid && ownerUid === c.uid);
    if (op === 'delete') {
      if (!ex) return;
      if (c.admin || isOwner) return;
      deny('Only the exam\'s teacher or the institution admin can delete attempts.', 403, 'admin_only');
    }
    if (!ex) {
      // v48: a new attempt has an unguessable ID, its password only as a hash, no score of its own,
      // and belongs to the exam's teacher (stamped here, whatever the browser sent).
      if (!SID_RE.test(id)) deny('Attempt IDs must come from ExamFlow (reload the exam page).', 400, 'bad_session_id');
      if (!str(next.examToken, 64) || !next.examToken) deny('An attempt needs its exam token.', 400, 'bad_session');
      if (next.submitted === true) deny('A new attempt can\'t start as submitted.', 403, 'bad_session');
      const exam = this.db.getDoc('exams', next.examToken);
      if (!exam) deny('That exam does not exist on this server.', 404, 'no_exam');
      if (typeof next.otpHash !== 'string' || !/^[0-9a-f]{64}$/.test(next.otpHash)) deny('Reload the exam page and start again.', 400, 'bad_session');
      for (const f of GRADE_FIELDS) delete next[f];
      delete next.camShotN;
      if (next.camShots !== undefined) next.camShots = Array.isArray(next.camShots) ? next.camShots.filter(validShot).slice(-20) : [];
      next.teacherUid = exam.teacherUid || '';
      return next;
    }
    if (next.examToken !== ex.examToken) deny('An attempt can\'t move to another exam.', 403, 'bad_session');
    if (c.admin || isOwner) return;                          // the teacher grades; the admin can fix anything
    if (ex.submitted === true) deny('This attempt is submitted. Only its teacher can change it now.', 403, 'submitted');
    if (!w.merge) deny('An attempt can only be updated, not replaced.', 403, 'replace');
    for (const f of FIXED_FIELDS) if (JSON.stringify(next[f]) !== JSON.stringify(ex[f])) deny('That part of the attempt can\'t be changed.', 403, 'fixed_field');
    for (const f of GRADE_FIELDS.concat('camShotN')) { if (ex[f] === undefined) delete next[f]; else next[f] = ex[f]; }
    // v49.2: snapshots kept inside the attempt (older pages) must be plain pictures too
    if (next.camShots !== undefined && JSON.stringify(next.camShots) !== JSON.stringify(ex.camShots)) next.camShots = Array.isArray(next.camShots) ? next.camShots.filter(validShot).slice(-20) : [];
    return next;
  }
  /* v49: live announcements and extra time for one exam (examLive/{examToken}); anyone may read, only its teacher writes. */
  async w_examLive(c, id, op, ex, next) {
    const exam = this.db.getDoc('exams', id);
    if (!c.admin) { this.needTeacher(c, 'send live messages'); if (!exam || exam.teacherUid !== c.uid) deny('Only the exam\'s teacher can do this.', 403, 'not_owner'); }
    if (op === 'delete') return;
    if (Object.keys(next).some(k => !['msgs', 'extra', 'teacherUid', 'updatedAt'].includes(k))) deny('Invalid live update.', 400, 'bad_live');
    if (!Array.isArray(next.msgs || []) || (next.msgs || []).length > 30 || !Array.isArray(next.extra || []) || (next.extra || []).length > 20) deny('Invalid live update.', 400, 'bad_live');
    for (const m of next.msgs || []) if (!isObj(m) || !str(m.text || '', 500) || typeof m.id !== 'string') deny('Invalid live update.', 400, 'bad_live');
    for (const x of next.extra || []) if (!isObj(x) || !Number.isInteger(x.min) || x.min < 1 || x.min > 240 || typeof x.id !== 'string') deny('Invalid live update.', 400, 'bad_live');
    next.teacherUid = exam ? exam.teacherUid : (next.teacherUid || '');
    return next;
  }
  async w_camShots(c, id, op, ex, next) {
    if (op === 'delete') { if (!ex || c.admin) return; if (c.teacher && ex.teacherUid === c.uid) return; deny('Only the exam\'s teacher can delete snapshots.', 403, 'not_owner'); }
    if (ex) deny('Snapshots can\'t be changed.', 403, 'immutable');
    if (!SID_RE.test(String(next.sid || '')) || !new RegExp('^' + next.sid + '_[0-9]{1,16}$').test(id)) deny('Invalid snapshot.', 400, 'bad_shot');
    if (Object.keys(next).some(k => !['sid', 'examToken', 'teacherUid', 't', 'l', 's', 'img'].includes(k))) deny('Invalid snapshot.', 400, 'bad_shot');
    if (!validShot(next)) deny('Invalid snapshot.', 400, 'bad_shot');
    for (const k of ['l', 's']) if (next[k] !== undefined && !str(next[k], 80)) deny('Invalid snapshot.', 400, 'bad_shot');
    const sess = this.db.getDoc('sessions', next.sid);
    if (!sess || sess.submitted === true || sess.examToken !== next.examToken) deny('That attempt is closed.', 403, 'closed');
    // v49.2: at most MAX_SHOTS per attempt (the count lives on the attempt, where only the server changes it)
    const n = Number(sess.camShotN) || 0;
    if (n >= MAX_SHOTS) deny('This attempt already has the most snapshots it can keep.', 429, 'too_many_shots');
    this.db.putDoc('sessions', next.sid, { ...sess, camShotN: n + 1 });
    next.teacherUid = sess.teacherUid || '';
    return next;
  }
  async w_examKeys(c, id, op, ex, next) {
    if (op === 'delete') { if (!ex || c.admin) return; this.needTeacher(c, 'delete answer keys'); if (ex.teacherUid !== c.uid) deny('Only the exam\'s teacher can delete its answer key.', 403, 'not_owner'); return; }
    if (c.admin && ex) return;
    this.needTeacher(c, 'save answer keys');
    if (next.teacherUid !== c.uid || (ex && ex.teacherUid !== c.uid)) deny('Only the exam\'s teacher can save its answer key.', 403, 'not_owner');
    const exam = this.db.getDoc('exams', id);
    if (exam && exam.teacherUid !== c.uid) deny('Only the exam\'s teacher can save its answer key.', 403, 'not_owner');
    if (!Array.isArray(next.answerKey) || next.answerKey.length > 5000 || !next.answerKey.every(k => k === null || (Number.isInteger(k) && k >= 0 && k < 100))) deny('Invalid answer key.', 400, 'bad_key');
  }
  async w_teachers(c, id, op, ex, next) {
    if (op === 'delete') { if (c.admin) return; deny('Only the institution admin can delete profiles.', 403, 'admin_only'); }
    if (c.admin && ex) return;
    if (!c.user || c.uid !== id) deny('You can only change your own profile.', 403, 'not_owner');
    if (!ex) {
      if (!str(next.name || '', 120) || !str(next.email || '', 254)) deny('Name or email too long.', 400, 'bad_profile');
      if (next.email && String(next.email).toLowerCase() !== c.email) deny('Your profile email must be your sign-in email.', 403, 'bad_profile');
    }
  }
  async w_feedback(c, id, op, ex, next) {
    if (op === 'delete' || ex) { if (c.admin) return; deny('Only the institution admin can change feedback.', 403, 'admin_only'); }
    if (Object.keys(next).some(k => !FEEDBACK_FIELDS.has(k))) deny('Feedback has fields it should not have.', 400, 'bad_feedback');
    if (!str(next.name || '', 120) || !str(next.message || '', 5000) || !String(next.message || '').length || !str(next.type || 'other', 40) || !str(next.institute || '', 200)) deny('Feedback is incomplete or too long.', 400, 'bad_feedback');
  }
  async w_meta(c, id, op, ex, next) {
    if (id === 'stats' && op !== 'delete' && Object.keys(next).every(k => k === 'visits' || k === 'lastVisit')) return;
    if (c.admin) return;
    deny('Not allowed.', 403, 'admin_only');
  }
}

module.exports = { Rules, Denied, mergeDoc, changedFields, MGMT_FIELDS };
