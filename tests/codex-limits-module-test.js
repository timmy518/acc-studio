'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readTail } = require('../src/server/conversations');
const { createCodexLimits } = require('../src/server/codex-limits');
const { T } = require('../src/server/i18n');
const { num } = require('../src/server/usage');

const START = Date.parse('2026-01-01T00:00:00Z');
const iso = ms => new Date(ms).toISOString();

function fixture(t, codex = null) {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-codex-limits-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const limits = { codex };
  const reads = [], notes = [];
  const api = createCodexLimits({
    CODEX_SESSIONS: dir, limits, num, T,
    epochIso: s => s ? iso(Number(s) * (Number(s) < 1e12 ? 1000 : 1)) : null,
    readTail(file, bytes) {
      reads.push([path.basename(file), bytes]);
      return readTail(file, bytes);
    },
    noteLimits(agent, reading) {
      notes.push(agent);
      limits[agent] = reading;
    },
  });
  function write(name, text, mtime = START) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    fs.utimesSync(file, mtime / 1000, mtime / 1000);
  }
  return { ...api, limits, notes, reads, write };
}

function event(pct, at, fields) {
  const primary = { window_minutes: 300, used_percent: pct };
  return JSON.stringify({ timestamp: at, payload: { rate_limits: { primary, ...fields } } });
}

test('Codex turn events normalize percentages, epoch resets and a zero credit balance', t => {
  const { noteCodexLive, limits, notes } = fixture(t);
  noteCodexLive({
    limitId: 'codex', planType: 'pro', credits: { balance: 0 },
    primary: { windowDurationMins: 300, usedPercent: 12.36, resetsAt: START / 1000 + 1 },
    secondary: { windowDurationMins: 10080, usedPercent: '47.81', resetsAt: START + 2000 },
  });
  assert.deepEqual(notes, ['codex']);
  assert.deepEqual(limits.codex, {
    at: iso(START), source: T('이 창의 Codex 턴'), plan: 'pro', credits: '0',
    windows: {
      five_hour: { pct: 12.4, resetsAt: iso(START + 1000) },
      seven_day: { pct: 47.8, resetsAt: iso(START + 2000) },
    },
  });
});

test('a sparse update keeps the other window and its original timestamp, plan and credits', t => {
  const old = { pct: 31, at: iso(START - 1000), resetsAt: null };
  const { noteCodexLive, limits, notes } = fixture(t, {
    plan: 'plus', credits: '5', windows: { seven_day: old, five_hour: { pct: 18 } },
  });
  noteCodexLive({ primary: { windowDurationMins: 300, usedPercent: 20 } });
  assert.deepEqual(notes, ['codex']);
  assert.deepEqual(limits.codex.windows, { seven_day: old, five_hour: { pct: 20, resetsAt: null } });
  assert.equal(limits.codex.plan, 'plus');
  assert.equal(limits.codex.credits, '5');
});

test('ignore unrelated IDs, empty windows and exact matches before the server stamps windows', t => {
  const { noteCodexLive, limits, notes } = fixture(t);
  const reading = { secondary: { usedPercent: 8 }, primary: { windowDurationMins: 90, usedPercent: 5 } };
  noteCodexLive({ ...reading, limitId: 'another' });
  noteCodexLive({ planType: 'pro' });
  assert.equal(limits.codex, null);
  noteCodexLive(reading);
  t.mock.timers.tick(100);
  noteCodexLive(reading);
  assert.equal(limits.codex.at, iso(START));
  assert.deepEqual(limits.codex.windows, {
    '2시간': { pct: 5, resetsAt: null }, secondary: { pct: 8, resetsAt: null },
  });
  noteCodexLive({ ...reading, planType: 'plus' });
  noteCodexLive({ ...reading, credits: { balance: 12 } });
  assert.deepEqual(notes, ['codex', 'codex', 'codex']);
});

test('a rollout uses the last valid primary reading, falling back to file time for relative resets', t => {
  const { codexLimitsFromRollouts, write, notes } = fixture(t);
  write('2026/01/01/rollout-a.jsonl', [
    event(88, iso(START - 1000)),
    event(42.66, undefined, {
      secondary: { window_minutes: 10080, used_percent: 60, resets_in_seconds: 30 },
      credits: { balance: 4 }, plan_type: 'plus',
    }),
    event(80, iso(START), { primary: null }),
    '{"payload":{"rate_limits":',
  ].join('\n'));
  assert.deepEqual(codexLimitsFromRollouts(), {
    at: iso(START), plan: 'plus', credits: '4', source: 'Codex 세션 파일',
    windows: {
      five_hour: { pct: 42.7, resetsAt: null },
      seven_day: { pct: 60, resetsAt: iso(START + 30000) },
    },
  });
  assert.deepEqual(notes, ['codex']);
});

test('event time wins across files and stops the scan before older files', t => {
  const { codexLimitsFromRollouts, write, reads } = fixture(t);
  write('rollout-a.jsonl', event(20, iso(START - 5000)));
  write('rollout-b.jsonl', event(30, iso(START - 2000)), START - 1000);
  write('rollout-c.jsonl', event(10, iso(START - 3000)), START - 3000);
  assert.equal(codexLimitsFromRollouts().windows.five_hour.pct, 30);
  assert.deepEqual(reads.map(([name]) => name), ['rollout-a.jsonl', 'rollout-b.jsonl']);
});

test('the scan reads only the last 400 KiB of the eight newest rollout files within four directories', t => {
  const { codexLimitsFromRollouts, write, reads } = fixture(t);
  write('other.jsonl', event(1));
  write('rollout-a.txt', event(2));
  write('a/b/c/d/e/rollout-deep.jsonl', event(3));
  write('a/b/c/d/rollout-0.jsonl', event(4) + '\n' + 'x'.repeat(400 * 1024));
  for (let i = 1; i <= 8; i++) write('rollout-' + i + '.jsonl', i === 8 ? event(5) : '{}', START - i * 1000);
  assert.equal(codexLimitsFromRollouts(), null);
  assert.deepEqual(reads, Array.from({ length: 8 }, (_, i) => ['rollout-' + i + '.jsonl', 400 * 1024]));
});

test('a one-minute rollout cache returns the current turn reading and accepts a newer file at expiry', t => {
  const { codexLimitsFromRollouts, noteCodexLive, write, reads, notes } = fixture(t);
  write('rollout-a.jsonl', event(11, iso(START - 1000)));
  assert.equal(codexLimitsFromRollouts().windows.five_hour.pct, 11);
  noteCodexLive({ primary: { windowDurationMins: 300, usedPercent: 22 } });
  t.mock.timers.tick(59999);
  write('rollout-a.jsonl', event(33, iso(Date.now())), Date.now());
  assert.equal(codexLimitsFromRollouts().windows.five_hour.pct, 22);
  assert.equal(reads.length, 1);
  t.mock.timers.tick(1);
  assert.equal(codexLimitsFromRollouts().windows.five_hour.pct, 33);
  assert.equal(reads.length, 2);
  assert.deepEqual(notes, ['codex', 'codex', 'codex']);
});

test('equal and older rollout timestamps cannot overwrite a live reading', t => {
  const { codexLimitsFromRollouts, noteCodexLive, write, notes, limits } = fixture(t);
  noteCodexLive({ primary: { windowDurationMins: 300, usedPercent: 60 } });
  const live = limits.codex;
  for (const at of [START, START - 1000]) {
    write('rollout-a.jsonl', event(12, iso(at)));
    assert.equal(codexLimitsFromRollouts(), live);
    t.mock.timers.tick(60000);
  }
  assert.deepEqual(notes, ['codex']);
});
