'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const { createConversationHelpers } = require('../src/server/conversation-helpers');

const NOW = '2024-01-01T00:00:00.000Z';
const newSessions = () => ({ settings: { autoName: true }, names: {}, autoNamed: {}, deleted: {}, summaries: {} });
const goodJob = { ok: true, sessionId: 'member' };

function fixture(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: new Date(NOW) });
  const state = {
    language: 'en', sessions: newSessions(), conversation: { members: ['member'], count: 2 },
    entries: [
      { session_id: 'other', role: 'user', summary: 'Unrelated' },
      { session_id: 'member', role: 'user', summary: 'prefix:Question' },
      { session_id: 'member', role: 'note', summary: 'Side note' },
      { session_id: 'member', role: 'assistant', summary: 'Answer' },
    ],
    transcript: { turns: 2, text: 'Transcript contents' }, refreshes: 0, children: [], events: [], usage: [], limits: [],
  };
  function spawnModel(bin, args, opts) {
    if (state.spawnError) throw new Error('Unavailable');
    const child = new EventEmitter();
    Object.assign(child, { bin, args, opts, stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: new EventEmitter(), kills: 0 });
    child.kill = () => { child.kills++; };
    child.stdin.end = prompt => { child.prompt = prompt; };
    child.write = text => child.stdout.emit('data', Buffer.from(text, 'utf8'));
    child.finish = (text, extra = {}) => {
      child.write(JSON.stringify({ type: 'result', result: text, ...extra }));
      child.emit('close');
    };
    state.children.push(child);
    return child;
  }
  const deps = {
    CLAUDE_BIN: 'fake-claude', helperDir: () => 'helper-folder', spawnModel,
    cleanChildEnv: extra => ({ ...extra, FROM_FIXTURE: '1' }),
    normalizeClaudeLimits: info => ({ normalized: info }), noteLimits: (...args) => state.limits.push(args),
    claudeUsage: (model, result) => ({ model: model.model, usage: result.usage }), recordUsage: (...args) => state.usage.push(args),
    getSessions: () => state.sessions, getEntries: () => state.entries,
    rootOf: id => id === 'member' ? 'root' : id, findConversation: () => state.conversation,
    refresh: () => { state.refreshes++; if (state.onRefresh) state.onRefresh(); },
    stripContext: text => text.replace(/^prefix:/, ''), byLang: (ko, en) => state.language === 'ko' ? ko : en,
    saveSessions: () => state.events.push(['save']), broadcast: (...args) => state.events.push(args),
    membersOf: root => new Set([root]), transcriptOf: members => { state.members = [...members]; return state.transcript; },
    holdWork: (_reason, root) => { state.events.push(['hold', root]); return () => state.events.push(['release', root]); },
    T: text => text, AGENTS: ['claude', 'codex'], NAME: { claude: 'Claude', codex: 'Codex' },
  };
  return { state, api: createConversationHelpers(deps) };
}

test('helper consumes split lines and a trailing result, records limits and charges usage to its caller', async t => {
  const { api, state } = fixture(t);
  const answer = api.askHaiku('Make a digest', 100, 'digest');
  const [child] = state.children;
  assert.equal(child.prompt, 'Make a digest');
  assert.equal(child.bin, 'fake-claude');
  assert.equal(child.opts.cwd, 'helper-folder');
  assert.deepEqual(child.opts.env, { AGENTS_HANDOFF_SKIP: '1', FROM_FIXTURE: '1' });
  assert.equal(child.args[child.args.indexOf('--model') + 1], 'haiku');
  assert.ok(child.args.slice(child.args.indexOf('--disallowedTools') + 1).includes('Write'));
  child.write('\ninvalid JSON\n{"type":"rate_limit_');
  child.write('event","rate_limit_info":{"window":"weekly"}}\r\n');
  t.mock.timers.tick(25);
  child.finish('  Result  ', { usage: 4, session_id: 'helper-session' });
  assert.equal(await answer, 'Result');
  assert.deepEqual(state.limits, [['claude', { normalized: { window: 'weekly' } }]]);
  assert.deepEqual(state.usage, [[{
    agent: 'claude', model: 'haiku', effort: 'low', kind: 'digest', startedAt: NOW,
    finishedAt: '2024-01-01T00:00:00.025Z', ok: true, sessionId: 'helper-session', cwd: 'helper-folder',
  }, { model: 'haiku', usage: 4 }]]);
  t.mock.timers.tick(100);
  assert.equal(child.kills, 0);
});

test('failed starts, process errors, timeouts and error results finish with no text', async t => {
  const { api, state } = fixture(t);
  state.spawnError = true;
  assert.equal(await api.askHaiku('spawn'), null);
  state.spawnError = false;
  const errored = api.askHaiku('error');
  state.children[0].emit('error', new Error('failed'));
  assert.equal(await errored, null);
  const timed = api.askHaiku('timeout');
  t.mock.timers.tick(89999);
  assert.equal(state.children[1].kills, 0);
  t.mock.timers.tick(1);
  assert.equal(state.children[0].kills, 0);
  assert.equal(state.children[1].kills, 1);
  state.children[1].emit('close');
  assert.equal(await timed, null);
  assert.equal(state.usage.length, 0);
  const declined = api.askHaiku('result');
  state.children[2].finish('error detail', { is_error: true });
  assert.equal(await declined, null);
  assert.equal(state.usage[0][0].kind, 'helper');
  assert.equal(state.usage[0][0].ok, false);
});

