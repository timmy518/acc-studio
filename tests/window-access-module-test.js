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
  const create = () => createWindowAccess({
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
