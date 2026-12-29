'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const { createWindowHttp } = require('../src/server/window-http');

const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture({ hash = true, busy = '', blocker = null } = {}) {
  const http = createWindowHttp(), calls = [];
  const answer = name => (req, res) => {
    calls.push(name);
    http.json(res, 200, { name });
  };
  const match = name => (req, url) => url.pathname === '/' + name && answer(name);
  const pane = name => ({
    handle(req, res, url) {
      if (url.pathname !== '/' + name) return false;
      answer(name)(req, res);
      return true;
    },
  });
  const deps = {
    releaseUpdate: () => ({
      check: manual => { calls.push(manual ? 'manual' : 'check'); return { ok: true, release: null }; },
      install: data => { calls.push(data); return { status: 200, body: { ok: true } }; },
    }),
    access: {
      HASH_AUTH: hash, authed: req => !req.guest, guest: answer('guest'), logout: answer('logout'),
      rotate: answer('rotate'), changePassword: answer('change'), recoveryCode: answer('code'), logoutAll: answer('all'),
    },
    isLoopback: req => !req.remote, busyReason: () => typeof busy === 'function' ? busy() : busy, restartBlocker: () => blocker,
    scheduleExit: () => calls.push('exit'),
    live: {
      pageBuild: () => '0123456789',
      status() { calls.push('status'); return { generation: 1 }; },
      async apply() { calls.push('apply'); return { status: 200, body: { generation: 2 } }; },
    },
    pageAssets: new Map([['/a.css', { type: 'text/css', body: 'css' }]]), PAGE: 'page',
    i18nScript: () => ({ body: 'script', etag: '"a"' }),
    clusterRoutes: { matchWorker: match('worker'), matchWindow: match('cluster') },
    fileView: pane('file'), terminals: pane('terminal'), browserPane: pane('browser'),
    historyRoutes: { match: match('history'), matchRecords: url => match('records')(null, url), matchExport: match('export') },
    versionRoutes: { match: match('version') }, windowStatus: { match: match('status') },
    agentRoutes: { match: match('agent') }, projectRoutes: { match: match('project') },
    collaborationRoutes: { match: match('team') },
    conversationRoutes: { match: (_, url) => ['/api/setting', '/api/name', '/api/reset', '/api/flag'].includes(url.pathname) && answer('state') },
    jobRoutes: {
      match: (_, url) => url.pathname === '/job' && (async (req, res) => {
        await http.readBody(req);
        answer('job')(req, res);
      }),
    },
  };
  const handle = http.createHandler(deps);
  function start(url, options = {}) {
    const { method = 'POST', headers, guest, remote } = options;
    const req = Object.assign(new PassThrough(), {
      url, method, guest, remote, headers: { host: 'localhost:80', 'x-agent-chat': '1', ...headers },
    });
    const res = {
      headers: {}, ends: 0,
      setHeader(k, v) { this.headers[k] = v; },
      writeHead(code, headers) { this.code = code; this.headersSent = true; Object.assign(this.headers, headers); },
      end(body) { this.ends++; this.body = body; },
    };
    const done = handle(req, res);
    return { req, res, done };
  }
  async function call(url, options = {}) {
    const { req, res, done } = start(url, options);
    await tick();
    req.write(options.body ?? '{}');
    req.end();
    await done;
    return res;
  }
  return { http, deps, calls, start, call };
}

test('only a local window checks an official offer and confirms its exact identity', async () => {
  const { call, calls, deps } = fixture();
  const url = '/api/releases';
  const get = { method: 'GET' };
  assert.equal((await call(url, { ...get, remote: true })).code, 403);
  assert.equal((await call(url, { remote: true })).code, 403);
  assert.equal((await call(url, { ...get, headers: { 'x-agent-chat': '' } })).code, 403);
  assert.equal((await call(url, { headers: { origin: 'https://example.invalid' } })).code, 403);
  deps.access.requireWindowKey = () => false;
  assert.equal((await call(url, { body: '{"check":true}' })).code, 401);
  deps.access.requireWindowKey = () => true;
  for (const body of ['{}', '[]', 'null', '{', '{"url":"main"}', '{"check":true,"force":true}',
    '{"version":"1.2.3","sha":"abc","id":1,"path":"app"}']) {
    assert.equal((await call(url, { body })).code, 400);
  }
  assert.equal((await call(url, { method: 'PUT' })).code, 405);
  assert.deepEqual(calls, []);
  assert.equal((await call(url, get)).code, 200);
  assert.equal((await call(url, { body: '{"check":true}' })).code, 200);
  const data = { version: '1.2.3', id: 12, sha: 'f'.repeat(40) };
  deps.access.hasValidWindowKey = () => false;
  const missing = await call(url, { body: JSON.stringify(data) });
  assert.equal(missing.code, 401);
  assert.equal(JSON.parse(missing.body).windowKeyRequired, true);
  deps.access.hasValidWindowKey = () => true;
  const res = await call(url, { body: JSON.stringify(data) });
  assert.equal(JSON.parse(res.body).pageBuild, '0123456789');
  assert.deepEqual(calls, ['check', 'manual', data]);
});

test('active local turn allows only sign-in and keyed helper routes before window dispatch', async () => {
  const { deps, call } = fixture();
  let checked = 0;
  deps.access.ensureLocalCookie = req => { checked++; req.localWindowVerified = false; };
  deps.access.isLocalWindowVerified = req => req.localWindowVerified;
  deps.agentRoutes.match = (_, url) => url.pathname !== '/api/setting' && ((_req, res) => res.writeHead(202));
  assert.equal((await call('/api/setting', { headers: { origin: 'https://elsewhere' } })).code, 403);
  assert.equal(checked, 0);
  for (const route of ['approval/decide', 'setting', 'instructions', 'ai-accounts', 'token/rotate',
    'restart', 'reload', 'delete', 'restore', 'snapshot', 'gitinit', 'projects', 'export', 'entry', 'meta']) {
    const res = await call('/api/' + route);
    assert.equal(res.code, 401);
    assert.equal(JSON.parse(res.body).ok, false);
  }
  assert.equal(checked, 15);
  for (const route of ['agent/sandbox', 'approval/ask', 'work-branch', 'studio-agent']) {
    assert.equal((await call('/api/' + route, { guest: true })).code, 202);
  }
  assert.equal((await call('/login', { method: 'GET' })).code, 200);
  assert.equal((await call('/api/login')).code, 200);
  assert.equal((await call('/login')).code, 401);
  assert.equal((await call('/api/agent/sandbox', { method: 'GET' })).code, 401);
  assert.equal((await call('/api/setting', { remote: true })).code, 200);
});

test('origin comes before worker authentication, which is separate from the window session', async () => {
  const { call, calls } = fixture();
  const denied = await call('/worker', { guest: true, headers: { origin: 'https://elsewhere' } });
  assert.equal(denied.code, 403);
  assert.equal(denied.headers['X-Frame-Options'], 'DENY');
  assert.equal(denied.headers['X-Content-Type-Options'], 'nosniff');
  assert.equal(denied.headers['Referrer-Policy'], 'no-referrer');
  assert.match(denied.headers['Content-Security-Policy'], /frame-ancestors 'none'/);
  await call('/worker', { guest: true, headers: { origin: 'https://localhost:80' } });
  await call('/agent', { guest: true });
  await call('/agent', { headers: { origin: 'http://localhost:80' } });
  assert.deepEqual(calls, ['worker', 'guest', 'agent']);
});

test('a delayed sign-in navigation returns to the same server only for an existing session', async () => {
  const { call, calls } = fixture();
  const get = (url, opts) => call(url, { method: 'GET', remote: true, ...opts });
  assert.equal(JSON.parse((await get('/login', { guest: true })).body).name, 'guest');
  for (const url of ['/login', '/login?next=//elsewhere']) {
    const r = await get(url);
    assert.equal(r.code, 302);
    assert.equal(r.headers.Location, '/');
    assert.equal(r.headers['Cache-Control'], 'no-store');
    assert.equal(r.headers['Set-Cookie'], undefined);
    assert.equal((await get(r.headers.Location)).body, 'page');
  }
  assert.equal((await get('/login', { headers: { origin: 'https://elsewhere' } })).code, 403);
  assert.equal((await call('/login', { remote: true })).code, 404);
  assert.equal((await get('/login/other')).code, 404);
  assert.deepEqual(calls, ['guest']);
});

