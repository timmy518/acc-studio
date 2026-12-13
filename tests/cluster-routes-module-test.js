'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createClusterRoutes } = require('../src/server/cluster-routes');

function fixture(opts = {}) {
  const calls = [], job = { id: 'job', status: 'running', mode: 'safe' };
  const fn = (name, value) => (...args) => { calls.push([name, ...args]); return value; };
  const cluster = {
    checkToken: req => req.trusted, token: 'fixture', tokenConfigured: true,
    registerWorker: fn('register', { id: 'w' }), heartbeat: fn('heartbeat', opts.worker),
    unregisterWorker: fn('unregister', { ok: true }), pollTask: fn('poll', null), completeTask: fn('complete', { done: true }),
    snapshot: fn('snapshot', { workers: [] }), enqueueTask: fn('enqueue', { taskId: 't' }),
    waitTask: fn('wait', { status: 'done' }), fanout: fn('fan', { results: [] }),
  };
  const deps = {
    cluster, versions: opts.off ? null : { studio: {} }, remoteTaskJobs: new Map([['t', job]]),
    WEB_DIR: path.resolve(__dirname, '../web'), isLoopback: r => !!r.local, workRemoteOk: r => !!(r.local || r.remote),
    json: (res, status, data) => res.end({ status, data }), readBody: req => { calls.push(['body']); return req.body; },
    handleLine: fn('line'), broadcast: fn('send'), approvalAsk: fn('card', opts.choice),
    approvalSummary: fn('summary', 'summary'), askTool: fn('ask', opts.answer),
    serveGit: (s, req, res, url, options) => res.end({ git: options }), serveMount: (s, req, res) => res.end({ mount: true }),
    capabilities: fn('caps', { git: true }),
  };
  const { matchWorker, matchWindow } = createClusterRoutes(deps);
  const send = async (name, body = {}, overrides = {}) => {
    const url = new URL(name.startsWith('/') ? name : '/api/cluster/' + name, 'http://example.test');
    const req = { method: 'POST', local: true, headers: { 'x-agent-chat': '1' }, body: JSON.stringify(body), ...overrides };
    const worker = matchWorker(req, url), route = worker || matchWindow(req, url);
    if (!route) return null;
    let headers, status, replies = 0, result;
    const res = { writeHead(s, h) { status = s; headers = h; }, end(data) { replies++; result = headers ? { status, headers, data } : data; } };
    await route(req, res, url);
    assert.equal(replies, 1);
    return { ...result, worker: !!worker };
  };
  return { job, send, matchWorker, matchWindow, calls, of: key => calls.filter(c => c[0] === key) };
}

test('only exact worker POST paths match before sign-in and authorization precedes the body', async () => {
  const f = fixture();
  for (const name of ['register', 'heartbeat', 'unregister', 'poll', 'complete', 'stream', 'approval']) {
    const result = await f.send(name, {}, { local: false, remote: true, headers: {} });
    assert.equal(result.worker, true);
    assert.equal(result.status, 403);
    assert.equal(f.matchWorker({ method: 'GET' }, { pathname: '/api/cluster/' + name }), null);
    assert.equal(f.matchWorker({ method: 'POST' }, { pathname: '/api/cluster/' + name + '/' }), null);
  }
  assert.equal(f.calls.length, 0);
  assert.equal(await f.send('/api/other'), null);
  assert.equal(await f.send('/cluster'), null);
});

test('register, heartbeat, poll, complete and unregister pass worker identities and results', async () => {
  const f = fixture();
  const remote = { local: false, trusted: true, headers: {} };
  assert.equal((await f.send('register', { name: 'pc' }, remote)).data.worker.id, 'w');
  assert.equal((await f.send('heartbeat', { workerId: 1 })).status, 404);
  assert.equal((await f.send('poll', { workerId: 1, waitMs: 25 })).data.task, null);
  assert.deepEqual(f.of('poll')[0], ['poll', '1', 25]);
  await f.send('complete', { workerId: 1, taskId: 2, ok: true, result: 0 });
  assert.deepEqual(f.of('complete')[0], ['complete', '2', '1', { ok: true, result: 0, error: null }]);
  await f.send('unregister', { workerId: 1 });
  assert.deepEqual(f.of('unregister')[0], ['unregister', '1']);
  assert.equal((await f.send('poll', {}, { body: '{' })).status, 400);
});