test('automatic naming waits for history, reads current entries and suppresses another request during the helper call', async t => {
  const { api, state } = fixture(t);
  state.conversation = null;
  const entries = state.entries;
  state.entries = [];
  state.onRefresh = () => { state.conversation = { count: 2, members: ['member'] }; state.entries = entries; };
  const named = api.maybeAutoName(goodJob);
  assert.equal(state.children.length, 0);
  t.mock.timers.tick(5000);
  await Promise.resolve();
  await api.maybeAutoName(goodJob);
  assert.equal(state.refreshes, 1);
  assert.equal(state.children.length, 1);
  assert.match(state.children[0].prompt, /English noun phrase[\s\S]*User: Question\nAnswer: Answer$/);
  state.children[0].finish('"New title"\nignored');
  await named;
  assert.deepEqual(state.sessions.names, { root: 'New title' });
  assert.equal(state.sessions.autoNamed.root, '2024-01-01T00:00:05.000Z');
  assert.deepEqual(state.events, [['save'], ['conv.renamed', { root: 'root', name: 'New title', auto: true }]]);
});

test('a title in flight respects later deletion or manual naming, and releases its reservation for a retry', async t => {
  const { api, state } = fixture(t);
  state.language = 'ko';
  const original = state.sessions;
  for (const change of ['delete', 'rename', 'retry']) {
    const named = api.maybeAutoName(goodJob);
    const child = state.children.at(-1);
    assert.match(child.prompt, /한국어 명사구[\s\S]*사용자: Question\n답변: Answer$/);
    state.sessions = newSessions();
    if (change === 'delete') state.sessions.deleted.root = NOW;
    if (change === 'rename') state.sessions.names.root = 'manual';
    child.finish('「' + '제'.repeat(40) + '」');
    await named;
    assert.equal(state.sessions.names.root, change === 'retry' ? '제'.repeat(30) : change === 'rename' ? 'manual' : undefined);
    if (change !== 'retry') { assert.deepEqual(state.events, []); state.sessions = newSessions(); }
  }
  assert.deepEqual(original.names, {});
  assert.equal(state.children.length, 3);
});

test('ineligible jobs and history still missing after four refreshes never create a helper', async t => {
  const { api, state } = fixture(t);
  for (const extra of [{ ok: false }, { sessionId: '' }, { debateId: 'debate' }]) await api.maybeAutoName({ ...goodJob, ...extra });
  state.sessions.settings.autoName = false;
  await api.maybeAutoName(goodJob);
  state.sessions.settings.autoName = true;
  state.conversation = { count: 1, members: ['member'] };
  const named = api.maybeAutoName(goodJob);
  for (let i = 0; i < 4; i++) { t.mock.timers.tick(5000); await Promise.resolve(); }
  await named;
  assert.equal(state.refreshes, 4);
  assert.equal(state.children.length, 0);
});

test('summary uses linked sessions and the current language, then releases its hold and saves in current state', async t => {
  const { api, state } = fixture(t);
  for (const language of ['ko', 'en']) {
    state.language = language;
    const original = state.sessions = newSessions();
    state.events = [];
    const pending = api.summarize('root');
    const child = state.children.at(-1);
    assert.deepEqual(state.members, ['root', 'member']);
    assert.deepEqual(state.events, [['hold', 'root']]);
    assert.match(child.prompt, language === 'ko' ? /Claude·Codex[\s\S]*한국어로/ : /Claude, Codex[\s\S]*in English/);
    assert.ok(child.prompt.endsWith('\n\nTranscript contents'));
    state.sessions = newSessions();
    child.finish(' Summary ');
    const response = await pending;
    assert.deepEqual(response, { ok: true, root: 'root', summary: { ts: NOW, text: 'Summary' } });
    assert.deepEqual(state.sessions.summaries.root, response.summary);
    assert.deepEqual(original.summaries, {});
    assert.deepEqual(state.events, [['hold', 'root'], ['release', 'root'], ['save']]);
  }
});

test('summary skips empty transcripts and releases its hold after helper failure', async t => {
  const { api, state } = fixture(t);
  state.transcript.turns = 0;
  assert.deepEqual(await api.summarize('root'), { error: '요약할 기록이 없습니다' });
  assert.deepEqual(state.events, []);
  assert.equal(state.children.length, 0);
  state.transcript.turns = 1;
  state.spawnError = true;
  assert.deepEqual(await api.summarize('root'), { error: '요약을 만들지 못했습니다(Claude 호출 실패)' });
  assert.deepEqual(state.events, [['hold', 'root'], ['release', 'root']]);
  assert.deepEqual(state.sessions.summaries, {});
});