test('the shared POST header gate follows the routes with their own checks', async () => {
  const { call, calls } = fixture();
  const headers = { 'x-agent-chat': undefined };
  for (const name of ['cluster', 'version', 'history', 'status', 'file', 'terminal', 'browser', 'records']) {
    await call('/' + name, { headers });
    assert.equal(calls.at(-1), name);
  }
  for (const name of ['agent', 'job', 'export', 'team', 'project']) {
    assert.equal((await call('/' + name, { headers })).code, 403);
    assert.equal((await call('/' + name)).code, 200);
    assert.equal(calls.at(-1), name);
  }
  assert.equal(calls.length, 13);
});

test('password endpoints need a hash session and the POST header', async () => {
  const { call, calls } = fixture(), token = fixture({ hash: false });
  for (const op of ['change-password', 'recovery-code', 'logout-all']) {
    const url = '/api/auth/' + op;
    assert.equal((await call(url, { headers: { 'x-agent-chat': '0' } })).code, 403);
    assert.equal((await token.call(url)).code, 404);
    await call(url);
  }
  await call('/api/token/rotate');
  assert.deepEqual(calls, ['change', 'code', 'all', 'rotate']);
});

test('page, language and CSS responses keep their distinct cache rules', async () => {
  const { call } = fixture();
  const get = (url, headers) => call(url, { method: 'GET', headers });
  for (const url of ['/', '/index.html?x=1']) {
    const page = await get(url);
    assert.equal(page.body, 'page');
    assert.equal(page.headers['Cache-Control'], 'no-store');
  }
  const css = await get('/a.css?v=2');
  assert.equal(css.headers['Content-Type'], 'text/css');
  assert.equal(css.headers['Cache-Control'], 'no-cache');
  const script = await get('/i18n.js');
  assert.equal(script.body, 'script');
  const cached = await get('/i18n.js', { 'if-none-match': script.headers.ETag });
  assert.equal(cached.code, 304);
  assert.equal(cached.body, undefined);
  assert.equal(cached.headers.ETag, '"a"');
  assert.equal((await get('/missing')).code, 404);
});

test('force only bypasses a missing restart loop on the host', async () => {
  const body = '{"force":true}', url = '/api/restart';
  const missing = fixture({ blocker: { error: 'loop', forceable: true } });
  assert.equal((await missing.call(url, { body, remote: true })).code, 403);
  assert.equal((await missing.call(url)).code, 409);
  assert.equal((await missing.call(url, { body })).code, 200);
  assert.equal(missing.http.isRestarting(), true);
  assert.deepEqual(missing.calls, ['exit']);
  for (const item of [fixture({ busy: 'busy' }), fixture({ blocker: { error: 'syntax' } })]) {
    assert.equal((await item.call(url, { body })).code, 409);
    assert.equal(item.http.isRestarting(), false);
    assert.deepEqual(item.calls, []);
  }
});

test('a late body gets exactly one 503 and never resumes its job', async () => {
  const { start, call, calls } = fixture();
  const { req, res } = start('/job');
  await tick();
  req.write('{');
  assert.equal((await call('/api/restart')).code, 200);
  req.write('}');
  req.end();
  await tick();
  assert.equal(res.code, 503);
  assert.equal(res.ends, 1);
  assert.deepEqual(calls, ['exit']);
});

test('a restart blocks new work, allows state saves and stays local to its server', async () => {
  const { call, calls } = fixture(), other = fixture();
  await call('/api/restart');
  for (const path of ['/api/restart', '/job', '/api/token/rotate', '/api/reset/extra']) {
    assert.equal((await call(path)).code, 503);
  }
  for (const path of ['setting', 'name', 'reset', 'flag', 'logout']) {
    assert.equal((await call('/api/' + path)).code, 200);
  }
  assert.equal((await other.call('/job')).code, 200);
  assert.deepEqual(calls, ['exit', 'state', 'state', 'state', 'state', 'logout']);
});

test('body size is inclusive and overflow rejects once while the request drains', async () => {
  const { readBody } = createWindowHttp();
  const a = new PassThrough(), b = new PassThrough(), c = new PassThrough();
  const ok = readBody(a, 3), over = readBody(b, 2), error = readBody(c);
  for (const req of [a, b]) {
    req.write('ab');
    req.write('c');
    req.end();
  }
  c.emit('error', new Error('lost'));
  assert.equal(await ok, 'abc');
  await assert.rejects(over, { status: 413 });
  await assert.rejects(error, /lost/);
});

test('an async route error sends one response, even after headers were written', async () => {
  const { deps, call } = fixture();
  const saved = console.error;
  try {
    console.error = () => {};
    for (const sent of [false, true]) {
      deps.agentRoutes.match = () => async (_, res) => {
        if (sent) res.writeHead(202);
        throw new Error('route failed');
      };
      const response = await call('/agent');
      assert.equal(response.code, sent ? 202 : 500);
      assert.equal(response.ends, 1);
      if (!sent) assert.match(JSON.parse(response.body).error, /route failed/);
    }
  } finally {
    console.error = saved;
  }
});

test('request limits count decoded text consistently at every UTF-8 split', async () => {
  const { readBody } = createWindowHttp();
  const value = '{"text":"봄🔍é"}', bytes = Buffer.from(value);
  for (let i = 1; i < bytes.length; i++) {
    const req = new PassThrough();
    const body = readBody(req, value.length);
    req.write(bytes.subarray(0, i));
    req.end(bytes.subarray(i));
    assert.equal(await body, value);
  }
  const req = new PassThrough();
  const over = readBody(req, value.length - 1);
  for (const byte of bytes) req.write(Buffer.of(byte));
  req.end();
  await assert.rejects(over, { status: 413 });
});

test('a truncated UTF-8 sequence is replaced once when the request ends', async () => {
  const req = new PassThrough();
  const body = createWindowHttp().readBody(req);
  req.write(Buffer.of(0xe2));
  req.end(Buffer.of(0x82));
  assert.equal(await body, '\ufffd');
});

test('live updates require the local session, same origin and explicit window header even for status', async () => {
  const { call, calls } = fixture({ busy: 'running' });
  for (const method of ['GET', 'POST']) {
    for (const opts of [{ remote: true }, { headers: { 'x-agent-chat': '0' } }, { headers: { origin: 'https://elsewhere' } }]) {
      assert.equal((await call('/api/reload', { method, ...opts })).code, 403);
    }
    await call('/api/reload', { guest: true, method });
  }
  assert.equal((await call('/api/reload', { method: 'PUT' })).code, 405);
  for (const body of ['null', '[]', '{', '{"force":true}', '{"path":"x"}', '{"url":"x"}']) {
    assert.equal((await call('/api/reload', { body })).code, 400);
  }
  assert.deepEqual(calls, ['guest', 'guest']);
  assert.equal(JSON.parse((await call('/api/reload', { method: 'GET' })).body).generation, 1);
  assert.equal(JSON.parse((await call('/api/reload')).body).generation, 2);
  assert.equal((await call('/api/restart', { body: '{"force":true}' })).code, 409);
  assert.deepEqual(calls, ['guest', 'guest', 'status', 'apply']);
});

test('a live update with an unfinished request body cannot pass a normal restart', async () => {
  const { start, call, calls } = fixture();
  const late = start('/api/reload');
  late.req.write('{');
  assert.equal((await call('/api/restart')).code, 200);
  late.req.end('}');
  await tick();
  assert.equal(late.res.code, 503);
  assert.equal(late.res.ends, 1);
  assert.equal((await call('/api/reload')).code, 503);
  assert.deepEqual(calls, ['exit']);
});

