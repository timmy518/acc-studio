'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { T } = require('../src/server/i18n');
const { createCliProcess } = require('../src/server/cli-process');

function fixture(fields = {}) {
  const events = [], job = { id: 'j', agent: 'claude', cwd: 'work', status: 'running', ...fields };
  const track = (name, value) => (...args) => { events.push([name, ...args]); return value; };
  const child = Object.assign(new EventEmitter(), {
    stdin: Object.assign(new EventEmitter(), { end: track('input') }), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null, signalCode: null, kill: track('kill'),
  });
  const deps = {
    spawnModel: track('spawn', child), PORT: 1234, jobKey: () => 'mock', projEnv: () => ({ ROOT: 'test' }),
    cleanChildEnv: x => ({ clean: true, ...x }), turnTimeoutMs: () => 0, timeoutLabel: x => x + 'ms',
    handleLine: (_, s) => track('line')(s), broadcast: track('event'),
    finishJob: (j, result) => { j.status = 'done'; track('finish')(result); },
    claudeFinal: track('final', { ok: true, finalText: 'held' }), claudeUsage: (_, u) => ({ recorded: u }),
  };
  const run = () => createCliProcess(deps).startCliProcess(job, 'bin', ['flag'], 'one\ntwo');
  const all = name => events.filter(e => e[0] === name).map(e => e.slice(1));
  return { job, deps, run, events, all, child, result: () => all('finish')[0][0] };
}

test('the child receives the job, project and MCP timeout through a cleaned environment', () => {
  const f = fixture();
  f.run();
  assert.equal(f.job.child, f.child);
  assert.deepEqual(f.all('spawn'), [['bin', ['flag'], {
    cwd: 'work', stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    env: {
      clean: true, AGENT_CHAT_PORT: '1234', AGENT_CHAT_JOB: 'j', AGENT_CHAT_KEY: 'mock',
      ROOT: 'test', MCP_TOOL_TIMEOUT: process.env.MCP_TOOL_TIMEOUT || '1800000',
    },
  }]]);
  assert.equal(f.job.limitMs, 0);
  f.child.emit('close', 0);
  assert.deepEqual(f.result(), { ok: true, error: null });
});

test('only Antigravity print wraps the prompt in a JSON line', () => {
  for (const agent of ['claude', 'codex', 'antigravity']) {
    const f = fixture({ agent });
    f.run();
    const input = f.all('input')[0][0];
    if (agent === 'antigravity') {
      assert.ok(input.endsWith('\n'));
      assert.deepEqual(JSON.parse(input), { event: 'user', message: { content: 'one\ntwo' } });
    } else assert.equal(input, 'one\ntwo');
    f.child.stdin.emit('error', new Error('closed input'));
    f.child.emit('close', 0);
  }
});

test('partial lines, blank lines, CRLF and the final fragment are processed in order', () => {
  const f = fixture();
  f.run();
  for (const data of ['  one\r', '\n\nt', 'wo\n three', '\r\n  four  ']) f.child.stdout.write(Buffer.from(data));
  assert.deepEqual(f.all('line'), [['one'], ['two'], ['three']]);
  f.child.emit('close', 0);
  assert.deepEqual(f.all('line'), [['one'], ['two'], ['three'], ['four']]);
  assert.deepEqual(f.events.slice(-2).map(e => e[0]), ['line', 'finish']);
});

test('an unterminated final result can finish the job before exit code handling', () => {
  const f = fixture();
  f.deps.handleLine = (j, line) => f.deps.finishJob(j, { ok: true, finalText: line });
  f.run();
  f.child.stdout.write(Buffer.from('done'));
  f.child.emit('close', 2);
  assert.deepEqual(f.all('finish'), [[{ ok: true, finalText: 'done' }]]);
});

