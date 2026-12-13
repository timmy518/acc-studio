'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createCollaborationRoutes } = require('../src/server/collaboration-routes');

function fixture(folder = __dirname) {
  const sessions = { schedules: [], teams: {} };
  const events = [], log = (name, value) => (...args) => { events.push([name, ...args]); return value; };
  const AGENTS = ['claude', 'codex', 'antigravity'];
  const deps = {
    sessions, saveSessions: log('save'), rootOf: id => id === 'child' ? 'parent' : id,
    refresh: log('refresh'), findConversation: id => id === 'parent' ? { root: id } : null,
    defaultCwd: () => folder, AGENTS, asAgent: (a, fallback) => AGENTS.includes(a) ? a : fallback || 'claude',
    other: a => a === 'claude' ? 'codex' : 'claude', asMode: m => m || 'safe', EFFORT_RE: /^(persistent|high|low)$/,
    json: (_, status, data) => ({ status, data }), readBody: r => r.body,
    setConvRole: log('role', { role: 'ok' }), setConvReview: log('review', { review: 'ok' }),
    schedules: {
      MISSED_CHOICES: ['once', 'skip'], DIGEST_DIR: folder, nextDue: log('next', 'tomorrow'),
      runSchedule: log('run', 'job'), runDigest: log('digest', { ok: true }), digestList: () => ['today'],
    },
    teams: {
      teamRuns: new Map(), teamTotal: r => r.members.length + Number(r.merge),
      startTeamRun: log('startTeam'), stopTeam: log('stopTeam', true),
    },
    debates: { startDebate: log('startDebate'), stopDebate: log('stopDebate', false) },
  };
  const routes = createCollaborationRoutes(deps);
  async function call(name, body, method = body === undefined ? 'GET' : 'POST') {
    const req = { method, body: typeof body === 'string' ? body : JSON.stringify(body) };
    const url = new URL('/api/' + name, 'http://test');
    const handler = routes.match(req, url);
    return handler ? handler(req, {}, url) : null;
  }
  return { call, deps, sessions, events, seen: name => events.filter(e => e[0] === name) };
}

test('unknown paths and non-POST changes fall through, malformed input starts nothing', async () => {
  const { call, events } = fixture();
  for (const name of ['schedule', 'team', 'team/run', 'team/stop', 'role', 'review', 'debate', 'debate/stop']) {
    assert.equal(await call(name), null);
    assert.equal((await call(name, '{')).status, 400);
  }
  assert.equal(await call('teams/other', {}), null);
  assert.deepEqual(events, []);
});

test('editing a recurring prompt retains history and drops the root only when starting fresh', async () => {
  const { sessions, call, seen } = fixture();
  sessions.schedules.push({ id: 'sc1', root: 'parent', last: 'yesterday', kind: 'prompt' });
  const schedule = { id: 'sc1', text: '  test  ', time: 'bad', days: [0, '0', 2, -1, 7], cwd: __dirname,
    agent: 'codex', model: 'bad model', effort: 'persistent', missed: 'unknown', conv: 'same' };
  const save = async s => (await call('schedule', { op: 'save', schedule: s })).data.schedule;
  const result = await save(schedule);
  assert.equal(result.root, 'parent');
  assert.equal(result.time, '09:00');
  assert.deepEqual(result.days, [0, 2]);
  assert.equal(result.model, '');
  assert.equal(result.effort, 'persistent');
  assert.equal(result.missed, '');
  const next = await save({ ...schedule, conv: 'new', missed: 'skip' });
  assert.equal(next.root, undefined);
  assert.equal(next.last, 'yesterday');
  assert.equal(next.missed, 'skip');
  assert.equal(sessions.schedules.length, 1);
  assert.equal(seen('save').length, 2);
});

test('manual runs, toggles, deletion and next dates use the current schedule list', async () => {
  const { sessions, call, seen } = fixture();
  sessions.schedules.push({ id: 'sc1', enabled: true });
  const update = op => call('schedule', { op, id: 'sc1' });
  const next = async () => (await call('schedules')).data.schedules;
  assert.equal((await next())[0].next, 'tomorrow');
  assert.equal((await update('toggle')).data.enabled, false);
  assert.equal((await next())[0].next, null);
  assert.equal(seen('next').length, 1);
  assert.equal((await update('run')).data.result, 'job');
  assert.equal(seen('run')[0][1], sessions.schedules[0]);
  await update('delete');
  assert.deepEqual(await next(), []);
  assert.equal((await update('toggle')).status, 404);
});

