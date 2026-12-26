'use strict';
// Isolated repositories and injected failures only: no server ports or model calls.
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createSnapshots } = require('../src/server/snapshots');

const T = (text, ...args) => text.replace(/\{(\d+)\}/g, (_, n) => String(args[n]));
const norm = value => String(value || '').replace(/\\/g, '/').toLowerCase();
const ok = out => ({ code: 0, out: Buffer.from(out || ''), err: '' });
const fail = err => ({ code: 1, out: Buffer.alloc(0), err });
function gitCmd(args) { let i = 0; while (args[i] === '-c' && i + 1 < args.length) i += 2; return args[i]; }
function fixture(t, stored) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-snapshot-test-'));
  const repo = path.join(base, 'repo');
  const stateDir = path.join(base, 'state');
  fs.mkdirSync(repo); fs.mkdirSync(stateDir);
  if (stored !== undefined) fs.writeFileSync(path.join(stateDir, 'snapshots.json'), typeof stored === 'string' ? stored : JSON.stringify(stored));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const state = { jobs: [], holds: [], releases: 0, events: [], calls: [] };
  function git(args, opts = {}) {
    const env = { ...process.env, GIT_AUTHOR_NAME: 'Snapshot test', GIT_AUTHOR_EMAIL: 'snapshot-test@localhost', GIT_COMMITTER_NAME: 'Snapshot test', GIT_COMMITTER_EMAIL: 'snapshot-test@localhost', ...opts.env };
    const result = spawnSync('git', ['-c', 'safe.directory=' + repo.replace(/\\/g, '/'), '-c', 'core.hooksPath=' + path.join(base, 'no-hooks'), ...args], { cwd: opts.cwd || repo, env, windowsHide: true, timeout: 10000 });
    if (result.error) throw result.error;
    return { code: result.status, out: result.stdout, err: result.stderr.toString('utf8') };
  }
  const deps = {
    stateDir, git: async (args, opts) => { state.calls.push({ args, opts }); return git(args, opts); }, T, norm,
    activeJobs: () => state.jobs,
    holdWork: (why, root) => { state.holds.push({ why, root }); return () => state.releases++; },
    rootOf: id => id === 'child' ? 'parent' : id,
    broadcast: (type, data) => state.events.push({ type, data })
  };
  const api = createSnapshots(deps);
  function run(...args) { const r = git(args); assert.equal(r.code, 0, r.err); return r.out.toString('utf8').trim(); }
  function init() {
    run('init', '-q');
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'committed\n');
    run('add', '-A'); run('commit', '-qm', 'fixture');
  }
  return { base, repo, stateDir, state, deps, api, run, init };
}

for (const stored of ['not json', '{}', 'null']) {
  test('invalid stored snapshot list starts empty: ' + stored, t => {
    const { api } = fixture(t, stored);
    assert.deepEqual(api.list(), []);
  });
}

test('snapshot records working files without changing the branch or staged index; identical trees reuse the commit', async t => {
  const f = fixture(t); f.init();
  const head = f.run('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(f.repo, 'tracked.txt'), 'staged\n'); f.run('add', 'tracked.txt');
  fs.writeFileSync(path.join(f.repo, 'tracked.txt'), 'unstaged\n');
  fs.writeFileSync(path.join(f.repo, 'new.txt'), 'new\n');
  const index = f.run('write-tree');
  const first = await f.api.takeSnapshot(f.repo, { text: 'request', sessionId: 'child', root: 'parent' });
  assert.ok(first.id); assert.equal(first.same, false);
  assert.equal(f.run('show', first.commit + ':tracked.txt'), 'unstaged');
  assert.equal(f.run('show', first.commit + ':new.txt'), 'new');
  assert.equal(f.run('rev-parse', 'HEAD'), head); assert.equal(f.run('write-tree'), index);
  assert.equal(f.run('rev-parse', 'refs/agent-chat/' + first.id), first.commit);
  const second = await f.api.takeSnapshot(f.repo, { text: 'again' });
  assert.equal(second.commit, first.commit); assert.equal(second.same, true);
  assert.equal(f.api.list().length, 2);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.stateDir, 'snapshots.json'))).length, 2);
  for (const call of f.state.calls.filter(call => call.opts.env && call.opts.env.GIT_INDEX_FILE)) {
    assert.equal(fs.existsSync(call.opts.env.GIT_INDEX_FILE), false, 'temporary index removed');
  }
});

