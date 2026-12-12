'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const { T, current } = require('../src/server/i18n');
const { createApprovals } = require('../src/server/approvals');

const start = Date.parse('2026-01-01T00:00:00Z');
const choices = [{ key: 'once', label: 'Once' }, { key: 'session', label: 'Session' }, { key: 'decline', label: 'No' }];

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  const jobs = new Map(), events = [], state = { saves: 0, settings: {} };
  const job = (id, agent = 'claude') => {
    const j = { id, agent };
    jobs.set(id, j);
    return j;
  };
  const deps = {
    jobs, getSettings: () => state.settings, rootOf: id => id === 'linked' ? 'root' : id,
    saveSessions: () => state.saves++, broadcast: (...args) => events.push(args), T,
  };
  return { ...createApprovals(deps), job, state, events, deps };
}

test('tool and choice cards share a sequence but only the server keeps request IDs, timers and resolvers', async t => {
  const f = fixture(t), a = f.job('a'), b = f.job('b', 'codex');
  const input = { command: 'echo sample' };
  const first = f.askTool(a, 'Bash', input);
  const second = f.approvalAsk(b, { tool: 'App', summary: 'open', requestId: 47, choices });
  const [one, two] = f.pendingApprovals();
  const tool = { id: 'a1-' + start.toString(36), jobId: 'a', agent: 'claude', tool: 'Bash',
    input, summary: 'echo sample', created: new Date(start).toISOString() };
  assert.deepEqual(one, { ...tool, kind: null, choices: null });
  assert.deepEqual(two, { ...tool, id: 'a2-' + start.toString(36), jobId: 'b', agent: 'codex',
    tool: 'App', input: {}, summary: 'open', kind: 'choice', choices });
  assert.deepEqual(f.events, [['approval.ask', tool], ['approval.ask', two]]);
  assert.deepEqual(f.approvalsOf(b.id).map(c => c.requestId), [47]);
  assert.equal(f.approvalDecide(one.id, true, true), true);
  assert.equal(f.approvalDecide(one.id, false), false);
  assert.deepEqual(await first, { behavior: 'allow', updatedInput: input });
  assert.deepEqual([...a.allowTools], ['Bash']);
  assert.equal(b.allowTools, undefined);
  f.approvalDecide(two.id, false, false, 'withdrawn');
  assert.equal(await second, 'decline');
  assert.deepEqual(f.events.at(-1), ['approval.done', { id: two.id, jobId: 'b', allow: false, label: 'withdrawn' }]);
  t.mock.timers.tick(600000);
  assert.equal(f.events.length, 4);
  assert.deepEqual(f.pendingApprovals(), []);
});

test('a question waits for a valid explicit key and ignores a bare allow', async t => {
  const f = fixture(t), j = f.job('c', 'codex');
  const answer = f.approvalAsk(j, { kind: 'question', choices });
  const [{ id }] = f.pendingApprovals();
  assert.equal(f.approvalDecide(id, true), false);
  assert.equal(f.approvalDecide(id, true, false, null, 'missing'), false);
  assert.equal(f.pendingApprovals().length, 1);
  assert.equal(f.events.length, 1);
  assert.equal(f.approvalDecide(id, false, true, 'unused', 'session'), true);
  assert.equal(await answer, 'session');
  assert.equal(j.allowTools, undefined);
  assert.deepEqual(f.events.at(-1)[1], { id, allow: true, jobId: 'c', label: 'Session' });
});

test('older clients select the first grant and a missing decline option still allows cancellation', async t => {
  const f = fixture(t), j = f.job('c', 'codex');
  const accepted = f.approvalAsk(j, { choices });
  const stopped = f.approvalAsk(j, { kind: 'question', choices: choices.slice(0, 2) });
  const [a, b] = f.pendingApprovals();
  f.approvalDecide(a.id, true);
  f.approvalDecide(b.id, false);
  assert.deepEqual(await Promise.all([accepted, stopped]), ['once', 'decline']);
  assert.equal(f.events.at(-1)[1].label, current() === 'en' ? 'Decline' : '거부');
});

