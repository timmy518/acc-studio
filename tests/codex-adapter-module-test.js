'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createCodexAdapter } = require('../src/server/codex-adapter');
const { T } = require('../src/server/i18n');

function fixture() {
  const job = { id: 'turn', cwd: 'workspace', fileJournal: 'journal' };
  const log = [];
  const track = (name, value) => (...args) => {
    log.push([name, ...args.map(x => x === job ? x.id : x)]);
    return value;
  };
  const deps = {
    launch: {
      CODEX_BIN: 'local-codex', PORT: 4567, IMAGE_TYPES: /^image\/(png|jpe?g|gif|webp)$/i,
      turnTimeoutMs: () => 2500, codexToolArgs: track('args', ['flags']),
      cleanChildOverrides: e => ({ ...e, SERVER_OPTION: undefined }),
      jobKey: track('key', 'test-key'), projEnv: track('project', { PROJECT: 'A' }),
    },
    broadcast: track('broadcast'), linkSession: j => log.push(['link', j.sessionId]),
    shouldVersion: track('tracked', false), codexTool: track('tool'), ctxCodex: track('context'),
    noteCodexLive: track('limits'), finishJob: track('finish'),
    records: {
      versionEvent: (j, type, data) => log.push(['record', type, data, j.modelSeen, j.sessionId]),
      markCompaction: track('compact'),
    },
    steps: { stepText: track('text'), stepThink: track('think') },
    files: { captureTouchedBefore: track('before'), addFile: track('file') },
    fileJournal: { capture: track('journal') },
    terminals: { execStart: track('start'), execEnd: track('end'), execOutput: track('delta'), jobEnded: track('clear') },
    approvals: {
      approvalAsk: track('ask', Promise.resolve('allow')), approvalsOf: track('list', []),
      approvalDecide: track('decide'), codexAllowed: track('recall', 'always'), codexAllow: track('remember'),
    },
  };
  return { job, log, deps, build: () => createCodexAdapter(deps) };
}

test('app-server gets live time limits, MCP arguments and project environment at launch', t => {
  const saved = process.env.MCP_TOOL_TIMEOUT;
  t.after(() => {
    if (saved === undefined) delete process.env.MCP_TOOL_TIMEOUT;
    else process.env.MCP_TOOL_TIMEOUT = saved;
  });
  const { job, build, log } = fixture();
  const c = build();
  assert.equal(c.bin, 'local-codex');
  assert.deepEqual(c.clientInfo, { name: 'agent_chat', title: 'Agent Chat', version: '1.0.0' });
  assert.equal(c.timeoutMs(job), 2500);
  assert.equal(job.limitMs, 2500);
  assert.deepEqual(c.spawnArgs(job), ['flags']);
  delete process.env.MCP_TOOL_TIMEOUT;
  assert.deepEqual(c.spawnEnv(job), {
    AGENT_CHAT_PORT: '4567', AGENT_CHAT_JOB: 'turn', AGENT_CHAT_KEY: 'test-key',
    PROJECT: 'A', MCP_TOOL_TIMEOUT: '1800000', SERVER_OPTION: undefined,
  });
  assert.deepEqual(log, [['args', 'turn'], ['key', 'turn'], ['project', 'turn']]);
  process.env.MCP_TOOL_TIMEOUT = '9000';
  assert.equal(c.spawnEnv(job).MCP_TOOL_TIMEOUT, '9000');
});

test('images keep their order and skip unsupported types or missing paths', () => {
  const { job, build } = fixture();
  const c = build();
  assert.deepEqual(c.imagesOf(job), []);
  job.attachments = [
    { path: 'first', type: 'image/PNG' }, null, { type: 'image/jpeg' },
    { path: 'file', type: 'text/plain' }, { path: 'second', type: 'image/webp' },
    { path: 'vector', type: 'image/svg+xml' },
  ];
  assert.deepEqual(c.imagesOf(job), ['first', 'second']);
});

test('records the effective model before linking the session and notifying the window', () => {
  const { job, log, build } = fixture();
  const c = build();
  const settings = { model: 'chosen', approvalPolicy: 'on-request' };
  c.onSession(job, 'session', { id: 'thread' }, settings);
  assert.deepEqual(log, [
    ['record', 'agent.ready', settings, 'chosen', undefined],
    ['link', 'session'], ['broadcast', 'job.session', { jobId: 'turn', sessionId: 'session' }],
  ]);
  c.onSession(job, 'next');
  assert.deepEqual(log[3], ['record', 'agent.ready', {}, 'chosen', 'session']);
  assert.equal(job.sessionId, 'next');
});

