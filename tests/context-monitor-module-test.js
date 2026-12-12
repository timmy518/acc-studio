'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createContextMonitor } = require('../src/server/context-monitor');

const start = Date.parse('2026-01-01T00:00:00Z');
function fixture(t, options = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-context-monitor-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const state = { jobs: new Map(), latest: {}, events: [], reads: [], records: [], probes: [], reset: 42000 };
  const deps = {
    file: path.join(dir, 'windows.json'), jobs: state.jobs, jobRoot: job => job.root,
    turnCtx: { lastCtxInfo(agent, session) { state.reads.push([agent, session]); return state.info; } },
    contextResetLimit: () => state.reset, findConversation: root => root === 'r' ? state : null,
    broadcast: (...args) => state.events.push(args),
    CLAUDE_BIN: __filename, isRestarting: () => state.restarting, helperDir: () => dir,
    cleanChildEnv: extra => ({ clean: true, ...extra }), recordUsage: (...args) => state.records.push(args),
    claudeUsage: ({ model }, result) => ({ model, input: result.usage.input_tokens }),
    spawnModel(bin, args, opts) {
      const child = Object.assign(new EventEmitter(), {
        bin, args, opts, stdout: new EventEmitter(), stderr: new EventEmitter(),
        finish(result) {
          this.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'result', ...result })));
          this.emit('close', 0);
        },
      });
      state.probes.push(child);
      return child;
    },
    ...options,
  };
  const job = (agent, id = agent, root = 'r') => {
    const j = { agent, root, id, sessionId: id + '-s', status: 'running', model: agent + '-test' };
    state.jobs.set(id, j);
    return j;
  };
  return { ...state, state, job, deps, ...createContextMonitor(deps) };
}

test('the API reads the current reset setting and keeps empty sessions distinct from running jobs', t => {
  const f = fixture(t);
  f.job('codex').sessionId = null;
  const empty = f.ctxView('');
  assert.equal(empty.root, null);
  assert.deepEqual(empty.models.map(m => m.agent), ['claude', 'codex', 'antigravity']);
  assert.ok(empty.models.every(m => !m.running && m.used === null && m.window === null));
  f.state.reset = 80000;
  const v = f.ctxView('r');
  assert.equal(v.resetTokens, 80000);
  assert.equal(v.models[1].running, true);
  assert.equal(v.models[1].session, null);
  assert.deepEqual(f.reads, []);
});

test('live readings win within their own conversation even between refresh events', t => {
  const f = fixture(t), j = f.job('claude');
  f.latest.claude = 'older';
  f.ctxLive(j, 100, 1000);
  t.mock.timers.tick(1499);
  f.ctxLive(j, 200, 0);
  const v = f.ctxView('r').models[0];
  assert.deepEqual([v.session, v.used, v.window, v.running], [j.sessionId, 200, 1000, true]);
  assert.equal(f.ctxView('other').models[0].used, null);
  assert.deepEqual(f.reads, []);
  assert.deepEqual(f.events, [['ctx.usage', { root: 'r', agent: 'claude', jobId: j.id }]]);
  t.mock.timers.tick(1);
  f.ctxLive(j, 200, 0);
  assert.equal(f.events.length, 1);
  f.ctxLive(j, 201, 0);
  f.ctxLive(f.job('claude', 'second'), 3, 0);
  assert.equal(f.events.length, 3);
});

test('Codex retains the measured window for the model seen even without a token count', t => {
  const f = fixture(t), j = f.job('codex');
  j.modelSeen = 'observed';
  f.ctxCodex(j, { used: 0, window: 4000 });
  assert.equal(f.events.length, 0);
  f.ctxCodex(j, { used: 6000 });
  const v = f.ctxView('r').models[1];
  assert.deepEqual([v.model, v.used, v.percent, v.windowSource], ['observed', 4000, 100, 'app-server']);
  f.ctxFinish(j);
  j.status = 'done';
  f.latest.codex = j.sessionId;
  f.state.info = { model: 'observed', tokens: 1000, at: 'saved' };
  const restored = createContextMonitor(f.deps).ctxView('r').models[1];
  assert.deepEqual([restored.percent, restored.at, restored.estimated], [25, 'saved', false]);
});

