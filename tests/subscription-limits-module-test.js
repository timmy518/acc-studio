'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { T, current } = require('../src/server/i18n');
const { createSubscriptionLimits } = require('../src/server/subscription-limits');

const START = Date.parse('2026-01-01T00:00:00Z');
const iso = ms => new Date(ms).toISOString();

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-subscription-limits-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateDir = path.join(dir, 'state');
  const file = path.join(stateDir, 'usage-limits.json');
  const state = {
    settings: {}, installed: new Set(['codex']), running: { claude: new Set() },
    reserves: { reserve5h: 0, reserveWeek: 0 }, events: [],
  };
  const open = () => createSubscriptionLimits({
    STATE_DIR: stateDir, LIMITS_FILE: file, T, AGENTS: ['claude', 'codex', 'antigravity'],
    running: state.running, getSettings: () => state.settings, agentLimitsOf: () => state.reserves,
    hasAgentAvailable: agent => state.installed.has(agent),
    broadcast: (type, body) => state.events.push([type, body]),
  });
  return { ...open(), state, file, open };
}

test('partial Claude readings preserve earlier windows and their individual timestamps across restarts', t => {
  const { noteLimits, limits, state, file, open } = fixture(t);
  assert.deepEqual(limits, { claude: null, codex: null, antigravity: null });
  limits.claude = { at: iso(START - 1000), plan: 'pro', windows: { seven_day: { pct: 8 }, five_hour: { pct: 4 } } };
  const input = { at: iso(START), windows: {
    five_hour: { pct: 20 }, 'Opus · 주간': { pct: 10, at: iso(START - 500) }, ignored: null,
  } };
  const reading = noteLimits('claude', input);
  assert.deepEqual(reading, { at: iso(START), plan: 'pro', windows: {
    seven_day: { pct: 8, at: iso(START - 1000) }, five_hour: { pct: 20, at: iso(START) },
    'Opus · 주간': { pct: 10, at: iso(START - 500) },
  } });
  assert.equal(input.windows.five_hour.at, undefined);
  assert.equal(noteLimits('claude', null), reading);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), limits);
  assert.deepEqual(open().limits.claude, reading);
  assert.deepEqual(state.events, [['usage.limits', { agent: 'claude', ...reading }]]);
});

test('full Claude readings and other agents replace their own windows without dropping other agents', t => {
  const { noteLimits, limits, open } = fixture(t);
  const all = { at: iso(START), windows: { seven_day: { pct: 8 }, five_hour: { pct: 6 } } };
  for (const agent of Object.keys(limits)) noteLimits(agent, all);
  for (const agent of Object.keys(limits)) {
    noteLimits(agent, { at: iso(START), windows: { seven_day: { pct: 9 } } }, agent === 'claude');
    assert.deepEqual(limits[agent].windows, { seven_day: { pct: 9, at: iso(START) } });
  }
  assert.deepEqual(open().limits, limits);
});

test('corrupt state and failed writes still allow updates in memory and notifications', t => {
  const { file, open, state } = fixture(t);
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, '{');
  const { limits, noteLimits } = open();
  assert.equal(limits.codex, null);
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  noteLimits('codex', { at: iso(START), windows: { five_hour: { pct: 51 } } });
  assert.equal(limits.codex.windows.five_hour.pct, 51);
  assert.deepEqual(state.events, [['usage.limits', { agent: 'codex', ...limits.codex }]]);
});

test('at reset time the displayed figure is stale and the availability check releases it one millisecond later', t => {
  const { epochIso, limitView, limitLine, availability, limits } = fixture(t);
  assert.equal(epochIso(null), null);
  assert.equal(epochIso(String(START / 1000)), iso(START));
  assert.equal(epochIso(START), iso(START));
  const reading = limits.codex = { at: iso(START - 1000), windows: {
    five_hour: { pct: 100, resetsAt: iso(START) },
  } };
  const view = limitView(reading, { refresh: { busy: true } });
  assert.equal(view.refresh.busy, true);
  assert.equal(view.windows.five_hour.stale, true);
  assert.equal(view.windows.five_hour.at, reading.at);
  assert.equal(reading.windows.five_hour.stale, undefined);
  assert.equal(limitLine(reading), T('5시간') + ' —');
  assert.deepEqual(availability('codex').blockedBy, ['five_hour']);
  t.mock.timers.tick(1);
  const status = availability('codex');
  assert.equal(status.available, true);
  assert.equal(status.windows[0].left, null);
});

