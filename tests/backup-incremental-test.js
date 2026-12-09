'use strict';
// Incremental backups (src/backup/backup-incremental.js): points that carry only new content rows, restores that
// give back the same database and the chat records, encryption, a missing pack, retention and pack merging.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const inc = require('../src/backup/backup-incremental');
const { verifyAndRestoreBackup } = require('../src/backup/backup-state');

const sha = b => crypto.createHash('sha256').update(b).digest('hex');
function fixture(t, objects = 30) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-incr-'));
  const handoff = path.join(root, 'handoff'), state = path.join(handoff, 'state');
  fs.mkdirSync(path.join(state, 'steps'), { recursive: true });
  fs.mkdirSync(path.join(handoff, 'uploads'), { recursive: true });
  const db = new DatabaseSync(path.join(state, 'work-versions.sqlite'));
  db.exec(`CREATE TABLE objects (hash TEXT PRIMARY KEY, body BLOB NOT NULL);
    CREATE TABLE content_chunks(hash TEXT PRIMARY KEY, size INTEGER NOT NULL, body BLOB NOT NULL);
    CREATE TABLE runs(id TEXT PRIMARY KEY, project TEXT, final TEXT);
    CREATE TABLE notes(id INTEGER PRIMARY KEY, text TEXT);
    CREATE VIRTUAL TABLE search USING fts5(doc UNINDEXED, text, tokenize='trigram');`);
  const words = ['백업 시점과 조각 묶음', 'incremental backup point', '검색 색인을 다시 만든다', 'restore rehearsal passes'];
  words.forEach((w, i) => db.prepare('INSERT INTO search(rowid, doc, text) VALUES(?,?,?)').run(10 + i * 7, 'doc' + i, w));
  const addObject = () => { const b = crypto.randomBytes(20000); db.prepare('INSERT INTO objects VALUES(?,?)').run(sha(b), b); };
  const addChunk = () => { const b = crypto.randomBytes(30000); db.prepare('INSERT INTO content_chunks VALUES(?,?,?)').run(crypto.randomBytes(32).toString('hex'), b.length, b); };
  for (let i = 0; i < objects; i++) addObject();
  for (let i = 0; i < 5; i++) addChunk();
  db.prepare('INSERT INTO notes(text) VALUES(?)').run('첫 기록');
  fs.writeFileSync(path.join(handoff, 'handoff.jsonl'), '{"a":1}\n{"b":2}\n');
  fs.writeFileSync(path.join(state, 'webchat-sessions.json'), '{"names":{"x":"대화"}}');
  fs.writeFileSync(path.join(state, 'webchat-logins.json'), '{"token":"secret"}');
  fs.writeFileSync(path.join(state, 'steps', 'a.jsonl'), '{"step":1}\n');
  fs.writeFileSync(path.join(handoff, 'uploads', 'pic.bin'), crypto.randomBytes(2048));
  const records = { log: path.join(handoff, 'handoff.jsonl'), stateDir: state, handoffDir: handoff };
  t.after(() => {
    try { db.close(); } catch { /* closed */ }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });
  return { root, state, handoff, db, records, addObject, addChunk };
}
const rowsOf = (file) => {
  const d = new DatabaseSync(file, { readOnly: true });
  try {
    return ['objects', 'content_chunks'].map(t => d.prepare(`SELECT hash, body FROM ${t} ORDER BY hash`).all()
      .map(r => r.hash + ':' + sha(r.body)).join(',')).join('|') + '|' + d.prepare('SELECT group_concat(text) AS t FROM notes').get().t +
      '|' + d.prepare('SELECT rowid, doc, text FROM search ORDER BY rowid').all().map(r => r.rowid + r.doc + r.text).join(',') +
      '|' + d.prepare("SELECT count(*) AS n FROM search WHERE search MATCH '시점과'").get().n;
  } finally { d.close(); }
};