test('preview reports changes without adding a record, ref, restart hold, or modifying files', async t => {
  const f = fixture(t); f.init();
  const saved = await f.api.takeSnapshot(f.repo, { root: 'parent' });
  fs.writeFileSync(path.join(f.repo, 'tracked.txt'), 'changed\n');
  const beforeRefs = f.run('for-each-ref', '--format=%(refname)', 'refs/agent-chat');
  const beforeRecords = fs.readFileSync(path.join(f.stateDir, 'snapshots.json'), 'utf8');
  const preview = await f.api.restoreSnapshot(saved.id, true);
  assert.equal(preview.ok, true); assert.equal(preview.dry, true);
  assert.deepEqual(preview.changes, [{ status: 'M', path: 'tracked.txt' }]);
  assert.equal(fs.readFileSync(path.join(f.repo, 'tracked.txt'), 'utf8'), 'changed\n');
  assert.equal(f.run('for-each-ref', '--format=%(refname)', 'refs/agent-chat'), beforeRefs);
  assert.equal(fs.readFileSync(path.join(f.stateDir, 'snapshots.json'), 'utf8'), beforeRecords);
  assert.equal(f.state.holds.length, 0); assert.equal(f.state.events.length, 0);
});

test('restore handles added, deleted, binary and spaced paths and preserves an undo snapshot', async t => {
  const f = fixture(t); f.init();
  fs.writeFileSync(path.join(f.repo, 'space name.bin'), Buffer.from([0, 255, 13, 10, 128]));
  const saved = await f.api.takeSnapshot(f.repo, { sessionId: 'child' });
  const head = f.run('rev-parse', 'HEAD'); const index = f.run('write-tree');
  fs.rmSync(path.join(f.repo, 'tracked.txt'));
  fs.writeFileSync(path.join(f.repo, 'space name.bin'), Buffer.from([1, 2, 0]));
  fs.writeFileSync(path.join(f.repo, 'added.txt'), 'added');
  const result = await f.api.restoreSnapshot(saved.id, false);
  assert.equal(result.ok, true); assert.equal(result.restored, 2); assert.equal(result.deleted, 1);
  assert.deepEqual(result.errors, []); assert.equal(result.total, 3);
  assert.equal(fs.readFileSync(path.join(f.repo, 'tracked.txt'), 'utf8'), 'committed\n');
  assert.deepEqual(fs.readFileSync(path.join(f.repo, 'space name.bin')), Buffer.from([0, 255, 13, 10, 128]));
  assert.equal(fs.existsSync(path.join(f.repo, 'added.txt')), false);
  assert.equal(f.run('rev-parse', 'HEAD'), head); assert.equal(f.run('write-tree'), index);
  assert.equal(f.state.holds[0].root, 'parent'); assert.equal(f.state.releases, 1);
  assert.equal(f.state.events[0].type, 'snapshot.restored'); assert.equal(f.state.events[0].data.undo, result.undo);
  assert.ok(f.api.list().find(s => s.id === saved.id).restoredAt);
  const undo = await f.api.restoreSnapshot(result.undo, false);
  assert.equal(undo.ok, true);
  assert.equal(fs.existsSync(path.join(f.repo, 'tracked.txt')), false);
  assert.deepEqual(fs.readFileSync(path.join(f.repo, 'space name.bin')), Buffer.from([1, 2, 0]));
  assert.equal(fs.readFileSync(path.join(f.repo, 'added.txt'), 'utf8'), 'added');
});

test('active jobs are checked at each restore and failed restores always release their hold', async t => {
  const f = fixture(t); f.init();
  const saved = await f.api.takeSnapshot(f.repo, { root: 'child' });
  // Git expands Windows 8.3 temp aliases; use its recorded root for the busy-job fixture.
  f.state.jobs = [{ cwd: path.join(saved.repo, 'nested') }];
  const result = await f.api.restoreSnapshot(saved.id, false);
  assert.match(result.error, /작업이 진행 중/);
  assert.equal(f.state.releases, 1); assert.equal(f.state.holds[0].root, 'parent');
  f.state.jobs = [];
  assert.equal((await f.api.restoreSnapshot(saved.id, false)).ok, true);
  assert.equal(f.state.releases, 2);
  assert.match((await f.api.restoreSnapshot('missing', false)).error, /스냅샷이 없습니다/);
  assert.equal(f.state.holds[2].root, null); assert.equal(f.state.releases, 3);
});

