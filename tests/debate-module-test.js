'use strict';
// Isolated clocks and fake jobs: no server, CLI or model calls.
const assert = require('node:assert/strict');
const test = require('node:test');
const i18n = require('../src/server/i18n');
const { byLang, CONTEXT_END } = require('../src/server/prompts');
const { createDebates } = require('../src/server/debates');

const NOW = '2024-01-01T00:00:00.000Z';
function fixture(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date(NOW) });
  const language = i18n.chosen(); i18n.setLang('en'); t.after(() => i18n.setLang(language));
  const state = {
    sessions: { names: {} }, jobs: new Map(), queues: { claude: [], codex: [], antigravity: [] },
    enqueued: [], events: [], trace: [], saved: 0, seq: 0, waits: [], held: new Set(),
    attached: [], finished: [], members: ['member-one'], conversation: { members: ['member-two'] }
  };
  const deps = {
    getSessions: () => state.sessions, getJobs: () => state.jobs, getQueues: () => state.queues,
    nextJobId: () => 'job-' + ++state.seq, T: i18n.T, byLang,
    NAME: { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity' },
    other: agent => agent === 'claude' ? 'codex' : 'claude',
    membersOf: root => new Set([root, ...state.members]), findConversation: () => state.conversation,
    attachToConversation: (job, root, direct) => { state.attached.push([job.id, root, direct]); job.resumeId = 'attached-' + job.agent; },
    saveSessions: () => { state.saved++; state.trace.push('save'); },
    broadcast: (type, data) => { state.events.push([type, structuredClone(data)]); state.trace.push(type); },
    enqueue: job => { state.enqueued.push(job); state.jobs.set(job.id, job); state.trace.push('enqueue'); },
    later: (ms, reason, fn) => {
      const hold = { ms, reason }; state.waits.push(hold); state.held.add(hold);
      const release = () => state.held.delete(hold);
      setTimeout(() => { release(); fn(); }, ms);
      return release;
    },
    finishJob: (job, result) => {
      state.finished.push([job.id, structuredClone(result)]);
      Object.assign(job, result, { status: 'done', finishedAt: new Date().toISOString() });
      if (job.onDone) job.onDone(job);
    }
  };
  const api = createDebates(deps);
  const debate = extra => ({ id: 'debate-one', topic: 'Improve the project', rounds: 2, first: 'claude', second: 'codex', cwd: 'workspace', tools: 'none', style: 'debate', ...extra });
  const complete = (job, extra = {}) => {
    Object.assign(job, { status: 'done', ok: true, finishedAt: new Date().toISOString(), text_out: 'Answer ' + job.agent }, extra);
    job.onDone(job);
  };
  return { api, state, debate, complete };
}

test('prompt modes and styles preserve first, middle and last instructions in both languages', t => {
  const f = fixture(t);
  for (const lang of ['en', 'ko']) {
    i18n.setLang(lang);
    for (const tools of ['none', 'read', 'work']) for (const style of ['debate', 'coop']) {
      const d = f.debate({ tools, style, second: 'antigravity' });
      const first = f.api.debatePrompt(d, 'claude', 1, 'ignored previous text');
      const middle = f.api.debatePrompt(d, 'antigravity', 2, 'Previous claim');
      const last = f.api.debatePrompt(d, 'antigravity', 4, 'Final claim');
      assert.ok(first.includes(lang === 'en' ? '[Debate 1/4]' : '[토론 모드 1/4]'));
      assert.equal(first.includes('ignored previous text'), false); assert.equal(first.includes(CONTEXT_END), false);
      assert.ok(middle.includes('Previous claim')); assert.ok(middle.includes('Antigravity'));
      assert.ok(last.includes(lang === 'en' ? 'This is the last turn' : '이것이 마지막 발언'));
      assert.equal(middle.includes(lang === 'en' ? 'This is the last turn' : '이것이 마지막 발언'), false);
      if (lang === 'en') {
        assert.equal(/[가-힣]/.test(first + middle + last), false);
        assert.ok(middle.includes(style === 'coop' ? 'fill in what is missing' : tools === 'work' ? 'what is wrong or weak' : 'weak arguments'));
        if (tools === 'none') assert.ok(first.includes('Use no tools, files or commands'));
        if (tools === 'read') assert.ok(first.includes('Do not create, change or delete files'));
        if (tools === 'work') assert.ok(first.includes('Make one small change at a time'));
      } else assert.ok(/[가-힣]/.test(first + middle + last));
    }
  }
});

