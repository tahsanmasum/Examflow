'use strict';
/* HTTP layer for the control plane, shared by the Vercel functions and the local test server. */
const { CPError } = require('./cp');

async function readJson(req, max = 2_500_000) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body;   // Vercel already parsed it
  if (typeof req.body === 'string') { let v; try { v = JSON.parse(req.body); } catch (e) { throw new CPError('Invalid JSON.'); } return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; }
  const chunks = []; let n = 0;
  for await (const c of req) { n += c.length; if (n > max) throw new CPError('Request too large.', 413); chunks.push(c); }
  let v; try { v = n ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; } catch (e) { throw new CPError('Invalid JSON.'); }
  // a body of null, a number or a list is not a request: treat it as an empty one (the handlers then answer 400/404)
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
}
function sendJson(res, status, obj) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.setHeader('x-content-type-options', 'nosniff');
  res.end(JSON.stringify(obj));
}
// v49.5: token buckets instead of fixed windows (see bucket.js). limited(key, max, windowMs) keeps its meaning:
// up to `max` at once, refilled at max per windowMs. The first block of each address is reported to the
// Admin Monitor's Security page (through setBlockSink, wired in prod.js).
const { Buckets, blockReporter } = require('./bucket');
const buckets = new Buckets();
let report = blockReporter(null);
function setBlockSink(fn) { report = blockReporter(fn); }
// v49.5: Firebase App Check on ExamFlow's own APIs (appcheck.js). Off unless prod.js sets a gate.
let appGate = null;
function setAppCheck(gate) { appGate = gate; }
async function botCheck(req, res, route, extra = {}) {
  if (!appGate) return true;
  const r = await appGate(req, route).catch(() => ({ ok: true }));
  if (r.ok) return true;
  sendJson(res, 401, { ok: false, error: 'This request did not come from the ExamFlow page. Reload the page and try again.', code: 'app_check', ...extra });
  return false;
}
const ROUTES = { a: 'admin', m: 'me', p: 'reports', i: 'institution check-in', r: 'institution registration', t: 'attempt', g: 'paper', h: 'health' };
function limited(key, max, windowMs, req) {
  if (buckets.take(key, max, max * 1000 / windowMs)) return false;
  const i = key.indexOf(':'); report({ ip: key.slice(i + 1), route: ROUTES[key.slice(0, i)] || key.slice(0, i), ua: req ? String(req.headers['user-agent'] || '').slice(0, 160) : '' });
  return true;
}

// Vercel sets x-real-ip / x-forwarded-for itself (a client can't choose them); the socket address is the local-test fallback.
const ipOf = req => String(req.headers['x-real-ip'] || req.headers['x-forwarded-for'] || req.socket && req.socket.remoteAddress || '').split(',')[0].trim();
const newRequestId = () => 'req_' + require('node:crypto').randomBytes(9).toString('base64url');

