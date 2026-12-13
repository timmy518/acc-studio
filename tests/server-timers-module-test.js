'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const timers = require('../src/server/server-timers');

function clock(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 0 });
  return ms => t.mock.timers.tick(ms);
}

test('the early log check leaves the hourly schedule anchored at startup', t => {
  const tick = clock(t);
  const calls = [];
  timers.startLogRotation(() => calls.push(Date.now()));
  tick(9_999);
  assert.deepEqual(calls, []);
  tick(1);
  tick(3_590_000);
  tick(3_600_000);
  assert.deepEqual(calls, [10_000, 3_600_000, 7_200_000]);
});

test('window pings repeat and snapshot cleanup runs once', t => {
  const tick = clock(t);
  const calls = [];
  timers.startWindowPings(() => calls.push('ping'));
  timers.scheduleSnapshotCleanup(() => calls.push('prune'));
  tick(14_999);
  assert.deepEqual(calls, []);
  tick(1);
  tick(5_000);
  tick(10_000);
  tick(15_000);
  assert.deepEqual(calls, ['ping', 'prune', 'ping', 'ping']);
});

test('scheduled jobs are polled after 15 seconds and at the original 30 second boundaries', t => {
  const tick = clock(t);
  const calls = [];
  timers.startScheduleChecks(() => calls.push(Date.now()));
  tick(15_000);
  tick(15_000);
  tick(15_000);
  assert.deepEqual(calls, [15_000, 30_000]);
  tick(15_000);
  assert.deepEqual(calls, [15_000, 30_000, 60_000]);
});

test('Claude limit checks use the same age at one minute and every half hour thereafter', t => {
  const tick = clock(t);
  const calls = [];
  timers.startClaudeLimits(age => calls.push([Date.now(), age]), 123);
  tick(59_999);
  assert.deepEqual(calls, []);
  tick(1);
  tick(1_740_000);
  assert.deepEqual(calls, [[60_000, 123]]);
  tick(60_000);
  tick(1_800_000);
  assert.deepEqual(calls, [[60_000, 123], [1_860_000, 123], [3_660_000, 123]]);
});

test('Claude timings default to a 90 second probe and a ten minute update check', () => {
  const defaults = { probeStart: 90_000, updateStart: 600_000, updateCheck: 600_000 };
  assert.deepEqual(timers.claudeTiming({}), defaults);
  assert.deepEqual(timers.claudeTiming({
    CLAUDE_PROBE_START_MS: 'bad', CLAUDE_UPDATE_START_MS: '', CLAUDE_UPDATE_CHECK_MS: '0',
  }), defaults);
});

test('the update delay inherits the interval unless the two are set separately', () => {
  const env = { CLAUDE_PROBE_START_MS: '15', CLAUDE_UPDATE_CHECK_MS: '23' };
  assert.deepEqual(timers.claudeTiming(env), { probeStart: 15, updateCheck: 23, updateStart: 23 });
  env.CLAUDE_UPDATE_START_MS = '11';
  assert.deepEqual(timers.claudeTiming(env), { probeStart: 15, updateCheck: 23, updateStart: 11 });
});

test('the first call starts the interval without waiting for an asynchronous result', t => {
  const tick = clock(t);
  const calls = [];
  timers.repeatAfter(() => {
    calls.push(Date.now());
    return new Promise(() => {});
  }, 27, 10);
  tick(26);
  assert.deepEqual(calls, []);
  tick(1);
  tick(10);
  tick(10);
  assert.deepEqual(calls, [27, 37, 47]);
});

for (const installed of [true, false]) {
  test('Antigravity checks the executable at lookup time, installed=' + installed, t => {
    const tick = clock(t);
    const calls = [];
    let present = !installed;
    t.mock.method(fs, 'existsSync', name => { calls.push(name); return present; });
    timers.primeAntigravity({
      AGY_BIN: 'fixture', agyModels: () => calls.push('list'), agyLimitsRefresh: force => calls.push(force),
    });
    tick(1_499);
    assert.deepEqual(calls, []);
    present = installed;
    tick(1);
    assert.deepEqual(calls, installed ? ['fixture', 'list'] : ['fixture']);
    tick(6_500);
    tick(30_000);
    assert.deepEqual(calls, installed ? ['fixture', 'list', true] : ['fixture', true]);
  });
}

test('pending cleanup reads the latest list and skips work that has already finished', t => {
  const tick = clock(t);
  const a = { deletePending: ['old'] }, b = { deletePending: [] };
  const calls = [];
  for (const s of [a, b]) timers.schedulePendingCleanup(s, async () => {
    calls.push(...s.deletePending);
    return { complete: true };
  });
  tick(2_999);
  assert.deepEqual(calls, []);
  a.deletePending = [];
  b.deletePending = ['current'];
  tick(1);
  tick(3_000);
  assert.deepEqual(calls, ['current']);
});

test('only an incomplete cleanup result produces the retry warning', async t => {
  const tick = clock(t);
  const warnings = [];
  t.mock.method(console, 'warn', line => warnings.push(line));
  for (const purge of [
    async () => ({ complete: true }), async () => ({ complete: false }), async () => { throw new Error('test'); },
  ]) timers.schedulePendingCleanup({ deletePending: ['pending'] }, purge);
  tick(3_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /다음 시작/);
});
