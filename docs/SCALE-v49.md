# ExamFlow v49: scale and reliability

v49 makes ExamFlow hold up when a whole class (or several) takes an exam at the same moment, on weak connections. Nothing from v48 was removed, and every new part has its own switch in **Admin Monitor → Feature Controls**. With a switch off, that part behaves exactly as in v48.

No paid service is used. Everything runs on what ExamFlow already had: Vercel, Firebase Auth and Firestore (Spark plan) for the cloud, and the institution server for institutions.

## What's new

| Part | Switch | What it does | Where it runs |
|---|---|---|---|
| Reliable saving | `exam.reliableSave` | Answers are written to the student's browser first, then sent with automatic retries (1, 2, 4, 8… up to 30 s). Saves happen 2.5 s after the last change (at most one every 3 s), and a class's first saves are spread over 1–5 s. The student sees a small badge: **Saved**, **Saved on this device · syncing**, **retrying**, or **Offline**. Leaving the tab sends what's waiting. | Student's browser |
| Live messages and extra time | `exam.liveControl` | Live Monitor → **During the exam**: send a message to every student taking the exam, or give everyone extra minutes. Students who switch device mid-exam get the extra time too; students who start later don't. Stored in a small record, `examLive/{exam code}`, so students never re-download the whole exam. | Teacher's browser; students listen (cloud) or check every 15 s (institution) |
| Waiting room | `exam.waitingRoom` | A student who opens the link before the join window (5 minutes before the start, unchanged) sees a countdown instead of "not started yet". At the opening time the page opens the exam by itself, spread over 0–4 s across the class. Uses the server's clock, so a wrong phone clock doesn't matter. | Student's browser |
| Fast paper loading (cloud) | `exam.fastPaper` | The question paper, **never the answer key**, is served by `/api/paper` and cached on Vercel's CDN for 15 seconds. A class of 500 opening the exam together costs a handful of database reads instead of 500. If the cached copy looks closed, not open yet or deleted, the browser asks the database itself, so a reopened exam is never refused. Teachers always read the database. | Vercel CDN + `api/paper.js` |
| Camera snapshots stored separately | (follows `camera.monitoring`) | Each snapshot is its own small record in `camShots` instead of being inside the attempt, so the Live Monitor no longer re-downloads pictures every time an answer changes. The teacher's violations window loads them when it opens. Until the v49 rules are published, snapshots are kept inside the attempt as before. | Student's browser; rules |
| Integrity report | `results.integrity` | Live Monitor → **Integrity report**: a score per student (starts at 100; each warning lowers it — camera alerts by severity, leaving the exam window counts most) and pairs of students who chose the **same wrong option** on many questions (at least 3, or 20% of the paper). A guide for review, not proof. | Teacher's browser (no AI, no API) |
| Exam calendar | (Admin Monitor permission `health.view`) | **Admin Monitor → Operations → Exam Calendar**: exams running now, exams opening in the next 7 days, students expected per hour, the busiest hour, and a warning for hours with 500+ students so releases avoid them. | `api/admin` (`calendar.get`) |
| Server clock | — | `/api/attempt` action `time` returns the server's time; the waiting room uses it. | `api/attempt` |

Institution server 1.4.0 also deletes camera snapshots after 90 days (`CAMSHOT_RETENTION_DAYS`).

## v49.1: many students at once