test('cookieless GET / returns minimal HTML notice during active turn, mutating calls enforce X-Window-Key & host-born session block, and matchWorker requires cluster token during local turn', async t => {
  const path = require('node:path');
  const childProcess = require('node:child_process');
  const { createClusterRoutes } = require('../src/server/cluster-routes');
  const { CHECKED_MODULES, CHECKED_EXTERNAL, createRestartGuard } = require('../src/server/restart-guard');

  const { deps, call } = fixture();
  let localVerified = false;
  let validWindowKey = false;
  let hostRestricted = false;

  deps.access.ensureLocalCookie = req => { req.localWindowVerified = localVerified; };
  deps.access.isLocalWindowVerified = req => req.localWindowVerified;
  deps.access.issueWindowKey = (_req, res) => deps.access && res.writeHead(200, { 'Content-Type': 'application/json' }) || res.end('{"ok":true,"key":"k1"}');
  deps.access.requireWindowKey = () => validWindowKey;
  deps.access.isHostTurnRestricted = () => hostRestricted;

  // Wire real createClusterRoutes to verify Astra #2 (loopback worker token enforcement during active local turn)
  const realClusterRoutes = createClusterRoutes({
    cluster: {
      checkToken: req => req.headers['x-cluster-token'] === 'secret-cluster-tok',
      registerWorker: w => ({ id: w.workerId || 'w1' }),
    },
    versions: null,
    remoteTaskJobs: new Map(),
    WEB_DIR: __dirname,
    isLoopback: req => !req.remote,
    workRemoteOk: () => true,
    json: (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); },
    readBody: async () => '{"workerId":"w1"}',
    handleLine: () => {},
    broadcast: () => {},
    approvalAsk: async () => 'decline',
    approvalSummary: () => '',
    askTool: async () => ({ behavior: 'deny' }),
  });
  deps.clusterRoutes.matchWorker = realClusterRoutes.matchWorker;

  // 1. Cookieless browser opening GET / during active turn receives clean minimal HTML 401 notice (not raw JSON)
  localVerified = false;
  const rootNotice = await call('/', { method: 'GET' });
  assert.equal(rootNotice.code, 401);
  assert.match(rootNotice.headers['Content-Type'], /text\/html/);
  assert.ok(
    rootNotice.body.includes('작업이 끝나면 열립니다') || rootNotice.body.includes('Available after the running task finishes'),
    'HTML notice must explain window opens after running task finishes'
  );

  // 2. Astra #2: While local turn is active (localTurnGuard === true), loopback worker call WITHOUT X-Cluster-Token is rejected 403!
  const spoofedWorker = await call('/api/cluster/register');
  assert.equal(spoofedWorker.code, 403);
  const authedWorker = await call('/api/cluster/register', { headers: { 'x-cluster-token': 'secret-cluster-tok' } });
  assert.equal(authedWorker.code, 200);

  // 3. Verified window without X-Window-Key during active turn gets 401 { windowKeyRequired: true } on mutating requests, while GET works
  localVerified = true;
  validWindowKey = false;
  assert.equal((await call('/', { method: 'GET' })).code, 200);
  const missingKeyPost = await call('/api/setting');
  assert.equal(missingKeyPost.code, 401);
  assert.equal(JSON.parse(missingKeyPost.body).windowKeyRequired, true);

  // Keyed agent helper routes remain exempt from X-Window-Key
  deps.agentRoutes.match = (_, url) => url.pathname.startsWith('/api/agent/') && ((_r, res) => { res.writeHead(202); res.end('ok'); });
  assert.equal((await call('/api/agent/sandbox')).code, 202);

  // With valid X-Window-Key, mutating requests proceed
  validWindowKey = true;
  assert.equal((await call('/api/setting')).code, 200);

  // 4. Opus H5: Host-turn-born self session is refused mutating actions (403), except /api/logout
  hostRestricted = true;
  assert.equal((await call('/api/setting', { remote: true })).code, 403);
  assert.equal((await call('/job', { remote: true })).code, 403);
  assert.equal((await call('/api/logout', { remote: true })).code, 200);

  // 5. Astra L1: createRestartGuard with appRoot checks CHECKED_EXTERNAL (src/sandbox/*.js, hooks/*.js)
  const appRoot = path.resolve(__dirname, '..');
  const entry = path.join(appRoot, 'src', 'server', 'live-view.js');
  const checkedFiles = [];
  const oldLoop = process.env.AGENT_CHAT_LOOP_PID;
  process.env.AGENT_CHAT_LOOP_PID = String(process.pid);
  t.after(() => {
    if (oldLoop === undefined) delete process.env.AGENT_CHAT_LOOP_PID;
    else process.env.AGENT_CHAT_LOOP_PID = oldLoop;
  });
  t.mock.method(childProcess, 'spawnSync', (_bin, args) => {
    checkedFiles.push(args[1]);
    return { status: 0 };
  });
  const guard = createRestartGuard({ jobs: new Map(), T: s => s, entry, appRoot });
  assert.equal(guard.restartBlocker(), null);
  assert.ok(CHECKED_MODULES.includes('codex-appserver.js'));
  assert.ok(CHECKED_MODULES.includes('agent-settings.js'));
  assert.ok(CHECKED_EXTERNAL.length >= 6);
  for (const rel of CHECKED_EXTERNAL) {
    assert.ok(checkedFiles.includes(path.join(appRoot, rel)), `restartBlocker must check ${rel}`);
  }
});

