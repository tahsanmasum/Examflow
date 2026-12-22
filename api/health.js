'use strict';
// GET /api/health — v49.4: for an uptime checker (UptimeRobot, Better Stack…). 200 when the site and its database
// answer, 503 when the database doesn't. One small database read per check (an exam code that doesn't exist:
// Firestore refuses record names like __x__, so the check must use an ordinary one); nothing private in the answer.
const { attempt } = require('./_lib/prod');
const { limited, ipOf } = require('./_lib/http');
const VERSION = require('../package.json').version;
module.exports = async (req, res) => {
  // v49.5: answered from Vercel's CDN for 15 s, so a flood of checks costs no database reads; one address is held to 60 a minute
  if (limited('h:' + ipOf(req), 60, 60000, req)) { res.statusCode = 429; res.setHeader('retry-after', '30'); return res.end('{"ok":false,"error":"Too many requests."}'); }
  const t0 = Date.now(); let db = 'ok';
  try { await Promise.race([attempt().getExam('EX-HEALTHCHECK'), new Promise((_, r) => setTimeout(() => r(new Error('timeout')), 5000))]); } catch (e) { db = 'error'; }
  res.statusCode = db === 'ok' ? 200 : 503;
  res.setHeader('content-type', 'application/json; charset=utf-8'); res.setHeader('cache-control', db === 'ok' ? 'public, max-age=0, s-maxage=15' : 'public, max-age=0, s-maxage=5'); res.setHeader('x-content-type-options', 'nosniff');
  res.end(JSON.stringify({ ok: db === 'ok', database: db, ms: Date.now() - t0, version: VERSION, time: new Date().toISOString() }));
};
