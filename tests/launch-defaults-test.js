'use strict';
// Startup defaults for a fresh install, token-free and offline:
//   1. port: 47862 everywhere a default port is written (server header, MCP helpers); the backup page names the server's own port;
//   2. default folder: ⚙ setting → AGENTS_DEFAULT_CWD → the user's home, skipping one that is gone (live, fake CLIs, port 47894);
//   3. API keys: the variables that make a CLI bill an API account are removed at start by the server and by the worker
//      (names logged, values never), unless AGENTCHAT_ALLOW_API_KEYS=1;
//   4. Node: a version below 24 is refused with what is needed;
//   5. no old launcher name (start-worker.js, start-option-a.js, start-lab.js) in what users see;
//   6. .agentchat-project.json is ignored by this repository, and auto-push still commits and pushes with it ignored.
// No model is called and the production server is not touched.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http');
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const ROOT = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const PORT = 47894;

test('1. default port is 47862 in the server header and the MCP helpers; the backup page does not hard-code a port', () => {
  for (const rel of ['hooks/agentchat-mcp.js', 'hooks/approval-mcp.js']) {
    assert.match(read(rel), /AGENT_CHAT_PORT \|\| 47862\)/, rel);
  }
  const head = read('src/server/live-view.js').split('\n').slice(0, 30).join('\n');
  assert.doesNotMatch(head, /47831/, 'live-view.js header');
  assert.match(head, /47862/, 'live-view.js header names the default port');
  const backup = read('web/backup.html');
  assert.doesNotMatch(backup, /localhost:\d+/, 'backup.html must not hard-code a port');
  for (const rel of ['web/i18n/en.json', 'scripts/i18n/en-phrases.json']) assert.doesNotMatch(read(rel), /localhost:47831/, rel);
});

test('3. API key variables are removed unless AGENTCHAT_ALLOW_API_KEYS=1; only names are logged', () => {
  const { stripApiKeys, BILLING_ENV } = require('../src/server/launch-guard');
  for (const k of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'CODEX_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX']) assert.ok(BILLING_ENV.includes(k), k);
  const lines = [];
  const env = { OPENAI_API_KEY: 'sk-secret-one', ANTHROPIC_API_KEY: 'sk-secret-two', PATH: '/bin', CODEX_ACCESS_TOKEN: 'keep' };
  assert.deepEqual(stripApiKeys(env, { log: l => lines.push(l) }), ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY']);
  assert.deepEqual(Object.keys(env).sort(), ['CODEX_ACCESS_TOKEN', 'PATH']);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /OPENAI_API_KEY, ANTHROPIC_API_KEY/);
  assert.doesNotMatch(lines[0], /secret/);
  const kept = { OPENAI_API_KEY: 'x', AGENTCHAT_ALLOW_API_KEYS: '1' };
  assert.deepEqual(stripApiKeys(kept, { log: () => assert.fail('no log when allowed') }), []);
  assert.equal(kept.OPENAI_API_KEY, 'x');
  assert.deepEqual(stripApiKeys({ PATH: '/bin' }, { log: () => assert.fail('no log when nothing removed') }), []);
  // the launchers keep no list of their own
  for (const rel of ['bin/option-a.js', 'bin/lab.js']) assert.doesNotMatch(read(rel), /API_KEY/, rel);
  // the server and the worker (which starts the CLIs on another PC) both remove them at start
  assert.match(read('src/server/live-view.js'), /stripApiKeys\(\)/, 'live-view.js');
  assert.match(read('bin/worker.js'), /^require\('\.\.\/src\/server\/launch-guard'\)\.stripApiKeys\(\);/m, 'bin/worker.js');
  // run for real: loading bin/worker.js (as a module, so it does not connect anywhere) removes them
  const w = spawnSync(process.execPath, ['-e', "require(process.argv[1]);console.log('LEFT:'+['OPENAI_API_KEY','ANTHROPIC_API_KEY'].filter(k=>k in process.env).join(','))", path.join(ROOT, 'bin', 'worker.js')],
    { encoding: 'utf8', windowsHide: true, timeout: 20000, env: { ...process.env, OPENAI_API_KEY: 'sk-worker-secret', ANTHROPIC_API_KEY: 'sk-worker-secret', AGENTCHAT_ALLOW_API_KEYS: '', CLUSTER_COORDINATOR: '', CLUSTER_TOKEN: '' } });
  assert.match(w.stdout, /LEFT:\r?\n|LEFT:$/m, 'the worker removed the keys: ' + w.stdout.slice(-300) + w.stderr.slice(-300));
  assert.match(w.stdout + w.stderr, /OPENAI_API_KEY, ANTHROPIC_API_KEY/, 'the worker logs the removed names');
  assert.doesNotMatch(w.stdout + w.stderr, /sk-worker-secret/);
});

