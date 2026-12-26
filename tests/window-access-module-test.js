'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createWindowAccess, safeEq } = require('../src/server/window-access');
const auth = require('../src/auth/login-auth');

function fixture(t, hash = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'window-access-'));
  const state = path.join(root, 'state');
  const saved = { ...process.env };
  const keys = ['LIVE_VIEW_TOKEN_DIR', 'LIVE_VIEW_TOKEN', 'LIVE_VIEW_AUTH_MODE', 'AGENTCHAT_LOGIN_GLOBAL_LIMIT'];
  for (const key of keys) delete process.env[key];
  t.after(() => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  process.env.LIVE_VIEW_TOKEN_DIR = path.join(root, 'access');
  const password = 'fixture-original';
  const initial = hash && auth.setPassword(state, password, { generateRecovery: true, scrubLegacyVault: false });
  if (!hash) process.env.LIVE_VIEW_TOKEN = password;
  const create = (options = {}) => createWindowAccess({
    ...options,
    APP_ROOT: root, STATE_DIR: state, LAN: true, TRUST_PROXY: false, TUNNEL_PORT: 0,
    reqTrust: { isLocal: r => !!r.local, clientIp: () => '192.0.2.15', isHttps: r => !!r.secure },
    themeVars: () => ':root{--example:1}',
    readBody: async req => JSON.stringify(req.body),
    json: (res, code, body) => { res.writeHead(code); res.end(JSON.stringify(body)); },
  });
  const access = create();
  async function ask(route, body, cookie = '', opts = {}) {
    const req = { method: body ? 'POST' : 'GET', body, headers: { cookie, 'x-agent-chat': '1' }, ...opts };
    const res = {
      writeHead(code, headers = {}) { this.code = code; this.headers = headers; },
      end(text) { this.text = text; },
    };
    if (route.startsWith('/')) await access.guest(req, res, { pathname: route });
    else await access[route](req, res);
    return res;
  }
  async function login() {
    const r = await ask('/api/login', { token: password }, '', { secure: true });
    assert.equal(r.code, 200);
    assert.match(r.headers['Set-Cookie'], /HttpOnly; SameSite=Lax; Max-Age=2592000; Secure$/);
    return r.headers['Set-Cookie'].split(';')[0];
  }
  const device = cookie => ({ headers: { cookie } });
  return { access, create, ask, password, initial, login, state, device };
}

