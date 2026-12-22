# ExamFlow v48: security update

v48 fixes the problems found in the security audit of v47. Every existing feature still works the same way for teachers and students; what changed is **who can see what**, and **who decides a score**.

## What changed

### Exams and attempts (cloud and institution servers)

| Before (v47) | Now (v48) |
|---|---|
| The answer key was stored inside the exam, so every student's browser received it. | The key is stored apart (`examKeys/{token}`), readable only by the exam's teacher and the admin. Students' browsers never receive it. |
| The student's browser calculated its own score and saved it. | The server marks multiple-choice answers when the attempt is submitted (`/api/attempt`). A score written by a browser is ignored. A teacher's marks are never overwritten. |
| Anyone could list every attempt (names, answers, scores, camera snapshots, one-time passwords). | Nobody can list attempts except the exam's teacher and the admin. A student's browser reads and writes only its own attempt, by an unguessable ID (`SX-` + 26 random characters). |
| One-time passwords were stored as plain text and checked in the browser. | Only a salted, stretched hash is stored. Switching device and reviewing a script are checked on the server, with limits on repeated wrong passwords. |
| Exam codes, switch codes and attempt IDs came from `Math.random()` (guessable). | They come from the browser's cryptographic generator; exam codes are 10 characters. |
| The "already used" check on class lists read every attempt of the exam. | The server answers it, and only for rolls on the class list. |
| Attempts didn't record their teacher, and a deleted exam's code could be taken over by another teacher (institution servers). | Every attempt is linked to its exam's teacher; a code with attempts still stored can't be reused by someone else. |
| Some inline buttons placed text inside a quoted argument with HTML escaping only. | They use JavaScript-safe escaping (`escJ`). |
| Feedback documents could carry extra fields. | Only the form's own fields are accepted. |

### Admin Monitor and the control plane (cloud)

- Security-relevant records (institutions, servers, packages, registration codes, teacher lists, admins and their sessions and roles) are never served from the short read cache, so a reset, revoke or removal applies on every server instance at once.
- Server check-ins are replay-safe under load: the same signed message sent twice at once is accepted once, and a check-in can no longer overwrite a teacher list, licence change or reset saved at the same moment (transactions).
- Package records (download, delivery, revoke, install reports) and institution details, overrides and sync state are updated in transactions.
- A team member with only "edit users" can no longer change another admin's account; undoing an emergency kill switch needs the emergency permission; an Admin Monitor session can't be taken over by another admin; removing an admin also ends their Firebase sign-in; failing to end a sign-in is reported as an error.
- Verified sign-ins are remembered for 15 seconds instead of a minute, and forgotten at once when an account is revoked or changed.
- Email addresses with backticks, backslashes or brackets are refused.
- The Admin Monitor's attempt totals read at most 20,000 attempts per page load (`ADMIN_MAX_ATTEMPTS` to change).
- Security Center: two new checks (rules published, existing data secured) and the **Secure existing data** button.

### Institution servers (server 1.3.0)

- The same exam and attempt protections, enforced by the server's own rules, plus `/api/attempt`.
- Data saved by earlier versions is updated once at start-up (keys moved, passwords hashed, attempts linked).
- OIDC: an `email_verified` of `"False"` in any letter case is refused.
- Installers: nginx passes only the real client address; Kubernetes pods get no service-account token; Podman listens on the right address in each network mode; on macOS `.env` is no longer readable by every account; the Ubuntu setup only carries settings over from real, root-owned files; `.dockerignore` keeps secrets and databases out of images.

## Deploying v48 (owner)

Do this **outside exam times**. Students who are in the middle of an exam during the switch should reload the page and continue; their answers are kept on their device.