test('quoted speech is clipped before the context marker and falls back to the counterpart', t => {
  const f = fixture(t);
  for (const tools of ['none', 'read', 'work']) {
    const d = f.debate({ second: undefined, tools });
    const prompt = f.api.debatePrompt(d, 'claude', 3, 'x'.repeat(6000) + 'OMITTED');
    assert.ok(prompt.startsWith("--- Codex's last turn ---\n"));
    assert.ok(prompt.includes('x'.repeat(6000))); assert.equal(prompt.includes('OMITTED'), false);
    assert.ok(prompt.indexOf(CONTEXT_END) < prompt.indexOf('[Debate 3/4]'));
    assert.ok(f.api.debatePrompt(d, 'codex', 2, null).startsWith("--- Claude's last turn ---\n\n"));
  }
});

test('starting a debate resets its progress and queues the configured first job after notification', t => {
  const f = fixture(t);
  const d = f.debate({ first: 'antigravity', second: 'claude', tools: 'work', mode: 'safe', models: { antigravity: 'chosen-model' }, efforts: { antigravity: 'high' }, k: 99, status: 'done', jobs: ['old'], sessionOf: { antigravity: 'old' } });
  f.api.startDebate(d);
  assert.strictEqual(f.api.debates.get(d.id), d); assert.equal(d.status, 'running'); assert.equal(d.k, 1);
  assert.deepEqual(d.jobs, ['job-1']); assert.deepEqual(d.sessionOf, {}); assert.deepEqual(d.lastTs, {});
  const job = f.state.enqueued[0];
  assert.deepEqual({ id: job.id, agent: job.agent, mode: job.mode, model: job.model, effort: job.effort, cwd: job.cwd, debateId: job.debateId, debateTools: job.debateTools, createdAt: job.createdAt, status: job.status, attachments: job.attachments, resumeId: job.resumeId, fork: job.fork },
    { id: 'job-1', agent: 'antigravity', mode: 'safe', model: 'chosen-model', effort: 'high', cwd: 'workspace', debateId: d.id, debateTools: 'work', createdAt: NOW, status: 'new', attachments: [], resumeId: null, fork: false });
  assert.deepEqual(f.state.trace, ['debate.progress', 'enqueue']);
  assert.deepEqual(f.state.events[0], ['debate.progress', { id: d.id, k: 0, total: 4, topic: d.topic }]);
});

test('rounds alternate the models, carry prior text and keep the restart hold until the next speech', t => {
  const f = fixture(t), d = f.debate({ second: undefined });
  f.api.startDebate(d);
  for (let k = 0; k < 4; k++) {
    const job = f.state.enqueued[k]; assert.equal(job.agent, k % 2 ? 'codex' : 'claude');
    assert.equal(job.mode, 'readonly'); assert.equal(job.debateTools, '');
    f.complete(job, { text_out: 'Speech ' + k });
    assert.equal(f.state.held.size, 1); assert.equal(f.state.waits[k].ms, 1500); assert.ok(f.state.waits[k].reason);
    t.mock.timers.tick(1499); assert.equal(f.state.enqueued.length, k + 1); assert.equal(f.state.held.size, 1);
    t.mock.timers.tick(1); assert.equal(f.state.held.size, 0);
    if (k < 3) assert.ok(f.state.enqueued[k + 1].text.includes('Speech ' + k));
  }
  assert.equal(f.state.enqueued.length, 4); assert.equal(d.k, 5); assert.equal(d.status, 'done');
  assert.deepEqual(d.jobs, ['job-1', 'job-2', 'job-3', 'job-4']);
  assert.equal(f.state.events.filter(e => e[0] === 'debate.done').length, 1);
});

