'use strict';
const AK = require('../shared-conversation/agent-key'); // the turn keys the fake CLI records, for the model tool routes
// Token-free test of debate mode's three tool levels (말로만 / 읽기 허용 / 작업 허용) and of a debate that goes on inside an
// existing conversation. It starts a live-view.js as a second instance on port 47845 with fake CLIs (the wrapper and the fake
// CLI of tests/shared-conversation), with its own log, state and working folder in a temp folder. No model is called and the
// production server is not touched.
// Usage: node tests/debate/debate-test.js [path to a live-view.js]      Exit code 0 = all checks passed.
const { spawn, spawnSync } = require('child_process');
const http = require('http'), fs = require('fs'), os = require('os'), path = require('path');
const FILE = path.resolve(process.argv[2] || path.join(__dirname, '..', '..', 'src', 'server', 'live-view.js'));
const WRAP = path.join(__dirname, '..', 'shared-conversation', 'instance.js');
const PORT = 47845;
const ST = AK.useDir(fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-debate-')));
const WORK = path.join(ST, 'work').replace(/\\/g, '/');
fs.mkdirSync(WORK, { recursive: true }); fs.mkdirSync(path.join(ST, 'state'), { recursive: true });
fs.writeFileSync(path.join(WORK, 'note.txt'), 'hello\n');
spawnSync('git', ['init', '-q'], { cwd: WORK, windowsHide: true });
fs.writeFileSync(path.join(ST, 'state', 'webchat-sessions.json'), JSON.stringify({ byFolder: {}, settings: { autoName: false, snapshots: true, codexRunner: 'exec', instructions: { global: { text: 'GLOBAL-INSTR-MARK', on: true }, folders: {} } } }));

let failed = 0; const out = [];
const check = (name, ok, detail) => { out.push(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : '  <- ' + detail}`); if (!ok) failed++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const call = (method, pth, body, timeout) => new Promise(resolve => {
  const d = body === undefined ? null : JSON.stringify(body);
  const r = http.request({ host: '127.0.0.1', port: PORT, path: pth, method, headers: { 'Content-Type': 'application/json', 'X-Agent-Chat': '1', ...AK.agentHeadersSync(pth, body), ...(d ? { 'Content-Length': Buffer.byteLength(d) } : {}) }, timeout: timeout || 8000 }, x => { let s = ''; x.on('data', c => s += c); x.on('end', () => { let j = null; try { j = JSON.parse(s); } catch (e) { /* not json */ } resolve({ status: x.statusCode, json: j }); }); });
  r.on('error', e => resolve({ status: 0, error: e.code })); r.on('timeout', () => { r.destroy(); resolve({ status: 0, error: 'timeout' }); });
  if (d) r.write(d); r.end();
});
const events = [];
function listen() {
  http.get({ host: '127.0.0.1', port: PORT, path: '/api/events' }, res => {
    let buf = '';
    res.on('data', d => { buf += d.toString('utf8'); let i; while ((i = buf.indexOf('\n\n')) >= 0) { const chunk = buf.slice(0, i); buf = buf.slice(i + 2); const ev = (chunk.match(/^event: (.*)$/m) || [])[1]; const data = (chunk.match(/^data: (.*)$/m) || [])[1]; if (!ev) continue; try { events.push({ ev, d: JSON.parse(data) }); } catch (e) { /* skip */ } } });
  }).on('error', () => {});
}
const until = async (pred, ms) => { const t0 = Date.now(); while (Date.now() - t0 < (ms || 30000)) { const hit = pred(); if (hit) return hit; await sleep(100); } return null; };
const said = () => fs.readFileSync(path.join(ST, 'handoff.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(e => e.role === 'user' && String(e.summary || '').trim()).map(e => String(e.summary)); // the instance's own start-up calls (a usage query to the fake agy) leave empty request lines
// Nothing running or queued on the test instance. On a busy PC a fake turn can take many seconds, and a debate that is still
// going when the next check starts would put its turns into that check's list.
async function idle(ms) {
  const t0 = Date.now();
  while (Date.now() - t0 < (ms || 180000)) {
    const m = (await call('GET', '/api/meta')).json;
    if (m && Object.values(m.running || {}).every(a => !a.length) && Object.values(m.queued || {}).every(n => !n)) return true;
    await sleep(250);
  }
  return false;
}
// one debate: returns the reply of /api/debate, the job.start events of ITS turns (told apart by the topic in their text) and the
// notes those jobs got. It starts only when the instance is idle and waits for this debate's own end.
async function debate(body) {
  await idle();
  const from = events.length;
  const r = await call('POST', '/api/debate', { cwd: WORK, rounds: 1, first: 'claude', second: 'codex', ...body }, 30000);
  const id = r.json && r.json.id;
  const done = await until(() => events.slice(from).find(e => e.ev === 'debate.done' && (id ? e.d.id === id : e.d.topic === body.topic)), 180000);
  const starts = events.slice(from).filter(e => e.ev === 'job.start' && String(e.d.text || '').includes('주제: ' + body.topic)).map(e => e.d);
  const ids = new Set(starts.map(s => s.jobId));
  const notes = events.slice(from).filter(e => e.ev === 'job.note' && ids.has(e.d.jobId)).map(e => String(e.d.note));
  return { reply: r.json || {}, done: done && done.d, starts, notes };
}

(async () => {
  const server = spawn(process.execPath, [WRAP, FILE, String(PORT)], { cwd: os.homedir(), env: { ...process.env, SHARED_TEST_DIR: ST }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let log = ''; server.stdout.on('data', d => { log += d; }); server.stderr.on('data', d => { log += d; });
  const up = await until(() => /:47845/.test(log), 15000);
  if (!up) { console.error('the test instance did not start:\n' + log.slice(-600)); try { server.kill(); } catch (e) { /* gone */ } process.exit(2); }
  listen(); await sleep(300);

  // ---- 말로만: as before ----
  let n0 = said().length;
  let r = await debate({ topic: 'T-none', tools: 'none' });
  let lines = said().slice(n0);
  check('말로만: two read-only turns, finished', r.starts.length === 2 && r.starts.every(s => s.mode === 'readonly') && !!r.done, JSON.stringify([r.starts.map(s => s.mode), r.done]));
  check('말로만: the prompt forbids tools and carries no standing instructions', lines.length === 2 && lines.every(l => l.includes('도구·파일·명령은 쓰지 말고')) && r.starts.every(s => !s.instr), JSON.stringify([lines.map(l => l.slice(-60)), r.starts.map(s => s.instr)]));
  check('말로만: no snapshot is taken', !r.notes.some(n => /스냅샷/.test(n)), JSON.stringify(r.notes));
  check('말로만: starts its own conversation', r.reply.root === null && !!r.done.root, JSON.stringify([r.reply, r.done]));
  r = await debate({ topic: 'T-default' });
  check('no level given means 말로만', r.reply.tools === 'none' && r.starts.every(s => s.mode === 'readonly' && !s.instr), JSON.stringify(r.reply));

  // ---- 읽기 허용 ----
  n0 = said().length;
  r = await debate({ topic: 'T-read', tools: 'read', mode: 'auto' });
  lines = said().slice(n0);
  check('읽기 허용: still read-only whatever permission is sent', r.reply.tools === 'read' && r.reply.mode === 'readonly' && r.starts.every(s => s.mode === 'readonly'), JSON.stringify([r.reply, r.starts.map(s => s.mode)]));
  check('읽기 허용: the prompt tells to read and cite, not to change anything, and no longer forbids tools', lines.length === 2 && lines.every(l => l.includes('파일을 읽고') && l.includes('파일을 만들거나 고치거나 지우지 말고') && !l.includes('도구·파일·명령은 쓰지 말고')), JSON.stringify(lines.map(l => l.slice(0, 120))));
  check('읽기 허용: standing instructions apply', r.starts.every(s => s.instr === true), JSON.stringify(r.starts.map(s => s.instr)));
  check('읽기 허용: no snapshot is taken', !r.notes.some(n => /스냅샷/.test(n)), JSON.stringify(r.notes));

  // ---- 작업 허용 ----
  n0 = said().length;
  r = await debate({ topic: 'T-work', tools: 'work', mode: 'auto', style: 'coop' });
  lines = said().slice(n0);
  check('작업 허용 + 자동: both turns run with the auto permission', r.reply.mode === 'auto' && r.starts.length === 2 && r.starts.every(s => s.mode === 'auto'), JSON.stringify([r.reply, r.starts.map(s => s.mode)]));
  check('작업 허용: the prompt sets up taking turns at changing the project', lines.length === 2 && lines.every(l => l.includes('번갈아 직접 개선') && l.includes('통째로 되돌리지 말고')) && /마지막 발언이다/.test(lines[1]), JSON.stringify(lines.map(l => l.slice(0, 140))));
  check('작업 허용: a snapshot before each turn', r.notes.filter(n => /스냅샷/.test(n)).length === 2, JSON.stringify(r.notes));
  check('작업 허용: standing instructions apply', r.starts.every(s => s.instr === true), JSON.stringify(r.starts.map(s => s.instr)));
  r = await debate({ topic: 'T-work-safe', tools: 'work', mode: 'plan' });
  check('작업 허용 with any other permission falls back to 안전', r.reply.mode === 'safe' && r.starts.every(s => s.mode === 'safe'), JSON.stringify([r.reply, r.starts.map(s => s.mode)]));

  // ---- inside an existing conversation ----
  let from = events.length;
  const sent = await call('POST', '/api/send', { agent: 'claude', text: 'project hello', cwd: WORK, mode: 'readonly', resume: false });
  const first = await until(() => events.slice(from).find(e => e.ev === 'job.done' && e.d.jobId === (sent.json || {}).jobId), 20000);
  const rootId = first && first.d.sessionId;
  await sleep(600);
  r = await debate({ topic: 'T-attached', tools: 'read', first: 'codex', second: 'claude', sessionId: rootId });
  const cx = r.starts.find(s => s.agent === 'codex') || {}, cl = r.starts.find(s => s.agent === 'claude') || {};
  check('attached: the debate runs in the selected conversation', !!rootId && r.reply.root === rootId && r.done && r.done.root === rootId && cx.root === rootId && cl.root === rootId, JSON.stringify([rootId, r.reply.root, cx.root, cl.root]));
  check('attached: a model new to the conversation starts seeded with it', cx.cross === true && !cx.resumeId, JSON.stringify(cx));
  check('attached: a model already in the conversation goes on in its own session', cl.resumeId === rootId && cl.cross === false, JSON.stringify(cl));
  r = await debate({ topic: 'T-bad-session', tools: 'read', sessionId: 'no-such-session' });
  check('an unknown conversation id starts a new conversation instead', r.reply.root === null && r.starts.length === 2, JSON.stringify(r.reply));

  // ---- web look-ups in a read-level debate need no question; elsewhere they are asked as before ----
  fs.writeFileSync(path.join(ST, 'fake.json'), JSON.stringify({ delay: { claude: 3000 } }));
  from = events.length;
  let p = debate({ topic: 'T-web-read', tools: 'read' });
  let st = await until(() => events.slice(from).find(e => e.ev === 'job.start' && e.d.agent === 'claude'), 15000);
  let a = await call('POST', '/api/approval/ask', { jobId: st && st.d.jobId, tool_name: 'WebSearch', input: { query: 'x' } }, 1500);
  check('읽기 허용: a web search is allowed at once', a.status === 200 && a.json && a.json.behavior === 'allow', JSON.stringify(a));
  a = await call('POST', '/api/approval/ask', { jobId: st && st.d.jobId, tool_name: 'Bash', input: { command: 'dir' } }, 1500);
  check('읽기 허용: a command is refused at once (the turn is read-only)', a.status === 200 && a.json && a.json.behavior === 'deny', JSON.stringify(a));
  a = await call('POST', '/api/approval/ask', { jobId: st && st.d.jobId, tool_name: 'mcp__other__do_something', input: { query: 'x' } }, 1500);
  check('읽기 허용: anything else is still asked (the request waits for an answer)', a.status === 0 && a.error === 'timeout', JSON.stringify(a));
  for (const c of ((await call('GET', '/api/approval/list')).json || {}).pending || []) await call('POST', '/api/approval/decide', { id: c.id, allow: false });
  await p;
  from = events.length;
  p = debate({ topic: 'T-web-none', tools: 'none' });
  st = await until(() => events.slice(from).find(e => e.ev === 'job.start' && e.d.agent === 'claude'), 15000);
  a = await call('POST', '/api/approval/ask', { jobId: st && st.d.jobId, tool_name: 'WebSearch', input: { query: 'x' } }, 1500);
  check('말로만: a web search is not waved through', a.status === 0 && a.error === 'timeout', JSON.stringify(a));
  for (const c of ((await call('GET', '/api/approval/list')).json || {}).pending || []) await call('POST', '/api/approval/decide', { id: c.id, allow: false });
  await p;

  try { server.kill(); } catch (e) { /* gone */ }
  await sleep(400);
  try { fs.rmSync(ST, { recursive: true, force: true }); } catch (e) { /* leave it to the temp folder */ }
  console.log(out.join('\n'));
  console.log(failed ? `\n${failed} FAILED of ${out.length}` : `\nall ${out.length} checks passed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('harness error', e); process.exit(2); });
