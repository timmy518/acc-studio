'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync, spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');

const {
  toWslPath,
  toWinPath,
  probeWslCapabilities,
  isAllowedAgentRoute,
  buildBwrapArgs,
  prepareWslContainerTurn,
} = require('../src/sandbox/wsl-sandbox');

const {
  ISOLATION_MODES,
  TIER_RANK,
  asIsolation,
  isWindowsProject,
  resolveEffectiveTier,
  createSandboxRuntime,
} = require('../src/server/sandbox-runtime');

function runWsl(args, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const child = spawn('wsl.exe', args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch {}
    }, timeoutMs);
    child.on('error', err => { clearTimeout(timer); reject(err); });
    child.on('close', status => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr, timedOut });
    });
  });
}

function makeTempDir(t, prefix = 'acc-sandbox-test-') {
  // WSL cannot use a Windows short name as a Linux mount source.
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function startMockHostServer(t) {
  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      received.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: bodyText,
      });
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8',
        'set-cookie': 'session=private', 'x-private': 'private', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ behavior: 'allow', echoedPath: req.url, echoedBody: bodyText }));
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      t.after(() => new Promise(done => server.close(() => done())));
      resolve({ server, port: server.address().port, received });
    });
  });
}

test('toWslPath converts Windows drive paths and rejects malformed/control-char/null inputs', () => {
  assert.equal(toWslPath('C:\\foo\\bar'), '/mnt/c/foo/bar');
  assert.equal(toWslPath('c:/foo/bar/'), '/mnt/c/foo/bar');
  assert.equal(toWslPath('D:\\'), '/mnt/d');
  assert.equal(toWslPath('d:/'), '/mnt/d');
  assert.equal(toWslPath('E:\\dir with spaces\\sub\\file.txt'), '/mnt/e/dir with spaces/sub/file.txt');

  for (const bad of [
    null,
    undefined,
    '',
    '   ',
    123,
    'relative\\path',
    'C:relative',
    'C:',
    '\\\\server\\share\\file',
    '//server/share/file',
    '\\\\?\\C:\\foo',
    '/mnt/c/foo',
    'C:\\foo\0bar',
    'C:\\foo\nbar',
    'C:\\foo\rbar',
    'C:\\foo\tbar',
    'C:\\foo\\bar:ads',
    'C:\\foo\\bad*name',
    '  C:\\leading\\space',
  ]) {
    assert.equal(toWslPath(bad), null, `expected null for ${JSON.stringify(bad)}`);
  }
});

test('toWinPath maps /workspace, /mnt/<d>, and grants back to Windows paths cleanly', () => {
  assert.equal(toWinPath('/workspace', 'C:\\proj\\app'), 'C:\\proj\\app');
  assert.equal(toWinPath('/workspace/', 'C:\\proj\\app\\'), 'C:\\proj\\app');
  assert.equal(toWinPath('/workspace/src/index.js', 'C:\\proj\\app'), 'C:\\proj\\app\\src\\index.js');
  assert.equal(toWinPath('/workspace/a/b', 'C:/proj/app'), 'C:\\proj\\app\\a\\b');
  assert.equal(toWinPath('/workspace', 'C:\\'), 'C:\\');

  assert.equal(toWinPath('/mnt/c/foo/bar'), 'C:\\foo\\bar');
  assert.equal(toWinPath('/mnt/d'), 'D:\\');
  assert.equal(toWinPath('/mnt/d/'), 'D:\\');
  assert.equal(toWinPath('/mnt/Z/a/b.txt'), 'Z:\\a\\b.txt');

  const grants = [{ name: 'shared', pathWin: 'D:\\extra\\shared' }];
  assert.equal(toWinPath('/mnt/grants/shared', 'C:\\proj', grants), 'D:\\extra\\shared');
  assert.equal(toWinPath('/mnt/grants/shared/sub/a.md', 'C:\\proj', grants), 'D:\\extra\\shared\\sub\\a.md');

  // Traversal, unmapped paths, and control chars must be rejected.
  assert.equal(toWinPath('/workspace/../etc/passwd', 'C:\\proj\\app'), null);
  assert.equal(toWinPath('/workspace2/file.js', 'C:\\proj\\app'), null);
  assert.equal(toWinPath('/etc/passwd', 'C:\\proj\\app'), null);
  assert.equal(toWinPath('/workspace/a\0b', 'C:\\proj\\app'), null);
  assert.equal(toWinPath('/workspace/a\nb', 'C:\\proj\\app'), null);
  assert.equal(toWinPath(null, 'C:\\proj\\app'), null);
  assert.equal(toWinPath('/workspace/file.js', ''), null);
});

test('the WSL relay refuses delegation and window requests before contacting the host', async t => {
  // Feed the real relay parser from in-memory streams. No WSL distro or network listener is required.
  const { PassThrough } = require('node:stream');
  const { startWslMcpRelay } = require('../src/sandbox/wsl-sandbox');
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode:null, signalCode:null,
  });
  const frames = [];
  child.stdin.on('data', chunk => frames.push(JSON.parse(chunk.toString())));
  const host = t.mock.method(http, 'request', () => assert.fail('blocked request reached the host'));
  const ready = startWslMcpRelay({distro:'test', mcpPort:1, spawnFn:()=>child});
  const write = frame => child.stdout.write(JSON.stringify(frame) + '\n');
  write({type:'ready'});
  const relay = await ready;
  try {
    const blocked = ['/api/agent/delegate','/api/agent/delegate/run','/api/send','/api/relay','/api/fork','/api/approval/decide'];
    blocked.forEach((path,id)=>write({type:'req', method:'POST', path, id, headers:{'X-Agent-Key':'fixture'}}));
    assert.deepEqual(frames.map(r=>[r.type,r.id,r.status]), blocked.map((_,id)=>['res',id,403]));
    assert.equal(host.mock.callCount(), 0);
  } finally {
    child.exitCode = 0;
    child.emit('close',0);
    await relay.close();
    for (const stream of [child.stdin, child.stdout, child.stderr]) stream.destroy();
  }
});

test('isAllowedAgentRoute allows only exact agent POST routes and rejects traversal/other endpoints', () => {
  for (const okPath of [
    '/api/approval/ask',
    '/api/work-branch',
    '/api/studio-agent',
    '/api/agent/status',
    '/api/agent/delegate_status',
    '/api/agent/command_workers',
    '/api/agent/sub/op-1',
  ]) {
    assert.equal(isAllowedAgentRoute('POST', okPath), true, `expected allow for POST ${okPath}`);
  }

  for (const [method, p] of [
    ['GET', '/api/approval/ask'],
    ['PUT', '/api/work-branch'],
    ['DELETE', '/api/agent/status'],
    ['post', '/api/approval/ask'],
    ['POST', '/api/approval/decide'],
    ['POST', '/api/setting'],
    ['POST', '/api/settings'],
    ['POST', '/api/restart'],
    ['POST', '/api/agent/delegate'],
    ['POST', '/api/agent/delegate/run'],
    ['POST', '/api/send'],
    ['POST', '/api/fork'],
    ['POST', '/api/relay'],
    ['POST', '/api/agent/'],
    ['POST', '/api/agent'],
    ['POST', '/api/agent/../approval/decide'],
    ['POST', '/api/agent/./status'],
    ['POST', '/api/agent/%2e%2e/approval/decide'],
    ['POST', '/api/agent/status%20extra'],
    ['POST', '/api/agent/a\\b'],
    ['POST', '/api/agent/a//b'],
    ['POST', '/api/agent/status?force=1'],
    ['POST', '/api/agent/status#frag'],
    ['POST', '/api/approval/ask?x=1'],
    ['POST', '/api/approval/ask\0'],
    ['POST', ''],
    ['POST', null],
  ]) {
    assert.equal(isAllowedAgentRoute(method, p), false, `expected reject for ${method} ${JSON.stringify(p)}`);
  }
});

