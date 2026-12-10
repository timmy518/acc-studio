'use strict';
// scripts/install-tools.js, which `npm ci` runs to put jj and Dolt into <program folder>/tools/bin. No network: a local server
// hands out an archive made here (through a redirect, as GitHub does), named by a manifest given with --manifest.
//   - scripts/tools.json pins the versions of deploy/Dockerfile, with an https GitHub release file and a sha256 for every system;
//   - a download that matches its sha256 is unpacked and its binary put into <tools>/bin, tools/versions.json says which;
//   - a second run keeps it without a request; --force downloads it again; a wrong sha256 installs nothing and fails;
//   - a tool found elsewhere (STUDIO_BIN_<NAME>) is left alone unless --force;
//   - as postinstall a failure exits 0 with a note (by hand it exits 1), and CI or AGENTCHAT_SKIP_TOOLS=1 skips it without a request;
//   - findBin (src/studio/ops/studio-bins.js) finds the tool in AGENTCHAT_TOOLS_DIR/bin before anything else.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), http = require('node:http'), crypto = require('node:crypto');
const { execFile, spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'install-tools.js');
const isWin = process.platform === 'win32';
const KEY = process.platform + '-' + process.arch;
const EXE = 'jj' + (isWin ? '.exe' : '');
const tarBin = () => { if (isWin) { const t = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'); if (fs.existsSync(t)) return t; } return 'tar'; };

let tmp, toolsDir, server, base, requests = 0, good, bad, dead;
const target = () => path.join(toolsDir, 'bin', EXE);
const versions = () => { try { return JSON.parse(fs.readFileSync(path.join(toolsDir, 'versions.json'), 'utf8')); } catch { return null; } };
const clean = () => fs.rmSync(toolsDir, { recursive: true, force: true });
function env(extra) {
  const e = { ...process.env, AGENTCHAT_TOOLS_DIR: toolsDir, ...extra };
  for (const k of ['CI', 'AGENTCHAT_SKIP_TOOLS', 'STUDIO_BIN_JJ']) if (!(extra && k in extra)) delete e[k];
  return e;
}
// async: the local server must answer while the installer runs
const run = (args, extra) => new Promise(resolve => execFile(process.execPath, [SCRIPT, ...args], { env: env(extra), encoding: 'utf8', windowsHide: true, timeout: 60000 },
  (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, out: String(stdout || '') + String(stderr || '') })));
const manifest = (name, url, sha256) => { const f = path.join(tmp, name + '.json'); fs.writeFileSync(f, JSON.stringify({ jj: { name: 'Jujutsu (jj)', version: '9.9.9', versionArgs: null, files: { [KEY]: { url, sha256, size: 12 } } } })); return f; };

test.before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'install-tools-test-'));
  toolsDir = path.join(tmp, 'tools');
  const src = path.join(tmp, 'src', 'jj-v9.9.9');
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(src, EXE), 'fake jj binary');
  fs.writeFileSync(path.join(src, 'README.md'), 'not the binary');
  const archive = path.join(tmp, 'jj.tar.gz');
  const t = spawnSync(tarBin(), ['-czf', archive, '-C', path.join(tmp, 'src'), 'jj-v9.9.9'], { encoding: 'utf8', windowsHide: true });
  assert.equal(t.status, 0, 'tar could not make the test archive: ' + t.stderr);
  const body = fs.readFileSync(archive), sha = crypto.createHash('sha256').update(body).digest('hex');
  server = http.createServer((req, res) => {
    requests++;
    if (req.url === '/release/jj.tar.gz') { res.writeHead(302, { Location: '/objects/jj.tar.gz' }); res.end(); return; }
    if (req.url === '/objects/jj.tar.gz') { res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': body.length }); res.end(body); return; }
    res.writeHead(404); res.end();
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + server.address().port;
  good = manifest('good', base + '/release/jj.tar.gz', sha);
  bad = manifest('bad', base + '/release/jj.tar.gz', '0'.repeat(64));
  dead = manifest('dead', 'http://127.0.0.1:1/jj.tar.gz', sha);
});
test.after(() => { if (server) server.close(); if (tmp && path.basename(tmp).startsWith('install-tools-test-')) fs.rmSync(tmp, { recursive: true, force: true }); });

test('scripts/tools.json pins the versions of deploy/Dockerfile, with a GitHub release file and a sha256 for every system', () => {
  const m = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts', 'tools.json'), 'utf8'));
  const docker = fs.readFileSync(path.join(ROOT, 'deploy', 'Dockerfile'), 'utf8');
  const arg = n => (new RegExp('^ARG ' + n + '=(\\S+)', 'm').exec(docker) || [])[1];
  assert.equal(m.jj.version, arg('JJ_VER'));
  assert.equal(m.dolt.version, arg('DOLT_VER'));
  // the image checks the same digests as npm ci does
  assert.equal(arg('JJ_SHA256_AMD64'), m.jj.files['linux-x64'].sha256);
  assert.equal(arg('JJ_SHA256_ARM64'), m.jj.files['linux-arm64'].sha256);
  assert.equal(arg('DOLT_SHA256_AMD64'), m.dolt.files['linux-x64'].sha256);
  assert.equal(arg('DOLT_SHA256_ARM64'), m.dolt.files['linux-arm64'].sha256);
  for (const n of ['GH_SHA256_AMD64', 'GH_SHA256_ARM64']) assert.match(String(arg(n)), /^[0-9a-f]{64}$/, n);
  assert.match(docker, /sha256sum -c -/);
  for (const [id, repo] of [['jj', 'jj-vcs/jj'], ['dolt', 'dolthub/dolt']]) {
    for (const key of ['win32-x64', 'win32-arm64', 'darwin-x64', 'darwin-arm64', 'linux-x64', 'linux-arm64']) {
      const f = m[id].files[key];
      assert.ok(f, id + ' has a file for ' + key);
      assert.ok(f.url.startsWith(`https://github.com/${repo}/releases/download/v${m[id].version}/`), id + ' ' + key + ' ' + f.url);
      assert.match(f.sha256, /^[0-9a-f]{64}$/);
    }
  }
  assert.match(docker, /npm ci --omit=dev --ignore-scripts/, 'the image installs jj and Dolt itself, so its npm ci runs no postinstall (only package.json is copied then)');
});

test('a download that matches its sha256 is unpacked and its binary put into <tools>/bin', async () => {
  clean();
  const r = await run(['--manifest', good, '--force']);
  assert.equal(r.code, 0, r.out);
  assert.equal(fs.readFileSync(target(), 'utf8'), 'fake jj binary', r.out);
  assert.equal(versions().jj.version, '9.9.9');
  assert.ok(!fs.existsSync(path.join(toolsDir, '.download')), 'the download folder is removed');
  assert.match(r.out, /installed/);
});

test('a second run keeps it without a request; --force downloads it again', async () => {
  const n = requests;
  const r = await run(['--manifest', good]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /already in/);
  assert.equal(requests, n, 'no request');
  const f = await run(['--manifest', good, '--force']);
  assert.equal(f.code, 0, f.out);
  assert.ok(requests > n, 'downloaded again');
});

test('a wrong sha256 installs nothing and fails', async () => {
  clean();
  const r = await run(['--manifest', bad, '--force']);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /does not match its SHA-256/);
  assert.ok(!fs.existsSync(target()), 'nothing installed');
  assert.equal(versions(), null);
});

