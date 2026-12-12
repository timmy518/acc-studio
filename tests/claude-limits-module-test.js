'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createClaudeLimits } = require('../src/server/claude-limits');

const START = Date.parse('2026-01-01T00:00:00Z');
const MINUTE = 60000;
const iso = ms => new Date(ms).toISOString();

function fixture(t, claude = null) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: START });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-claude-limits-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, '.claude.json');
  const limitsFile = path.join(dir, 'usage-limits.json');
  const limits = { claude, codex: { at: iso(START), windows: {} } };
  const state = { restarting: false, children: [], notes: [], usage: [] };
  function cache(fetchedAtMs, utilization) {
    fs.writeFileSync(stateFile, JSON.stringify({ cachedUsageUtilization: { fetchedAtMs, utilization } }));
  }
  function spawnModel() {
    if (state.failSpawn) throw Error('spawn failed');
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = new EventEmitter();
    child.stdin.end = () => {};
    child.kills = 0;
    child.kill = () => { child.kills++; };
    child.write = text => child.stdout.emit('data', Buffer.from(text));
    state.children.push(child);
    return child;
  }
  const api = createClaudeLimits({
    CLAUDE_BIN: __filename, CLAUDE_STATE_JSON: stateFile, LIMITS_FILE: limitsFile, limits,
    epochIso: s => s ? iso(s * 1000) : null,
    isRestarting: () => state.restarting, spawnModel, helperDir: () => dir, cleanChildEnv: env => env,
    noteLimits(agent, reading, full) {
      state.notes.push({ agent, full });
      limits[agent] = reading;
    },
    claudeUsage: (job, result) => ({ model: job.model, ...result.usage }),
    recordUsage: (job, usage) => state.usage.push({ job, usage }),
    T: text => text,
  });
  return { ...api, cache, state, limits, limitsFile };
}

test('startup maps legacy windows by record time and preserves other agents in the saved snapshot', t => {
  const { limits, limitsFile } = fixture(t, {
    at: iso(START), windows: {
      seven_day_opus: { pct: 27 },
      'Opus · 주간': { pct: 11, at: iso(START - 1) },
      seven_day_overage_included: { pct: 39 },
      'Custom · 주간': { pct: 42, at: iso(START + 1) },
      unrecognized: { pct: 99 },
    },
  });
  assert.deepEqual(limits.claude.windows, {
    'Opus · 주간': { pct: 27 }, 'Custom · 주간': { pct: 42, at: iso(START + 1) },
  });
  assert.deepEqual(JSON.parse(fs.readFileSync(limitsFile, 'utf8')), limits);
});

test('events use the current model-specific week and fall back to Fable for ambiguous plans', t => {
  const { limits, normalizeClaudeLimits } = fixture(t);
  limits.claude = { windows: { 'Custom · 주간': {}, 'Sonnet · 주간': {} } };
  const event = { rateLimitType: 'seven_day_overage_included', utilization: 0.2346, resetsAt: START / 1000, status: 'allowed' };
  assert.deepEqual(normalizeClaudeLimits(event).windows, {
    'Custom · 주간': { pct: 23.5, resetsAt: iso(START), status: 'allowed' },
  });
  limits.claude = { windows: { 'First · 주간': {}, 'Second · 주간': {} } };
  assert.deepEqual(Object.keys(normalizeClaudeLimits(event).windows), ['Fable · 주간']);
  assert.equal(normalizeClaudeLimits({ ...event, unifiedWindows: { unknown: {} } }), null);
});

test('cache polling waits one minute and a complete snapshot takes precedence over legacy model fields', t => {
  const { limits, cache, state, claudeLimitsRefresh } = fixture(t);
  cache(START, { seven_day: { utilization: 15 } });
  claudeLimitsRefresh();
  cache(START + 1, {
    seven_day_opus: { utilization: 44 }, seven_day_sonnet: { utilization: 38 },
    limits: [
      { kind: 'weekly_all', percent: 27.16, resets_at: 'invalid' },
      { kind: 'weekly_scoped', percent: 66, scope: { model: { display_name: 'Opus' } } },
    ],
  });
  t.mock.timers.tick(MINUTE - 1);
  claudeLimitsRefresh();
  assert.equal(limits.claude.windows.seven_day.pct, 15);
  t.mock.timers.tick(1);
  claudeLimitsRefresh();
  const windows = limits.claude.windows;
  assert.deepEqual(windows.seven_day, { pct: 27.2, resetsAt: null, at: iso(START + 1) });
  assert.equal(windows['Opus · 주간'].pct, 66);
  assert.equal(windows['Sonnet · 주간'].pct, 38);
  assert.deepEqual(state.notes, [{ agent: 'claude', full: true }, { agent: 'claude', full: true }]);
  assert.equal(state.children.length, 0);
});

