'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { listenAddress, proxyOptions, startListeners } = require('../src/server/server-listeners');

const argv = (...args) => ['node', 'server', ...args];

test('the first numeric argument overrides PORT and the default stays local', () => {
  assert.deepEqual(listenAddress(argv(), {}), { PORT: 47862, LAN: false, HOSTNAME: '127.0.0.1' });
  assert.equal(listenAddress(argv('--proxy', '50123', '50124'), { PORT: '50125' }).PORT, 50123);
  assert.equal(listenAddress(argv('123a', '--tunnel-port=50123'), { PORT: '50125' }).PORT, 50125);
});

test('LAN flags and wildcard hosts use the LAN listener while a specific host is retained', () => {
  for (const env of [{ LIVE_VIEW_HOST: '0.0.0.0' }, { LIVE_VIEW_HOST: '::' }, {}]) {
    const args = env.LIVE_VIEW_HOST ? argv() : argv('--lan');
    assert.deepEqual(listenAddress(args, env), { PORT: 47862, LAN: true, HOSTNAME: '0.0.0.0' });
  }
  assert.equal(listenAddress(argv(), { LIVE_VIEW_HOST: '::1' }).HOSTNAME, '::1');
  assert.equal(listenAddress(argv('--lan'), { LIVE_VIEW_HOST: '::1' }).HOSTNAME, '0.0.0.0');
});

test('an explicit tunnel option overrides the environment, including an empty value', () => {
  const env = { LIVE_VIEW_PROXY: '1', AGENTCHAT_TUNNEL_PORT: '50120' };
  assert.deepEqual(proxyOptions(50100, argv(), env), { TRUST_PROXY: true, TUNNEL_PORT: 50120 });
  assert.deepEqual(proxyOptions(50100, argv('--tunnel-port='), env), { TRUST_PROXY: true, TUNNEL_PORT: 0 });
  assert.deepEqual(proxyOptions(50100, argv('--tunnel-port=1', '--tunnel-port=2'), env), { TRUST_PROXY: true, TUNNEL_PORT: 1 });
  assert.deepEqual(proxyOptions(50100, argv('--proxy', '--tunnel-port=65535'), {}), { TRUST_PROXY: true, TUNNEL_PORT: 65535 });
  assert.deepEqual(proxyOptions(50100, argv(), {}), { TRUST_PROXY: false, TUNNEL_PORT: 0 });
});

// No sockets, listeners or process exits in these tests.
function fixture(t) {
  const events = [], errors = [], warnings = [], logs = [], servers = [], requests = [];
  const probe = new EventEmitter();
  let timeout;
  probe.setTimeout = (ms, fn) => { events.push(['timeout', ms]); timeout = fn; };
  probe.destroy = () => events.push('destroy');
  t.mock.method(process, 'exit', code => { throw Object.assign(Error('exit'), { code }); });
  t.mock.method(console, 'error', s => errors.push(s));
  t.mock.method(console, 'warn', s => warnings.push(s));
  t.mock.method(console, 'log', s => logs.push(s));
  t.mock.method(require('node:net'), 'connect', options => { events.push(['probe', options]); return probe; });
  t.mock.method(require('node:http'), 'createServer', handler => {
    const server = new EventEmitter();
    server.listen = (port, host, fn) => {
      server.ready = fn;
      events.push(['listen', port, host]);
    };
    servers.push(server);
    requests.push(handler);
    return server;
  });
  const options = {
    address: listenAddress(argv(), {}), proxy: proxyOptions(47862, argv(), {}),
    startup: {
      LOG: 'test.jsonl', CLAUDE_BIN: 'c', CODEX_BIN: 'x', AGY_BIN: 'a', AGY_PRINT: false,
      defaultCwd: () => 'work', TOKEN_FILE: 'fixture.txt', LOGIN_GLOBAL_LIMIT: 0,
    },
    handleRequest() {}, reqTrust: { badTrusted: [] }, lanAddresses: () => [{ address: '192.0.2.10' }],
    onReady() { events.push('ready'); },
  };
  return { options, probe, servers, requests, events, errors, logs, warnings, timeout: () => timeout() };
}

