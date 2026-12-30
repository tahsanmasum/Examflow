# New package versions, upgrades and recovery

GHUM sends a **new package version** (for example 1.0.0 → 1.1.0) when:

- the approved teacher list changes, for a server that is not registered yet (registered servers receive list changes at their next check-in);
- the institution details change;
- the ExamFlow software is updated.

`PACKAGE-INFO.txt` in the new package says which, and lists teachers added (+) and removed (−).

Nothing updates itself. Your server changes only when you install the new package.

## Server 1.4.6 (ExamFlow v49.6): bug fixes

Install it like any new version (below). Nothing to migrate.

- Malformed requests (a body of null, a list or a number; a database request without a record name; an action named "__proto__") answer "bad request" instead of "server error".
- Camera snapshots that the server refuses for a moment are retried instead of being lost.

## Server 1.4.5 (ExamFlow v49.5): security

Install it like any new version (below). Nothing to migrate.

- **Flood limit per address**: a burst of `IP_BURST` (5,000) requests, then `IP_RATE` (1,000) a second. A whole lab behind one address fits; one machine flooding the server is told to retry later, and it is noted in the audit log.
- **Behind a reverse proxy** (`TRUST_PROXY=1`): the student's address is now taken from the entry your proxy adds, not the first one, which the browser can make up. With two proxies in a row, set `TRUST_PROXY_HOPS=2`.
- **Attempt size limits** (the same as the cloud): at most 100 fields, 5,000 answers, 3,000 warnings; short name and roll fields.
- **Security headers**: frame-ancestors, Permissions-Policy (camera only), HSTS when `PUBLIC_URL` is https.

## Server 1.4.4 (ExamFlow v49.4): busy exams and several machines

Install it like any new version (below). Nothing to migrate; every new setting is optional.

- **A work queue.** When many requests arrive at once, the server works on a few at a time (`QUEUE_LIMIT`, default 8) and lines the rest up, submits first, then other student actions, then teachers' lists. A request that would wait more than 20 seconds (`QUEUE_WAIT_SECONDS`) is told "busy, retry in 5 s"; the page keeps the answers and retries by itself.
- **Several machines on one database.** Run the same package on two or more machines behind a load balancer, all on one PostgreSQL (or other database server). Set `SERVER_ROLE=main` on one machine and `SERVER_ROLE=web` on the others. Only the main machine registers and talks to GHUM. See DATABASES.md → Several machines.
- **Load figures.** Each process reports students active, requests a minute, response time (95%), errors and requests asked to wait. The institution admin sees them at `/api/metrics`; GHUM sees the total at each check-in (numbers only, no student data).
- **Live Monitor for big classes.** It draws 200 students at a time ("show 200 more") and redraws at most every 2 seconds above 300 students.
- **The page stops calling a struggling server.** After 4 failures in a row it pauses other calls for 30 seconds; submitting and reviewing wait and retry.

## Server 1.4.3 (ExamFlow v49.3): design polish

Install it like any new version (below). Only the page changes (layout fixes, keyboard access, readability); nothing to migrate.

## Server 1.4.2 (ExamFlow v49.2): security fixes

Install it like any new version (below). It fixes a problem where a doctored camera snapshot could run script in a teacher's browser, limits password guessing on graded scripts to 30 tries a day per student, and stops the snapshot clean-up from loading every picture into memory. Details: `docs/SECURITY-v48.md` → v49.2 in the ExamFlow repository. Nothing to migrate.

## Server 1.4.1 (ExamFlow v49.1): large exams

Everything in 1.4.0 below, plus: answers sent every 15 seconds, a Live Monitor that fetches only what changed, the page sent compressed, `WORKERS` for several web processes, classroom networks no longer limited as one user, and a load test (`cli.js load-test`). See DATABASES.md → Large exams. Nothing to migrate; new settings are optional (`.env.example`).

## Server 1.4.0 (ExamFlow v49): scale and reliability

Install it like any new version (below). Nothing to migrate. What changes:

