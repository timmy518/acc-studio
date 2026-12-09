'use strict';
process.env.WORK_STUDIO_UI = '1'; // this suite drives the studio page and its API, which the window keeps closed unless this is set
// End-to-end verification of Lossless Plaintext Context Archive, 3-Layer Linkage (pre-edit discussions -> code edits),
// Auto/Manual Labeling, SQLite FTS5 Trigram Korean/English Search, and Compaction Detection + Recovery Injection.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { Script } = require('node:vm');
const { setTimeout: wait } = require('node:timers/promises');

const root = path.join(__dirname, '..');
const { ContextIndex } = require('../src/studio/ops/studio-context-index');

test('1. pre-edit conversation decisions & constraints automatically link to later code edits and file traces', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const idx = new ContextIndex(db);

    // Turn 1 (NO code edit yet!): pre-edit architectural decision & strict constraint mentioning engine.py & schema.sql
    const t1 = idx.recordTurn({
      projectId: 'proj-1', convRoot: 'conv-A', agent: 'codex',
      requestText: 'engine.py는 A 방식 대신 B 방식으로 결정하자. 단, 기존 schema.sql은 절대 수정하지 마라.',
      answerText: '알겠습니다. engine.py에 B 방식을 적용하고 schema.sql은 건드리지 않겠습니다.',
      changedFiles: []
    });
    assert.ok(t1.labels.includes('decision'));
    assert.ok(t1.labels.includes('constraint'));
    assert.ok(t1.files.includes('engine.py'));
    assert.ok(t1.files.includes('schema.sql'));

    // Turn 2 (long exploratory discussion in between)
    const t2 = idx.recordTurn({
      projectId: 'proj-1', convRoot: 'conv-A', agent: 'claude',
      requestText: '기존 프로젝트는 비밀값 암호화작업중이니까 아직 외부 업로드 금지',
      answerText: '네, 비밀값 암호화 완료 전까지 업로드를 보류합니다.',
      changedFiles: []
    });
    idx.pinEntry(t2.entry_uid, { pinned: true, label: 'security', reason: '암호화 전 업로드 금지' });

    // Turn 3 (much later! Actually modifies engine.py at rev-41 with vague prompt "아까 정한 방식으로 고쳐")
    const t3 = idx.recordTurn({
      projectId: 'proj-1', convRoot: 'conv-A', revId: 'rev-41', agent: 'codex',
      requestText: '아까 정한 방식으로 engine.py 수정 완료해',
      answerText: 'engine.py 수정을 마쳤습니다.',
      changedFiles: ['engine.py']
    });
    assert.ok(t3.labels.includes('code_change'));
    // Turn 3 MUST automatically snapshot active pre-edit decisions (t1 & t2)!
    assert.ok(t3.active_decisions.includes(t1.entry_uid), 'code edit must link back to pre-edit decision t1');
    assert.ok(t3.active_decisions.includes(t2.entry_uid), 'code edit must link back to pinned constraint t2');

    // Trace by code revision `rev-41` -> recovers pre-edit Turn 1 & Turn 2!
    const traceRev = idx.traceFor({ projectId: 'proj-1', revId: 'rev-41' });
    assert.equal(traceRev.direct.length, 1);
    assert.ok(traceRev.pre_edit_decisions.some(d => d.entry_uid === t1.entry_uid));
    assert.ok(traceRev.pre_edit_decisions.some(d => d.entry_uid === t2.entry_uid));

    // Korean substring FTS5 trigram search (`비밀값` inside `비밀값 암호화작업중이니까`)
    const krHits = idx.search({ projectId: 'proj-1', query: '비밀값' });
    assert.equal(krHits.length, 1);
    assert.equal(krHits[0].entry_uid, t2.entry_uid);

    // Cross-conversation lookup within same project_id (conv-B finds conv-A's pinned constraint!)
    const crossHits = idx.search({ projectId: 'proj-1', convRoot: 'conv-B', scope: 'project', label: 'security' });
    assert.equal(crossHits.length, 1);
    assert.equal(crossHits[0].entry_uid, t2.entry_uid);

    // Full plaintext + surrounding conversation window retrieval
    const full = idx.getEntry(t2.entry_uid, { window: 1 });
    assert.equal(full.surrounding.length, 3);
    assert.equal(full.surrounding[0].entry_uid, t1.entry_uid);
    assert.equal(full.surrounding[2].entry_uid, t3.entry_uid);

    // Supersede old decision -> removed from active decisions
    const t4 = idx.recordTurn({ projectId: 'proj-1', convRoot: 'conv-A', agent: 'codex', requestText: 'B 방식 대신 C 방식으로 확정', answerText: 'C 방식으로 변경합니다.' });
    idx.supersede(t1.entry_uid, t4.entry_uid);
    const activeNow = idx.activeDecisions({ projectId: 'proj-1', convRoot: 'conv-A' });
    assert.ok(!activeNow.some(d => d.entry_uid === t1.entry_uid));
    assert.ok(activeNow.some(d => d.entry_uid === t4.entry_uid));
  } finally { db.close(); }
});

