'use strict';
// How a turn ended (job.done `end` and the turn's step record), through a real server with the fake CLIs (port 47869, temp folder):
//   stopped by the user, replaced by a new request, cancelled while queued, failed, timed out; Claude, Codex (exec) and Antigravity
//   (print); and the record a reload reads back (/api/steps?view=summary): the end, the reason, the request and the text received;
//   the whole view's single request for several sessions (/api/steps?view=ended).
//   Then Antigravity over ACP as in production (a second instance with FAKE_ACP=1 on port 47870): stopped while it works, replaced by
//   a new request, timed out, an error answer to the prompt, the CLI ending mid-turn, and their records.
// No real model is called.
const cp = require('child_process'), fs = require('fs'), http = require('http'), os = require('os'), path = require('path');
const assert = require('assert');
const { turnEnd, END_KINDS } = require('../../src/server/turn-end');

const ROOT = path.resolve(process.argv[2] || path.join(__dirname, '..', '..'));
const PORT = Number(process.env.TURN_END_TEST_PORT || 47869);
const ST = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-turn-end-'));
const ST2 = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-turn-end-acp-'));
let work = path.join(ST, 'work'); fs.mkdirSync(work, { recursive: true });
let dir = ST; // the folder of the instance under test (its fake.json)
let pass = 0, fail = 0;
const ok = (cond, msg, info) => { if (cond) { console.log('ok  ', msg); pass++; } else { console.error('FAIL', msg, info === undefined ? '' : JSON.stringify(info)); fail++; } };

// the rule itself, without a server
assert.deepEqual(END_KINDS, ['ok', 'stopped', 'preempted', 'cancelled', 'timeout', 'error']);
ok(turnEnd({ stopped: true }, true, false) === 'ok', 'a finished turn is ok whatever flags are left');
ok(turnEnd({ timedOut: true, stopped: true }, false, false) === 'timeout', 'the time limit wins over the stop it causes');
ok(turnEnd({ stopped: true, preempted: true }, false, false) === 'preempted', 'a stop for a new request is preempted');
ok(turnEnd({ stopped: true }, false, true) === 'cancelled', 'a stop before the start is cancelled');
ok(turnEnd({ stopped: true }, false, false) === 'stopped', 'a stop while running is stopped');
ok(turnEnd({}, false, false) === 'error', 'anything else is an error');

let base = { host: '127.0.0.1', port: PORT };
function req(method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : '';
    const r = http.request({ ...base, path: p, method, headers: { 'X-Agent-Chat': '1', ...(body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) } }, res => {
      let s = ''; res.on('data', d => s += d);
      res.on('end', () => { let j = null; try { j = JSON.parse(s); } catch (e) { /* not json */ } resolve({ status: res.statusCode, json: j }); });
    });
    r.on('error', reject); r.setTimeout(15000, () => r.destroy(new Error('timeout')));
    r.end(data || undefined);
  });
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const events = [];
function listen() {
  http.get({ ...base, path: '/api/events' }, res => {
    let buf = ''; res.on('error', () => {});
    res.on('data', d => {
      buf += d.toString('utf8'); let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const part = buf.slice(0, i); buf = buf.slice(i + 2);
        const ev = (part.match(/^event: (.*)$/m) || [])[1], data = (part.match(/^data: (.*)$/m) || [])[1];
        if (ev && data) { try { events.push({ ev, d: JSON.parse(data), at: Date.now() }); } catch (e) { /* skip */ } }
      }
    });
  }).on('error', () => {});
}
async function until(fn, ms = 20000) { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = fn(); if (v) return v; await sleep(60); } return null; }
const doneOf = id => until(() => { const e = events.find(x => x.ev === 'job.done' && x.d.jobId === id); return e && e.d; });
const started = id => until(() => events.find(x => x.ev === 'job.start' && x.d.jobId === id));
const fake = cfg => fs.writeFileSync(path.join(dir, 'fake.json'), JSON.stringify(cfg));
const send = body => req('POST', '/api/send', { cwd: work, mode: 'safe', ...body }).then(r => r.json);
const stop = jobId => req('POST', '/api/stop', { jobId });