/** /api/admin: verifyToken(idToken) → decoded Firebase token; con(): the AdminConsole. */
function adminHandler({ con, verifyToken, warm }) {
  return async (req, res) => {
    const requestId = newRequestId();
    try {
      if (req.method === 'GET' && /[?&]warm=1\b/.test(req.url || '') && warm) { try { await warm(); } catch (e) { /* not configured yet */ } return sendJson(res, 200, { ok: true, warm: true }); }
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'Use POST.' });
      const ip = ipOf(req);
      if (limited('a:' + ip, 300, 60000, req)) return sendJson(res, 429, { ok: false, error: 'Too many requests. Wait a minute.', requestId });
      if (!(await botCheck(req, res, 'admin', { requestId }))) return;
      const h = String(req.headers.authorization || '');
      if (!h.startsWith('Bearer ')) return sendJson(res, 401, { ok: false, error: 'Sign in as an ExamFlow admin.', code: 'unauthenticated', requestId });
      const c = await con();
      let decoded;
      try { decoded = await verifyToken(h.slice(7)); }
      catch (e) {
        if (e instanceof CPError) throw e;
        await c.securityEvent('admin.denied', { ip, ua: String(req.headers['user-agent'] || '').slice(0, 200), code: 'bad_token' }).catch(() => {});
        throw new CPError('Your sign-in has expired or was revoked. Sign in again.', 401, 'unauthenticated');
      }
      const admin = await c.resolveAdmin(decoded, { ip, ua: String(req.headers['user-agent'] || ''), sessionId: String(req.headers['x-ef-session'] || '') || null, requestId });
      const body = await readJson(req);
      const out = await c.act(admin, body);
      if (out && Buffer.isBuffer(out.zip)) {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/zip');
        res.setHeader('content-disposition', `attachment; filename="${out.filename}"`);
        res.setHeader('x-package-sha256', out.sha256);
        res.setHeader('cache-control', 'no-store');
        return res.end(out.zip);
      }
      return sendJson(res, 200, { ok: true, requestId, ...out });
    } catch (e) {
      if (e instanceof CPError) return sendJson(res, e.status, { ok: false, error: e.message, code: e.code, requestId });
      console.error('admin api error', requestId, e);
      try { const c = await con(); await c.errorEvent('admin-api', 'unhandled', e); } catch (x) { /* nothing more to do */ }
      return sendJson(res, 500, { ok: false, error: 'Server error (' + requestId + '). Nothing was changed unless a later reload shows otherwise.', code: 'server_error', requestId });
    }
  };
}
/** /api/me: any signed-in ExamFlow user, about themselves only (inbox, own feature overrides, admin menu). */
function meHandler({ con, verifyToken }) {
  return async (req, res) => {
    try {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'Use POST.' });
      const ip = ipOf(req);
      if (limited('m:' + ip, 120, 60000, req)) return sendJson(res, 429, { ok: false, error: 'Too many requests.' });
      if (!(await botCheck(req, res, 'me'))) return;
      const h = String(req.headers.authorization || '');
      if (!h.startsWith('Bearer ')) return sendJson(res, 401, { ok: false, error: 'Sign in first.', code: 'unauthenticated' });
      let decoded; try { decoded = await verifyToken(h.slice(7)); } catch (e) { return sendJson(res, 401, { ok: false, error: 'Sign in again.', code: 'unauthenticated' }); }
      const body = await readJson(req, 20_000);
      const out = await (await con()).me(decoded, body);
      return sendJson(res, 200, { ok: true, ...out });
    } catch (e) {
      if (e instanceof CPError) return sendJson(res, e.status, { ok: false, error: e.message, code: e.code });
      console.error('me api error', e);
      return sendJson(res, 500, { ok: false, error: 'Server error.' });
    }
  };
}
/** /api/public: no sign-in. Only accepts small, anonymous error reports from the app. */
function publicHandler({ con }) {
  return async (req, res) => {
    try {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'Use POST.' });
      const ip = ipOf(req);
      if (limited('p:' + ip, 20, 60000, req)) return sendJson(res, 429, { ok: false, error: 'Too many reports.' });
      if (!(await botCheck(req, res, 'reports'))) return;
      const b = await readJson(req, 8_000);
      if (b.action !== 'error') return sendJson(res, 404, { ok: false, error: 'Unknown action.' });
      const s = (v, n) => typeof v === 'string' ? v.slice(0, n) : null;
      const c = await con();
      await c.store.add('cpErrors', { t: c.now(), source: 'app', where: s(b.page, 40), message: s(b.message, 300), file: s(String(b.file || '').replace(/[?#].*$/, ''), 120), line: Number.isInteger(b.line) ? b.line : null,
        version: s(b.version, 30), build: s(b.build, 20) });
      return sendJson(res, 200, { ok: true });
    } catch (e) { return sendJson(res, 400, { ok: false, error: 'Bad report.' }); }
  };
}
function instHandler({ cp }) {
  return async (req, res) => {
    try {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'Use POST.' });
      const ip = ipOf(req);
      const c = await cp(); let lim = 120; try { if (c.rateLimit) lim = await c.rateLimit(); } catch (e) { /* default */ }
      if (limited('i:' + ip, lim, 60000, req)) return sendJson(res, 429, { ok: false, error: 'Too many requests. Slow down.' });
      const body = await readJson(req, 200_000);
      if (body.action === 'register' && limited('r:' + ip, 10, 15 * 60000, req)) return sendJson(res, 429, { ok: false, error: 'Too many registration attempts. Wait 15 minutes.' });
      const out = await (await cp()).inst(body, ip);
      return sendJson(res, 200, { ok: true, ...out });
    } catch (e) {
      if (e instanceof CPError) return sendJson(res, e.status, { ok: false, error: e.message, code: e.code });
      console.error('inst api error', e);
      return sendJson(res, 500, { ok: false, error: 'Server error.' });
    }
  };
}
/** /api/attempt (v48): students' attempt service — grading, device switch, review, used rolls. No sign-in, except
    'claim', which a signed-in teacher calls once to bring their pre-v48 data up to date. */
function attemptHandler({ attempt, verifyToken }) {
  const core = require('./attempt-core');
  return async (req, res) => {
    try {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'Use POST.' });
      const ip = ipOf(req);
      if (limited('t:' + ip, 600, 60000, req)) return sendJson(res, 429, { ok: false, error: 'Too many requests. Wait a minute.', code: 'throttled' });
      if (!(await botCheck(req, res, 'attempt'))) return;
      const body = await readJson(req, 20_000);
      let uid = null;
      if (body && body.action === 'claim') {
        const h = String(req.headers.authorization || '');
        if (!verifyToken || !h.startsWith('Bearer ')) return sendJson(res, 401, { ok: false, error: 'Sign in first.', code: 'unauthenticated' });
        try { uid = (await verifyToken(h.slice(7))).uid; } catch (e) { return sendJson(res, 401, { ok: false, error: 'Sign in again.', code: 'unauthenticated' }); }
      }
      const out = await core.handle(await attempt(), body, { ip, uid });
      return sendJson(res, out.status, out.body);
    } catch (e) {
      if (e instanceof CPError) return sendJson(res, e.status, { ok: false, error: e.message, code: e.code });
      console.error('attempt api error', e);
      return sendJson(res, 500, { ok: false, error: 'Server error. Your answers are saved; try again in a moment.', code: 'server_error' });
    }
  };
}
module.exports = { adminHandler, meHandler, publicHandler, instHandler, attemptHandler, readJson, sendJson, ipOf, limited, setBlockSink, setAppCheck };