test('pendingTierSwitch state machine: switchingTier active during async finishTurn, stop race aborts continuation, switchDepth cap, hiddenConvs in pack, resumeStore crossing, execGen guard, Auto-Relock, and isolated default-account logging', async t => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { EventEmitter } = require('node:events');
  const { createTurnCompletion } = require('../src/server/turn-completion');
  const { createTurnRunner, createTurnNotes } = require('../src/server/turn-runner');
  const { createCliProcess } = require('../src/server/cli-process');
  const { createAccounts } = require('../src/server/ai-accounts');
  const { createProfiles } = require('../src/server/cli-profiles');
  const { createConversationPurge } = require('../src/server/conversation-purge');
  const { covered } = require('../src/server/conversation-delete');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-tier-sm-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const logFile = path.join(tmp, 'handoff.jsonl');
  const sessions = { created: {}, byFolder: {}, settings: { defaults: { isolation: 'auto' } }, deleted: {}, deletePending: [], schedules: [], teams: {}, links: {} };
  const jobs = new Map();
  const running = { claude: new Set(), codex: new Set(), antigravity: new Set() };
  const enqueued = [];
  const events = [];
  const broadcast = (type, data) => events.push([type, data]);

  // 1. Async finishTurn deferred promise to test Astra H1 stop/race & switchingTier invariant
  let resolveCleanup;
  const sandboxRuntime = {
    finishTurn(job) {
      job.sandbox = null;
      job.sandboxEnv = null;
      return new Promise(r => { resolveCleanup = r; });
    },
    registerProfileKey() {},
  };

  let packedArgs = null;
  const turnCtx = {
    toolState() {},
    finish() {},
    pack(opts) {
      packedArgs = opts;
      return { text: 'PACKED_VISIBLE_HISTORY', tokens: 42 };
    },
  };

  const profiles = createProfiles(path.join(tmp, 'profiles'));
  const accounts = createAccounts({
    profiles, STATE_DIR: path.join(tmp, 'state'), LOG: logFile, jobs, sessions,
    jobRoot: j => j.root || j.sessionId || '', rootOf: id => id, membersOf: r => new Set([r]),
    saveSessions() {}, refresh() {}, limits: {}, noteLimits() {}, limitView: x => x, holdWork: () => () => {},
  });

  const makeCompletion = () => createTurnCompletion({
    sandboxRuntime,
    enqueue: j => { j.status = 'queued'; enqueued.push(j); },
    accounts,
    command: { checkCompletion: () => '', stopChildren() {} },
    sessions,
    skey: (a, d) => a + '|' + d,
    stripContext: s => s,
    markBranchSession() {},
    toolsHeadVer: () => 1,
    linkSession() {},
    saveSessions() {},
    approvalsOf: () => [],
    approvalDecide() {},
    versions: null,
    AUTO_EXCLUDES: [],
    fileJournal: null,
    jobRoot: j => j.root || j.sessionId || '',
    recordTurnFiles() {},
    recordTurnSteps() {},
    recordUsage() {},
    ctxFinish() {},
    turnCtx,
    tcToolOn: () => false,
    getHiddenConvs: () => new Set(['hidden-conv-1']),
    snapshotStore: { list: () => [] },
    saveSnapshots() {},
    flushPreNotes() {},
    broadcast,
    running,
    messenger: { jobEnded() {} },
    pump() {},
    maybeAutoReview() {},
    refresh() {},
    maybeAutoName: async () => {},
    jobs,
    setTimer: () => {},
  });

  // Case A: Stop arrives DURING async finishTurn -> logical turn stays running until finishTurn resolves, then aborts continuation!
  const stopRaceJob = {
    id: 'j-race', agent: 'claude', status: 'running', root: 'conv-1', sessionId: 's-win-1',
    cwd: tmp, isolation: 'auto', effectiveTier: 'win', sandbox: { tier: 'win' },
    pendingTierSwitch: { to: 'host', reason: 'build', by: 'user' },
    steps: [{ kind: 'tool', id: 'step-1', state: 'run', tool: 'sandbox_access' }],
    startedAt: '2026-12-26T00:00:00.000Z', logicalStartedAt: '2026-12-26T00:00:00.000Z',
    userText: 'Build project', text: 'Build project', text_out: 'Need host build',
  };
  jobs.set(stopRaceJob.id, stopRaceJob);
  running.claude.add(stopRaceJob);
  const { finishJob } = makeCompletion();

  const switchPromise = finishJob(stopRaceJob, { ok: false, usage: { input: 10, output: 5 } });
  // While finishTurn is pending, job is STILL running (not 'done'!) and switchingTier === true
  assert.equal(stopRaceJob.status, 'running');
  assert.equal(stopRaceJob.switchingTier, true);
  assert.equal(running.claude.has(stopRaceJob), true);
  assert.equal(stopRaceJob.steps[0].state, 'stop', 'interrupted tool step must close as stop');
  assert.equal(stopRaceJob.execGen, 1);

  // User clicks stop while finishTurn is awaiting
  stopRaceJob.stopped = true;
  resolveCleanup();
  await switchPromise;

  assert.equal(enqueued.length, 0, 'stopped job must NOT re-enqueue continuation after finishTurn');
  assert.equal(stopRaceJob.status, 'done');
  assert.equal(stopRaceJob.end, 'stopped');
  assert.equal(running.claude.has(stopRaceJob), false);

  // Case B: Successful win -> host switch preserves same job object, passes hiddenConvs to turnCtx.pack, clears mismatched resumeId, preserves Auto-Relock isolation='auto', accumulates usage, and caps switchDepth at 2
  const switchJob = {
    id: 'j-switch', agent: 'claude', status: 'running', root: 'conv-2', sessionId: 's-win-2', resumeId: 's-win-2',
    cwd: tmp, isolation: 'auto', effectiveTier: 'win', sandbox: { tier: 'win' }, sandboxKey: 'sb-init-key',
    pendingTierSwitch: { to: 'host', reason: 'installer', by: 'user' },
    startedAt: '2026-12-26T00:01:00.000Z', logicalStartedAt: '2026-12-26T00:01:00.000Z',
    userText: 'Run installer', text: 'Run installer', text_out: 'Partial output leg 1',
  };
  jobs.set(switchJob.id, switchJob);
  running.claude.add(switchJob);

  const p2 = finishJob(switchJob, { ok: false, usage: { input: 100, output: 20 } });
  resolveCleanup();
  await p2;

  assert.equal(enqueued.length, 1);
  assert.equal(enqueued[0], switchJob, 'must keep exact same logical job reference');
  assert.equal(switchJob.isolation, 'auto', 'Auto-Relock: job.isolation must remain auto');
  assert.equal(switchJob.turnOnlyTier, 'host');
  assert.equal(switchJob.effectiveTier, 'host');
  assert.equal(switchJob.switchDepth, 1);
  assert.equal(switchJob.sessionId, null, 'win -> host crosses session stores so native resume must be cleared');
  assert.equal(switchJob.resumeId, null);
  assert.ok(switchJob.contextPack.includes('PACKED_VISIBLE_HISTORY'));
  assert.ok(switchJob.contextPack.includes('Partial output leg 1'));
  assert.deepEqual([...packedArgs.hiddenConvs], ['hidden-conv-1'], 'turnCtx.pack must receive hiddenConvs on tier switch');
  assert.equal(sessions.sandboxKeys['conv-2'], 'sb-init-key');

  // Verify execGen ignores late output/close from dying previous child in cli-process.js
  let handledLines = 0;
  let oldChild;
  const { startCliProcess } = createCliProcess({
    spawnForJob: () => {
      const c = new EventEmitter();
      c.stdout = new EventEmitter(); c.stdout.setEncoding = () => {};
      c.stderr = new EventEmitter(); c.stderr.setEncoding = () => {};
      c.stdin = new EventEmitter(); c.stdin.end = () => {};
      c.kill = () => {};
      oldChild = c;
      return c;
    },
    cleanChildEnv: x => x, PORT: 47862, jobKey: () => 'k', projEnv: () => ({}),
    turnTimeoutMs: () => 60000, timeoutLabel: () => '1m',
    handleLine: () => { handledLines++; },
    broadcast, finishJob: () => { throw new Error('late close from old execGen must be ignored'); },
    claudeFinal: () => ({ ok: true }), claudeUsage: () => null,
  });
  switchJob.status = 'running';
  running.claude.add(switchJob);
  const genBefore = switchJob.execGen;
  startCliProcess(switchJob, 'claude', [], 'prompt');
  switchJob.execGen = genBefore + 1; // simulate continuation incrementing execGen
  oldChild.stdout.emit('data', '{"type":"result"}\n');
  oldChild.emit('close', 0);
  assert.equal(handledLines, 0, 'late stdout from superseded execGen must be ignored');

  // Verify switchDepth >= 2 blocks further tier switches and finalizes turn with accumulated usage
  switchJob.switchDepth = 2;
  switchJob.sessionId = 's-final-2';
  switchJob.pendingTierSwitch = { to: 'host' };
  let recordedTotalUsage = null;
  const completionWithUsage = createTurnCompletion({
    sandboxRuntime: { finishTurn(j) { j.sandbox = null; } },
    enqueue: () => { throw new Error('switchDepth >= 2 must not re-enqueue'); },
    accounts, command: { checkCompletion: () => '', stopChildren() {} },
    sessions, skey: (a, d) => a + '|' + d, stripContext: s => s, markBranchSession() {},
    toolsHeadVer: () => 1, linkSession() {}, saveSessions() {}, approvalsOf: () => [], approvalDecide() {},
    versions: null, AUTO_EXCLUDES: [], fileJournal: null, jobRoot: j => j.root,
    recordTurnFiles() {}, recordTurnSteps() {}, recordUsage: (_j, u) => { recordedTotalUsage = u; },
    ctxFinish() {}, turnCtx, tcToolOn: () => false, snapshotStore: { list: () => [] }, saveSnapshots() {},
    flushPreNotes() {}, broadcast, running, messenger: { jobEnded() {} }, pump() {},
    maybeAutoReview() {}, refresh() {}, maybeAutoName: async () => {}, jobs, setTimer: () => {},
  });
  completionWithUsage.finishJob(switchJob, { ok: true, finalText: 'Completed on leg 2', usage: { input: 50, output: 15 } });
  assert.equal(switchJob.status, 'done');
  assert.equal(switchJob.turnOnlyTier, null, 'Auto-Relock clears turnOnlyTier when turn completes');
  assert.equal(recordedTotalUsage.input, 150);
  assert.equal(recordedTotalUsage.output, 35);
  assert.deepEqual(sessions.resumeMeta['s-final-2']?.resumeStore, 'host');

  // Case C: Astra H4 — Isolated default-account turn writes shared handoff log once (deduped by job.id)
  const isolatedDefaultJob = {
    id: 'j-iso-default', agent: 'codex', status: 'running', root: 'conv-iso', sessionId: 's-iso-1',
    cwd: tmp, account: { id: 'auto', agent: 'codex' }, isolation: 'auto', effectiveTier: 'win',
    sandbox: { tier: 'win' }, startedAt: '2026-12-26T00:02:00.000Z',
    userText: 'Sandboxed default-account prompt', text: 'INTERNAL_HEADER\nSandboxed default-account prompt',
  };
  running.codex.add(isolatedDefaultJob);
  completionWithUsage.finishJob(isolatedDefaultJob, { ok: true, finalText: 'Sandboxed answer' });
  accounts.finish(isolatedDefaultJob, 'Duplicate call must be deduped');
  const logLines = fs.readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  const isoRows = logLines.filter(r => r.session_id === 's-iso-1');
  assert.equal(isoRows.length, 2, 'isolated default-account turn must log user + assistant once');
  assert.equal(isoRows[0].summary, 'Sandboxed default-account prompt');
  assert.equal(isoRows[1].summary, 'Sandboxed answer');

  // Case D: TurnRunner enforces parent ceiling, refuses manual win/container remote dispatch, and refuses silent auto->host under bypass
  const parentJob = { id: 'p-win', isolation: 'auto', effectiveTier: 'win' };
  const runnerJobs = new Map([['p-win', parentJob]]);
  const runnerResults = [];
  const notes = createTurnNotes(broadcast);
  const runner = createTurnRunner({
    sandboxRuntime: {
      prepareTurn: async j => {
        j.effectiveTier = 'host';
        j.sandbox = { tier: 'host' };
        j.sandboxEnv = { AGENT_CHAT_SANDBOX_TIER: 'host' };
        return { ok: true, tier: 'host', sandbox: j.sandbox };
      },
      finishTurn: async j => { j.sandbox = null; },
    },
    sandboxReady: async () => {},
    binFor: () => 'codex',
    jobs: runnerJobs,
    running, broadcast, flushPreNotes: notes.flushPreNotes,
    finishJob: (j, r) => { j.status = 'done'; runnerResults.push([j.id, r]); },
    sessions,
    setup: { refreshCodexModels: async () => {}, applyDefaults() {}, resolveProject() {}, effortModel: () => ({ levels: [] }), maybeStartFresh() {}, prepareCross() {} },
    records: { versions: null, shouldVersion: () => false, beginTurnRecords: (_j, _b, p) => ({ prompt: p }), snapshotsOn: () => false, takeSnapshot: async () => ({}) },
    buildCommand: () => ({ bin: 'codex', args: [] }),
    composePrompt: j => j.text,
    shouldUseWorker: j => j.wantRemote === true,
    runRemoteTurn: async () => { throw new Error('must not dispatch unattested remote worker'); },
    codexRunner: null,
    startCliProcess: () => { throw new Error('must not launch silent auto->host under bypass'); },
    antigravity: { agyCreditsOn: () => false, AGY_CREDITS_MSG: '', startAgyAcp() {}, AGY_PRINT: true },
  });

  const manualWinRemote = { id: 'j-rem-win', agent: 'claude', cwd: tmp, mode: 'safe', isolation: 'win', text: 'hi', wantRemote: true };
  await runner.startJob(manualWinRemote);
  assert.equal(runnerResults[0][0], 'j-rem-win');
  assert.equal(runnerResults[0][1].ok, false);

  const bypassAutoHost = { id: 'j-byp-drop', agent: 'claude', cwd: tmp, mode: 'bypass', isolation: 'auto', parentJobId: 'p-win', text: 'hi' };
  await runner.startJob(bypassAutoHost);
  assert.equal(bypassAutoHost.minTier, 'win', 'parent ceiling must clamp child minTier');
  assert.equal(runnerResults[1][1].ok, false, 'silent auto->host drop under bypass must be refused without confirmation');

  // Case E: conversation-purge retains deletePending item when sandboxRuntime.cleanupConversation returns !ok and iterates all profile keys
  const cleanedKeys = [];
  let failCleanup = true;
  sessions.sandboxKeys = { 'conv-del': 'sb-temp-1' };
  sessions.sandboxProfileKeys = { 'conv-del': ['sb-temp-1', 'sb-temp-2'] };
  const purge = createConversationPurge({
    sandboxRuntime: {
      registerProfileKey() {},
      cleanupConversation(key) {
        cleanedKeys.push(key);
        return failCleanup && key === 'sb-temp-2'
          ? { ok: false, errors: ['ACL busy'] }
          : { ok: true, revoked: 1, errors: [] };
      },
    },
    accounts: { drop() {} },
    sessions, jobs: new Map(), debates: new Map(), teamRuns: new Map(), underWayRoot: new Map(),
    cache: { entries: [], archives: new Map(), cur: { size: 0, rest: '', entries: [] } },
    convNameCache: new Map(), terminals: { dropConversation() {} }, turnCtx: null, registry: null,
    rootOf: id => id, jobRoot: j => j.root, membersOf: r => new Set([r]), pendingApprovals: () => [],
    conversationList: () => (!sessions.deleted['conv-del'] ? [{ root: 'conv-del', members: ['conv-del'] }] : []),
    forgetCodexSessions() {}, forgetBatches() {}, saveSessions() {}, rebuild() {}, refresh() {}, broadcast() {},
    holdWork: () => () => {}, isDeleted: (id, ts) => covered(sessions.deleted, id, ts),
    stepsFile: id => path.join(tmp, id + '.steps'), writeHookMapNow() {}, T: s => s,
    LOG: path.join(tmp, 'p-log.jsonl'), LOG_DIR: tmp, LOG_BASE: 'p-log',
    TURN_FILES: path.join(tmp, 'p-files.jsonl'), UPLOAD_DIR: path.join(tmp, 'uploads'),
  });
  const delRes1 = await purge.deleteConversation('conv-del');
  assert.equal(delRes1.complete, false, 'failed sandbox cleanup must retain deletePending entry');
  assert.equal(sessions.deletePending.length, 1);
  assert.deepEqual(cleanedKeys, ['conv-del', 'sb-temp-1', 'sb-temp-2']);

  failCleanup = false;
  const delRes2 = await purge.purgePending();
  assert.equal(delRes2.complete, true);
  assert.equal(sessions.deletePending.length, 0);
});