test('a tool found elsewhere is left alone unless --force', async () => {
  clean();
  const r = await run(['--manifest', good], { STUDIO_BIN_JJ: SCRIPT });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /found at .*left alone/);
  assert.ok(!fs.existsSync(target()));
  const f = await run(['--manifest', good, '--force'], { STUDIO_BIN_JJ: SCRIPT });
  assert.equal(f.code, 0, f.out);
  assert.ok(fs.existsSync(target()));
});

test('as postinstall a failure exits 0 with a note; by hand it exits 1', async () => {
  clean();
  const p = await run(['--manifest', dead, '--force', '--postinstall']);
  assert.equal(p.code, 0, p.out);
  assert.match(p.out, /could not install/);
  assert.match(p.out, /npm run tools/);
  const h = await run(['--manifest', dead, '--force']);
  assert.equal(h.code, 1, h.out);
});

test('CI or AGENTCHAT_SKIP_TOOLS=1 skips the postinstall without a request', async () => {
  clean();
  const n = requests;
  for (const extra of [{ CI: 'true' }, { AGENTCHAT_SKIP_TOOLS: '1' }]) {
    const r = await run(['--manifest', good, '--postinstall'], extra);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /skipped/);
  }
  assert.equal(requests, n);
  assert.ok(!fs.existsSync(target()));
});

test('findBin finds the tool in AGENTCHAT_TOOLS_DIR/bin before anything else', async () => {
  clean();
  const r = await run(['--manifest', good, '--force']);
  assert.equal(r.code, 0, r.out);
  const probe = spawnSync(process.execPath, ['-e', 'console.log(require(process.argv[1]).findBin("jj"))', path.join(ROOT, 'src', 'studio', 'ops', 'studio-bins.js')],
    { env: env(), encoding: 'utf8', windowsHide: true });
  assert.equal(probe.stdout.trim(), target(), probe.stderr);
});
