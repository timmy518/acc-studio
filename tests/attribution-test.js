'use strict';
// Turn attribution (records-by-conversation ①): a turn's version and its auto-push commit hold only the files
// that turn wrote. Token-free: no model calls, git pushes go to a local bare remote.
delete process.env.AGENTCHAT_DISABLE_AUTO_PUSH;
delete process.env.NAS_CATALOG_DIR; // keep the catalog registry inside the temp state folder
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { WorkVersions } = require('../src/versions/work-versions');

const wait = ms => new Promise(r => setTimeout(r, ms));
const gitIn = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function fixture(t, { autoPush = true } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'attr-'));
  const area = path.join(tmp, 'projects'), proj = path.join(area, 'demo'), bare = path.join(tmp, 'remote.git');
  fs.mkdirSync(proj, { recursive: true });
  for (const f of ['a.txt', 'b.txt', 'gone.txt']) fs.writeFileSync(path.join(proj, f), 'start ' + f + '\n');
  gitIn(proj, 'init', '-b', 'main'); gitIn(proj, 'config', 'user.name', 'Tester'); gitIn(proj, 'config', 'user.email', 'tester@localhost');
  gitIn(proj, 'add', '-A'); gitIn(proj, 'commit', '-m', 'initial');
  execFileSync('git', ['init', '--bare', '-b', 'main', bare], { windowsHide: true, stdio: 'pipe' });
  const v = new WorkVersions(path.join(tmp, 'state'), area);
  const pid = 'attr-proj';
  v.registerProject({ projectId: pid, folder: proj, name: 'attr-demo', githubRepo: bare, autoPush, trackMode: 'full' });
  t.after(async () => {
    await wait(30);
    if (v.db.isOpen) v.db.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  });
  const real = fs.realpathSync(proj);
  const write = (f, text) => fs.writeFileSync(path.join(real, f), text);
  const pushes = () => v.studio.catalog.autoPushStatus(v, pid).recent;
  const waitPushes = async n => { for (let i = 0; i < 100 && pushes().length < n; i++) await wait(30); return pushes(); };
  const remoteFiles = (ref = 'main') => gitIn(bare, 'diff-tree', '--no-commit-id', '--name-only', '-r', '--root', ref).split(/\r?\n/).filter(Boolean).sort();
  const remoteMsg = (ref = 'main') => gitIn(bare, 'log', '-1', '--format=%s', ref);
  return { tmp, proj: real, bare, v, pid, write, pushes, waitPushes, remoteFiles, remoteMsg };
}
const job = (id, agent, cwd, root) => ({ id, agent, cwd, root, text: 'request ' + id, editedPaths: [] });
const commit = (fx, j) => fx.v.commitWatchedChanges(j.base, j, {}, {}, 'prompt', { ok: true, answer: 'done' });
// a tool edit the tool reported as successful: pre-edit capture, the write, then the confirmed claim (as live-view does)
const confirmedEdit = (fx, j, file, write) => { fx.v.captureBeforeEdit(j, file); write(); fx.v.watchClaim(j, file); j.editedPaths.push(file); };
const unattributed = fx => fx.v.db.prepare('SELECT * FROM unattributed_changes ORDER BY first_seen, file').all();
const SHARED = 'auto-push shared · 출처 불명 · turns ';

