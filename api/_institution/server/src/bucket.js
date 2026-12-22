'use strict';
/* v49.5: token buckets (same as the cloud's api/_lib/bucket.js). Each address may send a burst of `capacity`
   requests and then `perSec` a second; a steady flood from one machine is refused with "retry later". */
class Buckets {
  constructor(maxKeys = 50000) { this.m = new Map(); this.maxKeys = maxKeys; }
  take(key, capacity, perSec, cost = 1, now = Date.now()) {
    let b = this.m.get(key);
    if (!b) { if (this.m.size >= this.maxKeys) this.sweep(now); b = { t: capacity, at: now }; this.m.set(key, b); }
    else { b.t = Math.min(capacity, b.t + Math.max(0, now - b.at) / 1000 * perSec); b.at = now; }
    if (b.t >= cost) { b.t -= cost; return true; }
    return false;
  }
  sweep(now) { for (const [k, b] of this.m) if (now - b.at > 600000) this.m.delete(k); if (this.m.size >= this.maxKeys) this.m.clear(); }
}
module.exports = { Buckets };
