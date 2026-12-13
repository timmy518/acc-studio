'use strict';
// Verifies force-interrupting a running turn to immediately start a new/queued request (/api/preempt and /api/send { interrupt: true }):
//   1. Sending while same conversation is running queues the new job; POST /api/preempt interrupts only the old turn and starts the queued job immediately after clean exit.
//   2. POST /api/send { interrupt: true } interrupts and switches in a single call.
//   3. Preempting a later queued job moves it ahead of earlier queued jobs in the same conversation.
//   4. Safety boundary: distinct conversation roots, including native and replay forks, may run concurrently in one writable folder.
//   5. Safety boundary: global concurrency limit held by another conversation is NOT interrupted.
//   6. Multi-model batch: preempting both queued models interrupts both running turns in that conversation and runs both new turns.
//   7. Idempotency: preempting an already-running or finished job succeeds cleanly without error.
// No real model is ever called (port 47857, isolated temp dir).
const cp = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(process.argv[2] || path.join(__dirname, '..', '..'));
const PORT = Number(process.env.PREEMPT_TEST_PORT || 47857);
const ST = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-preempt-'));
const workA = path.join(ST, 'workA');
const workB = path.join(ST, 'workB');
fs.mkdirSync(workA, { recursive: true });
fs.mkdirSync(workB, { recursive: true });

let pass = 0, fail = 0;
function ok(cond, msg) {
  if (cond) { console.log('ok  ', msg); pass++; }
  else { console.error('FAIL', msg); fail++; }
}

const base = { host: '127.0.0.1', port: PORT };
function req(method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : '';
    const r = http.request({ ...base, path: p, method, headers: { 'X-Agent-Chat': '1', ...(body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) } }, res => {
      let s = ''; res.on('data', d => s += d);
      res.on('end', () => { let j = null; try { j = JSON.parse(s); } catch (e) {} resolve({ status: res.statusCode, json: j, raw: s }); });
    });
    r.on('error', reject);
    r.setTimeout(15000, () => r.destroy(new Error('timeout')));
    if (data) r.end(data); else r.end();
  });
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

const events = [];
function listen() {
  http.get({ ...base, path: '/api/events' }, res => {
    let buf = '';
    res.on('error', () => {});
    res.on('data', d => {
      buf += d.toString('utf8'); let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const part = buf.slice(0, i); buf = buf.slice(i + 2);
        const ev = (part.match(/^event: (.*)$/m) || [])[1];
        const data = (part.match(/^data: (.*)$/m) || [])[1];
        if (ev && data) { try { events.push({ ev, d: JSON.parse(data), at: Date.now() }); } catch (e) {} }
      }
    });
  }).on('error', () => {});
}
async function until(fn, ms = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { const v = fn(); if (v) return v; await sleep(60); }
  return null;
}

const server = cp.spawn(process.execPath, [path.join(ROOT, 'tests', 'shared-conversation', 'instance.js'), path.join(ROOT, 'src', 'server', 'live-view.js'), String(PORT)], {
  env: { ...process.env, SHARED_TEST_DIR: ST }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
});
let srvOut = '';
server.stdout.on('data', d => { srvOut += d; });
server.stderr.on('data', d => { srvOut += d; });

function finish(code) {
  try { server.kill(); } catch (e) {}
  setTimeout(() => { try { fs.rmSync(ST, { recursive: true, force: true }); } catch (e) {} process.exit(code); }, 500);
}