test('no model relay constructor, safe-mode non-auto-approval, and sandboxed bypass settings & private-URL browser guards', async t => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { createConversationMessaging } = require('../src/server/conversation-messaging');
  const { createAgentRoutes } = require('../src/server/agent-routes');
  const { createBrowserPane } = require('../src/server/browser-pane');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-priv-ceil-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // The old relay path must not exist.
  const relayedJobs = [];
  const messaging = createConversationMessaging({
    sessions: { settings: {}, created: {} },
    jobs: new Map(),
    cache: { entries: [] },
    LOG: path.join(tmp, 'log.jsonl'),
    getUsageLog: () => [],
    nextJobId: () => 'j-relayed',
    defaultCwd: () => tmp,
    enqueue: j => relayedJobs.push(j),
    broadcast() {},
    refresh() {},
    membersOf: r => new Set([r]),
    rootOf: r => r,
    findConversation: r => ({ root: r, name: 'Target', cwd: tmp, members: [r], agents: ['codex'] }),
    conversationList: () => [],
    asAgent: a => a || 'codex',
    stripContext: s => s,
    fmtTurn: () => '',
    byLang: (ko) => ko,
    T: s => s,
    NAME: { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity' },
    CONTEXT_END: '<<<END>>>',
    claudeInbox: { post: async () => ({ ok: true }) },
  });

  // Models cannot start a turn with weaker isolation through an idle relay.
  assert.equal(messaging.relayTurn, undefined);
  assert.deepEqual(relayedJobs, []);

  // 2. Opus M8 + Opus H2: In safe mode Guardian never auto-approves sandbox_access; in sandboxed bypass mode p.ask settings STILL require approval card
  const cards = [];
  let guardianEvaluated = 0;
  const me = {
    id: 'j-sb', agent: 'codex', status: 'running', root: 'conv-a', key: 'k-sb',
    mode: 'safe', isolation: 'auto', effectiveTier: 'win',
    sandbox: { tier: 'win', disabled: false }, cwd: tmp,
  };
  const routeJobs = new Map([[me.id, me]]);
  const routes = createAgentRoutes({
    command: {}, geminiWeb: null, blockedDirs: [],
    sandboxRuntime: {
      rewritePathForHost: (_j, p) => p,
      grantFolder: async () => ({ ok: true }),
    },
    securityGuardian: {
      evaluateRedLines: req => req.action.path?.includes('secret')
        ? { verdict: 'BLOCK', source: 'redline', risk: 'high', reason: 'Secret path blocked.' }
        : null,
      evaluate: async () => {
        guardianEvaluated++;
        return { verdict: 'ALLOW_SCOPED', risk: 'low', model: 'opus', reason: 'Would auto-approve in auto mode.' };
      },
    },
    json: (_res, code, data) => ({ code, data }),
    readBody: req => req.body,
    safeEq: (a, b) => a === b,
    isLoopback: () => true,
    validAttachment: () => false,
    broadcast() {},
    versions: null,
    workBranch: async () => ({ ok: true }),
    turnQuery: () => ({}),
    jobs: routeJobs,
    queues: { claude: [], codex: [] },
    nextJobId: () => 'j-next',
    enqueue() {},
    finishJob() {},
    refresh() {},
    findConversation: r => ({ root: r, name: r, agents: ['codex'], cwd: tmp }),
    conversationList: () => [],
    approvals: {
      askTool: async () => ({ behavior: 'deny' }),
      approvalSummary: String,
      approvalDecide: () => true,
      pendingApprovals: () => [],
      approvalAsk: async (_job, card) => {
        cards.push(card);
        return { behavior: 'deny', message: 'declined in test' };
      },
    },
    messaging: {
      jobRoot: j => j.root,
      lastAgentOf: () => 'codex',
      lastChoiceFor: () => ({ model: '', effort: '' }),
      attachToConversation() {},
      agentLimitsOf: () => ({}),
      overTurnLimit: () => '',
      messenger: {},
      msgParty: j => j.id,
      convSummary: c => c,
      refersTo: () => false,
      OWN_CONV_MSG: '',
      resolveConversation: () => ({}),
      turnsOf: () => [],
      noteEntry: () => ({ ok: true }),
      relayTurn: () => ({}),
    },
    models: {
      AGENTS: ['claude', 'codex'], NAME: { claude: 'Claude', codex: 'Codex' },
      EFFORT_RE: /^high$/, availability: () => ({ available: true }), modelsSummary: () => ({}),
      hasAgentAvailable: () => true, refreshCodexModels: async () => {},
    },
    tools: {
      termToolOn: () => false, terminals: {},
      browserToolOn: () => true,
      browserPane: createBrowserPane({
        bin: { bin: process.execPath, name: 'Chrome' },
        stateDir: tmp, port: 47862, tunnelPort: 0,
        isLocal: () => true, allowRemote: () => false, broadcast() {},
        conversation: () => 'conv-a',
      }),
      agentSettings: {
        plan: () => ({
          key: 'instructions.global', label: '기본 지침',
          shown: { before: 'old', after: 'new' }, after: 'new',
          ask: true, summary: '기본 지침 변경', apply: () => ({}),
        }),
      },
    },
  });

  const callAgent = (op, body) => {
    const url = { pathname: '/api/agent/' + op };
    const req = { method: 'POST', headers: { 'x-agent-key': me.key }, body: JSON.stringify({ jobId: me.id, ...body }) };
    return routes.match(req, url)(req, {}, url);
  };

  // Safe mode: redline BLOCK still blocks immediately
  const blockedGrant = await callAgent('sandbox', { op: 'grant_folder', path: path.join(tmp, 'secret'), access: 'read' });
  assert.equal(blockedGrant.data.blocked, true);

  // Safe mode: non-redline folder grant NEVER invokes Guardian auto-approve and ALWAYS asks approval card with 1-line advisory!
  const extDir = path.join(tmp, 'ext-docs');
  fs.mkdirSync(extDir, { recursive: true });
  const safeGrant = await callAgent('sandbox', { op: 'grant_folder', path: extDir, access: 'read', reason: 'Read docs' });
  assert.equal(guardianEvaluated, 0, 'safe mode must never invoke Guardian AI for auto-approval');
  assert.equal(safeGrant.data.ok, false);
  assert.equal(cards.length, 1);
  assert.match(cards[0].summary, /감독 AI 검토:/);

  // Opus H2: Switch turn to bypass while still sandboxed (effectiveTier === 'win') -> p.ask setting MUST still ask approval card!
  me.mode = 'bypass';
  const bypassSetting = await callAgent('settings', { op: 'set', key: 'instructions.global', value: 'new' });
  assert.equal(bypassSetting.data.ok, false, 'sandboxed bypass turn must require approval card for ask settings');
  assert.equal(cards.length, 2);
  assert.equal(cards[1].tool, '설정 변경');

  // Opus M1: Sandboxed bypass turn opening loopback/private URL (http://127.0.0.1:18080/) MUST ask approval card even under bypass and even if allowTools has 브라우저 열기!
  me.allowTools = new Set(['브라우저 열기']);
  const privOpen = await callAgent('browser', { op: 'open', url: 'http://127.0.0.1:18080/' });
  assert.equal(privOpen.data.ok, false, 'sandboxed bypass turn must ask approval before opening loopback/private URL');
  assert.equal(cards.length, 3);
  assert.equal(cards[2].tool, '브라우저 열기');
});

