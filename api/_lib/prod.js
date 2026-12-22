'use strict';
/* Production wiring on Vercel: Firebase Admin (Firestore, Authentication, rules
   read-back) and the signing key.
   Environment variables (Vercel → Project → Settings → Environment Variables):
     FIREBASE_SERVICE_ACCOUNT    the service-account JSON from Firebase (raw JSON or base64)
     GHUM_SIGNING_PRIVATE_KEY    Ed25519 private key, PEM (make one with tools/make-signing-key.js)
     ADMIN_EMAILS                platform owners, comma-separated; default examflow.live@gmail.com
                                 (must match adminEmails() in firestore.rules)
     PUBLIC_BASE_URL             the site address institution servers call, e.g. https://examflow.live
   Vercel fills in VERCEL_ENV, VERCEL_GIT_COMMIT_SHA and friends itself; System Health shows them. */
const crypto = require('node:crypto');
const { ControlPlane, CPError } = require('./cp');
const { AdminConsole } = require('./console');
const { firestoreStore } = require('./store-firestore');
const { firebasePlatform } = require('./platform-firebase');

let app = null, cpInst = null, conInst = null;
function admin() {
  if (app) return app;
  const fa = require('firebase-admin');
  let raw = process.env.FIREBASE_SERVICE_ACCOUNT || '';
  if (!raw) throw new CPError('The control plane is not set up: FIREBASE_SERVICE_ACCOUNT is missing on Vercel. See docs/institutions.md.', 503, 'not_configured');
  if (!raw.trim().startsWith('{')) raw = Buffer.from(raw, 'base64').toString('utf8');
  const cred = JSON.parse(raw);
  app = fa.apps.length ? fa.app() : fa.initializeApp({ credential: fa.credential.cert(cred), projectId: cred.project_id });
  return app;
}
function keys() {
  const pem = (process.env.GHUM_SIGNING_PRIVATE_KEY || '').replace(/\\n/g, '\n').trim();
  if (!pem) return { privatePem: null, publicPem: null };
  const k = crypto.createPrivateKey(pem);
  if (k.asymmetricKeyType !== 'ed25519') throw new Error('GHUM_SIGNING_PRIVATE_KEY must be an Ed25519 key.');
  return { privatePem: pem, publicPem: crypto.createPublicKey(k).export({ type: 'spki', format: 'pem' }) };
}
const OWNERS = () => String(process.env.ADMIN_EMAILS || 'examflow.live@gmail.com').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
async function cp() {
  if (cpInst) return cpInst;
  const a = admin();
  const base = String(process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
  if (base && !/^https:\/\//.test(base)) throw new CPError('PUBLIC_BASE_URL must start with https://.', 503, 'not_configured');
  cpInst = new ControlPlane({ store: firestoreStore(a.firestore()), keys: keys(), env: { publicBaseUrl: base || null, models: require('./models.json') } });
  return cpInst;
}
async function con() {
  if (conInst) return conInst;
  const c = await cp();
  const plat = firebasePlatform(admin());
  for (const m of ['revokeTokens', 'updateUser', 'deleteUser']) if (typeof plat[m] === 'function') { const f = plat[m].bind(plat); plat[m] = async (...a) => { try { return await f(...a); } finally { verified.clear(); } }; }
  conInst = new AdminConsole({ cp: c, platform: plat, owners: OWNERS(), env: process.env, attempts: attempt() });
  return conInst;
}
/* A verified sign-in is remembered for up to 15 seconds (never past its expiry), so a busy Admin Monitor
   doesn't ask Firebase about the same token on every click. v48: forgotten at once on this instance when an
   account is revoked, changed or deleted here; elsewhere within 15 seconds. */
const verified = new Map();
async function verifyToken(token) {
  const hit = verified.get(token);
  if (hit && hit.until > Date.now()) return hit.decoded;
  const decoded = await admin().auth().verifyIdToken(token, true);
  if (verified.size > 500) verified.clear();
  verified.set(token, { decoded, until: Math.min(Date.now() + 15000, decoded.exp * 1000) });
  return decoded;
}
/* v48: the student-attempt service's storage (api/attempt.js). Uses the same Firebase Admin connection. */
let attemptInst = null;
function attempt() {
  if (attemptInst) return attemptInst;
  const fa = require('firebase-admin'); const db = admin().firestore(); const FV = fa.firestore.FieldValue;
  const crypto = require('node:crypto');
  const toPatch = p => { const o = {}; for (const [k, v] of Object.entries(p)) o[k] = v === null && (k === 'otp') ? FV.delete() : v; return o; };
  attemptInst = {
    async getSession(id) { const d = await db.collection('sessions').doc(id).get(); return d.exists ? d.data() : null; },
    async findSessions(pairs, limit, fields) {
      let q = db.collection('sessions'); for (const [f, v] of pairs) q = q.where(f, '==', v);
      if (Array.isArray(fields) && fields.length) q = q.select(...fields);
      const s = await q.limit(limit || 50).get(); return s.docs.map(d => ({ id: d.id, data: d.data() }));
    },
    async updateSession(id, patch) { await db.collection('sessions').doc(id).set(toPatch(patch), { merge: true }); },
    async getExam(t) { const d = await db.collection('exams').doc(t).get(); return d.exists ? d.data() : null; },
    async getKeys(t) { const d = await db.collection('examKeys').doc(t).get(); return d.exists && Array.isArray(d.data().answerKey) ? d.data().answerKey : null; },
    async setKeys(t, doc) { await db.collection('examKeys').doc(t).set(doc, { merge: true }); },
    async updateExam(t, patch) { await db.collection('exams').doc(t).set(patch, { merge: true }); },
    async examsOf(uid) { const s = await db.collection('exams').where('teacherUid', '==', uid).get(); return s.docs.map(d => ({ ...d.data(), token: d.data().token || d.id })); },
    /* Counts tries per key in a time window (shared by every server instance). */
    async throttle(key, max, windowMs) {
      const ref = db.collection('attemptThrottle').doc(crypto.createHash('sha256').update(key).digest('hex').slice(0, 40));
      return db.runTransaction(async tx => {
        const d = await tx.get(ref); const now = Date.now(); let v = d.exists ? d.data() : null;
        if (!v || now - v.t > windowMs) v = { t: now, n: 0 };
        v.n++; v.exp = new Date(v.t + windowMs + 86400000); tx.set(ref, v);
        return v.n <= max;
      });
    }
  };
  return attemptInst;
}
/** Starts Firebase on this instance ahead of time (called by GET /api/admin?warm=1); returns nothing. */
async function warm() { await con(); }
/* v49.5: blocked requests (rate limits, bot check) are written to the Security page's log, sampled (bucket.js),
   and Firebase App Check guards ExamFlow's APIs when APPCHECK=monitor or enforce (appcheck.js). */
const http = require('./http');
const securityLog = kind => async ev => { const c = await con(); await c.securityEvent(kind, ev); };
http.setBlockSink(securityLog('rate.limited'));
const { appCheckGate } = require('./appcheck');
const { blockReporter } = require('./bucket');
http.setAppCheck(appCheckGate({
  mode: () => String(process.env.APPCHECK || 'off').toLowerCase(),
  verify: token => require('firebase-admin').appCheck(admin()).verifyToken(token),
  report: blockReporter(securityLog('appcheck.failed'))
}));
module.exports = { cp, con, verifyToken, warm, attempt };