test('buildBwrapArgs enforces isolation invariants, merged-/usr fallback, and strips server secrets', () => {
  const args = buildBwrapArgs({
    distro: 'Ubuntu',
    bwrapPath: '/usr/bin/bwrap',
    cwdWsl: '/mnt/c/proj',
    hooksWsl: '/mnt/c/app/hooks',
    homeWsl: '/tmp/acc-home-0123456789abcdef',
    socketPathWsl: '/tmp/acc-mcp-test.sock',
    mode: 'readonly',
    grants: [{ pathWsl: '/mnt/d/data', name: 'data', mode: 'rx' }],
    cliBin: '/usr/bin/node',
    cliArgs: ['-v'],
    usrLinks: { bin: false, lib: 'usr/lib', lib64: null, sbin: false },
    env: {
      AGENT_CHAT_JOB: 'job-1',
      AGENT_CHAT_KEY: 'key-1',
      LIVE_VIEW_TOKEN: 'secret-token',
      CLUSTER_TOKEN: 'secret-cluster',
      AGENTCHAT_LOCAL_TICKET: 'secret-ticket',
      BACKUP_PASSPHRASE: 'secret-pass',
      WSL_INTEROP: '/run/WSL/1_interop',
      HOME: '/home/evil',
    },
  });

  assert.deepEqual(args.slice(0, 4), ['-d', 'Ubuntu', '--exec', '/usr/bin/bwrap']);
  assert.ok(args.includes('--die-with-parent'));
  assert.ok(args.includes('--unshare-pid'));
  assert.ok(args.includes('--unshare-ipc'));
  assert.ok(args.includes('--unshare-uts'));
  assert.ok(args.includes('--new-session'));
  assert.ok(args.includes('--clearenv'));

  // Non-symlink /bin and /sbin use --ro-bind-try; symlink /lib uses --symlink.
  const joined = args.join('\n');
  assert.match(joined, /--ro-bind-try\n\/bin\n\/bin/);
  assert.match(joined, /--symlink\nusr\/lib\n\/lib/);
  assert.match(joined, /--ro-bind-try\n\/sbin\n\/sbin/);
  assert.doesNotMatch(joined, /\/lib64/);

  // Readonly workspace and masked binfmt_misc, NO /mnt bind.
  assert.match(joined, /--tmpfs\n\/proc\/sys\/fs\/binfmt_misc/);
  assert.match(joined, /--ro-bind\n\/mnt\/c\/proj\n\/workspace/);
  assert.match(joined, /--ro-bind\n\/mnt\/d\/data\n\/mnt\/grants\/data/);
  assert.match(joined, /--bind\n\/tmp\/acc-home-0123456789abcdef\n\/home\/sandbox/);
  assert.match(joined, /--ro-bind\n\/mnt\/c\/app\/hooks\n\/opt\/acc-hooks/);
  assert.match(joined, /--bind\n\/tmp\/acc-mcp-test\.sock\n\/run\/acc-mcp\.sock/);
  assert.doesNotMatch(joined, /--(?:ro-)?bind\n\/mnt\n\/mnt/);

  // Safe env kept, secrets & reserved overrides stripped.
  assert.match(joined, /--setenv\nAGENT_CHAT_JOB\njob-1/);
  assert.match(joined, /--setenv\nAGENT_CHAT_PIPE\n\/run\/acc-mcp\.sock/);
  assert.match(joined, /--setenv\nHOME\n\/home\/sandbox/);
  assert.doesNotMatch(joined, /AGENTCHAT_LOCAL_TICKET|LIVE_VIEW_TOKEN|CLUSTER_TOKEN|BACKUP_PASSPHRASE|WSL_INTEROP|\/home\/evil/);

  // Rejects host $HOME being passed as homeWsl.
  assert.throws(() => buildBwrapArgs({ cwdWsl: '/mnt/c/proj', homeWsl: '/home/someone' }));
});