test('loopback worker endpoints require X-Cluster-Token whenever local turn or liveChildren is active even with verified agentchat_local cookie or ticket', async t => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { createWindowAccess } = require('../src/server/window-access');
  const { createClusterRoutes } = require('../src/server/cluster-routes');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-worker-tok-'));
  const savedEnv = { ...process.env };
  for (const k of ['LIVE_VIEW_TOKEN_DIR', 'LIVE_VIEW_TOKEN', 'LIVE_VIEW_AUTH_MODE']) delete process.env[k];
  process.env.LIVE_VIEW_TOKEN_DIR = path.join(root, 'access');
  process.env.LIVE_VIEW_TOKEN = 'fixture-pass';
  t.after(() => {
    for (const k of ['LIVE_VIEW_TOKEN_DIR', 'LIVE_VIEW_TOKEN', 'LIVE_VIEW_AUTH_MODE']) {
      if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k];
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  let runningTurn = false;
  const liveChildren = new Set();
  const f = fixture();
  const realAccess = createWindowAccess({
    APP_ROOT: root,
    STATE_DIR: path.join(root, 'state'),
    LAN: false,
    TRUST_PROXY: false,
    TUNNEL_PORT: 0,
    reqTrust: { isLocal: r => !r.remote, clientIp: () => '127.0.0.1', isHttps: () => false },
    themeVars: () => '',
    json: f.http.json,
    readBody: f.http.readBody,
    hasRunningLocalTurn: () => runningTurn,
    liveChildren,
  });
  Object.assign(f.deps.access, realAccess);

  const realCluster = createClusterRoutes({
    cluster: {
      checkToken: req => req.headers['x-cluster-token'] === 'valid-cluster-secret',
      registerWorker: w => ({ id: w.workerId || 'w1' }),
      pollTask: async () => null,
    },
    versions: null,
    remoteTaskJobs: new Map(),
    WEB_DIR: __dirname,
    isLoopback: req => !req.remote,
    workRemoteOk: () => true,
    json: f.http.json,
    readBody: f.http.readBody,
    handleLine() {},
    broadcast() {},
    approvalAsk: async () => 'decline',
    approvalSummary: () => '',
    askTool: async () => ({ behavior: 'deny' }),
  });
  f.deps.clusterRoutes.matchWorker = realCluster.matchWorker;

  // 1. While idle, mint a verified local window cookie (agentchat_local) and confirm loopback worker works without token
  const homeRes = await f.call('/', { method: 'GET' });
  assert.equal(homeRes.code, 200);
  const setCookie = [].concat(homeRes.headers['Set-Cookie'] || [])[0] || '';
  const localCookie = setCookie.split(';')[0];
  assert.match(localCookie, /^agentchat_local=/);

  const idleWorker = await f.call('/api/cluster/register', { headers: { cookie: localCookie } });
  assert.equal(idleWorker.code, 200);

  // 2. Activate a local turn: even WITH valid agentchat_local cookie (localTurnGuard === false!) or localTicket,
  //    loopback worker calls WITHOUT X-Cluster-Token MUST be rejected 403!
  runningTurn = true;
  assert.equal(realAccess.hasActiveLocalWork(), true);
  for (const op of ['register', 'poll']) {
    const withLocalCookie = await f.call('/api/cluster/' + op, { headers: { cookie: localCookie } });
    assert.equal(withLocalCookie.code, 403, `worker ${op} with agentchat_local cookie must still require cluster token during active turn`);

    const withTicket = await f.call('/api/cluster/' + op, { headers: { 'x-acc-local-ticket': realAccess.localTicket } });
    assert.equal(withTicket.code, 403, `worker ${op} with localTicket must still require cluster token during active turn`);

    const withClusterTok = await f.call('/api/cluster/' + op, {
      headers: { cookie: localCookie, 'x-cluster-token': 'valid-cluster-secret' },
    });
    assert.equal(withClusterTok.code, 200);
  }

  // 3. Turn finishes (runningTurn = false), but a child process remains in liveChildren:
  //    cluster token MUST still be enforced on loopback worker requests!
  runningTurn = false;
  const childEntry = { jobId: 'j-live', effectiveTier: 'win' };
  liveChildren.add(childEntry);
  assert.equal(realAccess.hasActiveLocalWork(), true);

  const duringLiveChild = await f.call('/api/cluster/register', { headers: { cookie: localCookie } });
  assert.equal(duringLiveChild.code, 403, 'liveChildren must keep cluster token required on loopback worker API');
  const duringLiveChildAuthed = await f.call('/api/cluster/register', {
    headers: { cookie: localCookie, 'x-cluster-token': 'valid-cluster-secret' },
  });
  assert.equal(duringLiveChildAuthed.code, 200);

  // 4. Once liveChildren drains, idle loopback worker call succeeds again
  liveChildren.delete(childEntry);
  assert.equal(realAccess.hasActiveLocalWork(), false);
  assert.equal((await f.call('/api/cluster/register', { headers: { cookie: localCookie } })).code, 200);
});

test('delta persistence & version isolation inheritance: session-state restart survival, turn-recording config isolation fields, version-routes ceiling propagation, and turn-runner prepareTurn accountGeneration & isVerifiedCopy', async t => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { createSessionState } = require('../src/server/session-state');
  const { createTurnRecording } = require('../src/server/turn-recording');
  const { createVersionRoutes } = require('../src/server/version-routes');
  const { createTurnRunner, createTurnNotes } = require('../src/server/turn-runner');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-delta-ver-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. session-state.js preserves resumeMeta, sandboxKeys, sandboxProfileKeys across restart & sanitizes non-plain-objects
  const stateDir = path.join(tmp, 'state');
  const s1 = createSessionState(stateDir);
  assert.deepEqual(s1.sessions.resumeMeta, {});
  assert.deepEqual(s1.sessions.sandboxKeys, {});
  assert.deepEqual(s1.sessions.sandboxProfileKeys, {});
  s1.sessions.resumeMeta['sid-1'] = { resumeTier: 'win', resumeStore: 'win:auto', at: '2026-12-26T00:00:00.000Z' };
  s1.sessions.sandboxKeys['conv-1'] = 'sb-key-1';
  s1.sessions.sandboxProfileKeys['conv-1'] = ['sb-key-1', 'sb-key-2'];
  s1.saveSessions();

  const s2 = createSessionState(stateDir);
  assert.deepEqual(s2.sessions.resumeMeta, { 'sid-1': { resumeTier: 'win', resumeStore: 'win:auto', at: '2026-12-26T00:00:00.000Z' } });
  assert.deepEqual(s2.sessions.sandboxKeys, { 'conv-1': 'sb-key-1' });
  assert.deepEqual(s2.sessions.sandboxProfileKeys, { 'conv-1': ['sb-key-1', 'sb-key-2'] });

  // Malformed arrays/primitives in webchat-sessions.json reset cleanly to {}
  fs.writeFileSync(path.join(stateDir, 'webchat-sessions.json'), JSON.stringify({
    byFolder: {},
    resumeMeta: ['bad'],
    sandboxKeys: null,
    sandboxProfileKeys: 'corrupt',
  }));
  const s3 = createSessionState(stateDir);
  assert.deepEqual(s3.sessions.resumeMeta, {});
  assert.deepEqual(s3.sessions.sandboxKeys, {});
  assert.deepEqual(s3.sessions.sandboxProfileKeys, {});

  // 2. turn-recording.js records isolation, effectiveTier, minTier in version initial.config & watchedMeta.config
  const oldShared = process.env.SHARED_TEST_DIR;
  process.env.SHARED_TEST_DIR = 'mock';
  t.after(() => {
    if (oldShared === undefined) delete process.env.SHARED_TEST_DIR;
    else process.env.SHARED_TEST_DIR = oldShared;
  });
  let recordedConfig = null;
  const appRoot = path.resolve(__dirname, '..');
  const recJob = {
    id: 'j-rec', cwd: appRoot, agent: 'codex', root: 'r-rec', mode: 'safe',
    isolation: 'auto', effectiveTier: 'win', minTier: 'container', text: 'check isolation',
  };
  const recorder = createTurnRecording({
    versions: {
      manifest: () => ({ project_id: 'p1', agents: {}, workflow: '' }),
      materials: () => [],
      handoff: () => '',
      contextIndex: { buildRecoveryPrompt: () => null },
      begin: (_job, config) => { recordedConfig = config; return '01234567-89ab-cdef-0123-456789abcdef'; },
      captureRegisteredBaselines: () => [],
      captureAutoCwdBaseline: () => null,
    },
    shouldVersion: () => true,
    sessions: { settings: {}, review: {} },
    teamRuns: new Map(),
    debates: new Map(),
    codexRunner: null,
    fileJournal: null,
    turnCtx: null,
    APP_ROOT: appRoot,
    AUTO_EXCLUDES: [],
    roleFor: () => null,
    instructionsFor: () => '',
    toolsHeadVer: () => 1,
    byLang: (ko) => ko,
    jobRoot: j => j.root,
    preStartNote() {},
    membersOf: () => new Set(),
    transcriptOf: () => ({ turns: 0, text: '', dropped: 0 }),
    composePrompt: j => j.text,
  });
  recorder.beginTurnRecords(recJob, 'codex', 'hello');
  assert.equal(recordedConfig.isolation, 'auto');
  assert.equal(recordedConfig.effectiveTier, 'win');
  assert.equal(recordedConfig.minTier, 'container');
  assert.equal(recJob.watchedMeta.config.isolation, 'auto');
  assert.equal(recJob.watchedMeta.config.effectiveTier, 'win');
  assert.equal(recJob.watchedMeta.config.minTier, 'container');

  // 3. version-routes.js restores & propagates isolation and strictest minTier into route-turn jobs
  const runId = '01234567-89ab-cdef-0123-456789abcdef';
  const enqueuedStudioJobs = [];
  const studioMock = {
    v: { tx: fn => fn() },
    task: () => ({ id: 't-parent', tip: 'rev-1', base: 'rev-0', state: 'open' }),
    fresh() {},
    checkout: () => ({ folder: path.join(tmp, 'checkout') }),
    config: {
      channel: () => ({ stable: 'd1', canary: null, canaryPercent: 0 }),
      draft: () => ({ id: 'd1', spec: { routing: { defaultAgent: 'codex', rules: [] } } }),
    },
    db: {
      prepare: () => ({
        get: () => null,
        run: () => ({}),
        all: () => [],
      }),
    },
    rev: () => ({ tree: { files: {} } }),
    op() {},
  };
  const vRoutes = createVersionRoutes({
    WEB_DIR: path.join(appRoot, 'web'),
    PORT: 47862,
    STUDIO_PAGE: true,
    versions: {
      record: () => ({
        id: runId,
        project: 'p1',
        initial: { config: recordedConfig },
      }),
      studio: studioMock,
    },
    fileJournal: null,
    nasBackups: {},
    cluster: { onlineWorkers: () => [] },
    workRemoteOk: () => true,
    isLoopback: () => true,
    fileView: {},
    authed: () => true,
    isHttps: () => false,
    json: (res, code, data) => { res.code = code; res.data = data; },
    readBody: async req => req.body,
    holdWork: () => () => {},
    membersOf: () => [],
    rootOf: id => id,
    jobs: new Map(),
    nextJobId: () => 'j-studio-1',
    enqueue: j => enqueuedStudioJobs.push(j),
  });

  // Override studio-operations dispatch fork only for this sub-check via t.mock
  const studioOps = require('../src/studio/core/studio-operations');
  const studioRouting = require('../src/studio/core/studio-routing');
  t.mock.method(studioOps, 'dispatch', async () => ({ id: 't-child', p: 'p1', tip: 'rev-1', base: 'rev-1', state: 'open' }));
  t.mock.method(studioRouting, 'route', () => ({
    agent: 'codex', mode: 'safe', steps: ['implement'], assignment: { id: 'd1', channel: 'stable' },
  }));

  const routeUrl = new URL(`http://localhost/api/work-versions/${runId}/studio`);
  const routeReq = {
    method: 'POST',
    headers: { 'x-agent-chat': '1' },
    // Caller attempts to downgrade isolation to 'host', but recorded run has effectiveTier='win', minTier='container'
    body: JSON.stringify({ op: 'route-turn', task: 't-parent', request: 'Follow up fix', isolation: 'host' }),
  };
  const routeRes = {};
  await vRoutes.match(routeReq, routeUrl)(routeReq, routeRes, routeUrl);
  assert.equal(routeRes.code, 202);
  assert.equal(enqueuedStudioJobs.length, 1);
  assert.equal(enqueuedStudioJobs[0].isolation, 'host');
  assert.equal(enqueuedStudioJobs[0].minTier, 'container', 'version-routes must preserve strictest recorded ceiling');

  // Default request without input.isolation restores recorded isolation ('auto') and ceiling ('container')
  const routeReq2 = {
    method: 'POST',
    headers: { 'x-agent-chat': '1' },
    body: JSON.stringify({ op: 'route-turn', task: 't-parent', request: 'Retry fix' }),
  };
  const routeRes2 = {};
  await vRoutes.match(routeReq2, routeUrl)(routeReq2, routeRes2, routeUrl);
  assert.equal(enqueuedStudioJobs.length, 2);
  assert.equal(enqueuedStudioJobs[1].isolation, 'auto');
  assert.equal(enqueuedStudioJobs[1].minTier, 'container');

  // 4. turn-runner.js safely passes accountGeneration and isVerifiedCopy into sandboxRuntime.prepareTurn
  const prepOptsSeen = [];
  const verifiedDir = path.join(tmp, 'verified-copy');
  const notes = createTurnNotes(() => {});
  const runner = createTurnRunner({
    sandboxRuntime: {
      prepareTurn: async (j, opts) => {
        prepOptsSeen.push(opts);
        j.effectiveTier = 'win';
        j.sandbox = { tier: 'win' };
        j.sandboxEnv = { AGENT_CHAT_SANDBOX_TIER: 'win' };
        return { ok: true, tier: 'win', sandbox: j.sandbox };
      },
    },
    sandboxReady: async () => {},
    binFor: () => 'codex',
    running: { claude: new Set(), codex: new Set(), antigravity: new Set() },
    broadcast() {},
    flushPreNotes: notes.flushPreNotes,
    finishJob: j => { j.status = 'done'; },
    sessions: { settings: {} },
    setup: { refreshCodexModels: async () => {}, applyDefaults() {}, resolveProject() {}, effortModel: () => ({ levels: [] }), maybeStartFresh() {}, prepareCross() {} },
    records: {
      versions: {
        studio: { runtime: { prepare: () => null } },
        isVerifiedCopy: dir => dir === verifiedDir,
      },
      shouldVersion: () => false,
      beginTurnRecords: (_j, _b, p) => ({ prompt: p }),
      snapshotsOn: () => false,
      takeSnapshot: async () => ({}),
    },
    buildCommand: () => ({ bin: 'codex', args: [] }),
    composePrompt: j => j.text,
    shouldUseWorker: () => false,
    runRemoteTurn: async () => {},
    codexRunner: null,
    startCliProcess: () => 'launched',
    antigravity: { agyCreditsOn: () => false, AGY_CREDITS_MSG: '', startAgyAcp() {}, AGY_PRINT: true },
  });

  // Job with account.generation set
  await runner.startJob({
    id: 'j-gen-1', agent: 'codex', cwd: verifiedDir, mode: 'safe', text: 'go',
    account: { id: 'prof-1', generation: 7 },
  });
  // Job without account (safe optional chaining)
  await runner.startJob({
    id: 'j-gen-2', agent: 'codex', cwd: tmp, mode: 'safe', text: 'go',
  });

  assert.equal(prepOptsSeen.length, 2);
  assert.equal(prepOptsSeen[0].accountId, 'prof-1');
  assert.equal(prepOptsSeen[0].accountGeneration, 7);
  assert.equal(typeof prepOptsSeen[0].isVerifiedCopy, 'function');
  assert.equal(prepOptsSeen[0].isVerifiedCopy(verifiedDir), true);
  assert.equal(prepOptsSeen[0].isVerifiedCopy(tmp), false);
  assert.equal(prepOptsSeen[1].accountGeneration, undefined);
});

