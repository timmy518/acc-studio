'use strict';
// Makes the screenshots of the documentation (docs/images/*.png) and their table (docs/images/catalog.md) from scratch:
// a demo server with fake CLIs in a temporary folder on port 47881, demo conversations and records, a headless Edge driven over
// CDP, then everything is stopped again. No model is called and nothing of this PC's own records is read.
//   node scripts/docs-shots/capture.js                 every shot
//   node scripts/docs-shots/capture.js --only a,b      only these shots (names from shots.js; a trailing * matches a prefix)
//   node scripts/docs-shots/capture.js --keep          leave the demo server running at the end (stop it with Ctrl+C)
// See README.md beside this file.
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');
const { REQ, scenarios, writeProject } = require('./world');
const { launch } = require('./cdp');
const SHOTS = require('./shots');

const PORT = 47881;
const REPO = path.resolve(__dirname, '..', '..');
const OUT = path.join(REPO, 'docs', 'images');
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const argv = process.argv.slice(2);
const opt = n => { const i = argv.indexOf(n); return i >= 0 ? (argv[i + 1] || '') : null; };
const ONLY = (opt('--only') || '').split(',').map(s => s.trim()).filter(Boolean);
const KEEP = argv.includes('--keep');
const REUSE = argv.includes('--reuse');
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const dbg = (...a) => { if (process.env.DOCS_SHOTS_DEBUG) log('   ·', ...a); };