1. **Vercel environment variable.** The new `/api/attempt` uses the same Firebase service account as the Admin Monitor. Check that `FIREBASE_SERVICE_ACCOUNT` is set (Vercel → Project → Settings → Environment Variables). Without it students can still take exams, but scores appear only on the teacher's monitor and the device-switch and review links don't work.
2. **Upload the files** to GitHub (see `HOW-TO-UPLOAD.txt` in the update folder). Vercel deploys automatically.
3. **Publish the Firestore rules**: Firebase Console → Firestore Database → Rules → paste `firestore.rules` → Publish.
4. **Secure existing data**: open the Admin Monitor → Security → **Secure existing data**, and wait until it says Done. (Each teacher's first sign-in also does this for their own exams, so nothing breaks if you're late, but run it once anyway.)
5. Optional: in Google Cloud → Firestore → Time-to-live, add a policy on collection `attemptThrottle`, field `exp`, so old rate-limit counters delete themselves.
6. Optional: delete the stray files `console.js`, `_lib/console.js` from the root of the GitHub repository. They are copies of server code that the site serves publicly (no secrets, but they shouldn't be there).

Institutions: send each institution a new package (server 1.3.0). Their IT installs it like any new version; see `UPGRADE.md`.

## v49.2: audit of the v49 and v49.1 changes

A focused audit of everything added in v49 and v49.1 (live messages, separate camera snapshots, the CDN question paper, server time, "only what changed" Live Monitor requests, busy-server protection, several web processes, shared limits, the load test, and the raised limits for school networks). Each finding was reproduced with dummy data before it was fixed, and each fix has a test.

| # | Severity | Finding | Fix |
|---|---|---|---|
| 1 | **High** | A student's browser could store a doctored "camera snapshot" whose picture address broke out of the `<img>` tag. When the teacher opened that student's violations window, the student's script ran in the teacher's signed-in browser (reproduced: it ran). Present since camera monitoring (v39) through snapshots kept inside the attempt; v49's separate snapshot documents were a second way in. | The window shows only plain base64 pictures, and escapes them. Firestore rules: a snapshot must be a plain picture, and a student can no longer put snapshots inside the attempt. Institution server: the same check on snapshot documents, and doctored pictures inside attempts are dropped. |
| 2 | Medium | v49.1 raised the per-network limits on reviewing a graded script, so one network could try passwords for many students at once. Each student's script still allowed 8 tries per 10 minutes — about 1,150 a day — and one-time passwords can be as short as 4 characters, with rolls often on the public class list. | At most 30 tries a day per student's script, and 30 a day per device-switch code, on top of the 10-minute limits. |
| 3 | Medium | The institution server's daily snapshot clean-up loaded every stored snapshot into memory, at start-up too. After large exams this could stop the server from starting (measured: about 100 MB per 1,000 large snapshots). | Old snapshots are deleted by the database itself without being loaded. |
| 4 | Low | The Exam Calendar (Admin Monitor) showed exam titles and teacher names to team members who only had "see system health". | It needs "see cloud exams" (`activity.view`), like the other pages with exam details. |
| 5 | Low | There was no limit on how many snapshot documents one attempt could add (storage growth). | 60 per attempt: counted by the institution server on the attempt (students can't reset it); the browser stops at 60 in the cloud. |
| 6 | Low | `delete-test-attempts` recognised load-test attempts only by their name, which a real student could copy. `LOAD_TEST_KEY` could be left on unnoticed. | Load-test attempts carry a marker the clean-up requires; the server log warns while `LOAD_TEST_KEY` is set. |

Also fixed while auditing: snapshots stored separately now refresh when the teacher reopens a student's window during the exam; grading retries no longer repeat a review that was refused for too many tries.

Not changed (by design, unchanged since before v48): anyone with an exam's code can read its class list (names and rolls), because students pick their name from it.

## v49.5: bots, floods and abuse

What it protects against, and how. Nothing here costs money.

| Attack | Protection | Where |
|---|---|---|
| One machine flooding an API | **Token buckets** on every API route: a burst (a class opening an exam together) passes, a steady flood is held to a rate and told "too many requests" (429). Replaces the fixed one-minute windows, which let an attacker send double at each window's edge. Attempts: 600 at once, then 10 a second per address. | `api/_lib/bucket.js`, `http.js` |
| Made-up exam codes to run up database reads | `/api/paper`: the CDN answers real codes; one address asking for many unknown codes gets 300, then about 75 a minute. `/api/health` is answered from the CDN for 15 s and limited to 60 a minute. | `api/paper.js`, `api/health.js` |
| Scripts pretending to be the ExamFlow page | **Firebase App Check** (reCAPTCHA, invisible to students): the page proves it is the real page in a real browser. ExamFlow's APIs check the proof when `APPCHECK=monitor` (report only) or `enforce` (refuse); Firestore checks it once you press Enforce in Firebase. Off until you add a key (below). | `api/_lib/appcheck.js`, page |
| Junk or huge attempts written straight to Firestore | **Rules limits**: an attempt has at most 100 fields, 5,000 answers, 3,000 warnings and 5,000 questions; name, roll and class fields are short text. Feedback fields are short. The visit counter only goes up by one at a time. Same limits on institution servers. | `firestore.rules` (marker `ef-security-v49.5`), `rules.js` |
| Clickjacking, content sniffing, abuse of browser features | **Security headers** on every page: HSTS, `X-Frame-Options`/`frame-ancestors 'self'`, `nosniff`, `object-src 'none'`, `base-uri 'self'`, and a Permissions-Policy that allows only the camera (exam monitoring) and fullscreen. | `vercel.json`, institution `server.js` |
| Seeing an attack | **Admin Monitor → Security → Blocked traffic**: addresses that hit the limits or failed the bot check (each listed once per 10 minutes, at most 20 entries a minute, so an attack can't turn into a flood of database writes). Alerts: "Possible bot or flood" (one address for 30+ minutes) and "Many addresses blocked" (20+ in an hour). | `mod-ops.js`, page |
| Institution servers (1.4.5) | A per-address flood limit (`IP_BURST` 5,000, then `IP_RATE` 1,000 a second: a whole lab behind one address fits); behind a proxy the client address is now the entry the proxy added (`TRUST_PROXY_HOPS`), so made-up `X-Forwarded-For` values can't dodge the sign-in limits; the load-test key is compared in constant time; the same headers and attempt limits as the cloud. | `server.js`, `config.js`, `rules.js`, `bucket.js` |

Already in place from v48–v49.2 and unchanged: password-guessing limits stored in the database (8 tries in 10 minutes, 30 a day per code or student), answer keys only on the server, unguessable attempt IDs, hashed one-time passwords, server-side grading, verified admin sign-in with recent re-authentication, signed institution packages.

### Turning on the bot check (Firebase App Check)

**Know the free limit first.** reCAPTCHA is free for 10,000 checks a month (roughly one per student or teacher visit). Past that, without billing, Google stops issuing checks until the next month: in watch-only mode nothing breaks, but in **enforce** mode real students would be refused. So: watch-only now; enforce after you move to Blaze and turn on reCAPTCHA billing (Google's price list: a flat monthly fee from 10,001 to 100,000 checks), or for a few hours during an attack.

1. Make a key: Google Cloud Console (same Google account as Firebase) → **reCAPTCHA** → create a **score-based** key for the web, domains `examflow-tahcreations.vercel.app` (and your own domain later). Or a classic reCAPTCHA v3 key at google.com/recaptcha/admin. You get a **site key** (public) and a **secret** (private).
2. Firebase Console → **App Check** → Apps → your web app → register with **reCAPTCHA** (v3 key) or **reCAPTCHA Enterprise**, and paste what it asks for. Put the secret only there: never in the repo, a file or a chat.
3. On your Mac, in the repo folder: `node tools/set-appcheck.js <site key>` (add `--enterprise` for an Enterprise key). Upload `index.html` to GitHub.
4. Vercel → Settings → Environment Variables → `APPCHECK` = `monitor` → redeploy.
5. For a few days, watch **Admin Monitor → Security → Blocked traffic** and Firebase → App Check → APIs → **Cloud Firestore** (verified vs. unverified requests). Real users should all be verified.
6. Later (Blaze + reCAPTCHA billing): `APPCHECK` = `enforce` on Vercel, and **Enforce** for Cloud Firestore in Firebase → App Check. Scripts are then refused everywhere. The cloud load test (`tools/cloud-load-test.js`) needs a test project without enforcement.

To turn it off: `node tools/set-appcheck.js off`, upload `index.html`, set `APPCHECK=off` (and un-enforce Firestore).

### Free settings worth turning on (5 minutes, in consoles)

- Firebase → Authentication → Settings → **User account management → Email enumeration protection: on** (stops scripts from finding out which emails have accounts).
- Firebase → Authentication → Settings → **Authorized domains**: only your ExamFlow address(es) and `localhost`.
- Google Cloud Console → APIs & Services → Credentials → the "Browser key" Firebase made → **Application restrictions: Websites** → your ExamFlow address(es). The key stays public, but other sites can't use it from a browser.
- Vercel → your project → **Firewall**: watch traffic; block an address or a country there during an attack (Vercel's own DDoS protection is always on).
- Turn on 2-step verification for the Google account that owns Firebase, Vercel and GitHub.

### Not covered (and why)

- **A daily cap on new attempts per exam in the cloud**: Firestore rules can't count. App Check in enforce mode is the answer for scripts; the size limits cap what each junk attempt can cost.
- **Time limits enforced by the database**: an attempt's start time and duration come from the student's browser. Locking them in the rules risked refusing real saves after a device switch or a long offline period, so it is left to the teacher's monitor and the server's submit time.
- **A full web application firewall**: Vercel's paid firewall rules are not used; its free DDoS protection and the limits above are.

## Known limits

- Very old share links that carried the whole exam inside the address (`?ed=…`) open, but attempts made from them can't be saved any more (they never had a stored exam). Every link made since the short links were introduced (`?e=CODE`) works.
- Camera snapshots are still saved inside the attempt; they are readable only through that attempt's own ID, its teacher and the admin. (v49 moves them to separate storage.)
