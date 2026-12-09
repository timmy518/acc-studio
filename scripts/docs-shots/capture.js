'use strict';
// Makes the screenshots of the documentation and their tables from scratch, in Korean and English: docs/images/<lang>/<theme>/
// <name>.png and docs/images/<lang>/catalog.md. Every shot is taken in the dark theme; the shots marked themes: ['light', 'dark']
// in shots.js (the ones used where the docs explain the theme) are taken in light too. For each language: a demo server with fake
// CLIs in a temporary folder on port 47881, in that language, with demo conversations and records written in it; a headless Edge
// driven over CDP takes every shot (a marked one twice, light then dark, without preparing the page again); then everything is
// stopped. No model is called and nothing of this PC's own records is read.
//   node scripts/docs-shots/capture.js                 every shot, both languages (dark; light too for marked shots)
//   node scripts/docs-shots/capture.js --lang en       one language (ko | en | all, default all)
//   node scripts/docs-shots/capture.js --only a,b      only these shots (names from shots.js; a trailing * matches a prefix)
//   node scripts/docs-shots/capture.js --keep          leave the demo server running at the end (the last language's; Ctrl+C stops it)
//   node scripts/docs-shots/capture.js --reuse --only a  shoot again on a server left by --keep (its language), without seeding
//   node scripts/docs-shots/capture.js --catalog-only  rewrite the catalogs only (after editing shots.js or shots.en.js)
//   node scripts/docs-shots/capture.js --both-themes --only a  take these shots in light and dark whatever their marking (ad hoc:
//                                                      a light picture of an unmarked shot is unused, and docs:check reports it)
// See README.md beside this file.
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http'), crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { world } = require('./world');
const { launch } = require('./cdp');
const forLang = require('./ui');
const shotList = require('./shots');
const { shotThemes } = require('../docs/lib');

const PORT = 47881;
const REPO = path.resolve(__dirname, '..', '..');
const IMAGES = path.join(REPO, 'docs', 'images');
const BASE = `http://127.0.0.1:${PORT}`;
const THEMES = ['light', 'dark'];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const argv = process.argv.slice(2);
const opt = n => { const i = argv.indexOf(n); return i >= 0 ? (argv[i + 1] || '') : null; };
const ONLY = (opt('--only') || '').split(',').map(s => s.trim()).filter(Boolean);
const KEEP = argv.includes('--keep');
const REUSE = argv.includes('--reuse');
const BOTH = argv.includes('--both-themes');
// the themes a shot is taken in: dark, and light first when the shot is marked (or --both-themes)
const themesOf = shot => (BOTH ? THEMES.slice() : shotThemes(shot));
const LANG_ARG = opt('--lang');
const LANGS = (() => {
  const v = String(LANG_ARG || 'all').toLowerCase();
  if (v === 'all') return ['ko', 'en'];
  if (v === 'ko' || v === 'en') return [v];
  throw Error('--lang takes ko, en or all');
})();
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const dbg = (...a) => { if (process.env.DOCS_SHOTS_DEBUG) log('   ·', ...a); };