test('(a) two overlapping turns in one folder each record and commit only their own file', async t => {
  const fx = fixture(t);
  const A = job('job-A', 'claude', fx.proj, 'convAAAA-1111'), B = job('job-B', 'codex', fx.proj, 'convBBBB-2222');
  A.base = fx.v.captureRegisteredBaselines(null, A);
  B.base = fx.v.captureRegisteredBaselines(null, B);
  assert.equal(A.base.length, 1);
  fx.v.captureBeforeEdit(A, 'a.txt'); fx.write('a.txt', 'A edit\n'); A.editedPaths.push('a.txt'); // claimed at the turn's end
  confirmedEdit(fx, B, path.join(fx.proj, 'b.txt'), () => fx.write('b.txt', 'B edit\n'));
  confirmedEdit(fx, B, 'gone.txt', () => fs.rmSync(path.join(fx.proj, 'gone.txt'))); // a deletion B makes
  fx.write('half.txt', 'nobody claimed me\n'); // e.g. an overlapping shell write: unknown for both
  const recA = commit(fx, A);
  assert.equal(recA.length, 1);
  assert.deepEqual(recA[0].changedFiles, ['a.txt']);
  const runA = fx.v.record(recA[0].version);
  assert.equal(runA.initial.attribution, 2);
  assert.deepEqual(runA.final.foreign.map(f => [f.file, f.jobId, f.conv]).sort(), [['b.txt', 'job-B', 'convBBBB-2222'], ['gone.txt', 'job-B', 'convBBBB-2222']]);
  assert.deepEqual(runA.final.unknown.map(f => f.file), ['half.txt']);
  assert.deepEqual(unattributed(fx).map(r => [r.file, r.settled_at]), [['half.txt', null]], 'B still runs: kept, not settled');
  let log = await fx.waitPushes(1);
  assert.equal(log[0].ok, 1, log[0].error || ''); assert.equal(log[0].pushed, 1);
  assert.deepEqual(fx.remoteFiles(), ['.agentchat-project.json', 'a.txt']);
  assert.equal(fx.remoteMsg(), `auto-push turn ${recA[0].version.slice(0, 8)} · conv convAAAA · claude`);

  const recB = commit(fx, B);
  assert.deepEqual(recB[0].changedFiles, ['b.txt', 'gone.txt']);
  const runB = fx.v.record(recB[0].version);
  assert.deepEqual(runB.final.foreign.map(f => [f.file, f.jobId, f.runId]), [['a.txt', 'job-A', recA[0].version]]);
  log = await fx.waitPushes(3);
  assert.ok(log.every(l => l.ok === 1), log.map(l => l.error).join(' | '));
  assert.deepEqual(fx.remoteFiles('main~1'), ['b.txt', 'gone.txt']);
  assert.equal(gitIn(fx.bare, 'ls-tree', '--name-only', 'main~1').split(/\r?\n/).includes('gone.txt'), false, 'deletion committed');
  // after the last overlapping turn ends, the unclaimed file goes into one shared commit of its own
  assert.deepEqual(fx.remoteFiles(), ['half.txt']);
  assert.equal(fx.remoteMsg(), SHARED + recA[0].version.slice(0, 8) + ',' + recB[0].version.slice(0, 8));
  // A's auto-push wrote .agentchat-project.json while B ran, so B lists it as unknown too; it already matches HEAD,
  // so it is settled without a commit
  const all = unattributed(fx);
  assert.deepEqual(all.filter(r => r.file === '.agentchat-project.json').map(r => [!!r.settled_at, r.commit_sha]), [[true, null]]);
  const rows = all.filter(r => r.file !== '.agentchat-project.json');
  assert.equal(rows.length, 1, JSON.stringify(all)); assert.ok(rows[0].settled_at);
  assert.equal(rows[0].commit_sha, gitIn(fx.bare, 'rev-parse', 'main'));
  assert.deepEqual(JSON.parse(rows[0].jobs_json), ['job-A', 'job-B']);
  assert.deepEqual(JSON.parse(rows[0].convs_json), ['convAAAA-1111', 'convBBBB-2222']);
  assert.equal(gitIn(fx.proj, 'status', '--porcelain'), '');
});

