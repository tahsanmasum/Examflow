#!/usr/bin/env node
'use strict';
/* v49.4: load test for the CLOUD version (Vercel + Firestore), run from your own computer.

     node tools/cloud-load-test.js --site https://your-staging-site.vercel.app --project examflow-staging \
          --api-key AIza... --exam EX-XXXXXXXXXX --students 200 --minutes 3 --yes

   Use a TEST Firebase project and a test exam, never the real one: every simulated student really writes to
   Firestore (it counts against that project's free daily quota, about 20,000 writes) and leaves an attempt named
   "Load test NNNN" behind. The web API key is the public one in the site's Firebase config; no secret is needed.
   All simulated students come from your one internet address, like a whole lab behind campus Wi-Fi; above a few
   hundred students, some grading requests get "wait" answers (429) and are retried, as the real page does.
   Needs Node.js 18 or newer. Nothing is installed. */

const crypto = require('crypto');
const args = process.argv.slice(2);
const arg = (k, d) => { const i = args.indexOf('--' + k); return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : d; };
const flag = k => args.includes('--' + k);
const o = {
  site: String(arg('site', '')).replace(/\/+$/, ''), project: arg('project', ''), key: arg('api-key', ''), exam: arg('exam', ''),
  students: Math.max(1, Math.min(20000, Number(arg('students', 100)) | 0)), minutes: Math.max(1, Math.min(120, Number(arg('minutes', 3)) | 0)),
  ramp: Math.max(0, Math.min(1800, Number(arg('ramp', 60)) | 0)), save: Math.max(3, Math.min(300, Number(arg('save', 15)) | 0)),
  fsBase: String(arg('firestore-base', 'https://firestore.googleapis.com/v1')).replace(/\/+$/, '')
};
if (!o.site || !o.project || !o.key || !/^E[A-Z]-[A-Z0-9]{4,}$/.test(o.exam)) {
  console.error('Usage: node tools/cloud-load-test.js --site https://… --project <firebase project id> --api-key <web api key> --exam EX-… [--students 100] [--minutes 3] [--ramp 60] [--save 15] --yes');
  process.exit(2);
}
const saves = Math.floor(o.minutes * 60 / o.save);
const estW = o.students * (saves + 2), estR = o.students * (2 + Math.ceil(o.minutes * 4));
console.log(`About ${estW.toLocaleString()} Firestore writes and ${estR.toLocaleString()} reads in project "${o.project}" (free plan: 20,000 writes and 50,000 reads a day).`);
if (!flag('yes')) { console.log('Add --yes to run it. Use a test project.'); process.exit(0); }

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const sid = () => 'SX-' + Array.from(crypto.randomBytes(26), b => B32[b % 32]).join('');
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
function otpHash(id, otp) { let h = sha('ef-otp-v1|' + id + '|' + otp); for (let i = 0; i < 1000; i++) h = sha(h + '|' + id); return h; }
function enc(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (typeof v === 'string') return { stringValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(enc) } };
  return { mapValue: { fields: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, enc(x)])) } };
}
const docUrl = (col, id, q = '') => `${o.fsBase}/projects/${encodeURIComponent(o.project)}/databases/(default)/documents/${col}${id ? '/' + encodeURIComponent(id) : ''}?key=${encodeURIComponent(o.key)}${q}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const pct = (a, p) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p / 100 * s.length))]; };
const stats = new Map();
// an exam with no announcements yet has no examLive record: Firestore answers 404, which is normal
async function req(kind, url, init) {
  const t0 = performance.now(); let status = 0, j = null;
  try { const r = await fetch(url, { ...init, signal: AbortSignal.timeout(30000) }); status = r.status; j = await r.json().catch(() => null); } catch (e) { status = 0; }
  const ms = performance.now() - t0; let s = stats.get(kind); if (!s) stats.set(kind, s = { n: 0, ms: [], err: new Map() });
  s.n++; s.ms.push(ms); if (!(status >= 200 && status < 300) && !(kind === 'live' && status === 404)) s.err.set(status, (s.err.get(status) || 0) + 1);
  return { status, j };
}

(async () => {
  // the paper, as a student's browser gets it
  let r = await req('paper', `${o.site}/api/paper?t=${encodeURIComponent(o.exam)}`);
  const exam = r.j && r.j.exam;
  if (!exam) { console.error(`Exam ${o.exam} not found at ${o.site} (status ${r.status}). Create a test exam that is open now.`); process.exit(1); }
  const qs = (exam.questions || []).map((q, i) => ({ ...q, _qi: i }));
  console.log(`Load test: ${o.students} simulated students on "${exam.course || o.exam}" (${qs.length} questions) for ${o.minutes} min, joining over ${o.ramp} s, saving every ${o.save} s.`);
  const t0 = Date.now(), end = t0 + o.minutes * 60000; let started = 0, submitted = 0, graded = 0;
  async function student(i) {
    await sleep(Math.random() * o.ramp * 1000);
    await req('paper', `${o.site}/api/paper?t=${encodeURIComponent(o.exam)}`);
    const id = sid(), n = String(i + 1).padStart(4, '0');
    const doc = { id, examToken: o.exam, teacherUid: exam.teacherUid || '', name: 'Load test ' + n, studentId: 'LT-' + n, otpHash: otpHash(id, crypto.randomBytes(6).toString('hex')),
      startedAt: Date.now(), duration: exam.duration || 30, submitted: false, inProgress: true, answers: {}, curQ: 0, violations: [], qSnapshot: qs, lastSeen: Date.now() };
    const c = await req('start', docUrl('sessions', '', '&documentId=' + id), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ fields: enc(doc).mapValue.fields }) });
    if (c.status !== 200) return;
    started++;
    let nextLive = Date.now() + Math.random() * 15000;
    const myEnd = end - Math.random() * Math.min(60000, o.minutes * 15000);   // students finish over the last minute, not all at once
    const patch = (kind, data) => req(kind, docUrl('sessions', id, Object.keys(data).map(k => '&updateMask.fieldPaths=' + k).join('')),
      { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ fields: enc(data).mapValue.fields }) });
    while (Date.now() < myEnd) {
      await sleep(Math.min(o.save * 1000 * (0.8 + Math.random() * 0.4), Math.max(0, myEnd - Date.now())));
      if (Date.now() >= myEnd) break;
      const q = Math.floor(Math.random() * Math.max(1, qs.length));
      doc.answers['q' + q] = Math.floor(Math.random() * Math.max(1, (qs[q] && qs[q].options || [1, 2, 3, 4]).length));
      await patch('save', { answers: doc.answers, curQ: q, lastSeen: Date.now() });
      if (Date.now() >= nextLive) { nextLive = Date.now() + 15000; await req('live', docUrl('examLive', o.exam)); }
    }
    const s = await patch('submit', { answers: doc.answers, submitted: true, inProgress: false, submittedAt: Date.now() });
    if (s.status === 200) submitted++;
    for (let k = 0; k < 8; k++) {   // like the real page: wait and retry when the server is busy
      const g = await req('grade', `${o.site}/api/attempt`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'submit', sid: id }) });
      if (g.status === 200) { graded++; break; }
      if (![0, 429, 502, 503, 504].includes(g.status)) break;
      await sleep(Math.min(30000, 1000 * 2 ** k) * (1 + Math.random()));
    }
  }
  const prog = setInterval(() => console.log(`  ${Math.round((Date.now() - t0) / 1000)} s: ${started} started, ${submitted} submitted`), 15000);
  await Promise.all(Array.from({ length: o.students }, (_, i) => student(i)));
  clearInterval(prog);
  let total = 0, errs = 0;
  console.log('\n  what            requests    p50 ms    p95 ms    p99 ms   errors');
  for (const k of ['paper', 'start', 'save', 'live', 'submit', 'grade']) {
    const s = stats.get(k); if (!s) continue; const e = [...s.err.values()].reduce((a, b) => a + b, 0); total += s.n; errs += e;
    console.log(`  ${k.padEnd(14)}${String(s.n).padStart(10)}${pct(s.ms, 50).toFixed(0).padStart(10)}${pct(s.ms, 95).toFixed(0).padStart(10)}${pct(s.ms, 99).toFixed(0).padStart(10)}   ${e ? [...s.err].map(([st, n]) => `${n}×${st || 'no answer'}`).join(', ') : '0'}`);
  }
  const ok = started === o.students && submitted === started && graded === submitted && errs <= total * 0.001;
  console.log(`\n  ${started}/${o.students} started, ${submitted} submitted, ${graded} graded · ${total} requests · ${errs} errors`);
  console.log(ok ? `  RESULT: the cloud version handled ${o.students} students at once.` : `  RESULT: problems at ${o.students} students. A 429 or "RESOURCE_EXHAUSTED" from Firestore means the free daily quota ran out.`);
  console.log('  The attempts stay in that project as "Load test NNNN"; delete the test project or its sessions in the Firebase Console.');
  process.exit(ok ? 0 : 1);
})();
