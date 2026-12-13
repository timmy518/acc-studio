'use strict';

// Exercise the real window, per-turn MCP, job queue and CLI launch arguments.
// The CLI programs are test doubles in a new profile. No provider is contacted.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { startTestServer } = require('./shared-conversation/instance');
const AK = require('./shared-conversation/agent-key');
const port = 47912;
const url = 'http://127.0.0.1:' + port;
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-window-'));
const work = path.join(folder, 'work');
const cfg = { recordChoices: true, prompts: true, args: true, codexCatalog: [{
  model: 'gpt-test', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'medium' }, { reasoningEffort: 'high' }],
}] };
const fake = options => fs.writeFileSync(path.join(folder, 'fake.json'), JSON.stringify({ ...cfg, ...options }));
const lines = name => {
  try { return fs.readFileSync(path.join(folder, name + '.jsonl'), 'utf8').trim().split('\n').map(x => JSON.parse(x)); }
  catch { return []; }
};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, ms = 15000) {
  const start = Date.now();
  do { const value = await fn(); if (value) return value; await sleep(70); } while (Date.now() - start < ms);
  throw Error('Timed out: ' + fn.toString().slice(0, 140));
}
async function api(route, body, expected = 200) {
  const headers = { 'X-Agent-Chat': '1', 'Content-Type': 'application/json', ...await AK.agentHeaders(folder, route, body) };
  const res = await fetch(url + route, { method: body ? 'POST' : 'GET', headers,
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(25000) });
  const data = await res.json();
  assert.equal(res.status, expected, route + ' ' + data.error);
  return data;
}
const details = id => api('/api/job?id=' + id);
const finished = id => until(async () => { const j = await details(id); return j.status === 'done' && j; });
const argsOf = id => lines('fake-args').find(x => x.job === id)?.args || [];
const promptOf = id => lines('fake-prompts').find(x => x.job === id)?.prompt;
const control = (jobId, op, args = {}) => api('/api/agent/command_workers', { jobId, op, ...args });

