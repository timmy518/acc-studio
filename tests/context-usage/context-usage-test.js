'use strict';
// Context usage per company (GET /api/context-usage, src/server/context-usage.js), token-free.
// Part 1, the module alone: the window table and its estimates, Codex counted as the Codex app does (min(used, window) ÷ window),
//   Antigravity's estimate, and the /context probe — the window read from context_usage, nothing paid, a failure tried again later,
//   and the breaker: once a run shows a model call, runs are held to once a day.
// Part 2, a live-view.js on port 47871 with the fake CLIs (tests/shared-conversation): Codex through the app-server runner. One
//   conversation gets a Claude, a Codex and an Antigravity turn; the API gives each company's used / window / percent as recorded,
//   Claude's window from one `claude -p /context` without a session, Codex's from its tokenUsage notification, Antigravity's as an
//   estimate; a value past the new-session threshold (resetTokens) is the one the next turn compares: it starts a new session.
// No model is called and production is not touched.
// Usage: node tests/context-usage/context-usage-test.js [path to a live-view.js]      Exit code 0 = all checks passed.
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const http = require('http'), fs = require('fs'), os = require('os'), path = require('path');
const FILE = path.resolve(process.argv[2] || path.join(__dirname, '..', '..', 'src', 'server', 'live-view.js'));
const CU = require(path.join(path.dirname(FILE), 'context-usage.js'));
const WRAP = path.join(__dirname, '..', 'shared-conversation', 'instance.js');
const PORT = 47871;
let failed = 0; const out = [];
const check = (name, ok, detail) => { out.push(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : '  <- ' + detail}`); if (!ok) failed++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (pred, ms) => { const t0 = Date.now(); while (Date.now() - t0 < (ms || 30000)) { const hit = await pred(); if (hit) return hit; await sleep(80); } return null; };

// a stand-in for the spawned CLI: prints the given lines and closes
function fakeChild(lines) {
  const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.stdin = { on() {}, end() {} }; c.kill = () => {};
  setTimeout(() => { for (const l of lines) c.stdout.emit('data', Buffer.from(JSON.stringify(l) + '\n')); c.emit('close', 0); }, 5);
  return c;
}
async function part1() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-usage-unit-'));
  try {
    let t = Date.parse('2026-12-10T00:00:00Z');
    const u = CU.createContextUsage({ file: path.join(tmp, 'w.json'), now: () => t });
    check('a known Claude model without a measured window: the table, as an estimate', JSON.stringify(u.windowOf('claude', 'claude-opus-5-5')) === JSON.stringify({ window: 1000000, estimated: true, source: 'table' }), JSON.stringify(u.windowOf('claude', 'claude-opus-5-5')));
    const e1 = u.entry('codex', { session: 's', model: 'gpt-6.2-astra', used: 64600, window: 258400 });
    check('Codex: percent of the window the notification named, not an estimate', e1.percent === 25 && e1.used === 64600 && e1.window === 258400 && e1.estimated === false, JSON.stringify(e1));
    const e2 = u.entry('codex', { session: 's', model: 'gpt-6.2-astra', used: 300000, window: 258400 });
    check('Codex: used is capped at the window like the Codex app (100%)', e2.used === 258400 && e2.percent === 100, JSON.stringify(e2));
    const e3 = u.entry('antigravity', { session: 'g', model: 'gemini-4-hydrogen-xhigh', used: 104858 });
    check('Antigravity: the window from the table and always an estimate', e3.window === 1048576 && e3.percent === 10 && e3.estimated === true, JSON.stringify(e3));
    const e4 = u.entry('claude', {});
    check('no session: no value (the page shows —)', e4.used === null && e4.percent === null && e4.window === null, JSON.stringify(e4));
    check('Antigravity estimate: input and cache of the turn over its model calls (tools + 1)', CU.agyEstimate({ input: 90000, cached: 30000 }, 2) === 40000 && CU.agyEstimate({ input: 0 }, 0) === 0, String(CU.agyEstimate({ input: 90000, cached: 30000 }, 2)));
    // the probe
    const free = [{ type: 'system', subtype: 'init', model: 'claude-x-1' }, { type: 'assistant', message: { usage: { input_tokens: 0 } }, context_usage: { model: 'claude-x-1', total_tokens: 2, raw_max_tokens: 400000 } }, { type: 'result', num_turns: 0, total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 } }];
    let calls = [];
    const w1 = await u.probeClaude('claude-x-1', args => { calls.push(args); return fakeChild(free); });
    check('the probe reads the window from context_usage and keeps it as measured', w1 === 400000 && JSON.stringify(u.windowOf('claude', 'claude-x-1')) === JSON.stringify({ window: 400000, estimated: false, source: '/context' }), JSON.stringify(u.windowOf('claude', 'claude-x-1')));
    check('the probe runs /context for that model without a session', calls.length === 1 && calls[0].includes('/context') && calls[0].includes('--no-session-persistence') && calls[0][calls[0].indexOf('--model') + 1] === 'claude-x-1' && !calls[0].includes('--resume'), JSON.stringify(calls));
    check('a measured model is not probed again', u.needProbe('claude-x-1') === false);
    const u2 = CU.createContextUsage({ file: path.join(tmp, 'w.json'), now: () => t });
    check('the measured window is kept across a restart', u2.windowOf('claude', 'claude-x-1').window === 400000);
    const w2 = await u.probeClaude('claude-y-1', () => fakeChild([{ type: 'result', num_turns: 0, usage: {} }]));
    check('a run that reports no window: nothing kept, tried again only after 30 minutes', w2 === 0 && u.needProbe('claude-y-1') === false && (t += 31 * 60000, u.needProbe('claude-y-1') === true), String(w2));
    let paidSeen = null;
    const paid = [{ type: 'assistant', context_usage: { model: 'claude-z-1', raw_max_tokens: 200000 } }, { type: 'result', num_turns: 1, total_cost_usd: 0.001, usage: { input_tokens: 5, output_tokens: 3 } }];
    await u.probeClaude('claude-z-1', () => fakeChild(paid), r => { paidSeen = r; });
    check('a run that called a model is reported (to be recorded) ', !!paidSeen && paidSeen.num_turns === 1);
    check('after a paid run no probe for a day', u.needProbe('claude-y-1') === false && (t += 23 * 3600000, u.needProbe('claude-y-1') === false) && (t += 2 * 3600000, u.needProbe('claude-y-1') === true));
    check('a non-Claude model id is never probed', u.needProbe('gpt-6') === false && u.needProbe('') === false);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

// ---------- part 2: a running window ----------
const ST = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-ctx-'));
const WORK = path.join(ST, 'work');
const call = (method, pth, body) => new Promise(resolve => {
  const d = body === undefined ? null : JSON.stringify(body);
  const r = http.request({ host: '127.0.0.1', port: PORT, path: pth, method, headers: { 'Content-Type': 'application/json', 'X-Agent-Chat': '1', ...(d ? { 'Content-Length': Buffer.byteLength(d) } : {}) }, timeout: 15000 }, x => { let s = ''; x.on('data', c => s += c); x.on('end', () => { let j = null; try { j = JSON.parse(s); } catch (e) { /* not json */ } resolve({ status: x.statusCode, json: j }); }); });
  r.on('error', e => resolve({ status: 0, error: e.code })); r.on('timeout', () => { r.destroy(); resolve({ status: 0, error: 'timeout' }); });
  if (d) r.write(d); r.end();
});
const events = [];
function listen() {
  http.get({ host: '127.0.0.1', port: PORT, path: '/api/events' }, res => {
    let buf = '';
    res.on('data', d => { buf += d.toString('utf8'); let i; while ((i = buf.indexOf('\n\n')) >= 0) { const chunk = buf.slice(0, i); buf = buf.slice(i + 2); const ev = (chunk.match(/^event: (.*)$/m) || [])[1]; const data = (chunk.match(/^data: (.*)$/m) || [])[1]; if (!ev) continue; try { events.push({ ev, d: JSON.parse(data) }); } catch (e) { /* skip */ } } });
    res.on('error', () => {});
  }).on('error', () => {});
}
const fake = cfg => fs.writeFileSync(path.join(ST, 'fake.json'), JSON.stringify(cfg));
async function send(body) {
  const from = events.length;
  const r = await call('POST', '/api/send', { cwd: WORK, mode: 'readonly', ...body });
  const id = r.json && r.json.jobId;
  const done = await until(() => events.slice(from).find(e => e.ev === 'job.done' && e.d.jobId === id), 30000);
  await sleep(400);
  return { id, done: done && done.d, error: r.json && r.json.error, evs: events.slice(from).filter(e => e.d && e.d.jobId === id) };
}
const view = root => call('GET', '/api/context-usage' + (root ? '?root=' + encodeURIComponent(root) : '')).then(r => r.json || {});
const of = (v, a) => (v.models || []).find(m => m.agent === a) || {};

async function part2() {
  fs.mkdirSync(WORK, { recursive: true }); fs.mkdirSync(path.join(ST, 'state'), { recursive: true });
  fs.writeFileSync(path.join(ST, 'state', 'webchat-sessions.json'), JSON.stringify({ byFolder: {}, settings: { autoName: false, snapshots: false, codexRunner: 'appserver', contextResetTokens: 100000 } }));
  fake({ args: true, replyModel: true, models: { '': 'claude-opus-9-9', opus: 'claude-opus-9-9' }, ctxTokens: { claude: 50000, codex: 64600 }, contextWindow: 1000000, codexWindow: 258400, codexModel: 'gpt-fake-1', agyUsage: { input_tokens: 90000, cache_read_tokens: 30000, output_tokens: 10 } });
  if ((await call('GET', '/api/meta')).status !== 0) { console.error(`port ${PORT} is already in use on this PC; stop whatever uses it and run again`); process.exit(2); }
  let log = '';
  const server = spawn(process.execPath, [WRAP, FILE, String(PORT)], { cwd: os.homedir(), env: { ...process.env, SHARED_TEST_DIR: ST }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  server.stdout.on('data', d => { log += d; }); server.stderr.on('data', d => { log += d; });
  try {
    if (!await until(() => new RegExp(':' + PORT).test(log), 20000)) throw Error('the test instance did not start:\n' + log.slice(-800));
    listen(); await sleep(300);
    const v0 = await view('');
    check('no conversation: every company without a value, the threshold given', (v0.models || []).length === 3 && v0.models.every(m => m.used === null && m.percent === null) && v0.resetTokens === 100000, JSON.stringify(v0));

    const t1 = await send({ agent: 'claude', model: 'opus', text: '첫 요청', resume: false });
    const root = t1.done && t1.done.sessionId;
    check('a Claude turn finished', !!root && t1.done.ok, JSON.stringify(t1.done || t1.error));
    const v1 = await until(async () => { const v = await view(root); return of(v, 'claude').windowSource === '/context' ? v : null; }, 10000) || await view(root);
    const c1 = of(v1, 'claude');
    check('Claude: used = the context of its latest model call, window from /context (1M), 5%, not an estimate', c1.used === 50000 && c1.window === 1000000 && c1.percent === 5 && c1.estimated === false && c1.model === 'claude-opus-9-9' && c1.session === root && !!c1.at, JSON.stringify(c1));
    check('Codex and Antigravity have no session in it yet: no value', of(v1, 'codex').used === null && of(v1, 'antigravity').used === null, JSON.stringify(v1.models));
    const probes = fs.existsSync(path.join(ST, 'fake-context.jsonl')) ? fs.readFileSync(path.join(ST, 'fake-context.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
    check('the window was read once, with /context for that model, without a session', probes.length === 1 && probes[0].model === 'claude-opus-9-9' && probes[0].args.includes('--no-session-persistence') && !probes[0].args.includes('--resume') && !probes[0].args.includes(root), JSON.stringify(probes));
    const turnArgs = fs.readFileSync(path.join(ST, 'fake-args.jsonl'), 'utf8');
    check('no /context ever went into a turn of the session', !/\/context/.test(turnArgs), turnArgs.slice(0, 200));
    await view(root); await sleep(300);
    check('asking again does not read the window again', fs.readFileSync(path.join(ST, 'fake-context.jsonl'), 'utf8').split('\n').filter(Boolean).length === 1);

    const t2 = await send({ agent: 'codex', text: 'Codex 차례', resume: true, sessionId: root });
    check('a Codex turn (app-server) finished in the same conversation', t2.done && t2.done.ok && t2.done.root === root, JSON.stringify(t2.done || t2.error));
    check('while it ran the page was told to ask again (ctx.usage)', events.some(e => e.ev === 'ctx.usage' && e.d.jobId === t2.id && e.d.agent === 'codex' && e.d.root === root), JSON.stringify(events.filter(e => e.ev === 'ctx.usage')));
    const v2 = await view(root), x2 = of(v2, 'codex');
    check('Codex: used = last.totalTokens, window = modelContextWindow (258,400), 25% like the Codex app, not an estimate', x2.used === 64600 && x2.window === 258400 && x2.percent === 25 && x2.estimated === false && x2.windowSource === 'app-server' && x2.model === 'gpt-fake-1', JSON.stringify(x2));

    const t3 = await send({ agent: 'antigravity', text: 'Antigravity 차례', resume: true, sessionId: root });
    check('an Antigravity turn finished in the same conversation', t3.done && t3.done.ok, JSON.stringify(t3.done || t3.error));
    const v3 = await view(root), g3 = of(v3, 'antigravity');
    check('Antigravity: an estimate from the turn total (90,000 + 30,000 over one call), window from the table, marked as an estimate', g3.used === 120000 && g3.window === 1048576 && g3.percent === 11 && g3.estimated === true, JSON.stringify(g3));
    check('the other two keep their values', of(v3, 'claude').used === 50000 && of(v3, 'codex').used === 64600, JSON.stringify(v3.models));

    // past the threshold: the shown value is the one the next turn compares
    fake({ args: true, replyModel: true, models: { '': 'claude-opus-9-9', opus: 'claude-opus-9-9' }, ctxTokens: { claude: 150000, codex: 64600 }, contextWindow: 1000000 });
    const t4 = await send({ agent: 'claude', model: 'opus', text: '둘째 요청', resume: true, sessionId: root });
    const v4 = await view(root), c4 = of(v4, 'claude');
    check('Claude now shows 150,000 (15%), past the new-session threshold of 100,000', c4.used === 150000 && c4.percent === 15 && v4.resetTokens === 100000, JSON.stringify(c4));
    const t5 = await send({ agent: 'claude', model: 'opus', text: '셋째 요청', resume: true, sessionId: root });
    const fresh = t5.evs.filter(e => e.ev === 'job.note').map(e => String(e.d.note)).find(n => /이어가던 세션의 컨텍스트가|The resumed session's context/.test(n));
    check('so the next Claude turn starts a new session, naming that same value (150K)', !!fresh && /150K/.test(fresh) && t5.done && t5.done.sessionId !== c4.session, String(fresh) + ' ' + JSON.stringify(t5.done && t5.done.sessionId));
    void t4;
    await call('POST', '/api/setting', { contextResetTokens: 0 });
    const v6 = await view(root);
    check('threshold off: resetTokens 0 (no tick)', v6.resetTokens === 0, String(v6.resetTokens));
    check('an unknown conversation: no values', (await view('no-such-conversation')).models.every(m => m.used === null));
  } finally {
    try { server.kill(); } catch (e) { /* gone */ }
    await sleep(500);
  }
}

(async () => {
  try { await part1(); await part2(); } catch (e) { check('test exception', false, e && e.stack || e); }
  try { fs.rmSync(ST, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch (e) { /* left in temp */ }
  console.log(out.join('\n'));
  console.log(failed ? `${failed} check(s) failed` : 'all checks passed');
  process.exit(failed ? 1 : 0);
})();
