'use strict';
// Fake jobs and clocks only: no server, CLI, model or port is used.
const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');
const i18n = require('../src/server/i18n');
const { byLang, CONTEXT_END } = require('../src/server/prompts');
const { createTeams } = require('../src/server/teams');

const NOW = '2024-01-01T00:00:00.000Z';
function fixture(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date(NOW) });
  const language = i18n.chosen(); i18n.setLang('en'); t.after(() => i18n.setLang(language));
  const state = {
    sessions: { roles: { alpha: { name: 'Planner' }, beta: { name: 'Reviewer' } } },
    jobs: new Map(), queues: { claude: [], codex: [], antigravity: [] },
    conversations: new Map([['alpha', { cwd: __dirname }], ['beta', { cwd: '' }], ['gamma', { cwd: '' }]]),
    enqueued: [], events: [], trace: [], attached: [], finished: [], waits: [], held: new Set(), seq: 0,
  };
  const deps = {
    getSessions: () => state.sessions, getJobs: () => state.jobs, getQueues: () => state.queues,
    nextJobId: () => 'job-' + ++state.seq, T: i18n.T, byLang,
    NAME: { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity' },
    AGENTS: ['claude', 'codex', 'antigravity'],
    findConversation: root => state.conversations.get(root),
    lastAgentOf: root => root === 'alpha' ? 'claude' : 'codex',
    lastChoiceFor: (root, agent) => ({ model: 'last-' + agent, effort: 'high' }),
    defaultCwd: () => 'fallback-workspace',
    attachToConversation: (job, root, direct) => { state.attached.push([job.id, root, direct]); job.resumeId = 'attached-' + root; },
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
    },
  };
  const api = createTeams(deps);
  const run = extra => ({ id: 'team-one', name: 'Example team', task: 'Review the change', mode: 'readonly', flow: 'parallel', merge: false, members: [{ root: 'alpha' }, { root: 'beta' }], ...extra });
  const complete = (job, extra = {}) => {
    Object.assign(job, { status: 'done', ok: true, text_out: 'Answer ' + job.teamMember, finishedAt: new Date().toISOString() }, extra);
    job.onDone(job);
  };
  return { api, deps, state, run, complete };
}

test('member jobs use current roles, explicit model choices, valid folders and conversation attachment', t => {
  const f = fixture(t), run = f.run();
  const role = { name: 'Writer', prompt: 'Write clearly' };
  const job = f.api.teamMemberJob(run, { root: 'alpha', agent: 'antigravity', model: 'chosen', effort: 'low', role }, 'Task', null);
  assert.deepEqual({ agent: job.agent, model: job.model, effort: job.effort, cwd: job.cwd, mode: job.mode, kind: job.kind, teamRun: job.teamRun, teamMember: job.teamMember, createdAt: job.createdAt, status: job.status, attachments: job.attachments, fork: job.fork },
    { agent: 'antigravity', model: 'chosen', effort: 'low', cwd: __dirname, mode: 'readonly', kind: 'team', teamRun: run.id, teamMember: 'alpha', createdAt: NOW, status: 'new', attachments: [], fork: false });
  assert.strictEqual(job.roleOverride, role); assert.equal(job.text, '[Team task · role: Writer] Task');
  assert.equal(job.resumeId, 'attached-alpha'); assert.deepEqual(f.state.attached, [['job-1', 'alpha', false]]);
  f.state.sessions = { roles: { alpha: { name: 'New role' } } };
  f.state.conversations.set('alpha', { cwd: path.join(__dirname, 'nonexistent-team-fixture-folder') });
  const fallback = f.api.teamMemberJob(run, { root: 'alpha', agent: 'unknown', role: { prompt: 'Custom instructions' } }, 'Task', '');
  assert.equal(fallback.agent, 'claude'); assert.equal(fallback.model, 'last-claude'); assert.equal(fallback.effort, 'high');
  assert.equal(fallback.cwd, 'fallback-workspace'); assert.equal(fallback.text, '[Team task · role: New role] Task');
  assert.equal(fallback.roleOverride.prompt, 'Custom instructions');
  assert.equal(f.api.roleNameOf({ root: 'missing' }), '');
  assert.equal(f.api.teamMemberJob(run, { root: 'missing' }, 'Task', null), null);
  assert.equal(f.state.seq, 2);
});