test('new sessions establish a root, use current names, merge members and later resume each model', t => {
  const f = fixture(t), d = f.debate(); f.api.startDebate(d);
  const oldSessions = f.state.sessions; f.state.sessions = { names: {} };
  f.complete(f.state.enqueued[0], { sessionId: 'claude-session', finishedAt: '2024-01-01T00:00:01.000Z' });
  assert.equal(d.root, 'claude-session'); assert.equal(f.state.sessions.names[d.root], 'Debate: Improve the project');
  assert.deepEqual(oldSessions.names, {}); assert.equal(f.state.saved, 1);
  t.mock.timers.tick(1500);
  const second = f.state.enqueued[1];
  assert.equal(second.root, 'claude-session'); assert.equal(second.crossFrom, 'claude-session');
  assert.deepEqual([...second.members], ['claude-session', 'member-one', 'member-two']); assert.equal(second.resumeId, null);
  f.complete(second, { sessionId: 'codex-session', finishedAt: '2024-01-01T00:00:02.000Z' });
  t.mock.timers.tick(1500);
  const third = f.state.enqueued[2];
  assert.equal(third.resumeId, 'claude-session'); assert.equal(third.interim, '2024-01-01T00:00:01.000Z');
  assert.equal(third.crossFrom, undefined); assert.equal(f.state.saved, 1);
});

test('existing names are kept and a newly created name is clipped in either language', t => {
  const f = fixture(t);
  f.state.sessions.names['known'] = 'Personal title';
  const existing = f.debate({ id: 'existing' }); f.api.startDebate(existing);
  f.complete(f.state.enqueued[0], { sessionId: 'known' });
  assert.equal(f.state.sessions.names.known, 'Personal title'); assert.equal(f.state.saved, 0);
  i18n.setLang('ko');
  const fresh = f.debate({ id: 'fresh', topic: 'x'.repeat(40) }); f.api.startDebate(fresh);
  f.complete(f.state.enqueued[1], { sessionId: 'new' });
  assert.equal(f.state.sessions.names.new, '토론: ' + 'x'.repeat(28)); assert.equal(f.state.saved, 1);
});

test('attached conversations join each model only once and use the own session thereafter', t => {
  const f = fixture(t), d = f.debate({ root: 'root', attached: true }); f.api.startDebate(d);
  const first = f.state.enqueued[0]; assert.equal(first.resumeId, 'attached-claude');
  assert.deepEqual(f.state.attached[0], ['job-1', 'root', false]);
  f.complete(first, { sessionId: 'own-claude' }); t.mock.timers.tick(1500);
  assert.equal(f.state.enqueued[1].resumeId, 'attached-codex');
  f.complete(f.state.enqueued[1], { sessionId: 'own-codex' }); t.mock.timers.tick(1500);
  assert.equal(f.state.enqueued[2].resumeId, 'own-claude'); assert.equal(f.state.attached.length, 2);
  assert.equal(d.root, 'root'); assert.equal(f.state.saved, 0);
});

test('resuming a known session without a timestamp uses the historical fallback', t => {
  const f = fixture(t), d = f.debate({ root: 'root', k: 0, jobs: [], sessionOf: { claude: 'mine' }, lastTs: {} });
  f.state.conversation = null; f.api.nextDebateTurn(d, '');
  assert.equal(f.state.enqueued[0].resumeId, 'mine'); assert.equal(f.state.enqueued[0].interim, '1970-01-01');
  assert.deepEqual([...f.state.enqueued[0].members], ['root', 'member-one']);
});