test('(b) a read-only turn overlapping an editing turn records nothing and commits nothing', async t => {
  const fx = fixture(t);
  const E = job('job-E', 'claude', fx.proj, 'convEEEE'), R = job('job-R', 'codex', fx.proj, 'convRRRR');
  const runE = fx.v.begin(E, {}, {}, 'edit');
  R.base = fx.v.captureRegisteredBaselines(null, R);
  fx.write('e.txt', 'E new\n');
  fx.v.event(runE, 'file.edited', { path: 'e.txt' });
  assert.deepEqual(commit(fx, R), []);
  await wait(150);
  assert.equal(fx.pushes().length, 0, 'read-only turn must not auto-push');
  fx.v.finish(runE, E, { ok: true, answer: 'done' });
  const rec = fx.v.record(runE);
  assert.deepEqual(rec.final.changes.map(c => c.file), ['e.txt']);
  assert.equal(rec.final.attribution, 2);
  const log = await fx.waitPushes(1);
  assert.equal(log.length, 1); assert.equal(log[0].run_id, runE); assert.equal(log[0].ok, 1, log[0].error || '');
  assert.ok(fx.remoteFiles().includes('e.txt'));
});

test('(c) a lone turn owns a file written without a claim (shell)', async t => {
  const fx = fixture(t);
  const S = job('job-S', 'codex', fx.proj, 'convSSSS');
  S.base = fx.v.captureRegisteredBaselines(null, S);
  fx.write('s.txt', 'shell wrote this\n');
  const rec = commit(fx, S);
  assert.deepEqual(rec[0].changedFiles, ['s.txt']);
  await fx.waitPushes(1);
  assert.deepEqual(fx.remoteFiles(), ['.agentchat-project.json', 's.txt']);
});

test('(d) an unclaimed write during overlapping turns is unknown, never a turn\'s own, and committed as shared once both end', async t => {
  const fx = fixture(t);
  const S = job('job-S2', 'codex', fx.proj, 'convS2S2'), T = job('job-T', 'claude', fx.proj, 'convTTTT');
  S.base = fx.v.captureRegisteredBaselines(null, S);
  T.base = fx.v.captureRegisteredBaselines(null, T);
  fx.write('s.txt', 'shell wrote this\n');
  confirmedEdit(fx, T, 't.txt', () => fx.write('t.txt', 'T\n'));
  assert.deepEqual(commit(fx, S), [], 'S has no own file');
  const recT = commit(fx, T);
  assert.deepEqual(recT[0].changedFiles, ['t.txt']);
  assert.deepEqual(fx.v.record(recT[0].version).final.unknown, [{ file: 's.txt', change: 'added' }]);
  const log = await fx.waitPushes(2);
  assert.equal(log.length, 2);
  assert.deepEqual(fx.remoteFiles('main~1'), ['.agentchat-project.json', 't.txt']);
  assert.deepEqual(fx.remoteFiles(), ['s.txt']);
  assert.equal(fx.remoteMsg(), SHARED + 'job-S2,' + recT[0].version.slice(0, 8)); // S made no run: named by its job
});

test('(g) unattributed changes: nothing committed while either turn runs, one shared commit after the last ends', async t => {
  const fx = fixture(t);
  const cat = fx.v.studio.catalog;
  cat.syncGitRemote(fx.pid, { folder: fx.proj, githubRepo: fx.bare, paths: ['a.txt'] }); // link file committed up front, as auto-push writes it
  const remoteHead = () => gitIn(fx.bare, 'rev-parse', 'main');
  const before = remoteHead();
  const A = job('job-GA', 'claude', fx.proj, 'convGA'), B = job('job-GB', 'codex', fx.proj, 'convGB');
  A.base = fx.v.captureRegisteredBaselines(null, A);
  B.base = fx.v.captureRegisteredBaselines(null, B);
  fx.write('u.txt', 'unclaimed shell write\n');
  fx.write('a.txt', 'also unclaimed, a tracked file\n');
  assert.deepEqual(commit(fx, A), []);
  await wait(150);
  assert.equal(fx.pushes().length, 0, 'B still runs: no commit');
  assert.equal(remoteHead(), before);
  assert.deepEqual(unattributed(fx).map(r => [r.file, r.settled_at]), [['a.txt', null], ['u.txt', null]]);
  assert.deepEqual(commit(fx, B), []);
  const log = await fx.waitPushes(1);
  await wait(50);
  assert.equal(fx.pushes().length, 1, 'exactly one shared commit');
  assert.equal(log[0].ok, 1, log[0].error || '');
  assert.deepEqual(fx.remoteFiles(), ['a.txt', 'u.txt']);
  assert.equal(gitIn(fx.bare, 'rev-parse', 'main~1'), before);
  assert.equal(fx.remoteMsg(), SHARED + 'job-GA,job-GB');
  const rows = unattributed(fx);
  assert.equal(rows.length, 2, 'idempotent per folder+file while unsettled');
  for (const r of rows) { assert.ok(r.settled_at); assert.equal(r.commit_sha, remoteHead()); assert.deepEqual(JSON.parse(r.jobs_json), ['job-GA', 'job-GB']); }
  // a later turn ending with nothing open settles nothing new and commits nothing
  const C = job('job-GC', 'codex', fx.proj, 'convGC');
  C.base = fx.v.captureRegisteredBaselines(null, C);
  assert.deepEqual(commit(fx, C), []);
  await wait(100);
  assert.equal(fx.pushes().length, 1);
});

