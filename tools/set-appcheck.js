#!/usr/bin/env node
'use strict';
/* v49.5: put your reCAPTCHA v3 site key into ExamFlow for Firebase App Check (the bot check).
     node tools/set-appcheck.js 6Lc...your-site-key        turn it on (a reCAPTCHA v3 key)
     node tools/set-appcheck.js 6Lc... --enterprise        turn it on with a reCAPTCHA Enterprise key
     node tools/set-appcheck.js off                         turn it off again
   The site key is public (it is meant to be in the page). Never put the reCAPTCHA SECRET key anywhere in the repo:
   it goes only into Firebase Console → App Check. Then upload index.html to GitHub. Full steps: docs/SECURITY-v48.md → v49.5. */
const fs = require('fs'), path = require('path');
const arg = String(process.argv[2] || '').trim();
const key = arg === 'off' ? '' : arg;
if (arg !== 'off' && !/^[A-Za-z0-9_-]{30,60}$/.test(key)) { console.error('Usage: node tools/set-appcheck.js <reCAPTCHA v3 site key>   (or: off)'); process.exit(2); }
const p = path.resolve(__dirname, '..', 'index.html');
const prov = process.argv.includes('--enterprise') ? 'enterprise' : 'v3';
const s = fs.readFileSync(p, 'utf8'), re = /const EF_APPCHECK_SITE_KEY='[A-Za-z0-9_-]*', EF_APPCHECK_PROVIDER='(v3|enterprise)';/;
if (!re.test(s)) { console.error('index.html has no EF_APPCHECK_SITE_KEY line (is this ExamFlow v49.5 or later?)'); process.exit(1); }
fs.writeFileSync(p, s.replace(re, `const EF_APPCHECK_SITE_KEY='${key}', EF_APPCHECK_PROVIDER='${prov}';`));
console.log(key ? 'Bot check key set in index.html. Upload index.html to GitHub, then set APPCHECK=monitor on Vercel and redeploy.' : 'Bot check turned off in index.html. Upload index.html to GitHub.');
