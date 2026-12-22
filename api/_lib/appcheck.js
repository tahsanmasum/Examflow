'use strict';
/* v49.5: Firebase App Check for ExamFlow's own APIs. The page gets a short-lived token proving it is the real
   ExamFlow page in a real browser (reCAPTCHA v3, invisible) and sends it as X-Firebase-AppCheck.
   Vercel environment variable APPCHECK:
     off      (default) nothing is checked
     monitor  tokens are checked and requests without a valid one are reported on the Security page, but allowed
     enforce  requests without a valid token are refused (401)
   Firestore checks the same tokens once you press "Enforce" for Cloud Firestore in Firebase → App Check. */
const crypto = require('node:crypto');
function appCheckGate({ verify, report, mode = () => 'off' }) {
  const ok = new Map();   // sha256(token) → expiry: verify each token once per copy, not on every request
  return async function check(req, route) {
    const m = mode();
    if (m !== 'monitor' && m !== 'enforce') return { ok: true, mode: 'off' };
    const token = String(req.headers['x-firebase-appcheck'] || '');
    const ip = String(req.headers['x-real-ip'] || req.headers['x-forwarded-for'] || (req.socket && req.socket.remoteAddress) || '').split(',')[0].trim();
    let why = null;
    if (!token) why = 'missing';
    else if (token.length > 4096) why = 'invalid';
    else {
      const h = crypto.createHash('sha256').update(token).digest('hex'); const exp = ok.get(h);
      if (!(exp && exp > Date.now())) {
        try { const r = await verify(token); const until = Math.min(Date.now() + 10 * 60000, r && r.token && r.token.exp ? r.token.exp * 1000 : Date.now() + 5 * 60000);
          if (ok.size > 20000) ok.clear(); ok.set(h, until); }
        catch (e) { why = 'invalid'; }
      }
    }
    if (!why) return { ok: true, mode: m };
    if (report) report({ ip, route, reason: why, ua: String(req.headers['user-agent'] || '').slice(0, 160) });
    return { ok: m !== 'enforce', mode: m, reason: why };
  };
}
module.exports = { appCheckGate };
