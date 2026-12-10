'use strict';
// Deleting a conversation (POST /api/delete in live-view.js): the parts that need none of the server's state.
//   covered(deleted, id, ts)        is an entry of session `id` written at `ts` covered by a tombstone (deleted[id] = ISO time)?
//   guardedRewrite(file, drop, o)   rewrite a JSON-lines file without the lines drop() picks, safely against other writers
//   attachmentPaths(text)           the file paths a request lists after 「[첨부 파일]」 (live-view.js /api/send writes that block)
//   insideDir(dir, file)            is `file` (after resolving links) inside `dir`?
// The shared log is appended to by the hooks of all three CLIs from other processes at any time and may sit on a network share, so
// a rewrite never trusts a single read: it checks the size before and after, writes a temp file beside the log and only replaces the
// log when nothing was appended in between (see guardedRewrite).
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const own = (o, k) => !!o && Object.prototype.hasOwnProperty.call(o, k);

function covered(deleted, id, ts) {
  const t = id && own(deleted, String(id)) ? String(deleted[String(id)] || '') : '';
  return !!t && String(ts || '') <= t;
}

// Up to `attempts` times: stat; read the whole file (a short read means a writer was at work: again); drop the lines drop(obj)
// picks (a line that does not parse is kept byte for byte, as is everything else); write the rest to a temp file in the same
// folder and flush it; stat again: when the size or the modification time changed, something was appended meanwhile, so the temp
// file goes and the attempt starts over; otherwise rename the temp file over the file (EPERM/EBUSY/EACCES: another process has it
// open, wait `retryMs` and check again). onReplaced() runs synchronously right after the rename, before any other code of this
// process can read the file. beforeSwap(attempt) (tests only) runs after the temp file is written and before the second stat.
// Returns { ok, removed, attempts } ({ ok: true, removed: 0, missing: true } for a missing file), or { ok: false, error }.
async function guardedRewrite(file, drop, opts = {}) {
  const attempts = opts.attempts || 5, retryMs = opts.retryMs == null ? 200 : opts.retryMs, renameTries = opts.renameTries || 10;
  let lastErr = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let st0, buf;
    try { st0 = fs.statSync(file); } catch (e) { if (e.code === 'ENOENT') return { ok: true, removed: 0, missing: true, attempts: attempt }; lastErr = e; await sleep(retryMs); continue; }
    try { buf = fs.readFileSync(file); } catch (e) { lastErr = e; await sleep(retryMs); continue; }
    if (buf.length !== st0.size) { lastErr = new Error('short read'); await sleep(retryMs); continue; }
    const keep = []; let removed = 0;
    for (let start = 0; start < buf.length;) {
      const nl = buf.indexOf(10, start), end = nl < 0 ? buf.length : nl + 1;
      const line = buf.subarray(start, end); start = end;
      const text = line.toString('utf8').trim();
      let o = null; if (text) { try { o = JSON.parse(text); } catch (e) { o = null; } }
      if (o && typeof o === 'object' && !Array.isArray(o) && drop(o)) { removed++; continue; }
      keep.push(line);
    }
    if (!removed) return { ok: true, removed: 0, attempts: attempt };
    const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
    try {
      const fd = fs.openSync(tmp, 'wx');
      try { for (const b of keep) { let n = 0; while (n < b.length) n += fs.writeSync(fd, b, n, b.length - n); } fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    } catch (e) { lastErr = e; try { fs.unlinkSync(tmp); } catch (x) { /* never made */ } await sleep(retryMs); continue; }
    if (opts.beforeSwap) { try { opts.beforeSwap(attempt); } catch (e) { /* a test hook */ } }
    let replaced = false, changed = false;
    for (let k = 0; k < renameTries; k++) {
      let st1 = null; try { st1 = fs.statSync(file); } catch (e) { st1 = null; }
      if (!st1 || st1.size !== st0.size || st1.mtimeMs !== st0.mtimeMs) { changed = true; break; }
      try { fs.renameSync(tmp, file); replaced = true; break; }
      catch (e) { lastErr = e; if (!['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) break; }
      await sleep(retryMs);
    }
    if (replaced) { if (opts.onReplaced) opts.onReplaced(); return { ok: true, removed, attempts: attempt }; }
    try { fs.unlinkSync(tmp); } catch (e) { /* gone */ }
    if (changed) lastErr = new Error('the file changed while it was being rewritten');
  }
  return { ok: false, removed: 0, attempts, error: lastErr ? lastErr.message : 'unknown' };
}

// "[첨부 파일]\n- <path> (<type>)\n- <path>\n(위 파일을 …)": the paths, in order. A clipped record yields what is left of the list.
// An English window writes the block as "[Attached files]" (records keep the language they were written in).
function attachmentPaths(text) {
  const s = String(text || ''), out = [];
  for (const HEAD of ['[첨부 파일]', '[Attached files]']) {
    for (let i = s.indexOf(HEAD); i >= 0; i = s.indexOf(HEAD, i + HEAD.length)) {
      for (const l of s.slice(i + HEAD.length).split('\n').slice(1)) {
        const m = /^- (.+?)(?: \([^()\s]*\/[^()\s]*\))?\s*$/.exec(l.replace(/\r$/, ''));
        if (!m) break;
        out.push(m[1]);
      }
    }
  }
  return out;
}

function insideDir(dir, file) {
  try {
    const root = fs.realpathSync(dir), p = fs.realpathSync(file), rel = path.relative(root, p);
    return !!rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel) && fs.statSync(p).isFile();
  } catch (e) { return false; }
}

module.exports = { covered, guardedRewrite, attachmentPaths, insideDir };
