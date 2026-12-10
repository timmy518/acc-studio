'use strict';
// Token-free check of what an Antigravity turn may do without asking under each permission (자동 / 안전 / 읽기만).
//   node tests/permissions/antigravity-test.js [path to a live-view.js]      Exit code 0 = all checks passed.
// Starts the given live-view.js as a second instance on port 47849 with fake CLIs (the wrapper and the fake CLI of
// tests/shared-conversation, with FAKE_ACP=1 so that Antigravity runs over ACP as it does in production), with its own log, state
// and working folders in a temp folder. No model is called and the production server is not touched. The fake agent asks for
// permission four times in one turn (a command, a delete, a move, another tool) and says in its answer what came back for each.
const http = require('http'), fs = require('fs'), os = require('os'), path = require('path');
const { spawn } = require('child_process');
const FILE = path.resolve(process.argv[2] || path.join(__dirname, '..', '..', 'src', 'server', 'live-view.js'));
const PORT = 47849;
const ST = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-agyperm-'));
const base = { host: '127.0.0.1', port: PORT };
const server = spawn(process.execPath, [path.join(__dirname, '..', 'shared-conversation', 'instance.js'), FILE, String(PORT)], { env: { ...process.env, SHARED_TEST_DIR: ST, FAKE_ACP: '1' }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
let serverOut = ''; server.stdout.on('data', d => { serverOut += d; }); server.stderr.on('data', d => { serverOut += d; });
function finish(code) { try { server.kill(); } catch (e) { /* gone */ } setTimeout(() => { try { fs.rmSync(ST, { recursive: true, force: true }); } catch (e) { /* still in use: left in the temp folder */ } process.exit(code); }, 800); }
const req = (m, p, b) => new Promise((res, rej) => { const d = b ? JSON.stringify(b) : null; const r = http.request({ ...base, path: p, method: m, headers: { 'Content-Type': 'application/json', 'X-Agent-Chat': '1', ...(d ? { 'Content-Length': Buffer.byteLength(d) } : {}) } }, x => { let s = ''; x.on('data', c => s += c); x.on('end', () => { try { res(JSON.parse(s)); } catch (e) { res({ raw: s, status: x.statusCode }); } }); }); r.on('error', rej); if (d) r.write(d); r.end(); });
const sleep = ms => new Promise(r => setTimeout(r, ms));
let failed = 0; const ok = (c, m) => { console.log((c ? 'ok   ' : 'FAIL ') + m); if (!c) failed++; };
const events = []; const answered = new Set();
// a card of a turn under test is answered by the rule that turn was given (allow | deny per tool kind); cards of anything else are left alone
const rules = new Map(); // jobId -> card => boolean
function onEvent(ev, d) {
  events.push({ ev, d });
  if (ev === 'approval.ask' && rules.has(d.jobId) && !answered.has(d.id)) { answered.add(d.id); req('POST', '/api/approval/decide', { id: d.id, allow: !!rules.get(d.jobId)(d) }).catch(() => {}); }
}
const listen = () => http.get({ ...base, path: '/api/events' }, res => { let buf = ''; res.on('error', () => { /* the instance is stopped at the end */ }); res.on('data', d => { buf += d.toString('utf8'); let i; while ((i = buf.indexOf('\n\n')) >= 0) { const part = buf.slice(0, i); buf = buf.slice(i + 2); const ev = (part.match(/^event: (.*)$/m) || [])[1], data = (part.match(/^data: (.*)$/m) || [])[1]; if (ev && data) { try { onEvent(ev, JSON.parse(data)); } catch (e) { /* skip */ } } } }); }).on('error', () => { /* the instance is stopped at the end */ });
async function until(f, ms = 20000) { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = f(); if (v) return v; await sleep(100); } return null; }
async function turn(mode, rule) {
  const cwd = path.join(ST, 'work-' + mode); fs.mkdirSync(cwd, { recursive: true });
  const r = await req('POST', '/api/send', { agent: 'antigravity', text: mode + ' 권한 시험', cwd, mode, resume: false });
  if (!r.jobId) { ok(false, 'send (' + mode + '): ' + JSON.stringify(r).slice(0, 200)); return null; }
  rules.set(r.jobId, rule || (() => false));
  const done = await until(() => events.find(x => x.ev === 'job.done' && x.d.jobId === r.jobId));
  const of = ev => events.filter(x => x.ev === ev && x.d.jobId === r.jobId).map(x => x.d);
  return { id: r.jobId, done: done ? done.d : null, cards: of('approval.ask'), tools: of('job.tool'), text: done ? String(done.d.finalText || '') : '' };
}
(async () => {
  let up = false;
  for (let i = 0; i < 80 && !up; i++) { up = await new Promise(r => http.get({ ...base, path: '/' }, x => { x.resume(); r(x.statusCode === 200); }).on('error', () => r(false))); if (!up) await sleep(250); }
  if (!up) { console.log('FAIL the test instance did not start:\n' + serverOut.slice(-1500)); return finish(2); }
  listen(); await sleep(400);
  fs.writeFileSync(path.join(ST, 'fake.json'), JSON.stringify({ delay: { antigravity: 200 }, acpAsks: [
    { kind: 'execute', name: 'run_command', rawInput: { CommandLine: 'cmd /c echo hi' } },
    { kind: 'delete', name: 'delete_file', rawInput: { Path: 'C:/x/old.txt' } },
    { kind: 'move', name: 'move_file', rawInput: { Path: 'C:/x/a.txt' } },
    { kind: 'other', name: 'mcp_other_do', title: '다른 도구' },
    // the window's own tools that ask for themselves (settings, terminal, browser): agy's question about the call goes through in every mode
    { kind: 'other', name: 'mcp_agentchat_terminal', rawInput: { op: 'run', command: 'echo hi' } },
    { kind: 'other', name: 'mcp_agentchat_browser', rawInput: { op: 'open', url: 'https://example.com/' } },
    { kind: 'other', name: 'mcp_agentchat_settings', rawInput: { op: 'set', key: 'lang', value: 'en' } },
  ] }));

  console.log('\n# 1. 권한 무시: every request is allowed, nothing is asked');
  const by = await turn('bypass');
  if (by) {
    ok(by.done && by.done.ok === true, 'the turn finishes');
    ok(/execute:allow delete:allow move:allow other:allow/.test(by.text), 'a command, a delete, a move and another tool were all allowed: ' + by.text.slice(0, 90));
    ok(by.cards.length === 0, 'no card was shown (' + by.cards.length + ')');
    ok(by.tools.filter(t => /자동 허용/.test(t.detail || '')).length === 4, 'the turn\'s card says each time that it was let through');
  }

  console.log('\n# 1b. 자동: Antigravity\'s own auto mode decides; what it still asks about is a card (the server lets nothing through by itself)');
  const auto = await turn('auto', card => card.tool === 'run_command');
  if (auto) {
    ok(auto.cards.length === 4, 'four cards, none for the window\'s own terminal, browser and settings tools (' + auto.cards.map(c => c.tool).join(', ') + ')');
    ok(/execute:allow delete:deny move:deny other:deny/.test(auto.text), 'each answer goes back as given: ' + auto.text.slice(0, 90));
    ok(!auto.tools.some(t => /자동 허용/.test(t.detail || '')), 'nothing was let through without the user');
  }

  console.log('\n# 2. 안전: commands, deletes, moves and other tools are asked');
  const safe = await turn('safe', card => card.tool === 'run_command'); // allow the command, refuse the rest
  if (safe) {
    ok(safe.cards.length === 4, 'four cards, none for the window\'s own terminal, browser and settings tools (' + safe.cards.map(c => c.tool).join(', ') + ')');
    ok(/execute:allow delete:deny move:deny other:deny/.test(safe.text), 'each answer goes back as given: ' + safe.text.slice(0, 90));
    ok(/other:deny other:allow other:allow other:allow/.test(safe.text), 'the terminal, browser and settings tool calls go through (each tool asks for itself): ' + safe.text.slice(0, 160));
  }

  console.log('\n# 3. 읽기만: commands, deletes and moves are refused without a card');
  const ro = await turn('readonly', () => false);
  if (ro) {
    ok(/execute:deny delete:deny move:deny/.test(ro.text), 'refused: ' + ro.text.slice(0, 90));
    ok(ro.cards.length === 1 && ro.cards[0].tool === 'mcp_other_do', 'only the other tool is asked about (' + ro.cards.map(c => c.tool).join(', ') + ')');
    ok(/other:deny other:allow other:allow other:allow/.test(ro.text), 'the window\'s own tools go through (they refuse changes in a read-only turn themselves): ' + ro.text.slice(0, 160));
    ok(ro.tools.filter(t => /읽기 전용이라 거부/.test(t.detail || '')).length === 3, 'the turn\'s card says why each was refused');
  }

  console.log('\n' + (failed ? failed + ' check(s) FAILED' : 'all checks passed'));
  finish(failed ? 1 : 0);
})().catch(e => { console.error('test error: ' + e.stack); finish(2); });