let srvOut = '';
const startInstance = (port, st, env) => { const s = cp.spawn(process.execPath, [path.join(ROOT, 'tests', 'shared-conversation', 'instance.js'), path.join(ROOT, 'src', 'server', 'live-view.js'), String(port)], {
  env: { ...process.env, SHARED_TEST_DIR: st, AGENT_CHAT_JOB_TIMEOUT_MS: '4000', ...env }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
}); s.stdout.on('data', d => { srvOut += d; }); s.stderr.on('data', d => { srvOut += d; }); return s; };
let server = startInstance(PORT, ST, {});
function finish(code) { try { server.kill(); } catch (e) { /* gone */ } setTimeout(() => { for (const d of [ST, ST2]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) { /* busy */ } } process.exit(code); }, 500); }
async function waitUp() { let up = false; for (let i = 0; i < 80 && !up; i++) { try { up = (await req('GET', '/api/meta')).status === 200; } catch (e) { /* not yet */ } if (!up) await sleep(150); } return up; }

(async () => {
  if (!await waitUp()) { console.error('FAIL server did not start:\n' + srvOut.slice(-1500)); return finish(2); }
  listen(); await sleep(300);

  fake({ delay: { claude: 150, codex: 150, antigravity: 150 } });
  const seed = await send({ agent: 'claude', text: 'seed', resume: false });
  const seedDone = await doneOf(seed.jobId);
  const sid = seedDone && seedDone.sessionId;
  ok(seedDone && seedDone.ok === true && seedDone.end === 'ok', 'a finished turn ends as ok', seedDone);

  // stopped by the user, with part of the answer received
  fake({ delay: { claude: 10000 }, partial: { claude: 'half of the answer' } });
  const a = await send({ agent: 'claude', text: 'please stop me', resume: true, sessionId: sid });
  await started(a.jobId); await until(() => events.find(x => x.ev === 'job.text' && x.d.jobId === a.jobId), 5000);
  await stop(a.jobId);
  const aDone = await doneOf(a.jobId);
  ok(aDone && aDone.ok === false && aDone.end === 'stopped', 'Claude stopped by the user: end stopped', aDone && [aDone.ok, aDone.end, aDone.error]);

  // replaced by a new request (send with interrupt)
  fake({ delay: { claude: 10000 } });
  const b = await send({ agent: 'claude', text: 'slow one', resume: true, sessionId: sid });
  await started(b.jobId);
  fake({ delay: { claude: 200 } });
  const b2 = await send({ agent: 'claude', text: 'the new direction', resume: true, sessionId: sid, interrupt: true });
  const bDone = await doneOf(b.jobId), b2Done = await doneOf(b2.jobId);
  ok(bDone && bDone.ok === false && bDone.end === 'preempted', 'a turn replaced by a new request: end preempted', bDone && [bDone.end, bDone.error]);
  ok(b2Done && b2Done.end === 'ok', 'the new request ends as ok', b2Done && b2Done.end);

  // cancelled while queued, then the running one stopped
  fake({ delay: { claude: 10000 } });
  const c = await send({ agent: 'claude', text: 'running first', resume: true, sessionId: sid });
  await started(c.jobId);
  const c2 = await send({ agent: 'claude', text: 'waiting second', resume: true, sessionId: sid });
  ok(c2.status === 'queued', 'the second request waits in the queue', c2.status);
  await stop(c2.jobId);
  const c2Done = await doneOf(c2.jobId);
  ok(c2Done && c2Done.ok === false && c2Done.end === 'cancelled', 'a queued request stopped before it began: end cancelled', c2Done && [c2Done.end, c2Done.error]);
  await stop(c.jobId);
  const cDone = await doneOf(c.jobId);
  ok(cDone && cDone.end === 'stopped', 'and the running one: end stopped', cDone && cDone.end);

  // the time limit (4 s in this instance)
  fake({ delay: { claude: 10000 } });
  const d = await send({ agent: 'claude', text: 'too slow', resume: true, sessionId: sid });
  const dDone = await doneOf(d.jobId);
  ok(dDone && dDone.ok === false && dDone.end === 'timeout', 'a turn past the time limit: end timeout', dDone && [dDone.end, dDone.error]);

  // an error (the CLI exits with an error)
  fake({ delay: { claude: 150 }, fail: ['claude'] });
  const e = await send({ agent: 'claude', text: 'this one breaks', resume: true, sessionId: sid });
  const eDone = await doneOf(e.jobId);
  ok(eDone && eDone.ok === false && eDone.end === 'error', 'a CLI that fails: end error', eDone && [eDone.end, eDone.error]);

  // Codex (exec) and Antigravity (print) stopped by the user
  fake({ delay: { codex: 10000, antigravity: 10000 }, partial: { codex: 'codex so far', antigravity: 'agy so far' } });
  const f = await send({ agent: 'codex', text: 'codex stop', resume: false });
  const g = await send({ agent: 'antigravity', text: 'agy stop', resume: false });
  await started(f.jobId); await started(g.jobId);
  await until(() => events.find(x => x.ev === 'job.session' && x.d.jobId === f.jobId), 5000);
  await until(() => events.find(x => x.ev === 'job.session' && x.d.jobId === g.jobId), 5000);
  await sleep(300);
  await stop(f.jobId); await stop(g.jobId);
  const fDone = await doneOf(f.jobId), gDone = await doneOf(g.jobId);
  ok(fDone && fDone.end === 'stopped', 'Codex stopped by the user: end stopped', fDone && [fDone.end, fDone.error]);
  ok(gDone && gDone.end === 'stopped', 'Antigravity stopped by the user: end stopped', gDone && [gDone.end, gDone.error]);

  // what a reload reads back
  const recs = ((await req('GET', '/api/steps?view=summary&session=' + encodeURIComponent(sid))).json || {}).records || [];
  const rec = id => recs.find(r => r.jobId === id);
  const ra = rec(a.jobId);
  ok(ra && ra.ok === false && ra.end === 'stopped' && ra.request === 'please stop me' && ra.text === 'half of the answer' && ra.error === '사용자가 중단' && ra.agent === 'claude' && !!ra.started,
    'the record of a stopped turn keeps its end, reason, request and received text', ra);
  ok(rec(b.jobId) && rec(b.jobId).end === 'preempted', 'the record of a replaced turn says preempted', rec(b.jobId));
  ok(rec(c2.jobId) && rec(c2.jobId).end === 'cancelled' && rec(c2.jobId).request === 'waiting second', 'the record of a cancelled request says cancelled and keeps the request', rec(c2.jobId));
  ok(rec(d.jobId) && rec(d.jobId).end === 'timeout', 'the record of a timed-out turn says timeout', rec(d.jobId));
  ok(rec(e.jobId) && rec(e.jobId).end === 'error' && /종료 코드/.test(rec(e.jobId).error), 'the record of a failed turn says error with its reason', rec(e.jobId));
  const okRec = rec(seed.jobId);
  ok(!okRec || (okRec.ok === undefined && okRec.request === undefined), 'a finished turn adds nothing to the summary', okRec);
  const fsid = fDone && fDone.sessionId;
  const frecs = fsid ? ((await req('GET', '/api/steps?view=summary&session=' + encodeURIComponent(fsid))).json || {}).records || [] : [];
  const rf = frecs.find(r => r.jobId === f.jobId);
  ok(rf && rf.end === 'stopped' && rf.text === 'codex so far', 'a stopped Codex turn is recorded too', rf);

  // the whole view: the stopped and failed turns of several sessions in one request, from a given time on
  const ended = async q => ((await req('GET', '/api/steps?' + new URLSearchParams(q))).json || {}).records || [];
  const both = await ended({ view: 'ended', sessions: [sid, fsid].join(','), since: '' });
  const ids = new Set(both.map(r => r.jobId));
  ok([a, b, c2, c, d, e, f].every(x => ids.has(x.jobId)) && !ids.has(seed.jobId) && !ids.has(b2.jobId) && both.every(r => r.ok === false && r.agent && r.end),
    'one request returns the stopped and failed turns of both sessions and no finished one', both.map(r => [r.jobId, r.end]));
  const ra2 = both.find(r => r.jobId === a.jobId);
  ok(ra2 && ra2.request === 'please stop me' && ra2.text === 'half of the answer' && ra2.error === '사용자가 중단' && !!ra2.started && ra2.session_id === sid && ra2.steps === undefined,
    'its records carry what a card needs, without the step lists', ra2);
  const eRec = rec(e.jobId);
  const later = await ended({ view: 'ended', sessions: sid, since: eRec ? eRec.ts : '' });
  ok(later.length >= 1 && later.every(r => r.ts >= eRec.ts) && later.some(r => r.jobId === e.jobId) && !later.some(r => r.jobId === a.jobId), 'since leaves out the turns that ended before it', later.map(r => r.jobId));
  ok((await ended({ view: 'ended', sessions: '' })).length === 0, 'no sessions, no records');

  // a turn moved to a fresh session by the context threshold, then stopped; and a new conversation stopped at once. Neither leaves
  // anything in the log, yet each session must stay in its conversation (/api/sessions members), also after the server restarts.
  await req('POST', '/api/setting', { contextResetTokens: 200000 });
  fake({ delay: { claude: 150 }, ctxTokens: { claude: 312400 } });
  const big = await doneOf((await send({ agent: 'claude', text: 'a long conversation', resume: false })).jobId);
  const bigRoot = big && big.sessionId;
  fake({ delay: { claude: 10000 }, partial: { claude: 'fresh half' }, ctxTokens: { claude: 312400 } });
  const fr = await send({ agent: 'claude', text: 'goes on in a fresh session', resume: true, sessionId: bigRoot });
  await started(fr.jobId); await until(() => events.find(x => x.ev === 'job.text' && x.d.jobId === fr.jobId), 5000);
  await stop(fr.jobId);
  const frDone = await doneOf(fr.jobId), frSid = frDone && frDone.sessionId;
  ok(frDone && frDone.end === 'stopped' && frSid && frSid !== bigRoot, 'the turn past the threshold ran in a fresh session and was stopped', frDone && [frDone.end, frSid, bigRoot]);
  fake({ delay: { claude: 10000 } });
  const nw = await send({ agent: 'claude', text: 'a brand new conversation, stopped at once', resume: false });
  await until(() => events.find(x => x.ev === 'job.session' && x.d.jobId === nw.jobId), 5000);
  await stop(nw.jobId);
  const nwDone = await doneOf(nw.jobId), nwSid = nwDone && nwDone.sessionId;
  await req('POST', '/api/setting', { contextResetTokens: 0 });
  const convCheck = async when => {
    const convs = ((await req('GET', '/api/sessions')).json || {}).sessions || [];
    const big2 = convs.find(c => c.root === bigRoot), nw2 = convs.find(c => c.root === nwSid);
    ok(big2 && big2.members.includes(frSid), when + ': the stopped fresh session is a member of its conversation', big2 && big2.members);
    ok(nw2 && nw2.members.includes(nwSid) && /brand new conversation/.test(nw2.title || nw2.name || ''), when + ': the new conversation stopped at once is listed, named by its request', nw2 || convs.map(c => c.root).slice(0, 5));
    const sumBig = ((await req('GET', '/api/steps?view=summary&session=' + encodeURIComponent(bigRoot))).json || {}).records || [];
    const sumNew = ((await req('GET', '/api/steps?view=summary&session=' + encodeURIComponent(nwSid || 'none'))).json || {}).records || [];
    ok(sumBig.some(r => r.jobId === fr.jobId && r.session_id === frSid && r.request === 'goes on in a fresh session') && sumNew.some(r => r.jobId === nw.jobId && r.end === 'stopped'), when + ': the records a page draws the request and the stopped card from', [sumBig.length, sumNew.length]);
  };
  await convCheck('right away');
  try { server.kill(); } catch (e2) { /* gone */ }
  await sleep(600); events.length = 0;
  server = startInstance(PORT, ST, {});
  if (!await waitUp()) { console.error('FAIL the instance did not start again:\n' + srvOut.slice(-1500)); return finish(2); }
  await convCheck('after a server restart');

  // ---- Antigravity over ACP, as in production: a second instance with FAKE_ACP=1 ----
  try { server.kill(); } catch (e2) { /* gone */ }
  await sleep(500);
  dir = ST2; work = path.join(ST2, 'work'); fs.mkdirSync(work, { recursive: true });
  base = { host: '127.0.0.1', port: PORT + 1 }; events.length = 0;
  server = startInstance(PORT + 1, ST2, { FAKE_ACP: '1' });
  if (!await waitUp()) { console.error('FAIL the ACP instance did not start:\n' + srvOut.slice(-1500)); return finish(2); }
  listen(); await sleep(300);
  const live = async id => { await until(() => events.find(x => x.ev === 'job.session' && x.d.jobId === id), 8000); await sleep(500); }; // the session is set up and the prompt sent
  fake({ delay: { antigravity: 150 } });
  const as = await send({ agent: 'antigravity', text: 'acp seed', resume: false });
  const asDone = await doneOf(as.jobId);
  const asid = asDone && asDone.sessionId;
  ok(asDone && asDone.ok === true && asDone.end === 'ok', 'ACP: a finished turn ends as ok', asDone && [asDone.end, asDone.error]);

  fake({ delay: { antigravity: 10000 }, partial: { antigravity: 'acp so far' } });
  const h = await send({ agent: 'antigravity', text: 'acp stop me', resume: true, sessionId: asid });
  await live(h.jobId); await until(() => events.find(x => x.ev === 'job.text' && x.d.jobId === h.jobId), 5000);
  const hAt = Date.now(); await stop(h.jobId);
  const hDone = await doneOf(h.jobId);
  ok(hDone && hDone.ok === false && hDone.end === 'stopped' && hDone.error === '사용자가 중단', 'ACP: stopped by the user while it works: end stopped', hDone && [hDone.ok, hDone.end, hDone.error]);
  ok(hDone && Date.now() - hAt < 6000, 'ACP: the stop ends the turn without waiting out the answer', Date.now() - hAt);

  fake({ delay: { antigravity: 10000 } });
  const i1 = await send({ agent: 'antigravity', text: 'acp slow one', resume: true, sessionId: asid });
  await live(i1.jobId);
  fake({ delay: { antigravity: 200 } });
  const i2 = await send({ agent: 'antigravity', text: 'acp new direction', resume: true, sessionId: asid, interrupt: true });
  const i1Done = await doneOf(i1.jobId), i2Done = await doneOf(i2.jobId);
  ok(i1Done && i1Done.ok === false && i1Done.end === 'preempted', 'ACP: replaced by a new request: end preempted', i1Done && [i1Done.end, i1Done.error]);
  ok(i2Done && i2Done.end === 'ok', 'ACP: the new request ends as ok', i2Done && [i2Done.end, i2Done.error]);

  fake({ delay: { antigravity: 10000 } });
  const k = await send({ agent: 'antigravity', text: 'acp too slow', resume: true, sessionId: asid });
  const kDone = await doneOf(k.jobId);
  ok(kDone && kDone.ok === false && kDone.end === 'timeout', 'ACP: past the time limit: end timeout', kDone && [kDone.end, kDone.error]);

  fake({ delay: { antigravity: 150 }, acpError: 'fake ACP prompt failure' });
  const l = await send({ agent: 'antigravity', text: 'acp error answer', resume: true, sessionId: asid });
  const lDone = await doneOf(l.jobId);
  ok(lDone && lDone.ok === false && lDone.end === 'error' && /fake ACP prompt failure/.test(lDone.error || ''), 'ACP: an error answer to the prompt: end error with its message', lDone && [lDone.end, lDone.error]);

  fake({ delay: { antigravity: 150 }, fail: ['antigravity'] });
  const n = await send({ agent: 'antigravity', text: 'acp dies', resume: true, sessionId: asid });
  const nDone = await doneOf(n.jobId);
  ok(nDone && nDone.ok === false && nDone.end === 'error' && /종료 코드|exit code/i.test(nDone.error || ''), 'ACP: the CLI ending in the middle of the turn: end error', nDone && [nDone.end, nDone.error]);

  fake({ delay: { antigravity: 150 } });
  const arecs = ((await req('GET', '/api/steps?view=summary&session=' + encodeURIComponent(asid))).json || {}).records || [];
  const arec = id => arecs.find(r => r.jobId === id);
  const rh = arec(h.jobId);
  ok(rh && rh.end === 'stopped' && rh.request === 'acp stop me' && rh.text === 'acp so far' && rh.agent === 'antigravity', 'ACP: the record of the stopped turn keeps its end, request and received text', rh);
  ok(arec(i1.jobId) && arec(i1.jobId).end === 'preempted' && arec(k.jobId) && arec(k.jobId).end === 'timeout' && arec(l.jobId) && arec(l.jobId).end === 'error' && arec(n.jobId) && arec(n.jobId).end === 'error',
    'ACP: the records say preempted, timeout and error', [i1, k, l, n].map(x => arec(x.jobId) && arec(x.jobId).end));
  const aEnded = await ended({ view: 'ended', sessions: asid, since: '' });
  ok([h, i1, k, l, n].every(x => aEnded.some(r => r.jobId === x.jobId)) && !aEnded.some(r => r.jobId === as.jobId || r.jobId === i2.jobId), 'ACP: the whole view gets the same turns', aEnded.map(r => [r.jobId, r.end]));

  console.log(`${pass} passed, ${fail} failed`);
  finish(fail ? 1 : 0);
})().catch(err => { console.error(err); finish(1); });