test('idle and foreground refreshes honor their age boundaries, restart state and a pending run', t => {
  const { state, limits, claudeLimitsRefresh, claudeLimitState, CLAUDE_LIMIT_IDLE } = fixture(t);
  assert.equal(CLAUDE_LIMIT_IDLE, 360 * MINUTE);
  limits.claude = { at: iso(START - CLAUDE_LIMIT_IDLE + 1) };
  claudeLimitsRefresh(CLAUDE_LIMIT_IDLE);
  assert.equal(state.children.length, 0);
  t.mock.timers.tick(1);
  state.restarting = true;
  claudeLimitsRefresh(CLAUDE_LIMIT_IDLE);
  assert.equal(state.children.length, 0);
  state.restarting = false;
  claudeLimitsRefresh(CLAUDE_LIMIT_IDLE);
  claudeLimitsRefresh();
  assert.equal(state.children.length, 1);
  assert.equal(claudeLimitState().busy, true);
  const child = state.children[0];
  child.write('ignored\n{"type":"rate_limit_');
  child.write('event","rate_limit_info":{"unifiedWindows":{"five_hour":{"utilization":0.3}}}}');
  child.emit('close');
  assert.equal(claudeLimitState().ok, true);
  assert.deepEqual(state.notes, [{ agent: 'claude', full: undefined }]);
  t.mock.timers.tick(10 * MINUTE - 1);
  claudeLimitsRefresh();
  assert.equal(state.children.length, 1);
  t.mock.timers.tick(1);
  claudeLimitsRefresh();
  assert.equal(state.children.length, 2);
});

test('a newer turn outranks the cache that a running check reads on exit', t => {
  const { state, limits, cache, claudeLimitsRefresh, claudeLimitState } = fixture(t);
  claudeLimitsRefresh();
  cache(START, { seven_day: { utilization: 11 } });
  t.mock.timers.tick(1);
  limits.claude = { at: iso(Date.now()), windows: { seven_day: { pct: 64 } } };
  state.children[0].emit('close');
  assert.equal(claudeLimitState().ok, true);
  assert.equal(limits.claude.windows.seven_day.pct, 64);
  assert.equal(state.notes.length, 0);
});

test('failed starts back off for 30 minutes and hung helpers are killed at 90 seconds', t => {
  const { state, claudeLimitsRefresh, claudeLimitState } = fixture(t);
  state.failSpawn = true;
  claudeLimitsRefresh();
  assert.equal(claudeLimitState().busy, false);
  assert.equal(claudeLimitState().ok, false);
  state.failSpawn = false;
  t.mock.timers.tick(30 * MINUTE - 1);
  claudeLimitsRefresh();
  assert.equal(state.children.length, 0);
  t.mock.timers.tick(1);
  claudeLimitsRefresh();
  const child = state.children[0];
  t.mock.timers.tick(89999);
  assert.equal(child.kills, 0);
  t.mock.timers.tick(1);
  assert.equal(child.kills, 1);
  child.emit('close');
  assert.equal(claudeLimitState().nextAt, iso(Date.now() + 30 * MINUTE));
});

test('a failed result with only cache tokens is billed once and subsequent checks keep the daily interval', t => {
  const { state, claudeLimitsRefresh, claudeLimitState } = fixture(t);
  claudeLimitsRefresh();
  const child = state.children[0];
  child.write(JSON.stringify({ type: 'result', is_error: true, usage: { cache_read_input_tokens: 7 } }));
  child.emit('error', Error('failed'));
  child.emit('close');
  assert.equal(state.usage.length, 1);
  assert.equal(state.usage[0].job.ok, false);
  assert.equal(state.usage[0].job.kind, 'limits');
  assert.deepEqual(state.usage[0].usage, { model: 'haiku', cache_read_input_tokens: 7 });
  assert.equal(claudeLimitState().paid, true);
  const day = 24 * 60 * MINUTE;
  t.mock.timers.tick(day - 1);
  claudeLimitsRefresh();
  assert.equal(state.children.length, 1);
  assert.equal(child.kills, 0);
  t.mock.timers.tick(1);
  claudeLimitsRefresh();
  state.children[1].emit('close');
  assert.equal(claudeLimitState().nextAt, iso(Date.now() + day));
});
