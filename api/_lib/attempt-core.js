'use strict';
/* ExamFlow v48 — the student-attempt service (/api/attempt), shared by the cloud (Vercel + Firestore)
   and the institution server. It is the only way to:
     submit     grade a submitted attempt with the answer key (kept on the server)
     resume     continue an attempt on another device (switch code + one-time password)
     review     open one's own graded script (roll + one-time password)
     usedRolls  which class-list rolls have already started an exam (for the name drop-down)
     roll       whether one roll has already started an exam
     claim      (signed-in teacher, cloud) bring the teacher's pre-v48 data up to v48
   Students never list attempts themselves any more, so no one can read other students' attempts,
   passwords or scores. Passwords are stored only as a salted, stretched hash (otpHash).

   adapter: { getSession(id), findSessions(pairs, limit, fields?) → [{id,data}], updateSession(id, patch),
              getExam(token), getKeys(token) → [keys] | null, throttle(key, max, windowMs) → bool,
              optional: setKeys(token, doc), updateExam(token, patch), examsOf(uid) → [exam] }
   Same file in api/_lib/ (cloud) and api/_institution/server/src/ (institution server). */
const crypto = require('node:crypto');
const G = require('./grade');

const SID_RE = /^SX-[A-Z2-7]{26}$/;
const LEGACY_SID_RE = /^SS-\d{10,16}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{1,64}$/;
const CODE_RE = /^[A-Z0-9]{4,12}$/;
const SECRET_FIELDS = ['otp', 'otpHash'];

const sha = s => crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');
/** Salted, stretched hash of a one-time password (the browser computes the same value). */
function otpHash(sid, otp) {
  let h = sha('ef-otp-v1|' + sid + '|' + String(otp));
  for (let i = 0; i < 1000; i++) h = sha(h + '|' + sid);
  return h;
}
const same = (a, b) => { const x = Buffer.from(sha(a)), y = Buffer.from(sha(b)); return crypto.timingSafeEqual(x, y); };
function otpOk(id, s, otp) {
  if (!s || typeof otp !== 'string' || !otp) return false;
  if (typeof s.otpHash === 'string' && s.otpHash) return same(otpHash(id, otp), s.otpHash);
  if (typeof s.otp === 'string' && s.otp) return same(s.otp, otp.trim()) || same(s.otp, otp); // attempts saved before v48
  return false;
}
function clean(s, extraOmit = []) {
  const o = { ...(s || {}) };
  for (const f of [...SECRET_FIELDS, ...extraOmit]) delete o[f];
  return o;
}
class AttemptError extends Error { constructor(msg, status = 400, code) { super(msg); this.status = status; this.code = code || 'bad_request'; } }
const fail = (m, s, c) => { throw new AttemptError(m, s, c); };
const str = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max;

async function keysFor(a, token, exam) {
  const k = await a.getKeys(token);
  if (Array.isArray(k) && k.length) return k;
  if (exam && G.hasInlineKeys(exam.questions)) return G.splitKeys(exam.questions).keys; // exam saved before v48
  return null;
}
async function guard(a, key, max, windowMs, msg) {
  if (!(await a.throttle(key, max, windowMs))) fail(msg || 'Too many tries. Wait a few minutes and try again.', 429, 'throttled');
}

async function submit(a, b) {
  const sid = String(b.sid || '');
  if (!SID_RE.test(sid) && !LEGACY_SID_RE.test(sid)) fail('Unknown attempt.', 404, 'not_found');
  const s = await a.getSession(sid);
  if (!s) fail('Unknown attempt.', 404, 'not_found');
  if (s.submitted !== true) fail('Submit the attempt first.', 409, 'not_submitted');
  // A teacher's marks are final: never overwritten by the automatic grade.
  if (s.graded === true || s.scoreSource === 'teacher') return { score: s.score, totalMarks: s.totalMarks, pct: s.pct, mcqScore: s.mcqScore, review: s.review || null, graded: true };
  const exam = await a.getExam(s.examToken);
  if (!exam) fail('This exam no longer exists. Your teacher has your attempt.', 404, 'no_exam');
  const keys = exam.type === 'written' ? [] : await keysFor(a, s.examToken, exam);
  if (exam.type !== 'written' && !keys) return { pending: true, reason: 'no_key', totalMarks: s.totalMarks };
  const g = G.gradeAttempt(exam, keys, s);
  if (exam.type === 'written') {
    await a.updateSession(sid, { totalMarks: g.totalMarks, scoreSource: 'server', gradedAt: Date.now() });
    return { pending: true, totalMarks: g.totalMarks };
  }
  const patch = { score: g.score, pct: g.pct, totalMarks: g.totalMarks, review: g.review, scoreSource: 'server', gradedAt: Date.now() };
  if (exam.type === 'combined') patch.mcqScore = g.mcqScore;
  await a.updateSession(sid, patch);
  return { score: g.score, totalMarks: g.totalMarks, pct: g.pct, mcqScore: g.mcqScore, mcqTotal: g.mcqTotal, review: g.review, correct: g.correct, wrong: g.wrong, skipped: g.skipped, pending: g.pending };
}