// ---------- the language of the current run ----------
let LANG = 'ko', W = null, U = null, SHOTS = [];
function useLang(lang) {
  LANG = lang; W = world(lang); U = forLang(lang);
  SHOTS = shotList({ lang, D: { ...W.D, REQ: W.REQ }, ui: U.ui, uiRe: U.uiRe });
}
const outDir = (lang, theme) => path.join(IMAGES, lang, theme);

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
    CLAUDE_PROBE_START_MS: '600000', CLAUDE_UPDATE_START_MS: '600000',
    AGENTCHAT_LANG: LANG // the window's language (settings.lang below says the same; this one reaches the backup worker too)
  });
  return env;
}
function writeDemoFiles(st, project) {
  for (const d of ['bin', 'state', 'token']) fs.mkdirSync(path.join(st, d), { recursive: true });
  fs.copyFileSync(path.join(__dirname, 'demo-cli.js'), path.join(st, 'bin', 'demo-cli.js'));
  for (const a of ['claude', 'codex', 'antigravity']) fs.writeFileSync(path.join(st, 'bin', a + '.cjs'), `#!/usr/bin/env node\nprocess.argv.splice(2, 0, ${JSON.stringify(a)});\nrequire('./demo-cli.js');\n`);
  fs.writeFileSync(path.join(st, 'handoff.jsonl'), '');
  fs.writeFileSync(path.join(st, 'scenarios.json'), JSON.stringify({ lang: LANG, fallback: W.fallbacks, list: W.scenarios(project) }, null, 1));
  const now = Date.now(), iso = ms => new Date(now + ms).toISOString(), at = new Date(now).toISOString();
  // 4: the live shots keep four Claude turns waiting at once. codexAllow: one 「항상 허용」 entry for the Codex approvals panel
  // (the demo's fake Codex runs in exec mode and cannot ask for one through a card). lang: the window's language (⚙ 🌐).
  fs.writeFileSync(path.join(st, 'state', 'webchat-sessions.json'), JSON.stringify({ byFolder: {}, settings: { autoName: false, snapshots: true, codexRunner: 'exec', parallel: 4, lang: LANG,
    codexAllow: { 'DEMO-PC': { 'computer-use:msedge': { label: 'Computer Use · Microsoft Edge', at: iso(-26 * 3600e3) } } } } }));
  // the sources are written in Korean, as the server itself writes them (live-view.js); the page shows them in its language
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
  W.writeProject(project);
  const g = (...a) => spawnSync('git', a, { cwd: project, env: demoEnv(st, project), encoding: 'utf8' });
  g('init', '-q', '-b', 'main'); g('add', '-A'); g('commit', '-q', '-m', W.D.commit);
  fs.mkdirSync(path.join(DRIVE + '\\', 'shop-docs'), { recursive: true });
  fs.writeFileSync(path.join(DRIVE + '\\', 'shop-docs', 'README.md'), W.D.docsReadme);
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
  const { REQ, D } = W, N = D.names;
  log('seed: project registration');
  const reg = await post('/api/work-versions/projects', { folder: PROJECT, name: 'shop-cart', autoPush: false });
  if (!reg.project_id) log('  ! register:', JSON.stringify(reg).slice(0, 200));
  const grp = await post('/api/projects', { op: 'upsertGroup', name: D.group });
  const gid = grp.id || (grp.group && grp.group.id) || ((await getJ('/api/projects')).groups || []).find(g => g.name === D.group)?.id;
  if (gid) { await post('/api/projects', { op: 'addPath', group: gid, folder: PROJECT, role: 'main' }); await post('/api/projects', { op: 'addPath', group: gid, folder: path.join(DRIVE + '\\', 'shop-docs'), role: 'docs' }); }
  await post('/api/instructions', { scope: 'global', text: D.global, on: true, apply: 'both' });
  await post('/api/instructions', { scope: 'folder', cwd: PROJECT, text: D.folderInstr, on: true, apply: 'both' });

  log('seed: conversation 1 (Claude, fix → coupon → review by delegation)');
  let id = await send('claude', REQ.fix, { resume: false }); await waitDone([id]); C.fix = rootOfJob(id);
  id = await send('claude', REQ.coupon, { sessionId: C.fix }); await waitDone([id]);
  id = await send('claude', REQ.review, { sessionId: C.fix }); await waitDone([id], 90000); await sleep(1500);
  await post('/api/name', { root: C.fix, name: N.fix });
  await post('/api/role', { root: C.fix, name: D.role.name, prompt: D.role.prompt });

  log('seed: conversation 2 (three models at once, notes)');
  const ids = await sendGroup(['claude', 'codex', 'antigravity'], REQ.rounding, { mode: 'readonly', resume: false });
  await waitDone(ids); C.rounding = rootOfJob(ids[0]);
  const ids2 = await sendGroup(['claude', 'codex'], REQ.rounding2, { mode: 'readonly', sessionId: C.rounding });
  await waitDone(ids2);
  await post('/api/name', { root: C.rounding, name: N.rounding });

  log('seed: conversation 3 (Codex README, auto review by Claude)');
  id = await send('codex', REQ.readme, { mode: 'auto', resume: false }); await waitDone([id]); C.readme = rootOfJob(id);
  await post('/api/review', { root: C.readme, mode: 'claude', perm: 'readonly' });
  id = await send('codex', REQ.readme2, { mode: 'auto', sessionId: C.readme }); await waitDone([id]); await waitIdle();
  await post('/api/name', { root: C.readme, name: N.readme });

  log('seed: conversation 4 (Antigravity)');
  id = await send('antigravity', REQ.outdated, { resume: false }); await waitDone([id]); C.outdated = rootOfJob(id);
  await post('/api/name', { root: C.outdated, name: N.outdated });

  log('seed: conversation 5 (a failed Codex turn)');
  id = await send('codex', REQ.deploy, { mode: 'auto', resume: false }); await waitDone([id]); C.deploy = rootOfJob(id);
  if (C.deploy) await post('/api/name', { root: C.deploy, name: N.deploy });

  log('seed: conversation 6 (pinned) and 7 (hidden)');
  id = await send('claude', REQ.csv, { resume: false }); await waitDone([id]); C.csv = rootOfJob(id);
  await post('/api/name', { root: C.csv, name: N.csv }); await post('/api/flag', { root: C.csv, pinned: true });
  id = await send('claude', REQ.old, { resume: false, mode: 'readonly' }); await waitDone([id]); C.old = rootOfJob(id);
  await post('/api/name', { root: C.old, name: N.old }); await post('/api/flag', { root: C.old, hidden: true });

  log('seed: conversation 8 (a folder that is not a registered project, a long command output)');
  id = await send('claude', REQ.changelog, { resume: false, mode: 'auto', cwd: path.join(DRIVE + '\\', 'shop-docs') }); await waitDone([id]); C.docs = rootOfJob(id);
  if (C.docs) await post('/api/name', { root: C.docs, name: N.docs });
  id = await send('claude', REQ.changelog2, { mode: 'auto', sessionId: C.docs, cwd: path.join(DRIVE + '\\', 'shop-docs') }); await waitDone([id]);

  log('seed: schedules, team, automatic review');
  await post('/api/schedule', { op: 'save', schedule: { kind: 'prompt', name: D.schedule.name, time: '09:00', days: [1, 2, 3, 4, 5], agent: 'claude', mode: 'readonly', conv: 'new', cwd: PROJECT, text: D.schedule.text } });
  await post('/api/schedule', { op: 'save', schedule: { kind: 'digest', name: D.digest, time: '22:00', days: [], enabled: true } });
  await post('/api/team', { op: 'save', team: { name: D.team.name, flow: 'pipeline', merge: true, members: [{ root: C.fix, role: { name: D.team.a.name, prompt: D.team.a.prompt } }, { root: C.readme, role: { name: D.team.b.name, prompt: D.team.b.prompt } }] } });
  log('seed: done', JSON.stringify(C));
  fs.writeFileSync(path.join(st, 'roots.json'), JSON.stringify({ lang: LANG, drive: DRIVE, project: PROJECT, C }));
}