test('answer text, reasoning steps, notes, context and limits reach their respective consumers', () => {
  const { job, log, build } = fixture();
  const c = build();
  c.onText(job, 'answer', 'final_answer');
  c.onThink(job, 'step');
  c.onNote(job, 'notice');
  c.onContext(job, 10);
  c.onLimits({ remaining: 7 });
  assert.deepEqual(log, [
    ['broadcast', 'job.text', { jobId: 'turn', text: 'answer' }], ['text', 'turn', 'answer'],
    ['think', 'turn', 'step'], ['broadcast', 'job.note', { jobId: 'turn', note: 'notice' }],
    ['context', 'turn', 10], ['limits', { remaining: 7 }],
  ]);
});

test('command events reach the terminal and tool log in order, other tools skip the terminal', () => {
  const { job, log, build } = fixture();
  const c = build();
  const start = { name: 'command', started: true, id: 'item', input: { command: 'echo sample' }, detail: 'fallback' };
  const end = { name: 'command', id: 'item', exitCode: 1, output: 'sample' };
  c.onTool(job, start);
  c.onExecOutput(job, 'item', 'sam');
  c.onTool(job, end);
  c.onTool(job, { name: 'edit', id: 'file' });
  c.onTool(job, { name: 'command' });
  assert.deepEqual(log, [
    ['start', 'turn', 'item', 'echo sample'], ['tool', 'turn', start], ['delta', 'turn', 'item', 'sam'],
    ['end', 'turn', 'item', 1, 'sample'], ['tool', 'turn', end],
    ['tool', 'turn', { name: 'edit', id: 'file' }], ['tool', 'turn', { name: 'command' }],
  ]);
  c.onTool(job, { ...start, input: null });
  assert.deepEqual(log.at(-2), ['start', 'turn', 'item', 'fallback']);
});

test('only tracked or studio jobs record compaction', () => {
  const { job, log, build, deps } = fixture();
  build().onCompaction(job, 'first');
  job.studio = {};
  build().onCompaction(job, 'second');
  job.studio = null;
  deps.shouldVersion = () => true;
  build().onCompaction(job, 'third');
  assert.deepEqual(log, [['tracked', 'workspace'], ['compact', 'turn', 'codex', 'second'], ['compact', 'turn', 'codex', 'third']]);
});

test('captures the old file before the optional journal and marks the resulting edit confirmed', () => {
  for (const enabled of [true, false]) {
    const { job, log, build, deps } = fixture();
    if (!enabled) deps.fileJournal = null;
    const c = build();
    c.onFileStart(job, 'a.txt');
    c.onFile(job, 'a.txt', 'update');
    assert.deepEqual(log, [
      ['before', 'turn', 'a.txt'], ...(enabled ? [['journal', 'journal', 'a.txt', 'before']] : []),
      ['file', 'turn', 'a.txt', 'update', true],
    ]);
  }
});

test('only matching approval requests for this job are withdrawn', async () => {
  const { job, log, build, deps } = fixture();
  const cards = [{ id: 'a', requestId: 8 }, { id: 'b', requestId: '8' }, { id: 'c', requestId: 9 }];
  deps.approvals.approvalsOf = id => id === job.id ? cards : [];
  const c = build();
  assert.equal(await c.ask(job, cards[0]), 'allow');
  c.cancelAsk(job, 8);
  c.cancelAsk(job, 100);
  assert.deepEqual(log, [
    ['ask', 'turn', cards[0]], ['decide', 'a', false, false, T('Codex가 요청을 거두었습니다')],
  ]);
});

test('approval memory retains the requested key, scope and label', () => {
  const { job, log, build } = fixture();
  const c = build();
  assert.equal(c.recall(job, 'key'), 'always');
  c.remember(job, 'key', 'conversation', 'item');
  assert.deepEqual(log, [['recall', 'turn', 'key'], ['remember', 'turn', 'key', 'conversation', 'item']]);
});

test('terminal cleanup precedes turn completion on success and failure', () => {
  for (const ok of [true, false]) {
    const { job, log, build } = fixture();
    build().finish(job, { ok });
    assert.deepEqual(log, [['clear', 'turn'], ['finish', 'turn', { ok }]]);
  }
});