test('previous-step quotes are clipped before the context marker in both languages', t => {
  const f = fixture(t);
  for (const lang of ['en', 'ko']) {
    i18n.setLang(lang);
    const job = f.api.teamMemberJob(f.run(), { root: 'gamma', role: {} }, 'Next task', 'q'.repeat(8000) + 'OMITTED');
    assert.ok(job.text.startsWith(lang === 'en' ? '--- Result of the previous step ---' : '--- 앞 단계의 결과 ---'));
    assert.ok(job.text.includes('q'.repeat(8000))); assert.equal(job.text.includes('OMITTED'), false);
    assert.ok(job.text.indexOf(CONTEXT_END) < job.text.indexOf(lang === 'en' ? '[Team task]' : '[팀 작업]'));
    assert.equal(job.roleOverride, undefined);
    if (lang === 'en') assert.equal(/[가-힣]/.test(job.text), false);
  }
});

test('parallel runs reset progress and wait for every member before starting a summary', t => {
  const f = fixture(t), run = f.run({ merge: true, mergeRoot: 'beta', k: 99, status: 'done', results: ['old'] });
  f.api.startTeamRun(run);
  assert.strictEqual(f.api.teamRuns.get(run.id), run); assert.equal(run.status, 'running'); assert.equal(run.startedAt, NOW);
  assert.deepEqual(run.results, []); assert.equal(run.k, 0); assert.equal(f.api.teamTotal(run), 3);
  assert.deepEqual(f.state.trace, ['team.progress', 'enqueue', 'enqueue']);
  assert.deepEqual(f.state.events[0], ['team.progress', { id: run.id, name: run.name, k: 0, total: 3, flow: 'parallel' }]);
  f.complete(f.state.enqueued[1], { ok: false, text_out: '', error: 'Member failed' });
  assert.equal(f.state.enqueued.length, 2); assert.equal(run.status, 'running'); assert.equal(run.k, 1);
  f.complete(f.state.enqueued[0]);
  assert.deepEqual(run.results.map(r => [r.root, r.ok]), [['beta', false], ['alpha', true]]);
  assert.equal(f.state.enqueued.length, 3); assert.equal(f.state.enqueued[2].teamMerge, true);
  assert.equal(f.state.waits.length, 0); assert.equal(run.status, 'running');
  f.complete(f.state.enqueued[2], { text_out: 'Combined answer' });
  assert.equal(run.k, 3); assert.equal(run.status, 'done'); assert.deepEqual(run.summary, { root: 'beta', ok: true, text: 'Combined answer' });
  assert.equal(f.state.events.filter(e => e[0] === 'team.done').length, 1);
});

test('missing parallel members are recorded while available members still run, and no members finishes immediately', t => {
  const f = fixture(t), run = f.run({ members: [{ root: 'missing' }, { root: 'alpha' }] });
  f.api.startTeamRun(run); assert.equal(f.state.enqueued.length, 1); assert.equal(run.results.length, 1);
  assert.equal(run.results[0].root, 'missing'); assert.equal(run.results[0].ok, false); assert.ok(run.results[0].error);
  f.complete(f.state.enqueued[0]); assert.equal(run.status, 'done'); assert.equal(run.k, 1);
  const absent = f.run({ id: 'absent', merge: true, members: [{ root: 'missing' }] });
  f.api.startTeamRun(absent); assert.equal(absent.status, 'done'); assert.equal(f.state.enqueued.length, 1);
  assert.equal(absent.k, 0); assert.equal(absent.summary, undefined);
});

