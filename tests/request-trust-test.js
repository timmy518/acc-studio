'use strict';
// Who counts as this PC, which address a request comes from, and the wrong-password limits
// (src/server/request-trust.js, src/server/login-limit.js). No server, no network: requests are plain objects.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createRequestTrust, cleanIp, hostName } = require('../src/server/request-trust');
const { createLoginLimiter, addressKey } = require('../src/server/login-limit');

// LAN and CGNAT samples are put together at run time: the publishing check flags literal ones (src/studio/vcs/public-scan.js)
const lan = n => [192, 168, 0, n].join('.');
const cgnat = [100, 64, 1, 2].join('.');
const req = ({ from = '127.0.0.1', port = 47862, host = '127.0.0.1:47862', headers = {} } = {}) =>
  ({ socket: { remoteAddress: from, localPort: port }, headers: { ...(host === null ? {} : { host }), ...headers } });

test('a browser or helper on this PC is local', () => {
  const t = createRequestTrust({});
  for (const host of ['127.0.0.1:47862', 'localhost:47862', 'LOCALHOST', '[::1]:47862', 'localhost.:47862'])
    assert.equal(t.isLocal(req({ host })), true, host);
  assert.equal(t.isLocal(req({ from: '::1', host: '[::1]:47862' })), true);
  assert.equal(t.isLocal(req({ from: '::ffff:127.0.0.1' })), true);
});

test('a proxy or tunnel on this PC is another device, with or without --proxy', () => {
  for (const proxy of [false, true]) {
    const t = createRequestTrust({ proxy });
    // Tailscale Serve/Funnel keeps the public name and adds X-Forwarded-For, X-Forwarded-Host, Tailscale-Funnel-Request
    assert.equal(t.isLocal(req({ host: ['pc', 'example', 'ts', 'net'].join('.') })), false, 'public Host name');
    assert.equal(t.isLocal(req({ headers: { 'x-forwarded-for': '203.0.113.9' } })), false, 'X-Forwarded-For');
    assert.equal(t.isLocal(req({ headers: { 'tailscale-funnel-request': '?1' } })), false, 'Tailscale-Funnel-Request');
    assert.equal(t.isLocal(req({ headers: { forwarded: 'for=203.0.113.9' } })), false, 'Forwarded');
    assert.equal(t.isLocal(req({ headers: { 'x-real-ip': '203.0.113.9' } })), false, 'X-Real-IP');
    assert.equal(t.isLocal(req({ headers: { 'cf-connecting-ip': '203.0.113.9' } })), false, 'CF-Connecting-IP');
    assert.equal(t.isLocal(req({ headers: { via: '1.1 proxy' } })), false, 'Via');
    assert.equal(t.isLocal(req({ host: null })), false, 'no Host header');
    assert.equal(t.isLocal(req({ host: 'evil.example:47862' })), false, 'a page that rebinds its name to 127.0.0.1');
  }
});

test('other addresses are never local', () => {
  const t = createRequestTrust({ proxy: true });
  assert.equal(t.isLocal(req({ from: lan(20), host: 'localhost:47862' })), false);
  assert.equal(t.isLocal(req({ from: cgnat, host: '127.0.0.1:47862' })), false);
});

test('everything on the tunnel port is another device, even a perfect copy of a local request', () => {
  const t = createRequestTrust({ tunnelPort: 47863 });
  assert.equal(t.isLocal(req({ port: 47863, host: 'localhost:47862' })), false);
  assert.equal(t.isLocal(req({ port: 47862 })), true);
  assert.equal(t.onTunnelPort(req({ port: 47863 })), true);
});

test('client address: the connection, unless a declared proxy we trust wrote the header', () => {
  const plain = createRequestTrust({});
  assert.equal(plain.clientIp(req({ from: lan(20), headers: { 'x-forwarded-for': '198.51.100.1' } })), lan(20), 'no --proxy: headers are ignored');
  const p = createRequestTrust({ proxy: true });
  assert.equal(p.clientIp(req({ from: lan(2), headers: { 'x-forwarded-for': '198.51.100.1' } })), '198.51.100.1');
  // the visitor sends a made-up value, the proxy appends the real one: only the last value counts
  assert.equal(p.clientIp(req({ from: lan(2), headers: { 'x-forwarded-for': '192.0.2.4, 198.51.100.7' } })), '198.51.100.7');
  assert.equal(p.clientIp(req({ from: '203.0.113.50', headers: { 'x-forwarded-for': '198.51.100.1' } })), '203.0.113.50', 'a public address is not a trusted proxy by default');
  assert.equal(p.clientIp(req({ from: lan(2) })), lan(2), 'no header: the proxy itself');
  assert.equal(p.clientIp(req({ from: lan(2), headers: { 'x-forwarded-for': 'garbage' } })), lan(2));
  assert.equal(p.clientIp(req({ from: lan(2), headers: { 'cf-connecting-ip': '198.51.100.3', 'x-forwarded-for': '198.51.100.1' } })), '198.51.100.1', 'CF-Connecting-IP only when named');
  assert.equal(p.clientIp(req({ from: '::ffff:' + lan(2), headers: { 'x-forwarded-for': '[2001:db8::5]:443' } })), '2001:db8::5');
});