test('2. token-drop compaction auto-detection & single-shot recovery index generation', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const idx = new ContextIndex(db);
    idx.recordTurn({
      projectId: 'proj-2', convRoot: 'conv-X', agent: 'antigravity',
      requestText: '절대 API 키를 쓰지 말고 구독 CLI만 유지해야 한다',
      answerText: '네, 구독 CLI 전용 원칙을 준수합니다.'
    });

    // Turn 1: 90k tokens (no compaction)
    assert.equal(idx.observeUsage({ projectId: 'proj-2', convRoot: 'conv-X', sessionId: 'sess-1', agent: 'antigravity', usage: { input: 10000, cached: 80000 } }), null);
    assert.equal(idx.buildRecoveryPrompt({ projectId: 'proj-2', convRoot: 'conv-X', sessionId: 'sess-1' }), null);

    // Turn 2: sudden drop to 20k tokens (< 55% of 90k) -> auto-detected compaction!
    const comp = idx.observeUsage({ projectId: 'proj-2', convRoot: 'conv-X', sessionId: 'sess-1', agent: 'antigravity', usage: { input: 5000, cached: 15000 } });
    assert.ok(comp && comp.reason === 'token_drop');

    // Next turn builds compact recovery index ONCE and marks it recovered!
    const rec = idx.buildRecoveryPrompt({ projectId: 'proj-2', convRoot: 'conv-X', sessionId: 'sess-1', runId: 'run-after-compact' });
    assert.ok(rec);
    assert.match(rec.text, /압축\(컴팩션\) 컨텍스트 복구 인덱스/);
    assert.match(rec.text, /구독 CLI/);
    assert.equal(idx.buildRecoveryPrompt({ projectId: 'proj-2', convRoot: 'conv-X', sessionId: 'sess-1' }), null, 'recovery should inject once per compaction');
  } finally { db.close(); }
});