test('probeWslCapabilities returns non-windows on non-win32 and parses UTF-16LE BOM distro lists', () => {
  const nonWin = probeWslCapabilities({ platform: 'linux' });
  assert.deepEqual(nonWin, {
    available: false,
    distro: '',
    bwrapPath: '',
    nodePath: '',
    agents: { claude: null, codex: null, antigravity: null },
    reason: 'non-windows',
  });

  // Mock UTF-16LE BOM output with docker-desktop before Ubuntu and /mnt/c shim rejection.
  const utf16List = Buffer.concat([
    Buffer.from([0xff, 0xfe]),
    Buffer.from('docker-desktop\r\ndocker-desktop-data\r\nDebian\r\nUbuntu\r\n', 'utf16le'),
  ]);
  const calls = [];
  const mockProbe = probeWslCapabilities({
    platform: 'win32',
    spawnSync: (cmd, args) => {
      calls.push({ cmd, args });
      if (args[0] === '-l') return { status: 0, stdout: utf16List, stderr: Buffer.alloc(0) };
      return {
        status: 0,
        stdout: [
          'BWRAP=/usr/bin/bwrap',
          'NODE=/usr/bin/node',
          'CLAUDE=/home/example/.local/bin/claude',
          'CLAUDE_REAL=/home/example/.local/share/claude/versions/1.0',
          'CODEX=/mnt/c/Users/user/AppData/Roaming/npm/codex',
          'CODEX_REAL=/mnt/c/Users/user/AppData/Roaming/npm/codex',
          'AGY=/usr/local/bin/agy',
          'AGY_REAL=/mnt/c/Program Files/agy/agy.exe',
          'LINK_bin=usr/bin',
          'LINK_lib=usr/lib',
          'LINK_lib64=usr/lib64',
          'LINK_sbin=usr/sbin',
          'BINFMT=1',
        ].join('\n'),
        stderr: '',
      };
    },
  });
  assert.equal(calls.length, 2);
  assert.equal(mockProbe.available, true);
  assert.equal(mockProbe.distro, 'Ubuntu');
  assert.equal(mockProbe.bwrapPath, '/usr/bin/bwrap');
  assert.equal(mockProbe.nodePath, '/usr/bin/node');
  assert.equal(mockProbe.agents.claude, '/home/example/.local/bin/claude');
  for (const bin of Object.values(mockProbe.agents).filter(Boolean)) assert.doesNotMatch(bin, /^\/mnt\//);
  assert.equal(mockProbe.agents.antigravity, null, 'symlink resolving into /mnt/c must be rejected');
});

test('asIsolation, isWindowsProject, and resolveEffectiveTier obey manual, auto, and privilege ceiling rules', t => {
  assert.deepEqual(ISOLATION_MODES, ['auto', 'win', 'container', 'host']);
  assert.deepEqual(TIER_RANK, { host: 0, win: 1, container: 2 });
  assert.equal(asIsolation('container'), 'container');
  assert.equal(asIsolation('invalid'), 'auto');
  assert.equal(asIsolation(null), 'auto');

  const nodeProj = makeTempDir(t, 'acc-node-proj-');
  fs.writeFileSync(path.join(nodeProj, 'package.json'), '{}');
  assert.equal(isWindowsProject(nodeProj), false);

  const csprojDir = makeTempDir(t, 'acc-csproj-');
  fs.writeFileSync(path.join(csprojDir, 'App.csproj'), '<Project />');
  assert.equal(isWindowsProject(csprojDir), true);

  const ps1Dir = makeTempDir(t, 'acc-ps1-');
  fs.writeFileSync(path.join(ps1Dir, 'build.ps1'), 'Write-Output 1');
  assert.equal(isWindowsProject(ps1Dir), true);

  const desktopDir = makeTempDir(t, 'acc-desktop-');
  fs.mkdirSync(path.join(desktopDir, 'desktop', 'windows'), { recursive: true });
  assert.equal(isWindowsProject(desktopDir), true);

  const wslWithClaude = {
    available: true,
    distro: 'Ubuntu',
    bwrapPath: '/usr/bin/bwrap',
    nodePath: '/usr/bin/node',
    agents: { claude: '/usr/local/bin/claude', codex: null, antigravity: null },
  };
  const winAvail = { available: true, binPath: 'C:\\state\\acc-sandbox.exe' };
  const winMissing = { available: false, binPath: '', error: 'missing binary' };

  // Manual never silently downgrades when Linux CLI or WSL2 is missing.
  const manualNoCodex = resolveEffectiveTier(
    { isolation: 'container', agent: 'codex', cwd: nodeProj, mode: 'safe' },
    { wsl: wslWithClaude, win: winAvail, settings: {}, platform: 'win32' },
  );
  assert.ok(manualNoCodex.error, 'manual container without Linux codex must return error');
  assert.match(manualNoCodex.error, /codex/);

  const manualNoWsl = resolveEffectiveTier(
    { isolation: 'container', agent: 'claude', cwd: nodeProj, mode: 'safe' },
    { wsl: { available: false, agents: {} }, win: winAvail, settings: {}, platform: 'win32' },
  );
  assert.ok(manualNoWsl.error, 'manual container without WSL2 must return error');

  const manualNoWin = resolveEffectiveTier(
    { isolation: 'win', agent: 'claude', cwd: nodeProj, mode: 'safe' },
    { wsl: wslWithClaude, win: winMissing, settings: {}, platform: 'win32' },
  );
  assert.ok(manualNoWin.error, 'manual win without binary must return error');

  // Auto picks container for non-Windows bypass with Linux CLI.
  const autoBypass = resolveEffectiveTier(
    { isolation: 'auto', agent: 'claude', cwd: nodeProj, mode: 'bypass' },
    { wsl: wslWithClaude, win: winAvail, settings: {}, platform: 'win32' },
  );
  assert.equal(autoBypass.tier, 'container');

  // Auto picks container when preferContainer setting is true.
  const autoPrefer = resolveEffectiveTier(
    { isolation: 'auto', agent: 'claude', cwd: nodeProj, mode: 'safe' },
    { wsl: wslWithClaude, win: winAvail, settings: { sandbox: { preferContainer: true } }, platform: 'win32' },
  );
  assert.equal(autoPrefer.tier, 'container');

  // Auto picks win for Windows projects (.csproj / .ps1 / desktop/windows) even in bypass.
  for (const winProjDir of [csprojDir, ps1Dir, desktopDir]) {
    const r = resolveEffectiveTier(
      { isolation: 'auto', agent: 'claude', cwd: winProjDir, mode: 'bypass' },
      { wsl: wslWithClaude, win: winAvail, settings: {}, platform: 'win32' },
    );
    assert.equal(r.tier, 'win', `expected win for ${winProjDir}`);
  }

  // Auto picks win for Windows resumeId (resumeTier !== 'container'), container for container resumeId.
  const autoWinResume = resolveEffectiveTier(
    { isolation: 'auto', agent: 'claude', cwd: nodeProj, mode: 'bypass', resumeId: 'sess-1', resumeTier: 'win' },
    { wsl: wslWithClaude, win: winAvail, settings: {}, platform: 'win32' },
  );
  assert.equal(autoWinResume.tier, 'win');

  const autoContainerResume = resolveEffectiveTier(
    { isolation: 'auto', agent: 'claude', cwd: nodeProj, mode: 'bypass', resumeId: 'sess-2', resumeTier: 'container' },
    { wsl: wslWithClaude, win: winAvail, settings: {}, platform: 'win32' },
  );
  assert.equal(autoContainerResume.tier, 'container');

  // Privilege ceiling clamps child up to minTier if available, or blocks if unavailable.
  const clampedUp = resolveEffectiveTier(
    { isolation: 'host', agent: 'claude', cwd: nodeProj, mode: 'safe', minTier: 'container' },
    { wsl: wslWithClaude, win: winAvail, settings: {}, platform: 'win32' },
  );
  assert.equal(clampedUp.tier, 'container');
  assert.equal(clampedUp.clamped, true);

  const clampedAutoUp = resolveEffectiveTier(
    { isolation: 'auto', agent: 'claude', cwd: csprojDir, mode: 'safe', minTier: 'container' },
    { wsl: wslWithClaude, win: winAvail, settings: {}, platform: 'win32' },
  );
  assert.equal(clampedAutoUp.tier, 'container');
  assert.equal(clampedAutoUp.clamped, true);

  const blockedDrop = resolveEffectiveTier(
    { isolation: 'win', agent: 'codex', cwd: nodeProj, mode: 'safe', minTier: 'container' },
    { wsl: wslWithClaude, win: winAvail, settings: {}, platform: 'win32' },
  );
  assert.ok(blockedDrop.error, 'child must not drop below parent container minTier when Linux codex is missing');

  const blockedWinDrop = resolveEffectiveTier(
    { isolation: 'host', agent: 'claude', cwd: nodeProj, mode: 'safe', minTier: 'win' },
    { wsl: wslWithClaude, win: winMissing, settings: {}, platform: 'win32' },
  );
  assert.ok(blockedWinDrop.error, 'child must not drop below parent win minTier when win binary is missing');
});

test('finishTurn revokes once grants, keeps session grants, and preserves base isolation (Auto-Relock)', async t => {
  const baseDir = makeTempDir(t, 'acc-rt-');
  const stateDir = path.join(baseDir, 'state');
  const workDir = path.join(baseDir, 'work');
  const onceDir = path.join(baseDir, 'extra-once');
  const sessDir = path.join(baseDir, 'extra-session');
  for (const d of [stateDir, workDir, onceDir, sessDir]) fs.mkdirSync(d, { recursive: true });

  const granted = [];
  const revoked = [];
  const cleaned = [];
  const spawned = [];
  const prepCalls = [];

  const mockWinSandbox = {
    ensureWinSandboxBinary: () => ({ available: true, binPath: 'C:\\mock\\acc-sandbox.exe' }),
    profileNameFor: convKey => `acc-${convKey}`,
    createWinSandboxPipeName: jobId => `acc-pipe-${jobId}`,
    buildHostJobArgs: ({ exe, args }) => ['--host-job', '--', exe, ...args],
    prepareWinSandboxTurn: (job, opts) => {
      prepCalls.push({ job, opts });
      return {
        ok: true,
        tier: 'win',
        binPath: 'C:\\mock\\acc-sandbox.exe',
        sidName: `acc-${opts.convKey}`,
        sandboxHome: path.join(stateDir, 'home'),
        nodePath: path.join(stateDir, 'runtime', 'node.exe'),
        pipeName: `acc-pipe-${job.id}`,
        pipePath: `\\\\.\\pipe\\acc-pipe-${job.id}`,
        allowRx: [],
        allowRw: [job.cwd],
        denyW: [],
        env: {
          AGENT_CHAT_PIPE: `\\\\.\\pipe\\acc-pipe-${job.id}`,
          AGENT_CHAT_SANDBOX_NODE: path.join(stateDir, 'runtime', 'node.exe'),
          PATH: 'C:\\mock\\bin',
        },
        args: ['--appcontainer', '--sid', `acc-${opts.convKey}`],
      };
    },
    grantFolder: (sd, sid, folder, mode, convKey) => {
      granted.push({ sd, sid, folder, mode, convKey });
      return { ok: true };
    },
    revokeFolder: (sd, sid, folder, convKey) => {
      revoked.push({ sd, sid, folder, convKey });
      return { ok: true };
    },
    cleanupConversationSandbox: (sd, convKey) => {
      cleaned.push({ sd, convKey });
      return { ok: true, revoked: 1, errors: [] };
    },
  };

  const mockWslSandbox = {
    ...require('../src/sandbox/wsl-sandbox'),
    probeWslCapabilities: () => ({
      available: false,
      distro: '',
      bwrapPath: '',
      nodePath: '',
      agents: { claude: null, codex: null, antigravity: null },
      reason: 'mock-disabled',
    }),
  };

  const convSettings = { isolation: 'auto' };
  const runtime = createSandboxRuntime({
    STATE_DIR: stateDir,
    APP_ROOT: baseDir,
    PORT: 47862,
    blockedDirs: [stateDir],
    getSettings: () => ({}),
    spawnModel: (exe, args, opts) => {
      spawned.push({ exe, args, opts });
      return { pid: 9999 };
    },
    winSandbox: mockWinSandbox,
    wslSandbox: mockWslSandbox,
    platform: 'win32',
  });

  const job = { id: 'j1', root: 'conv-1', agent: 'claude', cwd: workDir, mode: 'safe', isolation: convSettings.isolation };
  const prep = await runtime.prepareTurn(job, { bin: 'C:\\mock\\claude.exe' });
  assert.equal(prep.ok, true);
  assert.equal(job.isolation, 'auto');
  assert.equal(job.effectiveTier, 'win');
  assert.equal(prepCalls[0].opts.bin, 'C:\\mock\\claude.exe');
  assert.equal(job.sandbox.nodePath, path.join(stateDir, 'runtime', 'node.exe'));
  assert.equal(job.sandboxEnv.AGENT_CHAT_SANDBOX_NODE, path.join(stateDir, 'runtime', 'node.exe'));

  // Grant blocked stateDir or ancestor must be rejected.
  assert.equal(runtime.grantFolder(job, stateDir, 'read', 'once').ok, false);
  assert.equal(runtime.grantFolder(job, baseDir, 'read', 'once').ok, false);
  assert.equal(runtime.grantFolder(job, 'relative\\folder', 'read', 'once').ok, false);
  assert.equal(runtime.grantFolder(job, `${onceDir}\0evil`, 'read', 'once').ok, false);

  // Grant one once-scoped and one session-scoped folder.
  const g1 = runtime.grantFolder(job, onceDir, 'read', 'once');
  const g2 = runtime.grantFolder(job, sessDir, 'write', 'session');
  assert.equal(g1.ok, true);
  assert.equal(g1.access, 'read');
  assert.equal(g1.scope, 'once');
  assert.equal(g2.ok, true);
  assert.equal(g2.access, 'write');
  assert.equal(g2.scope, 'session');
  assert.equal(granted.length, 2);
  assert.equal(granted[0].mode, 'rx');
  assert.equal(granted[1].mode, 'rw');

  // Verify metaInfo() shape.
  const meta = runtime.metaInfo();
  assert.equal(meta.platform, 'win32');
  assert.equal(meta.win, true);
  assert.equal(meta.defaultIsolation, 'auto');
  assert.equal(meta.container.available, false);
  assert.deepEqual(meta.container.agents, { claude: false, codex: false, antigravity: false });

  // Verify spawnForJob wraps bin/args, merges case-insensitive Path->PATH on win32, and strips SERVER_ONLY_ENV.
  runtime.spawnForJob(job, 'claude.exe', ['-p', 'hi'], {
    cwd: workDir,
    env: { GITHUB_TOKEN: 'private', AGENT_CHAT_JOB: 'j1', Path: 'C:\\old', LIVE_VIEW_TOKEN: 'leaked', CLUSTER_TOKEN: 'leaked' },
  });
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].exe, 'C:\\mock\\acc-sandbox.exe');
  assert.deepEqual(spawned[0].args, ['--appcontainer', '--sid', 'acc-conv-1', '--', 'claude.exe', '-p', 'hi']);
  assert.equal(spawned[0].opts.env.GITHUB_TOKEN, undefined);
  assert.equal(spawned[0].opts.env.AGENT_CHAT_JOB, 'j1');
  assert.equal(spawned[0].opts.env.LIVE_VIEW_TOKEN, undefined);
  assert.equal(spawned[0].opts.env.CLUSTER_TOKEN, undefined);
  assert.equal(spawned[0].opts.env.Path, undefined);
  assert.equal(spawned[0].opts.env.PATH, 'C:\\mock\\bin');
  assert.equal(spawned[0].opts.env.AGENT_CHAT_SANDBOX_TIER, 'win');

  // finishTurn revokes ONLY onceDir, preserves sessDir, and leaves base isolation untouched.
  await runtime.finishTurn(job);
  assert.equal(job.sandbox, null);
  assert.equal(job.sandboxEnv, null);
  assert.equal(job.isolation, 'auto');
  assert.equal(convSettings.isolation, 'auto');
  assert.equal(revoked.length, 1);
  assert.equal(revoked[0].folder, g1.path);
  assert.equal(runtime.getSessionGrants('conv-1').length, 1);
  assert.equal(runtime.getSessionGrants('conv-1')[0].path, g2.path);

  // Next turn in the same conversation passes preserved session grants to prepareWinSandboxTurn.
  const nextJob = { id: 'j1b', root: 'conv-1', agent: 'claude', cwd: workDir, mode: 'safe', isolation: convSettings.isolation };
  assert.equal((await runtime.prepareTurn(nextJob)).ok, true);
  assert.deepEqual(prepCalls[1].opts.extraGrants, [{ path: g2.path, access: 'write' }]);
  await runtime.finishTurn(nextJob);

  // Host tier wraps child in buildHostJobArgs when winSandbox binary is available.
  const hostJob = { id: 'j-host', root: 'conv-host', agent: 'claude', cwd: workDir, mode: 'safe', isolation: 'host' };
  assert.equal((await runtime.prepareTurn(hostJob)).ok, true);
  assert.equal(hostJob.effectiveTier, 'host');
  runtime.spawnForJob(hostJob, 'claude.exe', ['--version'], { cwd: workDir });
  assert.equal(spawned[1].exe, 'C:\\mock\\acc-sandbox.exe');
  assert.deepEqual(spawned[1].args, ['--host-job', '--', 'claude.exe', '--version']);
  await runtime.finishTurn(hostJob);

  // cleanupConversation clears session grants and delegates to winSandbox.
  const cleanup = runtime.cleanupConversation('conv-1');
  assert.equal(cleanup.ok, true);
  assert.equal(cleaned.length, 1);
  assert.equal(runtime.getSessionGrants('conv-1').length, 0);

  // brokerExec rejects container tier and executes host tier with 64KB cap.
  const badBroker = await runtime.brokerExec(job, { command: 'echo hi', tier: 'container' });
  assert.equal(badBroker.ok, false);

  const realHostRuntime = createSandboxRuntime({
    STATE_DIR: stateDir,
    APP_ROOT: baseDir,
    PORT: 47862,
    winSandbox: null,
    wslSandbox: mockWslSandbox,
  });
  const bigRes = await realHostRuntime.brokerExec(
    { cwd: workDir },
    {
      command: process.platform === 'win32' ? '[Console]::Write("A" * 80000)' : 'head -c 80000 /dev/zero | tr "\\0" "A"',
      cwd: workDir,
      tier: 'host',
      // This checks the byte cap. Allow a cold PowerShell start under CI load.
      timeoutMs: 60000,
    },
  );
  assert.equal(bigRes.ok, true, bigRes.error || bigRes.stderr.slice(0, 256));
  assert.equal(bigRes.exitCode, 0);
  assert.equal(Buffer.byteLength(bigRes.stdout, 'utf8'), 65536);

  // Disabling isolation reports the actual host execution tier.
  const prevDisable = process.env.AGENT_CHAT_SANDBOX_DISABLE;
  process.env.AGENT_CHAT_SANDBOX_DISABLE = '1';
  try {
    const disJob = { id: 'j2', root: 'conv-2', agent: 'claude', cwd: workDir, mode: 'safe', isolation: 'auto' };
    const disPrep = await runtime.prepareTurn(disJob);
    assert.equal(disPrep.ok, true);
    assert.equal(disJob.isolation, 'auto');
    assert.equal(disJob.effectiveTier, 'host');
    assert.deepEqual(disJob.sandbox, { disabled: true, tier: 'host' });
    assert.equal(disJob.sandbox.disabled, true);
    runtime.spawnForJob(disJob, 'claude.exe', ['--help'], { cwd: workDir });
    const lastSpawn = spawned[spawned.length - 1];
    assert.equal(lastSpawn.exe, 'claude.exe');
    assert.deepEqual(lastSpawn.args, ['--help']);
  } finally {
    if (prevDisable === undefined) delete process.env.AGENT_CHAT_SANDBOX_DISABLE;
    else process.env.AGENT_CHAT_SANDBOX_DISABLE = prevDisable;
  }

  // rewritePathForHost maps container paths back to Windows host paths.
  assert.equal(
    runtime.rewritePathForHost({ effectiveTier: 'container', cwd: 'C:\\proj\\demo' }, '/workspace/src/a.js'),
    'C:\\proj\\demo\\src\\a.js',
  );
  assert.equal(
    runtime.rewritePathForHost({ effectiveTier: 'win', cwd: 'C:\\proj\\demo' }, '/workspace/src/a.js'),
    '/workspace/src/a.js',
  );
});