test('pipeline waits between steps, skips missing conversations and carries the previous answer', t => {
  const f = fixture(t), run = f.run({ flow: 'pipeline', members: [{ root: 'alpha' }, { root: 'missing' }, { root: 'beta' }] });
  f.api.startTeamRun(run); assert.equal(f.state.enqueued.length, 1);
  f.complete(f.state.enqueued[0], { text_out: 'First answer' });
  assert.equal(f.state.held.size, 1); assert.equal(f.state.waits[0].ms, 1500); assert.ok(f.state.waits[0].reason);
  f.state.sessions = { roles: { alpha: { name: 'Updated planner' } } };
  t.mock.timers.tick(1499); assert.equal(f.state.enqueued.length, 1);
  t.mock.timers.tick(1); assert.equal(f.state.held.size, 0); assert.equal(f.state.enqueued.length, 2);
  const second = f.state.enqueued[1];
  assert.equal(second.teamMember, 'beta'); assert.ok(second.text.includes('[Updated planner]\nFirst answer'));
  assert.equal(run.k, 2); assert.deepEqual(run.results.map(r => r.root), ['alpha', 'missing']);
  f.complete(second); assert.equal(run.status, 'running'); assert.equal(f.state.held.size, 1);
  t.mock.timers.tick(1500); assert.equal(run.status, 'done'); assert.equal(run.k, 3); assert.equal(f.state.enqueued.length, 2);
});

test('a failed pipeline step records its error and never starts the following step or summary', t => {
  const f = fixture(t), run = f.run({ flow: 'pipeline', merge: true }); f.api.startTeamRun(run);
  f.complete(f.state.enqueued[0], { ok: false, error: 'CLI failed', text_out: '' });
  assert.equal(run.status, 'done'); assert.ok(run.why.includes('CLI failed')); assert.equal(run.k, 1);
  assert.equal(run.results[0].ok, false); assert.equal(f.state.waits.length, 0);
  t.mock.timers.tick(1500); assert.equal(f.state.enqueued.length, 1); assert.equal(run.summary, undefined);
});

test('a successful pipeline waits after its last member before the summary and uses the model name without a role', t => {
  const f = fixture(t), run = f.run({ flow: 'pipeline', merge: true, members: [{ root: 'gamma' }] }); f.api.startTeamRun(run);
  f.complete(f.state.enqueued[0], { text_out: 'Only answer' });
  assert.equal(f.state.enqueued.length, 1); assert.equal(f.state.held.size, 1);
  t.mock.timers.tick(1500); assert.equal(f.state.enqueued.length, 2); assert.equal(f.state.enqueued[1].teamMerge, true);
  f.complete(f.state.enqueued[1]); assert.equal(run.status, 'done'); assert.equal(run.k, 2);
  const second = f.run({ id: 'two', flow: 'pipeline', members: [{ root: 'gamma' }, { root: 'beta' }] });
  f.api.startTeamRun(second); f.complete(f.state.enqueued[2]); t.mock.timers.tick(1500);
  assert.ok(f.state.enqueued[3].text.includes('[Codex]\nAnswer gamma'));
});

