'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const crypto = require('node:crypto');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createReleaseUpdate, newer } = require('../src/server/release-update');
const { prepareRelease, manifest, gitRunner } = require('../src/server/release-files');
const { createLiveReload } = require('../src/server/live-reload');
const { PAGE_FILES } = require('../src/server/page-assets');
const i18n = require('../src/server/i18n');

const api = 'https://api.github.com/repos/timmy518/acc-studio';
const release = { draft: false, prerelease: false, id: 42, tag_name: 'v1.10.0', body: 'What changed' };
const sha = 'a'.repeat(40);
const old = 'b'.repeat(40);
const confirm = { id: 42, version: '1.10.0', sha };
const response = (body, status = 200, headers) => new Response(body === null ? null :
  typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body), { status, headers });

test('only strictly newer stable releases, including numeric minor and patch comparisons', () => {
  for (const next of ['1.10.0', '1.9.20', '2.0.0']) assert.equal(newer(next, '1.9.19'), true);
  for (const next of ['1.9.19', '1.9.2', '0.99.1', '2.0', '2.0.0-beta', '2.0.0+sha', '2.00.0', '1.9999999999.1', '../v2']) {
    assert.equal(newer(next, '1.9.19'), false, next);
  }
});

function checker(request, extras) {
  let now = 1000, version = '1.9.19';
  const live = { status: () => ({ version }), installRelease: prepare => prepare() };
  const service = createReleaseUpdate({ enabled: true, live, request, clock: () => now, ...extras });
  return { ...service, tick: ms => now += ms, set: v => version = v };
}
test('multiple windows share one hourly check and an ETag, manual checks have a cooldown', async () => {
  const seen = [];
  const c = checker(async (url, opts) => {
    seen.push(url);
    assert.equal(opts.redirect, 'error');
    assert.equal(opts.headers.Authorization, undefined);
    if (url === api + '/commits/v1.10.0') return response(sha);
    assert.equal(url, api + '/releases/latest');
    if (opts.headers['If-None-Match'] === '"abc"') return response(null, 304);
    return response(release, 200, { etag: '"abc"' });
  });
  const results = await Promise.all(Array.from({ length: 8 }, () => c.check()));
  assert.ok(results.every(r => r.release?.sha === sha && r.release.notes === release.body));
  c.tick(59000); await c.check(true);
  assert.equal(seen.length, 2);
  c.tick(1000); assert.equal((await c.check(true)).release.version, '1.10.0');
  c.tick(3599999); await c.check();
  assert.equal(seen.length, 3);
  c.tick(1); await c.check();
  assert.equal(seen.length, 4);
  c.set('1.10.0');
  assert.equal((await c.check()).release, null);
});
test('disabled, offline, rate-limited, empty and pre-release feeds never prompt or install', async () => {
  let calls = 0;
  const disabled = checker(() => { calls++; }, { enabled: false });
  assert.equal((await disabled.check(true)).enabled, false);
  const desktop = checker(() => { calls++; }, { desktop: true, enabled: true });
  const info = await desktop.check(true);
  assert.equal(info.enabled, false);
  assert.equal(info.desktop, true);
  assert.equal((await desktop.install({})).status, 409);
  assert.equal((await disabled.install(confirm)).status, 409);
  assert.equal(calls, 0);
  for (const res of [() => response({}, 404), () => response({ ...release, draft: true }),
    () => response({ ...release, prerelease: true }), () => response({ ...release, tag_name: 'v1.9.18' }),
    () => response({ ...release, tag_name: 'v1.10.0/../../main' })]) {
    const c = checker(async () => res());
    assert.equal((await c.check()).release, null);
    assert.equal((await c.install(confirm)).status, 409);
  }
  const c = checker(async () => {
    calls++;
    if (calls === 1) return response({}, 429, { 'retry-after': '3600' });
    if (calls === 2) throw Error('Offline');
    return response('x'.repeat(512 * 1024 + 1));
  });
  assert.equal((await c.check()).ok, false);
  c.tick(360000); await c.check(true);
  assert.equal(calls, 1);
  c.tick(3600000); assert.equal((await c.check()).ok, false);
  c.tick(600001); assert.equal((await c.check()).ok, false);
  assert.equal(calls, 3);
});