test('a point writes every content row once per location, the next point only the new rows', t => {
  const fx = fixture(t);
  const local = path.join(fx.root, 'backups'), extra = path.join(fx.root, 'nas');
  fs.mkdirSync(extra);
  const destinations = [{ key: 'local', directory: local, create: true }, { key: 'extra', directory: extra, create: false }];
  const p1 = inc.createPoint({ stateDir: fx.state, records: fx.records, destinations, encryptArchive: false, trigger: { runId: 'run-1' } });
  assert.equal(p1.ok, true, JSON.stringify(p1.results));
  for (const r of p1.results) {
    assert.equal(r.ok, true, r.error);
    assert.equal(r.newRows, 35);
    assert.equal(r.packs.length, 1);
    assert.ok(r.pointBytes < 120000, 'the point holds no content bodies: ' + r.pointBytes);
  }
  assert.ok(p1.records.files >= 4 && p1.records.files <= 5, JSON.stringify(p1.records));
  fx.addObject(); fx.addObject(); fx.addObject(); fx.addChunk();
  const p2 = inc.createPoint({ stateDir: fx.state, records: fx.records, destinations, encryptArchive: false, trigger: { runId: 'run-2' } });
  for (const r of p2.results) {
    assert.equal(r.ok, true, r.error);
    assert.equal(r.newRows, 4);
    assert.equal(r.newBytes, 3 * 20000 + 30000);
  }
  const p3 = inc.createPoint({ stateDir: fx.state, records: fx.records, destinations, encryptArchive: false, trigger: { runId: 'run-3' } });
  for (const r of p3.results) { assert.equal(r.newRows, 0); assert.equal(r.packs.length, 0); }
  const s = inc.summarizeDestination(extra);
  assert.deepEqual([s.points, s.packs, s.fulls], [3, 2, 0]);
});

test('restoring a point gives back the same database and the chat records, without login secrets', t => {
  const fx = fixture(t);
  const dest = path.join(fx.root, 'backups');
  inc.createPoint({ stateDir: fx.state, records: fx.records, destinations: [{ key: 'local', directory: dest, create: true }], encryptArchive: false, trigger: { runId: 'run-1' } });
  fx.addObject(); fx.addChunk();
  fx.db.prepare('INSERT INTO notes(text) VALUES(?)').run('둘째 기록');
  fs.appendFileSync(fx.records.log, '{"c":3}\n');
  const p = inc.createPoint({ stateDir: fx.state, records: fx.records, destinations: [{ key: 'local', directory: dest, create: true }], encryptArchive: false, trigger: { runId: 'run-2' } });
  const target = path.join(fx.root, 'restored');
  const res = verifyAndRestoreBackup({ backupFile: p.results[0].pointFile, passphrase: '', restoreDir: target, dryRun: false });
  assert.equal(res.ok, true);
  assert.equal(res.trigger.runId, 'run-2');
  assert.equal(res.incremental.filled, 37);
  assert.equal(res.incremental.searchIndexes, 1, 'the search index is rebuilt on restore');
  assert.equal(rowsOf(path.join(target, 'work-versions.sqlite')), rowsOf(path.join(fx.state, 'work-versions.sqlite')));
  assert.match(rowsOf(path.join(target, 'work-versions.sqlite')), /\|1$/, 'search finds the restored text');
  assert.equal(fs.readFileSync(path.join(target, 'records', 'handoff.jsonl'), 'utf8'), '{"a":1}\n{"b":2}\n{"c":3}\n');
  assert.equal(fs.readFileSync(path.join(target, 'records', 'state', 'webchat-sessions.json'), 'utf8'), '{"names":{"x":"대화"}}');
  assert.equal(fs.existsSync(path.join(target, 'records', 'state', 'webchat-logins.json')), false);
  assert.equal(fs.readFileSync(path.join(target, 'records', 'state', 'steps', 'a.jsonl'), 'utf8'), '{"step":1}\n');
  assert.deepEqual(fs.readFileSync(path.join(target, 'records', 'uploads', 'pic.bin')), fs.readFileSync(path.join(fx.handoff, 'uploads', 'pic.bin')));
  // A rehearsal (dry run) reads the same packs and leaves nothing behind.
  const dry = verifyAndRestoreBackup({ backupFile: p.results[0].pointFile, passphrase: '', dryRun: true });
  assert.equal(dry.incremental.filled, 37);
});