test('summary prompts retain failed results, clip quotes and task, and use configured summary choices in both languages', t => {
  const f = fixture(t);
  for (const lang of ['en', 'ko']) {
    i18n.setLang(lang);
    const run = f.run({ merge: true, mergeRoot: 'beta', task: 't'.repeat(1000) + 'TASK_OMITTED', members: [{ root: 'alpha' }, { root: 'beta', model: 'summary-model', effort: 'medium' }], k: 2,
      results: [{ root: 'alpha', role: 'Planner', ok: true, text: 'a'.repeat(4000) + 'ANSWER_OMITTED' }, { root: 'beta-long-root', role: '', ok: false, error: 'Problem detail' }] });
    f.api.teamMerge(run); const job = f.state.enqueued.at(-1);
    assert.equal(job.agent, 'codex'); assert.equal(job.model, 'summary-model'); assert.equal(job.effort, 'medium');
    assert.equal(job.cwd, 'fallback-workspace'); assert.equal(job.resumeId, 'attached-beta'); assert.equal(job.teamMerge, true);
    assert.ok(job.text.includes('[Planner]\n' + 'a'.repeat(4000))); assert.equal(job.text.includes('ANSWER_OMITTED'), false);
    assert.ok(job.text.includes(lang === 'en' ? '[beta-lon · failed]\nProblem detail' : '[beta-lon · 실패]\nProblem detail'));
    assert.equal(job.text.includes('TASK_OMITTED'), false); assert.ok(job.text.includes('t'.repeat(1000)));
    assert.ok(job.text.indexOf(CONTEXT_END) < job.text.indexOf(lang === 'en' ? '[Team summary]' : '[팀 정리]'));
    if (lang === 'en') assert.equal(/[가-힣]/.test(job.text), false);
  }
  const long = f.run({ merge: true, k: 0, results: Array.from({ length: 4 }, (_, i) => ({ root: 'root-' + i, role: 'Role-' + i, ok: true, text: String(i).repeat(4000) })) });
  i18n.setLang('en'); f.api.teamMerge(long);
  const english = f.state.enqueued.at(-1).text;
  const body = english.slice("--- The team members' answers ---\n".length, english.indexOf('\n--- End ---'));
  assert.equal(body.length, 12000); assert.equal(english.includes('[Role-3]'), false);
});

test('summary selection falls back to the first member and does not borrow its last-used model', t => {
  const f = fixture(t), run = f.run({ merge: true, results: [], k: 0 }); f.api.teamMerge(run);
  const job = f.state.enqueued[0]; assert.equal(job.teamMember, 'alpha'); assert.equal(job.agent, 'claude');
  assert.equal(job.model, ''); assert.equal(job.effort, ''); assert.equal(job.cwd, __dirname);
  const absent = f.run({ merge: true, mergeRoot: 'missing', results: [], k: 0 });
  f.api.teamMerge(absent); assert.equal(absent.status, 'done'); assert.equal(f.state.enqueued.length, 1);
  const plain = f.run({ results: [], k: 0 }); f.api.teamMerge(plain);
  assert.equal(plain.status, 'done'); assert.equal(f.state.enqueued.length, 1);
});

test('a failed summary stores its error and emits completion once', t => {
  const f = fixture(t), run = f.run({ merge: true, results: [], k: 2 });
  f.api.teamMerge(run); f.complete(f.state.enqueued[0], { ok: false, error: 'Summary failed', text_out: '' });
  assert.deepEqual(run.summary, { root: 'alpha', ok: false, text: 'Summary failed' }); assert.equal(run.k, 3);
  assert.equal(run.status, 'done'); assert.equal(run.finishedAt, NOW);
  assert.deepEqual(f.state.events.at(-1)[1].summary, { root: 'alpha', head: 'Summary failed' });
});

test('stopping between pipeline steps releases its hold and the pending timer starts no next job', t => {
  const f = fixture(t), run = f.run({ flow: 'pipeline', merge: true }); f.api.startTeamRun(run);
  f.complete(f.state.enqueued[0]); assert.equal(f.state.held.size, 1);
  assert.equal(f.api.stopTeam(run.id), true); assert.equal(run.cancelled, true); assert.equal(run.status, 'done'); assert.equal(f.state.held.size, 0);
  t.mock.timers.tick(1500); assert.equal(f.state.enqueued.length, 1); assert.equal(run.summary, undefined);
  assert.equal(f.state.events.filter(e => e[0] === 'team.done').length, 1);
});