test('a card without options returns a tool decision, preserving the caller summary and shorter timeout', async t => {
  const f = fixture(t), j = f.job('settings');
  const summary = 'a'.repeat(1900) + ' end';
  const answer = f.approvalAsk(j, { tool: 'setting', timeoutMs: 30000, summary });
  t.mock.timers.tick(29999);
  assert.equal(f.pendingApprovals()[0].summary, summary);
  t.mock.timers.tick(1);
  assert.deepEqual(await answer, { behavior: 'deny',
    message: current() === 'en' ? 'Denied: no answer within 0.5 min' : '대기 시간(0.5분)이 지나 거부되었습니다' });
  assert.deepEqual(f.pendingApprovals(), []);
});

test('tool and choice timeouts are capped at ten minutes and cannot later be accepted', async t => {
  const f = fixture(t), j = f.job('g', 'antigravity');
  const tool = f.askTool(j, 'Read', null);
  const card = f.approvalAsk(f.job('c', 'codex'), { choices, timeoutMs: 900000 });
  t.mock.timers.tick(599999);
  const pending = f.pendingApprovals();
  assert.equal(pending.length, 2);
  t.mock.timers.tick(1);
  assert.deepEqual(await tool, { behavior: 'deny', message: '대기 시간(10분)이 지나 거부되었습니다' });
  assert.equal(await card, 'decline');
  for (const a of pending) assert.equal(f.approvalDecide(a.id, true, true), false);
  assert.equal(j.allowTools, undefined);
});

test('summaries preserve command ends, delegation and input priority in the active language', t => {
  const { approvalSummary } = fixture(t);
  const input = { command: 'abcdefghijklmno', file_path: 'example.txt' };
  assert.equal(approvalSummary('tool', input, 15), input.command);
  const middle = current() === 'en' ? '(5 characters omitted in the middle)' : '(가운데 5자 생략)';
  assert.equal(approvalSummary('tool', input, 10), 'abcdefg\n… ' + middle + ' …\nmno');
  assert.equal(approvalSummary('tool', { agent: 'codex', instruction: 'test' }),
    current() === 'en' ? 'Delegate to codex: test' : 'codex에게 위임: test');
  assert.equal(approvalSummary('tool', null), '');
});

test('conversation grants follow linked sessions and are cleared only for deleted members', t => {
  const f = fixture(t), j = { sessionId: 'linked' }, key = 'app|action';
  f.codexAllow(j, key, 'session', 'App');
  f.codexAllow({ root: 'root2' }, key, 'session');
  f.codexAllow({ id: 'unlinked' }, key, 'session');
  assert.equal(f.codexAllowed({ root: 'root' }, key), 'session');
  assert.equal(f.codexAllowed(j, 'other'), null);
  assert.equal(createApprovals(f.deps).codexAllowed(j, key), null);
  f.forgetCodexSessions(new Set(['root', 'linked']));
  assert.equal(f.codexAllowed(j, key), null);
  assert.equal(f.codexAllowed({ root: 'root2' }, key), 'session');
  assert.equal(f.codexAllowed({ id: 'unlinked' }, key), 'session');
  assert.equal(f.state.saves, 0);
});

test('persistent grants stay on the granting PC and revocation reveals an existing conversation grant', t => {
  const f = fixture(t), j = { root: 'r' };
  const host = t.mock.method(os, 'hostname', () => 'host-a');
  f.codexAllow(j, 'app', 'session');
  f.codexAllow(j, 'app', 'always', 'x'.repeat(500));
  assert.equal(f.state.saves, 1);
  assert.deepEqual(f.state.settings.codexAllow['host-a'].app, { label: 'x'.repeat(400), at: new Date(start).toISOString() });
  assert.equal(createApprovals(f.deps).codexAllowed({ root: 's' }, 'app'), 'always');
  host.mock.mockImplementation(() => 'host-b');
  assert.equal(f.codexAllowed({ root: 's' }, 'app'), null);
  f.revokeCodex('app');
  host.mock.mockImplementation(() => 'host-a');
  assert.equal(f.codexAllowed(j, 'app'), 'always');
  f.revokeCodex('app');
  assert.equal(f.codexAllowed(j, 'app'), 'session');
  assert.equal(f.codexAllowed({ root: 's' }, 'app'), null);
  assert.equal(f.state.saves, 1);
});