test('(g2) an unattributed change already back to HEAD, or in a project without auto-push, is settled without a commit', async t => {
  for (const autoPush of [true, false]) {
    const fx = fixture(t, { autoPush });
    const A = job('job-RA', 'claude', fx.proj, 'convRA'), B = job('job-RB', 'codex', fx.proj, 'convRB');
    A.base = fx.v.captureRegisteredBaselines(null, A);
    B.base = fx.v.captureRegisteredBaselines(null, B);
    fx.write(autoPush ? 'a.txt' : 'n.txt', 'unclaimed\n');
    const recA = commit(fx, A);
    if (autoPush) fx.write('a.txt', 'start a.txt\n'); // reverted before the last turn ends
    const recB = commit(fx, B);
    await wait(150);
    const rows = unattributed(fx);
    assert.equal(rows.length, 1, JSON.stringify({ autoPush, recA, recB, base: A.base[0]?.base?.files, w: [...fx.v.watch.keys()], r: [...fx.v.recentWatch.keys()] }));
    assert.ok(rows[0].settled_at); assert.equal(rows[0].commit_sha, null);
    assert.equal(fx.pushes().length, 0);
  }
});

test('(h) a claim made before this turn started is part of its baseline: a later shell rewrite is this turn\'s own', async t => {
  const fx = fixture(t, { autoPush: false });
  const T0 = Date.now();
  const B = { ...job('job-HB', 'codex', fx.proj, 'convHB'), startedAt: new Date(T0 - 50000).toISOString() };
  B.base = fx.v.captureRegisteredBaselines(null, B);
  fx.write('x.js', 'B wrote\n'); fx.v.watchClaim(B, 'x.js', T0 - 40000); // B claims x.js at "2000"
  const A = { ...job('job-HA', 'claude', fx.proj, 'convHA'), startedAt: new Date(T0 - 30000).toISOString() }; // A starts at "3000"
  A.base = fx.v.captureRegisteredBaselines(null, A);
  fx.v.watchEnd(B); fx.v._watchOf(B).endedAt = T0 - 20000; // B ends at "4000"
  fx.write('x.js', 'A rewrote by shell\n');
  const recA = commit(fx, A);
  assert.equal(recA.length, 1);
  assert.deepEqual(recA[0].changedFiles, ['x.js']);
  const run = fx.v.record(recA[0].version);
  assert.deepEqual(run.final.foreign, []); assert.deepEqual(run.final.unknown, []);
  // the same claim made after A started does make it B's
  const A2 = { ...job('job-HA2', 'claude', fx.proj, 'convHA2') };
  A2.base = fx.v.captureRegisteredBaselines(null, A2);
  const B2 = job('job-HB2', 'codex', fx.proj, 'convHB2');
  B2.base = fx.v.captureRegisteredBaselines(null, B2);
  fx.write('x.js', 'B2 edit\n'); fx.v.watchClaim(B2, 'x.js');
  assert.deepEqual(commit(fx, A2), []);
});