test('an unexpected Git exception during restore releases the restart hold', async t => {
  const f = fixture(t); f.init();
  const saved = await f.api.takeSnapshot(f.repo, { root: 'child' });
  const throwing = createSnapshots({ ...f.deps, git: async () => { throw new Error('injected failure'); } });
  await assert.rejects(throwing.restoreSnapshot(saved.id, false), /injected failure/);
  assert.equal(f.state.releases, 1); assert.equal(f.state.holds[0].root, 'parent');
});

test('missing folders and nonrepositories return explanatory skips without records', async t => {
  const f = fixture(t);
  assert.match((await f.api.takeSnapshot(path.join(f.base, 'missing'), {})).skipped, /폴더가 없습니다/);
  assert.match((await f.api.takeSnapshot(f.repo, {})).skipped, /git 저장소가 아닙니다/);
  assert.deepEqual(f.api.list(), []);
});

test('failed add, tree and commit creation remove the temporary index and leave the ledger empty', async t => {
  const f = fixture(t);
  for (const command of ['add', 'write-tree', 'commit-tree']) {
    let indexFile;
    const api = createSnapshots({ ...f.deps, git: async (args, opts) => {
      if (opts.env && opts.env.GIT_INDEX_FILE) { indexFile = opts.env.GIT_INDEX_FILE; fs.writeFileSync(indexFile, 'temporary index'); }
      if (gitCmd(args) === command) return fail('injected ' + command);
      if (gitCmd(args) === 'rev-parse') return args.includes('--show-toplevel') ? ok(f.repo) : fail('no HEAD');
      return ok('tree');
    } });
    const result = await api.takeSnapshot(f.repo, {});
    assert.ok(result.skipped.includes(command), result.skipped);
    assert.equal(fs.existsSync(indexFile), false); assert.deepEqual(api.list(), []);
  }
});

test('pruning drops only old refs and later list/save operations see the replacement state', async t => {
  const f = fixture(t); f.init();
  const old = await f.api.takeSnapshot(f.repo, { text: 'old' });
  fs.writeFileSync(path.join(f.repo, 'tracked.txt'), 'fresh');
  const fresh = await f.api.takeSnapshot(f.repo, { text: 'fresh' });
  old.ts = new Date(Date.now() - 46 * 86400000).toISOString();
  fresh.ts = new Date(Date.now() - 44 * 86400000).toISOString();
  f.api.saveSnapshots();
  await f.api.pruneSnapshots();
  assert.deepEqual(f.api.list().map(s => s.id), [fresh.id]);
  assert.equal(f.run('for-each-ref', '--format=%(refname)', 'refs/agent-chat'), 'refs/agent-chat/' + fresh.id);
  const reloaded = createSnapshots(f.deps);
  assert.deepEqual(reloaded.list().map(s => s.id), [fresh.id]);
  reloaded.list()[0].sessionId = 'finished-session'; reloaded.saveSnapshots();
  assert.equal(createSnapshots(f.deps).list()[0].sessionId, 'finished-session');
});

test('persistence retains the last 2000 records and separate factories do not share state', t => {
  const f = fixture(t, Array.from({ length: 2002 }, (_, i) => ({ id: 's' + i })));
  f.api.saveSnapshots();
  const stored = JSON.parse(fs.readFileSync(path.join(f.stateDir, 'snapshots.json')));
  assert.equal(stored.length, 2000); assert.equal(stored[0].id, 's2'); assert.equal(stored.at(-1).id, 's2001');
  assert.equal(f.api.list().length, 2002);
  const second = fixture(t);
  assert.deepEqual(second.api.list(), []);
});

test('failed diff is reported before any file writes and releases the restore hold', async t => {
  const f = fixture(t); f.init();
  const saved = await f.api.takeSnapshot(f.repo, {});
  fs.writeFileSync(path.join(f.repo, 'tracked.txt'), 'changed');
  const api = createSnapshots({ ...f.deps, git: async (args, opts) => gitCmd(args) === 'diff' ? fail('injected diff') : f.deps.git(args, opts) });
  assert.match((await api.restoreSnapshot(saved.id, false)).error, /injected diff/);
  assert.equal(fs.readFileSync(path.join(f.repo, 'tracked.txt'), 'utf8'), 'changed');
  assert.equal(f.state.releases, 1); assert.equal(f.state.events.length, 0);
});
