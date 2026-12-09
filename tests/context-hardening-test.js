'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { ContextIndex } = require('../src/studio/ops/studio-context-index');

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  return new ContextIndex(db);
}

test('archive, labels and FTS keep turn text and derived metadata as written (no masking, by decision)', t => {
  const idx = fixture(t);
  const token = 'ghp_' + 'z'.repeat(32);
  const value = 'example not a placeholder';
  const multiline = 'PRIVATE-BODY-HERE';
  const entry = idx.recordStudioEvent({
    projectId: 'p', title: '결정 ' + token,
    detail: 'PASSWORD="' + value + '"\n-----BEGIN ' + 'PRIVATE KEY-----\n' + multiline,
    changedFiles: [token + '.md'], extraLabels: [{ label: token, reason: 'API_KEY=' + value.split(' ')[0] }]
  });
  idx.pinEntry(entry.entry_uid, { label: token, reason: 'password="' + value + '"' });
  for (const table of ['context_fts','context_archive']) {
    const rows = idx.db.prepare('SELECT * FROM ' + table).all();
    const saved = JSON.stringify(rows).toLowerCase();
    for (const secret of [token, value, multiline]) assert.equal(saved.includes(secret.toLowerCase()), true, table);
  }
  assert.ok(!JSON.stringify(idx.db.prepare('SELECT * FROM context_archive').all()).includes('[REDACTED'));
  assert.equal(idx.search({ projectId: 'p', query: multiline }).length, 1);
});

test('recovery includes old decisions for active files, pins and resolvable IDs inside a strict budget', t => {
  const idx = fixture(t);
  const rec = (requestText, more) => idx.recordTurn({ projectId: 'p', convRoot: 'c', requestText, ...more });
  const pinned = rec('keep this guidance', { pinned: true });
  const related = rec('decision about parser', { changedFiles: ['src/Parser.js'], extraLabels: ['decision'] });
  for (let i = 0; i < 30; i++) rec('decision on unrelated area ' + i, { extraLabels: ['decision'] });
  const args = { projectId: 'p', convRoot: 'c', files: ['src\\parser.js'], force: true };
  const text = idx.buildRecoveryPrompt({ ...args, maxChars: 380 }).text;
  assert.ok(text.indexOf(pinned.entry_uid) >= 0);
  assert.ok(text.indexOf(related.entry_uid) > text.indexOf(pinned.entry_uid));
  idx.pinEntry(pinned.entry_uid, { reason: 'x'.repeat(10000) });
  for (const maxChars of [1, 64, 192, 600, 4000]) {
    const v = idx.buildRecoveryPrompt({ ...args, maxChars });
    assert.equal(v.charCount, v.text.length);
    assert.ok(v.charCount <= maxChars);
  }
});

test('compaction notifications stay in their own project', t => {
  const idx = fixture(t);
  idx.markCompaction({ projectId:'project-a', convRoot:'shared-id', sessionId:'session-1' });
  assert.equal(idx.pendingCompaction({ projectId:'project-b', convRoot:'shared-id', sessionId:'session-1' }), null);
  assert.equal(idx.pendingCompaction({ projectId:'project-a', convRoot:'shared-id', sessionId:'session-2' }), null);
});

test('supersessions keep pinned history visible in sibling branches until each has its own replacement', t => {
  const idx = fixture(t);
  const rec = more => idx.recordTurn({ projectId: 'p', requestText: 'decision', ...more }).entry_uid;
  const old = rec({ pinned: true }), a = rec({ taskId:'A', revId:'a' }), b = rec({ taskId:'B', revId:'b' });
  const y = rec({ projectId:'q' });
  const scope = key => ({ projectId:'p', taskId:key, tipRevId:key.toLowerCase() });
  assert.throws(() => idx.supersede(old, y));
  assert.throws(() => idx.supersede(old, b, scope('A')));
  assert.throws(() => idx.supersede(a, a, scope('A')));
  idx.supersede(old, a, scope('A'));
  assert.ok(!idx.activeDecisions(scope('A')).some(x => x.entry_uid === old));
  assert.ok(idx.activeDecisions(scope('B')).some(x => x.entry_uid === old && x.pinned));
  idx.supersede(old, b, scope('B'));
  assert.ok(!idx.activeDecisions(scope('A')).some(x => x.entry_uid === old));
  assert.ok(!idx.activeDecisions(scope('B')).some(x => x.entry_uid === old));
  assert.throws(() => idx.supersede(a, old, scope('A')));
  assert.equal(idx.getEntry(old).pinned, true);
});

test('legacy replacement pointers and pinned labels restore sibling visibility after reopening an index', t => {
  const idx = fixture(t);
  const opts = { projectId:'p', taskId:'b', tipRevId:'rev-b' };
  const old = idx.recordTurn({ projectId:'p', pinned:true, requestText:'keep' }).entry_uid;
  const a = idx.recordTurn({ projectId:'p', taskId:'a', revId:'rev-a', requestText:'replacement' }).entry_uid;
  idx.db.prepare('UPDATE context_archive SET superseded_by=?, pinned=0 WHERE entry_uid=?').run(a, old);
  const reopened = new ContextIndex(idx.db);
  assert.ok(reopened.activeDecisions(opts).some(rule => rule.entry_uid === old && rule.pinned));
  assert.ok(!reopened.activeDecisions({ projectId:'p', taskId:'a', tipRevId:'rev-a' }).some(rule => rule.entry_uid === old));
});