test('(i) a denied edit claims nothing: a concurrent shell change never becomes the denied turn\'s own', async t => {
  const fx = fixture(t);
  const A = job('job-IA', 'claude', fx.proj, 'convIA'), B = job('job-IB', 'codex', fx.proj, 'convIB');
  A.base = fx.v.captureRegisteredBaselines(null, A);
  B.base = fx.v.captureRegisteredBaselines(null, B);
  fx.v.captureBeforeEdit(B, 'y.js'); // B's tool targets y.js, the edit is denied: no write, no confirmation
  assert.equal(fx.v._watchOf(B).claims.size, 0, 'pre-edit capture does not claim');
  fx.write('y.js', 'A wrote by shell\n'); // concurrent A
  assert.deepEqual(commit(fx, B), [], 'not B\'s own');
  assert.deepEqual(unattributed(fx).map(r => r.file), ['y.js']);
  assert.deepEqual(commit(fx, A), [], 'A cannot prove it either: unknown');
  const log = await fx.waitPushes(1);
  assert.deepEqual(fx.remoteFiles(), ['.agentchat-project.json', 'y.js']);
  assert.equal(log[0].run_id, null);
  assert.equal(fx.remoteMsg(), SHARED + 'job-IB,job-IA');
});

test('(j) win32: a path reported in another case commits the file under git\'s and the disk\'s casing', { skip: process.platform !== 'win32' }, t => {
  const fx = fixture(t, { autoPush: false });
  const cat = fx.v.studio.catalog;
  cat.syncGitRemote(fx.pid, { folder: fx.proj, remoteUrl: fx.bare, paths: ['a.txt'] });
  fs.mkdirSync(path.join(fx.proj, 'src')); fx.write('src/a.js', 'one\n');
  gitIn(fx.proj, 'add', 'src/a.js'); gitIn(fx.proj, 'commit', '-m', 'add src/a.js');
  fx.write('src/a.js', 'two\n');
  fs.mkdirSync(path.join(fx.proj, 'New')); fx.write('New/B.js', 'new\n');
  const res = cat.syncGitRemote(fx.pid, { folder: fx.proj, remoteUrl: fx.bare, paths: ['Src/a.js', 'new/b.js'] });
  assert.equal(res.committed, true);
  assert.deepEqual(fx.remoteFiles(), ['New/B.js', 'src/a.js']);
  assert.equal(gitIn(fx.bare, 'show', 'main:src/a.js'), 'two');
  assert.equal(gitIn(fx.proj, 'status', '--porcelain'), '');
});

test('(e) sync leaves .agentchat-project.json alone and makes no commit when nothing changed', t => {
  const fx = fixture(t, { autoPush: false });
  const cat = fx.v.studio.catalog;
  fx.write('x.txt', 'x\n');
  const first = cat.syncGitRemote(fx.pid, { folder: fx.proj, remoteUrl: fx.bare, paths: ['x.txt'] });
  assert.equal(first.committed, true);
  const link = path.join(fx.proj, '.agentchat-project.json');
  const before = fs.readFileSync(link, 'utf8'), mtime = fs.statSync(link).mtimeMs;
  const head = gitIn(fx.proj, 'rev-parse', 'HEAD');
  const again = cat.syncGitRemote(fx.pid, { folder: fx.proj, remoteUrl: fx.bare, paths: [] });
  assert.equal(again.committed, false);
  const whole = cat.syncGitRemote(fx.pid, { folder: fx.proj, remoteUrl: fx.bare }); // manual whole-tree sync
  assert.equal(whole.committed, false);
  assert.equal(fs.readFileSync(link, 'utf8'), before);
  assert.equal(fs.statSync(link).mtimeMs, mtime);
  assert.equal(gitIn(fx.proj, 'rev-parse', 'HEAD'), head);
  assert.equal(gitIn(fx.proj, 'status', '--porcelain'), '');
});

