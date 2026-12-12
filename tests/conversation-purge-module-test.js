'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createConversationPurge } = require('../src/server/conversation-purge');
const { covered } = require('../src/server/conversation-delete');
const { T } = require('../src/server/i18n');

const past = '2020-01-01T00:00:00.000Z';
const future = '2090-01-01T00:00:00.000Z';
const entry = (session_id, ts = past) => ({ session_id, ts });
function write(file, ...rows) {
  fs.writeFileSync(file, rows.map(r => JSON.stringify(r) + '\n').join(''));
}
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'purge-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  const file = name => path.join(dir, name);
  const sessions = {
    deleted: {}, deletePending: [], schedules: [], teams: {}, links: { child: 'main' },
    byFolder: { a: { session_id: 'child' }, b: { session_id: 'other' } },
    names: { main: 'old', other: 'keep' }, hidden: { main: past }, forks: { other: 'main' },
  };
  const cache = { entries: [], archives: new Map(), lastScan: 123 };
  const events = [], saves = [], approvals = [];
  const deps = {
    T, sessions, cache, jobs: new Map(), debates: new Map(), teamRuns: new Map(), underWayRoot: new Map(),
    convNameCache: new Map([['main', 'old'], ['other', 'keep']]),
    LOG: file('log.jsonl'), LOG_DIR: dir, LOG_BASE: 'log', TURN_FILES: file('files.jsonl'),
    UPLOAD_DIR: file('uploads'), stepsFile: id => file(id + '.steps'),
    rootOf: id => sessions.links[id] || id, jobRoot: j => j.root,
    membersOf: root => new Set(root === 'main' ? [root, 'child'] : [root]),
    pendingApprovals: () => approvals,
    conversationList: (hidden, limit) => {
      assert.equal(hidden, true);
      assert.equal(limit, Infinity);
      return ['main', 'other'].filter(root => !sessions.deleted[root])
        .map(root => ({ root, members: root === 'main' ? ['child', 'extra'] : [] }));
    },
    forgetCodexSessions: ids => events.push(['codex', ...ids]),
    forgetBatches: ids => events.push(['batch', ...ids]),
    saveSessions() { saves.push(structuredClone(sessions)); events.push('save'); },
    refresh() { events.push('refresh'); },
    rebuild() {
      cache.entries = cache.entries.filter(e => !covered(sessions.deleted, e.session_id, e.ts));
      events.push('rebuild');
    },
    broadcast: (type, data) => events.push([type, data]),
    terminals: { dropConversation: ids => events.push(['drop', ...ids]) },
    holdWork() { events.push('hold'); return () => events.push('release'); },
    isDeleted: (id, ts) => covered(sessions.deleted, id, ts),
    turnCtx: { deleteTurns(rows) { events.push(['turns', rows]); return rows.length; } },
    registry: { setConvProject: (id, value) => events.push(['project', id, value]) },
    writeHookMapNow: () => events.push('hooks'),
  };
  fs.mkdirSync(deps.UPLOAD_DIR);
  return { ...deps, file, deps, events, saves, approvals, ...createConversationPurge(deps) };
}

test('unknown and repeated deletes do not change state', async t => {
  const f = fixture(t);
  assert.equal((await f.deleteConversation('missing')).status, 404);
  f.sessions.deleted.missing = past;
  assert.deepEqual(await f.deleteConversation('missing'), { ok: true, root: 'missing', already: true });
  assert.deepEqual(f.events, ['refresh', 'refresh']);
});

test('jobs, pending cards, debates, teams and background work each block deletion before any write', async t => {
  const f = fixture(t);
  const blocked = async () => assert.equal((await f.deleteConversation('main')).status, 409);
  for (const job of [{ status: 'queued', resumeId: 'child' }, { status: 'running', teamMember: 'extra' }]) {
    f.jobs.set('j', job);
    await blocked();
  }
  f.jobs.set('j', { status: 'done', sessionId: 'child' });
  f.approvals.push({ jobId: 'j' });
  await blocked();
  f.approvals.pop();
  f.debates.set('d', { root: 'extra' });
  await blocked();
  f.debates.clear();
  f.teamRuns.set('r', { mergeRoot: 'child' });
  await blocked();
  f.teamRuns.clear();
  f.underWayRoot.set('task', 'main');
  await blocked();
  assert.deepEqual(f.sessions.deleted, {});
  assert.deepEqual(f.saves, []);
});

test('saved schedule and team references are listed together and left intact', async t => {
  const f = fixture(t);
  f.sessions.schedules.push({ kind: 'prompt', conv: 'same', root: 'child', name: 'daily' },
    { kind: 'prompt', conv: 'new', root: 'main', name: 'ignored' });
  f.sessions.teams.group = { id: 'reviewers', members: [{ root: 'extra' }] };
  const before = structuredClone(f.sessions);
  const r = await f.deleteConversation('main');
  assert.equal(r.status, 409);
  assert.equal(r.refs.length, 2);
  assert.match(r.refs[0], /daily/);
  assert.match(r.refs[1], /reviewers/);
  assert.deepEqual(f.sessions, before);
});

