'use strict';
/* v49.5: token buckets. Each key (an address and a route) holds up to `capacity` tokens and gets `perSec` back every
   second; a request takes one. Short bursts up to the capacity pass (a class opening an exam together), a steady
   flood is held to perSec. Unlike a fixed window, sending twice the limit at a window's edge doesn't work.
   In memory, per server copy: a cheap first line. Password-guessing limits stay in the database (attempt-core). */
class Buckets {
  constructor(maxKeys = 20000) { this.m = new Map(); this.maxKeys = maxKeys; }
  /** true when the request may go ahead. */
  take(key, capacity, perSec, cost = 1, now = Date.now()) {
    let b = this.m.get(key);
    if (!b) { if (this.m.size >= this.maxKeys) this.sweep(now); b = { t: capacity, at: now }; this.m.set(key, b); }
    else { b.t = Math.min(capacity, b.t + Math.max(0, now - b.at) / 1000 * perSec); b.at = now; }
    if (b.t >= cost) { b.t -= cost; return true; }
    return false;
  }
  /** Seconds until one token is back (for Retry-After). */
  wait(key, perSec) { const b = this.m.get(key); return b ? Math.max(1, Math.ceil((1 - b.t) / perSec)) : 1; }
  sweep(now) { for (const [k, b] of this.m) if (now - b.at > 600000) this.m.delete(k); if (this.m.size >= this.maxKeys) this.m.clear(); }
}
/** Reports the first block of each address and route once per 10 minutes, at most 20 reports a minute per copy,
    so an attack can't turn into a flood of database writes. */
function blockReporter(sink) {
  const seen = new Map(); let minute = 0, n = 0;
  return (ev) => {
    if (!sink) return;
    const now = Date.now(), k = ev.ip + '|' + ev.route;
    if (seen.has(k) && now - seen.get(k) < 600000) return;
    if (Math.floor(now / 60000) !== minute) { minute = Math.floor(now / 60000); n = 0; }
    if (++n > 20) return;
    seen.set(k, now); if (seen.size > 5000) seen.clear();
    Promise.resolve().then(() => sink({ ...ev, t: now })).catch(() => {});
  };
}
module.exports = { Buckets, blockReporter };