test('an errored speech records its session and progress before finishing without a next turn', t => {
  const f = fixture(t), d = f.debate(); f.api.startDebate(d);
  f.complete(f.state.enqueued[0], { ok: false, error: 'CLI failed', sessionId: 'failed-session' });
  assert.equal(d.root, 'failed-session'); assert.equal(d.sessionOf.claude, 'failed-session');
  assert.equal(d.status, 'done'); assert.ok(d.why.includes('CLI failed'));
  assert.deepEqual(f.state.events.slice(-2).map(e => e[0]), ['debate.progress', 'debate.done']);
  assert.equal(f.state.waits.length, 0); assert.equal(f.state.held.size, 0);
  t.mock.timers.tick(1500); assert.equal(f.state.enqueued.length, 1);
});

test('cancellation before a speech and while a speech finishes starts no later job', t => {
  const f = fixture(t), early = f.debate({ id: 'early', cancelled: true }); f.api.startDebate(early);
  assert.equal(early.k, 0); assert.equal(early.status, 'done'); assert.equal(f.state.enqueued.length, 0);
  const active = f.debate({ id: 'active' }); f.api.startDebate(active); active.cancelled = true;
  f.complete(f.state.enqueued[0], { sessionId: 'last-session' });
  assert.equal(active.status, 'done'); assert.equal(active.root, 'last-session'); assert.equal(f.state.waits.length, 0);
  t.mock.timers.tick(1500); assert.equal(f.state.enqueued.length, 1);
});

test('stopping between speeches releases the hold while the pending timer cannot enqueue more work', t => {
  const f = fixture(t), d = f.debate(); f.api.startDebate(d); f.complete(f.state.enqueued[0]);
  assert.equal(f.state.held.size, 1); assert.equal(f.api.stopDebate(d.id), true);
  assert.equal(d.status, 'done'); assert.equal(d.cancelled, true); assert.equal(f.state.held.size, 0);
  t.mock.timers.tick(1500);
  assert.equal(f.state.enqueued.length, 1); assert.equal(f.state.events.filter(e => e[0] === 'debate.done').length, 1);
});

test('stop reads current job and queue stores, tolerates child errors and removes only its queued jobs', t => {
  const f = fixture(t), d = f.debate(); f.api.startDebate(d);
  const job = f.state.enqueued[0]; job.status = 'queued'; job.child = { kill() { throw Error('already gone'); } };
  const running = { id: 'running', agent: 'codex', status: 'running', child: { kill() { running.killed = true; } } };
  const done = { id: 'done', agent: 'claude', status: 'done', child: { kill() { throw Error('must not kill a done job'); } } };
  const unrelated = { id: 'unrelated', agent: 'claude', status: 'queued' };
  d.jobs.push('running', 'done', 'missing');
  f.state.jobs = new Map([[job.id, job], ['running', running], ['done', done]]);
  const originalQueues = f.state.queues;
  f.state.queues = { claude: [job, unrelated], codex: [], antigravity: [] };
  assert.equal(f.api.stopDebate(d.id), true);
  assert.equal(job.stopped, true); assert.equal(job.status, 'done'); assert.equal(running.stopped, true); assert.equal(running.killed, true);
  assert.equal(done.stopped, undefined); assert.deepEqual(f.state.queues.claude, [unrelated]); assert.deepEqual(originalQueues.claude, []);
  assert.equal(f.state.finished.length, 1); assert.equal(f.state.finished[0][0], job.id); assert.equal(f.state.finished[0][1].ok, false);
  assert.equal(f.state.events.filter(e => e[0] === 'debate.done').length, 1);
});

test('finishing is idempotent and removes its record after ten minutes, while unknown stops return false', t => {
  const f = fixture(t), d = f.debate(); f.api.startDebate(d);
  f.api.finishDebate(d, 'complete'); f.api.finishDebate(d, 'replacement');
  assert.equal(d.why, 'complete'); assert.equal(f.state.events.filter(e => e[0] === 'debate.done').length, 1);
  assert.equal(f.api.stopDebate('missing'), false);
  t.mock.timers.tick(599999); assert.equal(f.api.debates.has(d.id), true);
  t.mock.timers.tick(1); assert.equal(f.api.debates.has(d.id), false); assert.equal(f.api.stopDebate(d.id), false);
});
