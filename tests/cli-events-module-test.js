'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const claudeSubs = require('../src/server/claude-subagents');
const { createCliEvents, createCliRecords, toolSummary } = require('../src/server/cli-events');

function fixture(agent, deferred = false) {
  const job = { id: 'turn', cwd: process.cwd(), agent, root: 'conv', version: 'version', tc: {}, status: 'running' };
  const calls = [], log = name => (...args) => { calls.push([name, ...args]); };
  const versions = {
    event: log('event'), active: new Set(['version']), tx: fn => fn(), studio: { runtime: { capture: log('studio') } },
    manifest: () => ({ project_id: 'project' }), contextIndex: { markCompaction: log('compact') },
    snapshotIncremental: () => 'snapshot',
  };
  const records = createCliRecords({ versions, turnCtx: { toolResult: log('full') } });
  const deps = {
    records, broadcast: log('send'), finishJob: log('finish'), linkSession: log('link'), timeoutLabel: String,
    ctxLive: log('context'), claudeSubs, claudeNoteModel: log('model'), agyUpdate: log('update'),
    steps: {
      stepFirst: s => s.split('\n')[0], stepAdd: log('step'), stepText: log('text'), stepThink: log('think'),
      stepThinkChunk: log('thinkChunk'), stepTool: log('tool'), stepEnd: log('end'),
      subStep: log('sub'), subStepSync: log('sync'), claudeStepOf: c => ({ label: c.name }),
      genericStepOf: name => ({ label: name }), codexStepDone: log('codexDone'),
    },
    files: { captureTouchedBefore: log('before'), rememberToolFile: log('remember'), finishToolFile: log('confirm'), addFile: log('file') },
    fileJournal: { capture: log('journal') },
    usage: { claudeUsage: j => j.resAcc?.main, agyUsage: (j, u) => u, codexUsage: (j, u) => u },
    limits: {
      agyLimitsRefresh: log('refresh'), noteCodexLive: log('liveLimits'), noteLimits: log('limits'),
      normalizeClaudeLimits: x => x, limitLine: () => 'limits',
    },
    approvals: { approvalsOf: () => [{ id: 'one', requestId: 1 }, { id: 'two', requestId: 2 }], approvalDecide: log('decide') },
  };
  const client = createCliEvents(deps);
  const send = o => client.handleLine(job, typeof o === 'string' ? o : JSON.stringify(o), { deferFinish: deferred });
  return { calls, job, send, records, versions, ...client, of: k => calls.filter(c => c[0] === k) };
}

test('Claude init is idempotent and subagent text does not enter the main answer', () => {
  const f = fixture('claude');
  f.job.mode = 'auto';
  f.send('not JSON');
  f.send({ type: 'system', subtype: 'init', session_id: 'first', permissionMode: 'acceptEdits' });
  f.send({ type: 'system', subtype: 'init', session_id: 'second' });
  f.send({ type: 'assistant', parent_tool_use_id: 'child', message: { content: [{ type: 'text', text: 'nested' }] } });
  f.send({ type: 'assistant', message: { content: [{ type: 'text', text: 'answer' }],
    usage: { input_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 4 } } });
  assert.equal(f.job.autoFallback, 'acceptEdits');
  assert.equal(f.job.sessionId, 'first');
  assert.equal(f.of('link').length, 1);
  assert.equal(f.of('sub').length, 1);
  assert.equal(f.job.text_out, 'answer');
  assert.equal(f.job.ctxTokens, 9);
  assert.equal(f.of('context')[0][2], 9);
});

test('background Claude results share a single ten-minute hold and accumulate usage', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture('claude');
  const result = { type: 'result', subagent_stats: { started_in_background: 1 }, usage: { input_tokens: 7 } };
  f.send({ ...result, result: 'first' });
  t.mock.timers.tick(300000);
  f.send({ ...result, result: 'last' });
  t.mock.timers.tick(299999);
  assert.equal(f.of('finish').length, 0);
  t.mock.timers.tick(1);
  assert.equal(f.of('finish').length, 1);
  const r = f.of('finish')[0][2];
  assert.equal(r.finalText, 'first\n\nlast');
  assert.equal(r.usage.input, 14);
});

test('stopping a Claude turn outranks a late success result', () => {
  for (const flag of ['stopped', 'preempted', 'timedOut']) {
    const f = fixture('claude');
    f.job[flag] = true;
    f.send({ type: 'result', result: 'late', subagent_stats: { started_in_background: 1 } });
    assert.equal(f.of('finish')[0][2].ok, false);
    assert.ok(f.of('finish')[0][2].error);
    assert.ok(!f.job.claudeHeld);
  }
});

test('ordinary tool previews are capped while the index and Studio keep full output', () => {
  const f = fixture('claude');
  const data = [{ type: 'text', text: 'x'.repeat(4100) }, { content: { type: 'text', text: 'end' } }];
  f.send({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Write', id: 't', input: { file_path: 'a' } }] } });
  f.send({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't', is_error: true, content: data }] } });
  assert.equal(f.of('remember')[0][3], 'a');
  assert.equal(f.of('confirm')[0][3], false);
  assert.deepEqual(f.of('full')[0][4], data);
  const preview = f.of('event')[0][3];
  assert.equal(preview.output.length, 4000);
  assert.equal(preview.truncated, true);
  f.job.studio = { p: 'p', task: 'job' };
  f.records.versionToolResult(f.job, 't', 'done', data, 0);
  const full = f.of('event')[1][3];
  assert.equal(full.output.length, 4104);
  assert.equal(full.truncated, false);
  assert.deepEqual(full.reported, data);
  assert.equal(f.of('studio').length, 1);
});

