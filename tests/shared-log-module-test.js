'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const i18n = require('../src/server/i18n');
const { createSharedLog } = require('../src/server/shared-log');

function fixture(t, name = 'handoff.jsonl') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-shared-log-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, name);
  const state = { deleted: {} };
  const api = createSharedLog({ LOG: file, T: i18n.T, getDeleted: () => state.deleted });
  return { dir, file, state, ...api };
}

const row = (ts, summary, session_id = 's') => JSON.stringify({ ts, session_id, summary });
const summaries = f => f.cache.entries.map(e => e.summary);

test('append reads complete records once and keeps a partial record until its newline arrives', t => {
  const f = fixture(t);
  const a = row('01', 'first'), b = row('02', '한글');
  fs.writeFileSync(f.file, 'invalid JSON\n\n{}\r\n' + a + '\r\n' + b.slice(0, 10));
  f.refresh();
  assert.deepEqual(summaries(f), ['first']);
  fs.appendFileSync(f.file, b.slice(10));
  f.refresh();
  assert.deepEqual(summaries(f), ['first']);
  fs.appendFileSync(f.file, '\n' + row('03', 'after multibyte text') + '\n');
  f.refresh();
  f.refresh();
  assert.deepEqual(summaries(f), ['first', '한글', 'after multibyte text']);
  assert.equal(f.cache.cur.size, fs.statSync(f.file).size);
});

test('archive names match the configured log and equal timestamps keep archive then live order', t => {
  const f = fixture(t, 'window.history.jsonl');
  const write = (name, text) => fs.writeFileSync(path.join(f.dir, name), text);
  write('window.history-b.jsonl', row('02', 'b'));
  write('window.history-a.jsonl', row('02', 'a') + '\n' + row('03', 'last'));
  write('handoff-a.jsonl', row('01', 'wrong log'));
  write('window.history-a.jsonl.old', row('01', 'wrong suffix'));
  fs.writeFileSync(f.file, row('02', 'live') + '\n' + row('01', 'first') + '\n');
  f.refresh();
  assert.equal(f.LOG_DIR, f.dir);
  assert.equal(f.LOG_BASE, 'window.history');
  assert.deepEqual(summaries(f), ['first', 'a', 'b', 'live', 'last']);
});

test('new archives appear at the one-minute rescan boundary and cached archives can be explicitly invalidated', t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2025, 0, 2, 12) });
  const f = fixture(t);
  const archived = path.join(f.dir, 'handoff-a.jsonl');
  fs.writeFileSync(f.file, '');
  fs.writeFileSync(archived, row('01', 'a'));
  f.refresh();
  fs.writeFileSync(archived, row('01', 'rewritten a'));
  fs.writeFileSync(path.join(f.dir, 'handoff-b.jsonl'), row('02', 'b'));
  t.mock.timers.tick(59999);
  f.refresh();
  assert.deepEqual(summaries(f), ['a']);
  t.mock.timers.tick(1);
  f.refresh();
  assert.deepEqual(summaries(f), ['a', 'b']);
  // The deletion route drops the rewritten archive from the shared cache and forces a rescan.
  f.cache.archives.delete('handoff-a.jsonl');
  f.cache.lastScan = 0;
  f.refresh();
  assert.deepEqual(summaries(f), ['rewritten a', 'b']);
});

test('rebuild follows replacement tombstones and keeps records written after a deletion', t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.dir, 'handoff-a.jsonl'), row('01', 'earlier'));
  fs.writeFileSync(f.file, [row('02', 'at boundary'), row('03', 'later'), row('01', 'other', 'other')].join('\n') + '\n');
  f.refresh();
  f.state.deleted = Object.assign(Object.create({ other: '99' }), { s: '02' });
  f.rebuild();
  assert.equal(f.isDeleted('s', '02'), true);
  assert.equal(f.isDeleted('s', '03'), false);
  assert.equal(f.isDeleted('other', '01'), false);
  assert.deepEqual(summaries(f), ['other', 'later']);
  f.state.deleted = { other: '01' };
  f.rebuild();
  assert.deepEqual(summaries(f), ['earlier', 'at boundary', 'later']);
});

test('truncating the live log discards old entries and old partial text without discarding archives', t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.dir, 'handoff-a.jsonl'), row('01', 'archive'));
  fs.writeFileSync(f.file, row('02', 'old') + '\n' + 'unfinished'.repeat(30));
  f.refresh();
  fs.writeFileSync(f.file, row('03', 'new') + '\n');
  f.refresh();
  assert.deepEqual(summaries(f), ['archive', 'new']);
  fs.truncateSync(f.file, 0);
  f.refresh();
  assert.deepEqual(summaries(f), ['archive']);
  fs.appendFileSync(f.file, row('04', 'newer') + '\n');
  f.refresh();
  assert.deepEqual(summaries(f), ['archive', 'newer']);
});

test('missing live log retains readable history, translates the error, and recovers on the next refresh', t => {
  const f = fixture(t);
  const initialLang = i18n.chosen();
  t.after(() => i18n.setLang(initialLang));
  fs.writeFileSync(path.join(f.dir, 'handoff-old.jsonl'), row('01', 'archive'));
  i18n.setLang('ko');
  f.refresh();
  assert.equal(f.cache.error, '기록 파일을 읽을 수 없음: ' + f.file);
  assert.deepEqual(summaries(f), ['archive']);
  i18n.setLang('en');
  f.refresh();
  assert.equal(f.cache.error, 'Cannot read the log file: ' + f.file);
  fs.writeFileSync(f.file, row('02', 'live') + '\n');
  f.refresh();
  assert.equal(f.cache.error, null);
  assert.deepEqual(summaries(f), ['archive', 'live']);
});

test('rotation at exactly 30 MiB exposes the local-minute archive and reads subsequent live entries', t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2025, 0, 2, 3, 4, 59) });
  const f = fixture(t, 'window.history.jsonl');
  const threshold = 30 * 1024 * 1024;
  const archive = path.join(f.dir, 'window.history-20250102-0304.jsonl');
  fs.writeFileSync(f.file, row('01', 'old') + '\n');
  fs.truncateSync(f.file, threshold - 1);
  f.rotateIfNeeded();
  assert.equal(fs.existsSync(f.file), true);
  assert.equal(fs.existsSync(archive), false);
  fs.truncateSync(f.file, threshold);
  f.rotateIfNeeded();
  assert.equal(fs.existsSync(f.file), false);
  assert.equal(fs.statSync(archive).size, threshold);
  assert.deepEqual(summaries(f), ['old']);
  assert.ok(f.cache.error.includes(f.file));
  fs.writeFileSync(f.file, row('02', 'new') + '\n');
  f.refresh();
  assert.equal(f.cache.error, null);
  assert.deepEqual(summaries(f), ['old', 'new']);
});

test('separate readers of the same files keep their own visible history', t => {
  const f = fixture(t);
  const other = createSharedLog({ LOG: f.file, T: i18n.T, getDeleted: () => ({ s: '01' }) });
  fs.writeFileSync(f.file, row('01', 'private to first view') + '\n' + row('02', 'both views') + '\n');
  f.refresh();
  other.refresh();
  assert.deepEqual(summaries(f), ['private to first view', 'both views']);
  assert.deepEqual(summaries(other), ['both views']);
});