test('worker lines keep their order and cannot finish or reopen a coordinator job', async () => {
  const f = fixture();
  const body = { taskId: 't', lines: [' abc  ', null, ' ', 42, 'end\n'] };
  await f.send('stream', body);
  f.job.status = 'done';
  await f.send('stream', body);
  await f.send('stream', { ...body, taskId: 'missing' });
  assert.deepEqual(f.of('line'), [['line', f.job, 'abc', { deferFinish: true }], ['line', f.job, 'end', { deferFinish: true }]]);
});

test('Claude edits in safe mode and tool allowances keep their existing permission rules', async () => {
  const f = fixture({ answer: { behavior: 'deny' } });
  const ask = async tool => (await f.send('approval', { taskId: 't', kind: 'claude', tool, input: { path: 'a' } })).data;
  assert.deepEqual(await ask('Edit'), { behavior: 'allow', updatedInput: { path: 'a' } });
  assert.equal((await ask('Bash')).behavior, 'deny');
  f.job.allowTools = new Set(['Read']);
  assert.equal((await ask('Read')).behavior, 'allow');
  f.job.mode = 'bypass';
  assert.equal((await ask('Bash')).behavior, 'allow');
  assert.equal(f.of('ask').length, 1);
  assert.equal(f.of('send').length, 2);
});

test('cards return the requested choice and a finished job always declines', async () => {
  const f = fixture({ choice: 'accept' });
  const b = { taskId: 't', kind: 'codex-card', card: { title: 'ask' } };
  assert.equal((await f.send('approval', b)).data.choice, 'accept');
  f.job.status = 'done';
  assert.equal((await f.send('approval', b)).data.choice, 'decline');
  assert.equal((await f.send('approval', { ...b, kind: 'claude' })).data.behavior, 'deny');
  assert.equal(f.of('card').length, 1);
  assert.equal(f.of('ask').length, 0);
  assert.equal((await fixture().send('approval', b)).data.choice, 'decline');
});

test('status and the cluster page require window access and only local status includes the join token', async () => {
  const f = fixture(), remote = { method: 'GET', local: false, trusted: true };
  for (const name of ['status', '/cluster']) {
    const denied = await f.send(name, {}, remote);
    assert.equal(denied.worker, false);
    assert.equal(denied.status, 403);
  }
  const allowed = await f.send('status', {}, { ...remote, remote: true });
  assert.equal(allowed.data.clusterTokenConfigured, true);
  assert.ok(!('clusterTokenHint' in allowed.data));
  assert.equal((await f.send('status', {}, { method: 'GET' })).data.clusterTokenHint, 'fixture');
  const page = await f.send('/cluster', {}, { method: 'GET' });
  assert.equal(page.headers['Cache-Control'], 'no-store');
  assert.ok(page.data.length > 0);
});

test('Git and WebDAV distinguish worker access, window access and disabled storage', async () => {
  const f = fixture(), worker = { local: false, trusted: true };
  const git = await f.send('/work-git/demo', {}, worker);
  assert.equal(git.worker, true);
  assert.deepEqual(git.git, { allowPush: true });
  assert.equal((await f.send('/work-mount/demo', {}, worker)).status, 403);
  assert.equal((await f.send('/work-git/demo', {}, { local: false })).status, 403);
  assert.ok((await f.send('/work-mount/demo', {}, { local: false, remote: true })).mount);
  assert.equal((await fixture({ off: true }).send('/work-git/demo', {}, worker)).status, 403);
});

test('management POSTs enforce the header, validate agents and bound the wait', async () => {
  const f = fixture();
  assert.equal((await f.send('dispatch', {}, { headers: {} })).status, 403);
  assert.equal(f.calls.length, 0);
  assert.equal((await f.send('dispatch-agent', { agent: 'other' })).status, 400);
  assert.equal((await f.send('dispatch-agent', { agent: 'codex', prompt: 3, wait: false })).status, 202);
  const task = f.of('enqueue')[0][1];
  assert.equal(task.payload.prompt, '3');
  assert.equal(task.payload.mode, 'safe');
  assert.equal(task.payload.timeoutMs, 240000);
  assert.equal(f.of('wait').length, 0);
  assert.equal((await f.send('dispatch', { timeoutMs: 999999 })).status, 200);
  assert.deepEqual(f.of('wait')[0], ['wait', 't', 300000]);
  await f.send('fanout', { tasks: ['one'] });
  assert.deepEqual(f.of('fan')[0], ['fan', ['one'], { timeoutMs: 120000, requestedBy: 'gui' }]);
  assert.equal((await f.send('missing')).status, 404);
});