test('a digest date names one saved file and a manual run picks the stored schedule when available', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'digest-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { call, sessions, seen } = fixture(dir);
  fs.writeFileSync(path.join(dir, '2026-12-01.md'), 'day');
  assert.equal((await call('digest?date=2026-12-01')).data.text, 'day');
  assert.equal((await call('digest?date=2026-12-02')).status, 404);
  assert.equal((await call('digest?date=other')).status, 400);
  await call('digest/run', {});
  await call('schedule', { op: 'save', schedule: { id: 'custom', kind: 'digest', time: '09:30' } });
  await call('digest/run', {});
  assert.deepEqual(seen('digest')[0][1], { id: 'digest', kind: 'digest' });
  assert.equal(seen('digest')[1][1], sessions.schedules[0]);
});

test('teams normalize members and choose a merge target after limiting the list', async () => {
  const { call, sessions, seen } = fixture();
  const save = members => call('team', { op: 'save', team: { id: 'tm1', members, flow: 'pipeline', mergeRoot: 'last' } });
  assert.equal((await save([{ root: 'a' }])).status, 400);
  assert.equal(seen('save').length, 0);
  const members = ['child', 'b', 'c', 'd', 'e', 'f', 'last'].map(root => ({
    root, role: { name: 'r'.repeat(50) }, agent: 'unknown', model: 'bad model', effort: 'high',
  }));
  const team = (await save(members)).data.team;
  assert.equal(team.members.length, 6);
  assert.equal(team.mergeRoot, 'parent');
  assert.equal(team.members[0].role.name.length, 40);
  assert.equal(team.members[0].agent, '');
  assert.equal(team.members[0].model, '');
  assert.equal(team.members[0].effort, 'high');
  assert.equal(sessions.teams.tm1, team);
  await call('team', { op: 'delete', id: 'tm1' });
  assert.deepEqual(sessions.teams, {});
});

test('team starts use a fresh run ID and the list reflects current progress', async () => {
  const { call, deps, sessions, seen } = fixture();
  const team = { id: 'tm1', name: 't', members: [{ root: 'a' }, { root: 'b' }], merge: true };
  sessions.teams.tm1 = team;
  const start = task => call('team/run', { teamId: 'tm1', task });
  assert.equal((await start(' ')).status, 400);
  const a = (await start(' first ')).data;
  const b = (await start('second')).data;
  assert.match(a.teamRun, /^t1-/);
  assert.match(b.teamRun, /^t2-/);
  assert.equal(b.total, 3);
  assert.equal(seen('refresh').length, 2);
  const run = seen('startTeam')[0][1];
  assert.equal(run.task, 'first');
  deps.teams.teamRuns.set(run.id, { ...run, k: 1, status: 'running' });
  assert.equal((await call('teams')).data.runs[0].total, 3);
  assert.equal((await call('team/stop', { id: run.id })).data.ok, true);
  assert.equal(seen('stopTeam')[0][1], run.id);
});

test('only a work debate uses a change-capable mode and each participant keeps its model choice', async () => {
  const { call, seen } = fixture();
  const start = extra => call('debate', { topic: ' topic ', mode: 'bypass', first: 'codex', rounds: 8,
    sessionId: 'child', codexModel: 'astra', codexEffort: 'persistent', claudeEffort: 'invalid', ...extra });
  assert.equal((await start({ tools: 'read' })).data.mode, 'readonly');
  assert.equal((await start({ tools: 'work', mode: 'readonly' })).data.mode, 'safe');
  assert.equal((await start({ tools: 'work' })).data.mode, 'bypass');
  const fourth = (await start({ rounds: -1, sessionId: 'missing' })).data;
  assert.equal(fourth.turns, 2);
  assert.equal(fourth.root, null);
  assert.match(fourth.id, /^d4-/);
  const first = seen('startDebate')[0][1];
  assert.equal(first.rounds, 5);
  assert.equal(first.root, 'parent');
  assert.equal(first.second, 'claude');
  assert.equal(first.models.codex, 'astra');
  assert.equal(first.efforts.codex, 'persistent');
  assert.equal(first.efforts.claude, '');
  assert.equal((await call('debate/stop', { id: 'unknown' })).data.ok, false);
});

test('role and review changes use the canonical conversation ID', async () => {
  const { call, seen } = fixture();
  for (const op of ['role', 'review']) {
    assert.equal((await call(op, {})).status, 400);
    assert.equal((await call(op, { root: 'child' })).data[op], 'ok');
    assert.equal(seen(op)[0][1], 'parent');
    assert.equal(seen(op).length, 1);
  }
});