test('4. a Node below 24 is refused with what is needed; every bin launcher and the server check it', () => {
  const { checkNode, nodeMajor } = require('../src/server/launch-guard');
  assert.equal(nodeMajor('v22.16.0'), 22);
  const lines = [];
  assert.equal(checkNode({ version: '22.16.0', exit: false, log: l => lines.push(l) }), false);
  assert.match(lines.join('\n'), /Node\.js 24/);
  assert.equal(checkNode({ version: '24.0.0', exit: false, log: () => assert.fail('no message') }), true);
  for (const f of fs.readdirSync(path.join(ROOT, 'bin')).filter(f => f.endsWith('.js'))) {
    const src = read('bin/' + f).replace(/^'use strict';\r?\n(\/\/.*\r?\n)*/, '');
    assert.match(src, /^require\('\.\.\/src\/server\/launch-guard'\)\.checkNode\(\);/, 'bin/' + f + ' checks Node first');
  }
  assert.match(read('src/server/live-view.js'), /require\('\.\/launch-guard'\)/);
  // run for real: an old version string makes the check end the process with code 1
  const r = spawnSync(process.execPath, ['-e', "Object.defineProperty(process.versions,'node',{value:'20.0.0'});require(process.argv[1]).checkNode()", path.join(ROOT, 'src', 'server', 'launch-guard.js')], { encoding: 'utf8', windowsHide: true });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Node\.js 24/);
});

test('5. no old launcher names in what users see', () => {
  const files = [];
  const walk = d => { for (const e of fs.readdirSync(path.join(ROOT, d), { withFileTypes: true })) { const rel = d + '/' + e.name; if (e.isDirectory()) walk(rel); else if (/\.(js|html|json|css)$/.test(e.name)) files.push(rel); } };
  for (const d of ['src', 'bin', 'hooks', 'web', 'deploy']) walk(d);
  const old = /start-(worker|option-a|lab)\.js/;
  for (const rel of files) assert.doesNotMatch(read(rel), old, rel);
});

test('6. .agentchat-project.json is ignored here, and auto-push commits and pushes without it', t => {
  const ignore = read('.gitignore').split(/\r?\n/).map(s => s.trim());
  assert.ok(ignore.includes('.agentchat-project.json'), '.gitignore lists .agentchat-project.json');
  const { CatalogManager } = require('../src/studio/vcs/studio-catalog');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-link-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dir = path.join(tmp, 'proj'), remote = path.join(tmp, 'remote.git'), st = path.join(tmp, 'state');
  fs.mkdirSync(dir); fs.mkdirSync(st);
  const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', windowsHide: true }).trim();
  execFileSync('git', ['init', '-q', '--bare', remote], { windowsHide: true });
  git(dir, 'init', '-q', '-b', 'main'); git(dir, 'config', 'user.name', 'Test'); git(dir, 'config', 'user.email', 'test@localhost'); git(dir, 'config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(dir, '.gitignore'), '.agentchat-project.json\n');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  const cat = new CatalogManager(st);
  const owner = { owner: 'Test <test@localhost>' };
  // whole-tree sync (manual)
  const r1 = cat.syncGitRemote('11111111-2222-3333-4444-555555555555', { folder: dir, remoteUrl: remote, credit: owner });
  assert.equal(r1.committed, true); assert.equal(r1.pushed, true);
  assert.ok(fs.existsSync(path.join(dir, '.agentchat-project.json')), 'the link file is still written in the folder');
  // a turn's auto-push (paths mode): the link file changes too (new catalog version) but stays out
  fs.writeFileSync(path.join(dir, 'b.txt'), 'two\n');
  const r2 = cat.syncGitRemote('11111111-2222-3333-4444-555555555555', { folder: dir, remoteUrl: remote, paths: ['b.txt'], catalogVersion: 'v2', credit: owner });
  assert.equal(r2.committed, true); assert.equal(r2.pushed, true);
  assert.deepEqual(r2.paths, ['b.txt']);
  const files = git(remote, 'ls-tree', '-r', '--name-only', 'main').split('\n').sort();
  assert.deepEqual(files, ['.gitignore', 'a.txt', 'b.txt']);
  // nothing new: no commit
  const r3 = cat.syncGitRemote('11111111-2222-3333-4444-555555555555', { folder: dir, remoteUrl: remote, paths: ['b.txt'], catalogVersion: 'v3', credit: owner });
  assert.equal(r3.committed, false);
});

// ---------- live: a server started through bin/server.js with fake CLIs ----------
function req(method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : '';
    const r = http.request({ host: '127.0.0.1', port: PORT, path: p, method, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), 'X-Agent-Chat': '1' } }, res => {
      let s = ''; res.setEncoding('utf8'); res.on('data', c => s += c); res.on('end', () => { let j = null; try { j = JSON.parse(s); } catch (e) { /* not json */ } resolve({ status: res.statusCode, body: j, text: s }); });
    });
    r.on('error', reject); r.end(data);
  });
}
async function waitUp(child, out) {
  for (let i = 0; i < 150; i++) {
    if (child.exitCode !== null) throw Error('server exited: ' + out.join(''));
    try { const r = await req('GET', '/api/meta'); if (r.status === 200) return r.body; } catch (e) { /* not yet */ }
    await new Promise(r => setTimeout(r, 200));
  }
  throw Error('server did not start: ' + out.join(''));
}

