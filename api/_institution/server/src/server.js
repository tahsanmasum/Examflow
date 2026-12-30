'use strict';
/* ExamFlow institution server.
   Serves the ExamFlow app to the institution's teachers and students, and
   stores everything in the institution's own database (DATA_DIR). */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { readConfig, loadDotEnv } = require('./config');
const { DB } = require('./db');
const { readPackage, applyPackage } = require('./package');
const { Auth } = require('./auth');
const { Licence, SERVER_VERSION } = require('./licence');
const { Rules, Denied } = require('./rules');
const { Sync } = require('./sync');
const { randomId } = require('./util');
const attemptCore = require('./attempt-core');
const { mergeDoc } = require('./rules');
const { secureAll } = require('./migrate-v48');
const { Metrics, WorkQueue, publishLoad, totalLoad } = require('./load');

const log = (...a) => console.log(new Date().toISOString(), ...a);

function parseCookies(h) {
  const o = {}; String(h || '').split(';').forEach(p => { const i = p.indexOf('='); if (i > 0) o[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); }); return o;
}
function send(res, status, body, headers = {}) {
  const isBuf = Buffer.isBuffer(body);
  const data = isBuf ? body : (typeof body === 'string' ? body : JSON.stringify(body));
  res.writeHead(status, {
    'content-type': isBuf || typeof body === 'string' ? (headers['content-type'] || 'text/plain; charset=utf-8') : 'application/json; charset=utf-8',
    'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin', 'x-frame-options': 'SAMEORIGIN',
    // v49.5
    'content-security-policy': "frame-ancestors 'self'; object-src 'none'; base-uri 'self'; form-action 'self'",
    'permissions-policy': 'camera=(self), microphone=(), geolocation=(), payment=(), usb=(), fullscreen=(self)',
    ...(String(process.env.PUBLIC_URL || '').startsWith('https://') ? { 'strict-transport-security': 'max-age=31536000' } : {}),
    'cache-control': headers['cache-control'] || 'no-store', ...headers
  });
  res.end(data);
}
function readBody(req, max) {
  return new Promise((resolve, reject) => {
    let n = 0; const chunks = [];
    req.on('data', c => { n += c.length; if (n > max) { reject(new Denied('Request too large.', 413, 'too_large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { let v; try { v = n ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; } catch (e) { return reject(new Denied('Invalid JSON.', 400, 'bad_json')); }
      resolve(v && typeof v === 'object' && !Array.isArray(v) ? v : {}); });   // null, a number or a list is not a request
    req.on('error', reject);
  });
}
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.gz': 'application/gzip', '.ico': 'image/x-icon', '.webp': 'image/webp' };

function createApp({ config, pkg, db, fetchImpl }) {
  const auth = new Auth({ db, config, fetchImpl });
  const instId = pkg.manifest.institution.id;
  const sync = new Sync({ db, log, instId });
  const licence = new Licence({ db, config, pkg, fetchImpl, log });
  licence.sync = sync;
  const rules = new Rules({ db, config, auth, licence, sync });
  const attempts = attemptAdapter(db);
  const secure = req => config.publicUrl.startsWith('https://') || (config.trustProxy && req.headers['x-forwarded-proto'] === 'https');
  // v49.5: behind a proxy, the client's address is the entry the proxy itself added (the LAST one, or the
  // TRUST_PROXY_HOPS-th from the end); earlier entries come from the client and can be made up.
  const ipOf = req => { if (config.trustProxy) { const xs = String(req.headers['x-forwarded-for'] || '').split(',').map(x => x.trim()).filter(Boolean);
    const ip = xs[Math.max(0, xs.length - config.proxyHops)]; if (ip) return ip; } return req.socket.remoteAddress || '?'; };
  const ltKey = config.loadTestKey ? Buffer.from(config.loadTestKey) : null;
  const isLoadTest = req => { const h = Buffer.from(String(req.headers['x-ef-loadtest'] || '')); return !!ltKey && h.length === ltKey.length && require('node:crypto').timingSafeEqual(h, ltKey); };
  const ipBuckets = new (require('./bucket').Buckets)(), floodSeen = new Map();
  const cookie = (req, token, maxAgeSec) =>
    `ef_sid=${token}; Path=/; HttpOnly; SameSite=Lax${secure(req) ? '; Secure' : ''}; Max-Age=${maxAgeSec}`;
  const userOf = req => auth.userFromToken(parseCookies(req.headers.cookie).ef_sid);

  function instConfig() {
    return { id: instId, name: db.getMeta('institution_name') || pkg.manifest.institution.name, authMode: config.authMode,
      oidcLabel: config.oidc.label, admins: config.admins, serverVersion: SERVER_VERSION, packageVersion: pkg.manifest.packageVersion };
  }
  // v49.1: event-loop delay = how far behind the server is
  const lag = require('node:perf_hooks').monitorEventLoopDelay({ resolution: 20 }); lag.enable();
  let lagAt = 0, lagMs = 0;
  const busy = () => { const now = Date.now(); if (now - lagAt > 1000) { lagMs = lag.percentile(99) / 1e6; lag.reset(); lagAt = now; } return lagMs > config.busyLagMs; };
  let indexHtml = null, indexGz = null, indexTag = null;
  // v49.4: load figures and the work queue
  const metrics = new Metrics();
  const queue = new WorkQueue({ limit: config.queueLimit, max: config.queueMax, maxWait: config.queueWaitMs });
  const lagNow = () => { busy(); return Math.round(lagMs); };
  licence.loadReport = () => totalLoad(db) || metrics.summary({ lag: lagNow(), processes: 1, queued: queue.waiting });
  const queued = async (res, pri, fn) => {
    try { return await queue.run(fn, pri); }
    catch (e) { if (e && e.busy) { metrics.shed++; send(res, 503, { error: e.message, reason: 'busy' }, { 'retry-after': '5' }); return undefined; } throw e; }
  };
  function index() {
    if (!indexHtml) {
      const raw = fs.readFileSync(path.join(config.packageDir, 'public', 'index.html'), 'utf8');
      const inject = `<script>window.EF_INST=${JSON.stringify(instConfig()).replace(/</g, '\\u003c')};</script>`;
      if (!raw.includes('<!--EF_INST_CONFIG-->')) throw new Error('public/index.html is not an institution build of ExamFlow.');
      indexHtml = raw.replace('<!--EF_INST_CONFIG-->', inject);
    }
    return indexHtml;
  }
  function meJson(u) {
    if (!u) return null;
    const c = rules.ctx(u);
    return { uid: u.uid, email: u.email, displayName: u.name || null, teacherId: c.teacherId, allowed: !!c.teacher, admin: c.admin };
  }
  function licencePublic() {
    const s = licence.state();
    return { status: s.status, canCreateExams: s.canCreateExams, activatesAt: s.activatesAt || null, expiresAt: s.expiresAt || null,
      remainingDays: s.remainingDays ?? null, verified: !!s.verified, verifiedAt: s.verifiedAt || null, message: s.message || null };
  }

  async function api(req, res, url) {
    if (req.method !== 'GET' && req.method !== 'POST') return send(res, 405, { error: 'Method not allowed' });
    // v49.5: one address may send a burst of IP_BURST requests, then IP_RATE a second (generous: a whole lab
    // behind one address fits). Beyond that it is a flood: "retry later", and noted in the audit log once a minute.
    if (!isLoadTest(req)) { const ip = ipOf(req);
      if (!ipBuckets.take(ip, config.ipBurst, config.ipRate)) {
        const now = Date.now(); if (!floodSeen.has(ip) || now - floodSeen.get(ip) > 60000) { floodSeen.set(ip, now); if (floodSeen.size > 5000) floodSeen.clear(); try { db.audit(null, 'api.flood', url.pathname, 'denied', { ip }); } catch (e) {} }
        return send(res, 429, { error: 'Too many requests from your network. Wait a few seconds.', reason: 'flood' }, { 'retry-after': '5' });
      } }
    // CSRF and wrong-institution protection: every API call carries this institution's ID in a custom header,
    // which a page on another site can't add without a CORS preflight (this server sends no CORS headers).
    if (req.headers['x-ef-institution'] !== instId) {
      db.audit(null, 'api.wrong_institution', url.pathname, 'denied', { got: String(req.headers['x-ef-institution'] || '').slice(0, 80) });
      return send(res, 403, { error: 'This request is not for this institution.', reason: 'wrong_institution' });
    }
    const body = req.method === 'POST' ? await readBody(req, config.maxBodyBytes) : {};
    const p = url.pathname;
    if (p === '/api/config') return send(res, 200, instConfig());
    if (p === '/api/licence') return send(res, 200, licencePublic());
    if (p === '/api/auth/me') return send(res, 200, { user: meJson(userOf(req)) });
    if (p === '/api/auth/logout' && req.method === 'POST') {
      auth.endLogin(parseCookies(req.headers.cookie).ef_sid);
      return send(res, 200, { ok: true }, { 'set-cookie': cookie(req, '', 0) });
    }
    if (p === '/api/auth/login' && req.method === 'POST') {
      if (config.authMode !== 'local') return send(res, 400, { error: 'This institution signs in with its own account system. Use the sign-in button.' });
      const r = auth.login(body, ipOf(req));
      if (r.error) return send(res, r.code || 400, { error: r.error });
      return send(res, 200, { user: meJson(r.user) }, { 'set-cookie': cookie(req, auth.createLogin(r.uid), config.sessionDays * 86400) });
    }
    if (p === '/api/auth/activate' && req.method === 'POST') {
      if (config.authMode !== 'local') return send(res, 400, { error: 'This institution signs in with its own account system.' });
      const r = auth.activate(body, ipOf(req));
      if (r.error) return send(res, r.code || 400, { error: r.error });
      return send(res, 200, { user: meJson(r.user) }, { 'set-cookie': cookie(req, auth.createLogin(r.uid), config.sessionDays * 86400) });
    }
    // v49.1: when the server is overloaded, background work waits (the browser keeps answers and retries);
    // starting, submitting, grading and teachers' actions always go through.
    if (busy() && p === '/api/db' && ((body.op === 'set' && body.col === 'sessions' && !(body.data && body.data.submitted === true) && !userOf(req)) || (body.op === 'get' && body.col === 'examLive'))) {
      metrics.shed++;
      return send(res, 503, { error: 'The server is busy. Your answers are safe on this device and will be sent in a moment.', reason: 'busy' }, { 'retry-after': '5' });
    }
    if (p === '/api/db' && req.method === 'POST') {
      if (body.op === 'set' && body.col === 'sessions') metrics.student(String(body.id || ''));
      // v49.4: teachers' big lists (the Live Monitor) wait behind students' actions when the server is busy
      if (body.op === 'query') { const out = await queued(res, 2, () => dbOp(req, body)); return out === undefined ? undefined : send(res, 200, out); }
      return send(res, 200, await dbOp(req, body));
    }
    // v49.4: this server's load (institution admin only)
    if (p === '/api/metrics') {
      const u = userOf(req); if (!u || !rules.ctx(u).admin) return send(res, 403, { error: 'Only the institution admin can see this.' });
      return send(res, 200, { process: metrics.summary({ lag: lagNow(), queued: queue.waiting, running: queue.running }), all: totalLoad(db) });
    }
    // v48: students' attempt service (grading with the hidden key, device switch, script review, used rolls)
    if (p === '/api/attempt' && req.method === 'POST') {
      // LOAD_TEST_KEY (off unless set): the load-test tool's simulated students each count as their own network
      const lt = isLoadTest(req);
      // v49.4: grading and the other student actions take turns (submitting first) when many arrive at once
      const out = await queued(res, body && body.action === 'submit' ? 0 : 1, () => attemptCore.handle(attempts, body || {}, { ip: lt ? 'loadtest:' + String(body.sid || body.studentId || Math.random()).slice(0, 64) : ipOf(req) }));
      if (out === undefined) return;
      return send(res, out.status, out.body);
    }
    // v47: features, limits, settings, announcements and (for a signed-in teacher) their messages from GHUM
    if (p === '/api/sync') { const u = userOf(req); return send(res, 200, sync.forUser(u ? u.email : null)); }
    if (p === '/api/inbox' && req.method === 'POST') {
      const u = userOf(req); if (!u) return send(res, 401, { error: 'Sign in first.' });
      if (!['read', 'archive', 'unarchive'].includes(body.action)) return send(res, 400, { error: 'Unknown action.' });
      return send(res, sync.mark(u.email, String(body.id || ''), body.action) ? 200 : 404, { ok: true });
    }
    return send(res, 404, { error: 'Not found' });
  }

  async function dbOp(req, b) {
    const u = userOf(req); const c = rules.ctx(u);
    const col = String(b.col || ''), id = b.id === undefined || b.id === null ? undefined : String(b.id);
    // v49.6: one record's operations need its name (a missing one used to fail deep in the database: "server error")
    if (['get', 'set', 'update', 'delete'].includes(b.op) && (!id || id.length > 300)) throw new Denied('A record name (id) is needed.', 400, 'bad_id');
    try {
      switch (b.op) {
        case 'get': { await rules.get(c, col, id); const d = rules.view(c, col, id, db.getDoc(col, id)); return { exists: !!d, data: d }; }
        case 'query': {
          const where = Array.isArray(b.where) ? b.where : []; await rules.query(c, col, where);
          const lim = b.limit ? Math.min(Math.max(1, Number(b.limit) | 0), 20000) : 20000;
          const at = Date.now();
          // v49.1: a Live Monitor that already has the list asks only for what changed (2 s overlap for clock steps between processes)
          if (Number.isFinite(b.since) && b.since > 0 && !b.limit && db.canDelta) {
            const from = Math.max(0, b.since - 1500);
            const r = db.queryChanged(col, where, from);
            if (r && r.total <= lim) {
              // an attempt's question list never changes after it starts: send it only with attempts the browser hasn't seen yet
              const slim = col === 'sessions' ? ['qSnapshot'] : [];
              const docs = r.docs.map(d => { if (slim.length && d.created && d.created < from) { const x = { ...d.data }; for (const f of slim) delete x[f]; return { id: d.id, data: x }; } return { id: d.id, data: d.data }; });
              return { docs, delta: true, total: r.total, at, slim };
            }
          }
          return { docs: db.query(col, where, lim), at };
        }
        case 'add': {
          const nid = randomId('', 20); const d = await rules.write(c, col, nid, 'set', b.data, false);
          db.putDoc(col, nid, d); return { id: nid };
        }
        case 'set': {
          const before = col === 'exams' ? db.getDoc(col, id) : null;
          const d = await rules.write(c, col, id, 'set', b.data, !!b.merge);
          db.putDoc(col, id, d);
          if (col === 'exams' && !before) db.audit(c.email, 'exam.create', id, 'ok', { teacherId: c.teacherId });
          return { ok: true };
        }
        case 'delete': {
          await rules.write(c, col, id, 'delete');
          const had = db.deleteDoc(col, id);
          if (col === 'exams' && had) db.audit(c.email, 'exam.delete', id, 'ok', { teacherId: c.teacherId });
          return { ok: true };
        }
        default: throw new Denied('Unknown operation.', 400, 'bad_op');
      }
    } catch (e) {
      if (e instanceof Denied && e.status === 403 && ['exams', 'sessions', 'teachers'].includes(col) && b.op !== 'get') {
        db.audit(c.email, col + '.' + b.op, id || null, 'denied', { reason: e.reason });
      }
      throw e;
    }
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    // LOG_REQUESTS=1: method, path, status and time only — never bodies, cookies or query strings.
    const t0 = Date.now();
    if (config.logRequests) res.on('finish', () => log(req.method, url.pathname, res.statusCode, (Date.now() - t0) + 'ms'));
    if (url.pathname.startsWith('/api/')) res.on('finish', () => metrics.record(Date.now() - t0, res.statusCode));
    try {
      if (url.pathname === '/healthz') {
        let dbOk = true; try { db.getMeta('schema_version'); } catch (e) { dbOk = false; }
        const st = licence.state();
        return send(res, dbOk ? 200 : 503, { ok: dbOk, version: SERVER_VERSION, institutionId: instId, packageVersion: pkg.manifest.packageVersion,
          db: dbOk ? 'ok' : 'error', registered: licence.registered(), licence: st.status, allowlistVersion: Number(db.getMeta('allowlist_version') || 0) });
      }
      if (url.pathname.startsWith('/api/')) return await api(req, res, url);
      if (url.pathname === '/auth/oidc/start') {
        if (config.authMode !== 'oidc') return send(res, 404, 'Not found');
        return send(res, 302, '', { location: await auth.oidcStart() });
      }
      if (url.pathname === '/auth/oidc/callback') {
        if (config.authMode !== 'oidc') return send(res, 404, 'Not found');
        try {
          const r = await auth.oidcCallback(Object.fromEntries(url.searchParams));
          return send(res, 302, '', { location: '/?signedin=1', 'set-cookie': cookie(req, auth.createLogin(r.uid), config.sessionDays * 86400) });
        } catch (e) {
          db.audit(null, 'login.oidc', null, 'denied', { reason: e.message.slice(0, 200) });
          return send(res, 302, '', { location: '/?signin_error=' + encodeURIComponent(e.message.slice(0, 200)) });
        }
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
      if (url.pathname === '/' || url.pathname === '/index.html') {
        // v49.1: compressed once, sent compressed (about a quarter of the size), and not re-sent when unchanged
        if (!indexGz) { const raw = Buffer.from(index(), 'utf8'); indexGz = require('node:zlib').gzipSync(raw, { level: 9 }); indexTag = '"' + require('node:crypto').createHash('sha256').update(raw).digest('base64url').slice(0, 27) + '"'; }
        const hdr = { 'content-type': TYPES['.html'], 'cache-control': 'no-cache', etag: indexTag, vary: 'accept-encoding' };
        if (req.headers['if-none-match'] === indexTag) { res.writeHead(304, hdr); return res.end(); }
        if (/\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) return send(res, 200, indexGz, { ...hdr, 'content-encoding': 'gzip' });
        return send(res, 200, index(), hdr);
      }
      if (url.pathname.startsWith('/tessdata/')) return file(res, config.modelsDir, url.pathname.slice('/tessdata/'.length), true);
      return file(res, path.join(config.packageDir, 'public'), url.pathname.slice(1), false);
    } catch (e) {
      if (e instanceof Denied) return send(res, e.status, { error: e.message, reason: e.reason });
      log('error', req.method, url.pathname, e && e.stack || e);
      return send(res, 500, { error: 'Server error. The IT team can see details in the server log.' });
    }
  }
  function file(res, dir, rel, cache) {
    const p = path.resolve(dir, decodeURIComponent(rel));
    if (!p.startsWith(path.resolve(dir) + path.sep) || path.basename(p).startsWith('.')) return send(res, 404, 'Not found');
    let st; try { st = fs.statSync(p); } catch (e) { return send(res, 404, 'Not found'); }
    if (!st.isFile()) return send(res, 404, 'Not found');
    return send(res, 200, fs.readFileSync(p), { 'content-type': TYPES[path.extname(p)] || 'application/octet-stream', 'cache-control': cache ? 'public, max-age=86400' : 'no-cache' });
  }
  return { handle, auth, licence, rules, db, config, pkg, sync, metrics, queue, lagNow };
}

/** v48: the institution's storage for /api/attempt. */
function attemptAdapter(db) {
  const hits = new Map();
  return {
    async getSession(id) { return db.getDoc('sessions', id); },
    async findSessions(pairs, limit) { return db.query('sessions', pairs.map(([f, v]) => [f, '==', v]), limit || 50); },
    async updateSession(id, patch) {
      const cur = db.getDoc('sessions', id); if (!cur) return;
      const next = mergeDoc(cur, patch, true); for (const [k, v] of Object.entries(patch)) if (v === null) delete next[k];
      db.putDoc('sessions', id, next);
    },
    async getExam(t) { return db.getDoc('exams', t); },
    async getKeys(t) { const d = db.getDoc('examKeys', t); return d && Array.isArray(d.answerKey) ? d.answerKey : null; },
    async setKeys(t, doc) { db.putDoc('examKeys', t, { ...(db.getDoc('examKeys', t) || {}), ...doc }); },
    async updateExam(t, patch) { const cur = db.getDoc('exams', t); if (cur) db.putDoc('exams', t, { ...cur, ...patch }); },
    async throttle(key, max, windowMs) {
      if (db.shared) { try { return db.sharedHit('attempt:' + key, max, windowMs); } catch (e) { /* this process's count below */ } }
      const now = Date.now(); let e = hits.get(key);
      if (!e || now - e.t > windowMs) { e = { t: now, n: 0 }; hits.set(key, e); }
      if (hits.size > 20000) hits.clear();
      return ++e.n <= max;
    }
  };
}

/** Full start-up: settings → package check → database → teacher list → licence → listen. */
function boot(env = process.env) {
  const { config, errors, warnings } = readConfig(env);
  for (const w of warnings) log('warning:', w);
  if (errors.length) { const e = new Error('Configuration problems:\n  - ' + errors.join('\n  - ')); e.exitCode = 2; throw e; }
  const pkg = readPackage(config.packageDir);
  if (!pkg.ok) { const e = new Error('Package check failed:\n  - ' + pkg.errors.join('\n  - ')); e.exitCode = 3; throw e; }
  let db;
  try { db = new DB(config.dataDir, config.db); } catch (e) { const x = new Error('Database problem: ' + e.message); x.exitCode = 4; throw x; }
  for (const w of db.warnings) log('warning:', w);
  try {
    const r = applyPackage(db, pkg, { allowDowngrade: config.allowDowngrade });
    if (r.applied) log(`Teacher list version ${pkg.manifest.allowlist.version} applied: ${r.added} added, ${r.removed} removed, ${r.total} in total.`);
  } catch (e) { db.close(); const x = new Error(e.message); x.exitCode = 5; throw x; }
  // v48: once, bring data saved by older versions up to date (answer keys out of exams, passwords hashed).
  try { const r = secureAll(db, attemptAdapter(db)); if (r) log(`v48 security update applied to existing data: ${JSON.stringify(r)}`); }
  catch (e) { log('warning: v48 data update did not finish, it will retry on the next start:', e.message); }
  // v49: camera snapshots are kept CAMSHOT_RETENTION_DAYS (default 90), then deleted at start-up and once a day.
  const pruneShots = () => { try {
    const days = Math.max(1, Number(process.env.CAMSHOT_RETENTION_DAYS || 90)), cut = Date.now() - days * 86400000;
    const n = db.deleteOlder('camShots', cut);                 // v49.2: without loading every picture into memory
    if (n) log(`Deleted ${n} camera snapshot(s) older than ${days} days.`);
  } catch (e) { log('warning: camera snapshot clean-up:', e.message); } };
  pruneShots(); setInterval(pruneShots, 86400000).unref();
  // v49.1: expired shared rate-limit counts (WORKERS > 1)
  const pruneLimits = () => { try { db.pruneLimits(); } catch (e) { /* next hour */ } };
  if (config.workers > 1 || config.role) { db.shared = true; pruneLimits(); setInterval(pruneLimits, 3600000).unref(); }
  return { config, pkg, db };
}

/** v49.1: a web process when WORKERS > 1 — the main process has already checked the package and updated the database. */
function bootWorker(env = process.env) {
  const { config } = readConfig(env);
  const pkg = readPackage(config.packageDir);
  const db = new DB(config.dataDir, config.db);
  db.shared = config.workers > 1 || !!config.role;
  return { config, pkg, db };
}

function serve(parts, { talksToGhum }) {
  const app = createApp(parts);
  if (talksToGhum) app.licence.start();
  else { app.licence.passive = true; setInterval(() => { try { app.licence.reloadFromDb(); } catch (e) { /* next time */ } }, 15000).unref(); }
  // v49.4: share this process's load through the database every 30 s (GHUM sees the sum at the next check-in)
  const lid = require('node:os').hostname().slice(0, 60) + ':' + process.pid;
  const pub = () => publishLoad(parts.db, lid, app.metrics, { lag: app.lagNow(), queued: app.queue.waiting });
  setTimeout(pub, 5000).unref(); setInterval(pub, 30000).unref();
  if (talksToGhum) setInterval(() => { try { parts.db.deleteOlder('_load', Date.now() - 3600000); } catch (e) { /* next hour */ } }, 3600000).unref();
  const srv = http.createServer((q, s) => { app.handle(q, s); });
  srv.keepAliveTimeout = 65000; srv.headersTimeout = 66000;            // fewer reconnects behind a proxy
  srv.listen(parts.config.port, parts.config.host, () => {
    if (!require('node:cluster').isWorker) log(`ExamFlow institution server ${SERVER_VERSION} for ${parts.pkg.manifest.institution.name} (${parts.pkg.manifest.institution.id}) on port ${parts.config.port}. Data: ${parts.config.dataDir}. Database: ${parts.db.describe()}`);
  });
  const stop = () => { srv.close(); app.licence.stop(); try { parts.db.close(); } catch (e) {} process.exit(0); };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
  return srv;
}

if (require.main === module) {
  loadDotEnv(process.env.EXAMFLOW_ENV_FILE || path.resolve(process.cwd(), '.env'));
  const cluster = require('node:cluster');
  let parts;
  const webRole = String(process.env.SERVER_ROLE || '').toLowerCase() === 'web';
  try { parts = cluster.isWorker || webRole ? bootWorker() : boot(); } catch (e) { console.error('ExamFlow server did not start.\n' + e.message); process.exit(e.exitCode || 1); }
  const n = parts.config.workers;
  if (cluster.isPrimary && parts.config.loadTestKey) log('warning: LOAD_TEST_KEY is set, so load-test traffic is not limited per network. Remove it from .env when the load test is finished.');
  if (cluster.isPrimary && n > 1) {
    // v49.1, WORKERS > 1: several web processes share the port; this main process only checks in with GHUM,
    // runs the daily clean-up and restarts a web process that stops.
    const app = createApp(parts);
    if (webRole) { app.licence.passive = true; } else app.licence.start();   // a "web" machine never talks to GHUM
    let stopping = false;
    for (let i = 0; i < n; i++) cluster.fork();
    cluster.on('exit', (w, code, sig) => { if (stopping) return; log(`web process ${w.process.pid} stopped (${sig || code}); starting a new one`); setTimeout(() => cluster.fork(), 1000); });
    log(`ExamFlow institution server ${SERVER_VERSION} for ${parts.pkg.manifest.institution.name} (${parts.pkg.manifest.institution.id}) on port ${parts.config.port} with ${n} web processes. Data: ${parts.config.dataDir}. Database: ${parts.db.describe()}`);
    if (parts.db.kind === 'sqlite' && n > 8) log('note: with SQLite, more than 8 web processes rarely helps; PostgreSQL scales further (see DATABASES.md).');
    const stop = () => { stopping = true; log('stopping'); for (const w of Object.values(cluster.workers)) w.process.kill('SIGTERM'); app.licence.stop(); setTimeout(() => { try { parts.db.close(); } catch (e) {} process.exit(0); }, 1500); };
    process.on('SIGTERM', stop); process.on('SIGINT', stop);
  } else {
    serve(parts, { talksToGhum: !cluster.isWorker && !webRole });
  }
}

module.exports = { createApp, boot, bootWorker, attemptAdapter };