function mcp(id, args) {
  const cli = argsOf(id);
  const server = JSON.parse(cli[cli.indexOf('--mcp-config') + 1]).mcpServers.agentchat;
  assert.equal(server.env.AGENT_CHAT_COMMAND, 'lead');
  const r = spawnSync(server.command, server.args, {
    env: { ...process.env, ...server.env, AGENT_CHAT_KEY: AK.agentKey(folder, id) },
    encoding: 'utf8', windowsHide: true, timeout: 20000,
    input: JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', id: 1, params: { name: 'command_workers', arguments: args } }) + '\n',
  });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(JSON.parse(r.stdout).result.content[0].text);
}
async function run() {
  const old = await fetch(url + '/api/meta').catch(() => null);
  assert.ok(!old, 'test port is already occupied');
  fs.mkdirSync(work);
  fake({});
  const server = startTestServer(path.resolve(__dirname, '../src/server/live-view.js'), port, {
    windowsHide: true, cwd: folder, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, SHARED_TEST_DIR: folder, CLAUDE_SESSIONS_DIR: path.join(folder, 'sessions'),
      FAKE_ACP: '1', HOME: folder, USERPROFILE: folder, CLAUDE_AUTO_UPDATE: '0', WORK_VERSIONS_DISABLE: '1' },
  });
  let log = '';
  server.stdout.on('data', b => { log += b; });
  server.stderr.on('data', b => { log += b; });
  try {
    await until(() => log.includes(':' + port));
    const meta = await api('/api/meta');
    assert.ok(meta.models.codex.some(m => m.slug === 'gpt-test'));
    assert.deepEqual(meta.leadAgents.sort(), ['antigravity', 'claude', 'codex']);
    await api('/api/setting', { parallel: 'unlimited' });
    const base = { cwd: work, agent: 'claude', mode: 'safe', resume: false, text: 'goal', model: 'sonnet', effort: 'high' };
    const worker = { agent: 'claude', model: 'opus', effort: 'high', role: 'Test' };
    const manual = { mode: 'manual', workers: [worker, { ...worker, effort: 'low', role: 'Review' }] };
    await api('/api/send', { ...base, command: { mode: 'manual', workers: [{ ...worker, effort: 'persistent' }] } }, 400);
    await api('/api/send', { ...base, command: manual, group: 'batch12' }, 400);
    fake({ delay: { claude: 8500 }, inbox: { claude: 8500 } });
    const lead = (await api('/api/send', { ...base, command: manual })).jobId;
    await until(() => promptOf(lead));
    assert.match(promptOf(lead), /command_workers/);
    const root = await until(async () => (await details(lead)).root);
    const tasks = [{ slot: 1, instruction: 'check-one', permission: 'auto' }, { slot: 2, instruction: 'check-two' }];
    assert.ok(mcp(lead, { op: 'run', tasks: [tasks[0], { ...tasks[1], model: 'sonnet' }] }).error);
    assert.equal(mcp(lead, { op: 'status' }).workers.length, 0);
    fake({ delay: { claude: 3000 }, inbox: { claude: 3000 } });
    const dispatched = mcp(lead, { op: 'run', tasks, wait: false });
    assert.ok(dispatched.pending, JSON.stringify(dispatched));
    const [a, b] = dispatched.workers.map(x => x.id);
    await until(() => promptOf(a) && promptOf(b));
    assert.equal((await details(a)).mode, 'safe');
    assert.equal((await details(b)).mode, 'readonly');
    assert.equal((await details(b)).root, root);
    assert.equal((await api('/api/meta')).running.claude.length, 3);
    assert.ok(!promptOf(a).includes('check-two') && !promptOf(b).includes('check-one'));
    for (const [id, effort] of [[a, 'high'], [b, 'low']]) {
      const args = argsOf(id);
      assert.equal(args[args.indexOf('--model') + 1], 'opus');
      assert.equal(args[args.indexOf('--effort') + 1], effort);
      assert.ok(!args.includes('--resume'));
      assert.match(args.join(' '), /AGENT_CHAT_COMMAND":"worker/);
    }
    assert.ok((await control(a, 'stop', { id: b })).error);
    assert.ok((await api('/api/agent/delegate', { jobId: a, agent: 'codex', instruction: 'nested' })).error);
    await until(() => fs.existsSync(path.join(folder, 'sessions')) && fs.readdirSync(path.join(folder, 'sessions')).length >= 3);
    const message = await control(lead, 'message', { id: b, message: 'check-this-worker' });
    assert.ok(message.ok, JSON.stringify(message));
    await until(() => lines('fake-inbox').some(x => x.job === b && x.text.includes('check-this-worker')));
    assert.ok(!lines('fake-inbox').some(x => x.job === a));
    assert.match(lines('fake-inbox').find(x => x.job === b && x.text.includes('check-this-worker')).text,
      /지휘 모델의 추가 지시|Lead guidance/);
    assert.ok((await api('/api/agent/stop', { jobId: b, conversation: root })).error);
    assert.ok((await api('/api/agent/reply', { jobId: b, id: message.messageId, message: 'received' })).ok);
    const ask = await control(b, 'ask', { message: 'need-clarification' });
    assert.ok(ask.ok, ask.error);
    const question = await until(() => lines('fake-inbox').find(x => x.job === lead && x.text.includes('need-clarification')));
    assert.ok(question.text.includes('#2 (' + b + ')'));
    assert.ok((await api('/api/agent/reply', { jobId: lead, id: ask.messageId, message: 'proceed-two' })).ok);
    await until(() => lines('fake-inbox').some(x => x.job === b && x.text.includes('proceed-two')));
    assert.ok(!lines('fake-inbox').some(x => x.job === a && x.text.includes('proceed-two')));
    const joined = mcp(lead, { op: 'wait' });
    assert.ok(joined.workers.every(w => w.ok && w.answer), JSON.stringify(joined));
    const ids = joined.workers.map(x => x.sessionId);
    assert.equal(new Set([...ids, root]).size, 3);
    fake({ delay: { claude: 150 } });
    const more = mcp(lead, { op: 'followup', id: a, instruction: 'recheck-one' });
    assert.equal(more.workers[0].sessionId, ids[0]);
    assert.ok((await finished(lead)).ok);
    const conv = (await api('/api/sessions')).sessions.find(c => c.root === root);
    assert.equal(conv.latest.claude, root);
    assert.ok(ids.every(id => conv.members.includes(id)));
    assert.ok((await control(lead, 'status')).error);
    const saved = (await api('/api/steps?view=summary&session=' + root)).records;
    assert.equal(saved.find(r => r.jobId === lead).command.count, 2);
    assert.equal(saved.find(r => r.jobId === b).worker.role, 'Review');
    assert.equal(saved.find(r => r.jobId === a).worker.effort, 'high');
    console.log('PASS manual MCP, concurrency, roles, permissions, exact messaging, follow-up and session isolation');

    fake({ delay: { codex: 4500 } });
    const automatic = (await api('/api/send', { ...base, agent: 'codex', model: 'gpt-test', command: { mode: 'auto' } })).jobId;
    await until(() => promptOf(automatic));
    assert.match(promptOf(automatic), /gpt-test/);
    assert.match(argsOf(automatic).join(' '), /AGENT_CHAT_COMMAND="lead"/);
    const autoTask = { instruction: 'verify', agent: 'codex', model: 'gpt-test', effort: 'medium', difficulty: 'standard', reason: 'Check logic' };
    assert.ok((await control(automatic, 'run', { tasks: [{ ...autoTask, effort: 'max' }] })).error);
    fake({ delay: { codex: 900, claude: 900 } });
    const result = await control(automatic, 'run', { tasks: [autoTask, { ...autoTask, ...worker }, { ...autoTask, ...worker }] });
    assert.equal(result.workers.length, 3);
    assert.equal(new Set(result.workers.map(w => w.sessionId)).size, 3);
    assert.ok(result.workers.every(w => w.ok && w.reason === autoTask.reason));
    assert.ok(argsOf(result.workers[0].id).includes('model_reasoning_effort="medium"'));
    assert.ok((await finished(automatic)).ok);
    console.log('PASS automatic selection, supported reasoning and mixed batch including two identical workers');

    await api('/api/setting', { codexRunner: 'appserver' });
    fake({ delay: { antigravity: 8500 } });
    const acpLead = (await api('/api/send', { ...base, agent: 'antigravity', model: 'fake-model',
      effort: '', command: { mode: 'auto' } })).jobId;
    const evidence = (id, method) => lines('fake-choices').find(c => c.job === id && c.method === method);
    await until(() => evidence(acpLead, 'session/set_model'));
    assert.equal(evidence(acpLead, 'session/new').role, 'lead');
    const choices = (await control(acpLead, 'status')).catalog;
    assert.ok(choices.some(c => c.agent === 'antigravity' && c.model === 'fake-model'));
    fake({ delay: { codex: 2500, antigravity: 2500 } });
    const wave = await control(acpLead, 'run', { wait: false, tasks: [
      ...Array.from({ length: 10 }, (_, i) => ({ ...autoTask, instruction: 'case-' + i })),
      { ...autoTask, agent: 'antigravity', model: 'fake-model', effort: '' },
    ] });
    assert.equal(wave.workers?.length, 11, wave.error);
    const ids2 = wave.workers.map(w => w.id);
    await until(() => ids2.slice(0, 10).every(id => evidence(id, 'turn/start')));
    const busy = (await api('/api/meta')).running;
    assert.equal(busy.codex.length, 10);
    assert.equal(busy.antigravity.length, 2);
    const complete = await control(acpLead, 'wait');
    assert.equal(new Set(complete.workers.map(w => w.sessionId)).size, 11);
    assert.ok(complete.workers.every(w => w.ok && w.answer));
    for (const id of ids2.slice(0, 10)) {
      assert.equal(evidence(id, 'thread/start').model, 'gpt-test');
      assert.equal(evidence(id, 'turn/start').effort, 'medium');
    }
    assert.equal(evidence(ids2[10], 'session/new').role, 'worker');
    assert.equal(evidence(ids2[10], 'session/set_model').model, 'fake-model');
    assert.ok((await finished(acpLead)).ok);
    console.log('PASS Antigravity ACP lead, ten concurrent Codex app-server sessions and one ACP worker');

    // A scheduled --ephemeral run can leave a useful transcript without a resumable rollout.
    const chat = { ...base, agent: 'codex', model: 'gpt-test', mode: 'readonly', text: 'saved-before-missing' };
    const missing = 'no rollout found for thread id {id}';
    const rpc = id => lines('fake-choices').filter(c => c.job === id).map(c => c.method);
    fake({ delay: { codex: 70 } });
    const seed = await finished((await api('/api/send', chat)).jobId);
    const reply = async (text, options) => {
      fake({ delay: { codex: 80 }, ...options });
      return finished((await api('/api/send', { ...chat, text, sessionId: seed.root })).jobId);
    };
    const recovered = await reply('current-only', { resumeError: missing });
    assert.ok(recovered.ok, recovered.error);
    assert.equal(recovered.root, seed.root);
    assert.deepEqual(rpc(recovered.id), ['thread/resume', 'thread/start', 'turn/start']);
    const opened = evidence(recovered.id, 'thread/start'), attempted = evidence(recovered.id, 'thread/resume');
    for (const key of ['model', 'sandbox', 'approval']) assert.equal(opened[key], attempted[key]);
    const newId = evidence(recovered.id, 'turn/start').threadId;
    assert.notEqual(newId, seed.root);
    assert.equal(evidence(recovered.id, 'turn/start').effort, 'high');
    assert.match(promptOf(recovered.id), /saved-before-missing/);
    assert.ok(promptOf(recovered.id).endsWith('current-only'));
    assert.ok(!promptOf(recovered.id).includes('case-9'));
    const next = await reply('next');
    assert.ok(next.ok);
    assert.equal(evidence(next.id, 'thread/resume').threadId, newId);
    assert.deepEqual(rpc(next.id), ['thread/resume', 'turn/start']);
    for (const resumeError of ['no rollout found for thread id different', 'authentication required']) {
      const bad = await reply('no-retry', { resumeError });
      assert.equal(bad.ok, false);
      assert.deepEqual(rpc(bad.id), ['thread/resume']);
    }
    const late = await reply('started-only-once', { turnError: missing });
    assert.equal(late.ok, false);
    assert.deepEqual(rpc(late.id), ['thread/resume', 'turn/start']);
    console.log('PASS missing Codex rollout recovered only before dispatch, original conversation and permission retained, no replay');

    await api('/api/setting', { codexRunner: 'exec', parallel: 1 });
    await api('/api/send', { ...base, command: manual }, 400);
    fake({ delay: { codex: 15000, claude: 15000 } });
    const parent = (await api('/api/send', { ...base, agent: 'codex', model: 'gpt-test', command: manual })).jobId;
    await until(() => promptOf(parent));
    const group = await control(parent, 'run', { tasks, wait: false });
    assert.deepEqual(group.workers.map(w => w.status), ['running', 'queued']);
    await until(() => promptOf(group.workers[0].id));
    await api('/api/stop', { jobId: parent });
    await finished(parent);
    for (const w of group.workers) assert.equal((await finished(w.id)).ok, false);
    assert.ok(!promptOf(group.workers[1].id));
    console.log('PASS stopping the lead cancels active and queued workers');
    fake({ delay: { claude: 150 } });
    await api('/api/setting', { parallel: 'unlimited' });
    const skipped = await api('/api/send', { ...base, command: manual });
    assert.equal((await finished(skipped.jobId)).ok, false);
    const normal = await api('/api/send', base);
    assert.ok((await finished(normal.jobId)).ok);
    assert.ok(!promptOf(normal.jobId).includes('command_workers'));
    console.log('PASS incomplete assignment detection and ordinary send');
  } catch (e) {
    console.error(log.slice(-1200));
    throw e;
  } finally {
    if (server.exitCode == null) server.kill();
    await until(() => server.exitCode !== null || server.signalCode !== null);
  }
}
run().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => {
  fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