async function resume(a, b, ctx) {
  const code = String(b.switchCode || '').trim().toUpperCase(), otp = String(b.otp || '');
  if (!CODE_RE.test(code) || !otp) fail('Enter the code and your one-time password.', 400, 'bad_request');
  await guard(a, 'ip:' + ctx.ip, 400, 10 * 60000);           // v49.1: a whole lab shares one address
  await guard(a, 'code:' + code, 8, 10 * 60000);             // the password-guessing limit is unchanged
  await guard(a, 'codeday:' + code, 30, 24 * 3600000);       // v49.2: and at most 30 tries a day
  const rows = await a.findSessions([['switchCode', code]], 5);
  const hit = rows.find(r => otpOk(r.id, r.data, otp));
  if (!hit) fail(rows.length ? 'Incorrect one-time password.' : 'No active attempt found for that code.', 403, 'denied');
  if (hit.data.submitted === true) fail('This attempt has already been submitted.', 409, 'submitted');
  return { sid: hit.id, session: { ...clean(hit.data, ['review']), id: hit.id } };
}

async function review(a, b, ctx) {
  const token = String(b.examToken || ''), id = String(b.studentId || '').trim(), otp = String(b.otp || '');
  if (!TOKEN_RE.test(token) || !str(id, 200) || !otp) fail('Enter your roll and one-time password.', 400, 'bad_request');
  await guard(a, 'ip:' + ctx.ip, 1000, 10 * 60000);          // v49.1: a whole class reviewing from campus Wi-Fi
  await guard(a, 'rev:' + token + ':' + id.toLowerCase(), 8, 10 * 60000);   // unchanged
  await guard(a, 'revday:' + token + ':' + id.toLowerCase(), 30, 24 * 3600000);   // v49.2: at most 30 tries a day per student
  let rows = await a.findSessions([['examToken', token], ['studentId', id]], 20);
  const hit = rows.find(r => otpOk(r.id, r.data, otp));
  if (!hit) fail('No matching script — check your roll and password.', 404, 'not_found');
  return { session: { ...clean(hit.data, ['switchCode']), id: hit.id } };
}

const ROLLS = new Map();
async function usedRolls(a, b) {
  const token = String(b.examToken || '');
  if (!TOKEN_RE.test(token)) fail('Unknown exam.', 404, 'not_found');
  const exam = await a.getExam(token);
  if (!exam) fail('Unknown exam.', 404, 'not_found');
  const roster = new Set((exam.studentList || []).map(s => String((s && (s.roll ?? s.id ?? s.studentId)) || '').trim()).filter(Boolean));
  if (!roster.size) return { rolls: [] };
  // v49.1: every student asks when the form opens; answering from a 3-second copy keeps a full class from
  // reading every attempt once each (the check when a roll is chosen, below, is always exact).
  const big = roster.size > 200;                             // small classes are always answered exactly
  const c = big && ROLLS.get(token); if (c && Date.now() - c.t < 3000) return { rolls: c.rolls };
  const rows = await a.findSessions([['examToken', token]], 20000, ['studentId']);
  const used = new Set(); for (const r of rows) { const v = String(r.data.studentId || '').trim(); if (roster.has(v)) used.add(v); }
  const out = [...used].sort();
  if (big) { if (ROLLS.size > 500) ROLLS.clear(); ROLLS.set(token, { t: Date.now(), rolls: out }); }
  return { rolls: out };
}
async function roll(a, b, ctx) {
  const token = String(b.examToken || ''), id = String(b.studentId || '').trim();
  if (!TOKEN_RE.test(token) || !str(id, 200)) fail('Unknown exam.', 404, 'not_found');
  await guard(a, 'ip:' + ctx.ip + ':' + token, 3000, 10 * 60000);   // v49.1: per exam, so a full class behind one address fits
  const rows = await a.findSessions([['examToken', token], ['studentId', id]], 1, ['studentId']);
  return { used: rows.length > 0 };
}