(async () => {
  let up = false;
  for (let i = 0; i < 60 && !up; i++) {
    try { const r = await req('GET', '/api/meta'); up = r.status === 200; } catch (e) {}
    if (!up) await sleep(150);
  }
  if (!up) { console.error('FAIL server did not start:\n' + srvOut.slice(-1000)); return finish(2); }
  listen();
  await sleep(300);

  // Seed a conversation (conv1) with a quick turn first so it has a stable root id
  fs.writeFileSync(path.join(ST, 'fake.json'), JSON.stringify({ delay: { claude: 150, codex: 150, antigravity: 150 } }));
  const seed = await req('POST', '/api/send', { agent: 'claude', text: 'seed conv1', cwd: workA, mode: 'safe', resume: false });
  const seedDone = await until(() => events.find(e => e.ev === 'job.done' && e.d.jobId === seed.json.jobId));
  const conv1 = seedDone && seedDone.d.sessionId;
  ok(!!conv1, 'seeded conv1: ' + conv1);

  // Slow down fake CLI so we can test preemption cleanly
  fs.writeFileSync(path.join(ST, 'fake.json'), JSON.stringify({ delay: { claude: 5000, codex: 5000, antigravity: 5000 } }));

  // 1) Normal send queues, then POST /api/preempt interrupts old turn and immediately starts queued turn
  const j1 = (await req('POST', '/api/send', { agent: 'claude', text: 'slow job 1', cwd: workA, mode: 'safe', resume: true, sessionId: conv1 })).json;
  await until(() => events.find(e => e.ev === 'job.start' && e.d.jobId === j1.jobId));
  const j2 = (await req('POST', '/api/send', { agent: 'claude', text: 'new direction 2', cwd: workA, mode: 'safe', resume: true, sessionId: conv1 })).json;
  ok(j2.status === 'queued', 'second send into running conversation is queued');

  // Speed up for j2 completion after preempt
  fs.writeFileSync(path.join(ST, 'fake.json'), JSON.stringify({ delay: { claude: 250, codex: 250, antigravity: 250 } }));
  const pr1 = (await req('POST', '/api/preempt', { jobIds: [j2.jobId] })).json;
  ok(pr1.ok && pr1.stopped.includes(j1.jobId), 'POST /api/preempt stops blocking job of same conversation: ' + JSON.stringify(pr1));
  const j1Done = await until(() => events.find(e => e.ev === 'job.done' && e.d.jobId === j1.jobId));
  const j2Start = await until(() => events.find(e => e.ev === 'job.start' && e.d.jobId === j2.jobId));
  const j2Done = await until(() => events.find(e => e.ev === 'job.done' && e.d.jobId === j2.jobId));
  ok(j1Done && !j1Done.d.ok && /새 요청으로 전환/.test(j1Done.d.error || ''), 'old job ended with preempted reason: ' + (j1Done && j1Done.d.error));
  ok(j2Start && j1Done && j2Start.at >= j1Done.at, 'queued job starts ONLY after old job finishes exiting');
  ok(j2Done && j2Done.d.ok && /new direction 2/.test(j2Done.d.finalText || ''), 'preempting job runs and succeeds');

  // 2) Single-shot POST /api/send with interrupt: true
  fs.writeFileSync(path.join(ST, 'fake.json'), JSON.stringify({ delay: { claude: 5000, codex: 5000 } }));
  const j3 = (await req('POST', '/api/send', { agent: 'claude', text: 'slow job 3', cwd: workA, mode: 'safe', resume: true, sessionId: conv1 })).json;
  await until(() => events.find(e => e.ev === 'job.start' && e.d.jobId === j3.jobId));
  fs.writeFileSync(path.join(ST, 'fake.json'), JSON.stringify({ delay: { claude: 200, codex: 200 } }));
  const j4 = (await req('POST', '/api/send', { agent: 'claude', text: 'interrupt one-shot 4', cwd: workA, mode: 'safe', resume: true, sessionId: conv1, interrupt: true })).json;
  ok(j4.status === 'queued' && j4.preempt && j4.preempt.ok && j4.preempt.stopped.includes(j3.jobId), 'POST /api/send { interrupt: true } enqueues and preempts in one call');
  const j3Done = await until(() => events.find(e => e.ev === 'job.done' && e.d.jobId === j3.jobId));
  const j4Done = await until(() => events.find(e => e.ev === 'job.done' && e.d.jobId === j4.jobId));
  ok(j3Done && !j3Done.d.ok && /새 요청으로 전환/.test(j3Done.d.error || ''), 'one-shot interrupt stopped j3');
  ok(j4Done && j4Done.d.ok && /interrupt one-shot 4/.test(j4Done.d.finalText || ''), 'one-shot interrupt job j4 completed');

  // 3) Priority jump: j5 running, j6 queued, j7 queued -> preempt j7 -> j7 starts BEFORE j6
  fs.writeFileSync(path.join(ST, 'fake.json'), JSON.stringify({ delay: { claude: 5000 } }));
  const j5 = (await req('POST', '/api/send', { agent: 'claude', text: 'slow job 5', cwd: workA, mode: 'safe', resume: true, sessionId: conv1 })).json;
  await until(() => events.find(e => e.ev === 'job.start' && e.d.jobId === j5.jobId));
  const j6 = (await req('POST', '/api/send', { agent: 'claude', text: 'queued earlier 6', cwd: workA, mode: 'safe', resume: true, sessionId: conv1 })).json;
  const j7 = (await req('POST', '/api/send', { agent: 'claude', text: 'queued later 7', cwd: workA, mode: 'safe', resume: true, sessionId: conv1 })).json;
  fs.writeFileSync(path.join(ST, 'fake.json'), JSON.stringify({ delay: { claude: 200 } }));
  const prJump = (await req('POST', '/api/preempt', { jobIds: [j7.jobId] })).json;
  ok(prJump.ok && prJump.stopped.includes(j5.jobId), 'preempting j7 stops j5');
  const j7Start = await until(() => events.find(e => e.ev === 'job.start' && e.d.jobId === j7.jobId));
  const j6Start = await until(() => events.find(e => e.ev === 'job.start' && e.d.jobId === j6.jobId));
  ok(j7Start && j6Start && j7Start.at <= j6Start.at, 'j7 jumped ahead of j6 and started first');
  await until(() => events.find(e => e.ev === 'job.done' && e.d.jobId === j6.jobId));

  // 4) Idempotency: preempting an already-finished job returns ok: true, already: 'done'
  const prIdem = (await req('POST', '/api/preempt', { jobIds: [j7.jobId] })).json;
  ok(prIdem.ok && prIdem.results[0].already === 'done', 'preempt on finished job is idempotent');

  // 5) Safety boundary: DIFFERENT conversation in SAME writable folder must NOT be interrupted
  fs.writeFileSync(path.join(ST, 'fake.json'), JSON.stringify({ delay: { claude: 150 } }));
  const seed2 = (await req('POST', '/api/send', { agent: 'claude', text: 'seed conv2', cwd: workA, mode: 'safe', resume: false })).json;
  const seed2Done = await until(() => events.find(e => e.ev === 'job.done' && e.d.jobId === seed2.jobId));
  const conv2 = seed2Done && seed2Done.d.sessionId;
  ok(!!conv2 && conv2 !== conv1, 'seeded distinct conv2 in same folder workA');

  fs.writeFileSync(path.join(ST, 'fake.json'), JSON.stringify({ delay: { claude: 1800 } }));
  const jA = (await req('POST', '/api/send', { agent: 'claude', text: 'conv1 busy in workA', cwd: workA, mode: 'safe', resume: true, sessionId: conv1 })).json;
  await until(() => events.find(e => e.ev === 'job.start' && e.d.jobId === jA.jobId));
  const jB = (await req('POST', '/api/send', { agent: 'claude', text: 'conv2 wants workA', cwd: workA, mode: 'safe', resume: true, sessionId: conv2 })).json;
  const waitEvent = (ev, job) => until(() => events.find(e => e.ev === ev && e.d.jobId === job.jobId));
  const before = (a, b) => !!a && !!b && events.indexOf(a) < events.indexOf(b);
  ok(jB.status === 'running', 'conv2 starts while conv1 is using the same writable folder');
  const prDiff = (await req('POST', '/api/preempt', { jobIds: [jB.jobId] })).json;
  ok(prDiff.ok && prDiff.stopped.length === 0, 'preempt of an active independent conversation leaves both running');
  const jBStart = await waitEvent('job.start', jB);
  const jADone = await waitEvent('job.done', jA);
  const jBDone = await waitEvent('job.done', jB);
  ok(before(jBStart, jADone) && jADone.d.ok && jBDone && jBDone.d.ok, 'independent conversations overlapped and finished successfully');

  // Simultaneous native and cut-point forks must own independent sessions from their first turn.
  const sendClaude = async (sessionId, text) => (await req('POST', '/api/send', {
    agent: 'claude', text, cwd: workA, mode: 'safe', resume: true, sessionId
  })).json;
  const forkClaude = async (text, options = {}) => (await req('POST', '/api/fork', {
    agent: 'claude', text, root: conv1, cwd: workA, mode: 'safe', ...options
  })).json;
  const preempt = async job => (await req('POST', '/api/preempt', { jobIds: [job.jobId] })).json;
  await req('POST', '/api/setting', { parallel: 4 });
  const parent = await sendClaude(conv1, 'parent continues');
  await waitEvent('job.start', parent);
  const native = await forkClaude('native child', { name: 'Named in-flight fork' });
  const replay = await forkClaude('cut-point sibling', { uptoTs: new Date().toISOString() });
  ok(native.native === true && replay.native === false, 'fork endpoint selected native and replay paths');
  const forkStarts = await Promise.all([native, replay].map(job => waitEvent('job.start', job)));
  const issued = await waitEvent('job.session', native);
  if (!issued || !issued.d.sessionId) throw Error('fork did not publish a new session');
  const childId = issued.d.sessionId;
  const listed = await req('GET', '/api/sessions');
  const childEntry = listed.json.sessions.find(c => c.root === childId);
  const sourceEntry = listed.json.sessions.find(c => c.root === conv1);
  const stillRunning = !events.some(e => e.ev === 'job.done' && e.d.jobId === native.jobId);
  ok(stillRunning && childEntry && childEntry.name === 'Named in-flight fork' && childEntry.forkOf &&
    childEntry.forkOf.from === conv1 && childEntry.latest.claude === childId &&
    sourceEntry && !sourceEntry.members.includes(childId), 'in-flight fork is selectable with its name, parent and own latest session before the first reply');
  const earlyFollow = await sendClaude(childEntry ? childEntry.root : childId, 'follow-up during first fork turn');
  ok(stillRunning && earlyFollow.status === 'queued', 'follow-up to a new fork queues behind its first turn while a parallel slot is free');
  const [parentDone, nativeDone, replayDone] = await Promise.all([parent, native, replay].map(job => waitEvent('job.done', job)));
  const forkDone = [parentDone, nativeDone, replayDone];
  ok(forkStarts.every(start => forkDone.every(done => before(start, done))), 'parent and both sibling forks ran concurrently');
  ok(forkDone.every(done => done && done.d.ok && done.d.sessionId) &&
    new Set(forkDone.map(done => done.d.sessionId)).size === 3, 'parent, native fork and replay fork have three independent sessions');

  const earlyStart = await waitEvent('job.start', earlyFollow);
  const earlyEnd = await waitEvent('job.done', earlyFollow);
  ok(before(nativeDone, earlyStart) && earlyStart.d.root === childId && earlyStart.d.resumeId === childId &&
    earlyEnd && earlyEnd.d.ok && earlyEnd.d.sessionId === childId,
    'early follow-up runs after the fork first reply and resumes the child CLI session');

  // Follow-up requests to the forks resume independently. Only the selected fork can be interrupted.
  const parentAgain = await sendClaude(conv1, 'parent continues again');
  const nativeAgain = await sendClaude(nativeDone.d.sessionId, 'native resumes');
  const replayAgain = await sendClaude(replayDone.d.sessionId, 'sibling resumes');
  const resumed = [parentAgain, nativeAgain, replayAgain];
  ok(resumed.every(job => job.status === 'running'), 'all three existing conversations resumed concurrently');
  const nativeNext = await sendClaude(nativeDone.d.sessionId, 'change direction within native fork');
  ok(nativeNext.status === 'queued', 'same-fork follow-up queues behind its own active turn');
  const childPreempt = await preempt(nativeNext);
  ok(childPreempt.ok && childPreempt.stopped.length === 1 && childPreempt.stopped[0] === nativeAgain.jobId,
    'interrupt within a fork stops only its own running turn');
  const [parentEnd, nativeEnd, replayEnd, followEnd] = await Promise.all([...resumed, nativeNext].map(job => waitEvent('job.done', job)));
  ok(parentEnd && parentEnd.d.ok && replayEnd && replayEnd.d.ok && nativeEnd && !nativeEnd.d.ok &&
    followEnd && followEnd.d.ok && followEnd.d.sessionId === nativeDone.d.sessionId, 'parent and sibling survived the fork switch; the fork resumed the same session');

  // The same collision used to serialize replay-only providers, including the Codex case from the report.
  await Promise.all(['codex', 'antigravity'].map(async agent => {
    const send = async (text, sessionId) => (await req('POST', '/api/send', {
      agent, text, cwd: workA, mode: 'safe', resume: !!sessionId, sessionId
    })).json;
    const seed = await send('seed independent source');
    const seedResult = await waitEvent('job.done', seed);
    if (!seedResult || !seedResult.d.sessionId) throw Error(agent + ' seed session missing');
    const sourceId = seedResult.d.sessionId;
    const source = await send('continue source', sourceId);
    const child = (await req('POST', '/api/fork', {
      root: sourceId, agent, text: 'independent replay', cwd: workA, mode: 'safe'
    })).json;
    const childStart = await waitEvent('job.start', child);
    const sourceEnd = await waitEvent('job.done', source);
    const childEnd = await waitEvent('job.done', child);
    ok(child.native === false && before(childStart, sourceEnd) && sourceEnd.d.ok &&
      childEnd && childEnd.d.ok && childEnd.d.sessionId !== sourceId,
      agent + ' source and replay fork ran concurrently with separate session IDs');
  }));

  // 6) Safety boundary: global parallel limit held by another conversation must NOT be interrupted
  await req('POST', '/api/setting', { parallel: 1 });
  fs.writeFileSync(path.join(ST, 'fake.json'), JSON.stringify({ delay: { claude: 1500 } }));
  const jLim1 = (await req('POST', '/api/send', { agent: 'claude', text: 'limit holder conv1', cwd: workA, mode: 'safe', resume: true, sessionId: conv1 })).json;
  await until(() => events.find(e => e.ev === 'job.start' && e.d.jobId === jLim1.jobId));
  const queuedChild = await forkClaude('child waiting for capacity');
  const refusedChild = await preempt(queuedChild);
  ok(!refusedChild.ok && refusedChild.stopped.length === 0 && /동시 작업 수 한도/.test(refusedChild.error || ''),
    'first-turn native fork with no issued session cannot preempt its source at the limit');
  const jLim2 = (await req('POST', '/api/send', { agent: 'claude', text: 'different folder workB', cwd: workB, mode: 'safe', resume: false })).json;
  ok(jLim2.status === 'queued', 'workB job queued due to parallel=1');
  ok(jLim2.reason === 'limit', 'a fresh send reports capacity immediately, independent of event timing');
  const prLim = (await req('POST', '/api/preempt', { jobIds: [jLim2.jobId] })).json;
  ok(!prLim.ok && /동시 작업 수 한도/.test(prLim.error || '') && prLim.stopped.length === 0, 'preempt refuses to kill unrelated job holding parallel limit');
  const jLim1Done = await until(() => events.find(e => e.ev === 'job.done' && e.d.jobId === jLim1.jobId));
  ok(jLim1Done && jLim1Done.d.ok, 'unrelated limit holder completed undisturbed');
  const childStart = await waitEvent('job.start', queuedChild);
  const childEnd = await waitEvent('job.done', queuedChild);
  ok(before(jLim1Done, childStart) && childEnd && childEnd.d.ok && childEnd.d.sessionId !== conv1,
    'capacity-limited fork starts after source completion and receives its own session');
  await until(() => events.find(e => e.ev === 'job.done' && e.d.jobId === jLim2.jobId));
  await req('POST', '/api/setting', { parallel: 3 });

  // 7) Multi-model batch in same conversation: preempt interrupts both Claude and Codex running turns
  fs.writeFileSync(path.join(ST, 'fake.json'), JSON.stringify({ delay: { claude: 5000, codex: 5000 } }));
  const g1 = 'batch1abc';
  const mC1 = (await req('POST', '/api/send', { agent: 'claude', text: 'multi slow 1', cwd: workA, mode: 'safe', resume: true, sessionId: conv1, group: g1, groupAgents: ['claude', 'codex'] })).json;
  const mX1 = (await req('POST', '/api/send', { agent: 'codex', text: 'multi slow 1', cwd: workA, mode: 'safe', resume: true, sessionId: conv1, group: g1, groupAgents: ['claude', 'codex'] })).json;
  await until(() => events.find(e => e.ev === 'job.start' && e.d.jobId === mC1.jobId));
  await until(() => events.find(e => e.ev === 'job.start' && e.d.jobId === mX1.jobId));
  const g2 = 'batch2xyz';
  const mC2 = (await req('POST', '/api/send', { agent: 'claude', text: 'multi override 2', cwd: workA, mode: 'safe', resume: true, sessionId: conv1, group: g2, groupAgents: ['claude', 'codex'] })).json;
  const mX2 = (await req('POST', '/api/send', { agent: 'codex', text: 'multi override 2', cwd: workA, mode: 'safe', resume: true, sessionId: conv1, group: g2, groupAgents: ['claude', 'codex'] })).json;
  ok(mC2.status === 'queued' && mX2.status === 'queued', 'both models of second batch queued');
  fs.writeFileSync(path.join(ST, 'fake.json'), JSON.stringify({ delay: { claude: 200, codex: 200 } }));
  const prMulti = (await req('POST', '/api/preempt', { jobIds: [mC2.jobId, mX2.jobId] })).json;
  ok(prMulti.ok && prMulti.stopped.includes(mC1.jobId) && prMulti.stopped.includes(mX1.jobId), 'multi-model preempt interrupts both running turns');
  const mC2Done = await until(() => events.find(e => e.ev === 'job.done' && e.d.jobId === mC2.jobId));
  const mX2Done = await until(() => events.find(e => e.ev === 'job.done' && e.d.jobId === mX2.jobId));
  ok(mC2Done && mC2Done.d.ok && mX2Done && mX2Done.d.ok, 'both preempting batch turns finished ok');

  console.log(`\n${pass} passed, ${fail} failed`);
  finish(fail ? 1 : 0);
})().catch(e => { console.error('UNCAUGHT:', e); finish(2); });