test('only a running Antigravity turn forwards warning lines, capped at 300 characters', () => {
  for (const agent of ['antigravity', 'codex']) {
    const f = fixture({ agent });
    f.run();
    f.child.stderr.write(Buffer.from('other\r\n WaRnInG: ' + 'a'.repeat(340) + '\n'));
    f.job.status = 'done';
    f.child.stderr.write(Buffer.from('warning: late'));
    f.child.emit('close', 0);
    assert.equal(f.all('event').length, agent === 'codex' ? 0 : 1);
    if (agent === 'antigravity') assert.equal(f.all('event')[0][1].note, '⚠ agy WaRnInG: ' + 'a'.repeat(291));
    assert.equal(f.all('finish').length, 0);
  }
});

test('a spawn exception or child error reports a single failure and clears the timer', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const a = fixture(), b = fixture();
  a.deps.spawnModel = () => { throw new Error('launch'); };
  a.run();
  assert.match(a.result().error, /launch/);
  assert.equal(a.job.child, undefined);
  b.deps.turnTimeoutMs = () => 2000;
  b.run();
  b.child.emit('error', new Error('pipe'));
  b.child.emit('close', 1);
  t.mock.timers.tick(2100);
  assert.match(b.result().error, /pipe/);
  assert.equal(b.all('finish').length, 1);
  assert.equal(b.all('kill').length, 0);
});

test('a timeout stops the child and takes precedence over a replacement or stop', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture({ claudeHeld: true, stopped: true, preempted: true });
  f.deps.turnTimeoutMs = () => 120;
  f.run();
  t.mock.timers.tick(119);
  assert.equal(f.all('kill').length, 0);
  t.mock.timers.tick(1);
  assert.equal(f.all('kill').length, 1);
  assert.equal(f.job.timedOut, true);
  f.child.emit('close', 1);
  assert.equal(f.result().ok, false);
  assert.match(f.result().error, /120ms/);
  assert.equal(f.all('final').length, 0);
});

test('a stopped or superseded Claude turn keeps partial usage instead of the held result', () => {
  for (const preempted of [false, true]) {
    const f = fixture({ stopped: true, preempted, claudeHeld: true, resAcc: { n: 2, last: 'partial' } });
    f.run();
    f.child.emit('close', 0);
    assert.equal(f.result().error, preempted ? T('새 요청으로 전환되어 중단') : T('사용자가 중단'));
    assert.deepEqual(f.result().usage, { recorded: 'partial' });
    assert.equal(f.all('final').length, 0);
  }
  const f = fixture({ claudeHeld: true });
  f.run();
  f.child.emit('close', 0);
  assert.equal(f.result().finalText, 'held');
});

test('exit failure keeps a bounded tail of stderr, ignoring earlier output', () => {
  const f = fixture();
  f.run();
  f.child.stderr.write(Buffer.from('old\n' + 'x'.repeat(20100)));
  f.child.stderr.write(Buffer.from('\nfirst\nsecond\n' + 'z'.repeat(500)));
  f.child.emit('close', 3);
  assert.equal(f.result().ok, false);
  assert.ok(f.result().error.endsWith(('first second ' + 'z'.repeat(500)).slice(0, 400)));
  assert.doesNotMatch(f.result().error, /old|xxxxx/);
});

test('CLI output and diagnostics preserve every split in a UTF-8 character', () => {
  const value = '봄🔍é';
  const bytes = Buffer.from(value);
  for (let i = 1; i < bytes.length; i++) {
    const f = fixture();
    f.run();
    for (const stream of [f.child.stdout, f.child.stderr]) {
      stream.write(bytes.subarray(0, i));
      stream.write(bytes.subarray(i));
    }
    f.child.emit('close', 1);
    assert.deepEqual(f.all('line'), [[value]]);
    assert.ok(f.result().error.endsWith(value));
  }
});

test('Antigravity warnings survive split prefixes, CRLF and a final line without a newline', () => {
  const f = fixture({ agent: 'antigravity' });
  f.run();
  for (const byte of Buffer.from('  warning: 한글🔍\r\nnoise\nWarning: 끝')) {
    f.child.stderr.write(Buffer.of(byte));
  }
  assert.equal(f.all('event').length, 1);
  f.child.emit('close', 0);
  assert.deepEqual(f.all('event').map(([, e]) => e.note), ['⚠ agy warning: 한글🔍', '⚠ agy Warning: 끝']);
});
