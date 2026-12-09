'use strict';
// Wrong-password limits for /api/login and the recovery-code route. Kept in memory only: a restart clears them, and so does a
// new password (the server calls reset()).
// - Per address: `perAddress` failures (10) within `windowMs` (15 min) lock that address for `lockMs` (15 min). IPv6 addresses
//   count per /64, because one home connection usually holds a whole /64 and could take a fresh address for every try.
// - All addresses together: `globalMax` failures (30) within `windowMs` refuse every password try for `lockMs`. This stops a
//   guesser who spreads tries over many addresses or forges the address header. The cost is that such a guesser can also keep
//   new sign-ins out for a while; this PC's window and the devices already signed in keep working. 0 turns it off.
const net = require('net');
const { cleanIp } = require('./request-trust');

function addressKey(ip) {
  const a = cleanIp(ip);
  if (!a) return String(ip || '');
  if (!net.isIPv6(a)) return a;
  const [head, tail] = a.includes('::') ? a.split('::') : [a, null];
  const groups = s => (s ? s.split(':') : []).flatMap(g => (g.includes('.') ? ['0', '0'] : [g]));
  const h = groups(head), t = tail === null ? [] : groups(tail);
  const full = tail === null ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
  return full.slice(0, 4).map(g => g.replace(/^0+(?=.)/, '')).join(':') + '::/64';
}

function createLoginLimiter(opts = {}) {
  const perAddress = opts.perAddress ?? 10;
  const globalMax = opts.globalMax ?? 30;
  const windowMs = opts.windowMs ?? 15 * 60000;
  const lockMs = opts.lockMs ?? 15 * 60000;
  const now = opts.now || Date.now;
  const per = new Map(); // key -> { n, first, until }
  let recent = [];       // times of failures from any address, within windowMs
  let allUntil = 0;
  // { ok: true } or { ok: false, scope: 'address' | 'all', until }
  function check(ip) {
    const t = now();
    if (allUntil > t) return { ok: false, scope: 'all', until: allUntil };
    const k = addressKey(ip); const f = per.get(k);
    if (!f) return { ok: true };
    if (f.until > t) return { ok: false, scope: 'address', until: f.until };
    if (t - f.first > windowMs) per.delete(k);
    return { ok: true };
  }
  // count one failure; returns { n (this address), until (address lock end or 0), all (true when this failure locked everyone) }
  function failed(ip) {
    const t = now(); const k = addressKey(ip); const f = per.get(k);
    const rec = f && t - f.first <= windowMs ? f : { n: 0, first: t, until: 0 };
    rec.n++; if (rec.n >= perAddress) rec.until = t + lockMs;
    per.set(k, rec);
    let all = false;
    if (globalMax > 0) {
      recent = recent.filter(x => t - x <= windowMs); recent.push(t);
      if (recent.length >= globalMax && allUntil <= t) { allUntil = t + lockMs; recent = []; all = true; }
    }
    if (per.size > 10000) for (const [key, v] of per) if (v.until <= t && t - v.first > windowMs) per.delete(key);
    return { n: rec.n, until: rec.until, all };
  }
  function succeeded(ip) { per.delete(addressKey(ip)); }
  function reset() { per.clear(); recent = []; allUntil = 0; }
  return { check, failed, succeeded, reset, settings: { perAddress, globalMax, windowMs, lockMs } };
}

module.exports = { createLoginLimiter, addressKey };