test('encrypted points and packs need the passphrase, keep their key lists private, and a missing pack is reported', t => {
  const fx = fixture(t, 10);
  const dest = path.join(fx.root, 'secure');
  const pass = 'correct horse battery';
  const p = inc.createPoint({ stateDir: fx.state, records: fx.records, destinations: [{ key: 'local', directory: dest, create: true }], encryptArchive: true, passphrase: pass, trigger: { runId: 'enc-1' } });
  assert.equal(p.ok, true, JSON.stringify(p.results));
  assert.equal(p.format, 2);
  const store = path.join(dest, inc.LAYOUT, 'store');
  const pack = fs.readdirSync(store).find(n => n.endsWith('.agpack'));
  assert.equal(fs.readFileSync(path.join(store, pack)).subarray(0, 6).toString(), 'AGBK02');
  const keys = fs.readFileSync(path.join(store, pack.replace(/\.agpack$/, '.keys')), 'utf8').split('\n');
  assert.match(keys[0], /hmac [a-f0-9]{32}$/);
  assert.ok(keys.slice(1).filter(Boolean).every(k => /^[a-f0-9]{64}$/.test(k)), 'key lines are keyed hashes');
  const point = p.results[0].pointFile;
  assert.throws(() => verifyAndRestoreBackup({ backupFile: point, passphrase: 'wrong passphrase', dryRun: true }), /복호화/);
  assert.equal(verifyAndRestoreBackup({ backupFile: point, passphrase: pass, dryRun: true }).incremental.filled, 15);
  // A second encrypted point finds the rows through the keyed list and writes nothing new.
  const again = inc.createPoint({ stateDir: fx.state, records: fx.records, destinations: [{ key: 'local', directory: dest, create: true }], encryptArchive: true, passphrase: pass, trigger: { runId: 'enc-2' } });
  assert.equal(again.results[0].newRows, 0);
  fs.rmSync(path.join(store, pack));
  assert.throws(() => verifyAndRestoreBackup({ backupFile: point, passphrase: pass, dryRun: true }), /15개가 보관소에 없습니다/);
});

test('an added location that cannot be reached is reported while the local one is written', t => {
  const fx = fixture(t, 3);
  const res = inc.createPoint({ stateDir: fx.state, destinations: [
    { key: 'local', directory: path.join(fx.root, 'backups'), create: true },
    { key: 'extra', directory: path.join(fx.root, 'not-mounted'), create: false }
  ], encryptArchive: false });
  assert.equal(res.ok, true);
  assert.equal(res.results.find(r => r.key === 'local').ok, true);
  const extra = res.results.find(r => r.key === 'extra');
  assert.equal(extra.ok, false);
  assert.match(extra.error, /열리지 않습니다/);
  assert.equal(fs.existsSync(path.join(fx.root, 'not-mounted')), false, 'an added location is never created');
});

test('retention keeps the newest points, one per day for the set days and a few fulls; older-layout files stay', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-keep-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const L = inc.layout(root);
  for (const d of [L.points, L.full, L.store]) fs.mkdirSync(d, { recursive: true });
  const today = new Date(); today.setHours(13, 0, 0, 0);
  const at = (daysBack, h, m) => { const d = new Date(today); d.setDate(d.getDate() - daysBack); d.setHours(h, m, 0, 0); return d; };
  const stamp = d => d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const made = [];
  const point = d => { const n = 'point-' + stamp(d) + '-run-' + made.length + '.agbackup'; fs.writeFileSync(path.join(L.points, n), 'x'); made.push(n); return n; };
  const todays = []; for (let m = 0; m < 25; m++) todays.push(point(at(0, 12, m)));
  const daily = []; for (let k = 1; k <= 40; k++) daily.push(point(at(k, 12, 0)));
  const extraDay3 = point(at(3, 8, 0)), extraDay35 = point(at(35, 8, 0));
  for (let k = 0; k < 6; k++) fs.writeFileSync(path.join(L.full, 'full-' + stamp(at(k * 7, 3, 0)) + '-f' + k + '.agbackup'), 'x');
  const legacy = path.join(root, 'agentchat-20261207T111617Z-82ad4b34923e92354abe229f.agbackup');
  fs.writeFileSync(legacy, 'old');
  const oldTmp = path.join(L.points, 'point-x.agbackup.tmp-1a2b3c4d'), newTmp = path.join(L.points, 'point-y.agbackup.tmp-5e6f7a8b');
  fs.writeFileSync(oldTmp, 'cut off'); fs.writeFileSync(newTmp, 'writing');
  const hourAgo = (today.getTime() - 2 * 3600 * 1000) / 1000;
  fs.utimesSync(oldTmp, hourAgo, hourAgo);
  fs.utimesSync(newTmp, today.getTime() / 1000, today.getTime() / 1000);
  const [res] = inc.pruneDestinations({ destinations: [{ key: 'local', directory: root }], retention: { recent: 20, dailyDays: 30, fullEveryDays: 7, fullKeep: 4 }, encryptArchive: false, now: today.getTime() });
  assert.equal(res.error, null);
  const left = new Set(fs.readdirSync(L.points).filter(n => n.endsWith('.agbackup')));
  for (const n of todays.slice(5)) assert.ok(left.has(n), 'newest 20 stay: ' + n);
  for (const n of todays.slice(0, 5)) assert.ok(!left.has(n), 'older ones of today go: ' + n);
  for (const n of daily.slice(0, 29)) assert.ok(left.has(n), 'one per day for 30 days: ' + n);
  for (const n of daily.slice(29)) assert.ok(!left.has(n), 'older than 30 days: ' + n);
  assert.ok(!left.has(extraDay3) && !left.has(extraDay35));
  assert.equal(left.size, 49);
  assert.equal(res.deletedPoints, 18);
  assert.equal(fs.readdirSync(L.full).length, 4);
  assert.equal(res.deletedFulls, 2);
  assert.equal(fs.readFileSync(legacy, 'utf8'), 'old');
  assert.equal(fs.existsSync(oldTmp), false);
  assert.equal(fs.existsSync(newTmp), true);
  assert.equal(res.removedTemp, 1);
});

