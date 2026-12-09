'use strict';
// Token-free check of what a Claude turn may do without asking under each permission (자동 / 안전 / 읽기만 / 계획만).
//   node tests/permissions/claude-test.js [path to a live-view.js]      Exit code 0 = all checks passed.
// Starts the given live-view.js as a second instance on port 47847 with fake CLIs (the wrapper and the fake CLI of
// tests/shared-conversation), with its own log, state and working folders in a temp folder. No model is called and the production
// server is not touched. It looks at two things: the arguments the Claude CLI is started with, and what the server answers when
// the CLI asks for permission (/api/approval/ask, the route approval-mcp.js calls).
const http = require('http'), fs = require('fs'), os = require('os'), path = require('path');
const { spawn } = require('child_process');
const FILE = path.resolve(process.argv[2] || path.join(__dirname, '..', '..', 'src', 'server', 'live-view.js'));
const PORT = 47847;
const ST = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-perm-'));
const base = { host: '127.0.0.1', port: PORT };
const server = spawn(process.execPath, [path.join(__dirname, '..', 'shared-conversation', 'instance.js'), FILE, String(PORT)], { env: { ...process.env, SHARED_TEST_DIR: ST }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
let serverOut = ''; server.stdout.on('data', d => { serverOut += d; }); server.stderr.on('data', d => { serverOut += d; });
function finish(code) { try { server.kill(); } catch (e) { /* gone */ } setTimeout(() => { try { fs.rmSync(ST, { recursive: true, force: true }); } catch (e) { /* still in use: left in the temp folder */ } process.exit(code); }, 800); }
const req = (m, p, b) => new Promise((res, rej) => { const d = b ? JSON.stringify(b) : null; const r = http.request({ ...base, path: p, method: m, headers: { 'Content-Type': 'application/json', 'X-Agent-Chat': '1', ...(d ? { 'Content-Length': Buffer.byteLength(d) } : {}) } }, x => { let s = ''; x.on('data', c => s += c); x.on('end', () => { try { res(JSON.parse(s)); } catch (e) { res({ raw: s, status: x.statusCode }); } }); }); r.on('error', rej); if (d) r.write(d); r.end(); });
const sleep = ms => new Promise(r => setTimeout(r, ms));
let failed = 0; const ok = (c, m) => { console.log((c ? 'ok   ' : 'FAIL ') + m); if (!c) failed++; };
const events = [];
const listen = () => http.get({ ...base, path: '/api/events' }, res => { let buf = ''; res.on('error', () => { /* the instance is stopped at the end */ }); res.on('data', d => { buf += d.toString('utf8'); let i; while ((i = buf.indexOf('\n\n')) >= 0) { const part = buf.slice(0, i); buf = buf.slice(i + 2); const ev = (part.match(/^event: (.*)$/m) || [])[1], data = (part.match(/^data: (.*)$/m) || [])[1]; if (ev && data) { try { events.push({ ev, d: JSON.parse(data) }); } catch (e) { /* skip */ } } } }); }).on('error', () => { /* the instance is stopped at the end */ });
const has = (ev, f) => events.find(x => x.ev === ev && f(x.d));
async function until(f, ms = 8000) { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = f(); if (v) return v; await sleep(100); } return null; }
// one Claude turn under a permission, kept running long enough to be asked about
async function turn(mode) {
  const cwd = path.join(ST, 'work-' + mode); fs.mkdirSync(cwd, { recursive: true });
  const r = await req('POST', '/api/send', { agent: 'claude', text: mode + ' 권한 시험', cwd, mode, resume: false });
  if (!r.jobId) { ok(false, 'send (' + mode + '): ' + JSON.stringify(r).slice(0, 200)); return null; }
  await until(() => has('job.start', d => d.jobId === r.jobId));
  const argsOf = () => { try { return fs.readFileSync(path.join(ST, 'fake-args.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).find(x => x.who === 'claude' && x.job === r.jobId); } catch (e) { return null; } };
  const rec = await until(argsOf);
  return { id: r.jobId, cwd, args: rec ? rec.args : [] };
}
const listAfter = (args, flag) => { const i = args.indexOf(flag); if (i < 0) return []; const out = []; for (let k = i + 1; k < args.length && !String(args[k]).startsWith('--'); k++) out.push(args[k]); return out; };
const ask = (jobId, tool_name, input) => req('POST', '/api/approval/ask', { jobId, tool_name, input });
// an ask that must be answered at once: no answer within three seconds means a card is waiting for the user
const quick = (jobId, tool_name, input) => Promise.race([ask(jobId, tool_name, input), sleep(3000).then(() => ({ behavior: 'no answer (a card is waiting)' }))]);
// an ask that must wait for the user: it shows a card, and answers only once the card is decided
async function asked(jobId, tool, input, allow) {
  let answer = null; const p = ask(jobId, tool, input).then(v => { answer = v; });
  const card = await until(() => has('approval.ask', d => d.jobId === jobId && d.tool === tool));
  await sleep(300);
  const waited = answer === null;
  if (card) await req('POST', '/api/approval/decide', { id: card.d.id, allow });
  await Promise.race([p, sleep(5000)]);
  return { card: !!card, waited, answer };
}
(async () => {
  let up = false;
  for (let i = 0; i < 80 && !up; i++) { up = await new Promise(r => http.get({ ...base, path: '/' }, x => { x.resume(); r(x.statusCode === 200); }).on('error', () => r(false))); if (!up) await sleep(250); }
  if (!up) { console.log('FAIL the test instance did not start:\n' + serverOut.slice(-1500)); return finish(2); }
  listen(); await sleep(400);
  fs.writeFileSync(path.join(ST, 'fake.json'), JSON.stringify({ delay: { claude: 4000 }, args: true }));

  console.log('\n# 1. 자동 (묻지 않고 실행): nothing is asked');
  const auto = await turn('auto');
  if (auto) {
    const allowed = listAfter(auto.args, '--allowedTools');
    ok(auto.args[auto.args.indexOf('--permission-mode') + 1] === 'acceptEdits', 'the CLI accepts edits by itself');
    ok(['Bash', 'PowerShell', 'WebFetch', 'WebSearch', 'mcp__agentchat'].every(t => allowed.includes(t)), 'both shells (Bash and PowerShell), web and the window tools are on its allowed list: ' + allowed.join(' '));
    const t0 = Date.now();
    const [a1, a2, a3] = await Promise.all([quick(auto.id, 'PowerShell', { command: 'Get-ChildItem' }), quick(auto.id, 'Write', { file_path: 'C:/somewhere/else/out.md', content: 'x' }), quick(auto.id, 'mcp__other__do_something', { query: 'q' })]);
    ok([a1, a2, a3].every(a => a.behavior === 'allow') && Date.now() - t0 < 3000, 'whatever the CLI still asks about is allowed at once (a command, a write outside the folder, another tool): ' + [a1, a2, a3].map(a => a.behavior).join(' / '));
    ok(a2.updatedInput && a2.updatedInput.file_path === 'C:/somewhere/else/out.md', 'the request goes back unchanged');
    ok(!has('approval.ask', d => d.jobId === auto.id), 'no card was shown');
    ok(!!has('job.tool', d => d.jobId === auto.id && /자동 허용/.test(d.detail || '')), 'the turn\'s card says what was let through');
  }

  console.log('\n# 2. 안전: edits pass, commands are asked');
  const safe = await turn('safe');
  if (safe) {
    ok(safe.args[safe.args.indexOf('--permission-mode') + 1] === 'manual' && !safe.args.includes('--allowedTools'), 'the CLI asks about everything');
    const e = await quick(safe.id, 'Edit', { file_path: path.join(safe.cwd, 'a.txt') });
    ok(e.behavior === 'allow' && !has('approval.ask', d => d.jobId === safe.id), 'an edit is allowed without a card');
    const c = await asked(safe.id, 'PowerShell', { command: 'Remove-Item x' }, true);
    ok(c.card && c.waited && c.answer && c.answer.behavior === 'allow', 'a command shows a card and waits for the answer (allowed here)');
    const d = await asked(safe.id, 'Bash', { command: 'rm x' }, false);
    ok(d.card && d.waited && d.answer && d.answer.behavior === 'deny', 'and a refusal goes back as a refusal');
  }

  console.log('\n# 3. 읽기만: no edits and no shell at all');
  const ro = await turn('readonly');
  if (ro) {
    const off = listAfter(ro.args, '--disallowedTools');
    ok(ro.args[ro.args.indexOf('--permission-mode') + 1] === 'manual' && ['Edit', 'Write', 'NotebookEdit', 'Bash', 'PowerShell'].every(t => off.includes(t)), 'edits and both shells are taken away from the CLI: ' + off.join(' '));
    const m = await asked(ro.id, 'mcp__other__do_something', { query: 'q' }, false);
    ok(m.card && m.waited && m.answer && m.answer.behavior === 'deny', 'another tool is still asked about, never let through by itself');
  }

  console.log('\n# 4. 계획만');
  const plan = await turn('plan');
  if (plan) ok(plan.args[plan.args.indexOf('--permission-mode') + 1] === 'plan' && !plan.args.includes('--allowedTools'), 'the CLI runs in its plan mode');

  console.log('\n# 5. a request that names no running turn is asked, not let through');
  const x = await asked('no-such-job', 'PowerShell', { command: 'whoami' }, false);
  ok(x.card && x.waited && x.answer && x.answer.behavior === 'deny', 'a card, and the refusal goes back');

  console.log('\n' + (failed ? failed + ' check(s) FAILED' : 'all checks passed'));
  finish(failed ? 1 : 0);
})().catch(e => { console.error('test error: ' + e.stack); finish(2); });