test('compaction markers use conversation or Studio task identifiers', () => {
  const f = fixture('claude');
  f.job.sessionId = 'session';
  f.send({ type: 'system', subtype: 'compact_boundary' });
  assert.deepEqual(f.of('compact')[0][1], {
    projectId: 'project', convRoot: 'conv', sessionId: 'session', agent: 'claude', reason: 'claude_compact_boundary',
  });
  f.job.studio = { task: 'demo', p: 'studio' };
  f.records.markCompaction(f.job, 'codex', 'auto');
  assert.deepEqual(f.of('compact')[1][1], {
    projectId: 'studio', convRoot: 'studio-task:demo', sessionId: 'session', agent: 'codex', reason: 'codex_auto',
  });
});

test('Codex exec captures preimages before confirming files and reports answer paragraphs', () => {
  const f = fixture('codex');
  const item = { id: 'file', type: 'file_change', changes: [{ path: 'example', kind: 'edit' }] };
  f.send({ type: 'thread.started', thread_id: 'thread' });
  f.send({ type: 'item.started', item });
  f.send({ type: 'item.completed', item: { ...item, status: 'completed' } });
  for (const text of ['a', 'b']) f.send({ type: 'item.completed', item: { type: 'agent_message', text } });
  f.send({ type: 'turn.completed', usage: { output: 3 } });
  assert.equal(f.job.sessionId, 'thread');
  assert.deepEqual(f.calls.map(c => c[0]).filter(k => ['before', 'journal', 'file'].includes(k)), ['before', 'journal', 'file']);
  assert.equal(f.of('file')[0][2], path.join(f.job.cwd, 'example'));
  assert.equal(f.of('file')[0][4], true);
  assert.equal(f.of('finish')[0][2].finalText, 'a\n\nb');
  assert.equal(f.of('finish')[0][2].usage.output, 3);
});

test('Codex local and worker tool callbacks agree and cancel only the matching approval', () => {
  const local = fixture('codex'), worker = fixture('codex', true);
  for (const started of [true, false]) {
    const t = { id: 'id', name: 'command', started, detail: 'sample', output: 'log', failed: !started, exitCode: 1 };
    local.codexTool(local.job, t);
    worker.send({ _cx: 'tool', t });
  }
  assert.deepEqual(worker.calls, local.calls);
  worker.send({ _cx: 'cancelAsk', requestId: 2 });
  assert.equal(worker.of('decide').length, 1);
  assert.equal(worker.of('decide')[0][1], 'two');
  assert.equal(worker.of('end')[0][3], 'fail');
});

test('Antigravity print adds tokens per completed call and preserves text deltas', () => {
  const f = fixture('antigravity');
  for (const state of ['PENDING', 'DONE', 'DONE']) {
    f.send({ event: 'step_update', step_update: { state, step_type: 'agent_response', text_delta: 'x',
      usage: { input_tokens: 6, cache_read_tokens: 2, output_tokens: 1 } } });
  }
  f.send({ event: 'result', result: { status: 'SUCCESS', usage: { input_tokens: 9999 } } });
  const r = f.of('finish')[0][2];
  assert.equal(r.finalText, 'xxx');
  assert.deepEqual(r.usage, { input_tokens: 12, cache_read_tokens: 4, output_tokens: 2 });
  assert.equal(f.job.ctxTokens, 8);
  assert.equal(f.of('refresh').length, 1);
  const blocked = fixture('antigravity');
  blocked.send({ event: 'result', result: { status: 'SUCCESS', denied_actions: [{ action: 'denied' }] } });
  assert.equal(blocked.of('finish')[0][2].ok, false);
});

test('worker results are saved without ending or relinking the coordinator turn', () => {
  for (const [agent, init, result] of [
    ['claude', { type: 'system', subtype: 'init', session_id: 'remote' }, { type: 'result', result: 'ok' }],
    ['codex', { type: 'thread.started', thread_id: 'remote' }, { type: 'turn.completed' }],
    ['codex', { _cx: 'text', text: 'ok' }, { _cx: 'result', ok: true }],
    ['antigravity', { _acp: 'update', update: { delta: 'a' } }, { _acp: 'result', ok: true }],
    ['antigravity', { event: 'init', conversation_id: 'remote' }, { event: 'result', result: { status: 'SUCCESS' } }],
  ]) {
    const f = fixture(agent, true);
    f.send(init); f.send(result);
    assert.equal(f.job.remoteTerminal.ok, true);
    assert.equal(f.of('finish').length, 0);
    assert.equal(f.of('link').length, 0);
    assert.equal(f.of('refresh').length, 0);
    if (init._acp) assert.equal(f.of('update').length, 1);
  }
});

test('tool summaries cap details and keep Codex exit codes', () => {
  assert.equal(toolSummary('claude', { name: 'Read', input: { file_path: 'a'.repeat(230) } }).detail.length, 200);
  assert.equal(toolSummary('codex', { type: 'command_execution', command: 'x', exit_code: 2 }).detail, 'x (exit 2)');
});
