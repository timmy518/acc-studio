'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { probeWslCapabilities, probeWslCapabilitiesAsync } = require('../src/sandbox/wsl-sandbox');

test('nonblocking host discovery uses the same WSL decisions and command options', async () => {
  const distro = { status: 0, stdout: Buffer.from('Ubuntu\r\n', 'utf16le') };
  const paths = { status: 0, stdout: 'BWRAP=/usr/bin/bwrap\nNODE=/usr/bin/node\nCODEX=/opt/codex\nCODEX_REAL=/opt/codex\nBINFMT=0\n' };
  const timeout = { status: null, error: { code: 'ETIMEDOUT' } };
  const missing = { status: 1 };
  const thrown = Error('not installed');
  for (const results of [[distro, paths], [distro, timeout], [distro, missing],
    [distro, thrown], [thrown], [missing], [timeout], [{ status: 0, stdout: Buffer.alloc(0) }]]) {
    const calls = [], asyncCalls = [];
    function next(history, params) {
      const response = results[history.length];
      history.push(params);
      if (response instanceof Error) throw response;
      return response;
    }
    const opts = { platform: 'win32', timeoutMs: 1729 };
    const sync = probeWslCapabilities({ ...opts, spawnSync: (...args) => next(calls, args) });
    const live = await probeWslCapabilitiesAsync({ ...opts, run: async (...args) => next(asyncCalls, args) });
    assert.deepEqual(live, sync);
    assert.deepEqual(asyncCalls, calls);
    assert.equal(calls.length, results.length);
    if (results[1] === paths) assert.equal(live.available, true);
  }
  assert.deepEqual(await probeWslCapabilitiesAsync({ platform: 'linux' }), probeWslCapabilities({ platform: 'linux' }));
});