test('model credentials never reach window or cluster handlers, even with window credentials', async () => {
  const { call, calls } = fixture();
  for (const key of ['x-agent-key', 'x-work-key', 'x-work-cap']) {
    const headers = { [key]: 'turn-credential', cookie: 'agentchat_local=fixture', 'x-window-key': 'window' };
    for (const url of ['/worker', '/cluster', '/version', '/team', '/job', '/api/window-key',
      '/api/cluster/dispatch-agent', '/api/work-versions/sample/studio', '/api/relay', '/api/approval/decide']) {
      assert.equal((await call(url, { headers })).code, 403, key+' '+url);
    }
    assert.equal((await call('/version', { headers, method: 'GET' })).code, 403);
  }
  assert.deepEqual(calls, []);
  for (const url of ['/api/agent/send','/api/approval/ask','/api/work-branch','/api/studio-agent']) {
    // No model routes installed in this fixture. The request can reach normal dispatch.
    assert.equal((await call(url, { headers: { 'x-agent-key': 'fixture' } })).code, 404, url);
  }
  assert.equal((await call('/version')).code, 200);
  assert.deepEqual(calls, ['version']);
});

test('restart preflight rechecks the queue, and overlapping requests schedule only one exit', async () => {
  let busy = '';
  const pending = Promise.withResolvers();
  const first = fixture({ busy: () => busy, blocker: pending.promise });
  const attempt = first.call('/api/restart', { body: '{"force":true}' });
  await tick();
  await tick();
  busy = 'new turn';
  pending.resolve(null);
  assert.equal((await attempt).code, 409);
  assert.deepEqual(first.calls, []);
  assert.equal(first.http.isRestarting(), false);
  const pair = Promise.withResolvers();
  const second = fixture({ blocker: pair.promise });
  const calls = [second.call('/api/restart'), second.call('/api/restart')];
  await tick();
  await tick();
  pair.resolve(null);
  const replies = await Promise.all(calls);
  assert.deepEqual(replies.map(r => r.code).sort(), [200, 503]);
  assert.deepEqual(replies.map(r => r.ends), [1, 1]);
  assert.deepEqual(second.calls, ['exit']);
});