test('3. MCP exposes context_index in normal trial chats and search/get/pin/trace inside work_version in Studio', async () => {
  const listTools = async extraEnv => {
    const child = spawn(process.execPath, [path.join(root, 'hooks', 'agentchat-mcp.js')], {
      env: { ...process.env, AGENT_CHAT_PORT: '47899', AGENT_CHAT_JOB: 'j-ctx', ...extraEnv },
      windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']
    });
    let out = '';
    child.stdout.on('data', d => { out += d.toString('utf8'); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n');
    child.stdin.end();
    await once(child, 'close');
    return JSON.parse(out.trim().split('\n')[0]).result.tools;
  };

  // The base agentchat tools (their number is pinned by tests/token-opt); each case below adds exactly one tool.
  const baseTools = await listTools({});
  assert.ok(!baseTools.some(t => t.name === 'context_index' || t.name === 'work_version'));

  // Normal trial chat (WORK_CONTEXT_INDEX=1, no WORK_CAP): base tools + context_index
  const normalTools = await listTools({ WORK_CONTEXT_INDEX: '1' });
  assert.ok(normalTools.some(t => t.name === 'context_index'));
  assert.equal(normalTools.length, baseTools.length + 1);

  // Studio branch (WORK_CAP set): base tools + work_version (with context ops)
  const studioTools = await listTools({ WORK_CAP: 'cafebabe' });
  assert.equal(studioTools.length, baseTools.length + 1);

  // turn_context only where the server asks for it (a fresh session started with a pack)
  const withTurns = await listTools({ AGENT_CHAT_TURN_CONTEXT: '1' });
  assert.ok(withTurns.some(t => t.name === 'turn_context'));
  assert.ok(!normalTools.some(t => t.name === 'turn_context'));
  const wv = studioTools.find(t => t.name === 'work_version');
  for (const op of ['search-context', 'get-context', 'pin-context', 'context-trace']) {
    assert.ok(wv.inputSchema.properties.op.enum.includes(op), 'missing work_version op: ' + op);
  }
});

test('4. live HTTP server: pre-edit chat archived -> compaction marked -> next turn automatically receives recovery index in prompt', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-http-'));
  const area = path.join(tmp, 'projects'), proj = path.join(area, 'demo');
  fs.mkdirSync(proj, { recursive: true });
  fs.mkdirSync(path.join(tmp, 'materials'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'engine.py'), 'def run(): return 1\n');
  fs.writeFileSync(path.join(proj, 'work-context.json'), JSON.stringify({ project_id: 'ctx-live-proj' }));

  const probe = net.createServer(); probe.listen(0, '127.0.0.1'); await once(probe, 'listening');
  const port = probe.address().port; await new Promise(r => probe.close(r));
  const base = 'http://127.0.0.1:' + port;

  const env = {
    ...process.env, SHARED_TEST_DIR: tmp, WORK_VERSION_AREA: area, WORK_VERSION_LIBRARY: path.join(tmp, 'materials'),
    AGENTS_HANDOFF_DIR: tmp, AGENTS_HANDOFF_PENDING: path.join(tmp, 'pending'), LIVE_VIEW_HOST: '127.0.0.1'
  };
  for (const k of ['AGENT_CHAT_LOOP_PID', 'AGENT_CHAT_JOB', 'LIVE_VIEW_PROXY', 'LIVE_VIEW_TOKEN']) delete env[k];
  for (const [vName, bName] of [['CLAUDE_BIN', 'claude'], ['CODEX_BIN', 'codex'], ['AGY_BIN', 'agy']]) {
    env[vName] = path.join(tmp, bName + '.exe');
    fs.closeSync(fs.openSync(env[vName], 'a'));
  }

  let out = '';
  const child = spawn(process.execPath, [path.join(__dirname, 'shared-conversation', 'instance.js'), path.join(root, 'src', 'server', 'live-view.js'), String(port)], {
    env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', d => out += d);
  child.stderr.on('data', d => out += d);

  const api = async (route, body) => {
    const r = await fetch(base + route, body === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Agent-Chat': '1' }, body: JSON.stringify(body)
    });
    const j = await r.json();
    if (!r.ok) throw Error(j.error || String(r.status));
    return j;
  };
  const runTurn = async text => {
    fs.writeFileSync(path.join(tmp, 'fake.json'), JSON.stringify({}));
    await api('/api/send', { agent: 'codex', text, cwd: proj, mode: 'safe', resume: false });
    for (let i = 0; i < 120; i++) {
      const list = await api('/api/work-versions?q=' + encodeURIComponent(text.slice(0, 20)));
      const hit = list.find(x => x.request === text && x.status !== '실행 중');
      if (hit) return api('/api/work-versions/' + hit.id);
      await wait(80);
    }
    throw Error('turn timeout: ' + out.slice(-800));
  };

  try {
    for (let i = 0; i < 100; i++) {
      if (child.exitCode !== null) throw Error('server exited: ' + out);
      try { if ((await fetch(base + '/versions/studio')).ok) break; } catch {}
      await wait(80);
    }
    // Verify studio.js parses cleanly with the new context search UI
    new Script(await (await fetch(base + '/versions/studio.js')).text());

    // Turn 1: pre-edit constraint (no code modified!)
    const r1 = await runTurn('절대 schema.sql을 수정하지 말고 engine.py는 B 방식으로 결정해');
    assert.equal(r1.final.ok, true);

    // Search via HTTP FTS5 API
    const sr = await api('/api/work-versions/context/search?projectId=ctx-live-proj&q=' + encodeURIComponent('schema.sql'));
    assert.equal(sr.results.length, 1);
    assert.ok(sr.results[0].labels.some(l => l.label === 'constraint'));

    // Mark compaction event -> Turn 2 MUST automatically receive recovery index containing Turn 1's pre-edit constraint!
    await api('/api/work-versions/context/compaction', { projectId: 'ctx-live-proj', reason: 'simulated_compact' });
    const r2 = await runTurn('이제 engine.py 작업 시작해');
    assert.match(r2.initial.prompt, /압축\(컴팩션\) 컨텍스트 복구 인덱스/);
    assert.match(r2.initial.prompt, /schema\.sql/);

    // Turn 3 after recovery: should NOT repeat recovery index!
    const r3 = await runTurn('세 번째 일반 요청');
    assert.doesNotMatch(r3.initial.prompt, /압축\(컴팩션\) 컨텍스트 복구 인덱스/);
  } finally {
    if (child.exitCode === null) {
      const done = once(child, 'exit');
      child.kill();
      await done;
    }
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 4, retryDelay: 120 });
  }
});

