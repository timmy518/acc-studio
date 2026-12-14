'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { claudeModelName, createClaudeCli } = require('../src/server/claude-cli');

const START = Date.parse('2026-01-01T00:00:00Z');
const MINUTE = 60000;

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: START });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-claude-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'mock-cli');
  fs.writeFileSync(bin, 'first build');
  const previous = process.env.CLAUDE_AUTO_UPDATE;
  process.env.CLAUDE_AUTO_UPDATE = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.CLAUDE_AUTO_UPDATE;
    else process.env.CLAUDE_AUTO_UPDATE = previous;
  });

  const state = { children: [], events: [], usage: [] };
  function spawnModel(file, args) {
    if (state.failSpawn) throw Error('failed to start');
    const child = new EventEmitter();
    child.args = args;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = new EventEmitter();
    child.stdin.end = () => {};
    child.kill = () => { child.killed = true; };
    state.children.push(child);
    return child;
  }
  const load = () => createClaudeCli({
    STATE_DIR: dir, CLAUDE_BIN: bin, spawnModel, helperDir: () => dir, cleanChildEnv: env => env,
    isRestarting: () => state.restarting, claudeLimitState: () => ({ busy: state.checkingLimits }),
    busyReason: () => state.busy, T: text => text,
    holdWork() {
      state.events.push('hold');
      return () => state.events.push('release');
    },
    pump: () => state.events.push('pump'),
    broadcast: event => state.events.push(event),
    claudeUsage: (job, result) => result.usage,
    recordUsage: (job, usage) => state.usage.push({ job, usage }),
  });
  return { ...load(), load, bin, state };
}

test('Claude display names ignore build dates, provider prefixes, revisions and context suffixes', () => {
  assert.equal(claudeModelName('us.anthropic.claude-3-5-sonnet-20241022-v2:0'), 'Sonnet 3.5');
  assert.equal(claudeModelName('claude-opus-4-1-20250805[1m]'), 'Opus 4.1');
  assert.equal(claudeModelName('claude-sonnet-4-5@20250929'), 'Sonnet 4.5');
  assert.equal(claudeModelName('notopus-1-2'), '');
});

test('turns update known aliases once and readers see new ids after a build change', t => {
  const { claudeNoteModel, getClaudeIds, load, state, bin } = fixture(t);
  claudeNoteModel({ model: 'custom' }, 'claude-opus-5-5', '1');
  claudeNoteModel({ model: 'opus' }, 'unrecognized', '1');
  for (let i = 0; i < 2; i++) claudeNoteModel({ model: 'opus' }, 'claude-opus-5-5', '1');
  assert.deepEqual(state.events, ['meta.changed']);
  assert.deepEqual(load().getClaudeIds(), { opus: 'claude-opus-5-5' });
  fs.appendFileSync(bin, 'new build');
  claudeNoteModel({}, 'claude-fable-5-2', '2');
  assert.deepEqual(getClaudeIds(), { '': 'claude-fable-5-2' });
  assert.equal(load().claudeModelList()[0].resolved, 'Fable 5.2');
});

test('a probe that used cache tokens is recorded once and disables discovery for that build across restarts', t => {
  const { claudeProbe, load, state, bin } = fixture(t);
  claudeProbe();
  const child = state.children[0];
  child.stdout.emit('data', 'ignored\n{"type":"res');
  child.stdout.emit('data', 'ult","is_error":true,"usage":{"cache_read_input_tokens":7}}');
  child.emit('error', Error('failed'));
  child.emit('close', 1);
  assert.equal(state.usage.length, 1);
  assert.equal(state.usage[0].job.kind, 'limits');
  assert.equal(state.usage[0].job.ok, false);
  assert.equal(state.usage[0].usage.cache_read_input_tokens, 7);
  const restarted = load();
  restarted.claudeProbe();
  assert.equal(state.children.length, 1);
  fs.appendFileSync(bin, 'changed');
  restarted.claudeProbe();
  assert.equal(state.children.length, 2);
});

test('a probe discards stale output if the executable changes during discovery', t => {
  const { claudeProbe, getClaudeIds, state, bin } = fixture(t);
  claudeProbe();
  const child = state.children[0];
  child.stdout.emit('data', '{"type":"system","subtype":"init","model":"claude-opus-4-1"}\n');
  fs.appendFileSync(bin, 'changed');
  child.emit('close', 0);
  assert.deepEqual(getClaudeIds(), {});
  assert.deepEqual(state.events, []);
  t.mock.timers.tick(999);
  assert.equal(state.children.length, 1);
  t.mock.timers.tick(1);
  assert.equal(state.children.length, 2);
});