test('a confirmation pins release ID, version, notes and commit even if the tag moves', async () => {
  for (const field of ['sha', 'body', 'id']) {
    let item = release, commit = sha, prepared = false;
    const c = checker(async url => response(url.endsWith('/latest') ? item : commit),
      { prepare: async () => { prepared = true; } });
    await c.check();
    for (const bad of [{}, { ...confirm, sha: old }, { ...confirm, id: 7 }, { ...confirm, version: '8.0.0' }]) {
      assert.equal((await c.install(bad)).body.code, 'stale');
    }
    if (field === 'sha') commit = old;
    else item = { ...release, [field]: field === 'body' ? 'Changed notes' : 50 };
    await assert.rejects(async () => c.install(confirm), { code: 'stale' });
    assert.equal(prepared, false);
  }
});

function files(version) {
  const data = {
    'package.json': JSON.stringify({ name: 'acc-studio', version, scripts: { test: version } }),
    'package-lock.json': JSON.stringify({ name: 'acc-studio', version, packages: { '': { version } } }),
    'src/i18n/en.json': '{}', 'src/server/live-view.js': '// host',
    'src/server/turn-end.js': 'module.exports={turnEnd:()=>"' + version + '"};',
  };
  for (const name of PAGE_FILES) data['web/' + name] = name.endsWith('.css') ? 'body{}' : '// page';
  data['web/chat.html'] = '<body data-acc-build="{{ACC_BUILD}}" data-acc-api="1">{{CHAT_TITLE}} <script>void 0</script></body>' + version;
  data['web/i18n/en.json'] = '{}';
  return data;
}
function tree(data) {
  return Object.entries(data).map(([name, bytes]) => {
    const size = Buffer.byteLength(bytes);
    return { type: 'blob', path: name, mode: '100644', size,
      sha: crypto.createHash('sha1').update('blob ' + size + '\0').update(bytes).digest('hex') };
  });
}
function fixture(t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-release-test-'));
  t.after(() => { i18n.reload(); fs.rmSync(root, { force: true, recursive: true }); });
  const put = (name, value) => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, value);
  };
  const read = name => fs.readFileSync(path.join(root, name), 'utf8');
  const current = files('1.9.19'), next = files('1.10.0');
  current['docs/removed.md'] = 'old';
  next['docs/new.md'] = 'new';
  for (const [name, bytes] of Object.entries(current)) put(name, bytes);
  put('handoff/data.txt', 'private');
  let holds = 0;
  const live = createLiveReload({
    APP_ROOT: root, isRestarting: () => false,
    holdWork() { holds++; return () => holds--; },
    buildGeneration(load, assets, _live, first) {
      const { turnEnd } = load('./turn-end');
      const name = first ? () => 'original' : turnEnd;
      return { assets, startJob: name, finishJob: name, handleLine: name, handleRequest: name };
    },
  });
  const calls = [];
  const service = createReleaseUpdate({
    root, live, enabled: true, request: async url => {
      calls.push(url);
      const r = overrides.intercept?.(url);
      if (r) return r;
      if (url === api + '/releases/latest') return response(release);
      if (url === api + '/commits/v1.10.0') return response(sha);
      if (url === api + '/commits/v1.9.19') return response(old);
      for (const [id, dataset] of [[sha, next], [old, current]]) {
        if (url === api + '/git/trees/' + id + '?recursive=1') {
          return response({ sha: id, truncated: false, tree: tree(dataset) });
        }
      }
      const prefix = 'https://raw.githubusercontent.com/timmy518/acc-studio/' + sha + '/';
      if (url.startsWith(prefix) && next[url.slice(prefix.length)]) return response(next[url.slice(prefix.length)]);
      throw Error('Unexpected request ' + url);
    },
  });
  return { root, read, put, live, current, next, service, calls, holds: () => holds };
}