test('5. branch/revision-ancestor isolation: sibling branches & post-rewind revisions stay isolated, merged lineage inherits', async () => {
  const { WorkVersions } = require('../src/versions/work-versions');
  const { dispatch } = require('../src/studio/core/studio-operations');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-branch-'));
  const area = path.join(tmp, 'projects'), proj = path.join(area, 'demo');
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, 'main.js'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(proj, 'basic.test.js'), "const { test } = require('node:test'); test('ok', () => {});\n");
  fs.writeFileSync(path.join(proj, 'work-context.json'), JSON.stringify({ project_id: 'branch-iso-proj' }));

  const v = new WorkVersions(path.join(tmp, 'state'), area);
  try {
    // Seed initial run so Studio can initialize
    const job0 = { id: 'j0', agent: 'codex', cwd: proj, text: '초기 설정', mode: 'safe' };
    const runId = v.begin(job0, { agent: 'codex' }, {}, '초기 설정', []);
    v.finish(runId, job0, { ok: true, answer: '초기 설정 완료' });
    const rec = v.record(runId);

    // Pre-edit project-wide rule (rev_id = null, task_id = null)
    v.contextIndex.recordTurn({
      projectId: rec.project, convRoot: 'pre-init-chat', revId: null, taskId: null, agent: 'codex',
      requestText: '프로젝트 공통 원칙: 절대 평문 비밀키 저장 금지',
      answerText: '네, 평문 비밀키 저장 금지 원칙을 고정합니다.',
      pinned: true
    });

    await dispatch(v.studio, rec, { op: 'init', point: 'after' });
    const mainR0 = v.studio.project(rec.project).main;

    // Fork sibling branches A and B from R0
    const taskA = await dispatch(v.studio, rec, { op: 'fork', title: '분기A', owner: 'codex' });
    const taskB = await dispatch(v.studio, rec, { op: 'fork', title: '분기B', owner: 'claude' });

    // Branch B has a no-code discussion while STILL sitting at shared base R0 (taskId=taskB, revId=mainR0)
    v.contextIndex.recordTurn({
      projectId: rec.project, convRoot: 'studio-task:' + taskB.id, taskId: taskB.id, revId: mainR0, agent: 'claude',
      requestText: 'Branch B 사전 메모: Redis 사용 절대 금지',
      answerText: '분기B에서는 Redis를 사용하지 않겠습니다.'
    });

    // Branch B edits b.js -> R_B1 and gets approved review
    const wB1 = await dispatch(v.studio, rec, { op: 'write', task: taskB.id, expected: taskB.tip, path: 'b.js', text: '// Branch B 전용 규칙: 절대 sync I/O 금지\nmodule.exports = 2;\n' });
    const revB = await dispatch(v.studio, rec, { op: 'review', task: taskB.id, expected: wB1.tip });
    await dispatch(v.studio, rec, { op: 'decide', task: taskB.id, expected: wB1.tip, review: revB.id, decision: 'approved', note: 'Branch B 검토 승인: 비동기 I/O 유지 확정' });

    // Branch A edits a.js twice: R_A1 (good) -> R_A2 (bad decision we will undo!)
    const wA1 = await dispatch(v.studio, rec, { op: 'write', task: taskA.id, expected: taskA.tip, path: 'a.js', text: '// Branch A 전용 결정: SQLite WAL 모드로 결정\nmodule.exports = 10;\n' });
    const wA2 = await dispatch(v.studio, rec, { op: 'write', task: taskA.id, expected: wA1.tip, path: 'a.js', text: '// Branch A 실험 v2: 절대 금지될 임시 결정\nmodule.exports = 99;\n' });

    // 1) Branch A search (default scope='branch') sees shared pre-edit rule + Branch A edits, NEVER Branch B!
    const aSearch = await dispatch(v.studio, rec, { op: 'context-search', task: taskA.id });
    const aText = aSearch.results.map(x => x.summary).join('\n');
    assert.match(aText, /평문 비밀키/);
    assert.match(aText, /SQLite WAL/);
    assert.match(aText, /실험 v2/);
    assert.doesNotMatch(aText, /Redis/);
    assert.doesNotMatch(aText, /sync I\/O/);
    assert.doesNotMatch(aText, /Branch B 검토 승인/);

    // 2) Compaction recovery preview on Branch A strictly excludes sibling Branch B!
    const aRecov = await dispatch(v.studio, rec, { op: 'context-recovery-preview', task: taskA.id });
    assert.match(aRecov.text, /평문 비밀키/);
    assert.match(aRecov.text, /SQLite WAL/);
    assert.doesNotMatch(aRecov.text, /Redis/);
    assert.doesNotMatch(aRecov.text, /sync I\/O/);

    // 3) Explicit project scope CAN search across branches when requested
    const projSearch = await dispatch(v.studio, rec, { op: 'context-search', task: taskA.id, scope: 'project', query: 'Redis' });
    assert.equal(projSearch.results.length, 1);

    // 4) Undo Branch A from R_A2 back to R_A1 -> R_A2 decision is STRICTLY excluded from Branch A!
    const opsA = v.db.prepare('SELECT * FROM studio_ops WHERE p=? AND ref=? ORDER BY id DESC').all(rec.project, taskA.id);
    const undone = await dispatch(v.studio, rec, { op: 'undo', task: taskA.id, expected: wA2.tip, operation: opsA[0].id });
    assert.equal(undone.tip, wA1.tip);

    const aAfterUndo = await dispatch(v.studio, rec, { op: 'context-search', task: taskA.id });
    const aAfterText = aAfterUndo.results.map(x => x.summary).join('\n');
    assert.match(aAfterText, /SQLite WAL/);
    assert.doesNotMatch(aAfterText, /실험 v2/, 'post-rewind revision must not leak into branch search');

    const aRecovAfterUndo = await dispatch(v.studio, rec, { op: 'context-recovery-preview', task: taskA.id });
    assert.doesNotMatch(aRecovAfterUndo.text, /실험 v2/, 'post-rewind revision must not leak into compaction recovery');

    // 5) Merge Branch B into main -> Branch C forked from new main AUTOMATICALLY inherits Branch B + merge record!
    await dispatch(v.studio, rec, { op: 'submit', task: taskB.id, expected: wB1.tip });
    await v.studio.drain(rec.project);
    assert.equal(v.studio.task(rec.project, taskB.id).state, 'merged');

    const taskC = await dispatch(v.studio, rec, { op: 'fork', title: '분기C', owner: 'codex' });
    const cSearch = await dispatch(v.studio, rec, { op: 'context-search', task: taskC.id });
    const cText = cSearch.results.map(x => x.summary).join('\n');
    assert.match(cText, /평문 비밀키/, 'Branch C inherits pre-edit shared rule');
    assert.match(cText, /Redis/, 'Branch C inherits merged Branch B pre-commit discussion');
    assert.match(cText, /sync I\/O/, 'Branch C inherits merged Branch B code edit');
    assert.match(cText, /Branch B 검토 승인/, 'Branch C inherits merged Branch B review decision');
    assert.match(cText, /병합 완료/, 'Branch C inherits merge record');
    assert.doesNotMatch(cText, /SQLite WAL/, 'Branch C must not see unmerged Branch A');

    // Unmerged Branch A STILL does not see merged Branch B!
    const aStillIso = await dispatch(v.studio, rec, { op: 'context-search', task: taskA.id });
    assert.doesNotMatch(aStillIso.results.map(x => x.summary).join('\n'), /sync I\/O/);
  } finally {
    v.db.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 4, retryDelay: 120 });
  }
});

