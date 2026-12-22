'use strict';
/* v49.4: how busy this server is, and a work queue so a rush waits its turn instead of piling up.

   Metrics: requests per minute, the time 95% of requests took, server errors, how far behind the server is
   (event-loop delay), and how many students saved in the last two minutes. With several web processes or
   machines (WORKERS > 1, SERVER_ROLE), each one writes its numbers to the database every 30 s, and the main
   process adds them up for its check-in with GHUM, so GHUM's System Health shows the whole institution. */

const WINDOW = 5 * 60000;

class Metrics {
  constructor() { this.reqs = []; this.students = new Map(); this.shed = 0; this.errors = 0; this.errAt = []; }
  record(ms, status) {
    const now = Date.now();
    this.reqs.push([now, ms]);
    if (status >= 500) this.errAt.push(now);
    if (this.reqs.length > 200000) this.reqs.splice(0, 100000);
  }
  student(sid) { if (sid) { this.students.set(sid, Date.now()); if (this.students.size > 200000) this.trim(); } }
  trim() {
    const now = Date.now(), cut = now - WINDOW;
    while (this.reqs.length && this.reqs[0][0] < cut) this.reqs.shift();
    while (this.errAt.length && this.errAt[0] < cut) this.errAt.shift();
    for (const [k, t] of this.students) if (t < now - 120000) this.students.delete(k);
  }
  summary(extra = {}) {
    this.trim();
    const now = Date.now(), last = this.reqs.filter(r => r[0] > now - 60000).map(r => r[1]).sort((a, b) => a - b);
    const p95 = last.length ? last[Math.min(last.length - 1, Math.floor(last.length * 0.95))] : null;
    return { at: now, students: this.students.size, rpm: last.length, p95: p95 == null ? null : Math.round(p95), errors: this.errAt.length, shed: this.shed, ...extra };
  }
}

/* A small priority queue: `limit` jobs run at once, up to `max` wait (each for at most `maxWait` ms); beyond that
   the caller gets a "busy, retry in a moment" answer. Priority 0 (submitting) goes before 1 (other student
   actions) and 2 (teachers' big lists). */
class WorkQueue {
  constructor({ limit = 8, max = 5000, maxWait = 20000 } = {}) { this.limit = limit; this.max = max; this.maxWait = maxWait; this.running = 0; this.q = [[], [], []]; this.waiting = 0; this.refused = 0; }
  run(fn, pri = 1) {
    if (this.running < this.limit) return this._go(fn);
    if (this.waiting >= this.max) { this.refused++; return Promise.reject(busyError()); }
    return new Promise((resolve, reject) => {
      const job = { fn, resolve, reject, t: setTimeout(() => { const l = this.q[pri]; const i = l.indexOf(job); if (i >= 0) { l.splice(i, 1); this.waiting--; this.refused++; reject(busyError()); } }, this.maxWait) };
      this.q[Math.max(0, Math.min(2, pri))].push(job); this.waiting++;
    });
  }
  async _go(fn) {
    this.running++;
    try { return await fn(); }
    finally {
      this.running--;
      const l = this.q.find(x => x.length);
      if (l) { const job = l.shift(); this.waiting--; clearTimeout(job.t); this._go(job.fn).then(job.resolve, job.reject); }
    }
  }
}
function busyError() { const e = new Error('The server is busy. Your answers are safe; this will be retried in a moment.'); e.status = 503; e.busy = true; return e; }

/** Each web process (or machine) shares its numbers through the database; the main process adds them up. */
function publishLoad(db, id, m, extra) {
  try { db.putDoc('_load', id, m.summary(extra)); } catch (e) { /* next time */ }
}
function totalLoad(db) {
  const now = Date.now(); let rows = [];
  try { rows = db.query('_load', [], 1000).map(d => d.data).filter(d => d && d.at > now - 90000); } catch (e) { return null; }
  if (!rows.length) return null;
  const sum = k => rows.reduce((a, r) => a + (Number(r[k]) || 0), 0);
  const p95s = rows.map(r => r.p95).filter(v => v != null);
  return { at: now, processes: rows.length, students: sum('students'), rpm: sum('rpm'), errors: sum('errors'), shed: sum('shed'), queued: sum('queued'),
    p95: p95s.length ? Math.max(...p95s) : null, lag: Math.max(0, ...rows.map(r => Number(r.lag) || 0)) };
}

module.exports = { Metrics, WorkQueue, publishLoad, totalLoad };