test('(f) the auto-push commit holds only the given paths, even with other staged and unstaged edits', t => {
  const fx = fixture(t, { autoPush: false });
  const cat = fx.v.studio.catalog;
  cat.syncGitRemote(fx.pid, { folder: fx.proj, remoteUrl: fx.bare, paths: ['a.txt'] }); // creates the link file commit
  fx.write('a.txt', 'mine\n');
  fx.write('b.txt', 'someone else, unstaged\n');
  fx.write('staged.txt', 'someone else, staged\n'); gitIn(fx.proj, 'add', 'staged.txt');
  fx.write('new [1].txt', 'mine, new, glob chars\n');
  fs.rmSync(path.join(fx.proj, 'gone.txt'));
  fx.write('missing-never-existed.txt', ''); fs.rmSync(path.join(fx.proj, 'missing-never-existed.txt'));
  const res = cat.syncGitRemote(fx.pid, { folder: fx.proj, remoteUrl: fx.bare, commitMessage: 'auto-push turn 12345678',
    paths: ['a.txt', 'new [1].txt', 'gone.txt', 'missing-never-existed.txt', '../outside.txt'] });
  assert.equal(res.committed, true); assert.equal(res.pushed, true);
  assert.deepEqual(fx.remoteFiles(), ['a.txt', 'gone.txt', 'new [1].txt']);
  const st = gitIn(fx.proj, 'status', '--porcelain');
  assert.match(st, /(^|\n) ?M b\.txt/); assert.match(st, /A  staged\.txt/);
  // a long path list goes through stdin, not the command line
  const many = Array.from({ length: 800 }, (_, i) => `bulk/file-with-a-fairly-long-name-${i}.txt`);
  fs.mkdirSync(path.join(fx.proj, 'bulk'));
  for (const f of many) fx.write(f, f);
  const bulk = cat.syncGitRemote(fx.pid, { folder: fx.proj, remoteUrl: fx.bare, paths: many });
  assert.equal(bulk.committed, true);
  assert.equal(fx.remoteFiles().length, many.length);
  assert.match(gitIn(fx.proj, 'status', '--porcelain'), /A  staged\.txt/);
});

test('by default a turn scoped to project P still watches a registered folder outside P', t => {
  const fx = fixture(t, { autoPush: false });
  delete process.env.WORK_SCOPE_BASELINES;
  const other = path.join(fx.tmp, 'projects', 'other');
  fs.mkdirSync(other); fs.writeFileSync(path.join(other, 'o.txt'), 'o');
  fx.v.registerProject({ projectId: 'other-proj', folder: other, name: 'other', trackMode: 'full' });
  const J = { ...job('jd', 'codex', fx.proj), projectFolders: [fx.proj] };
  assert.deepEqual(fx.v.captureRegisteredBaselines(null, J).map(b => b.project_id).sort(), ['attr-proj', 'other-proj']);
  // so an unclaimed write there by this out-of-project turn, while another turn runs, is unknown rather than the other's own
  const K = job('jk', 'claude', other);
  K.base = fx.v.captureRegisteredBaselines(null, K);
  fs.writeFileSync(path.join(other, 'shell.txt'), 'by J\n');
  const recK = commit(fx, K);
  assert.deepEqual(recK, []);
  assert.deepEqual(unattributed(fx).map(r => r.file), ['shell.txt']);
});

test('captureRegisteredBaselines honours job.projectFolders with WORK_SCOPE_BASELINES=1', t => {
  process.env.WORK_SCOPE_BASELINES = '1';
  t.after(() => { delete process.env.WORK_SCOPE_BASELINES; });
  const fx = fixture(t, { autoPush: false });
  const other = path.join(fx.tmp, 'projects', 'other');
  fs.mkdirSync(other); fs.writeFileSync(path.join(other, 'o.txt'), 'o');
  fx.v.registerProject({ projectId: 'other-proj', folder: other, name: 'other', trackMode: 'full' });
  assert.equal(fx.v.captureRegisteredBaselines(null, job('j1', 'codex', fx.proj)).length, 2);
  const scoped = fx.v.captureRegisteredBaselines(null, { ...job('j2', 'codex', fx.proj), projectFolders: [process.platform === 'win32' ? fx.proj.toUpperCase() : fx.proj] }); // win32: case-insensitive
  assert.deepEqual(scoped.map(b => b.project_id), ['attr-proj']);
  const parent = fx.v.captureRegisteredBaselines(null, { ...job('j3', 'codex', fx.proj), projectFolders: [path.join(fx.tmp, 'projects')] });
  assert.equal(parent.length, 2);
  assert.equal(fx.v.captureRegisteredBaselines(null, { ...job('j4', 'codex', fx.proj), projectFolders: [] }).length, 2);
});