test('6. non-AI Studio actions (manual write, context edit, checkpoint, review decide, conflict resolve, merge) auto-index into FTS5', async () => {
  const { WorkVersions } = require('../src/versions/work-versions');
  const { dispatch } = require('../src/studio/core/studio-operations');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-nonai-'));
  const area = path.join(tmp, 'projects'), proj = path.join(area, 'demo');
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, 'shared.txt'), 'line1\nline2\n');
  fs.writeFileSync(path.join(proj, 'basic.test.js'), "const { test } = require('node:test'); test('ok', () => {});\n");
  fs.writeFileSync(path.join(proj, 'work-context.json'), JSON.stringify({ project_id: 'nonai-idx-proj' }));

  const v = new WorkVersions(path.join(tmp, 'state'), area);
  try {
    const job0 = { id: 'j0', agent: 'codex', cwd: proj, text: '초기화', mode: 'safe' };
    const runId = v.begin(job0, { agent: 'codex' }, {}, '초기화', []);
    v.finish(runId, job0, { ok: true, answer: '완료' });
    const rec = v.record(runId);
    await dispatch(v.studio, rec, { op: 'init', point: 'after' });

    const t1 = await dispatch(v.studio, rec, { op: 'fork', title: '수동편집-분기1', owner: 'codex' });
    const t2 = await dispatch(v.studio, rec, { op: 'fork', title: '충돌테스트-분기2', owner: 'claude' });

    // (a) Manual web code edit + note
    const e1 = await dispatch(v.studio, rec, { op: 'write', task: t1.id, expected: t1.tip, path: 'shared.txt', text: 'line1-from-t1\nline2\n', note: '첫 번째 분기에서 shared.txt 헤더 교정' });
    // (b) Manual context edit with constraint
    const e2 = await dispatch(v.studio, rec, { op: 'write', task: t1.id, expected: e1.tip, space: 'context', path: 'shared/policy.md', text: '절대 운영 DB에 직접 쓰기 금지\n' });
    // (c) Manual checkout folder edit + checkpoint
    const co = await dispatch(v.studio, rec, { op: 'checkout', task: t1.id, expected: e2.tip });
    fs.writeFileSync(path.join(co.folder, 'manual_local.js'), 'exports.ok = true;\n');
    const cp = await dispatch(v.studio, rec, { op: 'checkpoint', task: t1.id, expected: e2.tip });
    // (d) Review changes-requested note -> auto-indexed with review + constraint labels
    const rv1 = await dispatch(v.studio, rec, { op: 'review', task: t1.id, expected: cp.tip });
    await dispatch(v.studio, rec, { op: 'decide', task: t1.id, expected: cp.tip, review: rv1.id, decision: 'changes', note: '로그 출력 시 토큰 마스킹 필수' });

    // Verify all 4 non-AI actions are searchable via FTS5 with exact labels!
    const manualHits = await dispatch(v.studio, rec, { op: 'context-search', task: t1.id, label: 'manual_edit' });
    assert.ok(manualHits.results.length >= 3, 'manual write + context edit + folder checkpoint indexed');
    const ctxEditHit = await dispatch(v.studio, rec, { op: 'context-search', task: t1.id, query: '운영 DB' });
    assert.equal(ctxEditHit.results.length, 1);
    assert.ok(ctxEditHit.results[0].labels.some(l => l.label === 'context_edit'));
    assert.ok(ctxEditHit.results[0].labels.some(l => l.label === 'constraint'));
    const reviewHit = await dispatch(v.studio, rec, { op: 'context-search', task: t1.id, label: 'review', query: '토큰 마스킹' });
    assert.equal(reviewHit.results.length, 1);
    assert.ok(reviewHit.results[0].labels.some(l => l.label === 'constraint'));

    // (e) Merge t1 into main -> merge event auto-indexed
    await dispatch(v.studio, rec, { op: 'submit', task: t1.id, expected: cp.tip });
    await v.studio.drain(rec.project);
    const mergeHits = v.contextIndex.search({ projectId: rec.project, label: 'merge', query: '수동편집-분기1' });
    assert.equal(mergeHits.length, 1);

    // (f) t2 edits same line of shared.txt -> hits conflict -> resolve -> conflict_resolve auto-indexed!
    const eT2 = await dispatch(v.studio, rec, { op: 'write', task: t2.id, expected: t2.tip, path: 'shared.txt', text: 'line1-from-t2\nline2\n' });
    await dispatch(v.studio, rec, { op: 'submit', task: t2.id, expected: eT2.tip });
    await v.studio.drain(rec.project);
    const t2Now = v.studio.task(rec.project, t2.id);
    const res = await dispatch(v.studio, rec, {
      op: 'resolve', task: t2.id, expected: t2Now.tip,
      choices: [{ kind: 'files', path: 'shared.txt', use: 'text', text: 'line1-combined-t1-t2\nline2\n' }]
    });
    assert.ok(res.tip);

    const conflictHits = await dispatch(v.studio, rec, { op: 'context-search', task: t2.id, label: 'conflict_resolve' });
    assert.equal(conflictHits.results.length, 1);
    assert.match(conflictHits.results[0].summary, /충돌 해결/);
    const fullConflict = await dispatch(v.studio, rec, { op: 'context-get', entryUid: conflictHits.results[0].entry_uid });
    assert.match(fullConflict.answer_text, /line1-combined-t1-t2/);
  } finally {
    v.db.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 4, retryDelay: 120 });
  }
});
