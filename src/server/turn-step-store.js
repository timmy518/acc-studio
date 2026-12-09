'use strict';

const fs = require('node:fs');

// Step journals may be appended by another server on the NAS. Only retain a
// parsed file while its size and modification time still match the journal.
function createTurnStepStore(fileFor, maxBytes = 32 * 1024 * 1024) {
  const files = new Map();
  let bytes = 0;

  function forget(file) {
    const entry = files.get(file);
    if (entry) {
      bytes -= entry.size;
      files.delete(file);
    }
  }

  function matches(entry, stat) {
    return entry && entry.size === stat.size && entry.mtime === stat.mtimeMs &&
      entry.ctime === stat.ctimeMs && entry.dev === stat.dev && entry.ino === stat.ino;
  }

  function remember(file, stat, records, terminated) {
    forget(file);
    if (!stat.size || stat.size > maxBytes) return;
    while (bytes + stat.size > maxBytes) forget(files.keys().next().value);
    files.set(file, { size: stat.size, mtime: stat.mtimeMs, ctime: stat.ctimeMs,
      dev: stat.dev, ino: stat.ino, records, terminated });
    bytes += stat.size;
  }

  function read(session) {
    const file = fileFor(session);
    try {
      const stat = fs.statSync(file);
      const cached = files.get(file);
      if (matches(cached, stat)) {
        files.delete(file);
        files.set(file, cached);
        return cached.records;
      }
      forget(file);
      const contents = fs.readFileSync(file, 'utf8');
      const records = [];
      for (const line of contents.split('\n')) {
        if (!line) continue;
        try {
          const record = JSON.parse(line);
          if (record && typeof record === 'object') records.push(record);
        } catch { /* A damaged line does not hide the other turns. */ }
      }
      remember(file, stat, records, contents.endsWith('\n'));
      return records;
    } catch {
      forget(file);
      return [];
    }
  }

  function append(session, record) {
    const file = fileFor(session);
    const line = JSON.stringify(record) + '\n';
    const cached = files.get(file);
    let current = false;
    if (cached && cached.terminated) {
      try { current = matches(cached, fs.statSync(file)); } catch { /* first append after removal */ }
    }
    try {
      fs.appendFileSync(file, line);
    } catch (error) {
      forget(file);
      throw error;
    }
    if (current) {
      try {
        const stat = fs.statSync(file);
        if (stat.dev === cached.dev && stat.ino === cached.ino &&
            stat.size === cached.size + Buffer.byteLength(line)) {
          const saved = JSON.parse(line);
          const records = saved && typeof saved === 'object' ? cached.records.concat([saved]) : cached.records;
          remember(file, stat, records, true);
          return;
        }
      } catch { /* Re-read after a concurrent change; the append has already succeeded. */ }
    }
    forget(file);
  }

  return { read, append };
}

module.exports = { createTurnStepStore };