// Date.now() can stay on the same millisecond across two baselines, an edit and a finish.
// Freeze it deliberately. A time-based sleep could hide this bug, especially on Windows.
function sameTick(t) {
  const fx = fixture(t, { autoPush: false });
  const at = Date.now();
  t.mock.method(Date, 'now', () => at);
  const A = job('tick-A', 'claude', fx.proj, 'conv-A'), B = job('tick-B', 'codex', fx.proj, 'conv-B');
  const begin = j => fx.v.watchBegin(j, [fx.proj]);
  const end = j => fx.v.watchEnd(j, { settle: false });
  const edit = (j, time) => fx.v.watchClaim(j, 'a.txt', time);
  const inspect = j => fx.v.attribute(j, fx.proj, [{ file: 'a.txt', change: 'modify' }]);
  return { fx, at, A, B, begin, end, edit, inspect };
}

test('same millisecond: both overlapping turns leave an unclaimed change unattributed', t => {
  const { fx, A, B, begin, end, inspect } = sameTick(t);
  begin(A); begin(B);
  fx.write('a.txt', 'no claim\n');
  assert.equal(inspect(A).unknown.length, 1);
  end(A);
  assert.equal(inspect(A).unknown.length, 1);
  end(B);
  assert.equal(inspect(B).unknown.length, 1);
  assert.equal(inspect(A).own.length, 0);
});

test('same millisecond: a later confirmed edit belongs to the overlapping editor', t => {
  const { fx, A, B, begin, end, edit, inspect } = sameTick(t);
  begin(A); begin(B);
  fx.write('a.txt', 'owned by B\n');
  edit(B); end(B); end(A);
  assert.deepEqual(inspect(A).foreign.map(x => x.jobId), [B.id]);
  assert.equal(inspect(B).own.length, 1);
});

test('same millisecond: two consecutive turns do not overlap, even with claims', t => {
  const { A, B, begin, end, edit, inspect } = sameTick(t);
  begin(A); edit(A); end(A);
  begin(B);
  assert.deepEqual(inspect(B).related, []);
  assert.equal(inspect(B).own.length, 1);
  edit(B); end(B);
  assert.deepEqual(inspect(A).related, []);
  assert.deepEqual(inspect(B).related, []);
});

test('same millisecond: an earlier claim is in the baseline until the editor confirms a new edit', t => {
  const { at, A, B, begin, end, edit, inspect } = sameTick(t);
  begin(B); edit(B); begin(A);
  assert.equal(inspect(A).unknown.length, 1);
  edit(B, at - 100); // a late report with an older timestamp cannot supersede the first edit
  assert.equal(inspect(A).foreign.length, 0);
  edit(B);
  assert.deepEqual(inspect(A).foreign.map(x => x.jobId), [B.id]);
  B.editedPaths.push('a.txt');
  end(B); end(A);
  assert.deepEqual(inspect(A).foreign.map(x => x.jobId), [B.id]);
});

test('same millisecond: the end-of-turn file list does not re-date an earlier claim', t => {
  const { A, B, begin, end, edit, inspect } = sameTick(t);
  begin(B); edit(B); begin(A);
  B.editedPaths.push('a.txt');
  end(B); end(A);
  assert.equal(inspect(A).related.length, 1);
  assert.equal(inspect(A).unknown.length, 1);
  assert.equal(inspect(A).foreign.length, 0);
});