| Change | Where | Effect |
|---|---|---|
| **Light saving** (switch `exam.lightSave`, on) | every build | Answers stay on the device and go to the server every 15 s and on submit, instead of every 3 s: about 5× fewer writes. In the cloud that is also 5× less of the free Firestore quota. A student who switches device mid-exam can lose up to the last 15 s of answers. |
| **Live Monitor: only what changed** | institution server | After the first full list, the monitor asks for attempts changed since its last look, without their unchanged question lists. With 10,000 students that is about 4× fewer records, and far smaller ones. |
| **Classroom networks** | both | Device switching, script review and roll checks allowed far more requests per internet address (a whole lab shares one). The limits that stop password guessing — per switch code, per student — are unchanged. Large classes (200+ on the list) share a 3-second copy of the "already used rolls" list. |
| **Busy server** | institution server | When the server falls more than `BUSY_LAG_MS` behind, students' background saves are asked to wait 5 s (their browser keeps the answers and retries); starting, submitting, grading and teachers are never held back. Grading requests retry by themselves if the server is busy. |
| **Several web processes** | institution server | `WORKERS=auto` runs one web process per CPU core on the same port; only the main process talks to GHUM and runs clean-ups. |
| **Compressed page** | institution server | The 1.4 MB page is sent as ~450 KB, and not re-sent when unchanged (the waiting room's reload costs nothing). |
| **Load test** | institution server | `cli.js load-test` simulates thousands of students on a test exam and reports how the server coped; `cli.js delete-test-attempts` removes them. |

Measured with that load test on a 2-core machine also running the test (SQLite, 30 questions, a teacher watching the Live Monitor): **1,000, 5,000 and 10,000 students at once, all with 0 errors**; at 10,000 (`WORKERS=2`), about 1,000 requests a second with 95% of saves answered in 5 ms. Details and sizing: `api/_institution/DATABASES.md` → Large exams.

What this means:

- **One institution server:** 10,000 students at once measured; more with a bigger machine and PostgreSQL. The campus network (page download) is usually the first limit.
- **Many institutions:** each has its own server and database, so the totals add up — 100 institutions × 10,000 students = 1,000,000, none of it on GHUM's Firebase.
- **The GHUM cloud (free Firebase plan):** still limited by the free daily quota (20,000 writes): about 4,000 student attempts a day with light saving.

## v49.4: ready to grow

Still free: nothing here needs a paid plan. Everything is ready for the day you move to Firebase Blaze and your own domain.

| Part | What it does |
|---|---|
| Live Monitor for big classes | Draws 200 students at a time with "show 200 more" (search finds anyone), redraws at most every 2 s above 300 students (0.7 s above 60), caps the flagged list at 100 and saves the exam list to the device at most every 30 s. Counts and charts still cover the whole class. Measured: 1,000 students, a burst of 300 saves redrawn in a few batches. |
| Circuit breaker (page) | After 4 failures in a row from `/api/attempt` (no answer, 502, 503, 504), other calls stop for 30 s instead of piling onto a struggling server. Submitting and reviewing wait out the pause and retry with backoff. If `/api/paper` fails, the page reads the paper from the database directly for the next minute. |
| Right now (Admin Monitor) | **Operations → Exam Calendar** starts with: students saving answers in the last 2 minutes, attempts started and submitted in the last 10, app errors in the last hour, and students on each institution server (from its last check-in). |
| `/api/health` | For an uptime checker: 200 `{"ok":true,…}` when the site and Firestore answer, 503 when Firestore doesn't. One tiny read per check, nothing private. |
| Cloud load test | `tools/cloud-load-test.js`: simulates students (paper, start, saves, announcements, submit, grading) against a **test** Firebase project and prints response times and errors. |
| Own domain | `tools/set-domain.js your-domain.com` changes the site address everywhere it is written (search tags, sitemap, robots, institution page, READMEs). |
| Institution servers 1.4.4 | A work queue (submits first), several machines on one database (`SERVER_ROLE=main/web`), load figures at `/api/metrics` and in GHUM's **System Health → Institution servers → Load now**. See `api/_institution/DATABASES.md` → Several machines. Measured: 3,000 students on two machines, 0 errors. |

### Uptime alerts (free)

1. Make a free account at an uptime service (UptimeRobot, Better Stack or similar).
2. Add an HTTP(s) monitor for `https://examflow-tahcreations.vercel.app/api/health` (your own domain later), every 5 minutes, alert by email or the service's phone app.
3. A "down" alert means the site or Firestore is not answering. Check Vercel → Deployments and Firebase → Firestore → Usage (a used-up daily quota looks like this on the Spark plan).

Every check is one Firestore read: 288 a day at 5-minute checks, well inside the free 50,000.

### Load test for the cloud version

Firestore's free plan allows 20,000 writes and 50,000 reads a day per project, so a load test on the real project would use up the day's quota and stop real exams. Test on a separate project:

1. Firebase Console → **Add project** → `examflow-staging` (free). Add a web app, turn on Firestore, and publish the same `firestore.rules`.
2. In Vercel, make a second project from the same GitHub repo (or a Preview deployment) with that project's Firebase settings, so it uses `examflow-staging`.
3. On that test site, sign in as a teacher and create a test exam that is open now. Copy its code.
4. On your Mac, in the repo folder:
   ```
   node tools/cloud-load-test.js --site https://<test-site>.vercel.app --project examflow-staging \
        --api-key <the test project's web API key> --exam EX-XXXXXXXXXX --students 200 --minutes 3
   ```
   It first prints how many writes and reads it will use. Add `--yes` to run it. Start with 100–200 students; on the free plan about 1,000 students for 3 minutes fits in one day's quota.
5. Delete the test project when you're done (or its `sessions`).

All simulated students come from your one internet address, like a whole lab behind campus Wi-Fi: above a few hundred, some grading requests are asked to wait (429) and are retried, as the real page does.

### Switching to your own domain

When you buy one (for example `exam.ghum.com`):

1. Vercel → your project → **Settings → Domains** → add it, and set the DNS records Vercel shows at your domain seller. Keep the old `.vercel.app` address: existing exam links keep working.
2. Vercel → **Settings → Environment Variables** → `PUBLIC_BASE_URL` = `https://exam.ghum.com` → redeploy.
3. Firebase Console → **Authentication → Settings → Authorized domains** → add `exam.ghum.com` (otherwise teacher sign-in fails there).
4. In the repo folder: `node tools/set-domain.js exam.ghum.com`, then upload the files it lists to GitHub.
5. Point the uptime monitor at the new address. Institutions don't need anything: their servers talk to GHUM through the address in their package, and the old address keeps answering.

### When you move to Firebase Blaze

Blaze keeps the same free daily amounts and charges only beyond them, so nothing in ExamFlow needs to change on the day you switch. What to do:

1. **Set a budget alert first**: Google Cloud Console → Billing → Budgets & alerts, for example at the amount you're willing to spend a month, with emails at 50%, 90% and 100%. A budget alert warns you; it does not stop spending.
2. **Delete old camera snapshots automatically**: Firestore's TTL policies can do this on Blaze, but they need an expiry date stored in each snapshot, which ExamFlow doesn't write yet (it would change the page and the rules). Add it as a small update when you switch; until then delete old ones from the console by `examToken`.
3. **Bigger classes on the cloud version**: the free plan's 20,000 writes a day is the cloud's real limit (each student writes roughly once per answered question, plus start and submit). On Blaze that limit goes away; the load test above shows how far one exam goes.
4. Still not needed: Cloud Functions, queues or BigQuery. ExamFlow grades on Vercel and keeps working the same way. "Storage" for ExamFlow means Firestore storage (1 GiB free); ExamFlow doesn't use Firebase Cloud Storage.

## Deploying (cloud)

1. Upload the files in the update to GitHub (one commit). Vercel deploys them.
2. Firebase Console → Firestore → Rules: paste `firestore.rules` and **Publish**. It adds two collections, `examLive` and `camShots`; nothing else changes.
3. Nothing to migrate. Old attempts keep their snapshots inside them, and both kinds show in the violations window.

The order is safe either way: before step 2, live messages show "publish the v49 rules first" to the teacher, and snapshots stay inside attempts. Everything else works with the v48 rules.

Deploy outside exam hours; the Exam Calendar shows when those are.

## Firestore cost (Spark plan)

| | v48 | v49 |
|---|---|---|
| 500 students open an exam | 500 reads | ~4–10 reads per 15 s (the CDN serves the rest) |
| Autosave writes per student | one every ≥ 4 s while answering | one every ≥ 3 s while answering, none while idle; same order |
| Live monitor, per answer change | the whole attempt incl. up to 12 snapshots (~50 KB) | the attempt without pictures (~5 KB) |
| Live messages | — | 1 read per student per message |

## Not in v49 (and why)

These were in the big-scale plan but need a paid service or more than a browser and Vercel can do for free. They are left out rather than half-built:

- **Background job queue, BigQuery reports, scheduled workers** — need Firebase Blaze (pay-as-you-go) or another paid worker service.
- **Automatic snapshot deletion in the cloud** — needs a scheduled job (Blaze). Institution servers delete them after 90 days; in the cloud they stay in `camShots` until deleted from the Firebase Console (filter by `examToken`).
- **Question banks (a different paper per student), offline/PWA exams, Google/Microsoft sign-in, Moodle/Classroom, Bangla interface, accommodations** — each is its own feature with its own testing; they fit on top of v49 without changing it.
- **A public status page and paging alerts** — need an outside monitor; Admin Monitor → System Health and Exam Calendar cover the same ground from the inside.

## Tested

All 146 v48 checks still pass on the v49 build (cloud and institution), plus 33 new browser checks on the cloud build (fast paper, a dropped connection mid-exam, live message and extra time, waiting room, integrity report, snapshot rules, calendar, switches off) and 21 on a real institution server (live-message, snapshot, time and paper rules). The Firestore rules were tested with a JavaScript re-statement of `firestore.rules`, not Google's rules engine: publish them and try one exam before a real one.
