'use strict';
// Token-free tests of the per-turn context store (src/studio/ops/turn-context.js): capture, tables of contents, the code map,
// search, selective opening, deduplication, the fresh-session pack and the context-size lookup.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const objects = require('../src/studio/core/studio-objects');
const { TurnContext, toolKind, hunkRange } = require('../src/studio/ops/turn-context');

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-test-'));
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { tc: new TurnContext({ db, objects }), db, dir };
}
let n = 0;
const job = (dir, text, more) => ({ id: 'j' + (++n), agent: 'claude', text, cwd: dir, mode: 'auto', startedAt: new Date(Date.now() - 5000).toISOString(), ...(more || {}) });
const finish = (tc, j, answer, more) => { j.finishedAt = new Date().toISOString(); return tc.finish(j, { ok: true, finalText: answer, usage: { input: 10, cached: 90000, cache_write: 0, output: 50, turns: 1 }, convRoot: 'conv-1', ...(more || {}) }); };

const SRC = [
  "'use strict';",
  'function alpha(a) {',
  '  return a + 1;',
  '}',
  'class Box {',
  '  open(x) {',
  '    return x * 2;',
  '  }',
  '}',
  'const beta = (y) => {',
  '  return y - 1;',
  '};',
  ''
].join('\n');

test('tool names of the three CLIs map to one kind', () => {
  for (const [name, kind] of [['Read', 'read'], ['Edit', 'edit'], ['Write', 'edit'], ['Bash', 'exec'], ['PowerShell', 'exec'], ['Grep', 'search'], ['Glob', 'search'], ['WebFetch', 'web'], ['web_search', 'web'],
    ['command', 'exec'], ['file_change', 'edit'], ['mcp:agentchat/delegate', 'mcp'], ['mcp__agentchat__leave_note', 'mcp'], ['run_command', 'exec'], ['view_file', 'read'], ['grep_search', 'search'], ['Task', 'agent'], ['TodoWrite', 'other']]) {
    assert.equal(toolKind(name), kind, name);
  }
  assert.deepEqual(hunkRange('@@ -1,2 +10,3 @@\n x\n@@ -40 +50,2 @@\n'), [10, 51]);
});