test('missing, invalid or colliding tunnel ports stop startup with code 2', t => {
  const { errors, servers } = fixture(t);
  for (const arg of ['--tunnel-port', ...['0', '-1', '1.2', 'x', '65536', '47862'].map(x => '--tunnel-port=' + x)]) {
    assert.throws(() => proxyOptions(47862, argv(arg), {}), { code: 2 });
  }
  assert.throws(() => proxyOptions(47862, argv(), { AGENTCHAT_TUNNEL_PORT: '47862' }), { code: 2 });
  assert.equal(errors.length, 8);
  assert.equal(servers.length, 0);
});

test('a listener on loopback blocks another server before binding, including LAN mode', t => {
  const { options, probe, events, errors, timeout } = fixture(t);
  options.address = listenAddress(argv('--lan'), {});
  startListeners(options);
  assert.throws(() => probe.emit('connect'), { code: 3 });
  timeout();
  probe.emit('error', Error('late'));
  assert.deepEqual(events, [['probe', { host: '127.0.0.1', port: 47862 }], ['timeout', 2000], 'destroy']);
  assert.equal(errors.length, 1);
});

test('a refused probe starts the primary listener exactly once and defers ready work until listen', t => {
  const { options, probe, events, servers, timeout, logs } = fixture(t);
  startListeners(options);
  probe.emit('error', Error('refused'));
  timeout();
  probe.emit('connect');
  assert.deepEqual(events.slice(2), ['destroy', ['listen', 47862, '127.0.0.1']]);
  assert.equal(logs.length, 0);
  servers[0].ready();
  assert.equal(events.at(-1), 'ready');
  assert.ok(logs[0].includes('127.0.0.1:47862'));
  assert.equal(servers.length, 1);
});

test('a timed out probe binds once, then starts a loopback-only tunnel with the same handler', t => {
  const { options, probe, timeout, events, servers, requests, logs, warnings } = fixture(t);
  options.address = listenAddress(argv('--lan'), {});
  options.proxy = proxyOptions(47862, argv('--proxy', '--tunnel-port=47864'), {});
  options.reqTrust = { badTrusted: ['bad address'], defaultTrusted: false, ipHeader: 'x-forwarded-for' };
  options.startup.LOGIN_GLOBAL_LIMIT = 50;
  startListeners(options);
  timeout();
  probe.emit('connect');
  probe.emit('error', Error('late'));
  servers[0].ready();
  assert.deepEqual(events.slice(2), ['destroy', ['listen', 47862, '0.0.0.0'], 'ready', ['listen', 47864, '127.0.0.1']]);
  assert.deepEqual(requests, [options.handleRequest, options.handleRequest]);
  servers[1].ready();
  for (const marker of ['localhost:47862', '192.0.2.10:47862', '--proxy', '50', '127.0.0.1:47864']) {
    assert.ok(logs.some(s => s.includes(marker)), marker);
  }
  assert.equal(warnings.length, 1);
});

test('an occupied primary port and other listen errors retain different exit codes', t => {
  const { options, servers, probe, errors } = fixture(t);
  startListeners(options);
  probe.emit('error', Error('refused'));
  assert.throws(() => servers[0].emit('error', { code: 'EADDRINUSE' }), { code: 3 });
  assert.throws(() => servers[0].emit('error', Error('no access')), { code: 1 });
  assert.ok(errors[0].includes('47862'));
  assert.ok(errors[1].includes('no access'));
});

test('a tunnel failure is logged after normal startup and leaves the main listener in place', t => {
  const { options, servers, probe, events, errors } = fixture(t);
  options.proxy.TUNNEL_PORT = 47864;
  startListeners(options);
  probe.emit('error', Error('refused'));
  servers[0].ready();
  servers[1].emit('error', { code: 'EADDRINUSE' });
  assert.equal(errors.length, 1);
  assert.ok(errors[0].includes('47864'));
  assert.ok(errors[0].includes('EADDRINUSE'));
  assert.equal(events.filter(x => x === 'ready').length, 1);
  assert.equal(servers[0].listenerCount('error'), 1);
});