// The turns that are still at work when the live shots are taken (a running card, approval cards).
let live = { started: false, ids: [] };
async function startLive(st) {
  if (live.started) return; live.started = true;
  try { fs.unlinkSync(path.join(st, 'release-running')); } catch (e) { /* not there */ }
  log('live: starting turns that wait (running card, approval cards)');
  live.ids.push(await send('claude', W.REQ.running, { sessionId: C.fix }));
  live.ids.push(await send('claude', W.REQ.coverage, { resume: false }));
  await sleep(1500);
  live.ids.push(await send('claude', W.REQ.setting, { resume: false }));
  live.ids.push(await send('claude', W.REQ.merge, { resume: false }));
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

// ---------- helper sessions (the sessions Codex starts by itself inside a conversation) ----------
// The server lists them from Codex's own rollout files (<home>\.codex\sessions\**\rollout-*.jsonl, codex-child-sessions.js): a
// file whose first line is session_meta with source.subagent.thread_spawn = { parent_thread_id, agent_path } is a helper of the
// session parent_thread_id, and its later lines are the work log. The helper shots write such files for the Codex session of a
// demo conversation just before they are taken ({ helpers: 'readme' }) and remove them afterwards ({ helpers: null }), so that no
// other picture shows them. The names and texts are the run language's (world.js D.helpers).
let STATE = null; // the demo state folder of the current run (W:\_demo)
let helperFiles = [];
function writeHelpers(key) {
  removeHelpers();
  const parent = C[key], H = W.D.helpers;
  if (!parent || !STATE) { log('  ! helpers: no conversation', key); return; }
  const dir = path.join(STATE, 'home', '.codex', 'sessions', '2026', '12', '10');
  fs.mkdirSync(dir, { recursive: true });
  let t = Date.now() - 40 * 60e3;
  const ts = () => new Date(t += 23000).toISOString();
  const meta = (id, from, name) => ({ type: 'session_meta', timestamp: ts(), payload: { id, cwd: PROJECT, originator: 'codex_cli', parent_thread_id: from, source: { subagent: { thread_spawn: { parent_thread_id: from, agent_path: '/root/' + name } } } } });
  const ev = (type, extra) => ({ type: 'event_msg', timestamp: ts(), payload: { type, ...extra } });
  const say = (text, phase = 'commentary') => ({ type: 'response_item', timestamp: ts(), payload: { type: 'message', role: 'assistant', phase, content: [{ type: 'output_text', text }] } });
  const cmd = (exit, parsed) => ev('item_completed', { item: { type: 'CommandExecution', exit_code: exit, parsed_cmd: parsed } });
  const call = name => ({ type: 'response_item', timestamp: ts(), payload: { type: 'function_call', name } });
  const msg = (kind, text) => ({ type: 'response_item', timestamp: ts(), payload: { type: 'agent_message', content: [{ type: 'input_text', text: `Message Type: ${kind}\nFrom: /root\nPayload:\n${text}` }] } });
  const a = crypto.randomUUID(), b = crypto.randomUUID(), c = crypto.randomUUID();
  const files = [
    [c, [meta(c, parent, H.c.name), ev('task_started'), msg('NEW_TASK', H.c.task), say(H.c.say), cmd(0, [{ type: 'unknown', name: 'npm install' }]), cmd(0, [{ type: 'unknown', name: 'npm test' }]),
      ev('item_completed', { item: { type: 'FileChange', status: 'completed', changes: { 'README.md': {} } } }), say(H.c.final, 'final_answer'), ev('task_complete')]],
    [b, [meta(b, a, H.b.name), ev('task_started'), msg('NEW_TASK', H.b.task), cmd(0, [{ type: 'unknown', name: 'npm test' }]), say(H.b.final, 'final_answer'), ev('task_complete')]],
    [a, [meta(a, parent, H.a.name), ev('task_started'), msg('NEW_TASK', H.a.task), say(H.a.say), call('shell'),
      cmd(0, [{ type: 'read', path: 'package.json' }, { type: 'read', path: 'README.md' }]), cmd(1, [{ type: 'unknown', name: 'npm run lint' }]),
      msg('MESSAGE', H.a.reply), cmd(0, [{ type: 'search', name: 'rg "node" README.md' }]), say(H.a.final, 'final_answer'), ev('task_complete')]]
  ];
  // the list shows the newest file first: a (with b under it), then c
  files.forEach(([id, rows], i) => {
    const f = path.join(dir, `rollout-2026-12-10T09-0${i}-00-${id}.jsonl`);
    fs.writeFileSync(f, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
    const at = new Date(Date.now() - (3 - i) * 60e3); fs.utimesSync(f, at, at);
    helperFiles.push(f);
  });
}
function removeHelpers() { for (const f of helperFiles) { try { fs.unlinkSync(f); } catch (e) { /* gone */ } } helperFiles = []; }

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
// a page-side test of an element's text: s.text (contains) or s.re (a RegExp source); true when neither is given
const textTest = s => (s.re ? `(e => new RegExp(${JSON.stringify(s.re)}).test(e.textContent))` : s.text ? `(e => e.textContent.includes(${JSON.stringify(s.text)}))` : '(e => true)');
const what = s => s.text || (s.re ? '/' + s.re + '/' : '');
async function runPrep(page, steps) {
  for (const s of steps || []) {
    if (s.click) {
      const ok = await page.evaluate(`(() => { const el = [...document.querySelectorAll(${JSON.stringify(s.click)})].filter(e => e.getClientRects().length).find(${textTest(s)}); if (!el) return false; el.scrollIntoView({ block: 'nearest' }); el.click(); return true; })()`);
      if (!ok && !s.optional) log('  ! prep click found nothing:', s.click, what(s));
    } else if (s.eval) { const r = await page.evaluate(s.eval); if (r !== undefined) dbg('eval →', String(r).slice(0, 600)); }
    else if (s.post) await post(s.post, s.body || {});
    else if ('helpers' in s) { if (s.helpers) writeHelpers(s.helpers); else removeHelpers(); }
    else if (s.files) { // put files into an <input type=file> as if they were picked
      const doc = await page.send('DOM.getDocument', { depth: 0 });
      const q = await page.send('DOM.querySelector', { nodeId: doc.result.root.nodeId, selector: s.files.sel });
      await page.send('DOM.setFileInputFiles', { nodeId: q.result.nodeId, files: s.files.paths.map(p => p.replace('@project', PROJECT).replace('@attach', path.join(path.dirname(PROJECT), 'attach'))) });
    }
    else if (s.send) await send(s.send.agent, s.send.text, { sessionId: s.send.conv ? C[s.send.conv] : undefined, resume: !!s.send.conv, mode: s.send.mode || 'safe' });
    else if (s.waitFor) {
      const t0 = Date.now(); let ok = false;
      while (Date.now() - t0 < (s.ms || 8000)) { ok = await page.evaluate(`!!([...document.querySelectorAll(${JSON.stringify(s.waitFor)})].filter(e => e.getClientRects().length).find(${textTest(s)}))`); if (ok) break; await sleep(150); }
      if (!ok && !s.optional) log('  ! prep waitFor timed out:', s.waitFor, what(s));
    } else if (s.scroll) {
      // scroll a scrolling box inside the page (scrolling the top-level window gives black shots in headless Edge)
      await page.evaluate(`(() => { const sc = document.querySelector(${JSON.stringify(s.scroll)}); if (!sc) return; ${s.to === 'bottom' ? 'sc.scrollTop = sc.scrollHeight;' : s.to === 'top' ? 'sc.scrollTop = 0;' : `const el = [...sc.querySelectorAll(${JSON.stringify(s.to)})].filter(e => e.getClientRects().length).find(${textTest(s)}); if (el) sc.scrollTop += el.getBoundingClientRect().top - sc.getBoundingClientRect().top - ${s.offset ?? 12};`} })()`);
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
  // clip: 'a|b' (the first visible match of each), or [{ sel, text | re, last }] (the first visible match whose text fits)
  const parts = Array.isArray(shot.clip) ? shot.clip.map(p => (typeof p === 'string' ? { sel: p } : p)) : shot.clip.split('|').map(sel => ({ sel, text: shot.clipText }));
  return page.evaluate(`(() => {
    const els = ${JSON.stringify(parts)}.map(p => { const all = [...document.querySelectorAll(p.sel)].filter(e => e.getClientRects().length && (p.re ? new RegExp(p.re).test(e.textContent) : !p.text || e.textContent.includes(p.text))); return p.last ? all[all.length - 1] : all[0]; }).filter(Boolean);
    if (!els.length) return null;
    let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
    for (const e of els) { const x = e.getBoundingClientRect(); l = Math.min(l, x.left); t = Math.min(t, x.top); r = Math.max(r, x.right); b = Math.max(b, x.bottom); }
    const pad = ${pad};
    l = Math.max(0, l - pad); t = Math.max(0, t - pad); r = Math.min(innerWidth, r + pad); b = Math.min(innerHeight, b + pad);
    if (r - l < 4 || b - t < 4) return null; // outside the page: the caller says so
    return { x: l, y: t, width: r - l, height: b - t };
  })()`);
}
// One shot: the page is prepared once, then taken in each theme (the pages follow the system theme through CSS, so switching the
// emulated theme repaints the same page in the same state).
async function shoot(page, st, shot) {
  if (shot.server === 'hash') await switchToHash(st);
  else if (shot.live) await startLive(st);
  await page.headers(shot.headers || {});
  if (shot.intercept) {
    // an answer given as a function is made now, from the demo server's current state
    shot.answers = {};
    for (const [k, v] of Object.entries(shot.intercept)) shot.answers[k] = typeof v === 'function' ? await v({ getJ }) : v;
    await page.send('Fetch.enable',{ patterns: Object.keys(shot.intercept).map(u => ({ urlPattern: '*' + u + '*' })) });
  } else await page.send('Fetch.disable');
  const themes = themesOf(shot);
  await page.view(shot.width || 1366, shot.height || 860, themes[0]);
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
  const sizes = [];
  let first = null;
  for (const theme of themes) {
    if (theme !== themes[0]) { await page.theme(theme); await sleep(400); }
    const clip = await clipOf(page, shot);
    if (shot.clip && !clip) throw Error(`clip element not found or outside the page (${theme}): ` + JSON.stringify(shot.clip));
    dbg('clip', theme, JSON.stringify(clip));
    // the page changed between the themes (a turn ended, a list reloaded): the two pictures would not show the same state
    if (first && clip && ['x', 'y', 'width', 'height'].some(k => Math.abs(first[k] - clip[k]) > 2)) log(`  ! ${theme}: the clipped area moved from ${JSON.stringify(first)} to ${JSON.stringify(clip)}`);
    if (!first) first = clip;
    const size = await page.shot(path.join(outDir(LANG, theme), shot.name + '.png'), clip);
    sizes.push(`${theme} ${Math.round(size / 1024)} KB${size > 400 * 1024 ? ' (over 400 KB)' : ''}`);
  }
  log(`  ${LANG}/${shot.name}.png  ${sizes.join(' · ')}`);
  // a picture in a theme this shot is no longer taken in (its mark was taken away) goes
  for (const t of THEMES.filter(t => !themes.includes(t))) {
    const f = path.join(outDir(LANG, t), shot.name + '.png');
    if (fs.existsSync(f)) { fs.unlinkSync(f); log(`  removed ${LANG}/${t}/${shot.name}.png (this shot is not taken in ${t})`); }
  }
  await page.theme(themes[0]);
  await page.evaluate(`document.getElementById('__docmarks')?.remove()`).catch(() => {});
  if (shot.after) await runPrep(page, shot.after);
}

// ---------- catalog.md (one per language) ----------
function loadEnglish() {
  const f = path.join(__dirname, 'shots.en.js');
  try { delete require.cache[require.resolve(f)]; return require(f) || {}; } catch (e) { log('  ! shots.en.js could not be read:', e.message); return {}; }
}
function writeCatalog(lang) {
  if (LANG !== lang || !SHOTS.length) useLang(lang);
  const esc = s => String(s || '').replace(/\|/g, '\\|').replace(/\n/g, '<br>');
  const en = lang === 'en' ? loadEnglish() : null;
  const gaps = [];
  // the English words of a shot; a missing one falls back to the Korean and is reported
  const pick = (s, field, ko) => {
    if (!en) return ko;
    const v = en[s.name] && en[s.name][field];
    if (v) return v;
    if (ko) gaps.push(`${s.name}.${field}`);
    return ko;
  };
  const K = lang === 'en' ? {
    head: ['# Screenshots (docs/images/en)', '',
      '> `node scripts/docs-shots/capture.js` makes this table and the pictures together. Do not edit it by hand: edit `scripts/docs-shots/shots.js` (the shots) and `scripts/docs-shots/shots.en.js` (the English words).',
      '> Every picture was taken on a demo server driven by fake CLIs (an invented project `W:\\shop-cart`, computer name `DEMO-PC`), with the window in English. No real model was called and no real records were used.',
      '> Pictures are taken in the dark theme (`dark/<name>.png`). Only the pictures used where the docs explain the theme are also taken in the light theme (`light/<name>.png`).',
      '> "How it was made": **Real** = what the demo server drew · **Staged** = shown through the demo server\'s real path, but the situation itself was set up · **Intercepted** = part of what the page received was replaced.', '',
      '| File | Screen · state | Numbers | How it was made |', '|---|---|---|---|'],
    light: 'light', dark: 'dark', none: '(no numbers)', real: 'Real', icpt: 'Intercepted: '
  } : {
    head: ['# 그림 목록 (docs/images/ko)', '',
      '> `node scripts/docs-shots/capture.js`가 이 표와 그림을 함께 다시 만듭니다. 손으로 고치지 말고 `scripts/docs-shots/shots.js`를 고치세요.',
      '> 그림은 모두 가짜 CLI로 돈 시연용 서버에서 찍었습니다(가상의 프로젝트 `W:\\shop-cart`, 컴퓨터 이름 `DEMO-PC`, 화면 언어 한국어). 실제 모델 호출이나 실제 기록은 없습니다.',
      '> 그림은 어두운 테마로 찍었습니다(`dark/<이름>.png`). 문서에서 테마를 설명하는 곳에 쓰는 그림만 밝은 테마로도 찍었습니다(`light/<이름>.png`).',
      '> 「만든 방법」 칸: **실제** = 시연 서버가 실제로 그린 화면 · **재현** = 시연 서버의 실제 경로로 띄웠지만 그 상황 자체는 흉내 낸 것 · **가로채기** = 페이지가 받는 응답 일부를 바꿔 채운 것.', '',
      '| 파일 | 화면 · 상태 | 번호별 설명 | 만든 방법 |', '|---|---|---|---|'],
    light: '밝게', dark: '어둡게', none: '(번호 없음)', real: '실제', icpt: '가로채기: '
  };
  const lines = [...K.head];
  for (const s of SHOTS) {
    const enMarks = en && en[s.name] && en[s.name].marks || {};
    const marks = (s.marks || []).map(m => {
      let t = m.ko;
      if (en) { if (enMarks[m.n]) t = enMarks[m.n]; else gaps.push(`${s.name}.marks.${m.n}`); }
      return `**${m.n}** ${t}`;
    }).join('<br>') || K.none;
    const how = s.how ? pick(s, 'how', s.how) : (en && en[s.name] && en[s.name].how) || (s.intercept ? K.icpt + Object.keys(s.intercept).join(', ') : K.real);
    const files = `**${s.name}**<br>${shotThemes(s).map(t => `[${K[t]}](${t}/${s.name}.png)`).join(' · ')}`;
    lines.push(`| ${files} | **${esc(pick(s, 'title', s.title))}** · ${s.width || 1366}px<br>${esc(pick(s, 'desc', s.desc))} | ${marks} | ${esc(how)} |`);
  }
  fs.mkdirSync(path.join(IMAGES, lang), { recursive: true });
  fs.writeFileSync(path.join(IMAGES, lang, 'catalog.md'), lines.join('\n') + '\n');
  log(`${lang}/catalog.md written (${SHOTS.length} shots)`);
  if (gaps.length) {
    const byShot = new Set(gaps.map(g => g.split('.')[0]));
    log(`  ! shots.en.js has no English for ${gaps.length} field(s) of ${byShot.size} shot(s); the Korean text stands in. First: ${gaps.slice(0, 6).join(', ')}${gaps.length > 6 ? ' …' : ''}`);
  }
}

// ---------- one language ----------
const want = s => !ONLY.length || ONLY.some(o => o.endsWith('*') ? s.name.startsWith(o.slice(0, -1)) : s.name === o);
async function shootAll(st) {
  const list = SHOTS.filter(want);
  // shots that need the waiting turns go last, so the earlier ones show a quiet window
  // and the hashed-password shots come after those (the server is restarted for them)
  const rank = s => (s.server === 'hash' ? 2 : s.live ? 1 : 0);
  list.sort((a, b) => rank(a) - rank(b));
  for (const t of THEMES) fs.mkdirSync(outDir(LANG, t), { recursive: true });
  const page = await launch(LANG);
  const handler = shot => d => {
    if (d.method !== 'Fetch.requestPaused' || !shot || !shot.intercept) return;
    const key = Object.keys(shot.intercept).find(u => d.params.request.url.includes(u));
    if (!key) return page.send('Fetch.continueRequest', { requestId: d.params.requestId });
    page.send('Fetch.fulfillRequest', { requestId: d.params.requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'application/json; charset=utf-8' }], body: Buffer.from(JSON.stringify((shot.answers || shot.intercept)[key])).toString('base64') });
  };
  let current = null;
  page.listen(d => handler(current)(d));
  const failed = [];
  try {
    for (const shot of list) {
      current = shot;
      log('shot', `${LANG}/${shot.name}`);
      try { await shoot(page, st, shot); } catch (e) { failed.push(shot.name); log('  ! failed:', e.message); }
    }
  } finally {
    await page.close();
    await stopLive(st).catch(() => {});
  }
  // a full run owns its folders: a picture of a shot that is no longer in shots.js goes
  if (!ONLY.length) {
    const names = new Set(SHOTS.map(s => s.name + '.png'));
    for (const t of THEMES) for (const f of fs.readdirSync(outDir(LANG, t))) if (f.endsWith('.png') && !names.has(f)) { fs.unlinkSync(path.join(outDir(LANG, t), f)); log(`  removed ${LANG}/${t}/${f} (no longer in shots.js)`); }
  }
  if (U.missing.size) log(`  ! ${LANG}: UI text the steps looked for has no translation (the window shows it in Korean too): ${[...U.missing].join(' · ')}`);
  return { n: list.length, failed };
}
function resetRun() {
  events.length = 0; for (const k of Object.keys(C)) delete C[k];
  live = { started: false, ids: [] }; hashMode = false; PROJECT = null; STATE = null; helperFiles = [];
}
async function runLang(lang) {
  resetRun();
  useLang(lang);
  log(`==== ${lang}: ${lang === 'en' ? 'English' : 'Korean'} window and demo ====`);
  setupDrive();
  const st = path.join(DRIVE + '\\', '_demo');
  STATE = st;
  PROJECT = path.join(DRIVE + '\\', 'shop-cart');
  log('demo drive', DRIVE, '→', ROOT);
  writeDemoFiles(st, PROJECT);
  await startServer(st, PROJECT);
  listen(); await sleep(400);
  await seed(st);
  const r = await shootAll(st);
  writeCatalog(lang);
  return r;
}

// ---------- main ----------
async function main() {
  const t0 = Date.now();
  if (argv.includes('--catalog-only')) { for (const l of LANGS) writeCatalog(l); return; }
  const results = [];
  if (REUSE) {
    // a demo server left running by an earlier `--keep` run: shoot again without seeding (quick while editing shots.js)
    const m = await getJ('/api/meta').catch(() => null);
    const bin = m && m.bins && m.bins.claude ? String(m.bins.claude) : '';
    if (!/\\_demo\\bin\\claude\.cjs$/i.test(bin)) throw Error('--reuse: no demo server of this tool answers on port ' + PORT);
    const st = path.dirname(path.dirname(bin));
    const saved = JSON.parse(fs.readFileSync(path.join(st, 'roots.json'), 'utf8'));
    const lang = saved.lang || 'ko';
    if (LANG_ARG && LANG_ARG !== 'all' && LANG_ARG !== lang) throw Error(`--reuse: the running demo server is in ${lang}, not ${LANG_ARG}`);
    resetRun(); useLang(lang);
    PROJECT = saved.project; Object.assign(C, saved.C); STATE = st;
    listen(); await sleep(300);
    results.push({ lang, ...(await shootAll(st)) });
    writeCatalog(lang);
  } else {
    if (await portBusy()) throw Error(`port ${PORT} is already in use: stop what runs there first`);
    for (let i = 0; i < LANGS.length; i++) {
      results.push({ lang: LANGS[i], ...(await runLang(LANGS[i])) });
      if (i < LANGS.length - 1) { cleanup(); for (let k = 0; k < 40 && await portBusy(); k++) await sleep(250); }
    }
  }
  for (const r of results) log(`done ${r.lang}: ${r.n - r.failed.length}/${r.n} shots (${BOTH ? 'light and dark' : 'dark, light too for marked shots'})${r.failed.length ? ' · failed: ' + r.failed.join(', ') : ''}`);
  log(`all done in ${Math.round((Date.now() - t0) / 1000)} s`);
  if (results.some(r => r.failed.length)) process.exitCode = 2;
  if (KEEP && !REUSE) { log(`--keep: the ${LANG} demo server stays at ${BASE} (Ctrl+C stops it and removes the demo drive)`); await new Promise(() => {}); }
}
function cleanup() { try { if (sse) sse.destroy(); } catch (e) { /* closed */ } sse = null; stopServer(); teardownDrive(); try { fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch (e) { /* locked: left in the temp folder */ } }
process.on('SIGINT', () => { if (!REUSE) cleanup(); process.exit(130); });
if (require.main === module) main().then(() => { if (REUSE) { try { sse && sse.destroy(); } catch (e) { /* closed */ } process.exit(process.exitCode || 0); } cleanup(); }, e => { console.error('error:', e.stack || e.message); if (!REUSE) cleanup(); process.exitCode = 1; setTimeout(() => process.exit(1), 300); });
module.exports = { BASE, C, PORT };