test('a timed-out alias waits 30 minutes while other aliases can be probed', t => {
  const { claudeProbe, state } = fixture(t);
  claudeProbe();
  const first = state.children[0];
  t.mock.timers.tick(MINUTE - 1);
  assert.ok(!first.killed);
  t.mock.timers.tick(1);
  assert.equal(first.killed, true);
  first.emit('close', 1);
  t.mock.timers.tick(30 * MINUTE - 1);
  claudeProbe();
  assert.deepEqual(state.children[1].args.slice(-2), ['--model', 'fable']);
  state.children[1].emit('close', 1);
  t.mock.timers.tick(1);
  claudeProbe();
  assert.ok(!state.children[2].args.includes('--model'));
});

test('updates check the current restart, work, quota and probe states before taking the lock', t => {
  const { claudeProbe, claudeUpdate, state } = fixture(t);
  process.env.CLAUDE_AUTO_UPDATE = '0';
  claudeUpdate();
  process.env.CLAUDE_AUTO_UPDATE = '1';
  state.restarting = true;
  claudeProbe();
  claudeUpdate();
  state.restarting = false;
  state.checkingLimits = true;
  claudeUpdate();
  state.checkingLimits = false;
  state.busy = 'queued turn';
  claudeUpdate();
  state.busy = '';
  assert.equal(state.children.length, 0);
  claudeProbe();
  claudeUpdate();
  assert.deepEqual(state.events, []);
  state.children[0].emit('close', 1);
  claudeUpdate();
  claudeProbe();
  claudeUpdate();
  assert.deepEqual(state.events, ['hold']);
  assert.equal(state.children.length, 2);
  assert.deepEqual(state.children[1].args, ['update']);
});

test('update timeout releases queued work once and the daily interval survives a restart', t => {
  const { claudeUpdate, isClaudeUpdating, state, load } = fixture(t);
  claudeUpdate();
  assert.equal(isClaudeUpdating(), true);
  const child = state.children[0];
  t.mock.timers.tick(10 * MINUTE);
  assert.equal(child.killed, true);
  child.emit('error', Error('update failed'));
  child.emit('close', 1);
  assert.equal(isClaudeUpdating(), false);
  assert.deepEqual(state.events, ['hold', 'release', 'pump']);
  const restarted = load();
  assert.ok(restarted.claudeCliState().updateError);
  state.restarting = true;
  t.mock.timers.tick((24 * 60 - 10) * MINUTE - 1);
  state.restarting = false;
  restarted.claudeUpdate();
  assert.equal(state.children.length, 1);
  t.mock.timers.tick(1);
  restarted.claudeUpdate();
  assert.equal(state.children.length, 2);
});

test('a synchronous launch failure clears the update lock and resumes the queue', t => {
  const { claudeUpdate, claudeCliState, state } = fixture(t);
  state.failSpawn = true;
  claudeUpdate();
  assert.equal(claudeCliState().updating, false);
  assert.ok(claudeCliState().updateError);
  assert.deepEqual(state.events, ['hold', 'release', 'pump']);
});

test('Claude initialization advertises exact models, aliases and levels without retaining unrelated fields', () => {
  const { claudeCatalog } = require('../src/server/claude-cli');
  const rows = claudeCatalog([
    { value: 'default', resolvedModel: 'new-default', supportedEffortLevels: ['next'] },
    { value: 'aurora', resolvedModel: 'aurora-7', displayName: 'Aurora 7',
      supportedEffortLevels: ['deep-focus', 'new_2', 'new_2', '--bad'], extra: 'ignore' },
    { value: 'rapid', supportsEffort: false, supportedEffortLevels: ['high'] },
    { value: 'retired', hidden: true }, { value: '--flag' }, { value: 'aurora' }, null,
  ]);
  assert.equal(rows[0].slug, '');
  assert.equal(rows[0].resolved, 'new-default');
  assert.deepEqual(rows[1], { slug: 'aurora', id: 'aurora-7', name: 'Aurora 7', levels: ['deep-focus', 'new_2'] });
  assert.deepEqual(rows[2].levels, []);
  assert.equal(rows.length, 3);
  assert.throws(() => claudeCatalog(null));
});