// ---------- the demo drive ----------
// The demo lives on a substituted drive letter (subst), so paths in the pictures read W:\shop-cart and never the account folder.
const ROOT = path.join(os.tmpdir(), 'agentchat-docs-shots');
function substList() { const r = spawnSync('subst', [], { encoding: 'utf8' }); return String(r.stdout || ''); }
function pickDrive() {
  const list = substList();
  for (const l of 'WVUTSRQP') {
    const mine = new RegExp('^' + l + ':\\\\: => ' + ROOT.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'), 'im').test(list);
    if (mine) { spawnSync('subst', [l + ':', '/d']); }
    if (!fs.existsSync(l + ':\\')) return l + ':';
  }
  throw Error('no free drive letter for the demo (W: to P: are all in use)');
}
let DRIVE = null;
function setupDrive() {
  try { fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch (e) { /* left over and locked */ }
  fs.mkdirSync(ROOT, { recursive: true });
  DRIVE = pickDrive();
  const r = spawnSync('subst', [DRIVE, ROOT], { encoding: 'utf8' });
  if (r.status !== 0 || !fs.existsSync(DRIVE + '\\')) throw Error('subst failed: ' + (r.stdout || '') + (r.stderr || ''));
  return DRIVE;
}
function teardownDrive() { if (DRIVE) spawnSync('subst', [DRIVE, '/d']); DRIVE = null; }

// ---------- the demo server ----------
let server = null, serverLog = null;
function demoEnv(st, project) {
  const keep = ['SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'PATH', 'Path', 'PATHEXT', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'ProgramData',
    'CommonProgramFiles', 'CommonProgramFiles(x86)', 'CommonProgramW6432', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS', 'PSModulePath'];
  const env = {};
  for (const k of keep) if (process.env[k] !== undefined) env[k] = process.env[k];
  const home = path.join(st, 'home'), tmp = path.join(st, 'tmp');
  for (const d of [home, tmp, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(d, { recursive: true });
  Object.assign(env, {
    USERPROFILE: home, HOME: home, HOMEDRIVE: DRIVE, HOMEPATH: home.slice(2), APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    TEMP: tmp, TMP: tmp,
    GIT_AUTHOR_NAME: 'demo', GIT_AUTHOR_EMAIL: 'demo@example.com', GIT_COMMITTER_NAME: 'demo', GIT_COMMITTER_EMAIL: 'demo@example.com', GIT_CONFIG_NOSYSTEM: '1',
    CLAUDE_BIN: path.join(st, 'bin', 'claude.cjs'), CODEX_BIN: path.join(st, 'bin', 'codex.cjs'), AGY_BIN: path.join(st, 'bin', 'antigravity.cjs'),
    AGENT_CHAT_CLI_RUNNER: process.execPath, AGENTS_HANDOFF_LOG: path.join(st, 'handoff.jsonl'), AGENTS_STATE_DIR: path.join(st, 'state'),
    LIVE_VIEW_TOKEN_DIR: path.join(st, 'token'), LIVE_VIEW_TOKEN: 'demo-password-1234', AGENTS_DEFAULT_CWD: project, AGY_PRINT: '1',
    LIVE_VIEW_PROXY: '1', // a request carrying X-Forwarded-For counts as another device: the login shot uses it
    CLAUDE_PROBE_START_MS: '600000', CLAUDE_UPDATE_START_MS: '600000'
  });
  return env;
}
function writeDemoFiles(st, project) {
  for (const d of ['bin', 'state', 'token']) fs.mkdirSync(path.join(st, d), { recursive: true });
  fs.copyFileSync(path.join(__dirname, 'demo-cli.js'), path.join(st, 'bin', 'demo-cli.js'));
  for (const a of ['claude', 'codex', 'antigravity']) fs.writeFileSync(path.join(st, 'bin', a + '.cjs'), `#!/usr/bin/env node\nprocess.argv.splice(2, 0, ${JSON.stringify(a)});\nrequire('./demo-cli.js');\n`);
  fs.writeFileSync(path.join(st, 'handoff.jsonl'), '');
  fs.writeFileSync(path.join(st, 'scenarios.json'), JSON.stringify(scenarios(project), null, 1));
  const now = Date.now(), iso = ms => new Date(now + ms).toISOString(), at = new Date(now).toISOString();
  // 4: the live shots keep four Claude turns waiting at once. codexAllow: one 「항상 허용」 entry for the Codex approvals panel
  // (the demo's fake Codex runs in exec mode and cannot ask for one through a card).
  fs.writeFileSync(path.join(st, 'state', 'webchat-sessions.json'), JSON.stringify({ byFolder: {}, settings: { autoName: false, snapshots: true, codexRunner: 'exec', parallel: 4,
    codexAllow: { 'DEMO-PC': { 'computer-use:msedge': { label: 'Computer Use · Microsoft Edge', at: iso(-26 * 3600e3) } } } } }));
  fs.writeFileSync(path.join(st, 'state', 'usage-limits.json'), JSON.stringify({
    claude: { at, windows: { five_hour: { pct: 42, resetsAt: iso(2.5 * 3600e3), status: 'allowed', at }, seven_day: { pct: 18, resetsAt: iso(4 * 86400e3), status: 'allowed', at } }, status: 'allowed', source: '이 창의 Claude 턴' },
    codex: { at, windows: { five_hour: { pct: 12, resetsAt: iso(3.2 * 3600e3), at }, seven_day: { pct: 35, resetsAt: iso(2 * 86400e3), at } }, source: 'Codex 세션 파일', plan: 'plus' },
    antigravity: { at, windows: { five_hour: { pct: 5, resetsAt: iso(1.5 * 3600e3), at }, seven_day: { pct: 21, resetsAt: iso(5 * 86400e3), at } }, source: 'agy /usage (남은 비율을 사용률로 환산)' }
  }, null, 1));
  // Claude's plan usage as the Claude CLI leaves it in its own state file (the window reads it instead of asking the CLI)
  fs.mkdirSync(path.join(st, 'home'), { recursive: true });
  fs.writeFileSync(path.join(st, 'home', '.claude.json'), JSON.stringify({ cachedUsageUtilization: { fetchedAtMs: now, accountUuid: 'demo', utilization: { five_hour: { utilization: 42, resets_at: iso(2.5 * 3600e3) }, seven_day: { utilization: 18, resets_at: iso(4 * 86400e3) } } } }));
  // the Codex model list the window offers, as Codex keeps it in its own folder (invented names)
  fs.mkdirSync(path.join(st, 'home', '.codex'), { recursive: true });
  fs.writeFileSync(path.join(st, 'home', '.codex', 'models_cache.json'), JSON.stringify({ models: [
    { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol', default_reasoning_level: 'high', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }, { effort: 'xhigh' }], visibility: 'list' },
    { slug: 'gpt-6-luna', display_name: 'GPT-6-Luna', default_reasoning_level: 'medium', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }], visibility: 'list' }
  ] }));
  writeProject(project);
  const g = (...a) => spawnSync('git', a, { cwd: project, env: demoEnv(st, project), encoding: 'utf8' });
  g('init', '-q', '-b', 'main'); g('add', '-A'); g('commit', '-q', '-m', '처음 올림');
  fs.mkdirSync(path.join(DRIVE + '\\', 'shop-docs'), { recursive: true });
  fs.writeFileSync(path.join(DRIVE + '\\', 'shop-docs', 'README.md'), '# shop 문서\n');
}
async function startServer(st, project) {
  serverLog = fs.openSync(path.join(st, 'server.log'), 'a');
  server = spawn(process.execPath, [path.join(__dirname, 'demo-server.js'), String(PORT)], { cwd: st, env: demoEnv(st, project), stdio: ['ignore', serverLog, serverLog], windowsHide: true });
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch(BASE + '/api/meta'); if (r.ok) { const m = await r.json(); if (m.bins && path.resolve(m.bins.claude) === path.join(st, 'bin', 'claude.cjs')) return m; throw Error('port 47881 answers, but not as this demo server'); } } catch (e) { if (/not as this demo/.test(e.message)) throw e; }
    await sleep(250);
  }
  throw Error('the demo server did not start; see ' + path.join(st, 'server.log'));
}
function stopServer() {
  if (server && server.pid) spawnSync('taskkill', ['/PID', String(server.pid), '/T', '/F'], { stdio: 'ignore' });
  server = null;
  if (serverLog) { try { fs.closeSync(serverLog); } catch (e) { /* closed */ } serverLog = null; }
}
function portBusy() { return new Promise(res => { const s = http.get({ host: '127.0.0.1', port: PORT, path: '/', timeout: 800 }, r => { r.resume(); res(true); }); s.on('error', () => res(false)); s.on('timeout', () => { s.destroy(); res(true); }); }); }

// ---------- talking to the demo server ----------
const post = (p, b) => fetch(BASE + p, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Agent-Chat': '1' }, body: JSON.stringify(b || {}) }).then(r => r.json()).catch(e => ({ error: e.message }));
const getJ = p => fetch(BASE + p).then(r => r.json());
const events = [];
let sse = null;
function listen() {
  sse = http.get({ host: '127.0.0.1', port: PORT, path: '/api/events' }, res => {
    let buf = ''; res.on('error', () => {});
    res.on('data', d => { buf += d.toString('utf8'); let i; while ((i = buf.indexOf('\n\n')) >= 0) { const part = buf.slice(0, i); buf = buf.slice(i + 2); const ev = (part.match(/^event: (.*)$/m) || [])[1], data = (part.match(/^data: (.*)$/m) || [])[1]; if (ev && data) { try { events.push({ ev, d: JSON.parse(data) }); } catch (e) { /* skip */ } } } });
  }).on('error', () => {});
}
const doneOf = id => events.find(x => x.ev === 'job.done' && x.d.jobId === id);
async function waitDone(ids, ms = 60000) { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (ids.every(doneOf)) { await sleep(900); return true; } await sleep(150); } log('  ! a job did not finish in time:', ids.filter(id => !doneOf(id)).join(' ')); return false; }
async function waitIdle(ms = 60000) { // every job the server started has ended (an automatic review starts one by itself)
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { await sleep(1200); if (events.filter(x => x.ev === 'job.start').every(x => doneOf(x.d.jobId))) return true; }
  log('  ! jobs still running'); return false;
}
async function send(agent, text, o = {}) {
  const r = await post('/api/send', { agent, text, cwd: o.cwd || PROJECT, mode: o.mode || 'safe', resume: o.resume !== false, sessionId: o.sessionId, group: o.group, groupAgents: o.groupAgents, model: o.model || '', effort: o.effort || '' });
  if (!r.jobId) throw Error('send failed: ' + JSON.stringify(r).slice(0, 300));
  return r.jobId;
}
async function sendGroup(agents, text, o = {}) {
  const group = 'b' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const ids = [];
  for (const a of agents) ids.push(await send(a, text, { ...o, group, groupAgents: agents }));
  return ids;
}
const rootOfJob = id => { const d = doneOf(id); return d && (d.d.root || d.d.sessionId); };

// ---------- the demo records ----------
let PROJECT = null;
const C = {}; // conversation key -> root, filled by seed()
async function seed(st) {
  log('seed: project registration');
  const reg = await post('/api/work-versions/projects', { folder: PROJECT, name: 'shop-cart', autoPush: false });
  if (!reg.project_id) log('  ! register:', JSON.stringify(reg).slice(0, 200));
  const grp = await post('/api/projects', { op: 'upsertGroup', name: '쇼핑몰 서비스' });
  const gid = grp.id || (grp.group && grp.group.id) || ((await getJ('/api/projects')).groups || []).find(g => g.name === '쇼핑몰 서비스')?.id;
  if (gid) { await post('/api/projects', { op: 'addPath', group: gid, folder: PROJECT, role: 'main' }); await post('/api/projects', { op: 'addPath', group: gid, folder: path.join(DRIVE + '\\', 'shop-docs'), role: 'docs' }); }
  await post('/api/instructions', { scope: 'global', text: '답은 한국어로, 바꾼 파일과 확인한 방법을 마지막에 적는다.', on: true, apply: 'both' });
  await post('/api/instructions', { scope: 'folder', cwd: PROJECT, text: '금액은 원 단위 정수로 다룬다. 테스트는 npm test로 확인한다.', on: true, apply: 'both' });

  log('seed: conversation 1 (Claude, fix → coupon → review by delegation)');
  let id = await send('claude', REQ.fix, { resume: false }); await waitDone([id]); C.fix = rootOfJob(id);
  id = await send('claude', REQ.coupon, { sessionId: C.fix }); await waitDone([id]);
  id = await send('claude', REQ.review, { sessionId: C.fix }); await waitDone([id], 90000); await sleep(1500);
  await post('/api/name', { root: C.fix, name: '장바구니 합계 버그 수정' });
  await post('/api/role', { root: C.fix, name: '구현 담당', prompt: '작은 단위로 고치고 매번 테스트를 돌린다.' });

  log('seed: conversation 2 (three models at once, notes)');
  const ids = await sendGroup(['claude', 'codex', 'antigravity'], REQ.rounding, { mode: 'readonly', resume: false });
  await waitDone(ids); C.rounding = rootOfJob(ids[0]);
  const ids2 = await sendGroup(['claude', 'codex'], REQ.rounding2, { mode: 'readonly', sessionId: C.rounding });
  await waitDone(ids2);
  await post('/api/name', { root: C.rounding, name: '반올림 정책 의견 모으기' });

  log('seed: conversation 3 (Codex README, auto review by Claude)');
  id = await send('codex', REQ.readme, { mode: 'auto', resume: false }); await waitDone([id]); C.readme = rootOfJob(id);
  await post('/api/review', { root: C.readme, mode: 'claude', perm: 'readonly' });
  id = await send('codex', REQ.readme2, { mode: 'auto', sessionId: C.readme }); await waitDone([id]); await waitIdle();
  await post('/api/name', { root: C.readme, name: 'README 설치 안내' });

  log('seed: conversation 4 (Antigravity)');
  id = await send('antigravity', REQ.outdated, { resume: false }); await waitDone([id]); C.outdated = rootOfJob(id);
  await post('/api/name', { root: C.outdated, name: '의존성 점검' });

  log('seed: conversation 5 (a failed Codex turn)');
  id = await send('codex', REQ.deploy, { mode: 'auto', resume: false }); await waitDone([id]); C.deploy = rootOfJob(id);
  if (C.deploy) await post('/api/name', { root: C.deploy, name: '스테이징 배포' });

  log('seed: conversation 6 (pinned) and 7 (hidden)');
  id = await send('claude', REQ.csv, { resume: false }); await waitDone([id]); C.csv = rootOfJob(id);
  await post('/api/name', { root: C.csv, name: 'CSV 내보내기 초안' }); await post('/api/flag', { root: C.csv, pinned: true });
  id = await send('claude', REQ.old, { resume: false, mode: 'readonly' }); await waitDone([id]); C.old = rootOfJob(id);
  await post('/api/name', { root: C.old, name: '예전 실험 메모' }); await post('/api/flag', { root: C.old, hidden: true });

  log('seed: conversation 8 (a folder that is not a registered project, a long command output)');
  id = await send('claude', REQ.changelog, { resume: false, mode: 'auto', cwd: path.join(DRIVE + '\\', 'shop-docs') }); await waitDone([id]); C.docs = rootOfJob(id);
  if (C.docs) await post('/api/name', { root: C.docs, name: '변경 기록 정리' });
  id = await send('claude', REQ.changelog2, { mode: 'auto', sessionId: C.docs, cwd: path.join(DRIVE + '\\', 'shop-docs') }); await waitDone([id]);

  log('seed: schedules, team, automatic review');
  await post('/api/schedule', { op: 'save', schedule: { kind: 'prompt', name: '아침 테스트 점검', time: '09:00', days: [1, 2, 3, 4, 5], agent: 'claude', mode: 'readonly', conv: 'new', cwd: PROJECT, text: 'npm test를 돌리고 실패한 테스트가 있으면 원인을 요약해 줘.' } });
  await post('/api/schedule', { op: 'save', schedule: { kind: 'digest', name: '일일 다이제스트', time: '22:00', days: [], enabled: true } });
  await post('/api/team', { op: 'save', team: { name: '구현과 검토', flow: 'pipeline', merge: true, members: [{ root: C.fix, role: { name: '구현', prompt: '요청을 구현한다' } }, { root: C.readme, role: { name: '검토', prompt: '바뀐 부분을 검토한다' } }] } });
  log('seed: done', JSON.stringify(C));
  fs.writeFileSync(path.join(st, 'roots.json'), JSON.stringify({ drive: DRIVE, project: PROJECT, C }));
}

// The turns that are still at work when the live shots are taken (a running card, approval cards).
const live = { started: false, ids: [] };
async function startLive(st) {
  if (live.started) return; live.started = true;
  try { fs.unlinkSync(path.join(st, 'release-running')); } catch (e) { /* not there */ }
  log('live: starting turns that wait (running card, approval cards)');
  live.ids.push(await send('claude', REQ.running, { sessionId: C.fix }));
  live.ids.push(await send('claude', REQ.coverage, { resume: false }));
  await sleep(1500);
  live.ids.push(await send('claude', REQ.setting, { resume: false }));
  live.ids.push(await send('claude', REQ.merge, { resume: false }));
  await sleep(4000);
}
async function stopLive(st) {
  if (!live.started) return;
  fs.writeFileSync(path.join(st, 'release-running'), '');
  for (const a of ((await getJ('/api/approval/list')).pending || [])) await post('/api/approval/decide', { id: a.id, allow: false });
  await waitDone(live.ids, 20000);
}

// The shots of the hashed-password login (security.md) need a server that started with login-auth.json present: the server is
// restarted once, after every other shot, with a demo password stored as a scrypt hash (and a recovery code issued).
let hashMode = false;
async function switchToHash(st) {
  if (hashMode) return;
  if (REUSE) throw Error('the hashed-password shots need a full run (not --reuse)');
  log('server: restarting with a hashed password (login-auth.json)');
  await stopLive(st).catch(() => {});
  try { if (sse) sse.destroy(); } catch (e) { /* closed */ }
  stopServer();
  for (let i = 0; i < 40 && await portBusy(); i++) await sleep(250);
  const auth = require(path.join(REPO, 'src', 'auth', 'login-auth.js'));
  auth.setPassword(path.join(st, 'state'), 'demo-pass-5678');
  auth.rotateRecoveryCode(path.join(st, 'state'));
  await startServer(st, PROJECT);
  listen(); await sleep(400);
  hashMode = true;
}

// ---------- shooting ----------
function resolveUrl(u) { return BASE + String(u).replace(/@([a-z]+)/g, (m, k) => encodeURIComponent(C[k] || '')); }
const OVERLAY = `(marks) => {
  document.getElementById('__docmarks')?.remove();
  const box = document.createElement('div'); box.id = '__docmarks';
  box.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647';
  const missing = [];
  for (const m of marks) {
    // sel 'a|b' = one box around the first visible match of each
    const els = typeof m.sel === 'string' ? m.sel.split('|').map(s => [...document.querySelectorAll(s)].find(e => e.getClientRects().length)).filter(Boolean) : [];
    if (!els.length && !m.rect) { missing.push(m.sel); continue; }
    let r = m.rect;
    if (!r) { const bs = els.map(e => e.getBoundingClientRect()); const left = Math.min(...bs.map(b => b.left)), top = Math.min(...bs.map(b => b.top)); r = { left, top, width: Math.max(...bs.map(b => b.right)) - left, height: Math.max(...bs.map(b => b.bottom)) - top }; }
    const inset = m.inset ?? 2;
    const x = r.left + inset, y = r.top + inset, w = r.width - inset * 2, h = r.height - inset * 2;
    if (m.box !== false) { const b = document.createElement('div'); b.style.cssText = 'position:absolute;border:2.5px solid #e5484d;border-radius:7px;box-shadow:0 0 0 1px rgba(255,255,255,.85)'; Object.assign(b.style, { left: x + 'px', top: y + 'px', width: w + 'px', height: h + 'px' }); box.appendChild(b); }
    const n = document.createElement('div'); n.textContent = String(m.n);
    const S = m.size || 26, H = S / 2; // a smaller badge (size) fits a tight gap
    n.style.cssText = 'position:absolute;border-radius:50%;background:#e5484d;color:#fff;font-weight:700;font-family:"Segoe UI",sans-serif;text-align:center;box-shadow:0 0 0 2px #fff,0 2px 6px rgba(0,0,0,.35)';
    Object.assign(n.style, { width: S + 'px', height: S + 'px', fontSize: Math.round(S * 0.58) + 'px', lineHeight: S + 'px' });
    const pos = m.pos || 'tl', d = m.off ?? 4;
    let cx = pos.includes('r') ? x + w - S - d : pos === 'c' ? x + w / 2 - H : x + d;
    let cy = pos.includes('b') ? y + h - S - d : pos === 'c' ? y + h / 2 - H : y + d;
    if (pos === 'out-l') { cx = x - S - d; cy = y + h / 2 - H; }
    if (pos === 'out-t') { cx = x + d; cy = y - S - 4; }
    if (pos === 'out-tr') { cx = x + w - S - d; cy = y - S - 4; }
    if (pos === 'out-r') { cx = x + w + 4; cy = y + h / 2 - H; }
    if (pos === 'out-b') { cx = x + d; cy = y + h + 4; }
    if (pos === 'out-bc') { cx = x + w / 2 - H; cy = y + h + 2; }
    cx += m.dx || 0; cy += m.dy || 0;
    n.style.left = Math.max(2, Math.min(innerWidth - S - 2, cx)) + 'px'; n.style.top = Math.max(2, Math.min(innerHeight - S - 2, cy)) + 'px';
    box.appendChild(n);
  }
  document.body.appendChild(box);
  return missing;
}`;
async function runPrep(page, steps) {
  for (const s of steps || []) {
    if (s.click) {
      const ok = await page.evaluate(`(() => { const el = [...document.querySelectorAll(${JSON.stringify(s.click)})].filter(e => e.getClientRects().length)${s.text ? `.find(e => e.textContent.includes(${JSON.stringify(s.text)}))` : '[0]'}; if (!el) return false; el.scrollIntoView({ block: 'nearest' }); el.click(); return true; })()`);
      if (!ok && !s.optional) log('  ! prep click found nothing:', s.click, s.text || '');
    } else if (s.eval) { const r = await page.evaluate(s.eval); if (r !== undefined) dbg('eval →', String(r).slice(0, 600)); }
    else if (s.post) await post(s.post, s.body || {});
    else if (s.files) { // put files into an <input type=file> as if they were picked
      const doc = await page.send('DOM.getDocument', { depth: 0 });
      const q = await page.send('DOM.querySelector', { nodeId: doc.result.root.nodeId, selector: s.files.sel });
      await page.send('DOM.setFileInputFiles', { nodeId: q.result.nodeId, files: s.files.paths.map(p => p.replace('@project', PROJECT)) });
    }
    else if (s.send) await send(s.send.agent, s.send.text, { sessionId: s.send.conv ? C[s.send.conv] : undefined, resume: !!s.send.conv, mode: s.send.mode || 'safe' });
    else if (s.waitFor) {
      const t0 = Date.now(); let ok = false;
      while (Date.now() - t0 < (s.ms || 8000)) { ok = await page.evaluate(`!!([...document.querySelectorAll(${JSON.stringify(s.waitFor)})].find(e => e.getClientRects().length${s.text ? ` && e.textContent.includes(${JSON.stringify(s.text)})` : ''}))`); if (ok) break; await sleep(150); }
      if (!ok && !s.optional) log('  ! prep waitFor timed out:', s.waitFor, s.text || '');
    } else if (s.scroll) {
      // scroll a scrolling box inside the page (scrolling the top-level window gives black shots in headless Edge)
      await page.evaluate(`(() => { const sc = document.querySelector(${JSON.stringify(s.scroll)}); if (!sc) return; ${s.to === 'bottom' ? 'sc.scrollTop = sc.scrollHeight;' : s.to === 'top' ? 'sc.scrollTop = 0;' : `const el = [...sc.querySelectorAll(${JSON.stringify(s.to)})].filter(e => e.getClientRects().length)${s.text ? `.find(e => e.textContent.includes(${JSON.stringify(s.text)}))` : '[0]'}; if (el) sc.scrollTop += el.getBoundingClientRect().top - sc.getBoundingClientRect().top - ${s.offset ?? 12};`} })()`);
    } else if (s.hover || s.tap) {
      // a real mouse: buttons that only appear while the pointer is over a row need it
      const r = await page.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(s.hover || s.tap)}); if (!el) return null; const b = el.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()`);
      if (!r) log('  ! prep hover/tap found nothing:', s.hover || s.tap);
      else {
        await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: r.x, y: r.y });
        if (s.tap) { await sleep(150); await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: r.x, y: r.y, button: 'left', clickCount: 1 }); await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: r.x, y: r.y, button: 'left', clickCount: 1 }); }
      }
    }
    await sleep(s.wait ?? 350);
  }
}
async function clipOf(page, shot) {
  if (!shot.clip) return null;
  if (typeof shot.clip === 'object' && !Array.isArray(shot.clip)) return shot.clip;
  const pad = shot.pad ?? 8;
  // clip: 'a|b' (the first visible match of each), or [{ sel, text }] (the first visible match containing that text)
  const parts = Array.isArray(shot.clip) ? shot.clip.map(p => (typeof p === 'string' ? { sel: p } : p)) : shot.clip.split('|').map(sel => ({ sel, text: shot.clipText }));
  return page.evaluate(`(() => {
    const els = ${JSON.stringify(parts)}.map(p => { const all = [...document.querySelectorAll(p.sel)].filter(e => e.getClientRects().length && (!p.text || e.textContent.includes(p.text))); return p.last ? all[all.length - 1] : all[0]; }).filter(Boolean);
    if (!els.length) return null;
    let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
    for (const e of els) { const x = e.getBoundingClientRect(); l = Math.min(l, x.left); t = Math.min(t, x.top); r = Math.max(r, x.right); b = Math.max(b, x.bottom); }
    const pad = ${pad};
    l = Math.max(0, l - pad); t = Math.max(0, t - pad); r = Math.min(innerWidth, r + pad); b = Math.min(innerHeight, b + pad);
    if (r - l < 4 || b - t < 4) return null; // outside the page: the caller says so
    return { x: l, y: t, width: r - l, height: b - t };
  })()`);
}
async function shoot(page, st, shot) {
  if (shot.server === 'hash') await switchToHash(st);
  else if (shot.live) await startLive(st);
  await page.headers(shot.headers || {});
  if (shot.intercept) {
    await page.send('Fetch.enable', { patterns: Object.keys(shot.intercept).map(u => ({ urlPattern: '*' + u + '*' })) });
  } else await page.send('Fetch.disable');
  await page.view(shot.width || 1366, shot.height || 860, shot.theme || 'light');
  // every shot starts from a clean page: what an earlier shot chose (model, theme, open panel) is kept in localStorage
  await page.go(BASE + '/api/meta');
  await page.evaluate(`try { localStorage.clear(); sessionStorage.clear(); ${shot.storage ? Object.entries(shot.storage).map(([k, v]) => `localStorage.setItem(${JSON.stringify(k)}, ${JSON.stringify(v)});`).join('') : ''} } catch (e) {}`);
  dbg('open', shot.url || '/');
  await page.go(resolveUrl(shot.url || '/'));
  await sleep(shot.settle ?? 2200);
  // the text cursor blinks, and the "↓ 맨 아래로" button follows the scrolling: neither belongs in a picture
  await page.evaluate(`(() => { const st = document.createElement('style'); st.textContent = '*{caret-color:transparent !important} #jump{display:none !important}'; document.head.appendChild(st); })()`);
  dbg('prep');
  await runPrep(page, shot.prep);
  dbg('marks and clip');
  if (shot.marks && shot.marks.length) {
    const missing = await page.evaluate(`(${OVERLAY})(${JSON.stringify(shot.marks.map(m => ({ sel: m.sel, n: m.n, pos: m.pos, box: m.box, inset: m.inset, off: m.off, rect: m.rect, size: m.size, dx: m.dx, dy: m.dy })))})`);
    if (missing.length) log('  ! marks not found:', missing.join(' · '));
  }
  await sleep(250);
  const clip = await clipOf(page, shot);
  if (shot.clip && !clip) throw Error('clip element not found or outside the page: ' + JSON.stringify(shot.clip));
  dbg('clip', JSON.stringify(clip));
  const file = path.join(OUT, shot.name + '.png');
  const size = await page.shot(file, clip);
  log(`  ${shot.name}.png ${Math.round(size / 1024)} KB${size > 400 * 1024 ? '  (over 400 KB)' : ''}`);
  await page.evaluate(`document.getElementById('__docmarks')?.remove()`).catch(() => {});
  if (shot.after) await runPrep(page, shot.after);
}

// ---------- catalog.md ----------
function writeCatalog() {
  const esc = s => String(s || '').replace(/\|/g, '\\|').replace(/\n/g, '<br>');
  const lines = ['# 그림 목록 (docs/images)', '', '> `node scripts/docs-shots/capture.js`가 이 표와 그림을 함께 다시 만듭니다. 손으로 고치지 말고 `scripts/docs-shots/shots.js`를 고치세요.',
    '> 그림은 모두 가짜 CLI로 돈 시연용 서버에서 찍었습니다(가상의 프로젝트 `W:\\shop-cart`, 컴퓨터 이름 `DEMO-PC`). 실제 모델 호출이나 실제 기록은 없습니다.',
    '> 「만든 방법」 칸: **실제** = 시연 서버가 실제로 그린 화면 · **재현** = 시연 서버의 실제 경로로 띄웠지만 그 상황 자체는 흉내 낸 것 · **가로채기** = 페이지가 받는 응답 일부를 바꿔 채운 것.', '',
    '| 파일 | 화면 · 상태 | 번호별 설명 | 만든 방법 |', '|---|---|---|---|'];
  for (const s of SHOTS) {
    const marks = (s.marks || []).map(m => `**${m.n}** ${m.ko}`).join('<br>') || '(번호 없음)';
    const how = s.how || (s.intercept ? '가로채기: ' + Object.keys(s.intercept).join(', ') : '실제');
    lines.push(`| [${s.name}.png](${s.name}.png) | **${esc(s.title)}** · ${s.width || 1366}px${s.theme === 'dark' ? ' · 어두운 테마' : ''}<br>${esc(s.desc)} | ${marks} | ${esc(how)} |`);
  }
  fs.writeFileSync(path.join(OUT, 'catalog.md'), lines.join('\n') + '\n');
}

// ---------- main ----------
async function main() {
  const t0 = Date.now();
  if (argv.includes('--catalog-only')) { writeCatalog(); log('catalog.md written'); return; }
  let st;
  if (REUSE) {
    // a demo server left running by an earlier `--keep` run: shoot again without seeding (quick while editing shots.js)
    const m = await getJ('/api/meta').catch(() => null);
    const bin = m && m.bins && m.bins.claude ? String(m.bins.claude) : '';
    if (!/\\_demo\\bin\\claude\.cjs$/i.test(bin)) throw Error('--reuse: no demo server of this tool answers on port ' + PORT);
    st = path.dirname(path.dirname(bin));
    const saved = JSON.parse(fs.readFileSync(path.join(st, 'roots.json'), 'utf8'));
    PROJECT = saved.project; Object.assign(C, saved.C);
    listen(); await sleep(300);
  } else {
    if (await portBusy()) throw Error(`port ${PORT} is already in use: stop what runs there first`);
    setupDrive();
    st = path.join(DRIVE + '\\', '_demo');
    PROJECT = path.join(DRIVE + '\\', 'shop-cart');
    log('demo drive', DRIVE, '→', ROOT);
    writeDemoFiles(st, PROJECT);
    await startServer(st, PROJECT);
    listen(); await sleep(400);
    await seed(st);
  }
  fs.mkdirSync(OUT, { recursive: true });
  const want = s => !ONLY.length || ONLY.some(o => o.endsWith('*') ? s.name.startsWith(o.slice(0, -1)) : s.name === o);
  const list = SHOTS.filter(want);
  // shots that need the waiting turns go last, so the earlier ones show a quiet window
  // and the hashed-password shots come after those (the server is restarted for them)
  const rank = s => (s.server === 'hash' ? 2 : s.live ? 1 : 0);
  list.sort((a, b) => rank(a) - rank(b));
  const page = await launch();
  const handler = shot => d => {
    if (d.method !== 'Fetch.requestPaused' || !shot || !shot.intercept) return;
    const key = Object.keys(shot.intercept).find(u => d.params.request.url.includes(u));
    if (!key) return page.send('Fetch.continueRequest', { requestId: d.params.requestId });
    page.send('Fetch.fulfillRequest', { requestId: d.params.requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'application/json; charset=utf-8' }], body: Buffer.from(JSON.stringify(shot.intercept[key])).toString('base64') });
  };
  let current = null;
  page.listen(d => handler(current)(d));
  let failed = 0;
  try {
    for (const shot of list) {
      current = shot;
      log('shot', shot.name);
      try { await shoot(page, st, shot); } catch (e) { failed++; log('  ! failed:', e.message); }
    }
  } finally {
    await page.close();
    await stopLive(st).catch(() => {});
  }
  writeCatalog();
  log(`done: ${list.length - failed}/${list.length} shots in ${Math.round((Date.now() - t0) / 1000)} s`);
  if (KEEP) { log('--keep: the demo server stays at ' + BASE + ' (Ctrl+C stops it and removes the demo drive)'); await new Promise(() => {}); }
}
function cleanup() { try { if (sse) sse.destroy(); } catch (e) { /* closed */ } stopServer(); teardownDrive(); try { fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch (e) { /* locked: left in the temp folder */ } }
process.on('SIGINT', () => { cleanup(); process.exit(130); });
if (require.main === module) main().then(() => { if (REUSE) { try { sse && sse.destroy(); } catch (e) { /* closed */ } process.exit(0); } cleanup(); }, e => { console.error('error:', e.stack || e.message); if (!REUSE) cleanup(); process.exitCode = 1; setTimeout(() => process.exit(1), 300); });
module.exports = { BASE, C, PORT };