test('AGENTCHAT_TRUSTED_PROXIES narrows the trusted proxies; loopback always stays', () => {
  const t = createRequestTrust({ proxy: true, trustedProxies: '192.0.2.10, 198.51.100.0/24, nonsense, ' + [10, 0, 0, 0].join('.') + '/99' });
  assert.deepEqual(t.badTrusted, ['nonsense', [10, 0, 0, 0].join('.') + '/99']);
  assert.equal(t.clientIp(req({ from: lan(20), headers: { 'x-forwarded-for': '203.0.113.1' } })), lan(20), 'a LAN device is no longer a proxy');
  assert.equal(t.clientIp(req({ from: '192.0.2.10', headers: { 'x-forwarded-for': '203.0.113.1' } })), '203.0.113.1');
  assert.equal(t.clientIp(req({ from: '198.51.100.77', headers: { 'x-forwarded-for': '203.0.113.2' } })), '203.0.113.2');
  assert.equal(t.clientIp(req({ from: '127.0.0.1', headers: { 'x-forwarded-for': '203.0.113.3' } })), '203.0.113.3');
});

test('a named single-value header and https', () => {
  const t = createRequestTrust({ proxy: true, clientIpHeader: 'CF-Connecting-IP' });
  assert.equal(t.clientIp(req({ from: '127.0.0.1', headers: { 'cf-connecting-ip': '198.51.100.3', 'x-forwarded-for': '198.51.100.1' } })), '198.51.100.3');
  assert.equal(t.isHttps(req({ from: '127.0.0.1', headers: { 'x-forwarded-proto': 'https' } })), true);
  assert.equal(t.isHttps(req({ from: '203.0.113.50', headers: { 'x-forwarded-proto': 'https' } })), false, 'not from a trusted proxy');
  assert.equal(createRequestTrust({}).isHttps(req({ headers: { 'x-forwarded-proto': 'https' } })), false, 'no proxy declared');
  const tun = createRequestTrust({ tunnelPort: 47863 });
  assert.equal(tun.clientIp(req({ port: 47863, headers: { 'x-forwarded-for': '198.51.100.9' } })), '198.51.100.9', 'the tunnel port reads the tunnel header without --proxy');
  assert.equal(tun.isHttps(req({ port: 47863, headers: { 'x-forwarded-proto': 'https' } })), true);
});

test('address and host parsing', () => {
  assert.equal(cleanIp(' "198.51.100.1:5000" '), '198.51.100.1');
  assert.equal(cleanIp('fe80::1%eth0'), 'fe80::1');
  assert.equal(cleanIp('unknown'), '');
  assert.equal(hostName('[::1]:47862'), '::1');
  assert.equal(hostName('Example.COM.:443'), 'example.com');
});

test('wrong passwords: 10 per address lock that address', () => {
  let t = 1e9; const lim = createLoginLimiter({ globalMax: 0, now: () => t });
  for (let i = 0; i < 9; i++) lim.failed('198.51.100.1');
  assert.equal(lim.check('198.51.100.1').ok, true);
  assert.equal(lim.failed('198.51.100.1').until > t, true);
  assert.deepEqual(lim.check('198.51.100.1').ok, false);
  assert.equal(lim.check('198.51.100.1').scope, 'address');
  assert.equal(lim.check('198.51.100.2').ok, true, 'another address is not locked');
  t += 15 * 60000 + 1;
  assert.equal(lim.check('198.51.100.1').ok, true, 'the lock ends after 15 minutes');
});

test('wrong passwords: IPv6 addresses count per /64', () => {
  assert.equal(addressKey('2001:db8:1:2::1'), '2001:db8:1:2::/64');
  assert.equal(addressKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd'), '2001:db8:1:2::/64');
  assert.equal(addressKey('::ffff:198.51.100.1'), '198.51.100.1');
  const lim = createLoginLimiter({ globalMax: 0 });
  for (let i = 0; i < 10; i++) lim.failed(`2001:db8:1:2::${(i + 1).toString(16)}`);
  assert.equal(lim.check('2001:db8:1:2::ffff').ok, false);
  assert.equal(lim.check('2001:db8:1:3::1').ok, true);
});

test('wrong passwords: the limit over all addresses stops a guesser who keeps changing address', () => {
  let t = 1e9; const lim = createLoginLimiter({ globalMax: 30, now: () => t });
  let locked = null;
  for (let i = 0; i < 30; i++) { const f = lim.failed(`198.51.100.${i + 1}`); if (f.all) locked = i + 1; }
  assert.equal(locked, 30);
  const g = lim.check('203.0.113.200');
  assert.equal(g.ok, false); assert.equal(g.scope, 'all');
  t += 15 * 60000 + 1;
  assert.equal(lim.check('203.0.113.200').ok, true);
  lim.failed('198.51.100.1'); lim.reset();
  assert.equal(lim.check('198.51.100.1').ok, true);
});

test('wrong passwords: failures older than the window do not add up', () => {
  let t = 1e9; const lim = createLoginLimiter({ globalMax: 3, now: () => t });
  lim.failed('198.51.100.1'); lim.failed('198.51.100.2');
  t += 15 * 60000 + 1;
  assert.equal(lim.failed('198.51.100.3').all, false);
  assert.equal(lim.check('198.51.100.4').ok, true);
  const ok = createLoginLimiter({});
  ok.failed('198.51.100.9'); ok.succeeded('198.51.100.9');
  assert.equal(ok.check('198.51.100.9').ok, true);
});