test('archive install downloads a verified diff only after consent and changes only new turns', async t => {
  const f = fixture(t);
  const job = {};
  assert.equal(f.live.startJob(job), 'original');
  const build = f.live.pageBuild();
  const { release: offer } = await f.service.check();
  assert.equal(offer.sha, sha);
  assert.equal(f.calls.length, 2);
  const result = await f.service.install(confirm);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.changed, true);
  assert.notEqual(f.live.pageBuild(), build);
  assert.equal(f.live.handleLine(job, {}), 'original');
  assert.equal(f.live.finishJob(job, {}), 'original');
  assert.equal(f.live.startJob({}), '1.10.0');
  assert.equal(f.holds(), 0);
  assert.equal(f.read('handoff/data.txt'), 'private');
  assert.equal(f.read('docs/new.md'), 'new');
  assert.throws(() => f.read('docs/removed.md'), { code: 'ENOENT' });
  assert.equal((await f.service.check()).release, null);
  assert.equal((await f.service.install(confirm)).status, 409);
  assert.equal((await f.live.inspect()).pending, null);
});
test('a host change stays on disk until an explicit guarded restart', async t => {
  const f = fixture(t);
  f.next['src/server/live-view.js'] = '/* changed */';
  await f.service.check();
  const result = await f.service.install(confirm);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.pending, { action: 'window', version: '1.10.0' });
  assert.deepEqual((await f.live.inspect()).pending, result.body.pending);
  const screen = await f.live.applyWindow();
  assert.equal(screen.body.changed, true);
  assert.deepEqual(screen.body.pending, { action: 'restart', version: '1.10.0' });
  assert.deepEqual((await f.live.inspect()).pending, screen.body.pending);
  assert.match(f.live.windowFor().PAGE, /1\.10\.0/);
  assert.equal(f.live.status().version, '1.9.19');
  assert.equal(f.live.handleRequest(), 'original');
  assert.equal(f.read('package.json'), f.next['package.json']);
});
test('preflight uses the CommonJS grammar for hooks, without executing them', async t => {
  const f = fixture(t);
  f.next['hooks/handoff-agy.js'] = 'throw Error("must not run"); return;';
  await f.service.check();
  assert.equal((await f.service.install(confirm)).status, 200);
  assert.equal(f.read('hooks/handoff-agy.js'), f.next['hooks/handoff-agy.js']);
  const bad = fixture(t);
  bad.next['hooks/handoff-agy.js'] = 'if (';
  await bad.service.check();
  assert.equal((await bad.service.install(confirm)).body.code, 'invalid_release');
  assert.equal(bad.read('package.json'), bad.current['package.json']);
});
test('rejected generation rolls files and additions/deletions back and leaves old code serving', async t => {
  const f = fixture(t);
  f.next['src/server/turn-end.js'] = 'module.exports={}';
  await f.service.check();
  const result = await f.service.install(confirm);
  assert.equal(result.body.code, 'invalid_candidate');
  assert.equal(f.live.handleRequest(), 'original');
  assert.equal(f.holds(), 0);
  for (const [name, bytes] of Object.entries(f.current)) assert.equal(f.read(name), bytes);
  assert.throws(() => f.read('docs/new.md'), { code: 'ENOENT' });
});
test('modified files, untracked collisions, dependencies and corrupt downloads stop before replacement', async t => {
  for (const scenario of ['modified', 'docs', 'runtime', 'dependencies', 'digest', 'version']) {
    const f = fixture(t, { intercept: url => scenario === 'digest' && url.endsWith('turn-end.js') && response('bad') });
    if (scenario === 'modified') f.put('web/chat.html', 'custom');
    if (scenario === 'docs') f.put('docs/new.md', 'local');
    if (scenario === 'runtime') f.put('src/server/live-view.js', 'custom');
    if (scenario === 'dependencies') f.next['package.json'] = f.next['package.json'].replace('"scripts"', '"dependencies"');
    if (scenario === 'version') f.next['package.json'] = f.next['package.json'].replace('1.10.0', '2.0.0');
    await f.service.check();
    const result = await f.service.install(confirm);
    assert.equal(result.body.ok, false, scenario);
    assert.equal(f.live.handleRequest(), 'original');
    assert.equal(f.read('package.json'), f.current['package.json']);
    assert.equal(f.read('docs/removed.md'), 'old');
    if (scenario === 'docs') assert.equal(f.read('docs/new.md'), 'local');
    if (scenario === 'modified') assert.equal(f.read('web/chat.html'), 'custom');
    if (scenario === 'runtime') assert.equal(f.read('src/server/live-view.js'), 'custom');
  }
});
test('the update lock covers network waits, rejects a second apply, and catches intervening edits', async t => {
  let unblock, started;
  const wait = new Promise(r => { unblock = r; });
  const ready = new Promise(r => { started = r; });
  const f = fixture(t, { intercept: url => {
    if (url.endsWith('docs/new.md')) { started(); return wait; }
  } });
  await f.service.check();
  const install = f.service.install(confirm);
  await ready;
  assert.equal(f.holds(), 1);
  assert.equal((await f.live.apply()).body.code, 'busy');
  assert.equal((await f.service.install(confirm)).body.code, 'busy');
  f.put('web/chat.html', 'my work');
  unblock(response('new'));
  assert.equal((await install).body.code, 'modified');
  assert.equal(f.read('web/chat.html'), 'my work');
  assert.equal(f.holds(), 0);
});
test('shared engine sources and generated scanner fit the existing release manifest', () => {
  const data = files('1.0.0');
  for (const name of require('../scripts/shared-engine.json')) {
    data[name] = fs.readFileSync(path.join(__dirname, '..', name));
  }
  const checked = manifest(tree(data));
  assert.ok(checked.has('scripts/chunk/scan.c'));
  assert.ok(checked.has('src/studio/core/chunk-wasm.js'));
  assert.equal(checked.size, Object.keys(data).length);
});