test('the cutoff and pending cleanup are saved before notification, and a separate fork survives', async t => {
  const f = fixture(t);
  f.cache.entries.push(entry('child', future));
  f.jobs.set('old', { status: 'done', sessionId: 'child' });
  f.jobs.set('fork', { status: 'running', kind: 'fork', resumeId: 'main', root: 'other' });
  const r = await f.deleteConversation('main');
  const ids = ['main', 'child', 'extra'];
  assert.deepEqual(r.members, ids);
  assert.equal(r.complete, true);
  assert.deepEqual(f.saves[0].deleted, { main: future, child: future, extra: future });
  assert.deepEqual(f.saves[0].deletePending, [{ root: 'main', ids, at: future, uploads: [] }]);
  assert.deepEqual(f.saves[1].deletePending, []);
  assert.deepEqual(f.events.slice(0, 8), ['refresh', ['codex', ...ids], ['batch', ...ids], 'save',
    'rebuild', ['conv.deleted', { root: 'main', members: ids }], ['drop', ...ids], 'hold']);
  assert.deepEqual(f.events.slice(8), [['turns', ids.map(id => ({ id, until: future }))],
    ...ids.map(id => ['project', id, null]), 'hooks', 'save', 'release']);
  assert.deepEqual([...f.jobs.keys()], ['fork']);
  assert.deepEqual([...f.convNameCache.keys()], ['other']);
  assert.deepEqual(f.sessions.names, { other: 'keep' });
  assert.deepEqual(f.sessions.byFolder, { b: { session_id: 'other' } });
  assert.deepEqual(f.sessions.forks, { other: 'main' });
});

test('startup retry removes only covered rows and invalidates just the rewritten log caches', async t => {
  const f = fixture(t);
  f.sessions.deleted.main = past;
  f.sessions.deletePending.push({ ids: ['main'] });
  const old = entry('main'), newer = entry('main', future), other = entry('other');
  write(f.LOG, old, newer);
  write(f.file('log-01.jsonl'), old, other);
  write(f.file('log-02.jsonl'), other);
  write(f.TURN_FILES, { root: 'main', ts: past }, { ...other, root: 'main' });
  write(f.stepsFile('main'), old);
  f.cache.archives.set('log-01.jsonl', {});
  f.cache.archives.set('log-02.jsonl', {});
  const r = await f.purgePending();
  assert.deepEqual(r, { complete: true, removed: { log: 2, turnFiles: 1, steps: 1, turns: 1, uploads: 0 } });
  assert.deepEqual(JSON.parse(fs.readFileSync(f.LOG, 'utf8')), newer);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file('log-01.jsonl'), 'utf8')), other);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.TURN_FILES, 'utf8')), { ...other, root: 'main' });
  assert.equal(fs.existsSync(f.stepsFile('main')), false);
  assert.deepEqual(f.cache.cur, { size: 0, rest: '', entries: [] });
  assert.equal(f.cache.lastScan, 0);
  assert.deepEqual([...f.cache.archives.keys()], ['log-02.jsonl']);
  assert.deepEqual(f.events.filter(e => e === 'refresh'), ['refresh', 'refresh']);
});

test('only unshared uploads are removed, including attachments listed by finished jobs', async t => {
  const f = fixture(t);
  const names = ['own', 'shared', 'active', 'job'];
  const [own, shared, active, job] = names.map(n => path.join(f.UPLOAD_DIR, n));
  const outside = f.file('outside');
  for (const p of [own, shared, active, job, outside]) fs.writeFileSync(p, 'test');
  f.cache.entries.push({ ...entry('main'), role: 'user',
    summary: '[Attached files]\n' + [own, shared, active, outside].map(p => '- ' + p).join('\n') },
    { ...entry('other'), summary: shared });
  f.jobs.set('done', { status: 'done', sessionId: 'child', text: '[첨부 파일]\n- ' + job });
  f.jobs.set('live', { status: 'running', root: 'other', text: active });
  assert.equal((await f.deleteConversation('main')).removed.uploads, 2);
  for (const p of [own, job]) assert.equal(fs.existsSync(p), false);
  for (const p of [outside, shared, active]) assert.equal(fs.existsSync(p), true);
});

test('a partial cleanup keeps only the failed item and can be retried after restart', async t => {
  const f = fixture(t);
  f.sessions.deleted = { main: past, other: past };
  f.sessions.deletePending.push({ ids: ['main'] }, { ids: ['other'] });
  const calls = [];
  f.registry.setConvProject = id => { calls.push(id); if (id === 'main') throw Error('busy'); };
  assert.equal((await f.purgePending()).complete, false);
  assert.deepEqual(f.sessions.deletePending, [{ ids: ['main'] }]);
  assert.equal(f.events.at(-1), 'release');
  f.registry.setConvProject = id => calls.push(id);
  const restored = structuredClone(f.saves.at(-1));
  const resumed = createConversationPurge({ ...f.deps, sessions: restored,
    saveSessions: () => f.saves.push(structuredClone(restored)) });
  assert.equal((await resumed.purgePending()).complete, true);
  assert.deepEqual(calls, ['main', 'other', 'main']);
  assert.deepEqual(f.saves.at(-1).deletePending, []);
});

test('concurrent requests serialize purges and release each restart hold', async t => {
  const f = fixture(t);
  const both = await Promise.all([f.deleteConversation('main'), f.deleteConversation('other')]);
  assert.deepEqual(both.map(r => r.complete), [true, true]);
  assert.equal(both[0].removed.turns + both[1].removed.turns, 4);
  assert.deepEqual(f.events.filter(e => e === 'hold' || e === 'release'), ['hold', 'release', 'hold', 'release']);
  assert.deepEqual(f.sessions.deletePending, []);
});

test('a rejected save does not block later queued cleanup or leak a restart hold', async t => {
  const f = fixture(t);
  f.sessions.deletePending.push({ ids: ['main'] });
  const api = createConversationPurge({ ...f.deps, saveSessions() { throw Error('write failed'); } });
  const failed = api.purgePending();
  const next = api.purgePending();
  await assert.rejects(failed, /write failed/);
  assert.equal((await next).complete, true);
  assert.deepEqual(f.events.filter(e => e === 'hold' || e === 'release'), ['hold', 'release', 'hold', 'release']);
});