test('LIVE WSL2 probe reports only native Linux paths', { skip: process.platform !== 'win32' }, t => {
  const caps = probeWslCapabilities({ timeoutMs: 45000 }); // include a cold WSL2 start in this live test
  if (!caps.available) return t.skip(caps.reason || 'WSL2/bwrap unavailable');
  assert.ok(caps.distro);
  for (const bin of [caps.bwrapPath, caps.nodePath, ...Object.values(caps.agents).filter(Boolean)]) {
    assert.match(bin, /^\//);
    assert.doesNotMatch(bin, /^\/mnt\//);
  }
});

test('LIVE WSL2 bwrap enforces filesystem/interop isolation, readonly vs safe workspace, and Unix-socket MCP bridge ACL', {
  skip: process.platform !== 'win32',
}, async t => {
  const caps = probeWslCapabilities({ timeoutMs: 45000 }); // include a cold WSL2 start in this live test
  if (!caps.available) return t.skip(caps.reason || 'WSL2/bwrap unavailable');

  const workDir = makeTempDir(t, 'acc-wsl-live-');
  const grantDir = makeTempDir(t, 'acc-wsl-grant-');
  fs.writeFileSync(path.join(workDir, 'seed.txt'), 'seed-ok\n', 'utf8');
  fs.writeFileSync(path.join(grantDir, 'note.txt'), 'grant-ok\n', 'utf8');

  const { port, received } = await startMockHostServer(t);

  const stateDir = makeTempDir(t, 'acc-wsl-test-state-');
  const accountAuthDir = path.join(stateDir, 'profile');
  const uploads = path.join(stateDir, 'uploads', 'day');
  fs.mkdirSync(accountAuthDir);
  fs.mkdirSync(uploads, { recursive: true });
  const attachment = path.join(uploads, 'note.txt');
  fs.writeFileSync(attachment, 'attached');
  fs.writeFileSync(path.join(uploads, 'unrelated.txt'), 'not attached');
  fs.writeFileSync(path.join(accountAuthDir, '.credentials.json'), 'test profile');

  // 1) Readonly turn: verify no /mnt/c, WSLInterop blocked, readonly blocks writes, relay forwards allowed & blocks disallowed.
  const roPrep = await prepareWslContainerTurn(
    { id: 'live-ro', agent: 'claude', cwd: workDir, mode: 'readonly', attachments: [{ path: attachment }] },
    { wsl: caps, stateDir, accountAuthDir, accountId: 'test', mcpPort: port, hooksDir: path.resolve(__dirname, '../hooks') },
  );
  assert.equal(roPrep.ok, true, roPrep.error);
  t.after(async () => { await roPrep.close(); });

  const probeInsideScript = `
    const fs = require('node:fs');
    const http = require('node:http');
    const cp = require('node:child_process');

    function postSock(routePath, bodyObj) {
      return new Promise((resolve, reject) => {
        const data = JSON.stringify(bodyObj);
        const req = http.request({
          socketPath: process.env.AGENT_CHAT_PIPE,
          path: routePath,
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(data),
            'x-agent-chat': '1',
            'x-agent-key': 'turn-secret-key',
          },
        }, res => {
          let s = '';
          res.on('data', c => s += c);
          res.on('end', () => resolve({ status: res.statusCode, body: s, headers: res.headers }));
        });
        req.on('error', reject);
        req.end(data);
      });
    }

    (async () => {
      const mntCExists = fs.existsSync('/mnt/c');
      const initExists = fs.existsSync('/init');
      const runWslExists = fs.existsSync('/run/WSL');
      const binfmtEntries = (() => {
        try { return fs.readdirSync('/proc/sys/fs/binfmt_misc'); } catch { return ['ERR']; }
      })();
      const seedContent = fs.readFileSync('/workspace/seed.txt', 'utf8').trim();
      const hooksMounted = fs.existsSync('/opt/acc-hooks/approval-mcp.js');
      const auth = fs.readFileSync(process.env.HOME + '/.claude/.credentials.json', 'utf8');
      const attached = fs.readFileSync(process.argv[1], 'utf8');
      const attachedCount = fs.readdirSync('/run/acc-attachments').length;
      let attachmentProtected = false;
      try { fs.writeFileSync(process.argv[1], 'no'); } catch { attachmentProtected = true; }

      // Test WSLInterop .exe execution is blocked.
      fs.writeFileSync('/tmp/fake.exe', Buffer.from('MZ' + '\\0'.repeat(64)), { mode: 0o755 });
      let exeBlocked = false;
      let exeErrCode = '';
      try {
        cp.execFileSync('/tmp/fake.exe', { timeout: 3000 });
      } catch (e) {
        exeBlocked = true;
        exeErrCode = e.code || String(e.status);
      }

      // Test readonly workspace blocks writes.
      let writeBlocked = false;
      let writeErrCode = '';
      try {
        fs.writeFileSync('/workspace/x.txt', 'nope');
      } catch (e) {
        writeBlocked = true;
        writeErrCode = e.code || '';
      }

      // Test MCP Unix-socket relay: allowed route succeeds, disallowed routes return 403.
      const askRes = await postSock('/api/approval/ask', { jobId: 'live-ro', tool_name: 'Read' });
      const decideRes = await postSock('/api/approval/decide', { id: 'card-1', allow: true });
      const delegateRes = await postSock('/api/agent/delegate', { jobId: 'live-ro' });
      const windowAttempts = [];
      for (const route of ['/api/send', '/api/relay', '/api/fork', '/api/review', '/api/agent/delegate/run']) {
        const res = await postSock(route, { jobId: 'live-ro', as_user_instruction: true });
        windowAttempts.push(res.status);
      }
      const traversalRes = await postSock('/api/agent/../approval/decide', { id: 'card-1', allow: true });

      console.log(JSON.stringify({
        home: process.env.HOME,
        pipe: process.env.AGENT_CHAT_PIPE,
        tier: process.env.AGENT_CHAT_SANDBOX_TIER,
        wslInteropEnv: process.env.WSL_INTEROP || null,
        leakedSecret: process.env.LIVE_VIEW_TOKEN || null,
        mntCExists,
        initExists,
        runWslExists,
        binfmtEntries,
        seedContent,
        hooksMounted, auth, attached, attachedCount, attachmentProtected,
        exeBlocked,
        exeErrCode,
        writeBlocked,
        writeErrCode,
        askRes,
        decideRes,
        delegateRes, traversalRes, windowAttempts,
        sender: JSON.parse(process.env.AGENT_CHAT_PROMPT_SOURCE || 'null'),
      }));
    })().catch(e => { console.error(e); process.exit(1); });
  `;

  // Verify relay socket has 0600 permissions inside WSL.
  const sockPermRun = await runWsl(
    ['-d', caps.distro, '--exec', '/usr/bin/stat', '-c', '%a', roPrep.socketPathWsl],
    5000,
  );
  assert.equal(sockPermRun.status, 0);
  assert.equal(sockPermRun.stdout.trim(), '600', 'relay socket must be mode 0600');

  const roArgs = roPrep.buildSpawnArgs(
    caps.nodePath,
    ['-e', probeInsideScript, roPrep.attachmentMap[attachment]],
    { AGENT_CHAT_JOB: 'live-ro', LIVE_VIEW_TOKEN: 'must-not-leak',
      AGENT_CHAT_PROMPT_SOURCE: JSON.stringify({ kind: 'delegate', agent: 'codex', number: 2 }) },
  );
  const roRun = await runWsl(roArgs, 15000);
  assert.equal(roRun.status, 0, `readonly bwrap failed: timedOut=${roRun.timedOut} stderr=${roRun.stderr}`);

  const out = JSON.parse(roRun.stdout.trim());
  assert.equal(out.home, '/home/sandbox');
  assert.equal(out.pipe, '/run/acc-mcp.sock');
  assert.equal(out.tier, 'container');
  assert.equal(out.wslInteropEnv, null);
  assert.equal(out.leakedSecret, null);
  assert.equal(out.mntCExists, false, '/mnt/c MUST NOT exist inside container');
  assert.equal(out.initExists, false, '/init MUST NOT exist inside container');
  assert.equal(out.runWslExists, false, '/run/WSL MUST NOT exist inside container');
  assert.deepEqual(out.binfmtEntries, [], '/proc/sys/fs/binfmt_misc MUST be masked empty');
  assert.equal(out.seedContent, 'seed-ok');
  assert.equal(out.hooksMounted, true);
  assert.equal(out.auth, 'test profile');
  assert.equal(out.attached, 'attached');
  assert.equal(out.attachedCount, 1);
  assert.equal(out.attachmentProtected, true);
  assert.equal(out.exeBlocked, true, 'Windows .exe execution via WSLInterop MUST be blocked');
  assert.equal(out.writeBlocked, true, 'readonly mode MUST block writing /workspace/x.txt');
  assert.equal(fs.existsSync(path.join(workDir, 'x.txt')), false);

  // Verify relay allowed /api/approval/ask and blocked /api/approval/decide + traversal before reaching host server.
  assert.equal(out.askRes.status, 200);
  assert.equal(out.askRes.headers['set-cookie'], undefined);
  assert.equal(out.askRes.headers['x-private'], undefined);
  assert.equal(out.askRes.headers['cache-control'], 'no-store');
  assert.ok(Object.keys(out.askRes.headers).every(k =>
    ['content-type', 'content-length', 'cache-control', 'transfer-encoding', 'connection'].includes(k)));
  const askJson = JSON.parse(out.askRes.body);
  assert.equal(askJson.behavior, 'allow');
  assert.equal(askJson.echoedPath, '/api/approval/ask');
  assert.equal(out.decideRes.status, 403);
  assert.equal(out.delegateRes.status, 403);
  assert.deepEqual(out.windowAttempts, [403,403,403,403,403]);
  assert.deepEqual(out.sender, { kind: 'delegate', agent: 'codex', number: 2 });
  assert.equal(out.traversalRes.status, 403);
  assert.equal(received.length, 1, 'disallowed routes MUST NEVER reach host HTTP server');
  assert.equal(received[0].url, '/api/approval/ask');
  assert.equal(received[0].headers['x-agent-key'], 'turn-secret-key');

  const sockPathRo = roPrep.socketPathWsl;
  const homePathRo = roPrep.homeWsl;
  await roPrep.close();

  // Verify socket and temp container home were cleaned up in WSL.
  const chkClean = await runWsl(
    ['-d', caps.distro, '--exec', '/bin/sh', '-c', 'test ! -e "$1" && test ! -e "$2"', '--', sockPathRo, homePathRo],
    5000,
  );
  assert.equal(chkClean.status, 0, 'relay socket and isolated home must be removed on close()');

  // 2) Safe turn with extra read-only grant: verify writing /workspace/x.txt succeeds, grant is readable, /mnt/c still absent.
  const safePrep = await prepareWslContainerTurn(
    { id: 'live-safe', agent: 'claude', cwd: workDir, mode: 'safe' },
    {
      wsl: caps,
      bridge: false,
      homeDir: stateDir,
      grants: [{ pathWin: grantDir, name: 'extra', mode: 'rx' }],
    },
  );
  assert.equal(safePrep.ok, true, safePrep.error);
  t.after(async () => { await safePrep.close(); });

  const safeScript = `
    const fs = require('node:fs');
    fs.writeFileSync('/workspace/x.txt', 'written-from-bwrap', 'utf8');
    const grantVal = fs.readFileSync('/mnt/grants/extra/note.txt', 'utf8').trim();
    let grantWriteBlocked = false;
    try { fs.writeFileSync('/mnt/grants/extra/bad.txt', 'no'); } catch { grantWriteBlocked = true; }
    console.log(JSON.stringify({
      grantVal,
      grantWriteBlocked,
      mntCExists: fs.existsSync('/mnt/c'),
    }));
  `;
  const safeArgs = safePrep.buildSpawnArgs(caps.nodePath, ['-e', safeScript], {});
  const safeRun = await runWsl(safeArgs, 15000);
  assert.equal(safeRun.status, 0, `safe bwrap failed: timedOut=${safeRun.timedOut} stderr=${safeRun.stderr}`);

  const safeOut = JSON.parse(safeRun.stdout.trim());
  assert.equal(safeOut.grantVal, 'grant-ok');
  assert.equal(safeOut.grantWriteBlocked, true);
  assert.equal(safeOut.mntCExists, false);
  assert.equal(fs.readFileSync(path.join(workDir, 'x.txt'), 'utf8'), 'written-from-bwrap');

  // 3) Verify native Linux claude CLI runs inside container via --ro-bind mount without exposing host $HOME.
  if (caps.agents.claude) {
    const claudeRun = await runWsl(safePrep.buildSpawnArgs(caps.agents.claude, ['--version'], {}), 15000);
    assert.equal(claudeRun.status, 0, 'claude --version inside bwrap failed: ' + claudeRun.stderr);
    assert.match(claudeRun.stdout, /Claude Code/i);
  }

  await safePrep.close();

  // 4) End-to-end live container turn via createSandboxRuntime (prepareTurn -> spawnForJob -> finishTurn).
  const rt = createSandboxRuntime({
    STATE_DIR: makeTempDir(t, 'acc-rt-state-'),
    APP_ROOT: path.resolve(__dirname, '..'),
    PORT: port,
    winSandbox: null,
  });
  const rtMeta = rt.metaInfo();
  assert.equal(rtMeta.container.available, true);
  assert.equal(rtMeta.container.distro, caps.distro);
  for (const [agent, bin] of Object.entries(caps.agents)) {
    assert.equal(rtMeta.container.agents[agent], !!bin);
    if (bin) assert.doesNotMatch(bin, /^\/mnt\//);
  }
  const nativeAgent = Object.keys(caps.agents).find(k => caps.agents[k]);
  if (!nativeAgent) return t.diagnostic('No native CLI available for the optional runtime smoke check');

  const rtJob = { id: 'live-rt', root: 'conv-live', agent: nativeAgent, cwd: workDir, mode: 'bypass', isolation: 'auto' };
  const rtPrep = await rt.prepareTurn(rtJob, { homeDir: stateDir });
  assert.equal(rtPrep.ok, true, rtPrep.error);
  assert.equal(rtJob.effectiveTier, 'container');
  t.after(async () => { await rt.finishTurn(rtJob); });

  const rtChild = rt.spawnForJob(rtJob, caps.nodePath, ['-e', 'console.log(process.env.AGENT_CHAT_SANDBOX_TIER + ":" + process.env.AGENT_CHAT_JOB + ":" + (process.env.LIVE_VIEW_TOKEN || "clean"))'], {
    cwd: workDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { AGENT_CHAT_JOB: 'live-rt', LIVE_VIEW_TOKEN: 'secret' },
  });
  const rtStdout = await new Promise((resolve, reject) => {
    let s = '';
    rtChild.stdout.setEncoding('utf8');
    rtChild.stdout.on('data', d => { s += d; });
    rtChild.on('error', reject);
    rtChild.on('close', code => code === 0 ? resolve(s.trim()) : reject(new Error('exit ' + code)));
  });
  assert.equal(rtStdout, 'container:live-rt:clean');
  const rtSock = rtJob.sandbox.socketPathWsl;
  const rtHome = rtJob.sandbox.homeWsl;
  await rt.finishTurn(rtJob);
  assert.equal(rtJob.sandbox, null);
  const rtClean = await runWsl(
    ['-d', caps.distro, '--exec', '/bin/sh', '-c', 'test ! -e "$1" && test ! -e "$2"', '--', rtSock, rtHome],
    5000,
  );
  assert.equal(rtClean.status, 0, 'finishTurn must remove container relay socket and isolated home');
});

test('host Git rejects dangerous repository and worktree config before snapshots, versions or push', async t => {
  const { hostGitFlags, createSnapshots } = require('../src/server/snapshots');
  const { WorkVersions } = require('../src/versions/work-versions');
  const { CatalogManager } = require('../src/studio/vcs/studio-catalog');
  const cwd = makeTempDir(t);
  const dot = path.join(cwd, '.git');
  fs.mkdirSync(dot);
  const subdir = path.join(cwd, 'src');
  fs.mkdirSync(subdir);
  const bad = [
    '[core]\n fsmonitor = true', '[CORE] hooksPath = ignored', '[core]\n sshCommand = ignored',
    '[core]\n pager = ignored', '[core]\n editor = ignored', '[credential]\n helper = ignored',
    '[url "test"]\n insteadOf = ignored', '[remote "origin"]\n pushurl = ignored',
    '[filter "test"]\n clean = ignored', '[include]\n path = ignored', '[includeIf "onbranch:x"]\n path = ignored',
  ];
  let calls = 0;
  const snapshots = createSnapshots({ stateDir: cwd, T: s => s, git: async () => { calls++; return { code: 1 }; } });
  for (const file of ['config', 'config.worktree']) {
    const config = path.join(dot, file);
    for (const value of bad) {
      fs.writeFileSync(config, '\uFEFF' + value + '\n');
      assert.throws(() => hostGitFlags(subdir), /Unsafe Git/);
      assert.ok((await snapshots.takeSnapshot(subdir, {})).skipped);
      assert.equal(WorkVersions.prototype.snapshotGit.call({}, cwd), null);
      assert.throws(() => CatalogManager.prototype.syncGitRemote.call({}, 'test', { folder: cwd }), /Unsafe Git/);
    }
    fs.unlinkSync(config);
  }
  assert.equal(calls, 0);
  assert.equal(fs.existsSync(path.join(cwd, '.agentchat-project.json')), false);
  fs.writeFileSync(path.join(dot, 'config'), '[core]\n bare = false\n');
  const flags = hostGitFlags(cwd);
  for (const key of ['core.fsmonitor=false', 'core.hooksPath=', 'core.sshCommand=', 'credential.helper=']) {
    assert.equal(flags[flags.indexOf(key) - 1], '-c');
  }
  const linked = makeTempDir(t);
  const nested = path.join(dot, 'worktrees', 'linked');
  fs.mkdirSync(nested, { recursive: true });
  fs.writeFileSync(path.join(linked, '.git'), 'gitdir: ' + nested + '\n');
  fs.writeFileSync(path.join(nested, 'commondir'), '../..\n');
  assert.deepEqual(hostGitFlags(linked), flags);
  fs.writeFileSync(path.join(dot, 'config'), bad[0]);
  assert.throws(() => hostGitFlags(linked), /Unsafe Git/);
});

test('Python gate isolates py_compile and marks Python startup files for review', async t => {
  const gate = require('../src/studio/ops/studio-gate');
  const { findBin } = require('../src/studio/ops/studio-bins');
  const objects = require('../src/studio/core/studio-objects');
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  objects.initObjects(db);
  db.exec('CREATE TABLE objects(hash TEXT PRIMARY KEY, body BLOB NOT NULL)');
  const v = { db, object: key => objects.read(db, key) };
  const trap = objects.put(db, Buffer.from('raise RuntimeError("must only compile")\n'));
  const files = { 'py_compile.py': trap, 'sitecustomize.py': trap, 'lib/usercustomize.py': trap };
  assert.deepEqual(gate.findProtectedChanges({}, files), Object.keys(files));
  const python = findBin('python') || findBin('py');
  if (!python) return t.skip('Python unavailable');
  // Verify the isolated standard library first. On a cold runner the first
  // interpreter start can consume the gate's entire compile budget.
  execFileSync(python, ['-I', '-c', 'import py_compile'], {
    cwd: makeTempDir(t), windowsHide: true, timeout: 60000, stdio: 'pipe',
  });
  const check = () => gate.check(v, { files: {} }, { files }, { gates: { allowNoTests: true } });
  const valid = await check();
  assert.equal(valid.ok, true, JSON.stringify(valid.steps));
  assert.ok(valid.steps.some(step => step.name.includes('Python') && step.ok));
  files['broken.py'] = objects.put(db, Buffer.from('def broken(:\n'));
  assert.equal((await check()).ok, false);
});

test('sandbox tiers reject the home, roots, secrets, browser data and blocked directories', async t => {
  const win = require('../src/sandbox/win-sandbox');
  const home = os.homedir(), base = makeTempDir(t);
  const stateDir = path.join(base, 'state'), tokenDir = path.join(base, 'tokens');
  const blocked = path.join(base, 'excluded');
  for (const d of [stateDir, tokenDir, blocked]) fs.mkdirSync(d);
  const opts = { stateDir, tokenDir, blockedDirs: [blocked], wsl: { available: true } };
  for (const cwd of [home, path.dirname(home), path.parse(base).root, base, stateDir, tokenDir, blocked,
    path.join(home, '.ssh'), path.join(home, '.aws'), path.join(home, '.gnupg'),
    path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Google', 'Chrome', 'User Data')]) {
    for (const result of [win.prepareWinSandboxTurn({ cwd }, opts), await prepareWslContainerTurn({ cwd }, opts)]) {
      assert.equal(result.ok, false);
      assert.match(result.error, /Host/i);
    }
  }
});

test('only the verified Studio checkout can be a sandbox cwd under work state', async t => {
  const win = require('../src/sandbox/win-sandbox');
  const state = makeTempDir(t);
  const work = path.join(state, 'work'), area = path.join(work, 'projects');
  const copy = path.join(area, 'verified'), sibling = path.join(area, 'sibling');
  const token = path.join(work, 'tokens'), blocked = path.join(work, 'private');
  const child = path.join(copy, 'src');
  const secrets = ['.ssh', '.aws', '.gnupg'].map(name => path.join(work, name));
  for (const dir of [child, sibling, token, blocked, ...secrets]) fs.mkdirSync(dir, { recursive: true });
  const previous = process.env.WORK_VERSION_STATE_DIR;
  process.env.WORK_VERSION_STATE_DIR = work;
  t.after(() => {
    if (previous === undefined) delete process.env.WORK_VERSION_STATE_DIR;
    else process.env.WORK_VERSION_STATE_DIR = previous;
  });
  const verify = dir => dir === copy;
  const calls = [];
  const deps = {
    STATE_DIR: state, WORK_STATE_DIR: work, TOKEN_DIR: token, platform: 'win32',
    blockedDirs: [state, work, blocked],
    winSandbox: {
      ensureWinSandboxBinary: () => ({ available: true, binPath: 'runner' }),
      prepareWinSandboxTurn: (job, opts) => {
        calls.push(opts);
        const dirs = [opts.stateDir, opts.tokenDir, ...opts.blockedDirs];
        assert.equal(win.sandboxCwd(job.cwd, dirs), copy);
        for (const dir of [state, work, area, sibling, child, token, blocked]) {
          assert.equal(win.isForbiddenSandboxCwd(dir, dirs), true);
        }
        return { ok: true };
      },
    },
    wslSandbox: {
      probeWslCapabilities: () => ({ available: true, distro: 'test', nodePath: '/usr/bin/node',
        agents: { codex: '/usr/bin/codex' } }),
      prepareWslContainerTurn: (job, opts) => prepareWslContainerTurn(job, {
        ...opts, bridge: false, spawnSync: () => ({ status: 0 }),
      }),
    },
  };
  const runtime = createSandboxRuntime({ ...deps, isVerifiedCopy: verify });
  const job = cwd => ({ cwd, agent: 'codex', isolation: 'win', account: { generation: 'first' } });
  const accepted = job(copy);
  assert.equal((await runtime.prepareTurn(accepted)).ok, true);
  assert.equal(calls[0].accountGeneration, 'first');
  for (const dir of [work, sibling, area, child]) {
    assert.equal(runtime.grantFolder(accepted, dir, 'read', 'session').ok, false);
    assert.equal((await runtime.prepareTurn(job(dir))).ok, false);
  }
  await runtime.finishTurn(accepted);
  for (const dir of [state, work, token, blocked, ...secrets]) {
    assert.equal((await runtime.prepareTurn(job(dir), { isVerifiedCopy: () => true })).ok, false);
  }
  for (const isVerifiedCopy of [() => false, () => { throw Error('offline'); }, async () => true]) {
    assert.equal((await runtime.prepareTurn(job(copy), { isVerifiedCopy })).ok, false);
  }
  const byTurn = createSandboxRuntime(deps);
  assert.equal((await byTurn.prepareTurn(job(copy))).ok, false);
  const replacement = job(copy);
  assert.equal((await byTurn.prepareTurn(replacement, { isVerifiedCopy: verify, accountGeneration: 'next' })).ok, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].accountGeneration, 'next');
  await byTurn.finishTurn(replacement);
  if (process.platform === 'win32') {
    const container = { cwd: copy, agent: 'codex', isolation: 'container' };
    const prep = await runtime.prepareTurn(container);
    assert.equal(prep.ok, true, prep.error);
    assert.equal(container.sandbox.cwdWsl, toWslPath(copy));
    assert.ok(!container.sandbox.args.includes(toWslPath(work)));
    await runtime.finishTurn(container);
  }
});

test('win restores session read after once write and terminates every separate pipe-less broker', async t => {
  const cwd = makeTempDir(t);
  const extra = makeTempDir(t);
  const modes = [], spawned = [], closed = [], cleaned = [];
  const runtime = createSandboxRuntime({
    platform: 'win32', STATE_DIR: makeTempDir(t),
    getSettings: () => ({ defaults: { isolation: 'container' } }),
    cleanChildEnv: () => ({ AGENT_CHAT_PIPE: 'private', AGENT_CHAT_KEY: 'private', GITHUB_TOKEN: 'private' }),
    wslSandbox: { probeWslCapabilities: () => ({ available: false }) },
    winSandbox: {
      ensureWinSandboxBinary: () => ({ available: true, binPath: 'runner' }),
      grantFolder: (dir, sid, folder, mode) => { modes.push([sid, mode]); return { ok: true }; },
      revokeFolder: () => { modes.push('revoked'); },
      prepareWinSandboxTurn: (job, opts) => {
        assert.equal(opts.broker, true);
        assert.equal(opts.mcpPort, 0);
        return { ok: true, sidName: job.id, binPath: 'runner', args: ['--sid-name', job.id], close: () => closed.push(job.id) };
      },
      cleanupConversationSandbox: (dir, key) => { cleaned.push(key); return { ok: true }; },
    },
    spawnModel: (exe, args, opts) => {
      const child = new EventEmitter();
      child.kill = () => child.emit('close', 1);
      spawned.push({ exe, args, opts, child });
      return child;
    },
  });
  assert.equal(runtime.metaInfo().defaultIsolation, 'container');
  const main = { id: 'main', cwd, sandbox: { tier: 'win', sidName: 'main', convKey: 'root',
    args: ['--pipe-name', 'main'], binPath: 'runner' } };
  if (process.platform === 'win32') {
    assert.ok(runtime.grantFolder(main, extra, 'read', 'session').ok);
    assert.ok(runtime.grantFolder(main, extra, 'write', 'once').ok);
    assert.equal(main.sandbox.onceGrants[0].prevAccess, 'read');
  }
  const promises = [1, 2].map(() => runtime.brokerExec(main, { command: 'echo test' }));
  assert.equal(main.brokerChildren.size, 2);
  assert.notEqual(spawned[0].args[1], spawned[1].args[1]);
  for (const { args, opts } of spawned) {
    assert.ok(!args.includes('--pipe-name') && !args.includes('main'));
    assert.equal(opts.env.AGENT_CHAT_PIPE, undefined);
    assert.equal(opts.env.AGENT_CHAT_KEY, undefined);
    assert.equal(opts.env.GITHUB_TOKEN, undefined);
  }
  await runtime.finishTurn(main);
  await Promise.all(promises);
  assert.equal(main.brokerChildren.size, 0);
  assert.equal(closed.length, 2);
  if (process.platform === 'win32') assert.deepEqual(modes, [['main', 'rx'], ['main', 'rw'], ['main', 'rx']]);
  runtime.registerProfileKey('root', 'first');
  runtime.registerProfileKey('root', 'second');
  runtime.cleanupConversation('root');
  assert.deepEqual(cleaned, ['root', 'first', 'second']);
});

test('container grants expire once, resist junction swaps, and expose only mapped attachments', {
  skip: process.platform !== 'win32',
}, async t => {
  const cwd = makeTempDir(t), extra = makeTempDir(t), replacement = makeTempDir(t);
  const stateDir = makeTempDir(t), accountAuthDir = makeTempDir(t);
  const link = path.join(makeTempDir(t), 'link');
  fs.symlinkSync(extra, link, 'junction');
  const upload = path.join(stateDir, 'uploads', 'day');
  fs.mkdirSync(upload, { recursive: true });
  const file = path.join(upload, 'image.png');
  fs.writeFileSync(file, 'selected');
  fs.writeFileSync(path.join(upload, 'unselected.png'), 'private');
  const caps = {
    available: true, distro: 'test', nodePath: '/home/example/.nvm/bin/node',
    agents: { codex: '/usr/bin/codex' },
  };
  const calls = [];
  const opts = {
    bridge: false, stateDir, wsl: caps,
    spawnSync: (bin, args) => { calls.push(args); return { status: 0 }; },
  };
  const job = { root: 'container-conv', agent: 'codex', cwd, isolation: 'container', accountId: 'selected' };
  assert.equal((await prepareWslContainerTurn(job, opts)).ok, false);
  assert.equal((await prepareWslContainerTurn(job, { ...opts, accountAuthDir })).ok, false);
  assert.equal(calls.length, 0);
  fs.writeFileSync(path.join(accountAuthDir, 'auth.json'), 'selected');
  const runtime = createSandboxRuntime({
    STATE_DIR: stateDir, winSandbox: null,
    wslSandbox: {
      ...require('../src/sandbox/wsl-sandbox'),
      probeWslCapabilities: () => caps,
      prepareWslContainerTurn: (j, options) => prepareWslContainerTurn(j, { ...options, ...opts }),
    },
  });
  const first = { ...job, attachments: [{ path: file }] };
  assert.ok((await runtime.prepareTurn(first, { accountAuthDir })).ok);
  assert.ok(calls[0].includes('--profile'));
  assert.ok(calls[0].includes(toWslPath(path.join(accountAuthDir, 'auth.json'))));
  const sb = first.sandbox;
  assert.equal(sb.containerNodePath, path.posix.join('/home/sandbox', '.local/bin/node'));
  assert.match(sb.attachmentMap[file], /^\/run\/acc-attachments\//);
  const mount = sb.args.indexOf('/run/acc-attachments');
  assert.equal(sb.args[mount - 2], '--ro-bind');
  const staged = toWinPath(sb.args[mount - 1]);
  assert.deepEqual(fs.readdirSync(staged), [path.posix.basename(sb.attachmentMap[file])]);
  assert.equal(runtime.grantFolder(first, link, 'read', 'session').ok, true);
  assert.equal(runtime.grantFolder(first, extra, 'write', 'once').ok, true);
  assert.equal(runtime.grantFolder(first, cwd, 'read', 'session').ok, true);
  assert.equal(runtime.getSessionGrants(job.root)[0].realPath, fs.realpathSync.native(extra));
  assert.ok(!sb.buildSpawnArgs().includes(toWslPath(extra)));
  await runtime.finishTurn(first);
  assert.equal(fs.existsSync(staged), false);
  const second = { ...job };
  assert.ok((await runtime.prepareTurn(second, { accountAuthDir })).ok);
  assert.deepEqual(second.sandbox.grants.map(g => g.mode), ['rw']);
  assert.deepEqual(runtime.consumeNextTurnGrants(job.root), []);
  await runtime.finishTurn(second);
  const third = { ...job };
  assert.ok((await runtime.prepareTurn(third, { accountAuthDir })).ok);
  assert.deepEqual(third.sandbox.grants.map(g => g.mode), ['rx']);
  fs.unlinkSync(link);
  assert.ok(!third.sandbox.buildSpawnArgs().includes(toWslPath(extra)));
  fs.symlinkSync(replacement, link, 'junction');
  const changed = third.sandbox.buildSpawnArgs();
  assert.ok(!changed.includes(toWslPath(extra)) && !changed.includes(toWslPath(replacement)));
  await runtime.finishTurn(third);
  const fourth = { ...job };
  assert.ok((await runtime.prepareTurn(fourth, { accountAuthDir })).ok);
  assert.deepEqual(fourth.sandbox.grants, []);
  await runtime.finishTurn(fourth);
});