test('only previously verified local windows and tickets work locally during a turn (/api/login never elevates to localWindowVerified)', async t => {
  const { create, login, state } = fixture(t);
  const signedIn = await login();
  let active = false;
  const open = () => create({ hasRunningLocalTurn: () => active });
  let access = open();
  const local = (cookie = '', ticket = '') => ({ local: true, headers: { cookie, 'x-acc-local-ticket': ticket } });
  const issued = [];
  const res = { getHeader: () => ['existing=1'], setHeader: (name, values) => {
    assert.equal(name, 'Set-Cookie');
    assert.equal(values[0], 'existing=1');
    issued.push(values[1]);
  } };
  const first = local();
  access.ensureLocalCookie(first, res);
  assert.equal(first.localWindowVerified, true);
  assert.match(issued[0], /^agentchat_local=[\w-]{32}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=2592000$/);
  const cookie = issued[0].split(';')[0];
  const file = path.join(state, 'local-window-sessions.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(Object.keys(saved).length, 1);
  active = true;
  access = open();
  for (const req of [local(cookie), local('', access.localTicket)]) {
    access.ensureLocalCookie(req, res);
    assert.equal(access.isLocalWindowVerified(req), true);
    assert.equal(access.authed(req), true);
  }
  // Opus H5: /api/login cookie MUST NEVER elevate a loopback caller to localWindowVerified!
  const loginOnlyLocal = local(signedIn);
  access.ensureLocalCookie(loginOnlyLocal, res);
  assert.equal(access.isLocalWindowVerified(loginOnlyLocal), false);
  assert.equal(access.authed(loginOnlyLocal), false);
  assert.equal(access.authed({ ...local(cookie, access.localTicket), local: false }), false);
  fs.writeFileSync(file, JSON.stringify({ [Object.keys(saved)[0]]: Date.now() - 1 }));
  access = open();
  for (const req of [local(), local(cookie), local('agentchat_local=invalid', 'invalid')]) {
    access.ensureLocalCookie(req, res);
    assert.equal(req.localWindowVerified, false);
    assert.equal(access.authed(req), false);
  }
  assert.equal(issued.length, 1);
  active = false;
  assert.equal(access.authed(local()), true);
});

test('the server and tool keys compare exact UTF-8 values', () => {
  assert.equal(safeEq('가', '가'), true);
  assert.equal(safeEq('가', '나'), false);
  assert.equal(safeEq('one', 'longer'), false);
});

test('local access, guest redirection and sign-in page keep the same boundaries', async t => {
  const { access, ask, device, password } = fixture(t);
  assert.equal(access.authed({ local: true }), true);
  assert.equal(access.authed(device('')), false);
  assert.equal(access.info(device('')).token, undefined);
  assert.equal(access.info({ local: true }).token, password);
  assert.equal((await ask('/')).headers.Location, '/login');
  assert.equal((await ask('/api/meta')).code, 401);
  const page = await ask('/login');
  assert.equal(page.headers['Cache-Control'], 'no-store');
  assert.match(page.text, /:root\{--example:1\}/);
  assert.ok(!page.text.includes(password));
});

test('file sessions survive recreation and logging out affects only one device', async t => {
  const { access, login, create, device, ask } = fixture(t);
  const a = await login(), b = await login();
  assert.notEqual(a, b);
  assert.equal(create().authed(device(a)), true);
  const r = await ask('logout', {}, a);
  assert.match(r.headers['Set-Cookie'], /Max-Age=0/);
  assert.equal(access.authed(device(a)), false);
  assert.equal(access.authed(device(b)), true);
  assert.equal(create().info(device('')).logins, 1);
});

test('expired sessions are removed from disk as well as memory', async t => {
  const { create, login, device, state } = fixture(t);
  const cookie = await login();
  const file = path.join(state, 'webchat-logins.json');
  const logins = JSON.parse(fs.readFileSync(file, 'utf8'));
  Object.values(logins)[0].created = new Date(Date.now() - 31 * 86400000).toISOString();
  fs.writeFileSync(file, JSON.stringify(logins));
  assert.equal(create().authed(device(cookie)), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {});
});

test('only the local window can rotate the token, revoking all current sessions', async t => {
  const { login, ask, access, device, password } = fixture(t);
  const cookie = await login();
  assert.equal((await ask('rotate', {})).code, 403);
  assert.equal(access.authed(device(cookie)), true);
  const r = await ask('rotate', {}, '', { local: true });
  assert.equal(r.code, 200);
  assert.notEqual(JSON.parse(r.text).token, password);
  assert.equal(access.authed(device(cookie)), false);
  assert.equal(access.info({ local: true }).token, JSON.parse(r.text).token);
});

test('a password change in hash mode retains only the requesting device', async t => {
  const { login, access, device, ask, password } = fixture(t, true);
  const a = await login(), b = await login();
  const info = access.info({ local: true });
  assert.equal(info.authMode, 'hash');
  assert.equal(info.token, undefined);
  assert.equal(info.tokenFile, '');
  assert.equal((await ask('changePassword', { currentPassword: 'incorrect', newPassword: 'replacement' }, a)).code, 403);
  assert.equal(access.authed(device(b)), true);
  assert.equal((await ask('changePassword', { currentPassword: password, newPassword: 'replacement' }, a)).code, 200);
  assert.equal(access.authed(device(a)), true);
  assert.equal(access.authed(device(b)), false);
  assert.equal((await ask('/api/login', { token: 'replacement' })).code, 200);
});

test('recovery requires the request header and replaces the code and current sessions', async t => {
  const { login, access, device, ask, initial } = fixture(t, true);
  const previous = await login();
  const body = { recoveryCode: initial.recoveryCode, newPassword: 'fixture-after-recovery' };
  assert.equal((await ask('/api/auth/recover', body, '', { headers: {} })).code, 403);
  assert.equal(access.authed(device(previous)), true);
  const r = await ask('/api/auth/recover', body);
  assert.equal(r.code, 200);
  assert.equal(access.authed(device(previous)), false);
  assert.equal(access.authed(device(r.headers['Set-Cookie'].split(';')[0])), true);
  assert.ok(JSON.parse(r.text).newRecoveryCode);
  assert.notEqual(JSON.parse(r.text).newRecoveryCode, body.recoveryCode);
  assert.equal((await ask('/api/auth/recover', body)).code, 401);
});

test('issuing a code preserves sessions and logout-all retains the initiating cookie', async t => {
  const { login, access, device, ask, password } = fixture(t, true);
  const a = await login(), b = await login();
  const r = await ask('recoveryCode', { currentPassword: password }, a);
  assert.equal(r.code, 200);
  assert.ok(JSON.parse(r.text).recoveryCode);
  assert.equal(access.authed(device(b)), true);
  assert.equal((await ask('logoutAll', {}, a)).code, 200);
  assert.equal(access.authed(device(a)), true);
  assert.equal(access.authed(device(b)), false);
});

test('webchat-logins.json hashes session IDs on disk, migrates legacy entries, mints window-key, omits token when busy, guards liveChildren, and restricts host-born self logins', async t => {
  const { create, password, state } = fixture(t);
  // Pre-seed legacy unhashed session entry to verify automatic SHA-256 migration on startup
  const authFile = path.join(state, 'webchat-logins.json');
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(authFile, JSON.stringify({ legacyrawsid: { created: new Date().toISOString() } }));

  let runningTurn = false;
  const liveChildren = new Set();
  const hostTurns = new Set();
  const access = create({
    hasRunningLocalTurn: () => runningTurn,
    liveChildren,
    activeHostTurns: () => [...hostTurns],
    selfIps: ['198.51.100.10'],
  });

  // Legacy plaintext sid still authenticates, while disk file was rewritten to sha256:<hex>
  assert.equal(access.authed({ headers: { cookie: 'agentchat=legacyrawsid' } }), true);
  const diskLoginsAfterBoot = JSON.parse(fs.readFileSync(authFile, 'utf8'));
  assert.equal(Object.hasOwn(diskLoginsAfterBoot, 'legacyrawsid'), false);
  assert.ok(Object.keys(diskLoginsAfterBoot).every(k => /^sha256:[0-9a-f]{64}$/.test(k)));

  function makeRes() {
    return {
      headers: {},
      getHeader(k) { return this.headers[k]; },
      setHeader(k, v) { this.headers[k] = v; },
      writeHead(code, h = {}) { this.code = code; Object.assign(this.headers, h); },
      end(text) { this.text = text; },
    };
  }

  // 1. POST /api/window-key mints a 24-byte base64url key only on loopback when idle (or with localTicket)
  const nonLocalRes = makeRes();
  access.issueWindowKey({ local: false, headers: { 'x-agent-chat': '1' } }, nonLocalRes);
  assert.equal(nonLocalRes.code, 403);

  const keyRes = makeRes();
  access.issueWindowKey({ local: true, headers: { 'x-agent-chat': '1' } }, keyRes);
  assert.equal(keyRes.code, 200);
  const { key: winKey } = JSON.parse(keyRes.text);
  assert.match(winKey, /^[\w-]{32}$/);
  const keyDisk = fs.readFileSync(path.join(state, 'local-window-keys.json'), 'utf8');
  assert.equal(keyDisk.includes(winKey), false, 'plaintext windowKey must never be stored on disk');

  // 2. While turn OR dying liveChildren is active:
  //    - POST /api/window-key is refused without localTicket
  //    - info(req) omits plaintext token unless valid X-Window-Key (or localTicket) is supplied
  runningTurn = false;
  const dyingChild = { jobId: 'j-dying', effectiveTier: 'win' };
  liveChildren.add(dyingChild);

  const busyKeyRes = makeRes();
  access.issueWindowKey({ local: true, headers: { 'x-agent-chat': '1' } }, busyKeyRes);
  assert.equal(busyKeyRes.code, 401, 'liveChildren must block minting window-key even after job.status === done');

  const unverifiedDuringChild = { local: true, headers: {} };
  access.ensureLocalCookie(unverifiedDuringChild, makeRes());
  assert.equal(unverifiedDuringChild.localWindowVerified, false, 'liveChildren must block minting agentchat_local');

  assert.equal(access.info({ local: true, headers: {} }).token, undefined, 'token omitted without X-Window-Key while busy');
  assert.equal(access.info({ local: true, headers: { 'x-window-key': winKey } }).token, password, 'token shown with valid X-Window-Key');
  assert.equal(access.info({ local: true, headers: { 'x-acc-local-ticket': access.localTicket } }).token, password);

  assert.equal(access.requireWindowKey({ local: true, headers: {} }), false);
  assert.equal(access.requireWindowKey({ local: true, headers: { 'x-window-key': winKey } }), true);

  liveChildren.delete(dyingChild);

  // 3. Opus H5: /api/login during active host turn from self IP (even with spoofed X-Forwarded-For!) is restricted until that turn ends
  runningTurn = true;
  hostTurns.add('j-host-1');

  // Self-origin login with spoofed X-Forwarded-For from raw loopback socket
  const selfLoginRes = makeRes();
  await access.guest({
    method: 'POST',
    local: false,
    socket: { remoteAddress: '::ffff:127.0.0.1' },
    headers: { 'x-agent-chat': '1', 'x-forwarded-for': '203.0.113.77' },
    body: { token: password },
  }, selfLoginRes, { pathname: '/api/login' });
  assert.equal(selfLoginRes.code, 200);
  const selfLoginBody = JSON.parse(selfLoginRes.text);
  assert.equal(typeof selfLoginBody.windowKey, 'string');
  const selfSidCookie = selfLoginRes.headers['Set-Cookie'].split(';')[0];
  const selfSidValue = selfSidCookie.split('=')[1];
  const diskRaw = fs.readFileSync(authFile, 'utf8');
  assert.equal(diskRaw.includes(selfSidValue), false, 'raw login sid must never appear on disk');
  assert.equal(diskRaw.includes(selfLoginBody.windowKey), false, 'raw remote windowKey must never appear on disk');

  // Self-origin login from own LAN IP (198.51.100.10) is also restricted
  const lanSelfRes = makeRes();
  await access.guest({
    method: 'POST',
    local: false,
    socket: { remoteAddress: '198.51.100.10' },
    headers: { 'x-agent-chat': '1' },
    body: { token: password },
  }, lanSelfRes, { pathname: '/api/login' });
  const lanSelfCookie = lanSelfRes.headers['Set-Cookie'].split(';')[0];

  // Genuine remote peer login (203.0.113.50) during host turn is NOT restricted
  const remoteRes = makeRes();
  await access.guest({
    method: 'POST',
    local: false,
    socket: { remoteAddress: '203.0.113.50' },
    headers: { 'x-agent-chat': '1' },
    body: { token: password },
  }, remoteRes, { pathname: '/api/login' });
  const remoteCookie = remoteRes.headers['Set-Cookie'].split(';')[0];
  const remoteWinKey = JSON.parse(remoteRes.text).windowKey;

  assert.equal(access.isHostTurnRestricted({ local: false, headers: { cookie: selfSidCookie } }), true);
  assert.equal(access.isHostTurnRestricted({ local: false, headers: { cookie: lanSelfCookie } }), true);
  assert.equal(access.isHostTurnRestricted({ local: false, headers: { cookie: remoteCookie } }), false);
  assert.equal(access.requireWindowKey({ local: false, headers: { cookie: remoteCookie } }), false);
  assert.equal(access.requireWindowKey({ local: false, headers: { cookie: remoteCookie, 'x-window-key': remoteWinKey } }), true);

  // Once j-host-1 finishes (even if another host turn j-host-2 starts later), restriction on selfSidCookie clears
  hostTurns.delete('j-host-1');
  hostTurns.add('j-host-2');
  assert.equal(access.isHostTurnRestricted({ local: false, headers: { cookie: selfSidCookie } }), false);
  assert.equal(access.isHostTurnRestricted({ local: false, headers: { cookie: lanSelfCookie } }), false);
});

test('raw sha256: cookie literals never authenticate, revoke, or match stored login hashes', async t => {
  const { create, login, ask, state, device } = fixture(t);
  const authFile = path.join(state, 'webchat-logins.json');

  // Seed a genuine legacy plaintext SID alongside a malformed sha256: entry on disk
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(authFile, JSON.stringify({
    legacysid: { created: new Date().toISOString() },
    'sha256:not-a-valid-hex-digest': { created: new Date().toISOString() },
  }));

  const booted = create();
  // Genuine legacy cookie authenticates and is migrated to sha256:<64-hex> on disk
  assert.equal(booted.authed(device('agentchat=legacysid')), true);
  assert.equal(booted.authed(device('agentchat=sha256:not-a-valid-hex-digest')), false);

  // Issue a fresh login cookie on the same booted instance so both migrated + new hashes exist on disk
  const loginRes = {
    writeHead(code, headers = {}) { this.code = code; this.headers = headers; },
    end(text) { this.text = text; },
  };
  await booted.guest(
    { method: 'POST', secure: true, body: { token: 'fixture-original' }, headers: { 'x-agent-chat': '1' } },
    loginRes,
    { pathname: '/api/login' }
  );
  assert.equal(loginRes.code, 200);
  const validCookie = loginRes.headers['Set-Cookie'].split(';')[0];
  const freshAccess = create();
  assert.equal(freshAccess.authed(device(validCookie)), true);

  const storedKeys = Object.keys(JSON.parse(fs.readFileSync(authFile, 'utf8')));
  assert.ok(storedKeys.length >= 2);
  for (const hashKey of storedKeys) {
    assert.match(hashKey, /^sha256:[0-9a-f]{64}$/);
    const rawHashCookie = `agentchat=${hashKey}`;
    const encodedHashCookie = `agentchat=${encodeURIComponent(hashKey)}`;

    // Raw stored hash key (plain or URL-encoded) MUST NEVER authenticate or open chromeLogin
    assert.equal(freshAccess.authed(device(rawHashCookie)), false, 'raw sha256:<hash> cookie must be rejected');
    assert.equal(freshAccess.authed(device(encodedHashCookie)), false, 'URL-encoded sha256:<hash> cookie must be rejected');
    assert.equal(freshAccess.chromeLogin(device(rawHashCookie)), null);

    // Guest route returns 401 unauthorized when sent Cookie: agentchat=sha256:<hash>
    const metaRes = {
      writeHead(code, headers = {}) { this.code = code; this.headers = headers; },
      end(text) { this.text = text; },
    };
    await freshAccess.guest(
      { method: 'GET', headers: { cookie: rawHashCookie, 'x-agent-chat': '1' } },
      metaRes,
      { pathname: '/api/meta' }
    );
    assert.equal(metaRes.code, 401);

    // Attempting logout with stolen sha256:<hash> must NOT delete the real user's login record
    const logoutRes = {
      writeHead(code, headers = {}) { this.code = code; this.headers = headers; },
      end(text) { this.text = text; },
    };
    freshAccess.logout({ headers: { cookie: rawHashCookie } }, logoutRes);
  }

  // Real user's session remains intact after spoofed hash-literal attempts
  assert.equal(freshAccess.authed(device(validCookie)), true);
  assert.equal((await ask('/api/meta', undefined, `agentchat=${storedKeys[0]}`)).code, 401);
});