test('2+3. live: a fresh install with a missing default folder falls back to the home folder; API keys are removed at start', async t => {
  const { startTestServer } = require('./shared-conversation/instance');
  const st = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-live-'));
  const home = path.join(st, 'home'); fs.mkdirSync(home);
  const elsewhere = path.join(st, 'elsewhere'); fs.mkdirSync(elsewhere);
  // instance.js points AGENTS_DEFAULT_CWD at <st>/work, which is not created here: it is skipped for the home folder
  const env = { ...process.env, SHARED_TEST_DIR: st, USERPROFILE: home, HOME: home, OPENAI_API_KEY: 'sk-live-secret-value', CODEX_API_KEY: 'sk-live-secret-value', AGENTCHAT_ALLOW_API_KEYS: '' };
  const child = startTestServer(path.join(ROOT, 'bin', 'server.js'), PORT, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const out = [];
  child.stdout.on('data', d => out.push(String(d))); child.stderr.on('data', d => out.push(String(d)));
  t.after(async () => { try { child.kill(); } catch (e) { /* gone */ } await new Promise(r => setTimeout(r, 300)); fs.rmSync(st, { recursive: true, force: true }); });
  const meta = await waitUp(child, out);
  const log = out.join('');
  assert.equal(path.resolve(meta.defaultCwd), path.resolve(home), 'default folder falls back to the home folder');
  assert.ok(meta.folders.some(f => path.resolve(f) === path.resolve(home)), 'the composer list offers it');
  assert.match(log, /AGENTS_DEFAULT_CWD/, 'the skipped folder is reported once on the console');
  assert.match(log, /OPENAI_API_KEY, CODEX_API_KEY/, 'removed names are logged');
  assert.doesNotMatch(log, /sk-live-secret-value/, 'values are never logged');
  // a message without a folder is accepted (it runs in the home folder)
  const sent = await req('POST', '/api/send', { agent: 'claude', text: 'hello' });
  assert.equal(sent.status, 200, sent.text);
  // a folder the user typed that is not there is still refused when sending
  const bad = await req('POST', '/api/send', { agent: 'claude', text: 'hello', cwd: path.join(st, 'no-such-folder') });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /폴더가 없습니다|folder/i);
  // the ⚙ setting wins when it points at a folder that is there
  const set = await req('POST', '/api/setting', { defaults: { cwd: elsewhere } });
  assert.equal(set.status, 200, set.text);
  assert.equal(path.resolve((await req('GET', '/api/meta')).body.defaultCwd), path.resolve(elsewhere));
  // the backup page is told this server's port
  assert.match((await req('GET', '/backup')).text, new RegExp(`<meta name="acc-port" content="${PORT}">`));
});