/** Brings one exam and its attempts up to v48: key out of the exam, passwords hashed, attempts stamped with the teacher. */
async function secureExam(a, exam, counts) {
  const token = exam.token; if (!token || !TOKEN_RE.test(token)) return;
  if (G.hasInlineKeys(exam.questions)) {
    const { questions, keys } = G.splitKeys(exam.questions);
    const have = await a.getKeys(token);
    if (!Array.isArray(have) || !have.length) await a.setKeys(token, { teacherUid: exam.teacherUid || '', answerKey: keys, v: 1, updatedAt: Date.now(), movedFromExam: true });
    await a.updateExam(token, { questions });
    counts.keys++;
  }
  const rows = await a.findSessions([['examToken', token]], 5000);
  for (const r of rows) {
    const p = {};
    if (typeof r.data.otp === 'string' && r.data.otp) { p.otpHash = otpHash(r.id, r.data.otp.trim()); p.otp = null; counts.passwords++; }
    if (!r.data.teacherUid && exam.teacherUid) { p.teacherUid = exam.teacherUid; counts.attempts++; }
    if (Array.isArray(r.data.qSnapshot) && G.hasInlineKeys(r.data.qSnapshot)) { p.qSnapshot = G.splitKeys(r.data.qSnapshot).questions; counts.snapshots++; }
    if (Object.keys(p).length) await a.updateSession(r.id, p);
  }
}
async function claim(a, b, ctx) {
  if (!ctx.uid || !a.examsOf) fail('Sign in first.', 401, 'unauthenticated');
  await guard(a, 'claim:' + ctx.uid, 6, 60 * 60000, 'Already updated recently.');
  const counts = { exams: 0, keys: 0, passwords: 0, attempts: 0, snapshots: 0 };
  for (const exam of await a.examsOf(ctx.uid)) { counts.exams++; await secureExam(a, exam, counts); }
  return { counts };
}

/* v49: the server's clock, so exam timers don't depend on a student's phone clock. */
async function time() { return { now: Date.now() }; }
/* v49: the exam's question paper without the answer key (the cloud also serves it from the CDN, see api/paper.js). */
async function paper(a, b) {
  const token = String(b.examToken || '');
  if (!TOKEN_RE.test(token)) fail('Unknown exam.', 404, 'not_found');
  const exam = await a.getExam(token);
  if (!exam) fail('Unknown exam.', 404, 'not_found');
  return { exam: publicExam(exam) };
}
function publicExam(exam) {
  const o = { ...exam };
  if (Array.isArray(o.questions) && o.type !== 'written') o.questions = G.splitKeys(o.questions).questions;
  delete o.sessions;
  return o;
}
const ACTIONS = { submit, resume, review, usedRolls, roll, claim, time, paper };
/** Runs one request. Returns { status, body }. */
async function handle(adapter, body, ctx = {}) {
  try {
    const name = String(body && body.action || '');
    // own names only: "__proto__", "constructor" or "toString" must not reach Object's built-ins
    const fn = Object.prototype.hasOwnProperty.call(ACTIONS, name) ? ACTIONS[name] : null;
    if (!fn) fail('Unknown action.', 404, 'unknown_action');
    const out = await fn(adapter, body || {}, { ip: ctx.ip || '?', uid: ctx.uid || null });
    return { status: 200, body: { ok: true, ...out } };
  } catch (e) {
    if (e instanceof AttemptError) return { status: e.status, body: { ok: false, error: e.message, code: e.code } };
    throw e;
  }
}
module.exports = { handle, otpHash, otpOk, secureExam, publicExam, SID_RE, LEGACY_SID_RE, AttemptError, clean };