test('tree validation rejects aliases, links, reserved files and traversal', () => {
  const entries = tree(files('1.0.0'));
  assert.equal(manifest(entries).size, entries.length);
  for (const path of ['../app', 'access/password.txt', 'handoff/db', 'deploy/data/state', 'src/../access/x', 'src/.git/config',
    'web/dir\\file', 'web/con.txt', 'src/a:b', 'src/trailing.', 'src/test.local.json', 'web/Chat.html']) {
    assert.throws(() => manifest([...entries, { ...entries[0], path }]), { code: 'invalid_release' });
  }
  for (const mode of ['120000','160000','100755']) {
    assert.throws(() => manifest([...entries, { ...entries[0], path: 'web/extra', mode }]), { code: 'invalid_release' });
  }
});

test('a collision midway through archive writes preserves the new edit and reverses earlier replacements', async t => {
  const f = fixture(t);
  const source = {
    resolve: async () => old,
    tree: async id => ({ sha: id, truncated: false, tree: tree(id === old ? f.current : f.next) }),
    file: async (_, name) => Buffer.from(f.next[name]),
  };
  const prepare = () => prepareRelease({ root: f.root, current: '1.9.19', release: confirm, source });
  const result = await f.live.installRelease(async () => {
    const plan = await prepare();
    // A file that did not exist at inspection time appears just before
    // commit. Some runtime files will already be replaced when it is reached.
    f.put('docs/new.md', 'unrelated editor');
    return plan;
  });
  assert.equal(result.body.code, 'modified');
  assert.equal(f.live.status().version, '1.9.19');
  for (const [name, bytes] of Object.entries(f.current)) assert.equal(f.read(name), bytes, name);
  assert.equal(f.read('docs/new.md'), 'unrelated editor');
});

