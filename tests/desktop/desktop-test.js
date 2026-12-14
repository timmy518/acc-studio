'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), { spawn } = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');
const { options, environment, seed, exclusive, stopRequested } = require('../../desktop/engine');
const { profile } = require('./fixtures');

test('validate port, locale, reachability choice and absolute profile before making directories', () => {
  const dir = path.resolve('sample');
  for (const port of ['0', '80', '1023', '100000', '65536', '1234abc', '-1024', '8080/']) {
    assert.throws(() => options([port, '0', 'ko'], dir));
  }
  assert.throws(() => options(['1234', '0', 'ko'], 'relative'));
  assert.throws(() => options(['1234', '2', 'ko'], dir));
  assert.throws(() => options(['1234', '0', 'fr'], dir));
  assert.throws(() => options(['1234', '0', 'ko', '--lan'], dir));
  assert.deepEqual(options(['65535', '1', 'en'], dir), { port: 65535, lan: true, lang: 'en', root: dir });
});

test('a dedicated profile isolates parent jobs, tokens, storage, listener and billing', async t => {
  const f = await profile();
  t.after(f.clean);
  const cfg = options([String(f.port), '0', 'en'], f.root);
  const stale = { LIVE_VIEW_PROXY: '1', LIVE_VIEW_TOKEN: 'test', AGENT_CHAT_JOB: 'other', AGENT_CHAT_PORT: '1',
    WORK_VERSION_AREA: 'old', AGENTS_HANDOFF_DIR: 'old', WORK_VERSION_STATE_DIR: 'old', AGENTCHAT_TUNNEL_PORT: '1',
    CLUSTER_ROLE: 'worker', AGENTCHAT_ALLOW_API_KEYS: '1', OPENAI_API_KEY: 'test', NAS_BACKUP_DIR: 'old' };
  const e = environment(cfg, stale, 77);
  for (const k of Object.keys(stale)) assert.notEqual(e[k], stale[k], k);
  assert.equal(e.AGENT_CHAT_LOOP_PID, '77');
  assert.equal(e.LIVE_VIEW_HOST,'127.0.0.1');
  assert.equal(environment({ ...cfg, lan: true }, stale, 77).LIVE_VIEW_HOST, '0.0.0.0');
  seed(e);
  assert.equal(JSON.parse(fs.readFileSync(path.join(e.AGENTS_STATE_DIR,'webchat-sessions.json'))).settings.lang, 'en');
  fs.writeFileSync(e.AGENTS_HANDOFF_LOG, 'keep');
  seed(e);
  assert.equal(fs.readFileSync(e.AGENTS_HANDOFF_LOG, 'utf8'), 'keep');
  const db = exclusive(f.root);
  try { assert.throws(() => exclusive(f.root), /locked/); } finally { db.close(); }
  exclusive(f.root).close();
});

test('exit requests are scoped to one pair of processes and expire', () => {
  const marker = { pid: 10, serverPid: 11, expires: 100 };
  assert.ok(stopRequested(marker, 10, 11, 80));
  for (const args of [[null,10,11,80],[marker,10,11,101],[marker,9,11,80],[marker,10,12,80],
    [{ ...marker, expires: 300000 },10,11,100]]) assert.ok(!stopRequested(...args));
});

test('a worker keeps its profile even if its owning window and supervisor are lost', async t => {
  const f = await profile();
  t.after(f.clean);
  const guard = exclusive(f.root, 'worker-lock.sqlite');
  try {
    const second = spawn(process.execPath, [require.resolve('../../desktop/engine'), String(f.port), '0', 'ko'],
      { env: f.env, windowsHide: true, stdio: ['ignore','ignore','inherit'] });
    assert.equal(await new Promise(resolve => second.on('exit', resolve)), 4);
    assert.ok(!fs.existsSync(path.join(f.root, 'runtime.json')));
  } finally { guard.close(); }
});

test('shared HTTP engine, duplicate protection, busy refusal, restart and clean shutdown', { timeout: 190000 }, async t => {
  const f = await profile();
  const start = () => spawn(process.execPath, [require.resolve('../../desktop/engine'), String(f.port), '0', 'en'],
    { env: f.env, windowsHide: true, stdio: ['ignore','ignore','inherit'] });
  const child = start();
  t.after(async () => { await f.stop(); f.clean(); });
  const status = await f.ready();
  assert.equal(status.version, require('../../package.json').version);
  const meta = async () => (await f.request('meta')).json();
  const first = await meta();
  assert.equal(first.local, true);
  assert.equal(first.lan, false);
  assert.equal(first.lang.current, 'en');
  assert.equal(first.leadMode, true);
  assert.equal(first.log, path.join(f.root, 'handoff', 'handoff.jsonl'));
  const second = start();
  assert.equal(await new Promise(resolve => second.on('exit', resolve)), 4);
  for (const route of ['projects','work-versions/summary','reload']) assert.equal((await f.request(route)).status, 200, route);
  const job = await (await f.request('send', { agent: 'claude', text: 'Desktop smoke', cwd: first.defaultCwd, mode: 'readonly', resume: false })).json();
  assert.ok(job.jobId, JSON.stringify(job));
  assert.equal((await f.request('restart', {})).status, 409);
  for (let n = 0; n < 80 && (await meta()).busy; n++) await sleep(250);
  assert.ok(!(await meta()).busy);
  assert.ok(fs.readFileSync(first.log, 'utf8').includes('Desktop smoke'));
  assert.equal((await f.request('restart', {}, 90000)).status, 200);
  const after = await f.ready(status.pid);
  assert.notEqual(status.pid, after.pid);
  assert.ok(fs.readFileSync((await meta()).log, 'utf8').includes('Desktop smoke'));
  // Only interrupt the idle child of this test's private supervisor.
  const info = f.read('runtime');
  assert.equal(info.pid, child.pid);
  assert.equal(info.serverPid, after.pid);
  assert.equal(info.port, f.port);
  assert.equal((await meta()).log, first.log);
  process.kill(info.serverPid, 'SIGKILL');
  const recovered = await f.ready(after.pid);
  assert.notEqual(recovered.pid, after.pid);
  assert.equal(f.read('runtime').pid, child.pid);
  assert.ok(fs.readFileSync((await meta()).log, 'utf8').includes('Desktop smoke'));
  await f.stop();
  if (child.exitCode == null) await new Promise(resolve => child.on('exit', resolve));
  assert.equal(child.exitCode, 0);
});