test('cancellation before a pipeline and during step completion prevents later work', t => {
  const f = fixture(t), early = f.run({ flow: 'pipeline', cancelled: true }); f.api.startTeamRun(early);
  assert.equal(early.status, 'done'); assert.equal(f.state.enqueued.length, 0);
  const active = f.run({ id: 'active', flow: 'pipeline' }); f.api.startTeamRun(active);
  active.cancelled = true; f.complete(f.state.enqueued[0]);
  assert.equal(active.status, 'done'); assert.equal(f.state.waits.length, 0);
  t.mock.timers.tick(1500); assert.equal(f.state.enqueued.length, 1);
});

test('stop reads replacement job and queue stores, kills running children and removes only its queued jobs', t => {
  const f = fixture(t), run = f.run(); f.api.startTeamRun(run);
  const queued = f.state.enqueued[0], running = f.state.enqueued[1];
  queued.status = 'queued'; queued.child = { kill() { throw Error('already gone'); } };
  running.status = 'running'; running.child = { kill() { running.killed = true; } };
  const done = { id: 'done', teamRun: run.id, status: 'done', child: { kill() { throw Error('must not kill a completed job'); } } };
  const other = { id: 'other', teamRun: 'other-team', status: 'queued', agent: 'claude' };
  const oldJobs = f.state.jobs, oldQueues = f.state.queues;
  f.state.jobs = new Map([[queued.id, queued], [running.id, running], [done.id, done], [other.id, other]]);
  oldJobs.clear();
  f.state.queues = { claude: [queued, other], codex: [], antigravity: [] };
  assert.equal(f.api.stopTeam(run.id), true); assert.equal(run.status, 'done');
  assert.equal(queued.stopped, true); assert.equal(queued.status, 'done'); assert.equal(running.killed, true); assert.equal(running.stopped, true);
  assert.equal(done.stopped, undefined); assert.equal(other.stopped, undefined);
  assert.deepEqual(f.state.queues.claude, [other]); assert.deepEqual(oldQueues.claude, []);
  assert.equal(f.state.finished.length, 1); assert.equal(f.state.finished[0][0], queued.id); assert.equal(f.state.finished[0][1].ok, false);
  assert.equal(oldJobs.has(done.id), false);
  f.complete(running); assert.equal(f.state.enqueued.length, 2); assert.equal(f.state.events.filter(e => e[0] === 'team.done').length, 1);
});

test('finishing clips event previews, is idempotent and removes a run after thirty minutes', t => {
  const f = fixture(t), run = f.run({ members: [], merge: false });
  f.api.teamRuns.set(run.id, run); run.status = 'running';
  run.results = [{ root: 'alpha', role: 'Planner', ok: false, error: 'e'.repeat(300) }];
  run.summary = { root: 'beta', text: 's'.repeat(700) };
  let released = 0; run.unhold = () => { released++; };
  f.api.finishTeam(run, 'complete'); f.api.finishTeam(run, 'replacement');
  assert.equal(released, 2); assert.equal(run.why, 'complete'); assert.equal(f.state.events.length, 1);
  const event = f.state.events[0]; assert.equal(event[0], 'team.done'); assert.equal(event[1].results[0].head.length, 240); assert.equal(event[1].summary.head.length, 600);
  assert.equal(f.api.stopTeam('missing'), false);
  t.mock.timers.tick(1799999); assert.equal(f.api.teamRuns.has(run.id), true);
  t.mock.timers.tick(1); assert.equal(f.api.teamRuns.has(run.id), false); assert.equal(f.api.stopTeam(run.id), false);
});

test('factories have isolated run maps and creating one starts no work or reads current state', t => {
  const f = fixture(t);
  const second = createTeams({ ...f.deps, getSessions() { throw Error('must stay lazy'); }, getJobs() { throw Error('must stay lazy'); }, getQueues() { throw Error('must stay lazy'); } });
  const run = f.run(); f.api.startTeamRun(run);
  assert.equal(second.teamRuns.size, 0); assert.equal(second.stopTeam(run.id), false);
  assert.equal(f.api.teamRuns.size, 1); assert.equal(f.state.waits.length, 0); assert.equal(f.state.enqueued.length, 2);
});
