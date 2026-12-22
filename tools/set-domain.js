#!/usr/bin/env node
'use strict';
/* v49.4: switch ExamFlow to your own domain in one step.
     node tools/set-domain.js exam.ghum.com
   Replaces the current site address in index.html (search and share tags), sitemap.xml, robots.txt, the
   institution page and the READMEs, then lists the files it changed: upload those to GitHub.
   Also do, by hand: Vercel → Settings → Domains → add the domain; Vercel → Environment Variables →
   PUBLIC_BASE_URL=https://<domain>; Firebase → Authentication → Settings → Authorized domains → add the domain. */
const fs = require('fs'), path = require('path');
const root = path.resolve(__dirname, '..');
const next = String(process.argv[2] || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
if (!/^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(next)) { console.error('Usage: node tools/set-domain.js your-domain.com'); process.exit(2); }
const FILES = ['index.html', 'sitemap.xml', 'robots.txt', 'README.md', 'README-repo.md', 'api/_institution/public/index.html', 'docs/institutions.md', 'assets/banner.svg'];
const cur = (() => { const m = fs.readFileSync(path.join(root, 'index.html'), 'utf8').match(/<link rel="canonical" href="https:\/\/([^/"]+)/); return m ? m[1] : 'examflow-tahcreations.vercel.app'; })();
if (cur === next) { console.log('Already set to ' + next + '.'); process.exit(0); }
const changed = [];
for (const f of FILES) {
  const p = path.join(root, f); if (!fs.existsSync(p)) continue;
  const s = fs.readFileSync(p, 'utf8'); const t = s.split(cur).join(next);
  if (t !== s) { fs.writeFileSync(p, t); changed.push(f + ' (' + (s.split(cur).length - 1) + ')'); }
}
console.log(`Site address changed from ${cur} to ${next} in:\n  ` + (changed.join('\n  ') || 'no files'));
console.log('\nNext: upload those files to GitHub, then in Vercel add the domain and set PUBLIC_BASE_URL=https://' + next + ',\nand in Firebase → Authentication → Settings → Authorized domains add ' + next + '.');