test('display labels follow the server language while stored window names stay unchanged', t => {
  const { limitLine, limitView } = fixture(t);
  const reading = { windows: {
    five_hour: { pct: 11.6 }, seven_day: { pct: 4 }, 'Opus · 주간': { pct: 18 }, 'Other · 5시간': { pct: 2 }, skip: null,
  } };
  assert.equal(limitLine(reading), current() === 'ko'
    ? '5시간 12% · 주간 4% · Opus · 주간 18% · Other · 5시간 2%'
    : '5-hour 12% · Weekly 4% · Opus · Weekly 18% · Other · 5-hour 2%');
  assert.equal(reading.windows['Opus · 주간'].pct, 18);
  assert.equal(limitView(null), null);
  assert.equal(limitLine(null), '-');
});

test('Claude checks shared and matching family windows against live reserves including equality', t => {
  const { availability, limits, state } = fixture(t);
  limits.claude = { at: iso(START), windows: {
    five_hour: { pct: 90 }, seven_day: { pct: 4 }, 'Opus · 주간': { pct: 94.96, at: iso(START - 1000) },
    'Sonnet · 주간': { pct: 12 }, daily: { pct: 100 },
  } };
  state.reserves = { reserve5h: 10, reserveWeek: 5 };
  const status = availability('claude', 'claude-opus');
  assert.deepEqual(status.blockedBy, ['five_hour', 'Opus · 주간']);
  assert.deepEqual(status.windows[2], { name: 'Opus · 주간', kind: 'week', left: 5, at: iso(START - 1000), resetsAt: null });
  state.reserves = { reserve5h: 9, reserveWeek: 5 };
  assert.equal(availability('claude', 'claude-sonnet').available, true);
  assert.deepEqual(availability('claude', 'Claude-Opus').blockedBy, ['Opus · 주간']);
});

test('Antigravity picks the matching plan family while Codex checks every recognized window', t => {
  const { limits, availability } = fixture(t);
  const family = 'Claude and GPT models · 주간';
  limits.antigravity = { windows: { five_hour: { pct: 10 }, [family]: { pct: 102 }, daily: { pct: 100 } } };
  const gemini = availability('antigravity', 'gemini');
  assert.equal(gemini.available, true);
  assert.deepEqual(gemini.windows.map(w => w.name), ['five_hour']);
  for (const model of ['GPT-x', 'claude-x']) {
    const status = availability('antigravity', model);
    assert.deepEqual(status.blockedBy, [family]);
    assert.equal(status.windows[0].left, 0);
  }
  limits.codex = { windows: { '5h': { pct: 100 }, Weekly: { pct: 100 }, daily: { pct: 100 } } };
  assert.deepEqual(availability('codex').blockedBy, ['5h', 'Weekly']);
});

test('model summaries follow changed defaults, running jobs, installations and expired windows', t => {
  const { modelsSummary, availability, limits, state } = fixture(t);
  const reset = iso(START - 1);
  limits.claude = { windows: { five_hour: { pct: 100, resetsAt: reset }, 'Opus · 주간': { pct: 100 } } };
  state.settings = { defaults: { claude: { model: 'opus' } } };
  assert.equal(availability('claude').model, 'opus');
  assert.deepEqual(modelsSummary(), [
    { agent: 'claude', working: 0, available: false, left: { five_hour: '초기화됨', 'Opus · 주간': '0%' }, resets: { five_hour: reset } },
    { agent: 'codex', working: 0, available: true, left: {}, resets: {} },
  ]);
  state.settings = { defaults: { claude: { model: 'sonnet' } } };
  state.installed.delete('codex');
  state.installed.add('antigravity');
  state.running.claude.add('turn');
  assert.deepEqual(modelsSummary(), [
    { agent: 'claude', working: 1, available: true, left: { five_hour: '초기화됨' }, resets: { five_hour: reset } },
    { agent: 'antigravity', working: 0, available: true, left: {}, resets: {} },
  ]);
});