test('the turn store takes precedence over memory and a failed lookup falls back to the ended turn', t => {
  const f = fixture(t), j = f.job('codex');
  f.ctxLive(j, 20, 0);
  f.ctxFinish(j, { ctx: 30 });
  f.latest.codex = j.sessionId;
  j.status = 'done';
  f.state.info = { model: 'saved', tokens: 40, at: 'then' };
  assert.equal(f.ctxView('r').models[1].used, 40);
  assert.deepEqual(f.reads, [['codex', j.sessionId]]);
  f.deps.turnCtx.lastCtxInfo = () => { throw Error('offline'); };
  assert.equal(f.ctxView('r').models[1].used, 30);
  f.latest.codex = 'elsewhere';
  assert.equal(f.ctxView('r').models[1].used, null);
});

test('Antigravity estimates only missing context before storage, even with the turn store disabled', t => {
  const f = fixture(t, { turnCtx: null, contextResetLimit: () => assert.fail('no store') });
  const j = f.job('antigravity');
  j.steps = [{ kind: 'tool' }, { kind: 'text' }, { kind: 'tool' }];
  f.ctxFinish(j, { input: 60, cached: 30, cache_write: 12 });
  assert.equal(j.ctxTokens, 34);
  f.latest.antigravity = j.sessionId;
  j.status = 'done';
  const v = f.ctxView('r');
  assert.equal(v.resetTokens, 0);
  assert.equal(v.models[2].used, 34);
  assert.equal(v.models[2].estimated, true);
  j.ctxTokens = 44;
  f.ctxFinish(j, { input: 90 });
  assert.equal(f.ctxView('r').models[2].used, 44);
});

test('Claude completion defers the probe and rechecks restart state at execution time', t => {
  const f = fixture(t), j = f.job('claude');
  f.ctxFinish(j, { model: 'claude-new' });
  t.mock.timers.tick(999);
  assert.equal(f.probes.length, 0);
  f.state.restarting = true;
  t.mock.timers.tick(1);
  assert.equal(f.probes.length, 0);
  f.state.restarting = false;
  f.ctxFinish(j, { model: 'claude-new' });
  t.mock.timers.tick(1000);
  assert.equal(f.probes.length, 1);
  assert.ok(f.probes[0].args.includes('claude-new'));
  f.probes[0].finish({});
});

test('a page lookup shares the delayed Claude probe and a free measurement only refreshes the page', async t => {
  const f = fixture(t), j = f.job('claude');
  j.modelSeen = 'claude-seen';
  f.ctxFinish(j, { ctx: 240, model: 'claude-other' });
  f.latest.claude = j.sessionId;
  j.status = 'done';
  f.ctxView('r');
  t.mock.timers.tick(1000);
  assert.equal(f.probes.length, 1);
  const p = f.probes[0];
  assert.equal(p.bin, __filename);
  assert.ok(p.args.includes('/context') && p.args.includes('claude-seen') && p.args.includes('--no-session-persistence'));
  assert.deepEqual(p.opts.env, { clean: true, AGENTS_HANDOFF_SKIP: '1' });
  p.finish({ context_usage: { model: 'claude-seen', raw_max_tokens: 480 } });
  await Promise.resolve();
  assert.equal(f.ctxView('r').models[0].percent, 50);
  assert.deepEqual(f.events, [['ctx.usage', { root: null }]]);
  assert.deepEqual(f.records, []);
});

test('a probe reporting usage records one limits turn even when it returns no window', async t => {
  const f = fixture(t);
  f.latest.claude = 'saved';
  f.state.info = { model: 'claude-x', tokens: 10 };
  f.ctxView('r');
  t.mock.timers.tick(50);
  f.probes[0].finish({ usage: { input_tokens: 42 }, is_error: true, session_id: 'measured' });
  await Promise.resolve();
  assert.deepEqual(f.records, [[{
    agent: 'claude', model: 'claude-x', effort: '', kind: 'limits', ok: false, sessionId: 'measured',
    startedAt: new Date(start).toISOString(), finishedAt: new Date(start + 50).toISOString(), cwd: f.deps.helperDir(),
  }, { model: 'claude-x', input: 42 }]]);
  assert.deepEqual(f.events, []);
  f.state.info.model = 'claude-y';
  f.ctxView('r');
  assert.equal(f.probes.length, 1);
});