test('a turn is captured as a version with numbered entries, and parts open selectively', t => {
  const { tc, db, dir } = fixture(t);
  const file = path.join(dir, 'app.js'); fs.writeFileSync(file, SRC);
  const j = job(dir, 'alpha 함수를 고쳐줘. 절대 beta는 건드리지 마');
  tc.begin(j, { prompt: '[이 창의 안내]\n' + j.text, convRoot: 'conv-1' });
  tc.step(j, { kind: 'say', detail: '파일을 먼저 읽겠습니다.' });
  tc.step(j, { kind: 'tool', tool: 'Read', label: '파일 읽기', detail: file, id: 't1', input: { file_path: file, offset: 1, limit: 12 } });
  tc.toolResult(j, 't1', 'done', [{ type: 'text', text: SRC }]);
  const big = Array.from({ length: 3000 }, (_, i) => 'line ' + i + ' ok').join('\n') + '\nERROR: 2 tests failed\nsummary: 54 passed';
  tc.step(j, { kind: 'tool', tool: 'Bash', label: '명령 실행', detail: 'npm test', id: 't2', input: { command: 'npm test' } });
  tc.toolState(j, 't2', 'fail');
  tc.toolResult(j, 't2', 'fail', big, 1);
  fs.writeFileSync(file, SRC.replace('return a + 1;', 'return a + 2;'));
  tc.step(j, { kind: 'tool', tool: 'Edit', label: '파일 수정', detail: file, id: 't3', input: { file_path: file, old_string: 'return a + 1;', new_string: 'return a + 2;' } });
  tc.toolResult(j, 't3', 'done', 'The file has been updated');
  const id = finish(tc, j, '고쳤습니다. alpha만 바꿨습니다.', { ctxTokens: 123456 });
  assert.ok(id && j.tc === null && j.tcId === id);

  const v = tc.version('v' + id.slice(0, 8));
  assert.equal(v.context_tokens, 123456);
  assert.match(v.lines[0], /#0  요청  "alpha 함수를/);
  assert.match(v.lines[1], /#1  중간 발언  파일을 먼저 읽겠습니다/);
  assert.match(v.lines[2], /#2  파일 읽기  app\.js 1~12줄/);
  assert.match(v.lines[3], /#3  명령 실행  npm test · 종료 1 · 실패 · ERROR: 2 tests failed/);
  assert.match(v.lines[4], /#4  파일 수정  app\.js 3줄/);
  assert.match(v.lines[5], /#답  답  "고쳤습니다/);

  const toc = tc.toc({ conv: 'conv-1' });
  assert.equal(toc.lines.length, 1);
  assert.match(toc.lines[0], /^v[0-9a-f]{8}  .* Claude  "alpha 함수를 고쳐줘.*"  \[.*(constraint|requirement).*\]  파일 1 · 항목 4/);

  const ref = 'v' + id.slice(0, 8) + '#3';
  const tail = tc.open({ ref, tail: 2 });
  assert.equal(tail.total_lines, 3002);
  assert.match(tail.text, /^3001: ERROR: 2 tests failed\n3002: summary: 54 passed\n$/);
  const grep = tc.open({ ref, grep: '/ERROR/', context: 1 });
  assert.match(grep.text, /3000: line 2999 ok\n3001: ERROR: 2 tests failed\n3002: summary: 54 passed/);
  assert.match(tc.open({ ref, lines: '10-11' }).text, /^10: line 9 ok\n11: line 10 ok\n$/);
  const capped = tc.open({ ref, max_tokens: 200 });
  assert.match(capped.shown, /최대 토큰에서 잘림/);
  assert.ok(capped.text.length < 1200);
  assert.equal(tc.open({ ref, part: 'input' }).text, '1: {"command":"npm test"}\n');
  assert.match(tc.open({ ref: 'v' + id.slice(0, 8), part: 'prompt' }).text, /^1: \[이 창의 안내\]/);
  assert.match(tc.open({ ref: 'v' + id.slice(0, 8) + '#0' }).text, /alpha 함수를 고쳐줘/);
  assert.match(tc.open({ ref: 'v' + id.slice(0, 8), part: 'answer' }).text, /고쳤습니다/);

  // the code map: the read covers lines 1~12, the edit landed on line 3 (inside alpha)
  const fa = tc.file({ file: 'app.js', symbol: 'alpha' });
  assert.match(fa.symbol[0], /^alpha 2~4줄/);
  assert.ok(fa.lines.some(l => /#4  고침 3줄/.test(l)) && fa.lines.some(l => /#2  읽음 1~12줄/.test(l)));
  assert.deepEqual(fa.edited_in, ['v' + id.slice(0, 8)]);
  const fb = tc.file({ file: 'app.js', symbol: 'Box.open' });
  assert.ok(fb.lines.some(l => /#2  읽음/.test(l)) && !fb.lines.some(l => /고침/.test(l)), JSON.stringify(fb));
  assert.ok(Array.isArray(tc.file({ file: 'app.js', symbol: 'nope' }).symbols));

  // the file changed after the turn: the read is marked
  const later = new Date(Date.now() + 60000); fs.utimesSync(file, later, later);
  assert.match(tc.version('v' + id.slice(0, 8)).lines[2], /이후 바뀜/);

  const s = tc.search({ query: 'tests failed', conv: 'conv-1' });
  assert.ok(s.lines.some(l => l.startsWith('v' + id.slice(0, 8) + '#3')), JSON.stringify(s));
  assert.equal(tc.search({ query: 'tests failed', conv: 'conv-1', kind: 'read' }).lines.length, 0);
  assert.equal(tc.search({ query: 'tests failed', conv: 'other' }).lines.length, 0);
  assert.equal(tc.search({ query: 'tests failed', scope: 'all' }).lines.length > 0, true);
  assert.ok(db.prepare("SELECT COUNT(*) n FROM tc_entries WHERE output_ref LIKE 'o:%'").get().n >= 1); // the long output is in the object store
});

test('the same long output is stored once, and a result without a step gets the next step\'s name', t => {
  const { tc, db, dir } = fixture(t);
  const out = 'x'.repeat(300 * 1024);
  const j = job(dir, 'read twice');
  tc.begin(j, { prompt: 'p', convRoot: 'conv-2' });
  tc.step(j, { kind: 'tool', tool: 'Read', label: '파일 읽기', id: 'a', input: { file_path: path.join(dir, 'big.txt') } }); tc.toolResult(j, 'a', 'done', out);
  tc.step(j, { kind: 'tool', tool: 'Read', label: '파일 읽기', id: 'b', input: { file_path: path.join(dir, 'big.txt') } }); tc.toolResult(j, 'b', 'done', out);
  tc.toolResult(j, 'view_file', 'DONE', 'agy result');
  tc.step(j, { kind: 'tool', tool: 'view_file', label: '파일 보기', detail: 'x.txt', state: 'done' });
  const id = finish(tc, j, 'ok');
  const refs = db.prepare('SELECT DISTINCT output_ref FROM tc_entries WHERE turn_id=? AND output_ref LIKE ?').all(id, 'o:%');
  assert.equal(refs.length, 1);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM object_parts').get().n, 1);
  const v = tc.version(id.slice(0, 8));
  assert.equal(v.lines.length, 1 + 3 + 1);
  assert.match(v.lines[3], /#3  파일 읽기\(view_file\)/);
});

test('codex file changes take their lines from the diff; context size falls back to the usage average', t => {
  const { tc, dir } = fixture(t);
  const j = job(dir, 'codex edit', { agent: 'codex' });
  tc.begin(j, { prompt: 'p', convRoot: 'conv-3' });
  tc.step(j, { kind: 'tool', tool: 'file_change', label: '파일 변경', id: 'c1', input: { type: 'fileChange', changes: [{ path: 'src/a.js', diff: '@@ -5,2 +5,4 @@\n-x\n+y\n+z\n' }] } });
  tc.toolResult(j, 'c1', 'completed', 'applied');
  j.sessionId = 'thread-1'; j.resumeId = null;
  tc.finish(j, { ok: true, finalText: 'done', usage: { input: 1000, cached: 9000, cache_write: 0, output: 5, turns: 2 }, convRoot: 'conv-3' });
  const f = tc.file({ file: 'src/a.js' });
  assert.ok(f.lines.some(l => /고침 5~8줄/.test(l)), JSON.stringify(f));
  assert.equal(tc.lastCtxTokens('codex', 'thread-1'), 5000);
  assert.equal(tc.lastCtxTokens('claude', 'thread-1'), 0);
});

test('the page gets one turn\'s tool calls by job id, cut to head and tail, and one call whole', t => {
  const { tc, dir } = fixture(t);
  const j = job(dir, 'steps for the page');
  tc.begin(j, { prompt: 'p', convRoot: 'conv-9' });
  tc.step(j, { kind: 'say', detail: '먼저 확인하겠습니다.' });
  const big = Array.from({ length: 2000 }, (_, i) => 'row ' + i).join('\n') + '\nERROR at the end';
  tc.step(j, { kind: 'tool', tool: 'PowerShell', label: '목록 보기', detail: 'Get-ChildItem', id: 'p1', input: { command: 'Get-ChildItem', description: '목록 보기' } });
  tc.toolResult(j, 'p1', 'fail', big, 1);
  tc.step(j, { kind: 'tool', tool: 'command', label: '명령 실행', detail: 'git status', id: 'c1', input: { type: 'commandExecution', command: 'powershell -Command "git status"', commandActions: [{ command: 'git status' }], aggregatedOutput: 'a copy of the output' } });
  tc.toolResult(j, 'c1', 'done', 'clean', 0);
  tc.step(j, { kind: 'tool', tool: 'Edit', label: '파일 수정', detail: 'a.js', id: 'e1', input: { file_path: path.join(dir, 'a.js'), old_string: 'a', new_string: 'b'.repeat(5000) } });
  finish(tc, j, 'ok');

  const r = tc.jobSteps({ job: j.id });
  assert.match(r.version, /^v[0-9a-f]{8}$/);
  assert.deepEqual(r.entries.map(e => e.toolId), ['p1', 'c1', 'e1']); // tool calls only, in order
  const [p, c, e] = r.entries;
  assert.equal(p.kind, 'exec'); assert.equal(p.status, 'fail'); assert.equal(p.exitCode, 1); assert.equal(p.done, true);
  assert.equal(p.outputCut, true); assert.equal(p.outputLines, 2001);
  assert.equal(p.output.length, 3000 + '\n…\n'.length); // 3000 characters plus the cut marker
  assert.match(p.output, /^row 0\nrow 1\n/); assert.match(p.output, /ERROR at the end$/); // head and tail both kept
  assert.deepEqual(p.input, { command: 'Get-ChildItem', description: '목록 보기' }); assert.equal(p.inputCut, false);
  assert.equal(c.input.commandActions[0].command, 'git status'); assert.equal('aggregatedOutput' in c.input, false);
  assert.equal(c.output, 'clean'); assert.equal(c.exitCode, 0);
  assert.equal(e.inputCut, true); assert.equal(e.input.new_string.length, 2000 + '\n…\n'.length); assert.equal(e.done, false); // no result came back

  const whole = tc.jobSteps({ job: j.id, seq: p.seq });
  assert.equal(whole.entries.length, 1);
  assert.equal(whole.entries[0].output, big); assert.equal(whole.entries[0].outputCut, false);
  assert.equal(tc.jobSteps({ job: j.id, seq: e.seq }).entries[0].input.new_string.length, 5000);
  assert.deepEqual(tc.jobSteps({ job: 'nope' }), { job: 'nope', version: null, entries: [] });
  assert.throws(() => tc.jobSteps({}), /job/);
});

test('the pack for a fresh session holds recent turns, the table of contents, file notes and decisions within its budget', t => {
  const { tc, dir } = fixture(t);
  const file = path.join(dir, 'app.js'); fs.writeFileSync(file, SRC);
  for (let i = 0; i < 4; i++) {
    const j = job(dir, i === 0 ? '앞으로 테스트는 반드시 가짜 CLI로만 돌리기로 결정' : '작업 ' + i + ' app.js 손보기', { resumeId: i ? 'sess-1' : null });
    tc.begin(j, { prompt: 'p', convRoot: 'conv-4' });
    tc.step(j, { kind: 'tool', tool: 'Read', label: '파일 읽기', id: 'r' + i, input: { file_path: file } }); tc.toolResult(j, 'r' + i, 'done', SRC);
    j.sessionId = 'sess-1';
    finish(tc, j, '답 ' + i + ' '.repeat(10) + '내용', { convRoot: 'conv-4', ctxTokens: 250000 + i });
  }
  const p = tc.pack({ conv: 'conv-4', cwd: dir, request: 'app.js의 alpha를 다시 봐줘', mentions: ['app.js'] });
  assert.ok(p.tokens > 0 && p.tokens <= 6000);
  assert.match(p.text, /turn_context/);
  assert.match(p.text, /\[최근 턴\][\s\S]*작업 3/);
  assert.match(p.text, /\[버전 목차 · 최근 4개\]/);
  assert.match(p.text, /\[관련 파일\]\n- app\.js/);
  assert.match(p.text, /\[지금까지의 결정·제약[^\]]*\]\n- v[0-9a-f]{8} (결정|제약): 앞으로 테스트는/);
  const small = tc.pack({ conv: 'conv-4', cwd: dir, budget: 200 });
  assert.ok(small.tokens <= 260, String(small.tokens));
  assert.equal(tc.lastCtxTokens('claude', 'sess-1'), 250003);
});