test('the router hears an internal local read failure once, never an input error or a transport failure', async t => {
  t.mock.method(console, 'error', () => {});
  const { createRouter } = require('../src/server/generation-router');
  const { http, deps } = fixture();
  let calls = 0, failures = 0, error;
  deps.windowStatus.match = () => () => { calls++; throw error; };
  const server = { handlers: { handleRequest: http.createHandler(deps) } };
  const { dispatch } = createRouter(() => server, generation => {
    assert.equal(generation, server);
    failures++;
  });
  async function request(url, options = {}) {
    const req = { method: 'GET', headers: { host: 'localhost:80', 'x-agent-chat': '1' }, url, ...options };
    const res = { setHeader() {}, writeHead(code) { this.code = code; this.headersSent = true; }, end() {} };
    await dispatch.handleRequest(req, res);
    return res.code;
  }
  error = Error('broken handler');
  assert.equal(await request('/api/approval/list?x=1'), 500);
  assert.equal(await request('/api/approval/list', { remote: true }), 500);
  assert.equal(await request('/api/approval/list', { guest: true }), 200);
  error = Object.assign(Error('storage'), { code: 'ENOSPC' });
  assert.equal(await request('/api/approval/list'), 500);
  assert.equal(failures, 0);
  error = new TypeError('bad dependency');
  assert.equal(await request('/api/approval/list'), 500);
  assert.equal(failures, 1);
  assert.equal(calls, 4);
});