test('a competing edit during rollback stays intact and raises an explicit recovery warning', async t => {
  const f = fixture(t);
  const source = {
    resolve: async () => old,
    tree: async id => ({ sha: id, truncated: false, tree: tree(id === old ? f.current : f.next) }),
    file: async (_, name) => Buffer.from(f.next[name]),
  };
  const result = await f.live.installRelease(async () => {
    const plan = await prepareRelease({ root: f.root, current: '1.9.19', release: confirm, source });
    return { ...plan, verify() {
      f.put('web/chat.html', 'unsaved edit during verification');
      throw Error('test rejection');
    } };
  });
  assert.equal(result.status, 500);
  assert.equal(result.body.code, 'recovery');
  assert.equal(f.read('web/chat.html'), 'unsaved edit during verification');
  assert.equal(f.read('package.json'), f.current['package.json']);
  assert.equal(f.live.handleRequest(), 'original');
  assert.equal(f.holds(), 0);
});

test('an archive installation never follows a linked directory or touches its target', async t => {
  const f = fixture(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-release-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.symlinkSync(outside, path.join(f.root, 'docs/external'), process.platform === 'win32' ? 'junction' : 'dir');
  f.next['docs/external/new.md'] = 'unwanted';
  await f.service.check();
  const result = await f.service.install(confirm);
  assert.equal(result.body.code, 'modified');
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.equal(f.read('package.json'), f.current['package.json']);
});

test('official git checkout advances fast-forward only and can roll back without a hard reset', async t => {
  const f = fixture(t);
  const git = (...args) => execFileSync('git', args, { cwd: f.root, windowsHide: true, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'core.autocrlf', 'false');
  git('remote', 'add', 'origin', 'https://github.com/timmy518/acc-studio.git');
  git('add', 'src', 'web', 'package.json', 'package-lock.json', 'docs');
  git('commit', '-qm', 'before');
  const head = git('rev-parse', 'HEAD');
  git('switch', '-qc', 'fixture');
  for (const [name, bytes] of Object.entries(f.next)) f.put(name, bytes);
  git('rm', '-q', 'docs/removed.md');
  git('add', 'src', 'web', 'package.json', 'package-lock.json', 'docs');
  git('commit', '-qm', 'after');
  const next = git('rev-parse', 'HEAD');
  git('switch', '-q', 'main');
  const run = gitRunner(f.root);
  const options = {
    root: f.root, current: '1.9.19', release: { version: '1.10.0', sha: next },
    git: async (args, input) => {
      if (args[0] !== 'fetch') return run(args, input);
      assert.deepEqual(args.slice(-2), ['https://github.com/timmy518/acc-studio.git', next]);
    },
  };
  const plan = await prepareRelease(options);
  await plan.write();
  assert.equal(git('rev-parse', 'HEAD'), next);
  assert.equal(f.read('docs/new.md'), 'new');
  await plan.rollback();
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('status', '--porcelain', '-uno'), '');
  assert.equal(f.read('handoff/data.txt'), 'private');
  f.put('docs/removed.md', 'my edits');
  await assert.rejects(() => prepareRelease(options), { code: 'modified' });
  assert.equal(git('rev-parse', 'HEAD'), head);
});

test('late rollback checks the entire journal before changing any installed file', async t => {
  const f = fixture(t);
  const source = {
    resolve: async () => old,
    tree: async id => ({ sha: id, truncated: false, tree: tree(id === old ? f.current : f.next) }),
    file: async (_, name) => Buffer.from(f.next[name]),
  };
  const plan = await prepareRelease({ root: f.root, current: '1.9.19', release: confirm, source });
  await plan.write();
  f.put('docs/new.md', 'edited after publish');
  await assert.rejects(() => plan.rollback({ published: true }), { code: 'modified' });
  for (const [name, value] of Object.entries(f.next)) {
    assert.equal(f.read(name), name === 'docs/new.md' ? 'edited after publish' : value, name);
  }
});
