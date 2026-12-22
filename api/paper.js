'use strict';
// GET /api/paper?t=TOKEN — v49: an exam's question paper WITHOUT the answer key, cached on Vercel's CDN for a few
// seconds, so a whole class opening an exam at once costs a handful of database reads instead of one per student.
const { attempt } = require('./_lib/prod');
const { publicExam } = require('./_lib/attempt-core');
const { limited, ipOf } = require('./_lib/http');
module.exports = async (req, res) => {
  const send = (status, obj, cache) => { res.statusCode = status; res.setHeader('content-type', 'application/json; charset=utf-8'); res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('cache-control', cache || 'no-store'); res.end(JSON.stringify(obj)); };
  try {
    if (req.method !== 'GET') return send(405, { ok: false, error: 'Use GET.' });
    const t = String((new URL(req.url, 'http://x')).searchParams.get('t') || '');
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(t)) return send(404, { ok: false, error: 'Unknown exam.' });
    // v49.5: the CDN answers almost every request; one address asking for many different (made-up) exam codes,
    // which the CDN can't answer, gets a burst of 300 and then about 75 a minute, so it can't run up database reads
    if (limited('g:' + ipOf(req), 300, 4 * 60000, req)) return send(429, { ok: false, error: 'Too many requests.' });
    const exam = await attempt().getExam(t);
    if (!exam) return send(404, { ok: false, error: 'Unknown exam.' }, 'public, s-maxage=10');
    // 15 s on the CDN, then served stale for up to a minute while it refreshes: an edit reaches students within seconds.
    return send(200, { ok: true, exam: publicExam(exam), at: Date.now() }, 'public, max-age=0, s-maxage=15, stale-while-revalidate=60');
  } catch (e) {
    return send(503, { ok: false, error: 'Paper service unavailable.' });
  }
};
