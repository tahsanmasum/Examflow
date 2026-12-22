'use strict';
/* v49.1: load test for an institution's OWN ExamFlow server.
     node server/src/cli.js load-test --exam EX-XXXXXXXXXX --students 1000 [--minutes 5] [--ramp 60] [--save 15] [--url http://127.0.0.1:8080]
   Simulated students do what a real browser does during an exam: open the page, start an attempt, save answers every
   --save seconds, check for teacher messages every 15 s, then submit and get graded. Attempts are named
   "Load test NNNN" with rolls LT-NNNN; delete them afterwards with   cli.js delete-test-attempts --exam EX-…
   Run it against a test exam, outside real exam times. Nothing leaves the institution's network. */
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const attemptCore = require('./attempt-core');

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const sid = () => 'SX-' + Array.from(crypto.randomBytes(26), b => B32[b % 32]).join('');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const pct = (a, p) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p / 100 * s.length))]; };

async function run(o, out = console.log) {
  const base = new URL(o.url);
  const lib = base.protocol === 'https:' ? https : http;
  const agent = new lib.Agent({ keepAlive: true, maxSockets: Math.min(1024, Math.max(64, o.students)) });
  const stats = new Map();   // kind → { n, ms: [], err: Map(status → n) }
  let inflight = 0, peak = 0;
  const rec = (kind, ms, status) => { let s = stats.get(kind); if (!s) stats.set(kind, s = { n: 0, ms: [], err: new Map() }); s.n++; if (s.ms.length < 200000) s.ms.push(ms); if (!(status >= 200 && status < 400)) s.err.set(status, (s.err.get(status) || 0) + 1); };
  function req(kind, method, path, body, headers = {}) {
    return new Promise(resolve => {
      const t0 = performance.now(); inflight++; peak = Math.max(peak, inflight);
      const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
      const r = lib.request({ protocol: base.protocol, hostname: base.hostname, port: base.port, path, method, agent, timeout: 60000,
        headers: { 'x-ef-institution': o.instId || '', ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}), ...(o.key ? { 'x-ef-loadtest': o.key } : {}), ...headers } }, res => {
        const chunks = []; res.on('data', c => chunks.push(c));
        res.on('end', () => { inflight--; const ms = performance.now() - t0; rec(kind, ms, res.statusCode); let j = null; try { j = JSON.parse(Buffer.concat(chunks).toString()); } catch (e) {} resolve({ status: res.statusCode, json: j, ms }); });
      });
      r.on('timeout', () => r.destroy(new Error('timeout')));
      r.on('error', () => { inflight--; rec(kind, performance.now() - t0, 0); resolve({ status: 0, json: null }); });
      if (data) r.write(data); r.end();
    });
  }
  // the institution and the exam
  const hz = await req('config', 'GET', '/healthz');
  if (!hz.json || !hz.json.institutionId) throw new Error('Could not reach ExamFlow at ' + o.url + ' (status ' + hz.status + ').');
  if (o.instId && hz.json.institutionId !== o.instId) throw new Error(o.url + ' is the server of another institution (' + hz.json.institutionId + ').');
  o.instId = hz.json.institutionId;
  const ex = await req('paper', 'POST', '/api/db', { op: 'get', col: 'exams', id: o.exam });
  const exam = ex.json && ex.json.data;
  if (!exam) throw new Error('No exam ' + o.exam + ' on this server. Create a test exam first and pass its code with --exam.');
  const qs = (exam.questions || []).map((q, i) => ({ ...q, _qi: i }));
  stats.clear();
  out(`Load test: ${o.students} simulated students on "${exam.course || o.exam}" (${qs.length} questions) for ${o.minutes} min, joining over ${o.ramp} s, saving every ${o.save} s.`);
  if (!o.key) out('Note: LOAD_TEST_KEY is not set on the server, so all students count as one network; device-switch and review limits may show as 429.');
  const t0 = Date.now(), end = t0 + o.minutes * 60000;
  let started = 0, submitted = 0, graded = 0;
  async function student(i) {
    await sleep(Math.random() * o.ramp * 1000);
    if (o.page) await req('page', 'GET', '/', undefined, { 'accept-encoding': 'gzip' });
    const id = sid(), otp = crypto.randomBytes(6).toString('hex');
    const doc = { id, examToken: o.exam, name: 'Load test ' + String(i + 1).padStart(4, '0'), studentId: 'LT-' + String(i + 1).padStart(4, '0'),
      otpHash: attemptCore.otpHash(id, otp), loadTest: true, startedAt: Date.now(), duration: exam.duration || 30, submitted: false, inProgress: true,
      answers: {}, curQ: 0, violations: [], qSnapshot: qs, lastSeen: Date.now() };
    const c = await req('start', 'POST', '/api/db', { op: 'set', col: 'sessions', id, data: doc, merge: false });
    if (c.status !== 200) return;
    started++;
    let nextLive = Date.now() + Math.random() * 15000;
    while (Date.now() < end) {
      await sleep(o.save * 1000 * (0.8 + Math.random() * 0.4));
      if (Date.now() >= end) break;
      const q = Math.floor(Math.random() * Math.max(1, qs.length));
      doc.answers['q' + q] = Math.floor(Math.random() * Math.max(1, (qs[q] && qs[q].options || [1, 2, 3, 4]).length));
      await req('save', 'POST', '/api/db', { op: 'set', col: 'sessions', id, merge: true, data: { answers: doc.answers, curQ: q, lastSeen: Date.now() } });
      if (Date.now() >= nextLive) { nextLive = Date.now() + 15000; await req('live', 'POST', '/api/db', { op: 'get', col: 'examLive', id: o.exam }); }
    }
    // everyone submits within the last ~60 s, like a real deadline
    const s = await req('submit', 'POST', '/api/db', { op: 'set', col: 'sessions', id, merge: true, data: { answers: doc.answers, submitted: true, inProgress: false, submittedAt: Date.now() } });
    if (s.status === 200) submitted++;
    for (let k = 0; k < 6; k++) {
      const g = await req('grade', 'POST', '/api/attempt', { action: 'submit', sid: id });
      if (g.status === 200) { graded++; break; }
      if (![0, 429, 502, 503, 504].includes(g.status)) break;
      await sleep(1000 * 2 ** k * (1 + Math.random()));
    }
  }
  const prog = setInterval(() => out(`  ${Math.round((Date.now() - t0) / 1000)} s: ${started} started, ${submitted} submitted, ${inflight} requests open`), 10000);
  await Promise.all(Array.from({ length: o.students }, (_, i) => student(i)));
  clearInterval(prog); agent.destroy();
  const secs = (Date.now() - t0) / 1000;
  let total = 0, errs = 0;
  out('\n  what            requests    p50 ms    p95 ms    p99 ms   errors');
  for (const k of ['page', 'start', 'save', 'live', 'submit', 'grade']) {
    const s = stats.get(k); if (!s) continue;
    const e = [...s.err.values()].reduce((a, b) => a + b, 0); total += s.n; errs += e;
    out(`  ${k.padEnd(14)}${String(s.n).padStart(10)}${pct(s.ms, 50).toFixed(0).padStart(10)}${pct(s.ms, 95).toFixed(0).padStart(10)}${pct(s.ms, 99).toFixed(0).padStart(10)}   ${e ? [...s.err].map(([st, n]) => `${n}×${st || 'no answer'}`).join(', ') : '0'}`);
  }
  const sv = stats.get('save') || { ms: [] }, st = stats.get('start') || { ms: [] }, pg = stats.get('page') || { ms: [] };
  const ok = started === o.students && submitted === started && graded === submitted && errs <= total * 0.001 && pct(sv.ms, 95) < 2000 && pct(st.ms, 95) < 5000;
  out(`\n  ${started}/${o.students} started, ${submitted} submitted, ${graded} graded · ${total} requests in ${secs.toFixed(0)} s (${(total / secs).toFixed(0)}/s average, up to ${peak} at once) · ${errs} errors`);
  out(ok ? `  RESULT: this server handled ${o.students} students at once.` :
    `  RESULT: this server struggled with ${o.students} students at once${errs ? ' (' + errs + ' failed requests)' : ''}${pct(sv.ms, 95) >= 2000 ? ' (saves took over 2 s)' : ''}. Answers are kept on students' devices and retried, but try more WORKERS, PostgreSQL, or fewer students per exam (see DATABASES.md → Large exams).`);
  if (pct(pg.ms, 95) > 10000) out(`  Note: opening the page took up to ${(pct(pg.ms, 95) / 1000).toFixed(0)} s for 1 in 20 students. The page is about 450 KB compressed, so ${o.students} students joining within ${o.ramp} s need about ${Math.round(o.students * 0.45 * 8 / Math.max(1, o.ramp))} Mbit/s. That is usually the network (or this test running on the server itself). Students who open the link a few minutes early wait in the waiting room and don't add to the rush.`);
  out(`  Remove the test attempts:  node server/src/cli.js delete-test-attempts --exam ${o.exam}`);
  return { ok, started, submitted, graded, total, errs, rps: total / secs, p95save: pct(sv.ms, 95) };
}

module.exports = { run };
