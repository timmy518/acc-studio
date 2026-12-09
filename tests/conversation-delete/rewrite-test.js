'use strict';
// Unit checks of src/server/conversation-delete.js (deleting a conversation, POST /api/delete): the guarded rewrite of a JSON-lines
// file that other processes append to, the attachment paths of a request, and the tombstone rule. No server, no model.
//   node --test tests/conversation-delete/rewrite-test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { guardedRewrite, attachmentPaths, covered, insideDir } = require('../../src/server/conversation-delete');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-rewrite-'));
test.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* left in the temp folder */ } });
const line = o => JSON.stringify(o) + '\n';
const tmpLeft = () => fs.readdirSync(dir).filter(f => f.endsWith('.tmp'));

test('drops the picked lines and keeps everything else byte for byte, unparseable lines included', async () => {
  const f = path.join(dir, 'a.jsonl');
  const keep1 = line({ ts: '2026-01-01T00:00:00.000Z', session_id: 'keep', summary: '남김 ✓' });
  const broken = '{"ts":"2026-01-01T00:00:01.000Z","session_id":"gone", not json\r\n';
  const blank = '\n';
  const keep2 = '  ' + JSON.stringify({ ts: '2026-01-01T00:00:03.000Z', session_id: 'keep' }) + '  \r\n';
  const array = '["gone"]\n';
  const tail = '{"ts":"2026-01-01T00:00:09.000Z","session_id":"gone"'; // a partial last line (no newline, does not parse)
  fs.writeFileSync(f, line({ ts: '2026-01-01T00:00:00.500Z', session_id: 'gone' }) + keep1 + broken + blank + line({ ts: '2026-01-01T00:00:02.000Z', session_id: 'gone' }) + keep2 + array + tail);
  let replaced = 0;
  const r = await guardedRewrite(f, o => o.session_id === 'gone', { onReplaced: () => { replaced++; } });
  assert.deepStrictEqual([r.ok, r.removed, r.attempts], [true, 2, 1]);
  assert.strictEqual(replaced, 1);
  assert.strictEqual(fs.readFileSync(f, 'utf8'), keep1 + broken + blank + keep2 + array + tail);
  assert.deepStrictEqual(tmpLeft(), []);
});

test('nothing to drop: the file is not written at all', async () => {
  const f = path.join(dir, 'b.jsonl');
  fs.writeFileSync(f, line({ ts: '1', session_id: 'keep' }));
  const before = fs.statSync(f).mtimeMs;
  let replaced = 0;
  const r = await guardedRewrite(f, () => false, { onReplaced: () => { replaced++; } });
  assert.deepStrictEqual([r.ok, r.removed, replaced, fs.statSync(f).mtimeMs], [true, 0, 0, before]);
});

test('a line appended by another process between the two stats is detected, and nothing is lost', async () => {
  const f = path.join(dir, 'c.jsonl');
  const late = line({ ts: '2026-01-01T00:00:05.000Z', session_id: 'other', summary: 'appended meanwhile' });
  fs.writeFileSync(f, line({ ts: '2026-01-01T00:00:00.000Z', session_id: 'gone' }) + line({ ts: '2026-01-01T00:00:01.000Z', session_id: 'keep' }));
  const seen = [];
  const r = await guardedRewrite(f, o => o.session_id === 'gone', { retryMs: 5, beforeSwap: attempt => { seen.push(attempt); if (attempt === 1) fs.appendFileSync(f, late); } });
  assert.deepStrictEqual([r.ok, r.removed, r.attempts, seen], [true, 1, 2, [1, 2]]);
  assert.strictEqual(fs.readFileSync(f, 'utf8'), line({ ts: '2026-01-01T00:00:01.000Z', session_id: 'keep' }) + late);
  assert.deepStrictEqual(tmpLeft(), []);
});

test('a file that keeps changing is left as it is (with every append) and the rewrite reports failure', async () => {
  const f = path.join(dir, 'd.jsonl');
  const first = line({ ts: '1', session_id: 'gone' }) + line({ ts: '2', session_id: 'keep' });
  fs.writeFileSync(f, first);
  let n = 0;
  const r = await guardedRewrite(f, o => o.session_id === 'gone', { retryMs: 5, attempts: 3, beforeSwap: () => { fs.appendFileSync(f, line({ ts: '9', session_id: 'x' + (++n) })); } });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(fs.readFileSync(f, 'utf8'), first + line({ ts: '9', session_id: 'x1' }) + line({ ts: '9', session_id: 'x2' }) + line({ ts: '9', session_id: 'x3' }));
  assert.deepStrictEqual(tmpLeft(), []);
});

test('a missing file is fine', async () => {
  const r = await guardedRewrite(path.join(dir, 'none.jsonl'), () => true);
  assert.deepStrictEqual([r.ok, r.removed, r.missing], [true, 0, true]);
});

test('attachment paths are read from the 「[첨부 파일]」 block of a request', () => {
  const t = '이걸 봐 줘\n\n[첨부 파일]\n- C:/x/handoff/uploads/20261209/abc-a (1).png (image/png)\n- C:/x/handoff/uploads/20261209/abd-b.txt\n(위 파일을 읽어 참고하라. 이미지는 Read 도구로 열면 보인다.)';
  assert.deepStrictEqual(attachmentPaths(t), ['C:/x/handoff/uploads/20261209/abc-a (1).png', 'C:/x/handoff/uploads/20261209/abd-b.txt']);
  assert.deepStrictEqual(attachmentPaths('첨부 없음'), []);
});

test('the tombstone covers entries at or before its time, not after', () => {
  const d = { s1: '2026-12-09T10:00:00.000Z' };
  assert.strictEqual(covered(d, 's1', '2026-12-09T09:59:59.999Z'), true);
  assert.strictEqual(covered(d, 's1', '2026-12-09T10:00:00.000Z'), true);
  assert.strictEqual(covered(d, 's1', '2026-12-09T10:00:00.001Z'), false);
  assert.strictEqual(covered(d, 's2', '2000-01-01T00:00:00.000Z'), false);
  assert.strictEqual(covered(d, 'constructor', '2000'), false);
});

test('insideDir accepts files inside the folder only', () => {
  const up = path.join(dir, 'uploads'); fs.mkdirSync(up, { recursive: true });
  const inside = path.join(up, 'f.txt'); fs.writeFileSync(inside, 'x');
  const outside = path.join(dir, 'g.txt'); fs.writeFileSync(outside, 'x');
  assert.strictEqual(insideDir(up, inside), true);
  assert.strictEqual(insideDir(up, outside), false);
  assert.strictEqual(insideDir(up, path.join(up, '..', 'g.txt')), false);
  assert.strictEqual(insideDir(up, up), false);
  assert.strictEqual(insideDir(up, path.join(up, 'missing.txt')), false);
});