- **Answers are saved on the student's device first** and sent to the server with automatic retries, so a dropped Wi-Fi connection loses nothing. A small badge tells the student "Saved" or "Saved on this device · retrying".
- **Teachers can message every student in an exam and give the whole class extra minutes** from the Live Monitor ("During the exam"). Students check for these every 15 seconds — light enough for a small server.
- **Waiting room:** a student who opens the link early sees a countdown, and the exam opens by itself (spread over a few seconds so a full class doesn't arrive in the same second).
- **Camera snapshots are stored one per record** (`camShots`) instead of inside the attempt, so the Live Monitor stays fast. They are deleted after 90 days (set `CAMSHOT_RETENTION_DAYS` in `.env` to change this).
- **Integrity report** on the Live Monitor: an integrity score per student and pairs of students with many identical wrong answers. Calculated in the teacher's browser.
- Each of these can be switched off for your institution from GHUM's Feature Controls.

## Server 1.3.0 (ExamFlow v48): security update

Install it like any new version (below). What changes for you:

- **Answer keys stay on the server.** Students' browsers no longer receive the correct answers; the server marks multiple-choice answers when an attempt is submitted. Teachers see and edit their keys as before.
- **Attempts are private.** Students can no longer list other students' attempts. Switching device, reviewing a graded script and the "already used" check on class lists now go through the server (`/api/attempt`), with limits on repeated password guesses.
- **One-time passwords are stored only as hashes**, and every attempt is linked to its exam's teacher.
- **On the first start after the upgrade** the server updates the data saved by earlier versions once (answer keys moved out of exams, passwords hashed, attempts linked). The server log says when it is done. Nothing is deleted.
- Install during a quiet time, **not while an exam is running**: students who are mid-exam when the server restarts should reload the exam page and continue (their answers are kept).
- If you use nginx, update its `X-Forwarded-For` line from `install/2-linux/nginx-examflow.conf` (the server now relies on it for its limits).

## Installing a new version (same server, same data)

**With the installers in `install/`:**
1. Unzip the new package next to the old one.
2. Run the same installer from the new folder.

Settings and data carry over, and the new version is checked before it takes over.
- Linux: `sudo bash install/2-linux/install.sh`
- Windows: `install\3-windows\install.ps1`
- Docker: `bash install/1-docker/install.sh`
- Ubuntu one-command: `sudo bash install/4-ubuntu-one-command/setup.sh`
- Kubernetes / OpenShift: `bash install/5-kubernetes/install.sh …` (same options as before)
- Podman: `sudo bash install/6-podman/install.sh`
- macOS: `sudo bash install/7-macos/install.sh`
- FreeBSD: `sh install/9-freebsd/install.sh`
- Cloud (type 8): build and push the new image, then point the service at the new tag

With an external database, back it up with its own tools first (`DATABASES.md`).

**By hand with Docker:**

1. Back up: `docker compose exec examflow node server/src/cli.js backup`
2. Unzip the new package **next to** the old one, and copy your `.env` into it.
3. Check it: `node server/src/cli.js check`
4. Stop the old one and start the new one with the **same data volume**:
   ```
   cd old-package && docker compose down        # data stays in the volume
   cd ../new-package && docker compose up -d --build
   ```
   Both folders use the same Docker volume, named exactly `examflow-data` (fixed in `docker-compose.yml`), so the new version sees all existing data. Check with `docker volume ls`.
5. The log says `Teacher list version N applied: X added, Y removed`. Removed teachers can no longer manage exams from that moment. Their earlier exams stay in the database.
6. GHUM's Admin Monitor shows the new version as **Installed** after the next check-in.

The server refuses:

- a package for a **different institution** than the data folder;
- a package whose teacher list is **older** than the one already applied. Set `ALLOW_PACKAGE_DOWNGRADE=1` only if GHUM tells you to.

## If GHUM revokes a package

Your server learns of it at its next check-in and **pauses new exams**. Existing exams, attempts and results keep working. Install the replacement package GHUM sends.

## Rebuilt or moved server

- **Same data:** move the whole data volume, including `server-identity.pem`. Nothing else is needed.
- **New data folder or lost identity:** ask GHUM to reset the registration and send a new registration code. Then run `register --code …` again.

## Rolling back after a failed upgrade

1. `docker compose down` in the new folder.
2. Start the old folder again. If the new version already applied a newer teacher list, the old package refuses to start; in that case restore the backup from step 1 first.

## Recovering a damaged database

Stop the server, then restore the newest file from `backups/` (see `DATA.md`).