test('small packs are merged into one and points still restore', t => {
  const fx = fixture(t, 2);
  const dest = path.join(fx.root, 'backups');
  const destinations = [{ key: 'local', directory: dest, create: true }];
  let last;
  for (let i = 0; i < 25; i++) {
    fx.addObject();
    last = inc.createPoint({ stateDir: fx.state, destinations, encryptArchive: false, trigger: { runId: 'm' + i } });
    assert.equal(last.ok, true, JSON.stringify(last.results));
  }
  const store = path.join(dest, inc.LAYOUT, 'store');
  assert.equal(fs.readdirSync(store).filter(n => n.endsWith('.agpack')).length, 25);
  const [res] = inc.pruneDestinations({ destinations, retention: { recent: 50, dailyDays: 0, fullEveryDays: 0, fullKeep: 1 }, encryptArchive: false });
  assert.equal(res.error, null);
  assert.deepEqual([res.merged.from, res.merged.into, res.merged.entries], [25, 1, 32]);
  assert.equal(fs.readdirSync(store).filter(n => n.endsWith('.agpack')).length, 1);
  assert.equal(fs.readdirSync(store).filter(n => n.endsWith('.keys')).length, 1);
  const check = verifyAndRestoreBackup({ backupFile: last.results[0].pointFile, passphrase: '', dryRun: true });
  assert.equal(check.incremental.filled, 32);
  const next = inc.createPoint({ stateDir: fx.state, destinations, encryptArchive: false });
  assert.equal(next.results[0].newRows, 0, 'the merged key list is used');
});

test('a complete archive is copied to each location, restored there, and the newest point is rehearsed', t => {
  const fx = fixture(t, 4);
  const a = path.join(fx.root, 'a'), b = path.join(fx.root, 'b');
  fs.mkdirSync(b);
  const destinations = [{ key: 'local', directory: a, create: true }, { key: 'extra', directory: b }];
  inc.createPoint({ stateDir: fx.state, records: fx.records, destinations, encryptArchive: false });
  const full = inc.createFullCopies({ stateDir: fx.state, records: fx.records, destinations, encryptArchive: false, trigger: { runId: 'full-1' } });
  assert.equal(full.ok, true, JSON.stringify(full.results));
  for (const r of full.results) {
    assert.equal(r.ok, true, r.error);
    assert.equal(r.rehearsal.ok, true);
    assert.equal(r.rehearsal.filled, 9);
    const target = path.join(fx.root, 'from-full-' + r.key);
    verifyAndRestoreBackup({ backupFile: r.fullFile, passphrase: '', restoreDir: target, dryRun: false });
    assert.equal(rowsOf(path.join(target, 'work-versions.sqlite')), rowsOf(path.join(fx.state, 'work-versions.sqlite')));
    assert.equal(fs.existsSync(path.join(target, 'records', 'handoff.jsonl')), true);
  }
  assert.equal(inc.summarizeDestination(b).fulls, 1);
});

test('the default local location sits next to the program data', () => {
  const base = path.resolve(os.tmpdir(), 'agentchat-data');
  assert.equal(inc.defaultLocalBackupDir(path.join(base, 'handoff', 'state')), path.join(base, 'backups'));
  assert.equal(inc.defaultLocalBackupDir(path.join(base, 'state')), path.join(base, 'backups'));
});
