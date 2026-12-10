'use strict';
// ACC Studio — Agent Chat & Code (formerly the unified chat window) — one browser page for Claude Code, Codex and Antigravity.
//   * Shows every turn both agents record in the shared handoff log on the NAS (live, ~2 s).
//   * Conversation picker: every Claude and Codex session (from the shared log and from each app's own
//     session files) is listed on the left; pick one to see only that conversation and to continue it.
//   * Cross-agent conversations: with a conversation selected you can switch the model. The other model
//     receives the conversation so far (both sides, from the shared log) and answers in a new session that
//     is linked to the same conversation, so Claude and Codex can take turns in one thread. Later turns
//     resume each model's own session and pass along what the other side said in between.
//   * Composer runs the real tools — Claude Code (`claude -p`) or Codex (`codex exec`) — under the user's
//     own subscription logins and streams progress back. A Claude session this page did not create is
//     continued as a fork (--fork-session) so a session open in the desktop app is never written to twice.
// Usage: node src/server/live-view.js [port] [--lan] [--proxy] [--tunnel-port=<n>]   (usually `npm start -- ...`, which runs bin/server.js)
//   port: the first number argument, else PORT, else 47862. Binds 127.0.0.1 unless --lan (or LIVE_VIEW_HOST=0.0.0.0);
//   --proxy (or LIVE_VIEW_PROXY=1): a reverse proxy is in front, read the visitor's address from its header;
//   --tunnel-port=<n> (or AGENTCHAT_TUNNEL_PORT): a second listener on 127.0.0.1:<n> for a tunnel on this PC, where every
//   request is another device. Who counts as this PC: src/server/request-trust.js. POSTs need a same-origin header.
//   Needs Node.js 24 or later (src/server/launch-guard.js). At start the API-key variables that make a CLI bill an API account
//   instead of the subscription login are removed from the environment, unless AGENTCHAT_ALLOW_API_KEYS=1.
// Env: AGENTS_HANDOFF_LOG (log path; default ./handoff/handoff.jsonl in the program folder), AGENTS_STATE_DIR,
//      LIVE_VIEW_HOST (bind address), CLAUDE_BIN / CODEX_BIN / AGY_BIN (executables),
//      AGENTS_DEFAULT_CWD (default working folder after the ⚙ setting; the user's home folder when neither is a folder),
//      AGY_PRINT=1 (run Antigravity in print mode instead of over ACP: no approval cards, no conversation tools).
//      The full list: docs/en/settings-env.md.
require('./launch-guard').checkNode(); // before anything that loads node:sqlite
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const APP_ROOT = path.resolve(__dirname, '..', '..');
const { spawn } = require('child_process');
const { treeKillOn } = require('./kill-tree');
const { cliCommand } = require('./cli-command');
const i18n = require('./i18n'); // the UI language of the pages and of the server's own messages (settings.lang)
const { T } = i18n;
const spawnModel = (bin, args, options) => spawn(...cliCommand(bin, args), options);

// Optional local Option-A deployment overlay (never committed to git; lets an in-place upgraded server
// keep chat history/hooks on NAS while storing SQLite WAL / jj / Dolt VCS state on fast local SSD).
try {
  const optAFile = path.join(APP_ROOT, 'option-a.local.json');
  if (fs.existsSync(optAFile)) {
    const cfg = JSON.parse(fs.readFileSync(optAFile, 'utf8'));
    if (cfg && typeof cfg === 'object' && cfg.env && typeof cfg.env === 'object') {
      for (const [k, v] of Object.entries(cfg.env)) {
        if (process.env[k] === undefined && v !== null && v !== undefined && String(v).length > 0) {
          process.env[k] = String(v);
        }
      }
    }
  }
} catch {}
require('./launch-guard').stripApiKeys(); // every launcher comes through here; the CLIs started later inherit what is left

const backupModule = require('../backup/backup-automatic');
const backupConfig = backupModule.captureBackupConfig();
const PORT = Number((process.argv.slice(2).find(a => /^\d+$/.test(a))) || process.env.PORT || 47862);
const LAN = process.argv.includes('--lan') || /^(0\.0\.0\.0|::)$/.test(process.env.LIVE_VIEW_HOST || '');
const HOSTNAME = LAN ? '0.0.0.0' : (process.env.LIVE_VIEW_HOST || '127.0.0.1');
const LOG = process.env.AGENTS_HANDOFF_LOG || path.join(APP_ROOT, 'handoff', 'handoff.jsonl');
const STATE_DIR = process.env.AGENTS_STATE_DIR || path.join(path.dirname(LOG), 'state'); // AGENTS_STATE_DIR: a test instance can read the real log while keeping its own state
// Working folder for the small helper calls (conversation names, summaries). Not 'aux': AUX is a reserved device name on Windows, so a folder of that name can never be created.
const HELPER_DIR = path.join(path.dirname(LOG), 'helper');
const HELPER_FALLBACK = path.join(os.tmpdir(), 'agent-chat-helper');
function helperDir() { for (const d of [HELPER_DIR, HELPER_FALLBACK]) { try { fs.mkdirSync(d, { recursive: true }); if (fs.existsSync(d)) return d; } catch (e) { /* try the next one */ } } return process.cwd(); }
const WORK_DISABLED = process.env.WORK_VERSIONS_DISABLE === '1';
if (!WORK_DISABLED) {
  if (process.env.WORK_ALLOW_ANY_FOLDER === undefined) process.env.WORK_ALLOW_ANY_FOLDER = '1';
  if (process.env.WORK_ALLOW_REMOTE === undefined) process.env.WORK_ALLOW_REMOTE = '1';
  if (process.env.WORK_TRACK_ONLY === undefined && !process.env.WORK_VERSION_AREA) process.env.WORK_TRACK_ONLY = '1';
}
const WORK_STATE_DIR = process.env.WORK_VERSION_STATE_DIR || STATE_DIR;
const WORK_AREA_DIR = WORK_DISABLED ? '' : (process.env.WORK_VERSION_AREA || path.join(WORK_STATE_DIR, 'projects'));
if (WORK_AREA_DIR) {
  try { fs.mkdirSync(WORK_STATE_DIR, { recursive: true }); } catch {}
  try { fs.mkdirSync(WORK_AREA_DIR, { recursive: true }); } catch {}
  if (process.env.WORK_VERSION_LIBRARY) { try { fs.mkdirSync(process.env.WORK_VERSION_LIBRARY, { recursive: true }); } catch {} }
}
const versions = WORK_AREA_DIR ? new (require('../versions/work-versions').WorkVersions)(WORK_STATE_DIR, WORK_AREA_DIR) : null;
const fileJournal = (versions && process.env.WORK_ENABLE_FILE_JOURNAL === '1') ? new (require('../versions/file-journal').FileJournal)(versions,[path.basename(path.dirname(LOG)).toLowerCase()==='handoff'?path.dirname(LOG):LOG,STATE_DIR,process.env.AGENTCHAT_MASTER_KEY_FILE,process.env.AGENTCHAT_VAULT_FILE,process.env.NAS_BACKUP_DIR,process.env.NAS_CATALOG_DIR,process.env.WORK_VERSION_LIBRARY,process.env.LIVE_VIEW_TOKEN_DIR||path.join(APP_ROOT,'access'),path.join(APP_ROOT,'접속용 비밀번호')]) : null;
if(versions)versions.fileJournal=fileJournal;
// Per-turn context ("버전별 컨텍스트", src/studio/ops/turn-context.js): every turn's whole context as one version, its tool calls as
// numbered entries, tables of contents, a code map and selective reading (turn_context tool). It shares the version store's
// database when there is one, otherwise it keeps its own file in the state folder.
let turnCtx = null;
try {
  let tcDb = versions && versions.db;
  if (!tcDb) { fs.mkdirSync(STATE_DIR, { recursive: true }); tcDb = new (require('node:sqlite').DatabaseSync)(path.join(STATE_DIR, 'turn-context.sqlite')); }
  turnCtx = new (require('../studio/ops/turn-context').TurnContext)({ db: tcDb, objects: require('../studio/core/studio-objects') });
} catch (e) { console.error('턴 컨텍스트 저장소를 열지 못했습니다:', e.message); turnCtx = null; }
// Project registry (src/projects/project-registry.js, docs/en/design/records-by-conversation.md ②): groups of folders, and the project of each
// conversation. It shares the version store's database when there is one. If it cannot be opened, everything works as before.
let registry = null;
try {
  if (!versions) fs.mkdirSync(STATE_DIR, { recursive: true });
  registry = new (require('../projects/project-registry').ProjectRegistry)(versions ? versions.db : path.join(STATE_DIR, 'projects.sqlite'), { listRegisteredProjects: versions ? () => versions.listRegisteredProjects() : undefined });
  const listRegistered = registry.registered.bind(registry); let registeredMemo = null; // every path lookup reads the registered folders (with realpath): keep them for 5 s
  registry.registered = () => (registeredMemo && Date.now() - registeredMemo.at < 5000 ? registeredMemo.rows : (registeredMemo = { at: Date.now(), rows: listRegistered() }).rows);
} catch (e) { console.error('프로젝트 등록부를 열지 못했습니다:', e.message); registry = null; }
const PROJECT_MAP = path.resolve(STATE_DIR, 'project-map.json'); // for the hooks (hooks/handoff-project.js): groups, paths, conversation and session → project
const convNameCache = new Map(); // root → display name, filled by conversationList (turn-context labels other conversations' lines with it)
if (turnCtx) try { turnCtx.setResolver({ convName: root => sessions.names[root] || convNameCache.get(root) || null, familyOf: p => (registry ? registry.familyOf(p) : [p]) }); } catch (e) { /* labels fall back to ids */ }
const CONTEXT_RESET_DEFAULT = 200000; // tokens: a session past this is not resumed; the next turn starts fresh with a pack (0 = off)
const shouldVersion = cwd => !!(versions && (process.env.WORK_TRACK_ONLY !== '1' || (cwd && versions.isTrackedFolder(cwd))));
const SERVER_ONLY_ENV = ['WORK_VERSION_STATE_DIR', 'WORK_VERSION_AREA', 'WORK_VERSION_LIBRARY', 'NAS_CATALOG_DIR', 'WORK_ALLOW_ANY_FOLDER', 'WORK_ALLOW_REMOTE', 'WORK_TRACK_ONLY', 'WORK_ISOLATE_IMPORTS', 'WORK_ENABLE_FILE_JOURNAL', 'WORK_VERSIONS_DISABLE', 'WORK_ALLOW_TEMP_AUTO', 'WORK_STUDIO_UI', 'AGENT_CHAT_LOOP_PID'];
// The agent workspace (studio) is for the models only: they reach it through work_branch / work_version. Its page and the page's
// API stay closed unless the server starts with WORK_STUDIO_UI=1 (the older test suites that drive the studio over HTTP set it).
const STUDIO_PAGE = process.env.WORK_STUDIO_UI === '1';
function cleanChildEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const k of SERVER_ONLY_ENV) delete env[k];
  return env;
}
function cleanChildOverrides(extra = {}) {
  const out = { ...extra };
  for (const k of SERVER_ONLY_ENV) out[k] = undefined;
  return out;
}
// Automatic backups (src/backup/backup-automatic.js): a folder on this PC by default, a NAS share or another disk as an
// added location. They include the chat records (shared log, conversation state, step records, uploads) besides the work DB.
const nasBackups = versions ? backupModule.automaticBackups(versions, backupConfig, { records: { log: LOG, stateDir: STATE_DIR, handoffDir: path.dirname(LOG) } }) : null;
const cluster = new (require('../cluster/cluster-coordinator').ClusterCoordinator)({
  onChange: (ev, data) => {
    try { broadcast('cluster.' + ev, data); } catch {}
    if (ev === 'worker.register' || ev === 'worker.models') {
      try { syncWorkerModelsCache(); } catch {}
    }
  }
});
const remoteTaskJobs = new Map(); // cluster taskId -> live-view job (for real-time NDJSON stream relay)
if (versions) versions.studio.coordinator = cluster;
const SESSIONS_FILE = path.join(STATE_DIR, 'webchat-sessions.json');
const USAGE_FILE = path.join(STATE_DIR, 'usage.jsonl');          // one line per finished turn: tokens, time, model
const LIMITS_FILE = path.join(STATE_DIR, 'usage-limits.json');   // the latest subscription-limit snapshot each tool reported
const SNAP_FILE = path.join(STATE_DIR, 'snapshots.json');         // working-folder snapshots taken before turns (git trees + refs/agent-chat/*)
const HOME = os.homedir();
const DEFAULT_CWD_ENV = (process.env.AGENTS_DEFAULT_CWD || '').trim(); // see defaultCwd(): ⚙ setting → this → the home folder
const importHome = (versions && process.env.WORK_ISOLATE_IMPORTS === '1') ? path.join(STATE_DIR, 'isolated-imports') : HOME;
const CLAUDE_PROJECTS = path.join(importHome, '.claude', 'projects');
const CODEX_SESSIONS = path.join(importHome, '.codex', 'sessions');
const CODEX_INDEX = path.join(importHome, '.codex', 'session_index.jsonl');
// Turn time limit: ⚙ 「턴 시간 제한」 (settings.turnTimeoutMin, in minutes; off unless chosen, the user's decision 2026-12-10). The stop
// button always works. AGENT_CHAT_JOB_TIMEOUT_MS is only the starting value of a server where nothing was chosen in ⚙ yet.
const ENV_TIMEOUT_MS = Math.max(0, Number(process.env.AGENT_CHAT_JOB_TIMEOUT_MS || 0));
const TURN_LIMITS = [0, 30, 60, 120, 180, 360, 720, 1440];
function turnTimeoutMs() { const m = sessions.settings.turnTimeoutMin; return m === undefined ? ENV_TIMEOUT_MS : Math.max(0, Number(m) || 0) * 60000; }
const timeoutLabel = ms => (ms >= 60000 ? T`${Math.round(ms / 60000)}분` : T`${Math.max(1, Math.round((ms || 0) / 1000))}초`);
// Missed schedule runs: ⚙ 「놓친 예약 실행」 (settings.missedRuns) and a schedule's own choice. 'skip' (the default) or the most hours a run
// may be late and still start once the server is back; 'always' has no limit. '' on a schedule follows ⚙.
const MISSED_CHOICES = ['skip', '1h', '3h', '6h', '12h', '24h', 'always'];
function missedGraceMs(sch) {
  const v = MISSED_CHOICES.includes(sch && sch.missed) ? sch.missed : (MISSED_CHOICES.includes(sessions.settings.missedRuns) ? sessions.settings.missedRuns : 'skip');
  if (v === 'skip') return 3 * 60 * 1000; // a few minutes late is only the 30-second tick, not a missed run
  if (v === 'always') return Infinity;
  return Number(v.slice(0, -1)) * 3600 * 1000;
}
// Permission modes (the user's decision, 2026-12-10): safe, auto, read-only and plan follow each program's own modes; bypass (권한 무시)
// asks nothing at all.
const MODES = ['safe', 'auto', 'bypass', 'readonly', 'plan'];
const asMode = (m, d = 'safe') => (MODES.includes(m) ? m : d);
const INTERNAL_DIR = /[\\/]OpenAI[\\/]Codex[\\/]/i;
const CONTEXT_END = '<<<HANDOFF_CONTEXT_END>>>'; // the hook records only what follows this marker as the user's prompt
// Text the window writes for the models follows the window's language (settings.lang) like the text it writes for people: the user
// sees much of it (the request card of a turn a model or the window started, notes, the context handed to a model, the default review
// prompt), so a Korean window writes it in Korean and an English one in English. byLang picks one of the two forms, written side by
// side. Marks that code reads back ([위임] / [Delegated task], [첨부 파일] / [Attached files] …) are recognised in both languages
// wherever they are read: records keep the language they were written in.
const byLang = (ko, en) => (i18n.current() === 'en' ? en : ko);
// The line this window puts in front of a Claude request when 울트라코드 is on (/api/send). It is not the user's own words: titles, previews and the page leave it out.
const ULTRA_LINES = ['ultracode — 이 요청에는 다중 에이전트 워크플로(Workflow 도구) 사용을 허용한다(사용자가 켠 설정).', 'ultracode — this request may use multi-agent workflows (the Workflow tool) (a setting the user turned on).'];
const ultraLine = () => byLang(ULTRA_LINES[0], ULTRA_LINES[1]);
const CROSS_BUDGET = 12000;   // characters of prior conversation handed to the other model
const CROSS_PER_TURN = 2500;

function firstExisting(list) { for (const p of list) { try { if (p && fs.existsSync(p)) return p; } catch (e) { /* ignore */ } } return null; }
const CLAUDE_BIN = process.env.CLAUDE_BIN || firstExisting([path.join(HOME, '.local', 'bin', 'claude.exe'), path.join(HOME, '.local', 'bin', 'claude')]) || 'claude';
const CODEX_BIN = process.env.CODEX_BIN || firstExisting([
  path.join(HOME, 'AppData', 'Roaming', 'npm', 'node_modules', '@openai', 'codex', 'node_modules', '@openai', 'codex-win32-x64', 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe'),
]) || 'codex';
const AGY_BIN = process.env.AGY_BIN || firstExisting([path.join(HOME, 'AppData', 'Local', 'agy', 'bin', 'agy.exe')]) || 'agy'; // Antigravity CLI
const NAME = { claude: 'Claude', codex: 'Codex(GPT)', antigravity: 'Antigravity(Gemini)' };
const AGENTS = ['claude', 'codex', 'antigravity'];
const asAgent = (v, d) => (AGENTS.includes(v) ? v : (d || 'claude'));
const other = a => (a === 'claude' ? 'codex' : 'claude'); // the Claude↔Codex counterpart (debate default, "상대" review)
const othersOf = a => AGENTS.filter(x => x !== a).map(x => NAME[x]).join('·');
const APPROVAL_MCP = path.join(APP_ROOT, 'hooks', 'approval-mcp.js'); // routes Claude's permission prompts to the page
const APPROVAL_TIMEOUT_MS = 10 * 60 * 1000;

// ---------- access from other devices: loopback needs nothing; anything else needs the shared password cookie ----------
const crypto = require('crypto');
const loginAuth = require('../auth/login-auth');
// The password other devices type lives in its own folder next to this script: <program folder>\access\password.txt (first line),
// with README.txt beside it; LIVE_VIEW_TOKEN_DIR names another folder. Until 1.3.0 the folder and files had Korean names
// (접속용 비밀번호\비밀번호.txt, 읽어주세요.txt): src/server/token-files.js moves them on the first start and keeps the password.
// In NAS / hash mode (`LIVE_VIEW_AUTH_MODE=hash` or `login-auth.json` present), ONLY an irreversible scrypt hash is stored.
const tokenFiles = require('./token-files');
const TOKEN_DIR = process.env.LIVE_VIEW_TOKEN_DIR || path.join(APP_ROOT, tokenFiles.DIR);
const TOKEN_PLACE = tokenFiles.settle(TOKEN_DIR);
for (const note of TOKEN_PLACE.notes) console.log('접속 비밀번호 파일: ' + note);
const TOKEN_FILE = TOKEN_PLACE.file; // password.txt; the old file only when password.txt could not be written
const OLD_TOKEN_FILE = path.join(STATE_DIR, 'webchat-token.txt'); // where it used to be; moved on first start
const HASH_AUTH = process.env.LIVE_VIEW_AUTH_MODE === 'hash' || loginAuth.authStatus(STATE_DIR).hasPassword;
function writeTokenReadme() {
  try { fs.writeFileSync(TOKEN_PLACE.readme, tokenFiles.README_TEXT); } catch (e) { /* ignore */ }
}
function loadToken() {
  if (HASH_AUTH) return '';
  if (process.env.LIVE_VIEW_TOKEN) return process.env.LIVE_VIEW_TOKEN.trim();
  try { const t = fs.readFileSync(TOKEN_FILE, 'utf8').split(/\r?\n/)[0].trim(); if (t) { if (!fs.existsSync(TOKEN_PLACE.readme)) writeTokenReadme(); return t; } } catch (e) { /* none yet */ }
  let t = '';
  try { t = fs.readFileSync(OLD_TOKEN_FILE, 'utf8').split(/\r?\n/)[0].trim(); } catch (e) { /* no old file */ } // keep the password devices already know
  if (!t) t = crypto.randomBytes(9).toString('base64url');
  try { fs.mkdirSync(path.dirname(TOKEN_FILE), { recursive: true }); fs.writeFileSync(TOKEN_FILE, t + '\r\n'); writeTokenReadme(); if (fs.existsSync(OLD_TOKEN_FILE)) fs.unlinkSync(OLD_TOKEN_FILE); } catch (e) { /* memory only */ }
  return t;
}
let TOKEN = loadToken();
let tokenMtime = 0;
let authHashMtime = HASH_AUTH ? loginAuth.authMtime(STATE_DIR) : 0;
function syncAuthHash() {
  if (!HASH_AUTH) return;
  const m = loginAuth.authMtime(STATE_DIR);
  if (m && m !== authHashMtime) {
    authHashMtime = m;
    logins = {};
    saveLogins();
    loginLimit.reset();
    console.log('접속 비밀번호 해시가 갱신되어 다시 읽었습니다(모든 기기 로그아웃 · 잠금 해제)');
  }
}
function currentToken() { // the file may be edited by hand: pick that up without a restart (and sign every device out)
  if (HASH_AUTH) return '';
  try { const st = fs.statSync(TOKEN_FILE); if (st.mtimeMs !== tokenMtime) { tokenMtime = st.mtimeMs; const t = fs.readFileSync(TOKEN_FILE, 'utf8').split(/\r?\n/)[0].trim(); if (t && t !== TOKEN) { TOKEN = t; logins = {}; saveLogins(); console.log('접속 비밀번호 파일이 바뀌어 다시 읽었습니다(모든 기기 로그아웃)'); } } } catch (e) { /* keep the current one */ }
  return TOKEN;
}
function verifyLoginPassword(candidate) {
  if (HASH_AUTH) {
    syncAuthHash();
    return loginAuth.verifyPassword(STATE_DIR, candidate);
  }
  return safeEq(String(candidate || '').trim(), currentToken());
}
// Who counts as this PC (no password, PC-only actions) and which address a request comes from: src/server/request-trust.js.
// --proxy: a reverse proxy sits in front (NAS reverse proxy, cloudflared, …); the visitor's address is read from the header it
// writes when the connection comes from a trusted proxy address (AGENTCHAT_TRUSTED_PROXIES), and cookies are marked Secure
// when it spoke https. --tunnel-port=<n>: a tunnel on this PC forwards to 127.0.0.1:<n>; nothing arriving there is this PC.
const TRUST_PROXY = process.argv.includes('--proxy') || process.env.LIVE_VIEW_PROXY === '1';
if (process.argv.includes('--tunnel-port')) { console.error('--tunnel-port 에는 값을 = 로 붙여 주세요. 예: --tunnel-port=47864'); process.exit(2); }
const TUNNEL_PORT = (() => { const a = process.argv.find(x => x.startsWith('--tunnel-port=')); const v = a ? a.slice('--tunnel-port='.length) : process.env.AGENTCHAT_TUNNEL_PORT; if (v === undefined || v === '') return 0; const n = Number(v); if (!Number.isInteger(n) || n < 1 || n > 65535 || n === PORT) { console.error(`터널 포트 값이 맞지 않습니다: ${v} (1~65535, 서버 포트 ${PORT}와 달라야 합니다)`); process.exit(2); } return n; })();
const reqTrust = require('./request-trust').createRequestTrust({ proxy: TRUST_PROXY, tunnelPort: TUNNEL_PORT, trustedProxies: process.env.AGENTCHAT_TRUSTED_PROXIES, clientIpHeader: process.env.AGENTCHAT_CLIENT_IP_HEADER });
const isLoopback = reqTrust.isLocal;
const clientIp = reqTrust.clientIp;
const isHttps = reqTrust.isHttps;
function cookies(req) { const m = {}; for (const part of String(req.headers.cookie || '').split(';')) { const i = part.indexOf('='); if (i > 0) m[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } return m; }
function safeEq(a, b) { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); }
// A turn's own MCP helpers get a random key of that turn in their environment (AGENT_CHAT_KEY) and send it with every call. The model tool
// routes (/api/agent/*, /api/approval/ask) act for a turn only with its key, so a job id (j<n>-<time>, easy to guess) is not enough.
function jobKey(job) { if (!job.key) job.key = crypto.randomBytes(24).toString('base64url'); return job.key; }
function keyOk(req, job) { return !!(job && job.key && safeEq(String(req.headers['x-agent-key'] || ''), job.key)); }
// Logins issue a random session id (the password itself never travels in the cookie); ids live 30 days and can be revoked by rotating the password.
const AUTH_FILE = path.join(STATE_DIR, 'webchat-logins.json');
let logins = {}; try { logins = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8')) || {}; } catch (e) { /* none */ }
function saveLogins() { try { fs.mkdirSync(STATE_DIR, { recursive: true }); fs.writeFileSync(AUTH_FILE, JSON.stringify(logins, null, 1)); } catch (e) { /* memory only */ } }
const LOGIN_TTL = 30 * 86400000;
function loginOk(sid) { const s = sid && logins[sid]; if (!s) return false; if (Date.now() - new Date(s.created).getTime() > LOGIN_TTL) { delete logins[sid]; saveLogins(); return false; } const now = Date.now(); if (!s.lastMs || now - s.lastMs > 600000) { s.lastMs = now; s.last = new Date(now).toISOString(); saveLogins(); } return true; }
// Only a session id from /api/login opens the door. (A cookie holding the password itself was accepted too until 1.3.0; it was
// checked on every request without counting failures, so it let anyone guess the password with no limit.)
const authed = req => { if (HASH_AUTH) syncAuthHash(); if (isLoopback(req)) return true; const c = cookies(req).agentchat || ''; return !!c && loginOk(c); };
// Wrong-password limits (src/server/login-limit.js): 10 per address (IPv6 per /64) in 15 minutes lock that address for 15 minutes;
// AGENTCHAT_LOGIN_GLOBAL_LIMIT (default 30, 0 = off) failures from all addresses together lock every password try for 15 minutes.
const LOGIN_GLOBAL_LIMIT = (() => { const v = process.env.AGENTCHAT_LOGIN_GLOBAL_LIMIT; const n = v === undefined || v === '' ? 30 : Number(v); return Number.isInteger(n) && n >= 0 ? n : 30; })();
const loginLimit = require('./login-limit').createLoginLimiter({ globalMax: LOGIN_GLOBAL_LIMIT });
const tooMany = (res, gate) => { res.writeHead(429, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'too many attempts', scope: gate.scope })); };
const failNote = f => (f.until ? ' → 15분 잠금' : '') + (f.all ? ` · 모든 주소를 합쳐 15분 안에 ${LOGIN_GLOBAL_LIMIT}회 틀려 15분 동안 다른 기기의 로그인을 모두 막습니다` : '');
function rotateToken() { if (HASH_AUTH) throw Error('단방향 해시 모드에서는 비밀번호 변경 또는 set-password를 사용하세요'); TOKEN = crypto.randomBytes(12).toString('base64url'); try { fs.mkdirSync(path.dirname(TOKEN_FILE), { recursive: true }); fs.writeFileSync(TOKEN_FILE, TOKEN + '\r\n'); tokenMtime = fs.statSync(TOKEN_FILE).mtimeMs; writeTokenReadme(); } catch (e) { /* memory only */ } logins = {}; saveLogins(); return TOKEN; }
function lanAddresses() { const out = []; for (const [name, list] of Object.entries(os.networkInterfaces())) for (const i of list || []) if (i.family === 'IPv4' && !i.internal) out.push({ name, address: i.address }); return out; }
const lpEsc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const lpH = (s, ...v) => i18n.fill(lpEsc(T(s)), v); // translated text for HTML; values go in as they are
const lpJs = s => JSON.stringify(T(s)); // translated text as a script string
// Where the password file is, for the sign-in screen: relative to the program folder, or its last folders only (the screen is
// seen before signing in, so it never shows the whole path with the user name).
const tokenHint = () => {
  const rel = path.relative(APP_ROOT, TOKEN_FILE);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return lpH('비밀번호: 프로그램 폴더의 {0} 첫 줄', `<code>${lpEsc(rel)}</code>`);
  return lpH('비밀번호: 서버 PC의 {0} 첫 줄', `<code>${lpEsc(['…', ...TOKEN_FILE.split(/[\\/]/).slice(-3)].join(path.sep))}</code>`);
};
const themeVars = () => (/:root\{[^}]*\}/.exec(pageAssets.get('/chat-ui.css').body.toString('utf8')) || [''])[0]; // the window's colours, from web/chat-ui.css
const loginPage = () => `<!doctype html><html lang="${i18n.current()}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${lpH('ACC Studio · 비밀번호')}</title>
<style>${themeVars()}*{box-sizing:border-box}::selection{background:var(--accent);color:var(--on-accent)}:focus-visible{outline:1px solid var(--accent);outline-offset:1px}body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--text);font:13px/1.5 var(--font)}.box{background:var(--panel);border:1px solid var(--line);width:min(92vw,380px)}.box>form,.box>div{padding:12px 14px 14px}h1{font-size:13px;font-weight:700;margin:0;padding:5px 12px;background:var(--accent);color:var(--on-accent)}input{width:100%;font:inherit;padding:5px 8px;min-height:34px;border:1px solid var(--line2);border-radius:0;background:var(--panel2);color:var(--text);margin-top:8px}button{margin-top:10px;width:100%;font:inherit;font-weight:700;min-height:34px;padding:6px;border:1px solid var(--accent);border-radius:0;background:var(--accent);color:var(--on-accent);cursor:pointer}button.sec{background:transparent;border-color:var(--line2);color:var(--text);font-weight:400}.lnk{display:inline-block;margin-top:12px;color:var(--accent);font-size:12px;font-weight:400;cursor:pointer;text-decoration:underline;background:none;border:0;padding:0;min-height:0;width:auto}p{color:var(--muted);font-size:12px;margin:10px 0 0;line-height:1.5}.err{color:var(--danger)}.ok{color:var(--live);font-weight:700;margin-top:0}.codebox{background:var(--bg);border:1px solid var(--accent);padding:12px;margin-top:12px;text-align:center}.codebox .cap{font-size:12px;color:var(--muted)}.codebox code{display:block;font-size:16px;letter-spacing:1.2px;color:var(--warn);margin:8px 0;user-select:all}@media (max-width:640px){input{font-size:16px}}</style></head>
<body><div class="box"><h1>ACC Studio — Agent Chat & Code</h1>
<form id="f"><input id="t" type="password" placeholder="${HASH_AUTH ? lpH('접속 비밀번호') : lpH('비밀번호')}" autocomplete="current-password" autofocus>${HASH_AUTH ? '' : `<p id="hint">${tokenHint()}</p>`}<button>${lpH('들어가기')}</button><p id="m" class="err"></p>${HASH_AUTH ? `<button type="button" class="lnk" id="showRec">${lpH('비밀번호를 잊으셨나요? 복구 코드로 재설정')}</button>` : ''}</form>
${HASH_AUTH ? `<form id="rf" style="display:none"><p style="margin-top:0">${lpH('발급받아 둔 1회용 복구 코드로 새 비밀번호를 바로 설정할 수 있습니다.')}</p><input id="rc" type="text" placeholder="${lpH('복구 코드 (XXXX-XXXX-XXXX-XXXX)')}" autocomplete="off"><input id="np1" type="password" placeholder="${lpH('새 비밀번호 (6자 이상)')}" autocomplete="new-password"><input id="np2" type="password" placeholder="${lpH('새 비밀번호 확인')}" autocomplete="new-password"><button>${lpH('비밀번호 재설정')}</button><button type="button" class="sec" id="backLogin">${lpH('로그인으로 돌아가기')}</button><p id="rm" class="err"></p><p>${lpH('복구 코드도 분실했다면 Synology DSM Container Manager 터미널에서 {0}로 즉시 재설정할 수 있습니다.', '<code>node /app/deploy/vault-cli.js set-password</code>')}</p></form><div id="recDone" style="display:none"><p class="ok">${lpH('✓ 비밀번호가 재설정되었고 로그인되었습니다.')}</p><div class="codebox"><div class="cap">${lpH('새 1회용 비상 복구 코드 (지금 한 번만 표시됩니다)')}</div><code id="newCode"></code><button type="button" class="sec" id="copyCode">${lpH('복구 코드 복사')}</button></div><button type="button" id="goHome">${lpH('대화창으로 들어가기')}</button></div>` : ''}
</div>
<script>const f=document.getElementById('f'),rf=document.getElementById('rf'),rd=document.getElementById('recDone');
f.onsubmit=async e=>{e.preventDefault();const m=document.getElementById('m');m.textContent='';const r=await fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json','X-Agent-Chat':'1'},body:JSON.stringify({token:document.getElementById('t').value})});if(r.ok)location.href='/';else if(r.status===429)m.textContent=${lpJs('시도가 너무 많습니다. 15분 뒤 다시 시도하거나 복구/재설정하세요.')};else m.textContent=${lpJs('비밀번호가 맞지 않습니다.')}};
if(rf){document.getElementById('showRec').onclick=()=>{f.style.display='none';rf.style.display='block';document.getElementById('rc').focus()};document.getElementById('backLogin').onclick=()=>{rf.style.display='none';f.style.display='block';document.getElementById('t').focus()};
rf.onsubmit=async e=>{e.preventDefault();const rm=document.getElementById('rm');rm.textContent='';const p1=document.getElementById('np1').value.trim(),p2=document.getElementById('np2').value.trim();if(p1.length<6){rm.textContent=${lpJs('새 비밀번호는 6자 이상으로 입력하세요.')};return}if(p1!==p2){rm.textContent=${lpJs('새 비밀번호가 서로 일치하지 않습니다.')};return}const r=await fetch('/api/auth/recover',{method:'POST',headers:{'Content-Type':'application/json','X-Agent-Chat':'1'},body:JSON.stringify({recoveryCode:document.getElementById('rc').value,newPassword:p1})});const j=await r.json().catch(()=>({}));if(r.ok&&j.ok){rf.style.display='none';rd.style.display='block';document.getElementById('newCode').textContent=j.newRecoveryCode||'';}else if(r.status===429){rm.textContent=${lpJs('시도가 너무 많습니다. 15분 뒤 다시 시도하세요.')};}else{rm.textContent=j.error||${lpJs('복구 코드가 일치하지 않습니다.')};}};
document.getElementById('copyCode').onclick=()=>{const c=document.getElementById('newCode').textContent;if(navigator.clipboard)navigator.clipboard.writeText(c);document.getElementById('copyCode').textContent=${lpJs('복사됨')}};document.getElementById('goHome').onclick=()=>{location.href='/'};}</script></body></html>`;

// ---------- model choices ----------
const CODEX_MODELS_CACHE = path.join(HOME, '.codex', 'models_cache.json');
const WORKER_MODELS_FILE = path.join(STATE_DIR, 'worker-models-cache.json');
const CLAUDE_MODELS = [{ slug: '', name: '기본' }, { slug: 'fable', name: 'Fable' }, { slug: 'opus', name: 'Opus' }, { slug: 'sonnet', name: 'Sonnet' }, { slug: 'haiku', name: 'Haiku' }];
const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const EFFORT_RE = /^(minimal|low|medium|high|xhigh|max|ultra|none)?$/; // Claude: low…max; Codex models list up to max/ultra in models_cache.json
const LEVEL_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const NAS_FALLBACK_CODEX_MODELS = [
  { slug: 'gpt-6.2-sol', name: 'GPT-6.2-Sol', default_level: 'high', levels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
  { slug: 'gpt-6.2-astra', name: 'GPT-6.2-Astra', default_level: 'high', levels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
  { slug: 'gpt-6.1-terra', name: 'GPT-6.1 Terra', default_level: 'high', levels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
  { slug: 'gpt-6.1-sol', name: 'GPT-6.1-Sol', default_level: 'high', levels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
  { slug: 'gpt-6-astra', name: 'GPT-6-Astra', default_level: 'high', levels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
  { slug: 'gpt-6-sol', name: 'GPT-6-Sol', default_level: 'high', levels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
  { slug: 'gpt-6-luna', name: 'GPT-6-Luna', default_level: 'high', levels: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { slug: 'gpt-5.6-luna', name: 'GPT-5.6-Luna', default_level: 'high', levels: ['low', 'medium', 'high', 'xhigh', 'max'] }
];
const NAS_FALLBACK_AGY_MODELS = [
  { slug: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
  { slug: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' },
  { slug: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)' },
  { slug: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
  { slug: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)' },
  { slug: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)' },
  { slug: 'gemini-4-carbon-low', name: 'Gemini 4 Carbon (Low)' },
  { slug: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)' },
  { slug: 'gemini-4-hydrogen-xhigh', name: 'Gemini 4 Hydrogen (XHigh)' },
  { slug: 'gemini-4-hydrogen-medium', name: 'Gemini 4 Hydrogen (Medium)' },
  { slug: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen (Low)' },
  { slug: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
  { slug: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
  { slug: 'gemini-pro-orchestrator-argon', name: 'Orchestrator (Argon)' },
  { slug: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
  { slug: 'claude-opus-5-5-medium', name: 'Claude Opus 5.5 (Medium)' },
  { slug: 'claude-opus-5-5-low', name: 'Claude Opus 5.5 (Low)' },
  { slug: 'claude-sonnet-5-5-high', name: 'Claude Sonnet 5.5 (High)' },
  { slug: 'claude-sonnet-5-5-medium', name: 'Claude Sonnet 5.5 (Medium)' },
  { slug: 'claude-sonnet-5-5-low', name: 'Claude Sonnet 5.5 (Low)' }
];
let workerModelsCache = { codex: [], antigravity: [] };
try {
  const saved = JSON.parse(fs.readFileSync(WORKER_MODELS_FILE, 'utf8'));
  if (saved && typeof saved === 'object') {
    if (Array.isArray(saved.codex)) workerModelsCache.codex = saved.codex;
    if (Array.isArray(saved.antigravity)) workerModelsCache.antigravity = saved.antigravity;
  }
} catch {}
function syncWorkerModelsCache() {
  const m = cluster.mergedModels();
  let changed = false;
  if (m.codex.length && JSON.stringify(m.codex) !== JSON.stringify(workerModelsCache.codex)) {
    workerModelsCache.codex = m.codex;
    changed = true;
  }
  if (m.antigravity.length && JSON.stringify(m.antigravity) !== JSON.stringify(workerModelsCache.antigravity)) {
    workerModelsCache.antigravity = m.antigravity;
    changed = true;
  }
  if (changed) {
    try {
      fs.mkdirSync(STATE_DIR, { recursive: true });
      fs.writeFileSync(WORKER_MODELS_FILE, JSON.stringify({ ...workerModelsCache, updatedAt: new Date().toISOString() }, null, 2) + '\n');
    } catch {}
    try { broadcast('meta.changed', {}); } catch {}
  }
}
function effectiveCodexModels() {
  const fromCluster = cluster.mergedModels().codex;
  if (process.env.CLUSTER_ROLE === 'nas-coordinator') {
    if (fromCluster.length) return fromCluster;
    if (workerModelsCache.codex.length) return workerModelsCache.codex;
    const local = codexModels();
    if (local.length) return local;
    return NAS_FALLBACK_CODEX_MODELS;
  }
  const local = codexModels();
  if (local.length) return local;
  if (fromCluster.length) return fromCluster;
  return workerModelsCache.codex;
}
function effectiveAgyModels() {
  const fromCluster = cluster.mergedModels().antigravity;
  if (process.env.CLUSTER_ROLE === 'nas-coordinator') {
    if (fromCluster.length) return fromCluster;
    if (workerModelsCache.antigravity.length) return workerModelsCache.antigravity;
    const local = fs.existsSync(AGY_BIN) ? agyModels() : [];
    if (local.length) return local;
    return NAS_FALLBACK_AGY_MODELS;
  }
  const local = fs.existsSync(AGY_BIN) ? agyModels() : [];
  if (local.length) return local;
  if (fromCluster.length) return fromCluster;
  return workerModelsCache.antigravity;
}
function hasAgentAvailable(agent) {
  if (agent === 'claude') return fs.existsSync(CLAUDE_BIN) || process.env.CLUSTER_ROLE === 'nas-coordinator' || cluster.onlineWorkers().some(w => w.agents.includes('claude'));
  if (agent === 'codex') return fs.existsSync(CODEX_BIN) || process.env.CLUSTER_ROLE === 'nas-coordinator' || cluster.onlineWorkers().some(w => w.agents.includes('codex'));
  if (agent === 'antigravity') return fs.existsSync(AGY_BIN) || process.env.CLUSTER_ROLE === 'nas-coordinator' || cluster.onlineWorkers().some(w => w.agents.includes('antigravity')) || effectiveAgyModels().length > 0;
  return false;
}
function codexLevelUnion() { const s = new Set(); for (const m of effectiveCodexModels()) for (const l of m.levels || []) s.add(l); const list = LEVEL_ORDER.filter(l => s.has(l)); return list.length ? list : ['low', 'medium', 'high', 'xhigh']; }
let codexModelsCache = { mtime: 0, list: [] };
function codexModels() {
  try {
    const st = fs.statSync(CODEX_MODELS_CACHE);
    if (st.mtimeMs !== codexModelsCache.mtime) {
      const j = JSON.parse(fs.readFileSync(CODEX_MODELS_CACHE, 'utf8'));
      const arr = Array.isArray(j) ? j : (j.models || []);
      codexModelsCache = { mtime: st.mtimeMs, list: arr.filter(m => m.visibility === 'list' && m.slug).map(m => ({
        slug: m.slug, name: m.display_name || m.slug, default_level: m.default_reasoning_level || '',
        levels: (m.supported_reasoning_levels || []).map(l => (typeof l === 'string' ? l : l.effort)).filter(Boolean) })) };
    }
  } catch (e) { /* keep the previous list */ }
  return codexModelsCache.list;
}

// ---------- shared log: current file (incremental) + rotated archives (handoff-*.jsonl) ----------
const LOG_DIR = path.dirname(LOG);
const LOG_BASE = path.basename(LOG, '.jsonl');
const ROTATE_BYTES = 30 * 1024 * 1024;
const cache = { entries: [], error: null, archives: new Map(), cur: { size: 0, rest: '', entries: [] }, lastScan: 0 };
function parseLines(text) { const out = []; for (const line of text.split('\n')) { const l = line.trim(); if (!l) continue; try { const e = JSON.parse(l); if (e && e.ts) out.push(e); } catch (e) { /* skip */ } } return out; }
function rebuild() {
  const all = [];
  for (const k of [...cache.archives.keys()].sort()) all.push(...cache.archives.get(k));
  all.push(...cache.cur.entries);
  all.sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
  cache.entries = sessions.deleted && Object.keys(sessions.deleted).length ? all.filter(e => !isDeleted(e.session_id, e.ts)) : all; // the records of a deleted conversation (deleteConversation)
}
// Is an entry of session `id` written at `ts` covered by the tombstone of a deleted conversation (sessions.deleted[id] = the time of the delete)?
function isDeleted(id, ts) { const d = sessions.deleted, t = id && d && Object.prototype.hasOwnProperty.call(d, id) ? String(d[id] || '') : ''; return !!t && String(ts || '') <= t; }
function scanArchives() {
  const now = Date.now(); if (now - cache.lastScan < 60000) return false; cache.lastScan = now;
  let changed = false;
  try {
    for (const f of fs.readdirSync(LOG_DIR)) {
      if (!f.startsWith(LOG_BASE + '-') || !f.endsWith('.jsonl') || cache.archives.has(f)) continue;
      try { cache.archives.set(f, parseLines(fs.readFileSync(path.join(LOG_DIR, f), 'utf8'))); changed = true; } catch (e) { /* skip */ }
    }
  } catch (e) { /* folder unreachable */ }
  return changed;
}
function refresh() {
  let changed = scanArchives();
  let st;
  try { st = fs.statSync(LOG); } catch (e) { cache.error = T`기록 파일을 읽을 수 없음: ${LOG}`; if (changed) rebuild(); return; }
  cache.error = null;
  const cur = cache.cur;
  if (st.size < cur.size) { cur.size = 0; cur.entries = []; cur.rest = ''; changed = true; } // rotated or rewritten
  if (st.size > cur.size) {
    const fd = fs.openSync(LOG, 'r');
    try {
      const len = st.size - cur.size; const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, cur.size); cur.size = st.size;
      const parts = (cur.rest + buf.toString('utf8')).split('\n'); cur.rest = parts.pop();
      const added = parseLines(parts.join('\n')); if (added.length) { cur.entries.push(...added); changed = true; }
    } finally { fs.closeSync(fd); }
  }
  if (changed) rebuild();
}
function rotateIfNeeded() {
  // Keep the live file small: above 30 MB it is renamed to handoff-YYYYMMDD-HHMM.jsonl and the hooks start a fresh one.
  try {
    const st = fs.statSync(LOG); if (st.size < ROTATE_BYTES) return;
    const d = new Date(); const p = n => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
    fs.renameSync(LOG, path.join(LOG_DIR, `${LOG_BASE}-${stamp}.jsonl`));
    cache.lastScan = 0; refresh();
    console.log(`기록 파일을 분할했습니다 (${Math.round(st.size / 1048576)}MB → ${LOG_BASE}-${stamp}.jsonl)`);
  } catch (e) { /* in use; try again later */ }
}
setInterval(rotateIfNeeded, 3600 * 1000);
setTimeout(rotateIfNeeded, 10000);

// ---------- persisted state: last session per folder, ids this page created, conversation links ----------
const norm = p => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
// tcSessions: sessions started fresh with a context pack (they keep turn_context); branchSessions: sessions that ran in a work-branch copy
// turnStart: when each session's last window turn started (its next turn is shown what other models said or noted meanwhile)
// quiet: sessions whose window turn ended without an answer, so the log has nothing of them ({ agent, cwd, at, request }; allSessions)
let sessions = { byFolder: {}, created: {}, links: {}, names: {}, pins: {}, hidden: {}, autoNamed: {}, summaries: {}, review: {}, schedules: [], forks: {}, roles: {}, teams: {}, toolsSeen: {}, turnStart: {}, tcSessions: {}, branchSessions: {}, deleted: {}, deletePending: [], quiet: {}, settings: { autoName: true } };
try {
  const raw = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
  if (raw && raw.byFolder) sessions = { byFolder: raw.byFolder || {}, created: raw.created || {}, links: raw.links || {}, names: raw.names || {}, pins: raw.pins || {}, hidden: raw.hidden || {}, autoNamed: raw.autoNamed || {}, summaries: raw.summaries || {}, review: raw.review || {}, schedules: Array.isArray(raw.schedules) ? raw.schedules : [], forks: raw.forks || {}, roles: raw.roles || {}, teams: raw.teams || {}, toolsSeen: raw.toolsSeen || {}, turnStart: raw.turnStart && typeof raw.turnStart === 'object' ? raw.turnStart : {}, tcSessions: raw.tcSessions && typeof raw.tcSessions === 'object' ? raw.tcSessions : {}, branchSessions: raw.branchSessions && typeof raw.branchSessions === 'object' ? raw.branchSessions : {}, deleted: raw.deleted && typeof raw.deleted === 'object' ? raw.deleted : {}, deletePending: Array.isArray(raw.deletePending) ? raw.deletePending : [], quiet: raw.quiet && typeof raw.quiet === 'object' && !Array.isArray(raw.quiet) ? raw.quiet : {}, settings: Object.assign({ autoName: true }, raw.settings || {}) };
  else if (raw && typeof raw === 'object') { sessions.byFolder = raw; for (const v of Object.values(raw)) if (v && v.session_id) sessions.created[v.session_id] = v.updated || ''; }
} catch (e) { /* fresh */ }
i18n.setLang(sessions.settings.lang || ''); // '' = automatic: AGENTCHAT_LANG, else this computer's language
function saveSessions() {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const tmp = SESSIONS_FILE + '.tmp-' + crypto.randomUUID().slice(0, 8);
    fs.writeFileSync(tmp, JSON.stringify(sessions, null, 1));
    fs.renameSync(tmp, SESSIONS_FILE);
  } catch (e) { /* memory only */ }
}
const skey = (agent, cwd) => `${agent}|${norm(cwd)}`;
const rootOf = id => { let r = id, n = 0; while (sessions.links[r] && n++ < 20) r = sessions.links[r]; return r; };
function membersOf(root) { const m = new Set([root]); for (const [id, r] of Object.entries(sessions.links)) if (rootOf(r) === root) m.add(id); return m; }

// ---------- conversation list: shared log + each app's own session files ----------
const headCache = new Map();
function readHead(file, bytes) {
  const fd = fs.openSync(file, 'r');
  try { const st = fs.fstatSync(fd); const n = Math.min(bytes, st.size); const b = Buffer.alloc(n); fs.readSync(fd, b, 0, n, 0); return b.toString('utf8'); } finally { fs.closeSync(fd); }
}
const isAutomated = t => !t || /^\s*</.test(t) || /^\[Request interrupted/i.test(t) || /^This session is being continued/.test(t);
// The desktop app's (or the user's) title for a Claude session is stored in its transcript as custom-title records; the last one wins.
function lastCustomTitle(text) {
  let last = null; const re = /"type":"custom-title","customTitle":"((?:[^"\\]|\\.)*)"/g; let m;
  while ((m = re.exec(text))) last = m[1];
  if (last == null) return null;
  try { return JSON.parse('"' + last + '"'); } catch (e) { return last; }
}
function readTail(file, bytes) {
  const fd = fs.openSync(file, 'r');
  try { const st = fs.fstatSync(fd); const n = Math.min(bytes, st.size); const b = Buffer.alloc(n); fs.readSync(fd, b, 0, n, st.size - n); return b.toString('utf8'); } finally { fs.closeSync(fd); }
}
// A short display name made from a first prompt when no app title exists.
function shortName(t) {
  let s = stripContext(String(t || '')).replace(/```[\s\S]*?```/g, ' ').replace(/https?:\/\/\S+/g, '').replace(/[*_#>`]/g, '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  const cut = s.search(/[.?!。？！\n]|(?<=[가-힣])\s(?=그리고|그럼|근데|그런데)/);
  if (cut > 8) s = s.slice(0, cut);
  return s.length > 32 ? s.slice(0, 32).trim() + '…' : s;
}
function claudeAppSessions() {
  const out = []; let dirs = [];
  try { dirs = fs.readdirSync(CLAUDE_PROJECTS); } catch (e) { return out; }
  const files = [];
  for (const d of dirs) {
    const dir = path.join(CLAUDE_PROJECTS, d);
    let names = []; try { names = fs.readdirSync(dir); } catch (e) { continue; }
    for (const n of names) if (n.endsWith('.jsonl')) { const f = path.join(dir, n); try { const st = fs.statSync(f); files.push({ f, mtime: st.mtimeMs, size: st.size, id: n.slice(0, -6) }); } catch (e) { /* ignore */ } }
  }
  files.sort((a, b) => b.mtime - a.mtime);
  // A transcript written by `claude -p` (entrypoint sdk-cli: a script, a test or another tool on this PC) is listed only when this
  // window ran that session; Claude's desktop app leaves such runs out of its own list too. Until 1.6.0 every one was listed, and a
  // check run by hand showed up as a conversation of its own.
  // a turn this window is running now counts as its own too: its session reaches `created` (and the shared log) only when it ends,
  // and a new conversation's first turn is listed through its transcript meanwhile
  const live = new Set(); for (const a of AGENTS) for (const j of running[a] || []) if (j && j.sessionId) live.add(j.sessionId);
  const keep = info => { if (!(info.sdk && !sessions.created[info.session_id] && !live.has(info.session_id))) out.push(info); };
  for (const it of files.slice(0, 80)) {
    const c = headCache.get(it.f);
    if (c && c.mtime === it.mtime) { if (c.info) keep(c.info); continue; }
    // talk: the transcript holds a conversation (a prompt someone wrote, or an answer). A run of a slash command alone (claude -p /usage
    // or /cost without --no-session-persistence) leaves a transcript with neither; it was listed as an empty "(제목 없음)" until 1.6.0.
    let cwd = null, title = null, appTitle = null, talk = false, said = null, entry = '';
    try {
      const head = readHead(it.f, 200 * 1024);
      for (const line of head.split('\n')) {
        let o; try { o = JSON.parse(line); } catch (e) { continue; }
        if (!cwd && o.cwd) cwd = o.cwd;
        if (!entry && o.entrypoint) entry = String(o.entrypoint);
        if (o.type === 'assistant' && o.message && !o.isSidechain) { talk = true; if (!said && Array.isArray(o.message.content)) { const t = o.message.content.filter(x => x && x.type === 'text').map(x => x.text).join(' ').replace(/\s+/g, ' ').trim(); if (t) said = t.slice(0, 120); } }
        if (!title && o.type === 'user' && o.message && !o.toolUseResult && !o.isMeta) {
          const ct = o.message.content; const t = typeof ct === 'string' ? ct : (ct || []).filter(x => x.type === 'text').map(x => x.text).join(' ');
          if (!isAutomated(t)) { title = stripContext(t).trim().slice(0, 120); talk = true; }
        }
      }
      appTitle = lastCustomTitle(head);
      if (it.size > 200 * 1024) { const t = lastCustomTitle(readTail(it.f, 256 * 1024)); if (t) appTitle = t; }
    } catch (e) { continue; }
    if ((!cwd && !title && !appTitle) || (!talk && !appTitle && it.size <= 200 * 1024) || (cwd && (norm(cwd).startsWith(norm(path.dirname(LOG))) || norm(cwd).startsWith(norm(HELPER_FALLBACK))))) { headCache.set(it.f, { mtime: it.mtime, info: null }); continue; } // skip helper runs (helper folder) and transcripts with no conversation in them
    const info = { agent: 'claude', session_id: it.id, cwd: cwd || '', project: cwd ? path.basename(cwd) : '', title: title || said || '(제목 없음)', appTitle, last_ts: new Date(it.mtime).toISOString(), count: 0, source: 'app', ...(/^sdk/i.test(entry) ? { sdk: true } : {}) };
    headCache.set(it.f, { mtime: it.mtime, info }); keep(info);
  }
  return out;
}
function codexThreadNames() {
  const m = {};
  try { for (const l of fs.readFileSync(CODEX_INDEX, 'utf8').split('\n')) { try { const o = JSON.parse(l); if (o.id && o.thread_name) m[o.id] = o.thread_name; } catch (e) { /* skip */ } } } catch (e) { /* none */ }
  return m;
}
const { ChildSessions, readWorkPage, rolloutId, tokenTotals: codexChildTotals } = require('./codex-child-sessions');
const codexChildren = new ChildSessions();
const claudeSubs = require('./claude-subagents'); // Claude subagents: a turn's live record of them, its usage outside the main loop, their files
const claudeSubFiles = new claudeSubs.ClaudeSubagentFiles(CLAUDE_PROJECTS);
const CLAUDE_KIDS = 60; // the newest Claude subagents a conversation's helper list shows
function codexAppSessions() {
  const out = []; const files = [];
  const walk = (dir, depth) => { let names = []; try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; } for (const d of names) { const p = path.join(dir, d.name); if (d.isDirectory()) { if (depth < 4) walk(p, depth + 1); } else if (d.isFile() && d.name.startsWith('rollout-') && d.name.endsWith('.jsonl')) { try { const st = fs.statSync(p); files.push({ f: p, mtime: st.mtimeMs, size: st.size }); } catch (e) { /* ignore */ } } } };
  walk(CODEX_SESSIONS, 0);
  files.sort((a, b) => b.mtime - a.mtime);
  const names = codexThreadNames();
  const parents = codexChildren.refresh(files);
  let ordinary = 0;
  for (const it of files) {
    const fileId = rolloutId(it.f);
    if (codexChildren.children.has(fileId)) continue;
    if (++ordinary > 80 && !parents.has(fileId)) continue;
    const c = headCache.get(it.f);
    if (c && c.mtime === it.mtime) { if (c.info) out.push(c.info); continue; }
    let id = null, cwd = null, title = null, imported = false;
    try {
      for (const line of readHead(it.f, 300 * 1024).split('\n')) {
        let o; try { o = JSON.parse(line); } catch (e) { continue; }
        const p = o.payload || {};
        if (o.type === 'session_meta') { id = p.id || id; cwd = p.cwd || cwd; if (p.source && /vscode|import/i.test(JSON.stringify(p.source)) && p.originator !== 'agent_chat') imported = true; } // threads this window runs through app-server are stamped "vscode" too, with originator agent_chat: its own, not copies
        if (!title && o.type === 'event_msg' && p.type === 'user_message' && !isAutomated(String(p.message || ''))) title = stripContext(String(p.message)).trim().slice(0, 120);
        if (!title && o.type === 'response_item' && p.type === 'message' && p.role === 'user') {
          const t = (p.content || []).map(c => c.text || '').join(' ').trim();
          if (!isAutomated(t) && !/^#\s*AGENTS\.md/i.test(t)) title = stripContext(t).trim().slice(0, 120);
        }
        if (id && cwd && title) break;
      }
    } catch (e) { continue; }
    if (!id) { const m = it.f.match(/([0-9a-f]{8}-[0-9a-f-]{27})\.jsonl$/i); id = m ? m[1] : null; }
    if (!id || (cwd && INTERNAL_DIR.test(cwd))) { headCache.set(it.f, { mtime: it.mtime, info: null }); continue; }
    const info = { agent: 'codex', session_id: id, cwd: cwd || '', project: cwd ? path.basename(cwd) : '', title: title || '(제목 없음)', appTitle: names[id] || null, last_ts: new Date(it.mtime).toISOString(), count: 0, source: imported ? 'import' : 'app' };
    headCache.set(it.f, { mtime: it.mtime, info }); out.push(info);
  }
  return out;
}
function stripContext(t) {
  const s = String(t || ''); const i = s.lastIndexOf(CONTEXT_END); const u = i >= 0 ? s.slice(i + CONTEXT_END.length) : s;
  const v = u.replace(/^\s+/, '');
  const ul = ULTRA_LINES.find(l => v.startsWith(l));
  return ul ? v.slice(ul.length).replace(/^\s+/, '') : u;
}

const AGY_BRAIN = path.join(importHome, '.gemini', 'antigravity-cli', 'brain'); // one folder per conversation id
// Antigravity: the conversations this page ran itself (usage records + the last one per folder), so that a turn the Stop hook
// did not log (stopped, failed, or ended without an answer) can still be picked and resumed, as Claude's and Codex's can.
function agyKnownSessions() {
  const m = new Map();
  const put = (id, cwd, ts) => { if (!id) return; const p = m.get(id); if (p && String(p.last_ts) >= String(ts || '')) return; const c = cwd || (p && p.cwd) || ''; m.set(id, { agent: 'antigravity', session_id: id, cwd: c, project: c ? path.basename(c) : '', title: '(제목 없음)', appTitle: null, last_ts: ts || (p && p.last_ts) || new Date(0).toISOString(), count: 0, source: 'app' }); };
  for (const r of usageLog) if (r.agent === 'antigravity' && r.kind !== 'helper') put(r.session_id, r.cwd, r.ts);
  for (const [k, v] of Object.entries(sessions.byFolder)) if (k.startsWith('antigravity|') && v) put(v.session_id, v.cwd, v.updated);
  return [...m.values()].filter(s => typeof s.session_id === 'string' && /^[0-9a-f-]{20,}$/i.test(s.session_id) && fs.existsSync(path.join(AGY_BRAIN, s.session_id))); // only what agy still has on disk
}
// Every known session (log first, then app files), one record per session id.
function allSessions(includeImports) {
  refresh();
  const apps = claudeAppSessions().concat(codexAppSessions(), agyKnownSessions());
  // A note left in a conversation is filed under that conversation's id with whichever model's name was at hand. It is not a session
  // of that model: it counts with the session that really has this id (known from its own turns, else from the app's own files).
  const owner = new Map();
  for (const e of cache.entries) if (e.session_id && e.role !== 'note' && !owner.has(e.session_id)) owner.set(e.session_id, e.agent);
  for (const a of apps) if (!owner.has(a.session_id)) owner.set(a.session_id, a.agent);
  const byId = new Map();
  for (const e of cache.entries) {
    if (!e.session_id) continue;
    const agent = e.role === 'note' ? owner.get(e.session_id) || e.agent : e.agent;
    const k = `${agent}|${e.session_id}`;
    let s = byId.get(k);
    if (!s) { s = { agent, session_id: e.session_id, cwd: e.cwd || '', project: e.project || '', title: null, firstAnswer: null, first_ts: e.ts, last_ts: e.ts, count: 0, source: 'log' }; byId.set(k, s); }
    s.count++; if (String(e.ts) > String(s.last_ts)) { s.last_ts = e.ts; if (e.cwd) { s.cwd = e.cwd; s.project = e.project || s.project; } } /* a session's folder is the one it used last: a desktop session that began in the app's scratch folder and moved to a project folder is listed under the project folder */ if (String(e.ts) < String(s.first_ts)) s.first_ts = e.ts;
    if (e.role === 'user' && !s.title && !isAutomated(String(e.summary || ''))) s.title = stripContext(String(e.summary)).trim().slice(0, 120);
    if (e.role !== 'user' && e.role !== 'note' && !s.firstAnswer) s.firstAnswer = String(e.summary || '').trim().slice(0, 120);
  }
  // A fork can be opened and resumed before its first turn reaches the history log.
  for (const agent of AGENTS) for (const j of running[agent]) {
    if (j.kind !== 'fork' || !j.root || !j.sessionId) continue;
    const k = agent + '|' + j.sessionId;
    if (!byId.has(k)) byId.set(k, { agent, session_id: j.sessionId, cwd: j.cwd, project: path.basename(j.cwd), title: j.forkName, first_ts: j.startedAt, last_ts: j.startedAt, count: 0, source: 'log' });
  }
  // A session this window ran whose turn ended without an answer (stopped or failed) has nothing in the log: the CLI's hook writes a turn
  // when it ends with an answer. It still belongs to its conversation (a turn moved to a fresh session by the context threshold), or is
  // a conversation of its own (a new conversation stopped at once), so that its request and its stopped or failed card are drawn there.
  for (const [id, q] of Object.entries(sessions.quiet || {})) {
    const k = (q && q.agent) + '|' + id;
    if (!q || !q.agent || byId.has(k)) continue;
    byId.set(k, { agent: q.agent, session_id: id, cwd: q.cwd || '', project: q.cwd ? path.basename(q.cwd) : '', title: q.request || null, firstAnswer: null, first_ts: q.at, last_ts: q.at, count: 0, source: 'log' });
  }
  const appById = new Map(apps.map(a => [`${a.agent}|${a.session_id}`, a]));
  const list = [];
  for (const s of byId.values()) {
    const a = appById.get(`${s.agent}|${s.session_id}`);
    const appFirst = a && a.title !== '(제목 없음)' ? a.title : null;
    list.push({ ...s, title: s.title || appFirst || s.firstAnswer || '(제목 없음)', appTitle: a ? a.appTitle || null : null, firstAnswer: undefined });
  }
  const have = new Set(list.map(s => `${s.agent}|${s.session_id}`));
  for (const s of apps) {
    if (have.has(`${s.agent}|${s.session_id}`)) continue;
    if (s.source === 'import' && !includeImports) continue;
    list.push({ ...s, first_ts: s.last_ts });
  }
  return list.filter(s => !isDeleted(s.session_id, s.last_ts)); // a deleted conversation's sessions (the CLIs keep their own files), unless one went on after the delete: then it counts with its new records only
}
// Conversations = sessions grouped by their root (cross-agent links).
function conversationList(includeImports, limit=200) {
  const groups = new Map();
  for (const s of allSessions(includeImports)) {
    if (codexChildren.children.has(s.session_id)) continue;
    const root = rootOf(s.session_id);
    let g = groups.get(root);
    if (!g) { g = { root, session_id: root, members: [], agents: new Set(), latest: {}, latestTs: {}, title: null, rootTitle: null, appTitle: null, rootAppTitle: null, cwd: '', project: '', last_ts: '', first_ts: null, count: 0, source: 'log', webchat: false }; groups.set(root, g); }
    g.members.push(s.session_id); g.agents.add(s.agent); g.count += s.count; if (s.agent === 'claude') (g.claude || (g.claude = [])).push(s.session_id);
    if (String(s.last_ts) > String(g.last_ts)) { g.last_ts = s.last_ts; }
    if (!g.first_ts || String(s.first_ts) < String(g.first_ts)) { g.first_ts = s.first_ts; g.title = s.title; g.appTitle = s.appTitle || g.appTitle; g.cwd = s.cwd; g.project = s.project; g.source = s.source; }
    if (s.session_id === root) { g.rootTitle = s.title; g.rootAppTitle = s.appTitle || null; g.cwd = s.cwd || g.cwd; g.project = s.project || g.project; }
    if (!(sessions.branchSessions && sessions.branchSessions[s.session_id]) && (!g.latestTs[s.agent] || String(s.last_ts) > String(g.latestTs[s.agent]))) { g.latestTs[s.agent] = s.last_ts; g.latest[s.agent] = s.session_id; }
    if (sessions.created[s.session_id]) g.webchat = true;
  }
  const list = [];
  const links = claudeAppLinks();
  for (const g of groups.values()) {
    const title = g.rootTitle || g.title || '(제목 없음)';
    const name = sessions.names[g.root] || g.rootAppTitle || g.appTitle || shortName(title) || '(이름 없음)';
    const appLinks = {}; for (const m of g.members) if (links[m]) appLinks[m] = links[m].link;
    list.push({ root: g.root, session_id: g.root, members: g.members, agents: AGENTS.filter(a => g.agents.has(a)).concat([...g.agents].filter(a => !AGENTS.includes(a))) /* always in the same order, whichever spoke first */, latest: g.latest, name, named: !!sessions.names[g.root], title, cwd: g.cwd, project: g.project, last_ts: g.last_ts, count: g.count, source: g.source, webchat: g.webchat, pinned: !!sessions.pins[g.root], hidden: !!sessions.hidden[g.root], appLinks, review: sessions.review[g.root] || null, forkOf: sessions.forks[g.root] || null, role: sessions.roles[g.root] || null });
  }
  const childGroups = codexChildren.byConversation(rootOf);
  for (const conv of list) {
    // helper sessions: the threads Codex started by itself, then Claude's subagents (newest first, at most CLAUDE_KIDS)
    const kids = (childGroups.get(conv.root) || []).map(c => ({ ...c, agent: 'codex' }));
    const claude = [];
    for (const sid of (groups.get(conv.root) || {}).claude || []) for (const c of claudeSubFiles.children(sid)) claude.push(c);
    claude.sort((a, b) => b.mtime - a.mtime);
    for (const c of claude.slice(0, CLAUDE_KIDS)) kids.push({ id: c.id, parent: '', name: c.name, last_ts: c.last_ts, depth: 1, agent: 'claude', type: c.type, model: claudeModelName(c.model) || c.model, ...(c.bg ? { bg: true } : {}) });
    if (kids.length) conv.childSessions = kids;
    if (claude.length > CLAUDE_KIDS) conv.childMore = claude.length - CLAUDE_KIDS;
  }
  list.sort((a, b) => (Number(b.pinned) - Number(a.pinned)) || String(b.last_ts).localeCompare(String(a.last_ts)));
  for (const c of list) convNameCache.set(c.root, c.name);
  return list.slice(0, limit);
}
function findConversation(root) { return conversationList(true).find(c => c.root === root) || null; }

// ---------- context handed to the other model ----------
function fmtTurn(e) {
  const who = e.role === 'user' ? `${byLang('사용자', 'User')} → ${NAME[e.agent] || e.agent}` : e.role === 'note' ? byLang('알림', 'Note') : (NAME[e.agent] || e.agent);
  let t = String(e.summary || '');
  if (t.length > CROSS_PER_TURN) t = t.slice(0, CROSS_PER_TURN) + byLang(' …(이하 생략)', ' …(rest left out)');
  return `[${who} · ${String(e.ts).replace('T', ' ').slice(5, 16)} UTC]\n${t}`;
}
function transcriptOf(members, afterTs, beforeTs, keep) {
  const list = cache.entries.filter(e => members.has(e.session_id) && (!afterTs || String(e.ts) > afterTs) && (!beforeTs || String(e.ts) <= beforeTs) && (!keep || keep(e)));
  const blocks = []; let used = 0; let dropped = 0;
  for (let i = list.length - 1; i >= 0; i--) {
    const b = fmtTurn(list[i]);
    if (blocks.length && used + b.length > CROSS_BUDGET) { dropped = i + 1; break; }
    blocks.unshift(b); used += b.length + 2;
  }
  return { text: blocks.join('\n\n'), turns: blocks.length, dropped };
}
// ---------- standing instructions: a global text and one per working folder, prepended to every prompt (never recorded as the user's words) ----------
function instructionsFor(cwd, agent) {
  const s = sessions.settings.instructions || {};
  const pick = x => (x && x.text && x.on !== false && (!x.apply || x.apply === 'both' || x.apply === agent) ? String(x.text).trim() : '');
  return [pick(s.global), pick((s.folders || {})[norm(cwd)])].filter(Boolean).join('\n\n');
}
// The role a conversation plays (set per conversation; a team may override it for one run).
function roleFor(job) {
  if (job.roleOverride && (job.roleOverride.name || job.roleOverride.prompt)) return job.roleOverride;
  const root = job.root || (job.resumeId ? rootOf(job.resumeId) : null);
  const r = root ? sessions.roles[root] : null;
  return r && (r.name || r.prompt) ? r : null;
}
function needsToolsHead(job) {
  if (!job.agentTools || job.debateId) return false;
  if (!job.resumeId) return true; // new session, cross-agent handoff, or soft fork
  const seen = sessions.toolsSeen && sessions.toolsSeen[job.resumeId];
  if (!seen || seen.v !== toolsHeadVer()) return true; // external app session, older prompt version or the other language
  return (seen.n || 0) >= TOOLS_HEAD_REFRESH_TURNS; // periodic refresh in case of long-session compaction
}
function composePrompt(job) {
  const body = job.studio ? job.text : composeBody(job);
  const instr = job.debateId && !job.debateTools ? '' : instructionsFor(job.cwd, job.agent); // a talk-only debate turn carries nothing but the debate prompt; one that may use tools works under the standing instructions
  const role = job.debateId ? null : roleFor(job);
  const parts = [];
  const sendHead = needsToolsHead(job);
  if(job.studio && job.agentTools)parts.push(byLang('[작업공간 도구] work_version으로 이 분기의 코드·역할 맥락·SQLite·Dolt DB·jj 이력·자료목록에 접근할 수 있으며, 기존 창 도구(delegate·read_conversation·leave_note 등)도 함께 사용할 수 있습니다.', '[Workspace tools] work_version reaches this branch\'s code, role context, SQLite and Dolt databases, jj history and material list, and the window tools you already have (delegate, read_conversation, leave_note and the rest) work as well.'));
  job.toolsHeadSent = sendHead;
  const chainEnd = agentLimitsOf().depth > 0 && (job.relayDepth || 0) >= agentLimitsOf().depth; // only when the user set a chain limit
  if (sendHead) parts.push(toolsHead() + (chainEnd ? byLang(' (이 턴은 사용자가 정한 전달 사슬의 끝이라 새 턴을 띄우는 send_to_conversation·delegate는 거부된다.)', ' (This turn is at the end of the relay chain the user set, so send_to_conversation and delegate, which would start a new turn, are refused.)') : ''));
  else if (job.agentTools && !job.debateId && chainEnd) parts.push(byLang('[창 도구] 이 턴은 사용자가 정한 전달 사슬의 끝이라 새 턴을 띄우는 send_to_conversation·delegate는 거부된다.', '[Window tools] This turn is at the end of the relay chain the user set, so send_to_conversation and delegate, which would start a new turn, are refused.'));
  if (job.relayBy === 'agent' && job.relayKind !== 'delegate') parts.push(job.relayKind === 'instruction' ? byLang(INSTRUCTION_RELAY_HEAD, INSTRUCTION_RELAY_HEAD_EN) : byLang(RELAYED_HEAD, RELAYED_HEAD_EN) + (job.agentTools ? byLang(RELAYED_ASK_BACK, RELAYED_ASK_BACK_EN) : '')); // a delegated sub-task carries its own header in its text
  else if (job.relayFrom) parts.push(byLang('[사용자가 다른 대화에서 전달함] 아래 요청은 사용자가 다른 대화 화면에서 이 대화로 직접 보낸 것이다. 사용자의 지시로 따르라.', '[Passed on by the user from another conversation] The request below was sent to this conversation by the user, straight from another conversation\'s screen. Follow it as the user\'s instruction.'));
  if (role) { parts.push(byLang(`[역할] 너는 이 대화에서 '${role.name || '지정된'}' 역할을 맡는다.`, role.name ? `[Role] In this conversation you take the role '${role.name}'.` : '[Role] In this conversation you take the role you were given.') + (role.prompt ? ' ' + String(role.prompt).trim() : '')); job.roleName = role.name || ''; }
  if (instr) { parts.push(instr); job.instr = true; }
  // Antigravity ends a turn the moment a request of its own is refused, so say up front what this turn may not do
  if (job.agent === 'antigravity' && job.mode === 'readonly') parts.push(byLang('[읽기 전용 턴] 이 턴에서는 파일을 고치거나 셸 명령을 실행할 수 없다(요청하면 거부된다). 파일 읽기·검색 도구만 써서 답하라.', '[Read-only turn] In this turn you cannot change files or run shell commands (such requests are refused). Answer with the tools that read and search files only.'));
  if (job.agent === 'antigravity' && job.mode === 'plan') parts.push(byLang('[계획 턴] 이 턴에서는 계획만 세운다. 파일을 고치거나 셸 명령을 실행하지 말고(요청하면 거부된다), 세운 계획은 파일로만 남기지 말고 답변 본문에 그대로 적어라.', '[Planning turn] In this turn you only make a plan. Do not change files or run shell commands (such requests are refused), and write the plan out in the body of your answer, not only in a file.'));
  if (!parts.length) return body;
  const head = byLang('[이 창의 안내와 고정 지시문]\n아래는 이 대화창이 모든 요청에 붙이는 안내와 사용자가 정해 둔 지시다. 사용자의 새 요청은 맨 아래에 있다.\n', '[Notes from this window and standing instructions]\nBelow are the notes this chat window adds to every request and the instructions the user has set. The user\'s new request is at the very bottom.\n') + `${parts.join('\n\n')}\n`;
  return body.includes(CONTEXT_END) ? head + body : head + CONTEXT_END + '\n' + body;
}
function composeBody(job) {
  // job.crossFrom: new session for job.agent, handing over the whole conversation.
  // job.interim: resuming job.agent's own session; pass what the other side said since its last turn.
  const me = NAME[job.agent];
  // Name only the models that spoke in the part being handed over: with three models, "the others" would name one that never took part.
  const spoke = job.members ? [...new Set(cache.entries.filter(e => job.members.has(e.session_id) && e.agent !== job.agent && e.role !== 'user' && e.role !== 'note' && AGENTS.includes(e.agent) && (!job.interim || String(e.ts) > (job.interimFrom || job.interim))).map(e => NAME[e.agent]))] : [];
  const them = spoke.length ? spoke.join('·') : othersOf(job.agent);
  if (job.contextPack) return `${byLang('[이어받은 맥락 묶음]', '[Context carried over]')}\n${job.contextPack}\n${CONTEXT_END}\n${job.text}`; // a long conversation continued in a fresh session (maybeStartFresh)
  if (job.forkFrom) {
    // native fork (Claude --fork-session): the new session already holds the whole original; soft fork: hand over the record up to the cut
    if (job.fork) return `${byLang('[포크] 이 대화는 원본 대화에서 갈라져 나온 새 대화다. 원본의 맥락은 이미 네 세션에 들어 있다. 이 안내는 사용자의 새 요청이 아니다.', '[Fork] This is a new conversation branched off from the original one. The original\'s context is already in your session. This notice is not a new request from the user.')}\n${CONTEXT_END}\n${job.text}`;
    const tr = transcriptOf(job.members, null, job.cutTs);
    if (!tr.turns) return job.text;
    return byLang(`[포크한 대화 맥락]\n아래는 원본 대화에서 ${job.cutTs ? '지정한 지점까지' : '지금까지'} 사용자와 AI가 나눈 내용이다(시간순${tr.dropped ? `, 앞부분 ${tr.dropped}턴 생략` : ''}). 너는 ${me}이고, 이 지점에서 갈라져 나온 새 대화를 이어간다. 이 머리말과 기록은 사용자의 새 요청이 아니다.\n\n--- 대화 기록 시작 ---\n${tr.text}\n--- 대화 기록 끝 ---`,
      `[Context of the conversation this one was forked from]\nBelow is what the user and the AI said in the original conversation ${job.cutTs ? 'up to the chosen point' : 'so far'} (in time order${tr.dropped ? `, the first ${tr.dropped} turns left out` : ''}). You are ${me}, and you carry on the new conversation that branched off at this point. This header and the record are not a new request from the user.\n\n--- Conversation record starts ---\n${tr.text}\n--- Conversation record ends ---`) + `\n${CONTEXT_END}\n${job.text}`;
  }
  if (job.crossFrom) {
    const tr = transcriptOf(job.members, null, null);
    if (!tr.turns) return job.text;
    if (job.crossIndex && tr.dropped) { // a long conversation: the older part as a table of contents (prepareCross)
      const cid = String(job.crossFrom).slice(0, 8);
      const tools = job.agentTools ? byLang(` 앞부분 내용이 필요하면 read_conversation에 conversation="${cid}"와 before(목차 줄 맨 앞의 시각)를 주어 그 이전 기록을 열어라.${job.crossTc ? ' 버전(v…)으로 기록된 턴은 turn_context로 도구 호출과 결과까지 열 수 있다.' : ''}`,
        ` If you need the earlier part, open the records before it with read_conversation, giving conversation="${cid}" and before (the time at the start of a line of the table of contents).${job.crossTc ? ' A turn recorded as a version (v…) can be opened down to its tool calls and results with turn_context.' : ''}`) : '';
      return byLang(`[교차 대화 맥락]\n아래는 사용자와 ${them}가 이 대화에서 나눈 내용이다. 대화가 길어 최근 ${tr.turns}개 기록은 전문으로 싣고, 그 앞 ${tr.dropped}개는 목차로 줄였다. 너는 ${me}이고, 이 맥락을 이어받아 사용자의 새 요청에 답한다. 필요하면 ${them}의 답을 검토·보완하라.${tools} 이 머리말과 기록은 사용자의 새 요청이 아니다.\n\n${job.crossIndex}\n\n--- 최근 대화 기록 시작 ---\n${tr.text}\n--- 대화 기록 끝 ---`,
        `[Context of this conversation so far]\nBelow is what the user and ${them} said in this conversation. It is long, so the latest ${tr.turns} records are given in full and the ${tr.dropped} before them are cut down to a table of contents. You are ${me}: carry this context on and answer the user's new request. Where needed, review and improve ${them}'s answers.${tools} This header and the record are not a new request from the user.\n\n${job.crossIndex}\n\n--- Latest conversation records start ---\n${tr.text}\n--- Conversation record ends ---`) + `\n${CONTEXT_END}\n${job.text}`;
    }
    return byLang(`[교차 대화 맥락]\n아래는 사용자와 ${them}가 이 대화에서 지금까지 나눈 내용이다(시간순${tr.dropped ? `, 앞부분 ${tr.dropped}턴 생략` : ''}). 너는 ${me}이고, 이 맥락을 이어받아 사용자의 새 요청에 답한다. 필요하면 ${them}의 답을 검토·보완하라. 이 머리말과 기록은 사용자의 새 요청이 아니다.\n\n--- 대화 기록 시작 ---\n${tr.text}\n--- 대화 기록 끝 ---`,
      `[Context of this conversation so far]\nBelow is what the user and ${them} have said in this conversation so far (in time order${tr.dropped ? `, the first ${tr.dropped} turns left out` : ''}). You are ${me}: carry this context on and answer the user's new request. Where needed, review and improve ${them}'s answers. This header and the record are not a new request from the user.\n\n--- Conversation record starts ---\n${tr.text}\n--- Conversation record ends ---`) + `\n${CONTEXT_END}\n${job.text}`;
  }
  if (job.interim) {
    // From the start of this model's last turn when that is known (job.interimFrom, attachToConversation): what other models said
    // or noted while that turn ran was never shown to it. Its own requests and answers are in its session already and stay out;
    // notes always count as someone else's (they are filed under the conversation's first model).
    const tr = transcriptOf(job.members, job.interimFrom || job.interim, null, e => e.role === 'note' || e.agent !== job.agent);
    if (!tr.turns) return job.text;
    return byLang(`[그 사이 이 대화에서 오간 내용]\n너(${me})의 ${job.interimFrom ? '지난 턴이 시작된 뒤' : '마지막 답 이후'} 이 대화에서 사용자와 ${them} 사이에 오간 내용과 알림이다${job.interimFrom ? '(지난 턴 중에 이미 전달받은 것이 섞여 있을 수 있다)' : ''}. 참고해서 사용자의 새 요청에 답하라. 이 머리말과 기록은 사용자의 새 요청이 아니다.`,
      `[What was said in this conversation meanwhile]\nWhat passed between the user and ${them} in this conversation, with the notes, ${job.interimFrom ? `since your (${me}) last turn started (some of it may have reached you during that turn already)` : `since your (${me}) last answer`}. Use it in answering the user's new request. This header and the record are not a new request from the user.`) + `\n\n${tr.text}\n${CONTEXT_END}\n${job.text}`;
  }
  return job.text;
}

// ---------- the page's version: an open page learns from it that this server now serves a newer page ----------
const WEB_DIR = path.join(APP_ROOT, 'web');
const versionAssets = new Map([
  ['/versions/studio.js','text/javascript; charset=utf-8'],
  ['/versions/studio.css','text/css; charset=utf-8'],
  ['/versions/code-diff.css','text/css; charset=utf-8'],
  ['/versions/code-diff.js','text/javascript; charset=utf-8'],
  ['/versions/cluster.js','text/javascript; charset=utf-8']
]);
const pageAssets = new Map([
  ['/chat-ui.css', 'text/css; charset=utf-8'],
  ['/chat-ui.js', 'text/javascript; charset=utf-8'],
  ['/context-usage.js', 'text/javascript; charset=utf-8'],
  ['/side-pane.css', 'text/css; charset=utf-8'], // the side pane beside the conversation (tabs: files, later terminal and browser)
  ['/side-pane.js', 'text/javascript; charset=utf-8'],
  ['/side-browser.css', 'text/css; charset=utf-8'], // the side pane's 「브라우저」 tabs (src/server/browser-pane.js)
  ['/side-browser.js', 'text/javascript; charset=utf-8'],
  ['/code-diff.css', 'text/css; charset=utf-8'], // the side pane draws a turn's change with the work record's diff view
  ['/code-diff.js', 'text/javascript; charset=utf-8'],
  // terminal tabs of the side pane (web/side-terminal.js) and xterm.js, which they load the first time a tab opens (web/vendor/xterm/README.md)
  ['/side-terminal.css', 'text/css; charset=utf-8'], ['/side-terminal.js', 'text/javascript; charset=utf-8'],
  ['/vendor/xterm/xterm.css', 'text/css; charset=utf-8'], ['/vendor/xterm/xterm.js', 'text/javascript; charset=utf-8'], ['/vendor/xterm/addon-fit.js', 'text/javascript; charset=utf-8']
].map(([url, type]) => [url, {type, body:fs.readFileSync(path.join(WEB_DIR, url.slice(1)))}]));
// ---------- the pages' language: /i18n.js is web/i18n.js with the chosen language and its dictionary in front ----------
let i18nCache = null;
function i18nScript() {
  const lang = i18n.current(), file = path.join(WEB_DIR, 'i18n.js'), dictFile = path.join(WEB_DIR, 'i18n', `${lang}.json`);
  let stamp = `${lang}|${i18n.chosen()}`;
  try { stamp += '|' + fs.statSync(file).mtimeMs + (lang === 'ko' ? '' : '|' + fs.statSync(dictFile).mtimeMs); } catch (e) { /* a missing file: Korean stays */ }
  if (i18nCache && i18nCache.stamp === stamp) return i18nCache;
  let dict = null, runtime;
  if (lang !== 'ko') { try { dict = JSON.parse(fs.readFileSync(dictFile, 'utf8')); } catch (e) { dict = {}; } }
  try { runtime = fs.readFileSync(file, 'utf8'); } catch (e) { runtime = "window.I18N={lang:'ko',locale:'ko-KR'};window.T=function(s){if(s&&s.raw){var o=s[0];for(var i=1;i<arguments.length;i++)o+=arguments[i]+s[i];return o}return s};"; }
  const body = `window.__I18N_BOOT=${JSON.stringify({ lang, chosen: i18n.chosen(), dict })};\n${runtime}`;
  i18nCache = { stamp, body, etag: '"' + crypto.createHash('sha1').update(body).digest('hex').slice(0, 16) + '"' };
  return i18nCache;
}
let pageBuildId = '';
function pageBuild() {
  if (!pageBuildId) {
    const digest = crypto.createHash('sha1').update(PAGE).update(i18nScript().etag); // a language change is a new page for the pages that are open
    for (const asset of pageAssets.values()) digest.update(asset.body);
    pageBuildId = digest.digest('hex').slice(0,10);
  }
  return pageBuildId;
}

// ---------- SSE ----------
const clients = new Set();
function broadcast(type, data) {
  if (versions && data?.jobId) {
    const version=jobs.get(data.jobId)?.version;
    if(version && (type==='job.start' || type==='job.session' || type==='job.note' || type==='approval.done' ||
        (type==='job.step' && data.step?.kind==='tool') || type==='approval.ask')) {
      const event=type==='approval.ask'?{id:data.id,tool:data.tool,summary:data.summary}:data;
      try {versions.event(version,type,event);} catch(e){console.error('작업 버전 이벤트 저장 실패',e.message);jobs.get(data.jobId).versionError=e.message;}
    }
  }
  // The conversation of a turn can become known only when its session exists (one message sent to several models): the page hears it with the session.
  if (type === 'job.session' && data && !data.root) { const j = jobs.get(data.jobId); if (j && j.root) data = { ...data, root: j.root }; }
  const msg = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) { try { res.write(msg); } catch (e) { clients.delete(res); } }
}
setInterval(() => { for (const res of clients) { try { res.write(': ping\n\n'); } catch (e) { clients.delete(res); } } }, 15000);

// ---------- jobs ----------
const jobs = new Map();
const queues = { claude: [], codex: [], antigravity: [] };
const running = { claude: new Set(), codex: new Set(), antigravity: new Set() }; // jobs running right now, per model (several at once; see blockedBy)
let jobSeq = 0;
// What a restart would cut off. A running or waiting turn counts, and so does work that is under way while no turn runs: a debate
// between two speeches, a team pipeline between two steps, an automatic review about to start, a restore writing files back, a
// digest or summary being written. Each of those holds an entry here for as long as it lasts; its text is what the person who asks
// for a restart is told. /api/meta carries the same answer as "busy" ('' when nothing would be cut off).
const underWay = new Map();
let underWaySeq = 0;
// restarting: a restart was accepted. From then until the exit half a second later no request starts work (the gate at the top of
// the request handler, and readBody for a request whose body was still on its way) and no schedule fires.
let restarting = false;
const STATE_ONLY = /^\/api\/(logout|setting|flag|name|reset)$/; // POSTs that do one synchronous write and start nothing: refusing them would protect nothing, and the page does not read their answer
const underWayRoot = new Map(); // holdWork key -> the conversation the work is for, when it is for one (deleting that conversation waits for it)
function holdWork(why, root) { const k = ++underWaySeq; underWay.set(k, why); if (root) underWayRoot.set(k, root); return () => { underWay.delete(k); underWayRoot.delete(k); }; }
function later(ms, why, fn, root) { const release = holdWork(why, root); setTimeout(() => { release(); fn(); }, ms); return release; } // the timer that starts the next turn of a sequence
function busyReason() {
  for (const j of jobs.values()) if (j.status === 'running' || j.status === 'queued') return T('진행 중인 작업이 끝난 뒤 다시 시작하세요');
  for (const why of underWay.values()) return why;
  return '';
}

// ---------- open a session elsewhere: Claude desktop app link (claude://…) or a terminal window ----------
const CLAUDE_DATA = path.join(importHome, 'AppData', 'Local', 'Claude-Data');
let appLinkCache = { at: 0, map: {} };
function claudeAppLinks() {
  if (Date.now() - appLinkCache.at < 60000) return appLinkCache.map;
  const map = {};
  try {
    for (const app of fs.readdirSync(CLAUDE_DATA)) {
      const base = path.join(CLAUDE_DATA, app, 'claude-code-sessions');
      if (!fs.existsSync(base)) continue;
      const walk = (dir, depth) => { let names = []; try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; } for (const d of names) { const p = path.join(dir, d.name); if (d.isDirectory()) { if (depth < 3) walk(p, depth + 1); } else if (/^local_.*\.json$/.test(d.name)) { try { const o = JSON.parse(fs.readFileSync(p, 'utf8')); if (o.cliSessionId && o.sessionId) map[o.cliSessionId] = { link: `claude://claude.ai/epitaxy/${o.sessionId}`, title: o.title || '', archived: !!o.isArchived }; } catch (e) { /* skip */ } } } };
      walk(base, 0);
    }
  } catch (e) { /* no app data */ }
  appLinkCache = { at: Date.now(), map };
  return map;
}
// A session made by this window (or a terminal) is not in the desktop app's list. `claude --desktop --resume <id>` is the documented
// way to hand one over: the app registers it as local_<same id> on the same transcript file. The CLI refuses to run without a real
// console, so `start` gives it one (minimized; it closes when the CLI exits). Resolves once the app's own index shows the session.
const handOffs = new Map(); // session id -> a hand-over still waiting for the app; a second click shares it instead of starting another CLI
function handOffToClaudeApp(sessionId, dir) {
  if (handOffs.has(sessionId)) return handOffs.get(sessionId);
  if (!fs.existsSync(CLAUDE_BIN)) return { ok: false, error: T('Claude CLI를 찾지 못해 앱으로 넘길 수 없습니다. 터미널로 여세요.') };
  let onDisk = false; // the app can only take over a session whose transcript is on this PC (the shared log also lists other PCs' turns)
  try { onDisk = fs.readdirSync(CLAUDE_PROJECTS).some(d => fs.existsSync(path.join(CLAUDE_PROJECTS, d, sessionId + '.jsonl'))); } catch (e) { /* no projects folder */ }
  if (!onDisk) return { ok: false, error: T('이 Claude 세션의 기록 파일이 이 PC에 없어 앱으로 넘길 수 없습니다(다른 PC에서 만든 대화이거나 기록이 지워졌습니다).') };
  const env = {}; for (const [k, v] of Object.entries(process.env)) if (!/^(CLAUDE|ANTHROPIC)/i.test(k)) env[k] = v; // behave like the user's own terminal
  try {
    const line = `start "" /min /d "${dir}" "${CLAUDE_BIN}" --desktop --resume ${sessionId}`;
    spawn('cmd.exe', ['/c', line], { windowsVerbatimArguments: true, detached: true, stdio: 'ignore', windowsHide: true, env }).unref();
  } catch (e) { return { ok: false, error: T('Claude CLI를 실행하지 못했습니다: {0}', e.message) }; }
  const pending = new Promise(resolve => {
    const t0 = Date.now();
    const tick = () => {
      appLinkCache.at = 0; // re-read the app's index now, not the one-minute cache
      const l = claudeAppLinks()[sessionId];
      if (l) return resolve({ ok: true, how: T('Claude 앱으로 넘김'), link: l.link, handedOff: true });
      if (Date.now() - t0 > 20000) return resolve({ ok: false, error: T('Claude 앱에 넘기는 명령은 보냈지만 20초 안에 등록을 확인하지 못했습니다. 앱이 켜지는 중이거나 그 대화가 다른 터미널에서 열려 있을 수 있습니다. 잠시 뒤 다시 누르거나 터미널로 여세요. 작업 표시줄에 최소화된 claude 창이 남아 있으면 그 창에 실제 이유가 적혀 있습니다.') });
      setTimeout(tick, 700);
    };
    setTimeout(tick, 700);
  });
  handOffs.set(sessionId, pending); pending.then(() => handOffs.delete(sessionId));
  return pending;
}
let codexLinkOk = false;
function codexLinkReady() { // is the codex:// scheme (the Codex desktop app) registered on this PC? Only a yes is remembered.
  if (codexLinkOk) return true;
  try { codexLinkOk = require('child_process').spawnSync('reg.exe', ['query', 'HKCR\\codex', '/ve'], { windowsHide: true, timeout: 8000 }).status === 0; } catch (e) { codexLinkOk = false; }
  return codexLinkOk;
}
function codexRolloutOnDisk(sessionId) { // is this Codex thread's session file on this PC?
  let found = false;
  const walk = (dir, depth) => { if (found) return; let names = []; try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; } for (const d of names) { if (found) return; if (d.isDirectory()) { if (depth < 4) walk(path.join(dir, d.name), depth + 1); } else if (d.name.includes(sessionId) && d.name.endsWith('.jsonl')) found = true; } };
  walk(CODEX_SESSIONS, 0);
  return found;
}
function openElsewhere({ agent, sessionId, cwd, target }) {
  let dir = HOME; // path.resolve() leaves the plain name of a folder that really exists, so nothing in it can break out of the quotes below
  try { if (cwd && fs.statSync(cwd).isDirectory()) dir = path.resolve(cwd); } catch (e) { /* keep HOME */ }
  let links = claudeAppLinks();
  if (target === 'app' && agent === 'claude' && !links[sessionId]) { appLinkCache.at = 0; links = claudeAppLinks(); } // a click decides on the app's index as it is now
  if (target === 'app') {
    if (agent === 'claude' && links[sessionId]) { spawn('cmd.exe', ['/c', 'start', '', links[sessionId].link], { detached: true, stdio: 'ignore', windowsHide: true }).unref(); return { ok: true, how: T('Claude 앱'), link: links[sessionId].link }; }
    if (agent === 'antigravity') return { ok: false, error: T('Antigravity는 이 PC에 데스크톱 앱이 없습니다. 터미널로 여세요.') };
    // the apps take over a conversation as it is on disk: do not hand one over in the middle of a turn
    const busy = busyOf(rootOf(sessionId));
    if (busy.running.length || busy.queued.length) return { ok: false, error: T('이 대화는 지금 창에서 실행 중이거나 대기 중입니다. 끝난 뒤에 넘기세요.') };
    if (agent === 'claude') return handOffToClaudeApp(sessionId, dir);
    if (!codexLinkReady()) return { ok: false, error: T('Codex 데스크톱 앱이 이 PC에 등록되어 있지 않습니다(codex:// 링크 없음). 터미널로 여세요.') };
    if (!codexRolloutOnDisk(sessionId)) return { ok: false, error: T('이 Codex 스레드의 기록 파일이 이 PC에 없어 앱에서 열 수 없습니다(다른 PC에서 만든 대화이거나 기록이 지워졌습니다).') };
    try { spawn('cmd.exe', ['/c', 'start', '', `codex://threads/${sessionId}`], { detached: true, stdio: 'ignore', windowsHide: true }).unref(); } // documented link for a local thread
    catch (e) { return { ok: false, error: T('Codex 앱 링크를 열지 못했습니다: {0}', e.message) }; }
    return { ok: true, how: T('Codex 앱') };
  }
  // A small batch file avoids quoting problems; `start` gives it its own visible console (Windows Terminal when available).
  const bin = agent === 'claude' ? CLAUDE_BIN : agent === 'antigravity' ? AGY_BIN : CODEX_BIN;
  const verb = agent === 'claude' ? '--resume' : agent === 'antigravity' ? '--conversation' : 'resume';
  const tmp = path.join(os.tmpdir(), `agentchat-open-${Date.now().toString(36)}.cmd`);
  try {
    fs.writeFileSync(tmp, `@echo off\r\ntitle ${NAME[agent]} ${sessionId.slice(0, 8)}\r\ncd /d "${dir}"\r\n"${bin}" ${verb} ${sessionId}\r\n`);
    const wt = findWt();
    const line = wt ? `start "" "${wt}" -d "${dir}" cmd /k "${tmp}"` : `start "" cmd /k "${tmp}"`;
    spawn('cmd.exe', ['/c', line], { windowsVerbatimArguments: true, detached: true, stdio: 'ignore', windowsHide: true }).unref();
    return { ok: true, how: wt ? 'Windows Terminal' : T('명령 프롬프트'), cmd: `${path.basename(bin)} ${verb} ${sessionId}` };
  } catch (e) { return { ok: false, error: T('터미널을 열지 못했습니다: {0}', e.message) }; }
}
let wtPath;
function findWt() {
  if (wtPath !== undefined) return wtPath;
  try { const r = require('child_process').spawnSync('where.exe', ['wt.exe'], { encoding: 'utf8', windowsHide: true }); wtPath = (r.stdout || '').split(/\r?\n/).map(s => s.trim()).find(Boolean) || null; } catch (e) { wtPath = null; }
  return wtPath;
}
// ---------- files touched by a turn ----------
const TURN_FILES = path.join(path.dirname(LOG), 'turn-files.jsonl');
const AUTO_EXCLUDES = [
  path.basename(path.dirname(LOG)).toLowerCase() === 'handoff' ? path.dirname(LOG) : LOG,
  STATE_DIR, process.env.AGENTCHAT_MASTER_KEY_FILE && path.dirname(process.env.AGENTCHAT_MASTER_KEY_FILE),
  process.env.NAS_BACKUP_DIR, TOKEN_DIR, path.dirname(TOKEN_FILE), tokenFiles.legacyDirFor(TOKEN_DIR),
  fs.existsSync(path.join(APP_ROOT, 'option-a.local.json')) ? APP_ROOT : null
].filter(Boolean);
function captureTouchedBefore(job, file) {
  if (versions && process.env.WORK_DISABLE_TOUCHED !== '1' && job && file) {
    try { versions.captureBeforeEdit(job, file, AUTO_EXCLUDES); } catch {}
  }
}
function rememberToolFile(job, toolId, file) {
  captureTouchedBefore(job, file);
  if((job.version || job.fileJournal || job.watchedBaselines?.length || job.touchedBefore?.size) && toolId && file) {
    const pending=(job.pendingFileEdits ||= new Map());
    if(!pending.has(toolId))fileJournal?.capture(job.fileJournal,file,'before');
    pending.set(toolId,file);
  }
}
function finishToolFile(job, toolId, ok) {
  const file=job.pendingFileEdits?.get(toolId);
  if(!file)return;
  job.pendingFileEdits.delete(toolId);
  fileJournal?.capture(job.fileJournal,file,ok?'tool':'finish');
  if(ok){(job.editedPaths ||= []).push(file);versionEvent(job,'file.edited',{path:file});try{versions?.watchClaim(job,file);}catch{}}
}
function addFile(job, file, kind, confirmed=false) {
  if (!file) return;
  if(confirmed){fileJournal?.capture(job.fileJournal,file,'tool');(job.editedPaths ||= []).push(file);versionEvent(job,'file.edited',{path:file});try{versions?.watchClaim(job,file);}catch{}}
  const p = String(file).replace(/\\/g, '/');
  job.files = job.files || [];
  const prev = job.files.find(f => f.path.toLowerCase() === p.toLowerCase());
  if (prev) { if (kind === 'delete') prev.kind = 'delete'; return; }
  job.files.push({ path: p, kind: kind || 'edit' });
}
function recordTurnFiles(job) {
  if (!job.files || !job.files.length) return;
  try { fs.appendFileSync(TURN_FILES, JSON.stringify({ ts: job.finishedAt, jobId:job.id, agent: job.agent, session_id: job.sessionId || null, root: job.root || null, cwd: job.cwd, files: job.files }) + '\n'); } catch (e) { /* ignore */ }
}
function turnFilesFor(sessionIds) {
  try { return fs.readFileSync(TURN_FILES, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(r => r && sessionIds.has(r.session_id)); } catch (e) { return []; }
}
// The side pane's file reader (src/server/file-view.js): a conversation reads the files under its working folders and the registered
// project folders, and the files its turn records name; the password folder and the state folder are never read.
// Nor are the vault's files where src/auth/secret-vault.js really keeps them for both state folders it is given (login-auth gets
// STATE_DIR, the backups and file journal WORK_STATE_DIR): the master key (by default <state folder's parent>/agentchat-secrets/
// master.key, that whole folder; a key file named by AGENTCHAT_MASTER_KEY_FILE alone, not the folder it sits in), the encrypted
// vault (secrets.enc.json or AGENTCHAT_VAULT_FILE) and backup-settings.json.
function vaultFiles() {
  const vault = require('../auth/secret-vault'), out = [];
  for (const dir of new Set([STATE_DIR, WORK_STATE_DIR])) {
    const key = vault.masterKeyPath(dir);
    out.push(key, vault.vaultPath(dir), vault.backupSettingsPath(dir));
    if (!(process.env.AGENTCHAT_MASTER_KEY_FILE || '').trim()) out.push(path.dirname(key));
  }
  return out;
}
const fileView = require('./file-view').createFileView({
  isLocal: req => isLoopback(req),
  scope(conv) {
    const folders = new Set(), files = new Set();
    if (conv) {
      const root = rootOf(conv), ids = membersOf(root); ids.add(conv);
      try { refresh(); } catch (e) { /* the log as last read */ }
      for (const e of cache.entries) if (e.cwd && ids.has(e.session_id)) folders.add(e.cwd);
      for (const j of jobs.values()) if (j.cwd && (ids.has(j.sessionId) || jobRoot(j) === root)) folders.add(j.cwd);
      for (const r of turnFilesFor(ids)) { if (r.cwd) folders.add(r.cwd); for (const f of r.files || []) if (f && f.path) files.add(path.resolve(r.cwd || '', String(f.path))); }
      if (versions) try { for (const r of versions.conversationRuns([...ids])) if (r.folder && Array.isArray(r.changedFiles)) for (const f of r.changedFiles) files.add(path.resolve(r.folder, String(f))); } catch (e) { /* no work record */ }
    }
    if (registry) try { for (const g of registry.groups({ virtual: true })) for (const p of g.paths || []) if (p.path) folders.add(p.path); } catch (e) { /* no registry */ }
    return { folders: [...folders], files: [...files] };
  },
  never: () => [STATE_DIR, TOKEN_DIR, path.dirname(TOKEN_FILE), tokenFiles.legacyDirFor(TOKEN_DIR), path.join(APP_ROOT, '접속용 비밀번호'), path.join(APP_ROOT, 'option-a.local.json'), ...vaultFiles()],
  maxText: Number(process.env.AGENTCHAT_FILE_VIEW_MAX_TEXT) || undefined, // tests make the limits small
  maxImage: Number(process.env.AGENTCHAT_FILE_VIEW_MAX_IMAGE) || undefined
});
// ---- the side pane's terminals (src/server/terminals.js): the user's shell, commands a model runs with its terminal tool, Codex's own command output ----
const terminals = require('./terminals').createTerminals({
  provider: require('./terminals').pickProvider({ codexBin: CODEX_BIN, appRoot: APP_ROOT }).provider,
  broadcast: (type, data) => broadcast(type, data), isLocal: req => isLoopback(req),
  remoteInput: () => !!(sessions.settings.sidePane && sessions.settings.sidePane.remoteTerminal === true), // ⚙ 옆 패널 → 다른 기기에서 터미널 입력 허용
  holdWork: why => holdWork(why), defaultCwd: () => defaultCwd(), approve: (job, card) => approvalAsk(job, card), jobRoot: j => jobRoot(j),
  note: (job, note) => broadcast('job.note', { jobId: job.id, note })
});
// the terminal tool goes to the same turns as the settings tool, and only when this PC can start a terminal
function termToolOn(job) { return terminals.on && settingsToolOn(job); }
// The side pane's browser (src/server/browser-pane.js): this PC's Edge (or Chrome) without a window, shown in a 「브라우저」 tab and
// driven from windows opened on this PC (or every signed-in device with ⚙ sidePane.remoteBrowser). Its profile is <state>/browser-profile.
const browserPane = require('./browser-pane').createBrowserPane({
  stateDir: STATE_DIR, port: PORT, tunnelPort: TUNNEL_PORT, isLocal: req => isLoopback(req), lang: () => i18n.current(), log: m => console.log(m),
  allowRemote: () => !!(sessions.settings.sidePane && sessions.settings.sidePane.remoteBrowser), broadcast: (ev, data) => broadcast(ev, data)
});
process.on('exit', () => browserPane.close());
// the models' browser tool goes where the settings tool goes (turns the user sent), when this PC has a browser
const browserToolOn = job => browserPane.available && settingsToolOn(job);
// ---------- the steps of a turn, for the "작업 과정" list above each answer ----------
// What the model did on the way to its answer, in order: thoughts (or their summaries, when the tool sends them), tool calls with
// how they ended, and what it said before going on. Sent live as job.step events and kept per session for finished turns.
// kind: 'think' | 'tool' | 'say' | 'sum' (a one-line summary of the calls before it); state of a tool step: run | done | fail | stop.
const STEPS_DIR = path.join(STATE_DIR, 'steps');
const STEP_MAX = 500;
const SUB_STEP_MAX = 150, SUB_STEP_ALL = 2000; // a subagent's own steps sit under its Agent call: capped per agent and per turn, apart from the turn's own
const stepClip = (s, n) => { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n) + ' …' : s; };
const baseName = p => String(p || '').replace(/\\/g, '/').split('/').filter(Boolean).pop() || '';
const stepsFile = id => path.join(STEPS_DIR, String(id).replace(/[^\w.-]+/g, '_').slice(0, 120) + '.jsonl');
const turnStepStore = require('./turn-step-store').createTurnStepStore(stepsFile);
const { turnEnd } = require('./turn-end'); // job.end: ok | stopped | preempted | cancelled | timeout | error
function stepAdd(job, s, force) {
  if (job.status === 'done' && !force) return null;
  if (turnCtx && job.tc) turnCtx.step(job, s); // the turn's context record keeps every step in full, also past the list's cap
  job.steps = job.steps || [];
  const par = s.parent ? String(s.parent) : '';
  if (par) { const c = job.subSteps || (job.subSteps = new Map()); c.set(par, (c.get(par) || 0) + 1); if (c.get(par) > SUB_STEP_MAX || (job.subStepAll = (job.subStepAll || 0) + 1) > SUB_STEP_ALL) return null; }
  else if ((job.mainSteps = (job.mainSteps || 0) + 1) > STEP_MAX) return null;
  const step = { n: job.steps.length, at: Math.max(0, Date.now() - new Date(job.startedAt || Date.now()).getTime()), kind: s.kind, tool: s.tool || '', label: stepClip(String(s.label || '').replace(/\s+/g, ' ').trim(), 300), detail: stepClip(s.detail || '', s.kind === 'tool' ? 800 : par ? 2000 : 6000), id: s.id ? String(s.id) : '', state: s.state || (s.kind === 'tool' ? 'run' : 'done'), ...(par ? { parent: par } : {}) };
  job.steps.push(step);
  broadcast('job.step', { jobId: job.id, step });
  return step;
}
function stepSayNow(job) { const said = (job.sayBuf || '').trim(); job.sayBuf = ''; if (said) stepAdd(job, { kind: 'say', label: said.split('\n')[0], detail: said }); }
function stepThinkNow(job, text, force) {
  const t = String(text || '').trim(); if (!t) return;
  const first = t.split('\n').map(x => x.replace(/^[#*>\s-]+/, '').replace(/[*\s]+$/, '')).find(Boolean) || t;
  stepAdd(job, { kind: 'think', label: first, detail: t }, force);
}
function stepFlush(job) { if (job.thinkBuf) { const t = job.thinkBuf; job.thinkBuf = ''; stepThinkNow(job, t); } stepSayNow(job); }
// Text the model writes is held back until a tool call shows it was said on the way; what is left at the end is the answer itself.
function stepText(job, text, delta) {
  if (!text) return;
  if (job.thinkBuf) { const t = job.thinkBuf; job.thinkBuf = ''; stepThinkNow(job, t); }
  job.sayBuf = (job.sayBuf || '') + (!delta && job.sayBuf ? '\n\n' : '') + text;
}
function stepThink(job, text) { stepFlush(job); stepThinkNow(job, text); }                 // a whole thought
function stepThinkChunk(job, text) { if (!text) return; if (job.sayBuf && job.sayBuf.trim()) stepSayNow(job); job.thinkBuf = (job.thinkBuf || '') + text; } // a thought arriving in pieces
function stepTool(job, t) { stepFlush(job); return stepAdd(job, { kind: 'tool', tool: t.tool, label: t.label || t.tool, detail: t.detail, id: t.id, state: t.state, input: t.input }); }
function stepEnd(job, id, state, note) {
  if (turnCtx && job.tc && id) turnCtx.toolState(job, String(id), state);
  if (!job.steps || !id) return false;
  for (let i = job.steps.length - 1; i >= 0; i--) {
    const s = job.steps[i]; if (s.kind !== 'tool' || s.id !== String(id)) continue;
    if (s.state !== 'run' && !(state === 'fail' && s.state === 'done')) return true;
    s.state = state; s.ms = Math.max(0, Date.now() - new Date(job.startedAt || Date.now()).getTime() - s.at);
    if (note) s.detail = stepClip(s.detail ? s.detail + ' ' + note : note, 800);
    broadcast('job.step', { jobId: job.id, step: s });
    return true;
  }
  return false;
}
// A subagent's own step (its message carries parent_tool_use_id): kept under its Agent call; the main loop's held text is left alone.
function subStep(job, par, s) { return stepAdd(job, { ...s, parent: par }); }
const stepFirst = t => String(t || '').split('\n').map(x => x.replace(/^[#*>\s-]+/, '').replace(/[*\s]+$/, '')).find(Boolean) || String(t || '');
// The Agent call's step carries what is known of its agent (claude-subagents.js subView); each change goes to the page.
function subStepSync(job, id) {
  const s = job.subs && job.subs.get(id); if (!s || !job.steps) return;
  for (let i = job.steps.length - 1; i >= 0; i--) { const st = job.steps[i]; if (st.kind === 'tool' && st.id === id && !st.parent) { st.sub = claudeSubs.subView(s, claudeModelName); broadcast('job.step', { jobId: job.id, step: st }); return; } }
}
// A turn whose first result waited for a background agent ends when the CLI does (every result read), or CLAUDE_HOLD_MS after it.
const CLAUDE_HOLD_MS = 10 * 60 * 1000;
function claudeHold(job) {
  if (job.claudeHeld) return;
  job.claudeHeld = true;
  job.claudeHoldTimer = setTimeout(() => { if (job.status !== 'done') finishJob(job, claudeFinal(job)); }, CLAUDE_HOLD_MS);
}
// What a Claude turn ends with, from every result line it printed (claude-subagents.js noteResult). A turn already stopped, replaced or
// timed out stays so even when a result line slips out while its process tree is being ended (taskkill takes a moment).
function claudeFinal(job) {
  const a = job.resAcc || { n: 0, texts: [] }, last = a.last || {}, bad = a.lastError;
  const cut = job.timedOut ? T`시간 초과(${timeoutLabel(job.limitMs)})로 중단` : job.preempted ? T('새 요청으로 전환되어 중단') : job.stopped ? T('사용자가 중단') : null;
  const finalText = a.n > 1 ? (a.texts.join('\n\n') || job.text_out) : (typeof last.result === 'string' ? last.result : job.text_out);
  return { ok: !a.error && !cut, error: cut || (a.error ? authHint(String((bad && (bad.result || bad.error)) || T('오류')).slice(0, 400)) : null), finalText, usage: claudeUsage(job, last) };
}
// A short label for one Claude tool call, in the manner of the step rows of the Claude Code desktop app.
function claudeStepOf(c) {
  const i = c.input || {}; const name = String(c.name || 'tool');
  const host = u => { try { return new URL(String(u)).host; } catch (e) { return String(u || ''); } };
  if (name === 'Bash' || name === 'PowerShell') return { label: i.description || stepClip(i.command, 80), detail: i.command || '' };
  if (name === 'Read') return { label: T('파일 읽기 · {0}', baseName(i.file_path)), detail: i.file_path || '' };
  if (name === 'Write') return { label: T('파일 쓰기 · {0}', baseName(i.file_path)), detail: i.file_path || '' };
  if (/^(Edit|MultiEdit|NotebookEdit)$/.test(name)) return { label: T('파일 수정 · {0}', baseName(i.file_path || i.notebook_path)), detail: i.file_path || i.notebook_path || '' };
  if (name === 'Glob') return { label: T('파일 찾기 · {0}', i.pattern || ''), detail: i.path || '' };
  if (name === 'Grep') return { label: T('내용 검색 · {0}', i.pattern || ''), detail: [i.path, i.glob].filter(Boolean).join(' ') };
  if (name === 'WebSearch') return { label: T('웹 검색 · {0}', i.query || ''), detail: '' };
  if (name === 'WebFetch') return { label: T('웹 페이지 읽기 · {0}', host(i.url)), detail: i.url || '' };
  if (name === 'Skill') return { label: T('스킬 불러옴 · {0}', i.skill || ''), detail: i.args || '' };
  if (name === 'Agent' || name === 'Task') return { label: T('하위 에이전트 · {0}', i.description || ''), detail: stepClip(i.prompt, 400) };
  if (name === 'ToolSearch') return { label: T('도구 찾기 · {0}', i.query || ''), detail: '' };
  if (/^Todo|^Task(Create|Update|List|Get)$/.test(name)) return { label: T('할 일 목록 정리'), detail: '' };
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  if (m) return { label: (m[1] === 'agentchat' ? T('창 도구 · ') : m[1] + ' · ') + m[2], detail: stepClip(i.conversation || i.agent || i.instruction || i.message || i.query || '', 300) };
  return { label: name, detail: String(i.command || i.file_path || i.pattern || i.query || i.url || i.description || '') };
}
// The same for the one-line tool summaries Codex and Antigravity runs already produce ({ name, detail }).
function genericStepOf(name, detail) {
  const n = String(name || 'tool'), d = String(detail || '');
  if (n === 'command') return { label: T('명령 실행'), detail: d };
  if (n === 'file_change') return { label: T('파일 변경'), detail: d };
  if (n === 'web_search') return { label: T('웹 검색 · {0}', d), detail: '' };
  if (n === 'view_image') return { label: T('이미지 보기'), detail: d };
  if (n === 'image_gen') return { label: T('이미지 생성'), detail: d };
  const m = /^mcp:([^/]*)\/(.*)$/.exec(n) || /^mcp_([a-z]+)_(.+)$/.exec(n);
  if (m) return { label: (m[1] === 'agentchat' ? T('창 도구 · ') : (m[1] || 'mcp') + ' · ') + (m[2] || ''), detail: d };
  return { label: n, detail: d };
}
// A finished Codex item (exec runner): close the step its "started" event opened, or add one when there was none.
function codexStepDone(job, it) {
  const g = toolSummary('codex', it);
  versionToolResult(job,it.id,it.status,it.aggregated_output || it.result?.content,it.exit_code);
  const bad = it.status === 'failed' || it.status === 'declined' || (it.exit_code != null && it.exit_code !== 0);
  if (!stepEnd(job, it.id, bad ? 'fail' : 'done', it.exit_code ? `(exit ${it.exit_code})` : '')) stepTool(job, { id: it.id, tool: g.name, ...genericStepOf(g.name, g.detail), state: bad ? 'fail' : 'done', input: it });
}
function recordTurnSteps(job) {
  if (job.thinkBuf) { const t = job.thinkBuf; job.thinkBuf = ''; stepThinkNow(job, t, true); }
  job.sayBuf = ''; // what was still held back is the answer
  if (job.subs) { claudeSubs.subsEnd(job, job.ok); for (const id of job.subs.keys()) subStepSync(job, id); if (job.sessionId) claudeSubFiles.forget(job.sessionId); } // agents still marked running end with the turn; the helper list looks again
  if(!versions && !job.steps?.length && job.ok)return; // a turn that was stopped or failed is always kept: the window draws its card from this record after a reload
  for (const s of job.steps||[]) if (s.kind === 'tool' && s.state === 'run') { s.state = job.ok ? 'done' : 'stop'; broadcast('job.step', { jobId: job.id, step: s }); }
  const session=job.sessionId || jobRoot(job);
  if (!session) return;
  try {
    fs.mkdirSync(STEPS_DIR, { recursive: true });
    const safePreview=value=>String(value==null?'':value).slice(0,1200); // kept as written: the CLIs keep the same text in their own session files
    const clip=(value,n)=>String(value==null?'':value).slice(0,n);
    // a turn that did not finish keeps what the window needs to draw it again: the request, why it ended and the text it had received
    const ended=job.ok?{}:{end:job.end||'error',request:clip(job.text,8000),error:clip(job.error,2000),text:clip(job.text_out,20000)};
    turnStepStore.append(session, { ts: job.finishedAt, started: job.startedAt || job.createdAt || null, jobId: job.id, agent: job.agent, session_id: session, root: job.root || null, ok: !!job.ok, ms: job.startedAt ? Math.max(0, new Date(job.finishedAt) - new Date(job.startedAt)) : 0, tail: String(job.text_out || '').replace(/\s+/g, ' ').trim().slice(-80), ...(versions?{request:safePreview(job.text),error:safePreview(job.error),version:job.version||null,journal:job.fileJournal?.id||null}:{}),...ended,steps:job.steps||[] });
  } catch (e) { /* the list is a convenience: a turn never fails over it */ }
}
// what the window draws a stopped or failed turn from (its card after a reload); older records have no end: the page guesses it from the reason
const endedFields = r => (r.ok === false ? { ok: false, end: r.end || null, error: r.error || '', request: r.request || '', text: r.text || '', started: r.started || null, agent: r.agent || '' } : {});
function turnStepsFor(sessionIds) {
  const out = [];
  for (const id of sessionIds) {
    if (id) for (const record of turnStepStore.read(id)) out.push({ ...record });
  }
  return out;
}
function gitDiff(cwd, file) {
  return new Promise(resolve => {
    const absFile = path.resolve(cwd || '', file);
    let workDir = cwd && fs.existsSync(cwd) ? path.resolve(cwd) : '';
    let rel = workDir ? path.relative(workDir, absFile) : '..';
    if (!workDir || rel.startsWith('..') || path.isAbsolute(rel)) {
      const parent = path.dirname(absFile);
      if (!fs.existsSync(parent)) return resolve({ error: T('대상 파일의 폴더를 찾을 수 없습니다') });
      workDir = parent;
      rel = path.basename(absFile);
    }
    const run = (args, cb) => { const c = spawn('git', ['-c', 'safe.directory=*', ...args], { cwd: workDir, windowsHide: true }); let out = '', err = ''; c.stdout.on('data', d => out += d); c.stderr.on('data', d => err += d); c.on('error', () => cb(null, 'git 없음')); c.on('close', code => cb(out, code ? err : null)); };
    run(['rev-parse', '--is-inside-work-tree'], (out, err) => {
      if (err || !/true/.test(out || '')) return resolve({ error: T('git 저장소가 아니라 변경 전후 비교를 만들 수 없습니다'), untracked: true });
      run(['diff', '--no-color', '--', rel], (diff, err2) => {
        if (err2) return resolve({ error: err2.slice(0, 300) });
        if (diff && diff.trim()) return resolve({ diff });
        run(['status', '--porcelain', '--', rel], (st) => {
          if (/^\?\?/.test(st || '')) { let head = ''; try { head = fs.readFileSync(absFile, 'utf8').split('\n').slice(0, 200).join('\n'); } catch (e) { /* ignore */ } return resolve({ newFile: true, content: head }); }
          run(['diff', '--no-color', 'HEAD~1', '--', rel], (d2) => resolve(d2 && d2.trim() ? { diff: d2, note: T('이미 커밋됨: 직전 커밋과의 차이') } : { error: T('변경 내용이 없습니다(이미 커밋되었거나 되돌려졌습니다)') }));
        });
      });
    });
  });
}
// Whether a turn that may edit files gets a git snapshot first: off unless chosen when the work record runs (it keeps its own versions),
// on unless switched off without it. The ⚙ box and the snapshot panel show this value, not the stored one.
function snapshotsOn() { return versions ? sessions.settings.snapshots === true : sessions.settings.snapshots !== false; }
// ---------- snapshots: before a turn that may edit files, the working folder (a git work tree) is saved as a commit under refs/agent-chat/*;
// any turn can later be undone file-wise (commits and branches are left alone; the state right before an undo is saved too) ----------
let snapshots = [];
try { snapshots = JSON.parse(fs.readFileSync(SNAP_FILE, 'utf8')); if (!Array.isArray(snapshots)) snapshots = []; } catch (e) { /* none yet */ }
function saveSnapshots() { try { fs.mkdirSync(STATE_DIR, { recursive: true }); fs.writeFileSync(SNAP_FILE, JSON.stringify(snapshots.slice(-2000), null, 1)); } catch (e) { /* ignore */ } }
function git(args, opts) {
  return new Promise(resolve => {
    let c; try { c = spawn('git', args, { cwd: opts.cwd, env: { ...process.env, ...(opts.env || {}) }, windowsHide: true }); } catch (e) { return resolve({ code: -1, out: Buffer.alloc(0), err: e.message }); }
    const out = [], err = [];
    c.stdout.on('data', d => out.push(d)); c.stderr.on('data', d => err.push(d));
    const t = setTimeout(() => { try { c.kill(); } catch (e) { /* ignore */ } }, opts.timeout || 60000);
    c.on('error', e => { clearTimeout(t); resolve({ code: -1, out: Buffer.alloc(0), err: /ENOENT/.test(e.message) ? 'git이 설치되어 있지 않습니다' : e.message }); });
    c.on('close', code => { clearTimeout(t); resolve({ code, out: Buffer.concat(out), err: Buffer.concat(err).toString('utf8') }); });
  });
}
const GIT_ID = { GIT_AUTHOR_NAME: 'agent-chat', GIT_AUTHOR_EMAIL: 'agent-chat@localhost', GIT_COMMITTER_NAME: 'agent-chat', GIT_COMMITTER_EMAIL: 'agent-chat@localhost' };
async function takeSnapshot(cwd, meta) {
  if (!cwd || !fs.existsSync(cwd)) return { skipped: T('폴더가 없습니다') };
  const top = await git(['rev-parse', '--show-toplevel'], { cwd });
  if (top.code !== 0) return { skipped: /설치/.test(top.err) ? top.err : T('git 저장소가 아닙니다') };
  const repo = top.out.toString('utf8').trim().replace(/\\/g, '/');
  const idx = path.join(os.tmpdir(), `agentchat-idx-${process.pid}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`);
  const env = { ...GIT_ID, GIT_INDEX_FILE: idx };
  try {
    const add = await git(['add', '-A', '--', '.'], { cwd: repo, env, timeout: 180000 });
    if (add.code !== 0) return { skipped: T('git add 실패: {0}', add.err.slice(0, 200)) };
    const wt = await git(['write-tree'], { cwd: repo, env }); if (wt.code !== 0) return { skipped: T('write-tree 실패: {0}', wt.err.slice(0, 200)) };
    const tree = wt.out.toString('utf8').trim();
    const head = await git(['rev-parse', '--verify', '-q', 'HEAD'], { cwd: repo });
    const parent = head.code === 0 ? head.out.toString('utf8').trim() : null;
    const last = [...snapshots].reverse().find(s => s.repo === repo && s.tree === tree);
    let commit = last ? last.commit : null;
    if (!commit) {
      const ct = await git(['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', `agent-chat snapshot: ${String(meta.text || meta.kind || '').slice(0, 80)}`], { cwd: repo, env });
      if (ct.code !== 0) return { skipped: T('commit-tree 실패: {0}', ct.err.slice(0, 200)) };
      commit = ct.out.toString('utf8').trim();
    }
    const rec = { id: `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`, ts: new Date().toISOString(), repo, cwd: String(cwd).replace(/\\/g, '/'), tree, commit, same: !!last, ...meta };
    delete rec.noRecord;
    if (!meta.noRecord) { await git(['update-ref', `refs/agent-chat/${rec.id}`, commit], { cwd: repo }); snapshots.push(rec); saveSnapshots(); }
    return rec;
  } finally { try { fs.unlinkSync(idx); } catch (e) { /* none */ } }
}
function activeJobs() { return [...jobs.values()].filter(j => j.status === 'running'); }
// A restart in the middle of a restore would leave the folder half restored, so a restore counts as work under way.
async function restoreSnapshot(id, dry) {
  if (dry) return restoreSnapshotNow(id, true);
  const snap = snapshots.find(x => x.id === id), owner = snap && (snap.root || snap.sessionId);
  const release = holdWork(T('파일을 되돌리는 중입니다. 끝난 뒤 다시 시작하세요'), owner ? rootOf(owner) : null);
  try { return await restoreSnapshotNow(id, false); } finally { release(); }
}
async function restoreSnapshotNow(id, dry) {
  const s = snapshots.find(x => x.id === id); if (!s) return { error: T('스냅샷이 없습니다') };
  if (!fs.existsSync(s.repo)) return { error: T('폴더가 없습니다: {0}', s.repo) };
  if (activeJobs().some(j => norm(j.cwd).startsWith(norm(s.repo)))) return { error: T('이 폴더에서 작업이 진행 중입니다. 끝난 뒤 되돌리세요.') };
  const cur = await takeSnapshot(s.repo, dry ? { kind: 'preview', noRecord: true } : { kind: 'before-restore', text: `되돌리기 직전 상태 (${s.commit.slice(0, 7)} 로 되돌리기 전)`, sessionId: s.sessionId || null, root: s.root || null });
  if (cur.skipped) return { error: cur.skipped };
  const diff = await git(['diff', '--name-status', '--no-renames', '-z', s.commit, cur.commit], { cwd: s.repo });
  if (diff.code !== 0) return { error: T('git diff 실패: {0}', diff.err.slice(0, 200)) };
  const parts = diff.out.toString('utf8').split('\0').filter(Boolean); const changes = [];
  for (let i = 0; i + 1 < parts.length; i += 2) changes.push({ status: parts[i][0], path: parts[i + 1] });
  if (dry) return { ok: true, dry: true, snapshot: s, changes: changes.slice(0, 500), total: changes.length };
  let restored = 0, deleted = 0; const errors = [];
  for (const c of changes.slice(0, 5000)) {
    const abs = path.join(s.repo, c.path);
    try {
      if (c.status === 'A') { fs.rmSync(abs, { force: true }); deleted++; }
      else { const blob = await git(['cat-file', 'blob', `${s.commit}:${c.path}`], { cwd: s.repo }); if (blob.code !== 0) { errors.push(c.path); continue; } fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, blob.out); restored++; }
    } catch (e) { errors.push(`${c.path}: ${e.message}`); }
  }
  s.restoredAt = new Date().toISOString(); saveSnapshots();
  broadcast('snapshot.restored', { id: s.id, repo: s.repo, restored, deleted, undo: cur.id });
  return { ok: true, restored, deleted, errors: errors.slice(0, 20), total: changes.length, undo: cur.id };
}
// refs older than 45 days are dropped so the repositories do not keep every old tree forever
setTimeout(async () => {
  const cutoff = Date.now() - 45 * 86400000; const old = snapshots.filter(s => new Date(s.ts).getTime() < cutoff);
  for (const s of old) { try { await git(['update-ref', '-d', `refs/agent-chat/${s.id}`], { cwd: s.repo }); } catch (e) { /* ignore */ } }
  if (old.length) { snapshots = snapshots.filter(s => new Date(s.ts).getTime() >= cutoff); saveSnapshots(); }
}, 20000);
function toolSummary(agent, item) {
  if (agent === 'claude') {
    const i = item.input || {};
    const d = i.command || i.file_path || i.pattern || i.query || i.url || i.description || '';
    return { name: item.name, detail: String(d).slice(0, 200) };
  }
  if (item.type === 'command_execution') return { name: 'command', detail: String(item.command || '').slice(0, 200) + (item.exit_code != null ? ` (exit ${item.exit_code})` : '') };
  if (item.type === 'file_change') return { name: 'file_change', detail: (item.changes || []).map(c => `${c.kind || ''} ${c.path || ''}`).join(', ').slice(0, 200) };
  if (item.type === 'mcp_tool_call') return { name: `mcp:${item.server || ''}/${item.tool || ''}`, detail: '' };
  if (item.type === 'web_search') return { name: 'web_search', detail: String(item.query || '').slice(0, 200) };
  return { name: item.type || 'item', detail: '' };
}

function buildCommand(job) {
  const { agent, cwd, mode, resumeId, fork, model, effort } = job;
  if (agent === 'claude') {
    const args = ['-p', '--output-format', 'stream-json', '--verbose'];
    // The modes are Claude Code's own (the user's decision, 2026-12-10: as the stock programs, plus one mode that asks nothing):
    // safe: edits are approved automatically by this server, everything else (shell commands, web, MCP) is asked in the page;
    // auto: Claude Code's auto mode, where its own reviewer lets safe steps run and stops risky ones; what it still asks about is a card.
    //   Where auto mode is not offered (plan, model, fast mode) the CLI falls back to its default permissions and the page asks as in safe;
    // bypass (권한 무시): bypassPermissions, nothing is asked, and whatever is asked anyway is allowed here without a card (/api/approval/ask);
    // readonly: no edits or shell at all; plan: planning only. The window's own tools (mcp__agentchat) decide for themselves by mode.
    // The shell is two tools: on Windows Claude Code runs commands with PowerShell, not Bash, so both are named in each list.
    if (mode === 'plan') args.push('--permission-mode', 'plan');
    else if (mode === 'readonly') args.push('--permission-mode', 'manual', '--disallowedTools', 'Edit', 'Write', 'NotebookEdit', 'Bash', 'PowerShell');
    else if (mode === 'auto') args.push('--permission-mode', 'auto', '--allowedTools', 'mcp__agentchat');
    else if (mode === 'bypass') args.push('--permission-mode', 'bypassPermissions');
    else args.push('--permission-mode', 'manual');
    if (model) args.push('--model', model);
    if (effort) args.push('--effort', effort);
    if (resumeId) { args.push('--resume', resumeId); if (fork) args.push('--fork-session'); }
    const servers = {};
    if (fs.existsSync(APPROVAL_MCP)) { servers.approvals = { command: process.execPath, args: [APPROVAL_MCP] }; args.push('--permission-prompt-tool', 'mcp__approvals__ask'); }
    if (fs.existsSync(AGENTCHAT_MCP)) { servers.agentchat = { command: process.execPath, args: [AGENTCHAT_MCP], env: { AGENT_CHAT_PORT: String(PORT), AGENT_CHAT_JOB: job.id, ...projEnv(job), ...(job.studio?{WORK_CAP:job.studio.cap}:shouldVersion(job.cwd)?{WORK_CONTEXT_INDEX:'1'}:{}), ...(job.branchKey?{WORK_BRANCH_KEY:job.branchKey}:{}), ...(tcToolOn(job)?{AGENT_CHAT_TURN_CONTEXT:'1'}:{}), ...(settingsToolOn(job)?{AGENT_CHAT_SETTINGS:'1'}:{}), ...(termToolOn(job)?{AGENT_CHAT_TERMINAL:'1'}:{}), ...(browserToolOn(job)?{AGENT_CHAT_BROWSER:'1'}:{}) } }; job.agentTools = true; }
    if (Object.keys(servers).length) args.push('--mcp-config', JSON.stringify({ mcpServers: servers }));
    // Messages from the other models' turns reach this one through its session inbox (agent-messages.js); a -p session takes them
    // without a person to approve them only with this setting.
    if (job.agentTools) args.push('--settings', JSON.stringify({ crossSessionInbound: 'accept' }));
    return { bin: CLAUDE_BIN, args }; // prompt goes in on stdin
  }
  if (agent === 'antigravity') {
    job.agyPrint = agyPrintFor(job);
    if (!job.agyPrint) { if (fs.existsSync(AGENTCHAT_MCP)) job.agentTools = true; return { bin: AGY_BIN, args: ['acp'] }; } // the turn runs over ACP: see startAgyAcp
    // Print-mode fallback (AGY_PRINT=1). One turn per process: the prompt goes in as a stream-json user event on stdin; events come back as NDJSON.
    // Print mode cannot ask: a command or an out-of-folder file access is refused and the turn ends there. `--mode plan` does nothing while
    // slash commands are off and `--mode auto` is not offered to every account, so read-only and plan turns are held back by deny rules.
    const args = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--disable-slash-commands', '--mode', 'accept-edits'];
    const only = {}; // settings for this run only (never saved)
    if (process.env.AGY_ALLOW_CREDITS !== '1') only.useG1Credits = false; // subscription quota only
    if (mode === 'plan' || mode === 'readonly') only.permissions = { deny: ['write_file(*)', 'command(*)'] };
    if (Object.keys(only).length) args.push('--settings', JSON.stringify(only));
    if (model) args.push('--model', model);
    if (effort && !/-(low|medium|high|max)$/.test(model || '')) args.push('--effort', effort);
    if (resumeId) args.push('--conversation', resumeId);
    return { bin: AGY_BIN, args, stdinJson: true };
  }
  const args = ['exec', '--json', '--skip-git-repo-check'];
  // codex exec cannot ask: safe stays in the workspace-write sandbox and Codex turns down what would leave it; auto is Codex's own
  // automatic review (--approve-for-me); bypass (권한 무시) runs with no sandbox and no approvals at all
  if (mode === 'safe') args.push('--sandbox', 'workspace-write');
  else if (mode === 'auto') args.push('--approve-for-me');
  else if (mode === 'bypass') args.push('--dangerously-bypass-approvals-and-sandbox');
  else args.push('--sandbox', 'read-only');
  if (model) args.push('-m', model);
  if (effort) args.push('-c', `model_reasoning_effort="${effort}"`);
  args.push(...codexToolArgs(job));
  if (!resumeId) for (const a of job.attachments || []) if (IMAGE_TYPES.test(a.type)) args.push('-i', a.path); // Codex attaches images to a new thread's first prompt
  if (resumeId) args.push('resume', resumeId, '-');
  else args.push('-C', cwd, '-');
  return { bin: CODEX_BIN, args }; // '-' = prompt from stdin
}

// The conversation tools for Codex (agentchat-mcp.js), given per run through config overrides (TOML values).
// Approval mode "approve": Codex does not ask about these tools; the chat server itself decides what a turn may send or stop
// (a read-only turn may not), the same for both Codex runners.
function codexToolArgs(job) {
  if (!fs.existsSync(AGENTCHAT_MCP)) return [];
  const q = s => JSON.stringify(String(s).replace(/\\/g, '/'));
  job.agentTools = true;
  return ['-c', `mcp_servers.agentchat.command=${q(process.execPath)}`, '-c', `mcp_servers.agentchat.args=[${q(AGENTCHAT_MCP)}]`, '-c', `mcp_servers.agentchat.env={AGENT_CHAT_PORT=${q(String(PORT))},AGENT_CHAT_JOB=${q(job.id)},AGENT_CHAT_KEY=${q(jobKey(job))}${job.studio?',WORK_CAP='+q(job.studio.cap):shouldVersion(job.cwd)?',WORK_CONTEXT_INDEX="1"':''}${job.branchKey?',WORK_BRANCH_KEY='+q(job.branchKey):''}${tcToolOn(job)?',AGENT_CHAT_TURN_CONTEXT="1"':''}${settingsToolOn(job)?',AGENT_CHAT_SETTINGS="1"':''}${termToolOn(job)?',AGENT_CHAT_TERMINAL="1"':''}${browserToolOn(job)?',AGENT_CHAT_BROWSER="1"':''}}`, '-c', 'mcp_servers.agentchat.tool_timeout_sec=1560', '-c', 'mcp_servers.agentchat.default_tools_approval_mode="approve"'];
}
// ---------- Codex through `codex app-server` (codex-appserver.js) ----------
// The same turn as `codex exec`, except that Codex can ask and wait for an answer: commands and patches that leave the sandbox,
// MCP prompts such as "Allow Codex to use <app>?" (computer use). Those questions become approval cards in the page (approvalAsk).
// settings.codexRunner = 'exec' goes back to the old runner, which cannot ask, so Codex turns every such request down itself.
let codexRunner = null;
try {
  codexRunner = require('./codex-appserver.js').createCodexAppServer({
    bin: CODEX_BIN, clientInfo: { name: 'agent_chat', title: 'Agent Chat', version: '1.0.0' }, timeoutMs: job => (job.limitMs = turnTimeoutMs()),
    spawnArgs: job => codexToolArgs(job),
    spawnEnv: job => cleanChildOverrides({ AGENT_CHAT_PORT: String(PORT), AGENT_CHAT_JOB: job.id, AGENT_CHAT_KEY: jobKey(job), ...projEnv(job), MCP_TOOL_TIMEOUT: process.env.MCP_TOOL_TIMEOUT || '1800000' }),
    imagesOf: job => (job.attachments || []).filter(a => a && a.path && IMAGE_TYPES.test(a.type)).map(a => a.path),
    onSession: (job, id, thread, settings) => { if(settings?.model)job.modelSeen=settings.model; versionEvent(job,'agent.ready',settings||{}); job.sessionId = id; linkSession(job); broadcast('job.session', { jobId: job.id, sessionId: id }); },
    onText: (job, text) => { broadcast('job.text', { jobId: job.id, text }); stepText(job, text); },
    onTool: (job, t) => {
      if (t.name === 'command' && t.id) { if (t.started) terminals.execStart(job, t.id, (t.input && t.input.command) || t.detail); else terminals.execEnd(job, t.id, t.exitCode, t.output); } // 「실행 출력」 in the side pane
      if(!t.started)versionToolResult(job,t.id,t.failed?'fail':'done',t.output,t.exitCode);
      broadcast('job.tool', { jobId: job.id, name: t.name, detail: t.detail, started: !!t.started });
      if (t.started) stepTool(job, { id: t.id, tool: t.name, ...genericStepOf(t.name, t.detail), input: t.input });
      else if (!stepEnd(job, t.id, t.failed ? 'fail' : 'done')) stepTool(job, { id: t.id, tool: t.name, ...genericStepOf(t.name, t.detail), state: t.failed ? 'fail' : 'done', input: t.input });
    },
    onThink: (job, text) => stepThink(job, text),
    onExecOutput: (job, itemId, delta) => terminals.execOutput(job, itemId, delta),
    onNote: (job, note) => broadcast('job.note', { jobId: job.id, note }),
    onCompaction: (job, reason) => {
      if (!job.studio && !shouldVersion(job.cwd)) return;
      try {
        const proj = job.studio?.p || versions.manifest(job.cwd)?.project_id || versions.db.prepare('SELECT project FROM spaces WHERE folder=?').get(fs.realpathSync(job.cwd))?.project || '__global__';
        const convKey = job.studio ? ('studio-task:' + job.studio.task) : (job.root || job.sessionId || job.cwd);
        versions.contextIndex.markCompaction({ projectId: proj, convRoot: convKey, sessionId: job.sessionId || job.resumeId, agent: 'codex', reason: 'codex_' + reason });
      } catch {}
    },
    onFileStart: (job,file) => { captureTouchedBefore(job, file); fileJournal?.capture(job.fileJournal,file,'before'); },
    onFile: (job, file, kind) => addFile(job, file, kind, true),
    onContext: (job, c) => { if (c.window) ctxUsage.noteWindow('codex', job.modelSeen || job.model, c.window, 'app-server'); ctxLive(job, c.used, c.window); },
    onLimits: rl => { // pushed after every model call: keep what a sparse update leaves out, and tell the page only when something moved
      if (rl.limitId && rl.limitId !== 'codex') return;
      const lim = normalizeCodexLive(rl); const cur = limits.codex;
      if (!Object.keys(lim.windows).length) return;
      if (cur) { lim.windows = { ...(cur.windows || {}), ...lim.windows }; if (!lim.plan) lim.plan = cur.plan || ''; if (lim.credits == null && cur.credits != null) lim.credits = cur.credits; }
      const same = cur && JSON.stringify(cur.windows) === JSON.stringify(lim.windows) && String(cur.credits || '') === String(lim.credits || '') && (cur.plan || '') === (lim.plan || '');
      if (!same) noteLimits('codex', lim);
    },
    ask: (job, card) => approvalAsk(job, card),
    cancelAsk: (job, requestId) => { for (const a of approvalsOf(job.id)) if (a.requestId === requestId) approvalDecide(a.id, false, false, T('Codex가 요청을 거두었습니다')); },
    recall: (job, key) => codexAllowed(job, key),
    remember: (job, key, scope, label) => codexAllow(job, key, scope, label),
    finish: (job, r) => { terminals.jobEnded(job); finishJob(job, r); },
  });
} catch (e) { console.error('codex-appserver.js를 읽지 못했습니다. Codex는 exec 방식으로 실행합니다:', e.message); }

// ---------- window defaults: what "기본" means in the pickers for each tool, and the composer's starting choices. Stored with the other settings, so every device shares them. ----------
function defaultsOf() { const d = sessions.settings.defaults; return d && typeof d === 'object' ? d : {}; }
// The default working folder: ⚙ 「창을 처음 열었을 때 → 작업 폴더」 (settings.defaults.cwd) → AGENTS_DEFAULT_CWD → the user's home folder.
// One that is not a folder (any more) is skipped for the next, so a fresh install's first message is never refused for its folder;
// each skipped value is reported once on the console.
const cwdSkipped = new Set();
function defaultCwd() {
  for (const [from, c] of [['⚙ settings.defaults.cwd', defaultsOf().cwd], ['AGENTS_DEFAULT_CWD', DEFAULT_CWD_ENV]]) {
    if (!c) continue;
    try { if (fs.statSync(c).isDirectory()) return c; } catch (e) { /* gone: try the next */ }
    if (!cwdSkipped.has(from + '\0' + c)) { cwdSkipped.add(from + '\0' + c); console.log(`기본 작업 폴더를 건너뜁니다(폴더가 없음): ${from} = ${c}`); }
  }
  return HOME;
}
// the window's commit settings for auto-push (studio/vcs/studio-catalog.js runAutoPush reads versions.commitCredit)
if (versions) versions.commitCredit = () => sessions.settings.commit || {};
// an auto-push that still failed after its retry is shown in every open window, not only kept in the push log
if (versions) versions.onAutoPushFail = x => broadcast('autopush.failed', { folder: x.folder || '', project: x.project || '', error: String(x.error || '').slice(0, 300), retried: !!x.retried });
// ---------- the settings routes' work, shared with the models' settings tool (agent-settings.js) ----------
// What the page sends and what a model changes are checked and stored the same way. Each returns { error } or { ok, ... }.
function applySetting(b) {
  if (typeof b.autoName === 'boolean') sessions.settings.autoName = b.autoName;
  if (typeof b.snapshots === 'boolean') sessions.settings.snapshots = b.snapshots;
  if (b.lang !== undefined) { // the UI language of every page and of the server's messages: '' automatic, 'ko', 'en'
    const l = i18n.SUPPORTED.includes(b.lang) ? b.lang : '';
    if (l) sessions.settings.lang = l; else delete sessions.settings.lang;
    i18n.setLang(l); pageBuildId = ''; broadcast('meta.changed', {});
  }
  if (b.parallel != null && Number.isFinite(Number(b.parallel))) { sessions.settings.parallel = Math.min(Math.max(Math.round(Number(b.parallel)), 1), 4); pump(); } // 1-4, as the screen offers
  if (b.turnTimeoutMin != null && TURN_LIMITS.includes(Number(b.turnTimeoutMin))) { if (Number(b.turnTimeoutMin)) sessions.settings.turnTimeoutMin = Number(b.turnTimeoutMin); else sessions.settings.turnTimeoutMin = 0; }
  if (MISSED_CHOICES.includes(b.missedRuns)) { if (b.missedRuns === 'skip') delete sessions.settings.missedRuns; else sessions.settings.missedRuns = b.missedRuns; }
  if (b.contextResetTokens != null && Number.isFinite(Number(b.contextResetTokens))) sessions.settings.contextResetTokens = Math.max(0, Math.round(Number(b.contextResetTokens)));
  if (typeof b.reviewPrompt === 'string') { const t = b.reviewPrompt.trim().slice(0, 2000); if (t) sessions.settings.reviewPrompt = t; else delete sessions.settings.reviewPrompt; }
  if (b.codexRunner === 'appserver' || b.codexRunner === 'exec') sessions.settings.codexRunner = b.codexRunner; // how Codex turns run: with approval cards, or the old exec runner
  if (b.agentLimits && typeof b.agentLimits === 'object') { // limits on models handing work to each other: 0 or empty = none (the default)
    const cur = { ...(sessions.settings.agentLimits || {}) }, x = b.agentLimits;
    const put = (k, max) => { if (x[k] === undefined) return; const v = Math.round(Number(x[k])); if (x[k] === '' || x[k] === null || !Number.isFinite(v) || v <= 0) delete cur[k]; else cur[k] = Math.min(v, max); };
    put('depth', 20); put('perTurn', 100); put('reserve5h', 100); put('reserveWeek', 100);
    if (Object.keys(cur).length) sessions.settings.agentLimits = cur; else delete sessions.settings.agentLimits;
  }
  if (typeof b.codexAllowRemove === 'string') delete codexAllowHere()[b.codexAllowRemove]; // withdraw one of this PC's "always allow" entries
  if (b.defaults && typeof b.defaults === 'object') { // the window's defaults: a model and effort per tool, the composer's starting agent and permission, the default folder
    const cur = { ...defaultsOf() }, x = b.defaults;
    for (const a of AGENTS) if (x[a] && typeof x[a] === 'object') {
      const t = { ...(cur[a] || {}) };
      if (typeof x[a].model === 'string' && /^[a-z0-9._\-]{0,80}$/i.test(x[a].model)) t.model = x[a].model;
      if (typeof x[a].effort === 'string' && EFFORT_RE.test(x[a].effort)) t.effort = a === 'antigravity' ? '' : x[a].effort;
      cur[a] = t;
    }
    if (['claude', 'codex', 'antigravity', 'both'].includes(x.agent)) cur.agent = x.agent;
    if (MODES.includes(x.mode)) cur.mode = x.mode;
    if (typeof x.cwd === 'string') {
      const c = x.cwd.trim();
      if (!c) delete cur.cwd;
      else { let ok = false; try { ok = fs.statSync(c).isDirectory(); } catch (e) { /* not there */ } if (!ok) return { error: T`폴더가 없습니다: ${c}` }; cur.cwd = c; }
    }
    sessions.settings.defaults = cur; broadcast('meta.changed', {});
  }
  if (b.sidePane && typeof b.sidePane === 'object') { // ⚙ 옆 패널: whether another device may type into this PC's terminals (off unless true)
    const cur = { ...(sessions.settings.sidePane || {}) };
    if (typeof b.sidePane.remoteTerminal === 'boolean') { if (b.sidePane.remoteTerminal) cur.remoteTerminal = true; else delete cur.remoteTerminal; broadcast('meta.changed', {}); }
    if (Object.keys(cur).length) sessions.settings.sidePane = cur; else delete sessions.settings.sidePane;
  }
  if (b.commit && typeof b.commit === 'object') { // who a commit credits (studio/vcs/coauthors.js): each user's own choice, the same for every model
    const cur = { ...(sessions.settings.commit || {}) }, x = b.commit;
    if (x.author === 'model' || x.author === 'owner') cur.author = x.author;
    if (typeof x.credit === 'boolean') cur.credit = x.credit;
    if (typeof x.owner === 'string') {
      const o = x.owner.trim();
      if (!o) delete cur.owner;
      else { const p = require('../studio/vcs/coauthors').parseOwner(o); if (!p) return { error: T`커밋 주인은 「이름 <이메일>」 모양이어야 하고, 모델의 주소는 쓸 수 없습니다: ${o}` }; cur.owner = `${p.name} <${p.email}>`; }
    }
    if (cur.author !== 'model') delete cur.author; // the defaults (the owner authors, credit on) are not stored
    if (cur.credit !== false) delete cur.credit;
    if (Object.keys(cur).length) sessions.settings.commit = cur; else delete sessions.settings.commit;
  }
  if (b.sidePane && typeof b.sidePane === 'object' && typeof b.sidePane.remoteBrowser === 'boolean') { // the side pane's browser: driven from other devices too (off: this PC only)
    const cur = { ...(sessions.settings.sidePane || {}) };
    if (b.sidePane.remoteBrowser) cur.remoteBrowser = true; else delete cur.remoteBrowser;
    if (Object.keys(cur).length) sessions.settings.sidePane = cur; else delete sessions.settings.sidePane;
    browserPane.settingChanged(); broadcast('meta.changed', {});
  }
  saveSessions();
  return { ok: true };
}
function setInstructions(b) {
  const s = sessions.settings.instructions = sessions.settings.instructions || { global: null, folders: {} };
  s.folders = s.folders || {};
  const apply = ['both', ...AGENTS].includes(b.apply) ? b.apply : 'both'; // 'both' has always meant every model
  const text = String(b.text || '').trim().slice(0, 4000);
  if (b.scope === 'global') s.global = text ? { text, on: b.on !== false, apply } : null;
  else {
    const cwd = String(b.cwd || '').trim(); if (!cwd) return { error: 'cwd required' };
    if (b.remove || !text) delete s.folders[norm(cwd)]; else s.folders[norm(cwd)] = { cwd, text, on: b.on !== false, apply };
  }
  saveSessions();
  return { ok: true };
}
function setConvRole(root, b) {
  const name = String(b.name || '').trim().slice(0, 40), prompt = String(b.prompt || '').trim().slice(0, 2000);
  if (!name && !prompt) delete sessions.roles[root]; else sessions.roles[root] = { name, prompt };
  saveSessions(); broadcast('conv.role', { root, role: sessions.roles[root] || null });
  return { ok: true, role: sessions.roles[root] || null };
}
function setConvReview(root, b) {
  const mode = ['off', 'codex', 'claude', 'antigravity', 'both'].includes(b.mode) ? b.mode : 'off';
  const okModel = v => (/^[a-z0-9.\-]{0,40}$/i.test(String(v || '')) ? String(v || '') : '');
  const okEffort = v => (EFFORT_RE.test(String(v || '')) ? String(v || '') : '');
  if (mode === 'off') delete sessions.review[root];
  else sessions.review[root] = { mode, perm: b.perm === 'safe' ? 'safe' : 'readonly', models: Object.fromEntries(AGENTS.map(a => [a, okModel(b.models && b.models[a])])), efforts: Object.fromEntries(AGENTS.map(a => [a, okEffort(b.efforts && b.efforts[a])])) };
  saveSessions();
  broadcast('conv.review', { root, review: sessions.review[root] || null });
  return { ok: true, root, review: sessions.review[root] || null };
}
function setConvFlags(root, b) {
  if (typeof b.pinned === 'boolean') { if (b.pinned) sessions.pins[root] = true; else delete sessions.pins[root]; }
  if (typeof b.hidden === 'boolean') { if (b.hidden) sessions.hidden[root] = new Date().toISOString(); else delete sessions.hidden[root]; }
  saveSessions();
  return { ok: true, root, pinned: !!sessions.pins[root], hidden: !!sessions.hidden[root] };
}
// ---------- deleting a conversation (POST /api/delete: the page's 「대화 삭제」; not offered to the models) ----------
// The conversation = its root and every session filed under it (all models of a shared conversation, fresh-session continuations,
// delegated and branch sessions). Forks are conversations of their own and stay. A tombstone comes first: sessions.deleted[id] = the
// time of the delete, and every log entry of that session at or before it is left out from then on (rebuild, allSessions); a turn on
// the same session after that time (say, continued in the CLI's own app) is a new conversation that holds only the new records.
// Then the stores are purged (purgeDeleted); sessions.deletePending keeps what is still to do, and the next start finishes it.
// Kept on purpose: the CLIs' own session files, the work versions (the projects' file history), snapshots, the usage ledger, digests,
// backups and the merge notes (merge-log.jsonl).
const convDelete = require('./conversation-delete');
function convBusyReason(root, members) {
  const mine = id => !!id && (members.has(id) || rootOf(id) === root);
  for (const j of jobs.values()) if ((j.status === 'running' || j.status === 'queued') && [jobRoot(j), j.root, j.sessionId, j.kind === 'fork' ? '' : j.resumeId, j.teamMember].some(mine)) return T('이 대화에서 진행 중이거나 기다리는 턴이 있습니다. 끝나거나 멈춘 뒤 삭제하세요');
  for (const a of approvals.values()) { const j = jobs.get(a.jobId); if (j && [jobRoot(j), j.sessionId].some(mine)) return T('이 대화에 답을 기다리는 승인 카드가 있습니다. 답한 뒤 삭제하세요'); }
  for (const d of debates.values()) if (d.status !== 'done' && mine(d.root)) return T('이 대화에서 토론이 진행 중입니다. 끝나거나 중단한 뒤 삭제하세요');
  for (const r of teamRuns.values()) if (r.status !== 'done' && ((r.members || []).some(m => mine(m.root)) || mine(r.mergeRoot))) return T('이 대화가 맡은 팀 작업이 진행 중입니다. 끝나거나 중단한 뒤 삭제하세요');
  for (const r of underWayRoot.values()) if (mine(r)) return T('이 대화에서 진행 중인 작업(자동 검토 대기, 되돌리기, 요약 등)이 있습니다. 끝난 뒤 삭제하세요');
  return '';
}
// Schedules and teams that name the conversation: the user removes or changes those first (nothing else is changed behind their back).
function convReferences(root, members) {
  const mine = id => !!id && (members.has(id) || rootOf(id) === root);
  const out = [];
  for (const s of sessions.schedules) if (s && s.kind === 'prompt' && s.conv === 'same' && mine(s.root)) out.push(T('예약 「{0}」', s.name || s.id));
  for (const t of Object.values(sessions.teams || {})) if (t && ((t.members || []).some(m => mine(m.root)) || mine(t.mergeRoot))) out.push(T('팀 「{0}」', t.name || t.id));
  return out;
}
async function deleteConversation(root) {
  refresh();
  const conv = conversationList(true, Infinity).find(c => c.root === root) || null; // hidden ones too, and past the first 200
  if (!conv) return Object.prototype.hasOwnProperty.call(sessions.deleted, root) ? { ok: true, root, already: true } : { status: 404, error: T('그런 대화가 없습니다') };
  const members = membersOf(root); for (const m of conv.members) members.add(m);
  const busy = convBusyReason(root, members); if (busy) return { status: 409, error: busy };
  const refs = convReferences(root, members); if (refs.length) return { status: 409, error: T('이 대화를 쓰는 {0}이(가) 있습니다. 먼저 지우거나 다른 대화로 바꾼 뒤 삭제하세요', refs.join(', ')), refs };
  const ids = [...members];
  const own = cache.entries.filter(e => members.has(e.session_id));
  let at = new Date().toISOString();
  for (const e of own) if (String(e.ts) > at) at = String(e.ts); // a record from a PC whose clock runs ahead is covered as well
  if (String(conv.last_ts || '') > at) at = String(conv.last_ts);
  const uploads = new Set(); // the files attached to its requests; removed later only when nothing else refers to them
  for (const e of own) if (e.role === 'user') for (const p of convDelete.attachmentPaths(e.summary)) uploads.add(p);
  for (const j of jobs.values()) if ([jobRoot(j), j.sessionId].some(id => id && members.has(id))) for (const p of convDelete.attachmentPaths(j.text)) uploads.add(p);
  for (const id of ids) {
    sessions.deleted[id] = at;
    for (const k of ['names', 'pins', 'hidden', 'autoNamed', 'summaries', 'review', 'roles', 'forks', 'created', 'toolsSeen', 'links', 'tcSessions', 'branchSessions']) if (sessions[k]) delete sessions[k][id];
  }
  for (const [k, v] of Object.entries(sessions.links)) if (members.has(v)) delete sessions.links[k];
  for (const [k, v] of Object.entries(sessions.byFolder)) if (v && members.has(v.session_id)) delete sessions.byFolder[k]; // a new message in that folder must not resume a deleted session
  for (const k of [...codexAllowSession.keys()]) if (members.has(k.slice(0, k.indexOf('|')))) codexAllowSession.delete(k);
  for (const [k, j] of jobs) if (j.status === 'done' && [jobRoot(j), j.root, j.sessionId].some(id => id && members.has(id))) jobs.delete(k);
  for (const [k, g] of sendBatches) if (g.root && members.has(g.root)) sendBatches.delete(k);
  convNameCache.delete(root);
  sessions.deletePending.push({ root, ids, at, uploads: [...uploads] });
  saveSessions(); // the tombstones are on disk before any store is touched
  rebuild();
  broadcast('conv.deleted', { root, members: ids }); // other pages and devices drop it
  terminals.dropConversation(ids); // its terminals end too
  const r = await purgePending();
  return { ok: true, root, members: ids, complete: r.complete, removed: r.removed };
}
// One purge at a time; a delete that comes meanwhile runs after it. Each item stays in sessions.deletePending until all of it is done.
let purgeChain = Promise.resolve();
function purgePending() {
  const run = async () => {
    const release = holdWork(T('대화를 삭제하는 중입니다. 끝난 뒤 다시 시작하세요'));
    const removed = { log: 0, turnFiles: 0, steps: 0, turns: 0, uploads: 0 }; let complete = true;
    try {
      for (const item of [...sessions.deletePending]) {
        let r; try { r = await purgeDeleted(item); } catch (e) { console.warn('대화 삭제: 정리하지 못했습니다(다음 시작 때 다시 합니다):', e.message); complete = false; continue; }
        for (const k of Object.keys(removed)) removed[k] += r.removed[k] || 0;
        if (r.complete) { sessions.deletePending = sessions.deletePending.filter(x => x !== item); saveSessions(); } else complete = false;
      }
    } finally { release(); }
    return { complete, removed };
  };
  const p = purgeChain.then(run, run);
  purgeChain = p.catch(() => {});
  return p;
}
async function purgeDeleted(item) {
  const ids = new Set((item.ids || []).map(String));
  const gone = (id, ts) => !!id && ids.has(String(id)) && isDeleted(String(id), ts);
  const dropEntry = o => gone(o.session_id, o.ts);
  const removed = { log: 0, turnFiles: 0, steps: 0, turns: 0, uploads: 0 }; let complete = true;
  const count = (what, r) => { if (r.ok) return r.removed; complete = false; console.warn(`대화 삭제: ${what}을(를) 다시 쓰지 못했습니다(기록은 이미 보이지 않고, 다음 시작 때 다시 합니다): ${r.error}`); return 0; };
  // The shared log (hooks append to it from other processes): once it is replaced this server reads it again from the start, so it
  // neither takes the old lines for new ones (page and notices go by time) nor misses what is appended later.
  removed.log += count(LOG, await convDelete.guardedRewrite(LOG, dropEntry, { onReplaced: () => { cache.cur = { size: 0, rest: '', entries: [] }; refresh(); } }));
  let archived = []; try { archived = fs.readdirSync(LOG_DIR).filter(f => f.startsWith(LOG_BASE + '-') && f.endsWith('.jsonl')); } catch (e) { complete = false; }
  let reread = false;
  for (const f of archived) removed.log += count(f, await convDelete.guardedRewrite(path.join(LOG_DIR, f), dropEntry, { onReplaced: () => { cache.archives.delete(f); reread = true; } }));
  if (reread) { cache.lastScan = 0; refresh(); }
  removed.turnFiles = count(TURN_FILES, await convDelete.guardedRewrite(TURN_FILES, o => (o.session_id ? gone(o.session_id, o.ts) : gone(o.root, o.ts))));
  for (const id of ids) {
    const f = stepsFile(id);
    removed.steps += count(f, await convDelete.guardedRewrite(f, o => gone(id, o.ts)));
    try { if (fs.statSync(f).size === 0) fs.unlinkSync(f); } catch (e) { /* none */ }
  }
  if (turnCtx) { try { removed.turns = turnCtx.deleteTurns([...ids].map(id => ({ id, until: sessions.deleted[id] }))); } catch (e) { complete = false; console.warn('대화 삭제: 턴 기록을 지우지 못했습니다:', e.message); } }
  if (registry) { try { for (const id of ids) registry.setConvProject(id, null); } catch (e) { complete = false; } writeHookMapNow(); }
  for (const p of item.uploads || []) {
    if (!convDelete.insideDir(UPLOAD_DIR, p)) continue; // outside the uploads folder, or gone already
    if (cache.entries.some(e => String(e.summary || '').includes(p)) || [...jobs.values()].some(j => String(j.text || '').includes(p))) continue; // still used elsewhere
    try { fs.unlinkSync(p); removed.uploads++; } catch (e) { /* in use: it stays */ }
  }
  return { complete, removed };
}
setTimeout(() => { if (sessions.deletePending.length) purgePending().then(r => { if (!r.complete) console.warn('대화 삭제: 끝내지 못한 정리가 남아 있습니다(다음 시작 때 다시 합니다)'); }).catch(() => {}); }, 3000); // a delete cut short (crash, stop) is finished at the next start
function setConvName(root, raw) {
  const name = String(raw || '').trim().slice(0, 80);
  if (name) sessions.names[root] = name; else delete sessions.names[root];
  saveSessions();
  return { ok: true, root, name };
}
// The models' settings tool (agentchat `settings`): the keys above, described, checked and applied by agent-settings.js.
const agentSettings = require('./agent-settings').createAgentSettings({
  get sessions() { return sessions; }, saveSessions: () => saveSessions(), norm, defaultsOf, applySetting, setInstructions, setConvRole, setConvReview, setConvFlags, setConvName,
  models: () => ({ claude: claudeModelList(), claudeEfforts: CLAUDE_EFFORTS, codex: effectiveCodexModels(), codexLevels: codexLevelUnion(), antigravity: effectiveAgyModels() }),
  contextResetLimit: () => contextResetLimit(), snapshotsOn: () => snapshotsOn(), turnTimeoutMin: () => Math.round(turnTimeoutMs() / 60000),
  isDir: p => { try { return fs.statSync(p).isDirectory(); } catch (e) { return false; } },
  resolveConversation: (ref, mine) => resolveConversation(ref, null, mine), findConversation: root => findConversation(root),
});
// It goes to the turns the user sends, not to turns started by other turns or by the window (delegations, relays, team steps,
// debates, reviews, schedules, branch runs): settings are the user's to ask for, and every tool's description is in every prompt.
function settingsToolOn(job) { return !job.kind && !job.debateId && !job.teamRun && !job.branchOf && !job.delegateFrom && !job.review && !job.relayFrom; }
// A job a model may look at through its job and delegate_status tools: one of its own conversation, or one it handed out
function ownJob(me, myRoot, j) { return !!(j && me && (j.delegateFrom === me.id || j.id === me.id || (myRoot && jobRoot(j) === myRoot))); }
// A turn that names no model takes the window's default for its tool; a turn that names no effort takes the default effort when the model in use has that level.
function applyDefaults(job) {
  const d = defaultsOf()[job.agent]; if (!d || typeof d !== 'object') return;
  if (!job.model && d.model) job.model = d.model;
  if (!job.effort && d.effort && job.agent !== 'antigravity') {
    const m = job.agent === 'codex' ? effectiveCodexModels().find(x => x.slug === job.model) : null;
    if (!m || !m.levels.length || m.levels.includes(d.effort)) job.effort = d.effort;
  }
}
const cliVersions=new Map();
function labCliVersion(bin){
  if(process.env.SHARED_TEST_DIR)return '테스트 CLI';
  if(!cliVersions.has(bin)){
    const r=require('node:child_process').spawnSync(...cliCommand(bin,['--version']),{windowsHide:true,encoding:'utf8',timeout:4000});
    cliVersions.set(bin,r.status===0?String(r.stdout).trim().slice(0,160):null);
  }
  return cliVersions.get(bin);
}
async function startJob(job) {
  running[job.agent].add(job);
  applyDefaults(job);
  job.startedAt = new Date().toISOString();
  job.status = 'running';
  resolveProject(job); // job.project / projectFamily / projectFolders: the baselines, the turn record and the CLIs' env use them
  if(versions)try{job.studio=versions.studio.runtime.prepare(job);}catch(e){return finishJob(job,{ok:false,error:e.message});}
  // a turn in a tracked project folder may fork, run and merge branches (work_branch); the key goes only to its MCP process
  if (versions && !job.studio && !job.branchKey && shouldVersion(job.cwd)) job.branchKey = crypto.randomBytes(24).toString('hex');
  maybeStartFresh(job); // a session grown past the threshold is not resumed: this turn starts a new one with a pack
  prepareCross(job); // a model joining a long conversation: the older part as a table of contents (before buildCommand, which decides the tools)
  const { bin, args } = buildCommand(job);
  let prompt = composePrompt(job);
  if (job.studio || shouldVersion(job.cwd)) {
    try {
      const manifest=versions.manifest(job.cwd);
      const materials=versions.materials(job.cwd,manifest);
      const referenceText=require('../versions/version-inputs').materialPrompt(materials);
      if(referenceText)prompt=referenceText+'\n\n'+prompt;
      const guidance=String(manifest.agents?.[job.agent] || '');
      if(guidance || manifest.workflow)prompt='[프로젝트 작업 지침]\n'+[guidance,manifest.workflow].filter(Boolean).join('\n')+'\n\n'+prompt;
      const previous = job.studio ? versions.studio.runtime.prompt(job.studio) : versions.handoff(job.cwd);
      if(job.studio)job.studio.promptPrefix=previous;
      if (previous) prompt = previous + '\n\n' + prompt;
      // Compaction lossless recovery: if a compaction occurred earlier in this session/conversation, inject compact active decisions + FTS index map once
      let pendingRecovery = null;
      try {
        const projId = job.studio?.p || manifest.project_id || versions.db.prepare('SELECT project FROM spaces WHERE folder=?').get(fs.realpathSync(job.cwd))?.project || null;
        const convKey = job.studio ? ('studio-task:' + job.studio.task) : (job.root || job.resumeId || fs.realpathSync(job.cwd));
        if (projId) {
          let activeFiles = [];
          if (job.studio) {
            try {
              const tObj = versions.studio.task(job.studio.p, job.studio.task);
              const baseF = versions.studio.rev(job.studio.p, tObj.base).tree.files;
              const tipF = versions.studio.rev(job.studio.p, tObj.tip).tree.files;
              activeFiles = [...new Set([...Object.keys(baseF), ...Object.keys(tipF)])].filter(k => baseF[k] !== tipF[k]);
            } catch {}
          }
          pendingRecovery = versions.contextIndex.buildRecoveryPrompt({
            projectId: projId, convRoot: convKey, sessionId: job.resumeId || null,
            taskId: job.studio?.task || null, tipRevId: job.studio?.tip || null,
            files: [...new Set([...require('../studio/ops/studio-context-index').extractFileMentions(job.text || ''), ...activeFiles])],
            toolHint: job.studio ? 'work_version' : 'context_index'
          });
          if (pendingRecovery && pendingRecovery.text) {
            prompt = pendingRecovery.text + '\n\n' + prompt;
            preStartNote(job, T`압축 손실 복구 인덱스 주입 · 활성 결정/제약 ${pendingRecovery.decisionsCount}건 · 색인 ${pendingRecovery.indexedCount}건 (${pendingRecovery.reason})`);
          }
        }
      } catch {}
      const team = teamRuns.get(job.teamRun);
      const debate=debates.get(job.debateId);
      const workflow = {definition:manifest.workflow||null,type: job.kind || (job.debateId ? 'debate' : 'chat'), review: sessions.review?.[job.root || job.resumeId] || null,
        team: team ? {name:team.name, flow:team.flow, merge:team.merge, members:team.members} : null,
        debate: debate ? {rounds:debate.rounds,first:debate.first,second:debate.second,style:debate.style,tools:debate.tools} : null};
      const config = {agent:job.agent,projectInstructions:guidance,binary:bin,cliVersion:labCliVersion(bin), model:job.model || byLang('CLI 기본', 'CLI default'), effort:job.effort || byLang('기본', 'default'), mode:job.mode,
        runner:job.agent==='codex'?(codexRunner && sessions.settings.codexRunner!=='exec'?'app-server':'exec'):job.agent==='claude'?'print':job.agyPrint?'print':'acp',
        role:roleFor(job)||null,instructions:instructionsFor(job.cwd,job.agent),windowTools:!!job.agentTools,
        toolInstructions:toolsHeadVer(),ultracode:!!job.ultracode};
      const bridgeFiles=[...(job.agentTools?['hooks/agentchat-mcp.js']:[]),...(job.agent==='codex' && config.runner==='app-server'?['src/server/codex-appserver.js']:[]),...(job.agent==='claude' && job.mode==='safe'?['hooks/approval-mcp.js']:[])];
      if(job.studio)config.studio={task:job.studio.task,revision:job.studio.tip,draft:job.studio.assignment.id,channel:job.studio.assignment.channel,tools:job.studio.allowed,route:job.studio.route?.steps||null};
      config.adapterFiles=Object.fromEntries(bridgeFiles.map(name=>[path.basename(name),crypto.createHash('sha256').update(fs.readFileSync(path.join(APP_ROOT,name))).digest('hex')]));
      job.version = versions.begin(job,config,workflow,prompt,materials);
      if (pendingRecovery && pendingRecovery.compactionId) {
        try { versions.db.prepare('UPDATE context_compactions SET recovered_turn_run=?, injected_at=? WHERE id=?').run(job.version, new Date().toISOString(), pendingRecovery.compactionId); } catch {}
      }
    } catch(e) {
      // A work record that cannot start (a folder over the entry limit, an unreadable file) does not stop the turn: it runs without a
      // record, as a failure at the end of a turn is handled. Only a work-studio run needs its record to exist.
      if (job.studio) return finishJob(job,{ok:false,error:T('작업 버전 시작 실패 · {0}', e.message)});
      job.version = null; job.versionError = String(e.message || e);
      console.error(`작업 버전 시작 실패(${job.id}): ${job.versionError}`);
      preStartNote(job, T('⚠ 작업 기록을 시작하지 못해 이 턴은 기록 없이 진행합니다 · {0}', job.versionError));
    }
  }
  if (versions && !job.studio) {
    try {
      const baselines = versions.captureRegisteredBaselines(job.version ? job.cwd : null, job);
      // Also auto-baseline a clean, small unregistered project cwd so even first-turn shell edits in brand-new folders are tracked out-of-the-box!
      if (!job.version && job.cwd && process.env.WORK_DISABLE_TOUCHED !== '1') {
        const autoCwd = versions.captureAutoCwdBaseline(job.cwd, baselines, AUTO_EXCLUDES, job);
        if (autoCwd) baselines.push(autoCwd);
      }
      const team = teamRuns.get(job.teamRun);
      const debate = debates.get(job.debateId);
      const workflow = { definition: null, type: job.kind || (job.debateId ? 'debate' : 'chat'), review: sessions.review?.[job.root || job.resumeId] || null,
        team: team ? { name: team.name, flow: team.flow, merge: team.merge, members: team.members } : null,
        debate: debate ? { rounds: debate.rounds, first: debate.first, second: debate.second, style: debate.style, tools: debate.tools } : null };
      const config = { agent: job.agent, projectInstructions: '', binary: bin, cliVersion: labCliVersion(bin), model: job.model || byLang('CLI 기본', 'CLI default'), effort: job.effort || byLang('기본', 'default'), mode: job.mode,
        runner: job.agent === 'codex' ? (codexRunner && sessions.settings.codexRunner !== 'exec' ? 'app-server' : 'exec') : job.agent === 'claude' ? 'print' : job.agyPrint ? 'print' : 'acp',
        role: roleFor(job) || null, instructions: instructionsFor(job.cwd, job.agent), windowTools: !!job.agentTools, toolInstructions: toolsHeadVer(), ultracode: !!job.ultracode };
      job.watchedBaselines = baselines;
      job.watchedMeta = { config, workflow, prompt };
    } catch {}
  }
  if(fileJournal){
    try{job.fileJournal=fileJournal.start(job,job.sessionId||jobRoot(job),process.env.CLUSTER_ROLE!=='nas-coordinator'||Boolean(require('../studio/ops/studio-bins').findBin(bin))&&!job.preferCluster);}
    catch(e){job.fileJournal=null;console.error(`파일 버전 기록 시작 실패(${job.id}): ${e.message}`);preStartNote(job,T('⚠ 파일 버전 기록을 시작하지 못해 이 턴은 기록 없이 진행합니다 · {0}', e.message));}
  }
  if (turnCtx) { try { turnCtx.begin(job, { prompt, convRoot: jobRoot(job) || null }); } catch (e) { job.tc = null; } } // the version record of this turn, with the prompt exactly as sent
  broadcast('job.start', { jobId: job.id, agent: job.agent, group: job.sendGroup || null, cwd: job.cwd, mode: job.mode, model: job.model || '', effort: job.effort || '', resumeId: job.resumeId, fork: !!job.fork, root: job.root || null, cross: !!job.crossFrom, instr: !!job.instr, review: !!job.review, ultracode: !!job.ultracode, forkFrom: job.forkFrom || null, relayFrom: job.relayFrom || null, relayBy: job.relayBy || null, role: job.roleName || '', team: job.teamRun || null, delegateFrom: job.delegateFromAgent || null, text: job.text, startedAt: job.startedAt });
  flushPreNotes(job); // notes about the set-up go out once the page knows the job's model and request
  const useLegacyGitSnap = snapshotsOn();
  if (!job.studio && useLegacyGitSnap && (!job.debateId || job.debateTools === 'work') && job.mode !== 'readonly' && job.mode !== 'plan') {
    try {
      const s = await takeSnapshot(job.cwd, { kind: 'turn', jobId: job.id, agent: job.agent, text: String(job.text).slice(0, 120), root: job.root || null, sessionId: job.resumeId || null });
      job.snapshot = s;
      broadcast('job.note', { jobId: job.id, note: s.skipped ? T('스냅샷 없음: {0}', s.skipped) : T`턴 전 스냅샷 저장 ${s.commit.slice(0, 7)}${s.same ? T(' (직전 스냅샷과 같은 내용)') : ''}` });
    } catch (e) { /* snapshots are best effort */ }
    if (job.stopped) return finishJob(job, { ok: false, error: job.preempted ? T('새 요청으로 전환되어 중단') : T('사용자가 중단') });
  }
  // NAS Docker Coordinator mode: when local CLI binary is not installed in the container,
  // automatically offload execution to an online PC worker via ClusterCoordinator!
  const isNasCoordinator = process.env.CLUSTER_ROLE === 'nas-coordinator';
  const hasLocalCli = !isNasCoordinator || Boolean(require('../studio/ops/studio-bins').findBin(bin) || (path.isAbsolute(bin) && fs.existsSync(bin)));
  if (isNasCoordinator && (!hasLocalCli || job.preferCluster)) {
    if(job.fileJournal)fileJournal.gap(job.fileJournal,'','원격 워커 디스크의 개별 쓰기는 확인할 수 없음');
    const eligible = cluster.onlineWorkers().filter(w => w.agents.includes(job.agent));
    if (!eligible.length) {
      return finishJob(job, { ok: false, error: T`현재 '${job.agent}' 모델을 실행할 온라인 PC 워커가 연결되어 있지 않습니다. PC에서 워커(npm run worker 또는 node bin/worker.js)를 실행하면 NAS와 자동 연결됩니다.` });
    }
    try {
      // Assign persistent sessionId so NAS handoff.jsonl, sidebar conversations, and follow-up turns work seamlessly
      if (!job.sessionId) job.sessionId = job.resumeId || crypto.randomUUID();
      broadcast('job.session', { jobId: job.id, agent: job.agent, sessionId: job.sessionId, root: jobRoot(job) || job.sessionId });

      // Include recent conversation transcript on multi-turn follow-ups so ephemeral PC workers keep full context
      let workerPrompt = prompt;
      if ((job.resumeId || job.root) && !job.crossFrom) {
        try {
          refresh();
          const histRoot = job.root || rootOf(job.resumeId);
          const tr = transcriptOf(membersOf(histRoot));
          if (tr.text) {
            workerPrompt = `${byLang(`[이전 대화 기록 — 이 대화(${histRoot})의 최근 흐름]`, `[Earlier record — the latest exchanges of this conversation (${histRoot})]`)}\n${tr.text}\n${CONTEXT_END}\n${prompt}`;
          }
        } catch {}
      }

      let repoUrl = null, branch = null, pushBranch = null;
      if (job.studio && versions) {
        const s = versions.studio;
        for (let tries = 0; tries < 40 && s.git.busy.has(job.studio.p); tries++) await new Promise(r => setTimeout(r, 100));
        await s.git.publish(job.studio.p, false);
        const advBase = (process.env.CLUSTER_ADVERTISE_URL || ('http://127.0.0.1:' + PORT)).replace(/\/+$/, '');
        repoUrl = advBase + '/work-git/' + path.basename(require('../studio/vcs/studio-git').dir(s, job.studio.p));
        branch = 'tasks/' + job.studio.task;
        pushBranch = 'turn-' + String(job.id).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);
      }
      broadcast('job.note', { jobId: job.id, note: T`NAS 코디네이터 → 원격 PC 워커로 ${NAME[job.agent] || job.agent} 실행 위임 중…` });
      const ct = cluster.enqueueTask({
        kind: 'agent',
        label: 'chat:' + job.agent,
        projectId: job.studio?.p || (versions ? (versions.manifest(job.cwd)?.project_id || null) : null),
        repoUrl,
        requireAgent: job.agent,
        payload: { agent: job.agent, prompt: workerPrompt, mode: job.mode, model: job.model || '', effort: job.effort || '', nasCwd: job.cwd, stream: true, branch, pushBranch, timeoutMs: 600000 }
      });
      remoteTaskJobs.set(ct.taskId, job);
      let done;
      try {
        done = await cluster.waitTask(ct.taskId, 600000);
      } finally {
        remoteTaskJobs.delete(ct.taskId);
      }
      if (done.status === 'done' && done.result?.pushedBranch && job.studio && versions) {
        try {
          const s = versions.studio;
          s.v.tx(() => s.git.inbox(s.task(job.studio.p, job.studio.task), done.result.pushedBranch));
          const updatedTree = s.rev(job.studio.p, s.task(job.studio.p, job.studio.task).tip).tree.files;
          require('../studio/core/studio-tree').materialize(versions, updatedTree, job.cwd);
        } catch (e) {
          broadcast('job.note', { jobId: job.id, note: T('⚠ 원격 워커 변경 반영 중 경고: {0}', e.message) });
        }
      }
      const term = job.remoteTerminal || null;
      const streamedText = String(job.text_out || '');
      const answer = String((term && term.finalText) || streamedText || done.result?.answer || done.result?.stdout || '');
      const ok = done.status === 'done' && (!term || term.ok !== false);
      const err = !ok ? ((term && term.error) || done.error || T('원격 워커 실행 실패')) : null;
      const workerTag = 'worker:' + (done.assignedHost || done.assignedTo || 'remote');
      job.text_out = answer;
      if (!job.modelSeen) job.modelSeen = workerTag;
      if (!streamedText && answer) broadcast('job.text', { jobId: job.id, text: answer });

      // Persist turn to NAS handoff.jsonl so conversation history & sidebar update immediately
      if (ok) {
        try {
          const projName = path.basename(job.cwd || '') || 'default';
          const hostTag = done.assignedHost || done.assignedTo || os.hostname();
          const userRec = {
            ts: job.startedAt || new Date().toISOString(),
            agent: job.agent,
            role: 'user',
            session_id: job.sessionId,
            cwd: job.cwd,
            project: projName,
            host: hostTag,
            summary: String(job.text || '').slice(0, 12000)
          };
          const asstRec = {
            ts: new Date().toISOString(),
            agent: job.agent,
            role: 'assistant',
            session_id: job.sessionId,
            cwd: job.cwd,
            project: projName,
            host: hostTag,
            model: job.modelSeen || job.model || workerTag,
            summary: answer.slice(0, 24000)
          };
          fs.mkdirSync(path.dirname(LOG), { recursive: true });
          fs.appendFileSync(LOG, JSON.stringify(userRec) + '\n' + (answer ? JSON.stringify(asstRec) + '\n' : ''), 'utf8');
          refresh();
        } catch {}
      }

      return finishJob(job, {
        ok,
        finalText: answer,
        error: err,
        usage: term ? term.usage : null
      });
    } catch (e) {
      return finishJob(job, { ok: false, error: T('원격 워커 위임 실패: {0}', e.message) });
    }
  }
  if (job.agent === 'codex' && codexRunner && sessions.settings.codexRunner !== 'exec') { job.runner = 'app-server'; return codexRunner.run(job, prompt); }
  if (job.agent === 'antigravity' && agyCreditsOn() && process.env.AGY_ALLOW_CREDITS !== '1') return finishJob(job, { ok: false, error: T(AGY_CREDITS_MSG) }); // subscription quota only
  if (job.agent === 'antigravity' && !job.agyPrint) return startAgyAcp(job, prompt); // asks before commands, so the page can show approval cards
  if (job.agent === 'antigravity' && !AGY_PRINT) broadcast('job.note', { jobId: job.id, note: T('agy 설정에 미리 허용해 둔 규칙이 있어, 이 읽기만·계획만 턴은 인쇄 모드로 실행합니다(쓰기와 명령은 거부 규칙으로 막고, 승인 카드와 창 도구는 없습니다).') });
  let child;
  try { child = spawnModel(bin, args, { cwd: job.cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: cleanChildEnv({ AGENT_CHAT_PORT: String(PORT), AGENT_CHAT_JOB: job.id, AGENT_CHAT_KEY: jobKey(job), ...projEnv(job), MCP_TOOL_TIMEOUT: process.env.MCP_TOOL_TIMEOUT || '1800000' }) }); } // long MCP timeout: a delegated sub-task may run many minutes; the key reaches the CLI's MCP helpers through its environment
  catch (e) { return finishJob(job, { ok: false, error: T`실행 실패: ${e.message}` }); }
  job.child = treeKillOn(child); // a stop ends the commands the CLI started as well
  try { child.stdin.on('error', () => {}); child.stdin.end(job.agent === 'antigravity' ? JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n' : prompt); } catch (e) { /* ignore */ }
  let buf = '', stderr = '';
  job.limitMs = turnTimeoutMs();
  const timer = job.limitMs > 0 ? setTimeout(() => { job.timedOut = true; try { child.kill(); } catch (e) { /* ignore */ } }, job.limitMs) : null;
  child.stdout.on('data', d => { buf += d.toString('utf8'); let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (line) handleLine(job, line); } });
  child.stderr.on('data', d => {
    const t = d.toString('utf8'); stderr += t; if (stderr.length > 20000) stderr = stderr.slice(-20000);
    // agy (print mode) says only here that a mode was ignored or is not offered to this account
    if (job.agent === 'antigravity' && job.status !== 'done') for (const l of t.split(/\r?\n/)) if (/^warning:/i.test(l.trim())) broadcast('job.note', { jobId: job.id, note: '⚠ agy ' + l.trim().slice(0, 300) });
  });
  child.on('error', e => { clearTimeout(timer); finishJob(job, { ok: false, error: T`실행 실패: ${e.message}` }); });
  child.on('close', code => {
    clearTimeout(timer);
    if (buf.trim()) handleLine(job, buf.trim());
    if (job.status !== 'done' && job.claudeHeld && !job.timedOut && !job.stopped && !job.preempted) return finishJob(job, claudeFinal(job)); // a turn with a background agent: every result is in
    if (job.status !== 'done') {
      const ok = code === 0 && !job.timedOut && !job.stopped;
      const err = job.timedOut ? T`시간 초과(${timeoutLabel(job.limitMs)})로 중단` : job.preempted ? T('새 요청으로 전환되어 중단') : job.stopped ? T('사용자가 중단') : (code !== 0 ? T`종료 코드 ${code}. ${stderr.trim().split('\n').slice(-3).join(' ').slice(0, 400)}` : null);
      finishJob(job, { ok, error: ok ? null : err, ...(job.resAcc && job.resAcc.n ? { usage: claudeUsage(job, job.resAcc.last) } : {}) }); // results it had printed still count
    }
  });
}

// The standalone Claude CLI keeps its own login; when that expires every Claude turn fails until the user signs in again.
const authHint = e => (/Failed to authenticate|OAuth session expired|not logged in|Please run \/login|Invalid API key/i.test(e) ? T`${e} → 이 PC의 Claude CLI 로그인이 만료됐습니다. 터미널에서 claude auth login 을 실행해 다시 로그인하면 됩니다.` : e);
function versionEvent(job,type,body) {
  if (!job.version) return;
  try { versions.event(job.version,type,body); } catch(e) { job.versionError=e.message; }
}
function versionToolResult(job,toolId,state,content,exitCode) {
  if (turnCtx && job.tc) turnCtx.toolResult(job, toolId == null ? '' : String(toolId), state, content, exitCode); // the whole output, for every turn
  if (!job.version) return;
  const text=typeof content==='string' ? content : Array.isArray(content) ?
    content.map(part=>part?.type==='text'?part.text:part?.content?.type==='text'?part.content.text:'').filter(Boolean).join('\n') : '';
  versionEvent(job,'tool.result',{toolId,state,exitCode:exitCode??null,output:job.studio?text:text.slice(0,4000),truncated:!job.studio && text.length>4000,...(job.studio&&content!=null&&typeof content!=='string'?{reported:content}:{})});
  if(job.studio && versions.active.has(job.version))try{versions.tx(()=>versions.studio.runtime.capture(job,job.version,versions.snapshotIncremental(job.cwd),'tool'));}catch(e){job.versionError=e.message;}
}
function handleLine(job, line, opts = {}) {
  let o; try { o = JSON.parse(line); } catch (e) { return; }
  const defer = !!(opts && opts.deferFinish);
  const finishOrDefer = payload => { if (defer) { job.remoteTerminal = payload; return; } return finishJob(job, payload); };
  if (o._acp === 'init') {
    if (o.model) { job.modelSeen = o.model; broadcast('job.note', { jobId: job.id, note: T`모델: ${o.model}` }); }
    return;
  }
  if (o._acp === 'update' && o.update) {
    agyUpdate(job, o.update);
    return;
  }
  if (o._acp === 'result') {
    finishOrDefer({ ok: !!o.ok, error: o.error || null, finalText: typeof o.finalText === 'string' ? o.finalText : job.text_out, usage: agyUsage(job, o.usage) });
    return;
  }
  if (o._cx) {
    if (o._cx === 'session') {
      if (o.model) { job.modelSeen = o.model; broadcast('job.note', { jobId: job.id, note: T`모델: ${o.model}` }); }
    } else if (o._cx === 'text' && o.text) {
      job.text_out = (job.text_out ? job.text_out + '\n\n' : '') + o.text;
      broadcast('job.text', { jobId: job.id, text: o.text });
      stepText(job, o.text);
    } else if (o._cx === 'think' && o.text) {
      stepThink(job, o.text);
    } else if (o._cx === 'tool' && o.t) {
      const t = o.t;
      if (!t.started) versionToolResult(job, t.id, t.failed ? 'fail' : 'done', t.output, t.exitCode);
      broadcast('job.tool', { jobId: job.id, name: t.name, detail: t.detail, started: !!t.started });
      if (t.started) stepTool(job, { id: t.id, tool: t.name, ...genericStepOf(t.name, t.detail), input: t.input });
      else if (!stepEnd(job, t.id, t.failed ? 'fail' : 'done')) stepTool(job, { id: t.id, tool: t.name, ...genericStepOf(t.name, t.detail), state: t.failed ? 'fail' : 'done', input: t.input });
    } else if (o._cx === 'note' && o.note) {
      broadcast('job.note', { jobId: job.id, note: o.note });
    } else if (o._cx === 'file' && o.file) {
      addFile(job, o.file, o.kind || 'update', true);
    } else if (o._cx === 'limits' && o.lim) {
      try {
        const rl = o.lim;
        if (!rl.limitId || rl.limitId === 'codex') {
          const lim = normalizeCodexLive(rl); const cur = limits.codex;
          if (Object.keys(lim.windows).length) {
            if (cur) { lim.windows = { ...(cur.windows || {}), ...lim.windows }; if (!lim.plan) lim.plan = cur.plan || ''; if (lim.credits == null && cur.credits != null) lim.credits = cur.credits; }
            const same = cur && JSON.stringify(cur.windows) === JSON.stringify(lim.windows) && String(cur.credits || '') === String(lim.credits || '') && (cur.plan || '') === (lim.plan || '');
            if (!same) noteLimits('codex', lim);
          }
        }
      } catch {}
    } else if (o._cx === 'cancelAsk' && o.requestId !== undefined) {
      for (const a of approvalsOf(job.id)) if (a.requestId === o.requestId) approvalDecide(a.id, false, false, T('Codex가 요청을 거두었습니다'));
    } else if (o._cx === 'result') {
      finishOrDefer({ ok: !!o.ok, error: o.error || null, finalText: typeof o.finalText === 'string' ? o.finalText : job.text_out, usage: o.usage || null });
    }
    return;
  }
  if (job.agent === 'claude') {
    if (o.type === 'system' && o.subtype === 'init' && job.mode === 'auto' && o.permissionMode && o.permissionMode !== 'auto' && !job.autoFallback) { job.autoFallback = o.permissionMode; broadcast('job.note', { jobId: job.id, note: T('이 모델이나 요금제에서는 Claude 자동 모드를 쓸 수 없어, 안전처럼 명령마다 물어봅니다.') }); }
    if (o.type === 'system' && o.subtype === 'init' && o.session_id) { if (job.claudeInit) return; job.claudeInit = true; /* a background agent's notice starts the main loop again with another init line */ versionEvent(job,'agent.ready',{model:o.model,tools:o.tools,skills:o.skills,agents:o.agents,permissionMode:o.permissionMode}); if (!defer) claudeNoteModel(job, o.model, o.claude_code_version); if (!defer) { job.sessionId = o.session_id; linkSession(job); broadcast('job.session', { jobId: job.id, sessionId: job.sessionId }); } }
    else if (o.type === 'system' && /^task_/.test(String(o.subtype || ''))) { // a subagent started, went on or ended (claude-subagents.js)
      const id = claudeSubs.subEvent(job, o), s = id && job.subs.get(id);
      if (s) { if (s.bg && s.st !== 'run') stepEnd(job, id, s.st); subStepSync(job, id); }
    }
    else if (o.type === 'system' && (o.subtype === 'compact_boundary' || /compact/i.test(String(o.subtype || '')))) {
      if (versions) {
        try {
          const proj = job.studio?.p || versions.manifest(job.cwd)?.project_id || versions.db.prepare('SELECT project FROM spaces WHERE folder=?').get(fs.realpathSync(job.cwd))?.project || '__global__';
          const convKey = job.studio ? ('studio-task:' + job.studio.task) : (job.root || job.sessionId || job.cwd);
          versions.contextIndex.markCompaction({ projectId: proj, convRoot: convKey, sessionId: job.sessionId || job.resumeId, agent: 'claude', reason: 'claude_' + (o.subtype || 'compact') });
        } catch {}
      }
      broadcast('job.note', { jobId: job.id, note: T('Claude 대화 컨텍스트가 압축되었습니다(다음 턴에서 복구 인덱스를 자동 주입합니다)') });
    }
    else if (o.type === 'assistant' && o.message && Array.isArray(o.message.content) && o.parent_tool_use_id) { // a subagent's own message: its steps go under its Agent call and its text is not the answer
      const par = String(o.parent_tool_use_id);
      claudeSubs.subMessage(job, par, o);
      for (const c of o.message.content) {
        if (!c) continue;
        if (c.type === 'text' && String(c.text || '').trim()) subStep(job, par, { kind: 'say', label: c.text.trim().split('\n')[0], detail: c.text.trim() });
        else if (c.type === 'thinking' && c.thinking) subStep(job, par, { kind: 'think', label: stepFirst(c.thinking.trim()), detail: c.thinking.trim() });
        else if (c.type === 'tool_use') {
          if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(c.name) && c.input) { const file = c.input.file_path || c.input.notebook_path; addFile(job, file, c.name === 'Write' ? 'write' : 'edit'); rememberToolFile(job, c.id, file); }
          subStep(job, par, { kind: 'tool', tool: c.name, ...claudeStepOf(c), id: c.id, input: c.input });
        }
      }
      subStepSync(job, par);
    }
    else if (o.type === 'assistant' && o.message && Array.isArray(o.message.content)) {
      if (o.message.model && !job.modelSeen) { job.modelSeen = o.message.model; broadcast('job.note', { jobId: job.id, note: T`모델: ${o.message.model}` }); }
      if (o.message.usage) { const mu = o.message.usage, c = num(mu.input_tokens) + num(mu.cache_read_input_tokens) + num(mu.cache_creation_input_tokens); if (c) { job.ctxTokens = c; ctxLive(job, c, 0); } } // the size of the context of the latest model call (a subagent's messages are taken above)
      for (const c of o.message.content) {
        if (c.type === 'text' && c.text) { job.text_out = (job.text_out || '') + (job.text_out ? '\n\n' : '') + c.text; broadcast('job.text', { jobId: job.id, text: c.text }); stepText(job, c.text); }
        else if (c.type === 'thinking' && c.thinking) stepThink(job, c.thinking); // the thought (or its summary) when the model sends one
        else if (c.type === 'tool_use') {
          if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(c.name) && c.input) {
            const file=c.input.file_path || c.input.notebook_path;
            addFile(job,file,c.name === 'Write' ? 'write' : 'edit');
            rememberToolFile(job,c.id,file);
          }
          broadcast('job.tool', { jobId: job.id, ...toolSummary('claude', c) });
          const agentCall = claudeSubs.isAgentTool(c.name) && c.id && claudeSubs.subStart(job, c); // a subagent starts: its events and messages are taken from here on
          stepTool(job, { id: c.id, tool: c.name, ...claudeStepOf(c), input: c.input });
          if (agentCall) subStepSync(job, String(c.id));
        }
      }
    } else if (o.type === 'user' && o.message && Array.isArray(o.message.content)) { // tool results: how each call ended
      for (const c of o.message.content) if (c && c.type === 'tool_result' && c.tool_use_id) {
        const id = String(c.tool_use_id), sub = !o.parent_tool_use_id && job.subs && job.subs.get(id);
        finishToolFile(job,c.tool_use_id,!c.is_error);
        if (sub) { claudeSubs.subResult(job, id, o.tool_use_result, !!c.is_error); if (!(sub.bg && sub.st === 'run')) stepEnd(job, id, sub.st === 'run' ? 'done' : sub.st); subStepSync(job, id); } // a background agent's call returns at once: its step ends with its notice
        else stepEnd(job, c.tool_use_id, c.is_error ? 'fail' : 'done');
        versionToolResult(job,c.tool_use_id,c.is_error?'fail':'done',c.content);
      }
    } else if (o.type === 'tool_use_summary' && o.summary) { // only when CLAUDE_CODE_EMIT_TOOL_USE_SUMMARIES is set (it costs a small model call per batch)
      stepAdd(job, { kind: 'sum', label: o.summary });
    } else if (o.type === 'rate_limit_event' && o.rate_limit_info) {
      const lim = noteLimits('claude', normalizeClaudeLimits(o.rate_limit_info));
      broadcast('job.note', { jobId: job.id, note: T('한도: {0}', limitLine(lim)) });
    } else if (o.type === 'result') {
      if (!defer && o.session_id) { job.sessionId = o.session_id; linkSession(job); }
      claudeSubs.noteResult(job, o);
      // A turn that ran a background agent prints more than one result: the first waits for the agent and for the main loop's answer to
      // its notice, the next follows at once. It ends when the CLI does, with every result's text and usage.
      if (!defer && !job.timedOut && !job.preempted && !job.stopped && claudeSubs.subBackground(job, o)) { claudeHold(job); return; }
      finishOrDefer(claudeFinal(job)); // the user's stop, a replacement or the time limit is what a cut turn ends with (claudeFinal)
    }
  } else if (job.agent === 'antigravity') {
    if (o.event === 'init' && o.conversation_id) {
      if (!defer) { job.sessionId = o.conversation_id; linkSession(job); broadcast('job.session', { jobId: job.id, sessionId: job.sessionId }); }
      if (o.init && o.init.model) { job.modelSeen = o.init.model; broadcast('job.note', { jobId: job.id, note: T`모델: ${o.init.model}` }); }
    } else if (o.event === 'step_update' && o.step_update) {
      const s = o.step_update;
      // result.usage is the conversation's running total; this turn's tokens are the sum of its own model calls
      if (s.usage && s.state === 'DONE') { const a = job.agyTok || (job.agyTok = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0 }); for (const k of Object.keys(a)) a[k] += num(s.usage[k]); const c = num(s.usage.input_tokens) + num(s.usage.cache_read_tokens); if (c) { job.ctxTokens = c; ctxLive(job, c, 0); } } // one step = one model call: its input is the context then
      if (s.step_type === 'agent_response' && s.text_delta) { job.text_out = (job.text_out || '') + s.text_delta; broadcast('job.text', { jobId: job.id, text: s.text_delta, delta: true }); stepText(job, s.text_delta, true); }
      else if ((s.step_type === 'thought' || s.step_type === 'thinking') && (s.thought_delta || s.text_delta || s.thought || s.text)) {
        if (s.thought_delta || s.text_delta) stepThinkChunk(job, s.thought_delta || s.text_delta);
        else stepThink(job, s.thought || s.text);
      }
      else if (s.step_type === 'tool' && (s.state === 'DONE' || s.state === 'ERROR')) { // ERROR: failed, or refused because print mode cannot ask
        const ti = s.tool_info || {}; const name = s.tool_name || ti.name || 'tool'; const p = ti.parameters || {};
        const target = p.Path || p.TargetFile || p.AbsolutePath || '';
        versionToolResult(job,s.tool_call_id||name,s.state,ti.output || ti.error);
        if (s.state === 'DONE' && /^(write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content)$/.test(name) && target) addFile(job, path.isAbsolute(String(target)) ? String(target) : path.join(job.cwd, String(target)), /^write/.test(name) ? 'write' : 'edit', !ti.error);
        broadcast('job.tool', { jobId: job.id, name, detail: String(p.CommandLine || target || p.Query || p.Url || p.SearchDirectory || '').slice(0, 200) + (s.state === 'ERROR' || ti.error ? T(' (거부 또는 오류)') : '') });
        stepTool(job, { tool: name, ...genericStepOf(name, String(p.CommandLine || target || p.Query || p.Url || p.SearchDirectory || '')), state: s.state === 'ERROR' || ti.error ? 'fail' : 'done', input: p });
      }
    } else if (o.event === 'result' && o.result) {
      const r = o.result; if (!defer && r.conversation_id) { job.sessionId = r.conversation_id; linkSession(job); }
      const denied = Array.isArray(r.denied_actions) && r.denied_actions.length ? r.denied_actions.map(d => d.display_name || d.action).join(', ') : '';
      const answer = typeof r.response === 'string' && r.response.trim() ? r.response.trim() : (job.text_out || '');
      const blocked = r.status === 'SUCCESS' && !!denied && !answer.trim(); // refused and nothing said: not an answer, so a debate, a team or a delegating model must not take it for one
      const ok = r.status === 'SUCCESS' && !blocked;
      finishOrDefer({ ok, error: ok ? null : blocked ? T`답변 없이 끝났습니다. 화면 없는 실행이라 권한 요청(${denied})이 자동으로 거부되었습니다.` : String(r.error || r.status || T('오류')).slice(0, 400), finalText: answer, usage: agyUsage(job, job.agyTok || r.usage) });
      if (!defer) agyLimitsRefresh();
    }
  } else {
    if (o.type === 'thread.started' && o.thread_id) { if (!defer) { job.sessionId = o.thread_id; linkSession(job); broadcast('job.session', { jobId: job.id, sessionId: job.sessionId }); } }
    else if (o.type === 'item.started' && o.item) { if(o.item.type==='file_change')for(const change of o.item.changes||[]){captureTouchedBefore(job,change.path);fileJournal?.capture(job.fileJournal,change.path,'before');} if (o.item.type !== 'agent_message' && o.item.type !== 'reasoning') { const g = toolSummary('codex', o.item); broadcast('job.tool', { jobId: job.id, ...g, started: true }); stepTool(job, { id: o.item.id, tool: g.name, ...genericStepOf(g.name, g.detail), input: o.item }); } }
    else if (o.type === 'item.completed' && o.item) {
      const it = o.item;
      if (it.type === 'agent_message' && it.text) { job.text_out = (job.text_out || '') + (job.text_out ? '\n\n' : '') + it.text; broadcast('job.text', { jobId: job.id, text: it.text }); stepText(job, it.text); }
      else if (it.type === 'error') { job.lastError = String(it.message || '').slice(0, 400); if (!/SessionEnd hook timeout/i.test(job.lastError)) broadcast('job.note', { jobId: job.id, note: job.lastError }); }
      else if (it.type === 'reasoning') stepThink(job, it.text || ''); // the reasoning summary, when Codex sends one
      else {
        if (it.type === 'file_change') for (const ch of it.changes || []) addFile(job, path.isAbsolute(String(ch.path || '')) ? ch.path : path.join(job.cwd, String(ch.path || '')), ch.kind || 'edit', it.status === 'completed');
        broadcast('job.tool', { jobId: job.id, ...toolSummary('codex', it) });
        codexStepDone(job, it);
      }
    } else if (o.type === 'turn.completed') finishOrDefer({ ok: true, error: null, finalText: job.text_out, usage: codexUsage(job, o.usage) });
    else if (o.type === 'turn.failed' || o.type === 'error') finishOrDefer({ ok: false, error: String((o.error && o.error.message) || o.message || T('오류')).slice(0, 400) });
  }
}
// ---------- one message sent to several models at once is one conversation ----------
// The page gives such a batch a token. With no conversation selected the batch goes on with the conversation that holds this
// folder's last session of every model in it; when there is none (or "이어서" is off) the batch starts a conversation of its own:
// each model starts a new session, the first session to exist becomes the root and the others are linked to it (linkSession).
const sendBatches = new Map(); // token -> { id, at, conv (undefined until the batch's first request settles it), root }
function sendBatch(token) {
  for (const [k, v] of sendBatches) if (Date.now() - v.at > 6 * 3600 * 1000) sendBatches.delete(k);
  let g = sendBatches.get(token);
  if (!g) { g = { id: token, at: Date.now(), conv: undefined, root: null }; sendBatches.set(token, g); }
  return g;
}
function sharedConversationOf(agents, cwd) {
  const list = [...new Set((Array.isArray(agents) ? agents : []).filter(a => AGENTS.includes(a)))];
  if (list.length < 2) return null;
  let root = null;
  for (const a of list) {
    const p = sessions.byFolder[skey(a, cwd)]; if (!p || !p.session_id) return null;
    const r = rootOf(p.session_id); if (root && r !== root) return null;
    root = r;
  }
  return root;
}
// Putting one conversation into another (and taking a session back out) is written down, so it can be undone by hand.
function mergeNote(rec) { try { fs.mkdirSync(STATE_DIR, { recursive: true }); fs.appendFileSync(path.join(STATE_DIR, 'merge-log.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...rec }) + '\n'); } catch (e) { /* the note is a convenience */ } }
function linkConversations(from, into, by) {
  const a = rootOf(from), b = rootOf(into);
  if (!a || !b || a === b) return false;
  sessions.links[a] = b;
  if (!sessions.names[b] && sessions.names[a]) { sessions.names[b] = sessions.names[a]; if (sessions.autoNamed[a]) sessions.autoNamed[b] = sessions.autoNamed[a]; }
  if (sessions.pins[a] && !sessions.pins[b]) sessions.pins[b] = sessions.pins[a];
  saveSessions(); mergeNote({ from: a, into: b, by });
  return true;
}
// Batches that were left as separate conversations before batches shared one: sessions of different models that this window
// started with the same request, in the same folder, within two minutes. Hidden conversations and forks are left alone.
const BATCH_WINDOW_MS = 120000;
// the heads of requests the window or a model wrote (both languages: records keep the language they were written in)
const AUTOMATED_HEAD = /^\[(위임|자동 검토|토론 모드|다른 대화의 모델이 보냄|사용자가 다른 대화에서 전달함|사용자 지시 전달|포크|알림|Delegated task|Auto review|Debate \d|Sent by a model of another conversation|Passed on by the user from another conversation|User instruction passed on|Fork\]|Note · )/;
const sendKey = t => stripContext(String(t || '')).replace(/\n\((위 파일을 읽어 참고하라|Read the files above for reference)\.[^\n]*\)\s*$/, '').replace(/\s+/g, ' ').trim().slice(0, 500);
function splitSends() {
  refresh();
  const first = new Map(); // session id -> the first entry of its own
  for (const e of cache.entries) { if (!e.session_id || e.role === 'note') continue; const p = first.get(e.session_id); if (!p || String(e.ts) < String(p.ts)) first.set(e.session_id, e); }
  const usable = e => { const r = rootOf(e.session_id); return e.role === 'user' && AGENTS.includes(e.agent) && sessions.created[e.session_id] && !sessions.hidden[r] && !sessions.forks[r] && !AUTOMATED_HEAD.test(sendKey(e.summary)) && sendKey(e.summary).length >= 8; };
  const born = [...first.values()].filter(usable).sort((x, y) => String(x.ts).localeCompare(String(y.ts)));
  const out = []; const used = new Set();
  for (let i = 0; i < born.length; i++) {
    const a = born[i]; if (used.has(a.session_id)) continue;
    const set = [a];
    for (let k = i + 1; k < born.length; k++) {
      const b = born[k]; if (new Date(b.ts) - new Date(a.ts) > BATCH_WINDOW_MS) break;
      if (used.has(b.session_id) || norm(b.cwd) !== norm(a.cwd) || sendKey(b.summary) !== sendKey(a.summary) || set.some(x => x.agent === b.agent)) continue;
      set.push(b);
    }
    if (set.length < 2) continue;
    for (const x of set) used.add(x.session_id);
    const roots = [...new Set(set.map(x => rootOf(x.session_id)))];
    if (roots.length < 2) continue; // already one conversation
    out.push({ ts: a.ts, cwd: a.cwd || '', text: sendKey(a.summary).slice(0, 80), sessions: set.map(x => ({ agent: x.agent, session_id: x.session_id, root: rootOf(x.session_id) })), into: roots[0], from: roots.slice(1) });
  }
  return out;
}
function markBranchSession(job) { // a branch turn's session (work_branch run) is shown in its conversation but never resumed by the next message to that model
  if (!job.branchOf || !job.sessionId) return;
  const m = sessions.branchSessions || (sessions.branchSessions = {});
  if (m[job.sessionId]) return;
  m[job.sessionId] = job.branchOf; saveSessions();
}
// ---------- projects (docs/en/design/records-by-conversation.md ②): the project of a turn, the env the CLIs and hooks read, the hooks' map ----------
// Every model process learns its conversation and project: the hooks file their records under them (AGENT_CHAT_CONV is '' for a
// brand-new conversation whose session does not exist yet; the hooks then look the session up in the map).
// AGENT_CHAT_AGENT / AGENT_CHAT_MODEL / AGENT_CHAT_COMMIT_*: who works in this turn and the window's commit settings, read by the commit-msg hook (scripts/install-git-hooks.js) that credits the owner and the turn's model on a commit made by hand
function projEnv(job) { const cm = sessions.settings.commit || {}; return { AGENT_CHAT_CONV: jobRoot(job) || '', AGENT_CHAT_PROJECT: (job && job.project) || '', AGENTS_PROJECT_MAP: PROJECT_MAP, AGENT_CHAT_AGENT: (job && job.agent) || '', AGENT_CHAT_MODEL: turnModelId(job), AGENT_CHAT_COMMIT_AUTHOR: cm.author === 'model' ? 'model' : 'owner', AGENT_CHAT_COMMIT_OWNER: cm.owner || '', AGENT_CHAT_COMMIT_CREDIT: cm.credit === false ? '0' : '' }; }
function turnModelId(job) { const m = String((job && job.model) || ''); try { return (job && job.agent === 'claude' && claudeCli.ids[m]) || m; } catch { return m; } }
// The conversation's assignment wins, else the group of the working folder. A brand-new conversation has no root yet: the project
// the user chose for it (job.chosenProject) is assigned as soon as its first session exists (projectOnLink). A fork starts in the
// project of the conversation it came from; a delegated sub-task in an unknown folder (a branch copy) in the project of the turn that delegated it.
function resolveProject(job) {
  job.project = null; job.projectFamily = []; job.projectFolders = null; job.projectSource = null;
  if (!registry) return;
  try {
    const own = jobRoot(job), root = own || (job.kind === 'fork' && job.forkFrom ? rootOf(job.forkFrom) : '');
    if (job.chosenProject && own) assignChosenProject(job, own);
    if (job.kind === 'fork' && !own && root) { const a = registry.convProject(root); job.inheritProject = a ? a.group_id : null; }
    let r = registry.resolveJob({ convRoot: root || null, cwd: job.cwd });
    if (job.chosenProject && registry.group(job.chosenProject)) { const id = job.chosenProject; r = { project: id, family: registry.familyOf(id), folders: registry.foldersOf(id, { family: true }), source: 'chosen' }; }
    if (!r.project && job.delegateFrom) { const p = jobs.get(job.delegateFrom); if (p && p.project) r = { project: p.project, family: p.projectFamily || [p.project], folders: p.projectFolders || null, source: 'delegate' }; }
    job.project = r.project || null; job.projectFamily = r.family || []; job.projectFolders = r.folders || null; job.projectSource = r.source || null;
  } catch (e) { job.project = null; job.projectFamily = []; job.projectFolders = null; }
}
function assignChosenProject(job, root) {
  const id = job.chosenProject; job.chosenProject = null;
  try { registry.setConvProject(root, id, 'user'); if (turnCtx) turnCtx.setProjectForConversation(root, id, { overwrite: true }); } catch (e) { /* the turn still runs in that project */ }
  scheduleHookMap();
}
function projectOnLink(job) {
  if (!registry || !job.sessionId) return;
  const root = jobRoot(job); if (!root) return;
  if (job.tc && !job.tc.conv) job.tc.conv = root; // the first turn of a new conversation: its file references can link to other conversations from now on
  try {
    if (job.chosenProject) assignChosenProject(job, root);
    else if (job.inheritProject) { const id = job.inheritProject; job.inheritProject = null; if (!registry.convProject(root)) { registry.setConvProject(root, id, 'auto'); if (turnCtx) turnCtx.setProjectForConversation(root, id); } }
  } catch (e) { /* ignore */ }
  if (!hookMapSessions.has(job.sessionId)) scheduleHookMap();
}
// Project of a conversation for display and for the map: its assignment, else the group of its folder (memo: folder → group per call).
function convProjectOf(root, cwd, memo) {
  if (!registry) return null;
  try { const a = root && registry.convProject(root); if (a) return a.group_id; } catch (e) { /* fall through */ }
  if (!cwd) return null;
  const k = norm(cwd); if (memo && memo.has(k)) return memo.get(k);
  let id = null; try { const g = registry.groupOfPath(cwd); id = g ? g.id : null; } catch (e) { id = null; }
  if (memo) memo.set(k, id);
  return id;
}
// STATE_DIR/project-map.json for the hooks: written at start, after any project or assignment change and when a new session joins a
// conversation; at most once per 2 s; never throws.
let hookMapTimer = null, hookMapLast = 0, hookMapSessions = new Set();
function scheduleHookMap() {
  if (!registry || hookMapTimer) return;
  hookMapTimer = setTimeout(() => { hookMapTimer = null; hookMapLast = Date.now(); writeHookMapNow(); }, Math.max(0, 2000 - (Date.now() - hookMapLast)));
  if (hookMapTimer.unref) hookMapTimer.unref();
}
function writeHookMapNow() {
  try {
    const out = {}, memo = new Map();
    for (const c of conversationList(true, 1e9)) { const project = convProjectOf(c.root, c.cwd, memo); for (const m of c.members) out[m] = { conv: c.root, project }; }
    for (const j of jobs.values()) if (j.sessionId) { const root = jobRoot(j); out[j.sessionId] = { conv: root || null, project: (root && convProjectOf(root, null, memo)) || j.project || (out[j.sessionId] && out[j.sessionId].project) || null }; }
    registry.writeHookMap(PROJECT_MAP, out);
    hookMapSessions = new Set(Object.keys(out));
  } catch (e) { console.error('프로젝트 지도(project-map.json)를 쓰지 못했습니다:', e.message); }
}
function linkSession(job) {
  markBranchSession(job);
  if(job.fileJournal)fileJournal.bind(job.fileJournal,job.sessionId || jobRoot(job));
  if (job.kind === 'fork' && !job.root && job.sessionId && job.sessionId !== job.resumeId && job.sessionId !== job.forkFrom) {
    const id = job.sessionId;
    job.root = id;
    sessions.created[id] = job.startedAt;
    sessions.forks[id] = { from: job.forkFrom, fromName: job.forkSourceName, at: job.startedAt, cutTs: job.cutTs, native: !!job.fork };
    if (!sessions.names[id]) sessions.names[id] = job.forkName;
    saveSessions();
    broadcast('conv.forked', { root: id, from: job.forkFrom, name: sessions.names[id] });
  }
  // Tie the session this job runs in to its conversation (so the picker shows one thread).
  if (job.group && job.sessionId && !job.root) { const g = job.group; if (!g.root) g.root = rootOf(job.sessionId); job.root = g.root; } // a batch of its own: the first session to exist is the root
  projectOnLink(job);
  if (!job.sessionId || !job.root || job.sessionId === job.root) return;
  if (rootOf(job.sessionId) !== job.root) { sessions.links[job.sessionId] = job.root; saveSessions(); }
}
function finishJob(job, { ok, error, finalText, usage }) {
  if (job.status === 'done') return;
  if (job.claudeHoldTimer) clearTimeout(job.claudeHoldTimer);
  const wasQueued = job.status === 'queued' || job.status === 'new'; // stopped before it ever started: "cancelled while queued"
  job.status = 'done'; job.ok = ok; job.error = error || null; job.finishedAt = new Date().toISOString();
  if (job.sessionId) {
    if (job.kind !== 'delegate') sessions.byFolder[skey(job.agent, job.cwd)] = { session_id: job.sessionId, updated: job.finishedAt, cwd: job.cwd }; // a delegated sub-task is not the folder's "latest conversation"
    sessions.created[job.sessionId] = job.finishedAt;
    if (!ok && job.kind !== 'delegate' && !job.studio) { // a turn with no answer leaves nothing in the log: keep its session known (allSessions)
      if (!sessions.quiet) sessions.quiet = {};
      if (!sessions.quiet[job.sessionId]) sessions.quiet[job.sessionId] = { agent: job.agent, cwd: job.cwd || '', at: job.startedAt || job.finishedAt, request: stripContext(String(job.text || '')).trim().replace(/\s+/g, ' ').slice(0, 120) };
      const qs = Object.keys(sessions.quiet);
      if (qs.length > 1000) { qs.sort((a, b) => String(sessions.quiet[a].at).localeCompare(String(sessions.quiet[b].at))); for (const k of qs.slice(0, qs.length - 500)) delete sessions.quiet[k]; }
    }
    markBranchSession(job);
    if (ok && job.agentTools && !job.debateId) {
      if (!sessions.toolsSeen) sessions.toolsSeen = {};
      if (job.toolsHeadSent) sessions.toolsSeen[job.sessionId] = { v: toolsHeadVer(), n: 1, at: job.finishedAt };
      else {
        const prev = sessions.toolsSeen[job.sessionId] || (job.resumeId && sessions.toolsSeen[job.resumeId]);
        if (prev && prev.v === toolsHeadVer()) sessions.toolsSeen[job.sessionId] = { v: toolsHeadVer(), n: (prev.n || 1) + 1, at: job.finishedAt };
      }
      const ks = Object.keys(sessions.toolsSeen);
      if (ks.length > 1000) {
        ks.sort((a, b) => String((sessions.toolsSeen[a] && sessions.toolsSeen[a].at) || '').localeCompare(String((sessions.toolsSeen[b] && sessions.toolsSeen[b].at) || '')));
        for (const k of ks.slice(0, ks.length - 500)) delete sessions.toolsSeen[k];
      }
    }
    // when this session's last turn started: what other models said or noted while it ran goes into its next turn (attachToConversation)
    if (job.startedAt) {
      if (!sessions.turnStart) sessions.turnStart = {};
      sessions.turnStart[job.sessionId] = job.startedAt;
      const ks = Object.keys(sessions.turnStart);
      if (ks.length > 1000) { ks.sort((a, b) => String(sessions.turnStart[a]).localeCompare(String(sessions.turnStart[b]))); for (const k of ks.slice(0, ks.length - 500)) delete sessions.turnStart[k]; }
    }
    linkSession(job);
    saveSessions();
  }
  for (const a of approvalsOf(job.id)) approvalDecide(a.id, false, false, T('작업이 끝났습니다'));
  if (job.version) {
    try { versions.finish(job.version,job,{ok,answer:finalText || job.text_out || '',error,
      model:job.modelSeen || usage?.model || job.model || null,usage:usage||null}); }
    catch(e){job.versionError=e.message;}
    if(job.versionError){job.error=T('작업 버전 기록 불완전 · {0}{1}', job.versionError, job.error?' · '+job.error:'');ok=false;job.ok=false;}
  }
  if (versions && job.watchedMeta) {
    const turnResult = {
      ok, answer: finalText || job.text_out || '', error,
      model: job.modelSeen || usage?.model || job.model || null, usage: usage || null
    };
    const recorded = [];
    if (job.watchedBaselines?.length) {
      try {
        recorded.push(...versions.commitWatchedChanges(job.watchedBaselines, job, job.watchedMeta.config, job.watchedMeta.workflow, job.watchedMeta.prompt, turnResult));
      } catch (e) { console.error('등록 프로젝트 버전 기록 실패', e.message); }
    }
    if (process.env.WORK_DISABLE_TOUCHED !== '1' && (job.touchedBefore?.size || job.editedPaths?.length)) {
      try {
        recorded.push(...versions.commitTouchedEdits(job, job.watchedMeta.config, job.watchedMeta.workflow, job.watchedMeta.prompt, turnResult, AUTO_EXCLUDES));
      } catch (e) { console.error('수정 파일 자동 버전 기록 실패', e.message); }
    }
    if (recorded.length) {
      job.watchedVersions = recorded;
      if (!job.version) job.version = recorded[0].version;
      broadcast('job.note', { jobId: job.id, note: T`턴별 변경 기록 · ${recorded.map(r => T`${r.projectName} (${r.changedFiles.length}개 파일)`).join(', ')}` });
    }
  }
  try { versions?.watchEnd(job); } catch {} // the turn leaves the watch registry (every finish: studio turns and early errors too)
  if(job.fileJournal){try{
    try{
      if(job.version){
        const record=versions.record(job.version);
        for(const change of record.final?.changes||[])fileJournal.capture(job.fileJournal,change.file,'finish');
      }
    }finally{fileJournal.stop(job.fileJournal,job.sessionId||jobRoot(job));}}catch(e){job.error=T('파일 버전 종료 기록 실패 · {0}', e.message);ok=false;job.ok=false;}}
  job.end = turnEnd(job, ok, wasQueued); // decided once, after everything above that can still turn the turn into a failure
  recordTurnFiles(job);
  recordTurnSteps(job);
  recordUsage(job, usage);
  ctxFinish(job, usage);
  if (turnCtx && job.tc) {
    try {
      if (tcToolOn(job) && job.sessionId) {
        const m = sessions.tcSessions || (sessions.tcSessions = {}); m[job.sessionId] = job.finishedAt;
        const ks = Object.keys(m); if (ks.length > 2000) for (const k of ks.sort((a, b) => String(m[a]).localeCompare(String(m[b]))).slice(0, ks.length - 1000)) delete m[k];
        saveSessions();
      }
      turnCtx.finish(job, { ok: job.ok !== false, error: job.error || null, finalText: finalText || job.text_out || '', usage, ctxTokens: job.ctxTokens || 0, vcsId: job.version || null, files: (job.files || []).map(f => f && f.path).filter(Boolean), convRoot: jobRoot(job) || null });
    } catch (e) { job.tc = null; }
  }
  if (job.snapshot && job.snapshot.id) { const s = snapshots.find(x => x.id === job.snapshot.id); if (s) { s.sessionId = job.sessionId || s.sessionId || null; s.root = job.root || s.root || job.sessionId || null; saveSnapshots(); } }
  const doneVersions = Array.isArray(job.watchedVersions) ? [...job.watchedVersions] : [];
  if (versions && job.version && !doneVersions.some(v => v.version === job.version)) {
    try {
      const rec = versions.record(job.version);
      const ch = (rec.final?.changes || []).map(c => c.file);
      if (ch.length) {
        const reg = versions.getRegisteredProject(rec.project);
        doneVersions.unshift({ version: job.version, project: rec.project, projectName: reg?.name || path.basename(rec.folder || '') || rec.project, folder: rec.folder, changedFiles: ch });
      }
    } catch {}
  }
  if (job.preNotes) flushPreNotes(job); // a turn that ended before job.start
  broadcast('job.done', { jobId: job.id, agent: job.agent, ok, end: job.end, error: job.error,sessionId: job.sessionId || null, root: job.root || null, forkedFrom: job.fork ? job.resumeId : null, finalText: finalText || job.text_out || '', usage: usage || null, finishedAt: job.finishedAt, files: job.files || [], cwd: job.cwd, version: job.version || null, versions: doneVersions, snapshot: job.snapshot ? { id: job.snapshot.id || null, commit: job.snapshot.commit || null, skipped: job.snapshot.skipped || null } : null });
  running[job.agent].delete(job);
  try { messenger.jobEnded(job, finalText || job.text_out || ''); } catch (e) { /* messages to this turn go the other way */ }
  pump();
  try { maybeAutoReview(job); } catch (e) { /* ignore */ }
  if (job.onDone) { try { job.onDone(job); } catch (e) { /* ignore */ } }
  setTimeout(() => { refresh(); maybeAutoName(job).catch(() => {}); }, 4000); // after the hooks have written this turn
  setTimeout(() => jobs.delete(job.id), 10 * 60 * 1000);
}
// ---------- Antigravity through the Agent Client Protocol (`agy acp`) ----------
// Print mode cannot ask anyone: a command or an out-of-folder file access is refused there and the turn ends without a word.
// The ACP server asks first (session/request_permission), so the page shows the same approval card Claude gets, and it takes
// the conversation tools (agentchat) per session.
//   safe      accept-edits: edits inside the folder run; whatever else needs permission is asked in the page
//   auto      accept-edits, and this server itself answers "allow" to command / file / search / web requests
//   plan      plan mode;   readonly   default mode — in both, edits and commands are refused, other requests are asked
// A refusal makes the CLI end the turn in silence, so the turn is carried on (twice at most) with a note saying what was refused.
const AGY_PRINT = process.env.AGY_PRINT === '1'; // fall back to print mode: no approval cards, no conversation tools
// Read-only and plan turns over ACP rest on the CLI asking before it edits or runs anything. What the user has pre-approved in agy's own
// settings (permissions.allow, or a tool policy that proceeds without asking) is not asked about, and an ACP session takes no per-run
// rules; print mode does, and there a deny rule beats an allow rule. So while such pre-approvals exist, those turns run in print mode.
function agyPreApproved() {
  try { const s = JSON.parse(fs.readFileSync(path.join(HOME, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8')); return !!(s.permissions && Array.isArray(s.permissions.allow) && s.permissions.allow.length) || /^(always-proceed|proceed-in-sandbox)$/.test(String(s.toolPermission || '')); } catch (e) { return false; }
}
const agyPrintFor = job => AGY_PRINT || ((job.mode === 'readonly' || job.mode === 'plan') && agyPreApproved());
const AGY_ACP_MODE = { safe: 'accept-edits', auto: 'auto', bypass: 'accept-edits', plan: 'plan', readonly: 'default' };
const AGY_NUDGES = 2;
const AGENTCHAT_READ = /^mcp_agentchat_(list_conversations|conversation_status|read_conversation|delegate_status)$/;
const AGENTCHAT_TOOL = /^mcp_agentchat_(list_conversations|conversation_status|read_conversation|delegate_status|send_to_conversation|leave_note|stop_conversation|delegate)$/; // exact names: a server merely named agentchat… does not count
// the window's tools that ask for themselves (each change, command or new site) and refuse those in read-only and plan turns, as for Claude
const AGENTCHAT_SELF = /^mcp_agentchat_(settings|terminal|browser)$/;
// Subscription quota only. The CLI spends paid AI credits only while "Use AI Credits" is on: useG1Credits in its own settings.json, or
// userSettings.useAiCredits in the config it shares with the Antigravity apps (copied in at start-up). Both are off unless the user
// turns them on; while either is on, this page does not run Antigravity (AGY_ALLOW_CREDITS=1 lifts that).
function agyCreditsOn() {
  const on = (file, pick) => { try { return pick(JSON.parse(fs.readFileSync(file, 'utf8'))) === true; } catch (e) { return false; } };
  return on(path.join(HOME, '.gemini', 'antigravity-cli', 'settings.json'), j => j.useG1Credits) || on(path.join(HOME, '.gemini', 'config', 'config.json'), j => j.userSettings && j.userSettings.useAiCredits);
}
const AGY_CREDITS_MSG = 'Antigravity 설정에 「AI 크레딧 사용(Use AI Credits)」이 켜져 있어 실행하지 않았습니다. 이 창은 구독 한도만 쓰도록 되어 있습니다. agy의 /config 또는 Antigravity 앱 설정에서 끈 뒤 다시 보내 주세요.';
function startAgyAcp(job, prompt) {
  let child;
  try { child = treeKillOn(spawnModel(AGY_BIN, ['acp'], { cwd: job.cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: cleanChildEnv({ AGENT_CHAT_PORT: String(PORT), AGENT_CHAT_JOB: job.id, AGENT_CHAT_KEY: jobKey(job), ...projEnv(job) }) })); }
  catch (e) { return finishJob(job, { ok: false, error: T`실행 실패: ${e.message}` }); }
  let buf = '', stderr = '', seq = 0, live = false, ended = false, dead = false;
  const waiting = new Map();
  const send = o => { try { child.stdin.write(JSON.stringify(o) + '\n'); } catch (e) { /* the process is gone */ } };
  const gone = () => dead || child.exitCode !== null || child.signalCode !== null; // a process that has ended answers nothing: a request to it would wait for ever
  const call = (method, params) => new Promise((resolve, reject) => { if (gone()) return reject(new Error(T('Antigravity가 이미 끝났습니다'))); const id = ++seq; waiting.set(id, { resolve, reject }); send({ jsonrpc: '2.0', id, method, params }); });
  const close = () => { if (ended) return; ended = true; try { child.stdin.end(); } catch (e) { /* ignore */ } setTimeout(() => { try { child.kill(); } catch (e) { /* ignore */ } }, 5000).unref(); };
  // Every stop path calls job.child.kill(): withdraw open approval cards and cancel the turn first, so the CLI can still save the conversation.
  job.child = { kill: () => { for (const a of approvalsOf(job.id)) approvalDecide(a.id, false, false, T('작업을 중단했습니다')); if (live && job.sessionId) send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: job.sessionId } }); setTimeout(close, 1500).unref(); } };
  job.limitMs = turnTimeoutMs();
  const timer = job.limitMs > 0 ? setTimeout(() => { job.timedOut = true; job.child.kill(); }, job.limitMs) : null;
  const done = (ok, error, usage, finalText) => { clearTimeout(timer); close(); finishJob(job, { ok, error, finalText, usage }); agyLimitsRefresh(); };
  const why = e => (job.timedOut ? T`시간 초과(${timeoutLabel(job.limitMs)})로 중단` : job.preempted ? T('새 요청으로 전환되어 중단') : job.stopped ? T('사용자가 중단') : String((e && e.message) || e || T('오류')).slice(0, 400));
  child.stdin.on('error', () => {});
  child.stderr.on('data', d => { stderr = (stderr + d.toString('utf8')).slice(-20000); });
  child.stdout.on('data', d => {
    buf += d.toString('utf8'); let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (!line) continue;
      let m; try { m = JSON.parse(line); } catch (e) { continue; }
      if (m.method && m.id !== undefined) { // the CLI asks this client
        if (m.method === 'session/request_permission') agyPermission(job, m.params || {}).catch(() => null).then(optionId => send({ jsonrpc: '2.0', id: m.id, result: { outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } } }));
        else send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'not supported by this client' } });
      } else if (m.method) { if (m.method === 'session/update' && live) agyUpdate(job, (m.params && m.params.update) || {}); }
      else { const w = waiting.get(m.id); if (w) { waiting.delete(m.id); if (m.error) w.reject(new Error(String(m.error.message || T('ACP 오류')))); else w.resolve(m.result || {}); } }
    }
  });
  child.on('error', e => { dead = true; for (const w of waiting.values()) w.reject(new Error(T`실행 실패: ${e.message}`)); waiting.clear(); });
  child.on('close', code => { dead = true; for (const w of waiting.values()) w.reject(new Error(T`Antigravity가 끝났습니다(종료 코드 ${code}). ${stderr.trim().split('\n').slice(-3).join(' ').slice(0, 300)}`)); waiting.clear(); });
  (async () => {
    await call('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'agent-chat', version: '1' } });
    const mcpServers = job.agentTools ? [{ name: 'agentchat', command: process.execPath, args: [AGENTCHAT_MCP], env: [{ name: 'AGENT_CHAT_PORT', value: String(PORT) }, { name: 'AGENT_CHAT_JOB', value: job.id }, { name: 'AGENT_CHAT_KEY', value: jobKey(job) }, { name: 'AGENT_CHAT_MAX_WAIT', value: '150' }, ...(job.studio?[{name:'WORK_CAP',value:job.studio.cap}]:shouldVersion(job.cwd)?[{name:'WORK_CONTEXT_INDEX',value:'1'}]:[]), ...(job.branchKey?[{name:'WORK_BRANCH_KEY',value:job.branchKey}]:[]), ...(tcToolOn(job)?[{name:'AGENT_CHAT_TURN_CONTEXT',value:'1'}]:[]), ...(settingsToolOn(job)?[{name:'AGENT_CHAT_SETTINGS',value:'1'}]:[]), ...(termToolOn(job)?[{name:'AGENT_CHAT_TERMINAL',value:'1'}]:[]), ...(browserToolOn(job)?[{name:'AGENT_CHAT_BROWSER',value:'1'}]:[])] }] : []; // agy gives up on a tool call after 3 minutes: the tools answer "still running" before that
    let s;
    if (job.resumeId) {
      // resume keeps the earlier turns out of the stream; load (older builds) replays them, which `live` keeps off the page
      s = await call('session/resume', { sessionId: job.resumeId, cwd: job.cwd, mcpServers }).catch(e => { if (gone()) throw e; return call('session/load', { sessionId: job.resumeId, cwd: job.cwd, mcpServers }); });
      job.sessionId = job.resumeId;
    } else { s = await call('session/new', { cwd: job.cwd, mcpServers }); job.sessionId = s.sessionId; }
    if (!job.sessionId) throw new Error(T('Antigravity 세션을 만들지 못했습니다'));
    const offered = s.models && Array.isArray(s.models.availableModels) ? s.models.availableModels.filter(m => m && m.modelId).map(m => ({ slug: String(m.modelId), name: String(m.name || m.modelId) })) : [];
    if (offered.length) { agyModelCache.list = offered; agyModelCache.at = Date.now(); } // the session lists the models: keeps the picker current for free
    linkSession(job); broadcast('job.session', { jobId: job.id, sessionId: job.sessionId });
    if (job.model) await call('session/set_model', { sessionId: job.sessionId, modelId: job.model });
    // 자동 is Antigravity's own auto mode where the account offers it; elsewhere accept-edits, and this window then asks as in safe.
    // Any other failure ends the turn: it must not run in a looser mode than asked.
    let modeId = AGY_ACP_MODE[job.mode] || 'accept-edits';
    const offeredModes = s.modes && Array.isArray(s.modes.availableModes) ? s.modes.availableModes.map(m => String((m && (m.id || m.modeId)) || '')) : null;
    const agyNoAuto = () => { modeId = 'accept-edits'; job.autoFallback = 'accept-edits'; broadcast('job.note', { jobId: job.id, note: T('이 계정의 Antigravity에는 자동 모드가 없어, 안전처럼 명령마다 물어봅니다.') }); };
    if (modeId === 'auto' && offeredModes && offeredModes.length && !offeredModes.includes('auto')) agyNoAuto();
    try { await call('session/set_mode', { sessionId: job.sessionId, modeId }); }
    catch (e) { if (modeId !== 'auto' || gone()) throw e; agyNoAuto(); await call('session/set_mode', { sessionId: job.sessionId, modeId }); }
    job.modelSeen = job.model || (s.models && s.models.currentModelId) || '';
    if (job.modelSeen) broadcast('job.note', { jobId: job.id, note: T`모델: ${job.modelSeen}` });
    if (agyCreditsOn()) broadcast('job.note', { jobId: job.id, note: T('주의: 「AI 크레딧 사용」이 켜진 채로 실행합니다(AGY_ALLOW_CREDITS=1). 구독 한도를 넘기면 유료 크레딧이 쓰일 수 있습니다.') });
    const images = []; // pictures go in as part of the prompt (their paths are in the text as well)
    for (const a of job.attachments || []) if (IMAGE_TYPES.test(a.type || '')) { try { const b = fs.readFileSync(a.path); if (b.length <= 8e6) images.push({ type: 'image', mimeType: a.type, data: b.toString('base64') }); } catch (e) { /* unreadable: the model can still open the path */ } }
    if (job.stopped || job.timedOut) throw new Error(T('보내기 전에 중단됨')); // stopped while the session was being set up: the turn must not be submitted
    live = true;
    const used = { input_tokens: 0, cache_read_tokens: 0, output_tokens: 0 };
    let text = prompt, stop = 'end_turn';
    for (let round = 0; ; round++) {
      job.agyDenied = '';
      const before = (job.text_out || '').length;
      if(round)versionEvent(job,'context.followup',{round,text});
      const r = await call('session/prompt', { sessionId: job.sessionId, prompt: round ? [{ type: 'text', text }] : [{ type: 'text', text }, ...images] });
      const u = r.usage || {}; used.input_tokens += num(u.inputTokens); used.cache_read_tokens += num(u.cachedReadTokens); used.output_tokens += num(u.outputTokens);
      stop = r.stopReason || 'end_turn';
      if (stop !== 'end_turn' || !job.agyDenied || job.stopped || job.timedOut || round >= AGY_NUDGES) break;
      // The model never heard why its turn ended: tell it, and let it go on. What follows the marker is what the hook records as
      // the user's words: the request itself when nothing was said yet (that round left no record), a short note otherwise.
      const silent = (job.text_out || '').length === before;
      broadcast('job.note', { jobId: job.id, note: T`거부된 요청을 빼고 이어서 진행합니다: ${job.agyDenied.slice(0, 120)}` });
      if (!silent) { job.text_out += '\n\n'; broadcast('job.text', { jobId: job.id, text: '\n\n', delta: true }); }
      text = byLang(`[자동 안내] ${job.agyWhy || '방금 요청은 거부되었다'}: ${job.agyDenied}\n그 작업은 다시 시도하지 말고, 허용된 범위 안에서 사용자의 요청을 이어서 처리하라. 할 수 없으면 무엇이 막혔는지 설명하라.`,
        `[Automatic notice] ${job.agyWhy || 'the request just made was refused'}: ${job.agyDenied}\nDo not try that again: carry on with the user's request within what is allowed. If you cannot, explain what was blocked.`) + `\n${CONTEXT_END}\n${silent ? job.text : byLang('(자동 안내) 방금 거부된 요청은 빼고 계속 진행해 주세요.', '(Automatic notice) Please carry on, leaving out the request that was just refused.')}`;
    }
    const blocked = !(job.text_out || '').trim() && !!job.agyDenied; // refused to the end and nothing said: not an answer, so a debate, a team or a delegating model must not take it for one
    const ok = stop !== 'cancelled' && stop !== 'refusal' && !job.stopped && !job.timedOut && !blocked;
    done(ok, ok ? null : (job.timedOut || job.stopped) ? why() : stop === 'cancelled' ? T('턴이 취소되었습니다') : blocked ? T`답변 없이 끝났습니다. 거부된 요청: ${job.agyDenied}` : T`Antigravity가 답변을 거부했습니다(${stop})`, agyUsage(job, used), (job.text_out || '').trim());
  })().catch(e => { const msg = why(e); done(false, /auth|log ?in|sign ?in|credential/i.test(msg) ? T`${msg} → 터미널에서 agy 를 실행해 다시 로그인해 주세요.` : msg); });
}
// A permission request from the CLI: settle it by the turn's permission mode, or ask in the page. Resolves to the option to pick.
async function agyPermission(job, p) {
  const over = () => job.stopped || job.timedOut || job.status === 'done'; // being stopped or already finished: decide nothing, the caller answers "cancelled"
  if (over()) return null;
  const tc = p.toolCall || {}; const args = tc.rawInput || tc.args || {};
  const opt = re => { const o = (p.options || []).find(x => re.test(String(x.kind || ''))); return o ? o.optionId : null; };
  const yes = () => opt(/^allow_once$/) || opt(/^allow/), no = () => opt(/^reject_once$/) || opt(/^reject/);
  const name = String(tc.name || tc.kind || 'tool'), kind = String(tc.kind || '');
  const file = String(args.Path || args.AbsolutePath || args.TargetFile || ((tc.locations || [])[0] || {}).path || '');
  const target = String(args.CommandLine || file || args.Url || args.Query || tc.title || '').slice(0, 300);
  const refuse = (reason, tag) => { job.agyDenied = `${name} ${target}`.trim(); job.agyWhy = reason; job.agyRefused = tc.toolCallId || ''; broadcast('job.tool', { jobId: job.id, name, detail: `${target.slice(0, 180)} (${tag})` }); stepEnd(job, tc.toolCallId, 'fail', `(${tag})`); return no(); };
  // the chat server applies its own rules to the conversation tools (a read-only turn cannot send or stop); only a safe turn asks, as Claude's does
  if (job.agentTools && AGENTCHAT_TOOL.test(name) && (AGENTCHAT_READ.test(name) || job.mode !== 'safe')) return yes();
  if (job.agentTools && AGENTCHAT_SELF.test(name)) return yes(); // the tool asks or refuses for itself: a card here would only ask twice
  if (kind === 'read' && file && validAttachment({ path: file })) return yes(); // a file the user attached through this page
  const writes = /^(edit|delete|move|execute|switch_mode)$/.test(kind); // switch_mode: leaving plan or read-only on the model's own initiative
  if (/^(edit|delete|move)$/.test(kind) && file && !/[\\/]\.gemini[\\/]antigravity-cli[\\/]/i.test(file)) captureTouchedBefore(job, file);
  if (job.mode === 'readonly' && writes) return refuse(byLang('이 턴은 읽기 전용이라 방금 요청은 실행할 수 없다', 'this turn is read-only, so the request just made cannot run'), T('읽기 전용이라 거부'));
  if (job.mode === 'plan' && writes) return refuse(byLang('이 턴은 계획만 세우는 턴이라 방금 요청은 실행할 수 없다', 'this turn only makes a plan, so the request just made cannot run'), T('계획 모드라 거부'));
  if (job.mode === 'bypass') { broadcast('job.tool', { jobId: job.id, name, detail: T`${target.slice(0, 180)} (자동 허용)` }); return yes(); } /* 권한 무시: every request is allowed, deleting and moving included; nothing is asked (the user's choice of 2026-11-12 for 자동, moved to 권한 무시 on 2026-12-10). 자동 asks what Antigravity's own auto mode still asks about */
  if (job.allowTools && job.allowTools.has(name)) return yes();
  if (job.debateTools === 'read' && /^(read|search|fetch)$/.test(kind)) { broadcast('job.tool', { jobId: job.id, name, detail: T`${target.slice(0, 180)} (토론: 조회 자동 허용)` }); return yes(); } /* a read-level debate turn: looking things up needs no question, as for Claude */
  const input = { ...args }; if (!AGENTCHAT_TOOL.test(name)) input.description = tc.title || ''; // the conversation tools are summarised from their own arguments
  if (args.CommandLine) input.command = args.CommandLine; if (file) input.file_path = file; if (args.Url) input.url = args.Url;
  const r = await agyAsk(job, name, input);
  if (over()) return null; // the card was withdrawn (stop, time limit, turn over), not refused by the user
  if (r && r.behavior === 'allow') return yes();
  const late = /대기 시간/.test(String(r && r.message));
  return refuse(late ? byLang('승인 대기 시간이 지나 방금 요청은 거부되었다', 'the wait for approval ran out, so the request just made was refused') : byLang('사용자가 방금 요청을 거부했다', 'the user refused the request just made'), late ? T('대기 시간이 지나 거부') : T('사용자가 거부'));
}
// One approval card for an Antigravity permission request, in the shape the page and approvalDecide already use for Claude's:
// resolves to { behavior: 'allow' | 'deny', … } when the user answers, the job ends, or ten minutes pass.
function agyAsk(job, tool, input) {
  const id = `a${++approvalSeq}-${Date.now().toString(36)}`;
  return new Promise(resolve => {
    const a = { id, jobId: job.id, agent: job.agent, tool, input: input || {}, summary: approvalSummary(tool, input), created: new Date().toISOString(), resolve };
    a.timer = setTimeout(() => approvalDecide(id, false, false, '대기 시간(10분)이 지나 거부되었습니다'), APPROVAL_TIMEOUT_MS);
    approvals.set(id, a);
    broadcast('approval.ask', { id, jobId: a.jobId, agent: a.agent, tool, summary: a.summary, input: a.input, created: a.created });
  });
}
// session/update notifications of the running turn: answer text and tool calls.
function agyUpdate(job, u) {
  const k = u.sessionUpdate;
  if (k === 'agent_thought_chunk') { stepThinkChunk(job, u.content && u.content.type === 'text' ? String(u.content.text || '') : ''); return; } // the model's thought: shown in the step list only
  if (k === 'agent_message_chunk') { const t = u.content && u.content.type === 'text' ? String(u.content.text || '') : ''; if (t) { job.text_out = (job.text_out || '') + t; broadcast('job.text', { jobId: job.id, text: t, delta: true }); stepText(job, t, true); } return; }
  if (k !== 'tool_call' && k !== 'tool_call_update') return;
  const args = u.rawInput || u.args || {}; const name = String(u.name || u.kind || 'tool');
  const file = String(args.Path || args.AbsolutePath || args.TargetFile || ((u.locations || [])[0] || {}).path || '').replace(/^\/(?=[A-Za-z]:)/, ''); // finished calls report /C:/…
  const detail = String(args.CommandLine || file || args.Query || args.Url || args.SearchDirectory || u.title || '').slice(0, 200);
  const what = String(args.CommandLine || file || args.Query || args.Url || args.SearchDirectory || '');
  const lab = genericStepOf(name, what); if (u.title && !/^mcp_/.test(name)) lab.label = String(u.title); // the CLI's own one-line title of the call
  if(u.status!=='completed' && u.status!=='failed' && u.kind==='edit' && file && !/[\\/]\.gemini[\\/]antigravity-cli[\\/]/i.test(file))rememberToolFile(job,u.toolCallId,file);
  if(u.status==='completed' || u.status==='failed')finishToolFile(job,u.toolCallId,u.status==='completed' && !u.rawOutput?.isError);
  if (k === 'tool_call') { broadcast('job.tool', { jobId: job.id, name, detail, started: true }); stepTool(job, { id: u.toolCallId, tool: name, label: lab.label, detail: what, input: args }); return; }
  if (u.status !== 'completed' && u.status !== 'failed') return;
  versionToolResult(job,u.toolCallId,u.status,u.content || u.rawOutput?.output,u.rawOutput?.exitCode);
  if (!stepEnd(job, u.toolCallId, u.status === 'failed' ? 'fail' : 'done')) stepTool(job, { id: u.toolCallId, tool: name, label: lab.label, detail: what, state: u.status === 'failed' ? 'fail' : 'done', input: args });
  if (u.status === 'failed' && u.toolCallId && u.toolCallId === job.agyRefused) return; // the refusal line already said why
  // plan files and other artifacts the CLI keeps under its own folder are not changes to the user's files
  if (u.status === 'completed' && !u.rawOutput?.isError && u.kind === 'edit' && file && !/[\\/]\.gemini[\\/]antigravity-cli[\\/]/i.test(file)) addFile(job, path.isAbsolute(file) ? file : path.join(job.cwd, file), /^write/.test(name) ? 'write' : 'edit',true);
  broadcast('job.tool', { jobId: job.id, name, detail: detail + (u.status === 'failed' ? T(' (실패 또는 거부)') : '') });
}
// ---------- usage: per-turn token counts for both models + the latest subscription-limit snapshot each tool reported ----------
const num = v => (Number.isFinite(Number(v)) ? Number(v) : 0);
let usageLog = [];
try { usageLog = fs.readFileSync(USAGE_FILE, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(r => r && r.ts); } catch (e) { /* none yet */ }
const limits = { claude: null, codex: null, antigravity: null };
try { Object.assign(limits, JSON.parse(fs.readFileSync(LIMITS_FILE, 'utf8'))); } catch (e) { /* none yet */ }
// Claude's windows are stored under the names its /usage reading uses ("five_hour", "seven_day", "Fable · 주간"). A rate_limit_event names
// them by Claude Code's internal types, which are mapped onto those names so that one limit is one window. seven_day_overage_included is
// the weekly limit of the model a plan meters on its own beside the all-model week: Fable on 2026-12-09 (the CLI's own strings "You've
// reached your Fable limit for this week" and "overage-included models"; its reset time was that of the "Fable · 주간" of /usage, and its
// figure rose while a Fable turn ran). It takes the name of the one per-model weekly window the stored figures hold, else "Fable · 주간".
// A type this code does not know is left out: under a made-up label it could show one limit twice again, and its raw name means nothing
// to the user.
const CLAUDE_EVENT_WINDOWS = { five_hour: 'five_hour', seven_day: 'seven_day', seven_day_opus: 'Opus · 주간', seven_day_sonnet: 'Sonnet · 주간' };
function claudeWindowName(type, have) {
  if (CLAUDE_EVENT_WINDOWS[type]) return CLAUDE_EVENT_WINDOWS[type];
  if (/ · (5시간|주간)$/.test(type)) return type;
  if (type !== 'seven_day_overage_included') return null;
  const own = Object.keys(have || {}).filter(k => / · 주간$/.test(k) && !/^(Opus|Sonnet) · /.test(k));
  return own.length === 1 ? own[0] : 'Fable · 주간';
}
// renames and drops as above; two readings of one limit keep the newer one (by its record time, else the entry's)
function claudeNamedWindows(ws, have, at) {
  const out = {}, t = w => Date.parse((w && w.at) || at || '') || 0;
  for (const [k, w] of Object.entries(ws || {})) { const name = w && claudeWindowName(k, have); if (name && (!out[name] || t(w) >= t(out[name]))) out[name] = w; }
  return out;
}
// figures stored before this mapping may hold one limit twice ("seven_day_overage_included" beside "Fable · 주간"): cleaned on load
if (limits.claude && limits.claude.windows) {
  const ws = claudeNamedWindows(limits.claude.windows, limits.claude.windows, limits.claude.at);
  if (Object.keys(ws).join('\n') !== Object.keys(limits.claude.windows).join('\n')) { limits.claude.windows = ws; try { fs.writeFileSync(LIMITS_FILE, JSON.stringify(limits, null, 1)); } catch (e) { /* memory only */ } }
}
// cost: total_cost_usd as the CLI reports it, which is the running total of the whole session (a resumed session carries its earlier
// turns), not this turn's own cost; usageReport charges each turn what that total grew by (claudeTurnCosts).
// A window turn sums every result line it printed (job.resAcc, claude-subagents.js noteResult) and carries `sub`: what it used outside its
// main loop, per model (its subagents and any other call the CLI made), which result.usage leaves out. Helper runs pass a result alone.
function claudeUsage(job, o) {
  const a = job.resAcc;
  if (a && a.n) {
    const m = a.main, sub = claudeSubs.outsideMain(job, job.modelSeen || job.model || '');
    return { input: m.input, cached: m.cached, cache_write: m.cache_write, output: m.output, cost: a.cost, api_ms: a.api_ms, turns: a.turns || 1, model: job.modelSeen || Object.keys((o && o.modelUsage) || {})[0] || job.model || '', ...(a.cw5mSeen ? { cw5m: m.cw5m } : {}), ...(sub ? { sub } : {}) };
  }
  const u = o.usage || {}, cc = u.cache_creation && typeof u.cache_creation === 'object' ? u.cache_creation : null;
  return { input: num(u.input_tokens), cached: num(u.cache_read_input_tokens), cache_write: num(u.cache_creation_input_tokens), output: num(u.output_tokens), cost: Number(o.total_cost_usd) || 0, api_ms: num(o.duration_api_ms), turns: num(o.num_turns) || 1, model: job.modelSeen || Object.keys(o.modelUsage || {})[0] || job.model || '',
    ...(cc && cc.ephemeral_5m_input_tokens != null ? { cw5m: num(cc.ephemeral_5m_input_tokens) } : {}) };
}
function codexUsage(job, u) {
  if (!u) return null;
  // Codex counts cached tokens inside input_tokens; the records keep input without its cached part, like the other models'
  return { input: Math.max(0, num(u.input_tokens) - num(u.cached_input_tokens)), cached: num(u.cached_input_tokens), cache_write: num(u.cache_write_input_tokens), output: num(u.output_tokens), cost: 0, api_ms: 0, turns: 1, model: job.model || codexModelOf(job.sessionId) || '' };
}
// Antigravity reports ordinary input and cache reads apart already (its own records split every step exactly; e.g. one Argon turn:
// input 206,819, cache reads 1,205,594). Taking the cache off the input again left the input at 0 for 238 of 282 turns until 2026-12-08.
function agyUsage(job, u) {
  if (!u) return null;
  return { input: num(u.input_tokens), cached: num(u.cache_read_tokens), cache_write: 0, output: num(u.output_tokens), cost: 0, api_ms: 0, turns: 1, model: job.modelSeen || job.model || '' };
}
// Codex exec does not say which model answered; its session file does (turn_context.model).
function codexModelOf(sessionId) {
  if (!sessionId) return '';
  let found = null;
  const walk = (dir, depth) => { if (found) return; let names = []; try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; } for (const d of names) { if (found) return; const p = path.join(dir, d.name); if (d.isDirectory()) { if (depth < 4) walk(p, depth + 1); } else if (d.name.includes(sessionId) && d.name.endsWith('.jsonl')) found = p; } };
  walk(CODEX_SESSIONS, 0);
  if (!found) return '';
  try { const m = readHead(found, 128 * 1024).match(/"model":"([^"]+)"/); return m ? m[1] : ''; } catch (e) { return ''; }
}
function recordUsage(job, u) {
  if (!u) return;
  const rec = { ts: job.finishedAt || new Date().toISOString(), agent: job.agent, model: u.model || job.model || '', effort: job.effort || '', kind: job.kind || (job.debateId ? 'debate' : 'chat'),
    jobId: job.id || null, session_id: job.sessionId || null, root: job.root || null, cwd: job.cwd || '', ok: job.ok !== false,
    ms: job.startedAt && job.finishedAt ? Math.max(0, new Date(job.finishedAt) - new Date(job.startedAt)) : 0, api_ms: num(u.api_ms), turns: num(u.turns) || 1,
    input: num(u.input), cached: num(u.cached), cache_write: num(u.cache_write), output: num(u.output), cost: Number(u.cost) || 0, ...(u.cw5m != null ? { cw5m: num(u.cw5m) } : {}), ...(u.sub ? { sub: u.sub } : {}) };
  usageLog.push(rec);
  try { fs.mkdirSync(STATE_DIR, { recursive: true }); fs.appendFileSync(USAGE_FILE, JSON.stringify(rec) + '\n'); } catch (e) { /* memory only */ }
  broadcast('usage.turn', rec);
}
function noteLimits(agent, lim, full) {
  if (!lim) return limits[agent];
  // Every window carries the time it was recorded. For Claude an event that names some windows updates those and keeps the others
  // (a rate_limit_event usually carries only the window it is about); full = a complete snapshot (claude /usage) that replaces them.
  const stamp = (ws, at) => { const o = {}; for (const [k, w] of Object.entries(ws || {})) if (w) o[k] = { ...w, at: w.at || at }; return o; };
  const old = limits[agent];
  if (agent === 'claude' && !full && old && old.windows) lim = { ...old, ...lim, windows: { ...stamp(old.windows, old.at), ...stamp(lim.windows, lim.at) } };
  else lim = { ...lim, windows: stamp(lim.windows, lim.at) };
  limits[agent] = lim;
  try { fs.mkdirSync(STATE_DIR, { recursive: true }); fs.writeFileSync(LIMITS_FILE, JSON.stringify(limits, null, 1)); } catch (e) { /* ignore */ }
  broadcast('usage.limits', { agent, ...lim });
  return lim;
}
const epochIso = s => (s ? new Date(Number(s) * (Number(s) < 1e12 ? 1000 : 1)).toISOString() : null);
// Claude Code reports its subscription windows in rate_limit_event (utilization 0..1, resetsAt in epoch seconds), named as above.
// null when the event names no window this code knows: it then changes nothing (nor does it make the stored figure look fresh).
function normalizeClaudeLimits(info) {
  const windows = {};
  for (const [k, w] of Object.entries(info.unifiedWindows || {})) windows[k] = { pct: Math.round((Number(w.utilization) || 0) * 1000) / 10, resetsAt: epochIso(w.resetsAt), status: w.status || '' };
  if (!Object.keys(windows).length && info.rateLimitType) windows[info.rateLimitType] = { pct: Math.round((Number(info.utilization) || 0) * 1000) / 10, resetsAt: epochIso(info.resetsAt), status: info.status || '' };
  const named = claudeNamedWindows(windows, limits.claude && limits.claude.windows);
  if (!Object.keys(named).length) return null;
  return { at: new Date().toISOString(), windows: named, status: info.status || '', overage: !!info.isUsingOverage, source: '이 창의 Claude 턴' };
}
// Claude's plan usage without a model call: `claude -p /usage` answers with no turn (num_turns 0, no tokens) and the CLI writes what
// it fetched into .claude.json (cachedUsageUtilization). Interactive Claude Code sessions refresh that entry too, so it is read
// first (a file read, at most once a minute); the CLI is started only when the stored figure is still older than minAge.
const CLAUDE_STATE_JSON = path.join(process.env.CLAUDE_CONFIG_DIR || HOME, '.claude.json');
const CLAUDE_LIMIT_MIN = 10 * 60000, CLAUDE_LIMIT_BACKOFF = 30 * 60000, CLAUDE_LIMIT_IDLE = 6 * 3600000, CLAUDE_LIMIT_PAID = 24 * 3600000;
const claudeLimit = { busy: false, readAt: 0, triedAt: null, ok: null, error: '', next: 0, paid: false };
function claudeLimitsFromCache(c) {
  const u = c && c.utilization; if (!u || !c.fetchedAtMs) return null;
  const at = new Date(Number(c.fetchedAtMs)).toISOString();
  const iso = s => { const t = Date.parse(s || ''); return Number.isFinite(t) ? new Date(t).toISOString() : null; };
  const win = (pct, resets) => ({ pct: Math.round((Number(pct) || 0) * 10) / 10, resetsAt: iso(resets), at });
  const list = Array.isArray(u.limits) ? u.limits : [];
  const windows = {};
  if (u.five_hour) windows.five_hour = win(u.five_hour.utilization, u.five_hour.resets_at);
  if (u.seven_day) windows.seven_day = win(u.seven_day.utilization, u.seven_day.resets_at);
  else { const all = list.find(l => l && l.kind === 'weekly_all'); if (all) windows.seven_day = win(all.percent, all.resets_at); }
  for (const l of list) { const name = l && l.kind === 'weekly_scoped' && l.scope && l.scope.model && l.scope.model.display_name; if (name) windows[`${name} · 주간`] = win(l.percent, l.resets_at); }
  for (const [k, name] of [['seven_day_opus', 'Opus'], ['seven_day_sonnet', 'Sonnet']]) if (u[k] && !windows[`${name} · 주간`]) windows[`${name} · 주간`] = win(u[k].utilization, u[k].resets_at);
  if (!Object.keys(windows).length) return null;
  return { at, windows, source: 'claude /usage (모델 호출 없음)' };
}
function readClaudeCache() {
  try { if (fs.statSync(CLAUDE_STATE_JSON).size > 20 * 1024 * 1024) return null; return JSON.parse(fs.readFileSync(CLAUDE_STATE_JSON, 'utf8')).cachedUsageUtilization || null; } catch (e) { return null; }
}
// Takes the figures the CLI last wrote when they are newer than what is stored. minMs: true only for figures fetched after then.
function claudeLimitsTakeCache(minMs) {
  const c = readClaudeCache(); const f = c ? Number(c.fetchedAtMs) || 0 : 0; if (!f) return false;
  const have = limits.claude ? Date.parse(limits.claude.at) || 0 : 0;
  if (minMs && f < minMs) return false;
  if (f <= have) return !!minMs; // a turn reported something newer meanwhile: fresh all the same
  const lim = claudeLimitsFromCache(c); if (!lim) return false;
  noteLimits('claude', lim, true); return true;
}
function claudeLimitsAge() { const at = limits.claude ? Date.parse(limits.claude.at) : 0; return at ? Date.now() - at : Infinity; }
// Not held across a restart: a cut run is simply tried again later. A failed run waits CLAUDE_LIMIT_BACKOFF before the next.
// Breaker: once a run's result shows that a model was used (a future CLI might send "/usage" to the model), runs start at most
// once in 24 hours from then on, whatever their outcome (the user's rule for a paid check: once a day). Kept in memory only.
function claudeLimitsRefresh(minAge) {
  if (Date.now() - claudeLimit.readAt >= 60000) { claudeLimit.readAt = Date.now(); claudeLimitsTakeCache(); }
  if (restarting || claudeLimit.busy || Date.now() < claudeLimit.next || claudeLimitsAge() < (minAge || CLAUDE_LIMIT_MIN) || !fs.existsSync(CLAUDE_BIN)) return;
  const t0 = Date.now(); claudeLimit.busy = true; claudeLimit.triedAt = new Date(t0).toISOString(); claudeLimit.next = t0 + (claudeLimit.paid ? CLAUDE_LIMIT_PAID : CLAUDE_LIMIT_MIN);
  const done = (ok, error) => { claudeLimit.busy = false; claudeLimit.ok = ok; claudeLimit.error = error || ''; claudeLimit.next = Date.now() + (claudeLimit.paid ? CLAUDE_LIMIT_PAID : ok ? CLAUDE_LIMIT_MIN : CLAUDE_LIMIT_BACKOFF); };
  const cwd = helperDir();
  let child;
  try {
    child = spawnModel(CLAUDE_BIN, ['-p', '/usage', '--model', 'haiku', '--effort', 'low', '--max-turns', '1', '--no-session-persistence', '--strict-mcp-config', '--output-format', 'stream-json', '--verbose'],
      { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: cleanChildEnv({ AGENTS_HANDOFF_SKIP: '1' }) });
  } catch (e) { return done(false, T('Claude CLI를 띄우지 못함')); }
  let buf = '', result = null, over = false, evented = false;
  const onLine = line => { let o; try { o = JSON.parse(line); } catch (e) { return; } if (o.type === 'rate_limit_event' && o.rate_limit_info) { const l = normalizeClaudeLimits(o.rate_limit_info); if (l) { noteLimits('claude', l); evented = true; } } else if (o.type === 'result') result = o; };
  const timer = setTimeout(() => { try { child.kill(); } catch (e) { /* ignore */ } }, 90000);
  child.stdout.on('data', d => { buf += d.toString('utf8'); let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (line) onLine(line); } });
  child.stderr.on('data', () => {});
  const finish = why => {
    if (over) return; over = true; clearTimeout(timer); if (buf.trim()) onLine(buf.trim());
    const u = (result && result.usage) || {};
    // /usage calls no model today; should that ever change, what it cost is recorded under 'limits' instead of passing unseen
    if (result && (num(result.num_turns) || num(u.input_tokens) || num(u.output_tokens) || num(u.cache_read_input_tokens) || num(u.cache_creation_input_tokens))) {
      claudeLimit.paid = true;
      recordUsage({ agent: 'claude', model: 'haiku', effort: 'low', kind: 'limits', startedAt: new Date(t0).toISOString(), finishedAt: new Date().toISOString(), ok: !result.is_error, sessionId: result.session_id || null, cwd }, claudeUsage({ model: 'haiku' }, result));
    }
    // The CLI does not fetch again when its own cached figure is only minutes old, so "ok" means: the stored figure is fresh now
    // (taken from the cache, or from a rate_limit_event during this run), not that the cache was rewritten by this very run.
    claudeLimitsTakeCache();
    const ok = evented || claudeLimitsAge() < CLAUDE_LIMIT_MIN;
    done(ok, ok ? '' : why || (result && result.is_error ? T('claude /usage가 오류로 끝남') : T('claude /usage가 한도 값을 남기지 않음')));
  };
  child.on('error', () => finish(T('Claude CLI를 띄우지 못함')));
  child.on('close', () => finish());
  try { child.stdin.on('error', () => {}); child.stdin.end(); } catch (e) { /* ignore */ }
}
function claudeLimitState() { return { triedAt: claudeLimit.triedAt, ok: claudeLimit.ok, error: claudeLimit.error, nextAt: claudeLimit.next ? new Date(claudeLimit.next).toISOString() : null, busy: claudeLimit.busy, paid: claudeLimit.paid }; }
// Without a page asking, the figure is still kept within about six hours: checked a minute after the start, then every half hour,
// and refreshed only when older than that. A page asking through /api/usage refreshes a figure older than ten minutes.
setTimeout(() => { claudeLimitsRefresh(CLAUDE_LIMIT_IDLE); setInterval(() => claudeLimitsRefresh(CLAUDE_LIMIT_IDLE), 30 * 60000); }, 60000);
// ---- Claude model names with their versions, and a Claude CLI that keeps itself current ----
// The picker's Claude entries are aliases (fable, opus, …) that each CLI version maps to a model of its own: CLI 2.1.318 ran `fable`
// as Fable 5.1, 2.1.321 and later run Fable 5.2. Which model an alias stands for is read from the CLI: the init line of
// `claude -p /cost --model <alias>` names it (num_turns 0, no tokens, about 6 s; checked on 2.1.318 and 2.1.339), and so does the init
// line of every local Claude turn. Kept per build of the executable (its size and time) in state/claude-models.json.
// A window that only runs `claude -p` never updates the CLI (the interactive CLI updates itself, -p does not), which kept this window
// on 2.1.318 from 2026-11-04 to 2026-12-08. So `claude update` runs at most once a day while nothing else is under way; Claude turns that
// arrive meanwhile wait in the queue (blockedBy 'update') and a restart is refused (holdWork) until it has finished. The update moves
// the running executable aside (claude.exe.old.*) before it puts the new one in place. CLAUDE_AUTO_UPDATE=0 turns the update off.
const CLAUDE_MODELS_FILE = path.join(STATE_DIR, 'claude-models.json');
const CLAUDE_PROBE_RETRY = 30 * 60000, CLAUDE_UPDATE_EVERY = 24 * 3600000;
// the first look 90 s after the start (the first update check after 10 minutes, then every 10 minutes); a test instance shortens these
const CLAUDE_PROBE_START = Number(process.env.CLAUDE_PROBE_START_MS) || 90000, CLAUDE_UPDATE_CHECK = Number(process.env.CLAUDE_UPDATE_CHECK_MS) || 10 * 60000, CLAUDE_UPDATE_START = Number(process.env.CLAUDE_UPDATE_START_MS) || CLAUDE_UPDATE_CHECK;
const claudeCli = (() => {
  let s = {}; try { s = JSON.parse(fs.readFileSync(CLAUDE_MODELS_FILE, 'utf8')) || {}; } catch (e) { /* first run */ }
  return { stamp: String(s.stamp || ''), version: String(s.version || ''), ids: s.ids && typeof s.ids === 'object' ? s.ids : {}, paidStamp: String(s.paidStamp || ''),
    updateAt: Number(s.updateAt) || 0, updated: s.updated || null, updateError: String(s.updateError || ''), probing: false, updating: false, failed: {} };
})();
function saveClaudeCli() {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const tmp = CLAUDE_MODELS_FILE + '.tmp-' + crypto.randomUUID().slice(0, 8);
    const { stamp, version, ids, paidStamp, updateAt, updated, updateError } = claudeCli;
    fs.writeFileSync(tmp, JSON.stringify({ stamp, version, ids, paidStamp, updateAt, updated, updateError }, null, 1));
    fs.renameSync(tmp, CLAUDE_MODELS_FILE);
  } catch (e) { /* memory only */ }
}
function claudeBinStamp() { try { const s = fs.statSync(CLAUDE_BIN); return s.isFile() ? `${s.size}:${Math.round(s.mtimeMs)}` : ''; } catch (e) { return ''; } }
// a new build of the CLI may map the aliases differently: what was read for the old one is dropped
function claudeStampCheck() {
  const stamp = claudeBinStamp(); if (!stamp || stamp === claudeCli.stamp) return false;
  claudeCli.stamp = stamp; claudeCli.ids = {}; claudeCli.version = ''; claudeCli.failed = {}; saveClaudeCli(); return true;
}
// "claude-opus-5-5" → "Opus 5.5", "claude-fable-5-2" → "Fable 5.2", "claude-opus-4-1-20250805" → "Opus 4.1",
// "claude-sonnet-4-5@20250929" → "Sonnet 4.5", "us.anthropic.claude-3-5-sonnet-20241022-v2:0" → "Sonnet 3.5"; '' when no family is named
function claudeModelName(id) {
  const s = String(id || '').toLowerCase().replace(/\[[^\]]*\]$/, '').replace(/^.*?anthropic\./, '').replace(/-v\d+(:\d+)?$/, '');
  const fam = (s.match(/(?:^|[-_.@])(fable|opus|sonnet|haiku)(?=$|[-_.@])/) || [])[1]; if (!fam) return '';
  const nums = s.split(/[-_.@]/).filter(t => /^\d{1,2}$/.test(t));
  return fam[0].toUpperCase() + fam.slice(1) + (nums.length ? ' ' + nums.join('.') : '');
}
// the picker's list: an alias that has been read shows its model ("Opus 5.5"); "기본" keeps its name and carries the model as `resolved`
function claudeModelList() {
  return CLAUDE_MODELS.map(m => { const id = claudeCli.ids[m.slug], nm = claudeModelName(id); if (!nm) return m; return m.slug ? { ...m, name: nm, id } : { ...m, id, resolved: nm }; });
}
function claudeCliState() {
  return { version: claudeCli.version, probing: claudeCli.probing, updating: claudeCli.updating, updateAt: claudeCli.updateAt ? new Date(claudeCli.updateAt).toISOString() : null, updated: claudeCli.updated, updateError: claudeCli.updateError };
}
// what the init line of a local Claude turn says the alias it was started with stands for
function claudeNoteModel(job, model, version) {
  const slug = String((job && job.model) || '');
  if (!CLAUDE_MODELS.some(m => m.slug === slug) || !claudeModelName(model)) return;
  const fresh = claudeStampCheck(); let changed = fresh;
  if (version && claudeCli.version !== String(version)) { claudeCli.version = String(version); changed = true; }
  if (claudeCli.ids[slug] !== String(model)) { claudeCli.ids[slug] = String(model); changed = true; }
  if (changed) { saveClaudeCli(); broadcast('meta.changed', {}); }
  if (fresh) setTimeout(claudeProbe, 5000); // the other aliases of the new build
}
// One alias at a time, each run going on with the next one that has not been read; a failed alias is tried again after 30 minutes.
function claudeProbe() {
  if (claudeCli.probing || claudeCli.updating || restarting || !fs.existsSync(CLAUDE_BIN)) return;
  claudeStampCheck();
  const stamp = claudeCli.stamp; if (!stamp || claudeCli.paidStamp === stamp) return;
  const slug = CLAUDE_MODELS.map(m => m.slug).find(s => !claudeCli.ids[s] && !(claudeCli.failed[s] > Date.now()));
  if (slug === undefined) return;
  claudeCli.probing = true;
  const t0 = Date.now(), cwd = helperDir();
  const args = ['-p', '/cost', '--max-turns', '1', '--no-session-persistence', '--strict-mcp-config', '--output-format', 'stream-json', '--verbose'];
  if (slug) args.push('--model', slug);
  let child;
  try { child = spawnModel(CLAUDE_BIN, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: cleanChildEnv({ AGENTS_HANDOFF_SKIP: '1' }) }); }
  catch (e) { claudeCli.probing = false; claudeCli.failed[slug] = Date.now() + CLAUDE_PROBE_RETRY; return; }
  let buf = '', model = '', version = '', result = null, over = false;
  const onLine = line => { let o; try { o = JSON.parse(line); } catch (e) { return; } if (o.type === 'system' && o.subtype === 'init') { model = String(o.model || ''); version = String(o.claude_code_version || ''); } else if (o.type === 'result') result = o; };
  const timer = setTimeout(() => { try { child.kill(); } catch (e) { /* ignore */ } }, 60000);
  child.stdout.on('data', d => { buf += d.toString('utf8'); let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (line) onLine(line); } });
  child.stderr.on('data', () => {});
  const finish = () => {
    if (over) return; over = true; clearTimeout(timer); if (buf.trim()) onLine(buf.trim()); claudeCli.probing = false;
    const u = (result && result.usage) || {};
    // /cost calls no model today; should a future CLI send it to one, what it cost is recorded and this build is not asked again
    if (result && (num(result.num_turns) || num(u.input_tokens) || num(u.output_tokens) || num(u.cache_read_input_tokens) || num(u.cache_creation_input_tokens))) {
      claudeCli.paidStamp = stamp; saveClaudeCli();
      recordUsage({ agent: 'claude', model: slug || 'default', effort: '', kind: 'limits', startedAt: new Date(t0).toISOString(), finishedAt: new Date().toISOString(), ok: !result.is_error, sessionId: result.session_id || null, cwd }, claudeUsage({ model: slug }, result));
    }
    if (claudeBinStamp() !== stamp) { setTimeout(claudeProbe, 1000); return; } // the executable changed while it ran
    if (claudeModelName(model)) { claudeCli.ids[slug] = model; if (version) claudeCli.version = version; saveClaudeCli(); broadcast('meta.changed', {}); setTimeout(claudeProbe, 500); }
    else claudeCli.failed[slug] = Date.now() + CLAUDE_PROBE_RETRY;
  };
  child.on('error', finish); child.on('close', finish);
  try { child.stdin.on('error', () => {}); child.stdin.end(); } catch (e) { /* ignore */ }
}
function claudeUpdate() {
  if (process.env.CLAUDE_AUTO_UPDATE === '0' || claudeCli.updating || claudeCli.probing || claudeLimit.busy || restarting || !fs.existsSync(CLAUDE_BIN)) return;
  if (Date.now() - claudeCli.updateAt < CLAUDE_UPDATE_EVERY || busyReason()) return; // once a day, and only while no turn runs or waits
  claudeCli.updating = true; claudeCli.updateAt = Date.now(); saveClaudeCli();
  const release = holdWork(T('Claude CLI를 업데이트하는 중입니다'));
  let child = null, out = '', over = false;
  const timer = setTimeout(() => { try { if (child) child.kill(); } catch (e) { /* ignore */ } }, 10 * 60000);
  const finish = code => {
    if (over) return; over = true; clearTimeout(timer); claudeCli.updating = false; release();
    const text = out.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').trim();
    const m = text.match(/updated from (\S+) to (?:version )?(\S+)/i);
    if (m) claudeCli.updated = { from: m[1], to: m[2].replace(/[.,]$/, ''), at: new Date().toISOString() };
    claudeCli.updateError = code === 0 ? '' : (text.split('\n').filter(Boolean).pop() || T`종료 코드 ${code}`).slice(0, 300);
    saveClaudeCli(); pump(); if (m) broadcast('meta.changed', {}); setTimeout(claudeProbe, 1000);
  };
  try { child = spawnModel(CLAUDE_BIN, ['update'], { cwd: helperDir(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: cleanChildEnv({ AGENTS_HANDOFF_SKIP: '1' }) }); }
  catch (e) { out = T('Claude CLI를 띄우지 못함'); return finish(-1); }
  child.stdout.on('data', d => { out += d.toString('utf8'); }); child.stderr.on('data', d => { out += d.toString('utf8'); });
  child.on('error', () => { out += T('\nClaude CLI를 띄우지 못함'); finish(-1); }); child.on('close', code => finish(code));
}
setTimeout(() => { claudeProbe(); setInterval(claudeProbe, CLAUDE_PROBE_RETRY); }, CLAUDE_PROBE_START);
// ---- context usage per model of a conversation (src/server/context-usage.js; the page's web/context-usage.js shows it) ----
const ctxUsage = require('./context-usage.js').createContextUsage({ file: path.join(STATE_DIR, 'context-windows.json') });
// a running turn reported the context of a model call: the page asks again (at most every 1.5 s per turn)
function ctxLive(job, used, window) {
  if (!ctxUsage.noteLive(job, used, window)) return;
  const t = Date.now(); if (t - (job.ctxSentAt || 0) < 1500) return; job.ctxSentAt = t;
  broadcast('ctx.usage', { root: jobRoot(job) || null, agent: job.agent, jobId: job.id });
}
// before the turn store records the turn: Antigravity's estimate becomes the turn's context (what maybeStartFresh reads next time)
function ctxFinish(job, usage) {
  if (job.agent === 'antigravity' && !job.ctxTokens && usage) job.ctxTokens = require('./context-usage.js').agyEstimate(usage, (job.steps || []).filter(s => s.kind === 'tool').length) || 0;
  ctxUsage.endLive(job, job.ctxTokens || (usage && usage.ctx) || 0);
  const model = job.modelSeen || (usage && usage.model) || '';
  if (job.agent === 'claude' && ctxUsage.needProbe(model)) setTimeout(() => claudeCtxProbe(model), 1000);
}
// the context window of a Claude model, read without a session and without a model call (see context-usage.js)
function claudeCtxProbe(model) {
  if (restarting || !fs.existsSync(CLAUDE_BIN) || !ctxUsage.needProbe(model)) return;
  const t0 = Date.now(), cwd = helperDir();
  ctxUsage.probeClaude(model, args => spawnModel(CLAUDE_BIN, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: cleanChildEnv({ AGENTS_HANDOFF_SKIP: '1' }) }),
    result => recordUsage({ agent: 'claude', model, effort: '', kind: 'limits', startedAt: new Date(t0).toISOString(), finishedAt: new Date().toISOString(), ok: !result.is_error, sessionId: result.session_id || null, cwd }, claudeUsage({ model }, result)))
    .then(w => { if (w) broadcast('ctx.usage', { root: null }); });
}
// GET /api/context-usage?root=: one entry per company; the session is the conversation's latest of that model (the one the next turn
// resumes and maybeStartFresh checks), a running turn's live value first. resetTokens = the new-session threshold (0 = off).
function ctxView(root) {
  const reset = turnCtx ? contextResetLimit() : 0;
  const conv = root ? findConversation(root) : null;
  const models = ['claude', 'codex', 'antigravity'].map(agent => {
    let session = conv && conv.latest ? conv.latest[agent] || null : null, lv = null, run = false;
    if (root) for (const j of jobs.values()) if (j.agent === agent && j.status === 'running' && jobRoot(j) === root) { run = true; lv = ctxUsage.liveOf(j) || lv; if (j.sessionId) session = j.sessionId; }
    if (lv) return ctxUsage.entry(agent, { session, model: lv.model, used: lv.used, window: lv.window, at: lv.at, running: true });
    if (!session) return ctxUsage.entry(agent, { running: run });
    let r = null; try { r = turnCtx ? turnCtx.lastCtxInfo(agent, session) : null; } catch (e) { r = null; }
    if (!r) r = ctxUsage.lastMem(agent, session);
    const model = (r && r.model) || '';
    if (agent === 'claude' && ctxUsage.needProbe(model)) claudeCtxProbe(model);
    return ctxUsage.entry(agent, { session, model, used: r ? r.tokens : 0, at: r ? r.at : null, running: run });
  });
  return { root: root || null, resetTokens: reset, models };
}
setTimeout(() => { claudeUpdate(); setInterval(claudeUpdate, CLAUDE_UPDATE_CHECK); }, CLAUDE_UPDATE_START);
// Codex writes its ChatGPT limits into its own session files (token_count events: used_percent per 5-hour / weekly window).
function normalizeCodexLimits(rl, ts) {
  const windows = {};
  for (const k of ['primary', 'secondary']) {
    const w = rl[k]; if (!w) continue;
    const mins = num(w.window_minutes);
    const key = mins === 300 ? 'five_hour' : mins === 10080 ? 'seven_day' : (mins ? Math.round(mins / 60) + '시간' : k);
    windows[key] = { pct: Math.round((Number(w.used_percent) || 0) * 10) / 10, resetsAt: w.resets_at ? epochIso(w.resets_at) : (w.resets_in_seconds != null ? new Date(new Date(ts).getTime() + num(w.resets_in_seconds) * 1000).toISOString() : null) };
  }
  const out = { at: ts, windows, source: 'Codex 세션 파일', plan: rl.plan_type || '' };
  if (rl.credits && rl.credits.balance != null) out.credits = String(rl.credits.balance);
  return out;
}
// The same limits as app-server pushes them during a turn (account/rateLimits/updated: camelCase, resetsAt in epoch seconds).
function normalizeCodexLive(rl) {
  const snake = { plan_type: rl.planType || '', credits: rl.credits || null };
  for (const k of ['primary', 'secondary']) if (rl[k]) snake[k] = { used_percent: rl[k].usedPercent, window_minutes: rl[k].windowDurationMins, resets_at: rl[k].resetsAt };
  const out = normalizeCodexLimits(snake, new Date().toISOString());
  out.source = T('이 창의 Codex 턴');
  return out;
}
let codexLimitCache = { at: 0 };
function codexLimitsFromRollouts() {
  if (Date.now() - codexLimitCache.at < 60000) return limits.codex;
  codexLimitCache.at = Date.now();
  const files = [];
  const walk = (dir, depth) => { let names = []; try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; } for (const d of names) { const p = path.join(dir, d.name); if (d.isDirectory()) { if (depth < 4) walk(p, depth + 1); } else if (d.name.startsWith('rollout-') && d.name.endsWith('.jsonl')) { try { files.push({ f: p, mtime: fs.statSync(p).mtimeMs }); } catch (e) { /* ignore */ } } } };
  walk(CODEX_SESSIONS, 0);
  files.sort((a, b) => b.mtime - a.mtime);
  let best = null;
  for (const it of files.slice(0, 8)) {
    if (best && new Date(best.at).getTime() > it.mtime) break; // an older file cannot hold a newer snapshot
    let tail = ''; try { tail = readTail(it.f, 400 * 1024); } catch (e) { continue; }
    const lines = tail.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"rate_limits"')) continue;
      let o; try { o = JSON.parse(lines[i]); } catch (e) { continue; }
      const rl = o.payload && o.payload.rate_limits; if (!rl || !rl.primary) continue;
      const lim = normalizeCodexLimits(rl, o.timestamp || new Date(it.mtime).toISOString());
      if (!best || lim.at > best.at) best = lim;
      break;
    }
  }
  if (best && (!limits.codex || best.at > limits.codex.at)) noteLimits('codex', best);
  return limits.codex;
}
// ---------- Antigravity: model list and plan quota, both read from the agy binary (cached; helper runs record nothing) ----------
let agyModelCache = { at: 0, list: [], busy: false };
// Never blocks the server: returns what is cached and refreshes in the background (hourly; a failed call is tried again after 5 minutes).
function agyModels() {
  if (agyModelCache.busy || Date.now() - agyModelCache.at < 3600000) return agyModelCache.list;
  agyModelCache.busy = true; agyModelCache.at = Date.now();
  const retrySoon = () => { agyModelCache.at = Date.now() - 3300000; };
  let out = '', c;
  try { c = spawnModel(AGY_BIN, ['models'], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, env: cleanChildEnv({ AGENTS_HANDOFF_SKIP: '1' }) }); } catch (e) { agyModelCache.busy = false; retrySoon(); return agyModelCache.list; }
  const t = setTimeout(() => { try { c.kill(); } catch (e) { /* ignore */ } }, 20000);
  c.stdout.on('data', d => out += d);
  c.on('error', () => { clearTimeout(t); agyModelCache.busy = false; retrySoon(); });
  c.on('close', () => {
    clearTimeout(t); agyModelCache.busy = false;
    const list = String(out).split(/\r?\n/).map(l => l.split('\t')).filter(p => p.length >= 2 && /^[a-z0-9.-]+$/i.test(p[0].trim())).map(p => ({ slug: p[0].trim(), name: p[1].trim() }));
    if (!list.length) return retrySoon();
    const first = !agyModelCache.list.length; agyModelCache.list = list;
    if (first) broadcast('meta.changed', {}); // a page that loaded before the list arrived fills its picker now
  });
  return agyModelCache.list;
}
setTimeout(() => { if (fs.existsSync(AGY_BIN)) agyModels(); }, 1500); // prime the list so the first page load after a start usually has it
let agyLimitBusy = false, agyLimitAt = 0;
function agyLimitsRefresh(force) {
  if (!fs.existsSync(AGY_BIN) || agyLimitBusy || (!force && Date.now() - agyLimitAt < 10 * 60000)) return;
  agyLimitBusy = true; agyLimitAt = Date.now();
  let out = '', c;
  try { c = spawnModel(AGY_BIN, ['-p', '/usage', '--output-format', 'text', '--print-timeout', '60s'], { cwd: helperDir(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: cleanChildEnv({ AGENTS_HANDOFF_SKIP: '1' }) }); } catch (e) { agyLimitBusy = false; return; }
  c.stdout.on('data', d => out += d); c.stderr.on('data', () => {});
  const t = setTimeout(() => { try { c.kill(); } catch (e) { /* ignore */ } }, 70000);
  c.on('error', () => { clearTimeout(t); agyLimitBusy = false; });
  c.on('close', () => { clearTimeout(t); agyLimitBusy = false; const lim = parseAgyUsage(out); if (lim) noteLimits('antigravity', lim); });
}
// `agy -p /usage` prints tab-separated lines: family, window label, percent REMAINING, reset time.
function parseAgyUsage(text) {
  const windows = {}; let any = false;
  for (const line of String(text).split(/\r?\n/)) {
    const p = line.split('\t').map(s => s.trim()); if (p.length < 3) continue;
    const pct = parseFloat(p[2]); if (!Number.isFinite(pct)) continue; any = true;
    const win = /five hour/i.test(p[1]) ? 'five_hour' : /weekly/i.test(p[1]) ? 'seven_day' : p[1];
    const key = /^Gemini Models$/i.test(p[0]) ? win : `${p[0]} · ${win === 'five_hour' ? '5시간' : win === 'seven_day' ? '주간' : win}`;
    windows[key] = { pct: Math.max(0, Math.round((100 - pct) * 10) / 10), resetsAt: p[3] && /^\d{4}-/.test(p[3]) ? new Date(p[3]).toISOString() : null };
  }
  return any ? { at: new Date().toISOString(), windows, source: 'agy /usage (남은 비율을 사용률로 환산)' } : null;
}
setTimeout(() => agyLimitsRefresh(true), 8000);
// What /api/usage serves: each window with the time it was recorded, and stale = true once its reset time has passed (the figure
// then belongs to a window that is over and must not look current).
function limitView(lim, extra) {
  if (!lim) return lim;
  const now = Date.now(), windows = {};
  for (const [k, w] of Object.entries(lim.windows || {})) if (w) windows[k] = { ...w, at: w.at || lim.at, stale: !!(w.resetsAt && Date.parse(w.resetsAt) <= now) };
  return { ...lim, windows, ...(extra || {}) };
}
// window names in the server's language ("Fable · 주간" → "Fable · Weekly"); the stored names stay Korean
const winLabel = k => (k === 'five_hour' ? T('5시간') : k === 'seven_day' ? T('주간') : k.replace(/ · (5시간|주간)$/, (m, w) => ' · ' + (w === '5시간' ? T('5시간') : T('주간'))));
function limitLine(lim) { return lim && lim.windows ? Object.entries(limitView(lim).windows).map(([k, w]) => `${winLabel(k)} ${w.stale ? '—' : Math.round(w.pct || 0) + '%'}`).join(' · ') : '-'; }
const kstCalendar = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Seoul' });
function kstDay(ts) {
  const date = new Date(ts);
  return Number.isNaN(date.getTime()) ? date.toString() : kstCalendar.format(date);
}
// USD per million text tokens, Standard short context, 2026-12-06.
// https://developers.openai.com/api/docs/pricing and https://ai.google.dev/gemini-api/docs/pricing
// Rates are ordinary input, cached input, output. Historical usage uses the same reference rates.
const apiRates = new Map(Object.entries({
  'gpt-6.2-astra': [8, 0.4, 40], 'gpt-6.2-sol': [2, 0.1, 10],
  'gpt-6-astra': [10, 1, 50], 'gpt-6.1-sol': [2, 0.1, 10],
  'gpt-6.1-terra': [1, 0.05, 5], 'gpt-6-luna': [0.1, 0.01, 0.5],
  'gpt-6-sol': [2, 0.2, 10], 'gpt-5.6-sol': [5, 0.5, 30],
  'gpt-5.6-terra': [2, 0.2, 12], 'gpt-5.6-luna': [0.2, 0.02, 0.5],
  'gemini-4-carbon': [4, 0.2, 20], 'gemini-4-neon': [3, 0.15, 15],
  'gemini-4-argon': [4, 0.2, 20], 'gemini-4-hydrogen': [1.5, 0.075, 7.5],
  'gemini-3.8-flash': [0.75, 0.075, 3.75]
}));
// Claude list prices, USD per million tokens, 2026-12-08 (https://platform.claude.com/docs/en/about-claude/pricing): base input,
// 1-hour cache write, cache read, output. Claude Code writes its cache for one hour (2x input): the session totals it reported grew by
// exactly that for consecutive Opus 5.5 turns, and the helper's Haiku runs match it to the last digit. A 5-minute write is 1.25x input
// (used only when the CLI said how many tokens were written that way, `cw5m`). Haiku 5.5 costs more for prompts over 100,000 tokens;
// a turn's sum cannot tell its calls apart, so the lower rate is used.
const claudeRates = {
  'Fable 5.2': [8, 16, 0.2, 40], 'Fable 5.1': [10, 20, 0.25, 50], 'Fable 5': [10, 20, 1, 50],
  'Opus 5.5': [4, 8, 0.2, 20], 'Opus 5': [5, 10, 0.5, 25], 'Opus 4.8': [5, 10, 0.5, 25], 'Opus 4.7': [5, 10, 0.5, 25], 'Opus 4.6': [5, 10, 0.5, 25], 'Opus 4.5': [5, 10, 0.5, 25], 'Opus 4.1': [15, 30, 1.5, 75], 'Opus 4': [15, 30, 1.5, 75],
  'Sonnet 5.5': [2, 4, 0.1, 10], 'Sonnet 5': [2, 4, 0.2, 10], 'Sonnet 4.6': [3, 6, 0.3, 15], 'Sonnet 4.5': [3, 6, 0.3, 15], 'Sonnet 4': [3, 6, 0.3, 15],
  'Haiku 5.5': [0.1, 0.2, 0.01, 0.5], 'Haiku 4.5': [1, 2, 0.1, 5],
};
function claudeTokenCost(r) {
  let name = claudeModelName(r.model);
  if (name && !/\d/.test(name)) name = claudeModelName(claudeCli.ids[String(r.model || '').toLowerCase()]) || name; // an alias such as "haiku": what it runs now
  const p = claudeRates[name]; if (!p) return null;
  const input = num(r.input), cached = num(r.cached), write = num(r.cache_write), output = num(r.output);
  if (!input && !cached && !write && !output) return null;
  const w5 = Math.min(num(r.cw5m), write);
  return (input * p[0] + w5 * p[0] * 1.25 + (write - w5) * p[1] + cached * p[2] + output * p[3]) / 1e6;
}
// What each Claude turn cost. The CLI reports the running total of its session, so a turn is charged what that total grew by since the
// session's previous turn in this ledger (exact: it is the CLI's own figure). The first turn of a session in the ledger may carry turns
// run elsewhere (a session handed over from the app, a fork): it is charged its tokens at list price when its total is clearly more.
// Until 2026-12-08 the totals themselves were added up, which showed $9,088 for a week that cost about $85.
// The list price of what a Claude turn used outside its main loop (subagents and the like), from its per-model figures (`sub`).
function subTokenCost(r) {
  const s = r && r.sub; if (!s || !s.models) return null;
  let c = 0, any = false;
  for (const [m, t] of Object.entries(s.models)) { const x = claudeTokenCost({ model: m, ...t }); if (x !== null) { c += x; any = true; } }
  return any ? c : null;
}
// a whole Claude turn at list price: its main loop and what it used outside it (the CLI's own total covers both)
function claudeEstimate(r) { const a = claudeTokenCost(r), b = subTokenCost(r); return a === null && b === null ? null : (a || 0) + (b || 0); }
function claudeTurnCosts() {
  const last = new Map(), costs = new Map();
  for (const r of usageLog) {
    if (r.agent !== 'claude') continue;
    const total = Number(r.cost), k = r.session_id || '', prev = k ? last.get(k) : undefined, est = claudeEstimate(r);
    let c;
    if (!(total > 0)) c = est; // no total (an error before any call): the tokens, if any
    else if (prev !== undefined && total >= prev) { c = total - prev; last.set(k, total); }
    else { c = est !== null && total > est * 1.5 + 0.05 ? est : total; if (k) last.set(k, total); }
    costs.set(r, c == null ? null : c);
  }
  return costs;
}
function apiEquivalent(r) {
  if (r.agent === 'claude') return claudeTokenCost(r); // usageReport uses claudeTurnCosts; this is the fallback for a single record
  let model = String(r.model || '').toLowerCase();
  if (r.agent === 'antigravity' && model.startsWith('claude-')) return claudeTokenCost({ ...r, model: model.replace(/-(minimal|low|medium|high|xhigh)$/, '') }); // Claude through Antigravity: Claude's list price
  if (r.agent === 'antigravity' && model.startsWith('gemini-')) {
    model = model.replace(/-(minimal|low|medium|high|xhigh)$/, '');
  } else if (r.agent !== 'codex' || !model.startsWith('gpt-')) return null;
  const rates = apiRates.get(model);
  if (!rates) return null;
  const { input, cached, output, cache_write = 0 } = r;
  if (![input, cached, output, cache_write].every(n => Number.isSafeInteger(n) && n >= 0)) return null;
  if (!input && !cached && !output) return null;
  // Codex input already excludes cached reads, but includes cache writes (default 30 minutes).
  if (cache_write > input || (cache_write && r.agent !== 'codex')) return null;
  return ((input - cache_write) * rates[0] + cache_write * rates[0] * 1.25 +
    cached * rates[1] + output * rates[2]) / 1e6;
}
function usageReport(days) {
  const n = Math.min(Math.max(Number(days) || 7, 1), 90);
  const dayAgo = k => kstDay(new Date(Date.now() - k * 86400000));
  const today = dayAgo(0), weekStart = dayAgo(6), firstDay = dayAgo(n - 1);
  const blank = () => ({ turns: 0, input: 0, cached: 0, cache_write: 0, output: 0, ms: 0, cost: 0, priced: 0 });
  // claude_sub: what Claude turns used outside their main loop (subagents and any other call the CLI made; agents = subagents started);
  // codex_sub: the threads Codex started by itself in this window's turns (agents = threads). Both are left out of their turns' own figures.
  const trio = () => ({ claude: blank(), codex: blank(), antigravity: blank(), helper: blank(), claude_sub: { ...blank(), agents: 0 }, codex_sub: { ...blank(), agents: 0 } });
  const add = (acc, r, cost) => { acc.turns++; acc.input += num(r.input); acc.cached += num(r.cached); acc.cache_write += num(r.cache_write); acc.output += num(r.output); acc.ms += num(r.ms); if (cost !== null) { acc.cost += cost; acc.priced++; } };
  const addSub = (acc, agents, t, cost) => { acc.turns++; acc.agents = (acc.agents || 0) + agents; acc.input += num(t.input); acc.cached += num(t.cached); acc.cache_write += num(t.cache_write); acc.output += num(t.output); if (cost !== null) { acc.cost += cost; acc.priced++; } };
  const totals = { today: trio(), week: trio(), all: trio() };
  const byDay = new Map(); const models = new Map(); const claudeCosts = claudeTurnCosts();
  const bucket = (d, key, fn) => { fn(totals.all[key]); if (d >= weekStart) fn(totals.week[key]); if (d === today) fn(totals.today[key]); if (d < firstDay) return; let row = byDay.get(d); if (!row) { row = { day: d, ...trio() }; byDay.set(d, row); } fn(row[key]); };
  const modelRow = (mk, agent, model, sub) => { let m = models.get(mk); if (!m) { m = { agent, model, ...(sub ? { sub: true, agents: 0 } : {}), ...blank(), levels: {} }; models.set(mk, m); } return m; };
  for (const r of usageLog) {
    const d = kstDay(r.ts); const key = r.kind === 'helper' ? 'helper' : asAgent(r.agent);
    let cost = r.agent === 'claude' ? (claudeCosts.has(r) ? claudeCosts.get(r) : null) : apiEquivalent(r);
    const sub = r.agent === 'claude' && r.kind !== 'helper' && r.sub ? r.sub : null, subCost = sub ? subTokenCost(r) : null;
    if (subCost !== null && cost !== null) cost = Math.max(0, cost - subCost); // the CLI's cost of a turn covers its subagents, which have rows of their own
    bucket(d, key, acc => add(acc, r, cost));
    if (sub) bucket(d, 'claude_sub', acc => addSub(acc, num(sub.n), sub, subCost));
    if (d < firstDay) continue;
    // per model over the same days as the chart; an Antigravity model is one row whatever its level, with the levels counted inside
    const raw = r.model || T('(기본)'), lv = r.agent === 'antigravity' ? (raw.match(/-(minimal|low|medium|high|xhigh)$/) || [])[1] : '';
    const name = lv ? raw.slice(0, -lv.length - 1) : raw;
    const m = modelRow(`${r.agent}|${name}`, r.agent, name); add(m, r, cost);
    if (lv) m.levels[lv] = (m.levels[lv] || 0) + 1;
    if (sub && sub.models) for (const [mm, t] of Object.entries(sub.models)) addSub(modelRow(`claude|${mm}|sub`, 'claude', mm, true), num(t.n), t, claudeTokenCost({ model: mm, ...t }));
  }
  // The threads Codex started by itself in this window's turns: each one's running total from its rollout, on the day it was last written.
  const ownCodex = new Set(); for (const r of usageLog) if (r.agent === 'codex' && r.session_id) ownCodex.add(r.session_id);
  for (const child of codexChildren.children.values()) {
    const line = codexChildren.lineage(child.id); if (!line || !ownCodex.has(line.ancestor)) continue;
    const t = codexChildTotals(child); if (!t) continue;
    const d = kstDay(t.at || child.last_ts), rec = { agent: 'codex', model: t.model || '', input: t.input, cached: t.cached, cache_write: t.cache_write, output: t.output }, c = apiEquivalent(rec);
    bucket(d, 'codex_sub', acc => addSub(acc, 1, rec, c));
    if (d >= firstDay) addSub(modelRow(`codex|${rec.model || T('(기본)')}|sub`, 'codex', rec.model || T('(기본)'), true), 1, rec, c);
  }
  const dayList = []; for (let i = n - 1; i >= 0; i--) { const d = dayAgo(i); dayList.push(byDay.get(d) || { day: d, ...trio() }); }
  return { now: new Date().toISOString(), days: dayList, totals, models: [...models.values()].sort((a, b) => (Number(!!a.sub) - Number(!!b.sub)) || (b.turns - a.turns)), limits: { claude: (claudeLimitsRefresh(), limitView(limits.claude, { refresh: claudeLimitState() })), codex: limitView(codexLimitsFromRollouts()), antigravity: (agyLimitsRefresh(), limitView(limits.antigravity)) /* asking agy or claude /usage costs no turn; each at most once in ten minutes */ }, recent: usageLog.slice(-15).reverse(), records: usageLog.length };
}
// ---------- small helper calls to Claude (Haiku): conversation names and summaries (counted as 'helper' usage) ----------
function askHaiku(prompt, timeoutMs, kind) {
  return new Promise(resolve => {
    const cwd = helperDir();
    let child;
    try {
      child = spawnModel(CLAUDE_BIN, ['-p', '--output-format', 'stream-json', '--verbose', '--model', 'haiku', '--effort', 'low', '--permission-mode', 'manual', '--max-turns', '1',
        '--disallowedTools', 'Bash', 'PowerShell', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Read', 'Glob', 'Grep', 'Task'],
        { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: cleanChildEnv({ AGENTS_HANDOFF_SKIP: '1' }) });
    } catch (e) { return resolve(null); }
    const startedAt = new Date().toISOString();
    let buf = '', result = null;
    const onLine = line => { let o; try { o = JSON.parse(line); } catch (e) { return; } if (o.type === 'rate_limit_event' && o.rate_limit_info) noteLimits('claude', normalizeClaudeLimits(o.rate_limit_info)); else if (o.type === 'result') result = o; };
    const timer = setTimeout(() => { try { child.kill(); } catch (e) { /* ignore */ } }, timeoutMs || 90000);
    child.stdout.on('data', d => { buf += d.toString('utf8'); let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (line) onLine(line); } });
    child.stderr.on('data', () => {});
    child.on('error', () => { clearTimeout(timer); resolve(null); });
    child.on('close', () => {
      clearTimeout(timer); if (buf.trim()) onLine(buf.trim());
      if (result) recordUsage({ agent: 'claude', model: 'haiku', effort: 'low', kind: kind || 'helper', startedAt, finishedAt: new Date().toISOString(), ok: !result.is_error, sessionId: result.session_id || null, cwd }, claudeUsage({ model: 'haiku' }, result));
      resolve(result && !result.is_error && typeof result.result === 'string' ? result.result.trim() : null);
    });
    try { child.stdin.on('error', () => {}); child.stdin.end(prompt); } catch (e) { /* ignore */ }
  });
}
const naming = new Set();
async function maybeAutoName(job) {
  if (!sessions.settings.autoName || !job.ok || !job.sessionId || job.debateId) return;
  const root = rootOf(job.root || job.sessionId);
  if (sessions.names[root] || naming.has(root)) return;
  let conv = findConversation(root);
  for (let i = 0; i < 4 && (!conv || conv.count < 2); i++) { await new Promise(r => setTimeout(r, 5000)); refresh(); conv = findConversation(root); } // the hooks may still be writing this turn
  if (!conv || conv.count < 2) return;
  const members = new Set(conv.members);
  const firstUser = cache.entries.find(e => members.has(e.session_id) && e.role === 'user');
  const firstAnswer = cache.entries.find(e => members.has(e.session_id) && e.role !== 'user' && e.role !== 'note');
  if (!firstUser || !firstAnswer) return;
  naming.add(root);
  try {
    // the title is in the window's language: a Korean noun phrase, or a short English one
    const u = stripContext(String(firstUser.summary)).slice(0, 600), a = String(firstAnswer.summary).slice(0, 600);
    const name = await askHaiku(byLang(`다음 대화에 붙일 제목을 한국어 명사구로 12자 이내로 지어라. 따옴표나 설명 없이 제목만 한 줄로 출력하라.\n\n사용자: ${u}\n답변: ${a}`,
      `Give the conversation below a title: an English noun phrase of at most 6 words. Output only the title, on one line, with no quotes or explanation.\n\nUser: ${u}\nAnswer: ${a}`), 60000);
    const clean = (name || '').split('\n')[0].replace(/^["'「『\[]+|["'」』\]]+$/g, '').trim().slice(0, byLang(30, 60));
    if (clean && !sessions.names[root] && !sessions.deleted[root]) { sessions.names[root] = clean; sessions.autoNamed[root] = new Date().toISOString(); saveSessions(); broadcast('conv.renamed', { root, name: clean, auto: true }); }
  } finally { naming.delete(root); }
}
async function summarize(root) {
  const conv = findConversation(root); const members = membersOf(root); if (conv) for (const m of conv.members) members.add(m);
  const tr = transcriptOf(members);
  if (!tr.turns) return { error: T('요약할 기록이 없습니다') };
  const release = holdWork(T('대화 요약을 만드는 중입니다. 끝난 뒤 다시 시작하세요'), root); let text;
  try { text = await askHaiku(byLang(`다음은 사용자와 AI(${AGENTS.map(a => NAME[a]).join('·')})의 대화 기록이다. 한국어로 5줄 이내로 요약하라. 결정된 것, 만들어진 것, 남은 일을 구분해 적고, 추측은 하지 마라.`, `Below is the record of a conversation between the user and AI (${AGENTS.map(a => NAME[a]).join(', ')}). Summarize it in English in at most 5 lines. Keep what was decided, what was made and what is left apart, and do not guess.`) + `\n\n${tr.text}`, 120000); } finally { release(); }
  if (!text) return { error: T('요약을 만들지 못했습니다(Claude 호출 실패)') };
  sessions.summaries[root] = { ts: new Date().toISOString(), text }; saveSessions();
  return { ok: true, root, summary: sessions.summaries[root] };
}
// ---------- debate mode: the two models take turns on one topic inside one conversation ----------
const debates = new Map();
let debateSeq = 0;
// Debate turns that may use tools (d.tools). "read": look at the files and the web to ground what is said, change nothing.
// "work": the two models take turns improving the project itself in the working folder, each checking the other's last change.
function debateToolPrompt(d, k, prev, me, them, total, head) {
  const coop = d.style === 'coop';
  const quoted = byLang(`--- ${them}의 직전 발언 ---`, `--- ${them}'s last turn ---`) + `\n${String(prev || '').slice(0, 6000)}\n${byLang('--- 끝 ---', '--- End ---')}\n${CONTEXT_END}\n`;
  if (d.tools === 'read') {
    const rule = byLang(' 말하기 전에 필요한 만큼 이 작업 폴더의 파일을 읽고 검색·조회해서 사실을 확인하라. 확인한 근거(파일 경로와 줄, 조회한 내용)를 발언에 적어라. 파일을 만들거나 고치거나 지우지 말고, 상태를 바꾸는 명령도 실행하지 마라.',
      ' Before you speak, read, search and look up the files of this working folder as far as needed to check the facts. Put what you checked (file paths and lines, what you looked up) into what you say. Do not create, change or delete files, and run no command that changes anything.');
    if (k === 1) return head + byLang(`너는 ${me}다. 먼저 주제에 대한 네 입장과 근거를 15문장 이내로 제시하라.`, `You are ${me}. Open with your position on the topic and your reasons, in at most 15 sentences.`) + rule;
    const style = coop
      ? byLang(`상대(${them})의 직전 발언을 읽고 그 근거를 직접 확인한 뒤, 빠진 점을 보완하고 더 나은 안을 제시하라.`, `Read the other side's (${them}) last turn, check its grounds yourself, then fill in what is missing and propose something better.`)
      : byLang(`상대(${them})의 직전 발언에서 약한 논거, 사실관계 오류, 빠진 고려사항을 직접 확인해 구체적으로 짚고 네 입장을 근거와 함께 펼쳐라. 동의하는 부분은 짧게 인정하라.`, `Check the other side's (${them}) last turn yourself and point out concretely its weak arguments, factual errors and missing considerations, then set out your position with its grounds. Acknowledge briefly where you agree.`);
    const last = k === total ? byLang(' 이것이 마지막 발언이니 두 입장을 요약하고 합의점과 남은 쟁점을 정리하라.', ' This is the last turn: sum up both positions, what was agreed and what is still open.') : '';
    return quoted + head + byLang(`너는 ${me}다. ${style} 15문장 이내로 답하라.`, `You are ${me}. ${style} Answer in at most 15 sentences.`) + `${rule}${last}`;
  }
  const intro = byLang('이 토론은 말로만 하지 않고 이 작업 폴더에서 두 모델이 번갈아 직접 개선하는 방식이다.', 'This debate is not only talk: the two models take turns improving things directly in this working folder.');
  const rule = byLang(' 한 번에 한 가지씩 작게 고쳐라. 상대가 한 변경을 통째로 되돌리지 말고, 반대하면 이유와 대안을 적고 필요한 부분만 고쳐라. 답변에는 (1) 바꾼 파일과 요지 (2) 확인한 방법과 결과 (3) 상대에게 넘길 다음 과제를 적어라.',
    ' Make one small change at a time. Do not undo the other side\'s change wholesale: if you disagree, write why and what instead, and change only the part that needs it. In your answer write (1) the files you changed and the gist (2) how you checked and the result (3) the next task you hand to the other side.');
  if (k === 1) return head + byLang(`너는 ${me}다. ${intro} 먼저 주제와 관련된 현재 상태를 파일에서 확인하고, 가장 효과가 큰 개선 하나를 골라 직접 적용하라.`, `You are ${me}. ${intro} First check the current state of what the topic is about in the files, then pick the one improvement that helps most and make it yourself.`) + rule;
  const style = coop
    ? byLang(`상대(${them})가 직전에 한 작업과 제안을 파일에서 직접 확인하고, 빠진 점을 보완하거나 다음 개선을 이어서 적용하라.`, `Check in the files what the other side (${them}) just did and proposed, then fill in what is missing or make the next improvement.`)
    : byLang(`상대(${them})가 직전에 한 작업과 주장을 파일에서 직접 확인하라. 틀렸거나 약한 부분은 근거를 들어 짚고 직접 고쳐라. 동의하는 부분은 짧게 인정하고 다음 개선을 적용하라.`, `Check in the files what the other side (${them}) just did and claimed. Point out what is wrong or weak with your grounds and fix it yourself. Acknowledge briefly where you agree, then make the next improvement.`);
  const last = k === total ? byLang(' 이것이 마지막 발언이다. 새로운 큰 변경은 시작하지 말고, 지금까지의 변경을 점검해 문제가 있으면 고친 뒤 전체 변경 요약과 검증 상태, 남은 쟁점을 정리하라.', ' This is the last turn. Start no new large change: go over the changes so far, fix any problem, then sum up all the changes, how far they were checked and what is still open.') : '';
  return quoted + head + byLang(`너는 ${me}다. ${intro} ${style}`, `You are ${me}. ${intro} ${style}`) + `${rule}${last}`;
}
function debatePrompt(d, agent, k, prev) {
  const me = NAME[agent], them = NAME[agent === d.first ? (d.second || other(d.first)) : d.first];
  const total = d.rounds * 2;
  const head = byLang(`[토론 모드 ${k}/${total}] 주제: ${d.topic}\n`, `[Debate ${k}/${total}] Topic: ${d.topic}\n`);
  if (d.tools === 'read' || d.tools === 'work') return debateToolPrompt(d, k, prev, me, them, total, head);
  const noTools = byLang(' 도구·파일·명령은 쓰지 말고 답변만 하라.', ' Use no tools, files or commands: just answer.');
  if (k === 1) return head + byLang(`너는 ${me}다. 먼저 주제에 대한 네 입장과 근거를 10문장 이내로 제시하라.`, `You are ${me}. Open with your position on the topic and your reasons, in at most 10 sentences.`) + noTools;
  const style = d.style === 'coop'
    ? byLang(`상대(${them})의 직전 발언을 읽고 빠진 점을 보완하고 더 나은 안을 제시하라.`, `Read the other side's (${them}) last turn, fill in what is missing and propose something better.`)
    : byLang(`상대(${them})의 직전 발언에서 약한 논거, 사실관계 오류, 빠진 고려사항을 구체적으로 짚고 네 입장을 근거와 함께 펼쳐라. 동의하는 부분은 짧게 인정하라.`, `Point out concretely the weak arguments, factual errors and missing considerations in the other side's (${them}) last turn, then set out your position with its grounds. Acknowledge briefly where you agree.`);
  const last = k === total ? byLang(' 이것이 마지막 발언이니 두 입장을 요약하고 합의점과 남은 쟁점을 정리하라.', ' This is the last turn: sum up both positions, what was agreed and what is still open.') : '';
  // the quoted speech goes before the marker so the shared log keeps only the instruction as the "user" line
  return byLang(`--- ${them}의 직전 발언 ---`, `--- ${them}'s last turn ---`) + `\n${String(prev || '').slice(0, 6000)}\n${byLang('--- 끝 ---', '--- End ---')}\n${CONTEXT_END}\n` + head + byLang(`너는 ${me}다. ${style} 10문장 이내로 답하라.`, `You are ${me}. ${style} Answer in at most 10 sentences.`) + `${noTools}${last}`;
}
function startDebate(d) { d.k = 0; d.status = 'running'; d.jobs = []; d.sessionOf = {}; d.lastTs = {}; debates.set(d.id, d); broadcast('debate.progress', { id: d.id, k: 0, total: d.rounds * 2, topic: d.topic }); nextDebateTurn(d, null); }
function nextDebateTurn(d, prevText) {
  if (d.cancelled) return finishDebate(d, T('중단했습니다'));
  d.k++;
  if (d.k > d.rounds * 2) return finishDebate(d, T('모든 발언이 끝났습니다'));
  const agent = (d.k % 2 === 1) ? d.first : (d.second || other(d.first));
  const job = { id: `j${++jobSeq}-${Date.now().toString(36)}`, agent, text: debatePrompt(d, agent, d.k, prevText), cwd: d.cwd, mode: d.mode || 'readonly', model: (d.models && d.models[agent]) || '', effort: (d.efforts && d.efforts[agent]) || '', attachments: [], resumeId: null, fork: false, status: 'new', createdAt: new Date().toISOString(), debateId: d.id, debateTools: d.tools === 'read' || d.tools === 'work' ? d.tools : '' };
  if (d.root) {
    job.root = d.root; job.members = membersOf(d.root); const conv = findConversation(d.root); if (conv) for (const m of conv.members) job.members.add(m);
    const mine = d.sessionOf[agent];
    if (mine) { job.resumeId = mine; job.interim = d.lastTs[agent] || '1970-01-01'; }
    else if (d.attached) attachToConversation(job, d.root, false); /* inside an existing conversation: go on in this model's own session there, or start one seeded with the conversation so far */
    else job.crossFrom = d.root;
  }
  job.onDone = (j) => {
    if (j.sessionId) { d.sessionOf[agent] = j.sessionId; d.lastTs[agent] = j.finishedAt; if (!d.root) { d.root = j.sessionId; if (!sessions.names[d.root]) { sessions.names[d.root] = byLang('토론: ', 'Debate: ') + d.topic.slice(0, 28); saveSessions(); } } }
    broadcast('debate.progress', { id: d.id, k: d.k, total: d.rounds * 2, agent, root: d.root, topic: d.topic });
    if (!j.ok) return finishDebate(d, T('오류로 멈췄습니다: {0}', j.error || ''));
    if (d.cancelled) return finishDebate(d, T('중단했습니다')); // stopped while this turn was winding down: there is no next speech to wait for
    d.unhold = later(1500, T('토론이 진행 중입니다(다음 발언을 기다리는 중). 끝나거나 중단한 뒤 다시 시작하세요'), () => nextDebateTurn(d, j.text_out || ''));
  };
  d.jobs.push(job.id);
  enqueue(job);
}
function finishDebate(d, why) { if (d.unhold) d.unhold(); if (d.status === 'done') return; d.status = 'done'; d.why = why; broadcast('debate.done', { id: d.id, why, root: d.root, topic: d.topic }); setTimeout(() => debates.delete(d.id), 10 * 60 * 1000); }
function stopDebate(id) {
  const d = debates.get(id); if (!d) return false;
  d.cancelled = true;
  for (const jid of d.jobs) { const j = jobs.get(jid); if (j && j.status !== 'done') { j.stopped = true; try { if (j.child) j.child.kill(); } catch (e) { /* ignore */ } if (j.status === 'queued') { queues[j.agent] = queues[j.agent].filter(x => x !== j); finishJob(j, { ok: false, error: T('토론 중단') }); } } }
  if (d.status !== 'done') finishDebate(d, T('중단했습니다'));
  return true;
}
// ---------- permission approvals (Claude asks through approval-mcp.js, Codex through app-server; the page answers) ----------
const approvals = new Map();
let approvalSeq = 0;
const approvalView = a => ({ id: a.id, jobId: a.jobId, agent: a.agent, tool: a.tool, summary: a.summary, input: a.input, created: a.created, kind: a.kind || null, choices: a.choices || null });
// A question that comes with its own answers (Codex through app-server). Resolves with the key of the button the user pressed;
// 'decline' when refused, not answered in time, withdrawn by Codex, or the job ended.
function approvalAsk(job, card) {
  const id = `a${++approvalSeq}-${Date.now().toString(36)}`;
  return new Promise(resolve => {
    const a = { id, jobId: job.id, agent: job.agent, tool: String(card.tool || '승인'), input: card.input || {}, summary: String(card.summary || ''), created: new Date().toISOString(), kind: card.kind || 'choice', choices: card.choices, requestId: card.requestId, resolve }; // the asker sizes the summary (head and tail kept, omission stated); cutting it here could hide the end of a command
    const wait = Math.min(Number(card.timeoutMs) || APPROVAL_TIMEOUT_MS, APPROVAL_TIMEOUT_MS); // some askers give up sooner than the page's ten minutes
    a.timer = setTimeout(() => approvalDecide(id, false, false, T`대기 시간(${Math.round(wait / 6000) / 10}분)이 지나 거부되었습니다`), wait);
    approvals.set(id, a);
    broadcast('approval.ask', approvalView(a));
  });
}
// App / tool approvals the user chose to keep (codex-appserver.js asks through recall / remember). 'session' lives in this
// server's memory for one conversation. 'always' is saved in the settings under this PC's name — the settings file sits on the
// NAS and another PC running this server must not inherit a grant nobody pressed there — and is listed in the page's Codex
// panel, where it can be withdrawn. Codex itself is never told "always".
const codexAllowSession = new Map(); // `${conversation}|${key}` -> label
const codexConvOf = job => job.root || (job.sessionId ? rootOf(job.sessionId) : job.id);
const codexAllowHere = () => (sessions.settings.codexAllow || {})[os.hostname()] || {};
function codexAllowed(job, key) {
  if (codexAllowHere()[key]) return 'always';
  return codexAllowSession.has(`${codexConvOf(job)}|${key}`) ? 'session' : null;
}
function codexAllow(job, key, scope, label) {
  const text = String(label || key).slice(0, 400);
  if (scope === 'always') { const all = sessions.settings.codexAllow = sessions.settings.codexAllow || {}; (all[os.hostname()] = all[os.hostname()] || {})[key] = { label: text, at: new Date().toISOString() }; saveSessions(); }
  else codexAllowSession.set(`${codexConvOf(job)}|${key}`, text);
}
// What a card asks about, in full up to `max` characters; longer, the head and the tail with the middle left out, because the end of a
// command line is where an `&& rm -rf …` would sit (as Codex's cards already do).
function approvalSummary(tool, input, max = 1600) {
  const i = input || {};
  const d = String(i.command || i.file_path || i.url || i.pattern || i.query || i.description || i.path || (i.agent && i.instruction ? T`${i.agent}에게 위임: ${i.instruction}` : '') || i.instruction || i.message || '');
  if (d.length <= max) return d;
  const head = Math.floor(max * 0.7);
  return `${d.slice(0, head)}\n… ${T`(가운데 ${d.length - max}자 생략)`} …\n${d.slice(-(max - head))}`;
}
function approvalDecide(id, allow, remember, message, choice) {
  const a = approvals.get(id); if (!a) return false;
  if (a.choices) { // asked with its own answers (approvalAsk): `choice` is the pressed key; without one, allow = the first answer, otherwise decline
    // A page loaded before this change still posts a bare allow: that means the least lasting "yes" (the first answer), except on
    // a question card, where the first answer is just one of the options and nobody chose it.
    const c = choice != null ? a.choices.find(x => x.key === choice) : (allow ? (a.kind === 'question' ? null : a.choices[0]) : (a.choices.find(x => x.key === 'decline') || { key: 'decline', label: T('거부') }));
    if (!c) return false;
    approvals.delete(id); clearTimeout(a.timer);
    broadcast('approval.done', { id, allow: c.key !== 'decline', jobId: a.jobId, label: (choice == null && message) || c.label });
    a.resolve(c.key);
    return true;
  }
  approvals.delete(id); clearTimeout(a.timer);
  if (allow && remember) { const j = jobs.get(a.jobId); if (j) (j.allowTools = j.allowTools || new Set()).add(a.tool); }
  broadcast('approval.done', { id, allow, jobId: a.jobId });
  a.resolve(allow ? { behavior: 'allow', updatedInput: a.input } : { behavior: 'deny', message: message || '사용자가 거부했습니다' });
  return true;
}
function approvalsOf(jobId) { return [...approvals.values()].filter(a => a.jobId === jobId); }
// ---------- branches for several models: the work_branch tool (src/studio/core/studio-branch.js); there is no page for people ----------
// A turn in a tracked project folder holds a key of its own (job.branchKey, given only to its agentchat MCP process). With it the model
// forks a copy of the folder for one model, has that model work in the copy (a branch turn: like delegate, but in the copy, and it
// neither waits for nor interrupts the conversation's other turns), and merges the copy back into the folder. Permission follows
// the calling turn: readonly and plan only look (status, diff); safe asks the user with an approval card before a merge writes the
// folder; auto merges as soon as the checks pass. A project whose stable configuration sets gates.requireReview is asked even under auto.
const BRANCH_RANK = { readonly: 0, plan: 0, safe: 1, auto: 2, bypass: 3 };
async function workBranch(me, b) {
  const B = require('../studio/core/studio-branch'), op = String(b.op || 'status');
  const where = B.projectOf(versions, me.cwd);
  if (['fork', 'run', 'merge', 'close'].includes(op) && !(BRANCH_RANK[me.mode] >= 1)) throw Error('이 턴은 읽기 전용이라 분기를 만들거나 바꿀 수 없다(status·diff만 된다). 필요하면 사용자에게 안전 이상 권한으로 다시 맡겨 달라고 하라.');
  if (op === 'status') return B.status(versions, where.p);
  if (op === 'fork') {
    if (!me.version) throw Error('이 턴에는 작업 기록이 없어 분기를 만들 수 없다.');
    const r = B.fork(versions, { ...where, record: versions.record(me.version), owner: String(b.agent || ''), title: b.title });
    broadcast('job.note', { jobId: me.id, note: T`${NAME[r.owner]} 분기를 만들었다: ${r.title}` });
    return { ...r, next: 'run으로 담당 모델에게 이 분기 작업을 맡기고, 끝나면 diff로 보고 merge로 이 폴더에 합쳐라.' };
  }
  const t = B.branchOf(versions, where.p, b.branch);
  if (op === 'diff') return B.diff(versions, where.p, t, b.path ? String(b.path) : '');
  if (op === 'close') { const r = B.close(versions, where.p, t); broadcast('job.note', { jobId: me.id, note: T`분기를 닫았다: ${t.title}` }); return r; }
  if (op === 'run') return branchRun(me, where, t, b);
  if (op === 'merge') return branchMerge(me, where, t, b);
  throw Error('op는 status·fork·run·diff·merge·close 중 하나다.');
}
async function branchRun(me, where, t, b) {
  const B = require('../studio/core/studio-branch');
  if (t.state !== 'open') throw Error(`열린 분기에만 작업을 맡길 수 있다 (지금 상태: ${t.state})`);
  const target = t.owner;
  if (target !== 'claude' && !hasAgentAvailable(target)) throw Error(`${NAME[target]}가 이 PC에 없다`);
  const depth = me.relayDepth || 0, maxDepth = agentLimitsOf().depth;
  if (maxDepth && depth >= maxDepth) throw Error(`위임·전달 사슬이 사용자가 정한 ${maxDepth}단계에 닿아 더 맡길 수 없다. 사용자에게 알려라.`);
  const instruction = String(b.instruction || '').trim(); if (!instruction) throw Error('instruction이 비어 있다.');
  me.branchRuns = (me.branchRuns || 0) + 1; if (me.branchRuns > 6) throw Error('한 턴에 분기 작업은 6번까지 맡길 수 있다.');
  const mine = me.mode === 'plan' ? 'readonly' : me.mode;
  const want = ['readonly', 'safe', 'auto'].includes(b.permission) ? b.permission : mine;
  const mode = BRANCH_RANK[want] > BRANCH_RANK[mine] ? mine : want; // never more than the calling turn's own permission
  const folder = B.ensureCheckout(versions, where.p, t);
  const myRoot = jobRoot(me);
  const lc = myRoot ? lastChoiceFor(myRoot, target) : { model: '', effort: '' };
  const model = /^[a-z0-9.\-]{0,40}$/i.test(String(b.model || '')) ? String(b.model || '') : '';
  const effort = EFFORT_RE.test(String(b.effort || '')) ? String(b.effort || '') : '';
  const conv = myRoot ? findConversation(myRoot) : null;
  const by = byLang(`'${(conv && conv.name) || NAME[me.agent] + ' 대화'}'의 ${NAME[me.agent]}`, `${NAME[me.agent]} in '${(conv && conv.name) || NAME[me.agent] + ' conversation'}'`);
  const text = byLang(`[분기 작업 · ${by}가 맡김] 아래는 사용자가 아니라 같은 대화의 다른 모델이 맡긴 작업이다. 지금 작업 폴더는 이 프로젝트의 분기 사본('${t.title}')이고 담당은 너다. 이 폴더 안에서만 고치고 원래 프로젝트 폴더는 건드리지 마라. 합치기는 맡긴 모델이 한다. 네가 할 일은 아래 [분기 작업] 한 가지뿐이다.\n${CONTEXT_END}\n[분기 작업] ${instruction}\n\n답은 맡긴 쪽이 바로 쓸 수 있게 결과부터 적어라. 바꾼 파일과, 하지 못했거나 확인하지 못한 것이 있으면 덧붙여라.`,
    `[Branch task · from ${by}] Below is a task handed over not by the user but by another model of the same conversation. The working folder is now a branch copy of this project ('${t.title}'), and it is yours. Change things inside this folder only and leave the original project folder alone. The delegating model does the merge. Your only job is the [Branch task] below.\n${CONTEXT_END}\n[Branch task] ${instruction}\n\nStart your answer with the result, so the delegating side can use it right away. Add the files you changed, and anything you could not do or could not check.`);
  const job = { id: `j${++jobSeq}-${Date.now().toString(36)}`, agent: target, text, cwd: folder, mode, model: model || lc.model, effort: effort || lc.effort, attachments: [], resumeId: null, fork: false, status: 'new', createdAt: new Date().toISOString(), relayFrom: myRoot || 'agent', relayBy: 'agent', relayKind: 'delegate', relayDepth: depth + 1, kind: 'delegate', delegateFrom: me.id, delegateFromAgent: me.agent, branchOf: t.id };
  if (myRoot) attachToConversation(job, myRoot, false);
  const done = new Promise(resolve => { job.onDone = j => { broadcast('job.note', { jobId: me.id, note: T`${j.ok ? '✓' : '⚠'} ${NAME[target]} 분기 작업 ${j.ok ? T('끝남') : T('실패')}: ${String(j.text_out || j.error || '').replace(/\s+/g, ' ').slice(0, 100)}` }); resolve(j); }; });
  broadcast('job.note', { jobId: me.id, note: T`${NAME[target]}에 분기 작업을 맡김(${t.title}): ${instruction.slice(0, 100)}` });
  enqueue(job);
  if (b.wait === false) return { ok: true, branch: t.id, childJobId: job.id, agent: target, note: '기다리지 않고 돌아왔다. 결과는 delegate_status(child_job_id)로, 분기는 status·diff로 확인하라.' };
  const limit = Math.min(Math.max(Number(b.timeout_sec) || 600, 30), 1500) * 1000;
  const j = await Promise.race([done, new Promise(r => setTimeout(() => r(null), limit))]);
  if (!j) return { ok: false, running: true, branch: t.id, childJobId: job.id, agent: target, note: `${limit / 1000}초 안에 끝나지 않았다. 계속 진행 중이니 delegate_status(child_job_id)로 확인하라.` };
  let changed = [];
  try { const now = versions.studio.task(where.p, t.id); changed = B.changedPaths(versions.studio.rev(where.p, now.base).tree.files, versions.studio.rev(where.p, now.tip).tree.files); } catch (e) { /* unreadable revision */ }
  return { ok: !!j.ok, branch: t.id, agent: target, childJobId: j.id, answer: String(j.text_out || '').slice(0, 20000), error: j.error || null, branchChanged: changed.slice(0, 100), ...(j.ok ? { next: 'diff로 확인하고 merge로 이 폴더에 합쳐라.' } : {}) };
}
async function branchMerge(me, where, t, b) {
  const B = require('../studio/core/studio-branch'), gate = require('../studio/ops/studio-gate');
  const prep = B.prepareMerge(versions, { ...where, t, choices: Array.isArray(b.choices) ? b.choices : [] });
  if (prep.conflicts) return { ok: false, branch: t.id, conflicts: prep.conflicts, next: '양쪽이 같은 곳을 바꾼 파일이다. choices에 파일마다 use=folder(이 폴더 쪽)·branch(분기 쪽)·base(분기 전)·text(직접 합친 전체 내용, text에 넣음)를 정해 merge를 다시 부르거나, run으로 분기를 고친 뒤 다시 합쳐라.' };
  const spec = B.specOf(versions, where.p);
  const hits = gate.findProtectedChanges(prep.ours.files, prep.merged.files, spec);
  const requireReview = !!(spec.gates && spec.gates.requireReview);
  let approvedBy = 'auto';
  if (prep.changed.length && me.mode !== 'bypass' && (me.mode !== 'auto' || requireReview) && !(me.allowTools && me.allowTools.has('분기 합치기'))) { /* 권한 무시 asks nothing, not even what the project's review gate would ask */
    const list = prep.changed.slice(0, 40).join(', ') + (prep.changed.length > 40 ? T` 외 ${prep.changed.length - 40}개` : '');
    const summary = [T`${NAME[t.owner]} 분기 '${t.title}'을 이 폴더에 합칩니다: ${where.folder}`, T`바뀌는 파일 ${prep.changed.length}개: ${list}`,
      hits.length ? T`시험·보안·설정 파일 포함: ${hits.slice(0, 10).join(', ')}` : '', requireReview ? T('이 프로젝트 구성은 사람 검토를 요구합니다.') : '',
      T('허용하면 구문·보안 검사와 (있으면) 시험을 거친 뒤 파일을 씁니다.')].filter(Boolean).join('\n');
    const ans = await approvalAsk(me, { tool: '분기 합치기', summary, input: { branch: t.id, folder: where.folder, files: prep.changed.slice(0, 200) } });
    if (!ans || ans.behavior !== 'allow') return { ok: false, branch: t.id, error: '사용자가 합치기를 허용하지 않았다' + (ans && ans.message ? ` (${ans.message})` : '') + '. 그대로 보고하라.' };
    if (me.status !== 'running') return { ok: false, branch: t.id, error: '턴이 끝나 합치지 않았다.' };
    approvedBy = 'user';
  }
  const evidence = await gate.check(versions, prep.ours, prep.merged, B.gateSpec(spec));
  if (!evidence.ok) return { ok: false, branch: t.id, error: '검사를 통과하지 못해 합치지 않았다: ' + evidence.error, checks: evidence.steps };
  const r = B.applyMerge(versions, { ...where, prep, evidence, approvedBy, by: me.version || null });
  broadcast('job.note', { jobId: me.id, note: T`${NAME[t.owner]} 분기를 합쳤다(${t.title}) · 파일 ${r.written.length + r.removed.length}개` });
  return { ok: true, ...r, ...(hits.length ? { protectedFiles: hits.slice(0, 20) } : {}) };
}
// Make a job continue the given conversation: resume this model's own session in it (forking one the desktop app owns),
// or start a new session seeded with the whole conversation when this model has not spoken in it yet.
function attachToConversation(job, root, direct) {
  const conv = findConversation(root);
  const members = membersOf(root);
  if (conv) for (const m of conv.members) members.add(m);
  job.root = root; job.members = members;
  const mine = conv && conv.latest ? conv.latest[job.agent] : null;
  if (mine) {
    job.resumeId = mine;
    if (job.agent === 'claude' && !sessions.created[mine] && direct !== true) job.fork = true;
    // what did the other side say since this model's last turn in the conversation?
    refresh();
    let lastMine = '';
    for (const e of cache.entries) if (members.has(e.session_id) && e.agent === job.agent && e.role !== 'user' && e.role !== 'note' && String(e.ts) > lastMine) lastMine = String(e.ts);
    job.interim = lastMine || '1970-01-01';
    // what came in while that last turn ran (another model's answer, a note) was never shown to it: go back to the turn's start
    const t0 = sessions.turnStart && sessions.turnStart[mine];
    if (t0 && lastMine && String(t0) < lastMine) job.interimFrom = String(t0);
  } else job.crossFrom = root; // new session for this model, seeded with the conversation so far
}
// ---------- version-based context: the threshold for continuing in a fresh session, and the turn_context queries ----------
// turn_context is offered to a turn only where it is needed (every tool's description is part of every turn's prompt): a turn that
// starts a fresh session with a pack, and later turns of such a session.
function tcToolOn(job) { return !!(turnCtx && (job.contextPack || job.crossTc || (job.resumeId && sessions.tcSessions && sessions.tcSessions[job.resumeId]))); }
function contextResetLimit() { const v = sessions.settings.contextResetTokens; return v == null ? CONTEXT_RESET_DEFAULT : Math.max(0, Number(v) || 0); }
// A session whose latest model call already carried more context than the threshold is not resumed. The turn starts a new
// session of the same model inside the same conversation, seeded with a compact pack (recent turns, the table of contents,
// notes on the files involved, decisions so far); the model opens anything else with the turn_context tool.
function maybeStartFresh(job) {
  if (!turnCtx || !job.resumeId || job.studio || job.debateId || job.fork || job.forkFrom) return;
  const limit = contextResetLimit(); if (!limit) return;
  const last = turnCtx.lastCtxTokens(job.agent, job.resumeId); if (!last || last < limit) return;
  const root = job.root || rootOf(job.resumeId);
  let pack;
  try { pack = turnCtx.pack({ conv: root, cwd: job.cwd, project: job.project || null, request: job.text || '', mentions: require('../studio/ops/studio-context-index').extractFileMentions(job.text || '') }); } catch (e) { return; }
  if (!pack || !pack.text) return;
  job.freshFrom = job.resumeId; job.root = root;
  if (!job.members) { const m = membersOf(root); const conv = findConversation(root); if (conv) for (const x of conv.members) m.add(x); job.members = m; }
  job.resumeId = null; job.fork = false; job.interim = null; job.crossFrom = null; job.contextPack = pack.text;
  preStartNote(job, T`이어가던 세션의 컨텍스트가 약 ${Math.round(last / 1000)}K 토큰이라(기준 ${Math.round(limit / 1000)}K) 새 세션으로 이어갑니다 · 맞춤 묶음 약 ${(pack.tokens / 1000).toFixed(1)}K 토큰`);
}
// A note about a turn still being set up waits for job.start: a page that meets a job first through a note draws its request card
// without the model or the request ("사용자 → undefined" with an empty body, seen 2026-12-08).
function preStartNote(job, note) { if (job.startSent) broadcast('job.note', { jobId: job.id, note }); else (job.preNotes || (job.preNotes = [])).push(note); }
function flushPreNotes(job) { job.startSent = true; const q = job.preNotes; job.preNotes = null; if (q) for (const note of q) broadcast('job.note', { jobId: job.id, note }); }
// A model joining a conversation it has not spoken in gets the conversation so far (composeBody). When that is longer than the
// budget, the older part used to be dropped with only "앞부분 N턴 생략"; now it comes as a table of contents (one line per record,
// with the time read_conversation's `before` takes), plus the version record's table of contents, files and decisions, and the
// tools to open any of it. A conversation that fits the budget is handed over in full, as before.
const CROSS_INDEX_MAX = 60;
function prepareCross(job) {
  if (!job.crossFrom || !job.members || job.contextPack || job.debateId || job.studio || job.forkFrom) return;
  const tr = transcriptOf(job.members, null, null); if (!tr.dropped) return;
  const older = cache.entries.filter(e => job.members.has(e.session_id)).slice(0, tr.dropped);
  const shown = older.slice(-CROSS_INDEX_MAX);
  const who = e => e.role === 'user' ? `${byLang('사용자', 'User')} → ${NAME[e.agent] || e.agent}` : e.role === 'note' ? byLang('알림', 'Note') : (NAME[e.agent] || e.agent);
  const gone = older.length - shown.length;
  const parts = [byLang(`[앞부분 목차 · ${older.length}개${gone > 0 ? `, 가장 오래된 ${gone}개는 목차에서도 생략` : ''}]`, `[Table of contents of the earlier part · ${older.length}${gone > 0 ? `, the oldest ${gone} left out of it too` : ''}]`) + '\n' + shown.map(e => `${String(e.ts).slice(0, 16)} ${who(e)}: ${String(e.summary || '').replace(/\s+/g, ' ').trim().slice(0, 90)}`).join('\n')];
  if (turnCtx && fs.existsSync(AGENTCHAT_MCP)) { // job.agentTools is set later, by buildCommand
    try {
      const root = job.crossFrom;
      if (turnCtx.toc({ conv: root, scope: 'conversation', limit: 1 }).lines.length) {
        const p = turnCtx.pack({ conv: root, cwd: job.cwd, project: job.project || null, request: job.text || '', mentions: require('../studio/ops/studio-context-index').extractFileMentions(job.text || ''), budget: 2500, intro: false, withRecent: false });
        if (p && p.text) { parts.push(p.text); job.crossTc = true; }
      }
    } catch (e) { /* the table of contents alone still goes */ }
  }
  job.crossIndex = parts.join('\n\n');
}
function turnQuery(p, ctx) {
  if (!turnCtx) throw Error(T('턴 기록 저장소를 쓸 수 없습니다'));
  const op = String(p.op || 'toc');
  const scope = ['conversation', 'project', 'folder', 'all'].includes(p.scope) ? p.scope : undefined;
  const base = { conv: ctx.conv || '', cwd: ctx.cwd || '', project: ctx.project }; // project undefined: turn-context takes the one the conversation's latest turn ran with
  if (op === 'toc') return turnCtx.toc({ ...base, scope: scope || 'conversation', limit: p.limit, before: p.before || null });
  if (op === 'version') return turnCtx.version(String(p.ref || ''));
  if (op === 'file') return turnCtx.file({ ...base, file: p.file, symbol: p.symbol || '', scope: scope || 'all', limit: p.limit });
  if (op === 'search') return turnCtx.search({ ...base, query: p.query, scope: scope || 'conversation', kind: p.kind || '', limit: p.limit });
  if (op === 'open') return turnCtx.open({ ref: p.ref, part: p.part || '', lines: p.lines || '', grep: p.grep || '', context: p.context, head: p.head, tail: p.tail, max_tokens: p.max_tokens });
  if (op === 'pack') return turnCtx.pack({ ...base, request: String(p.request || ''), mentions: require('../studio/ops/studio-context-index').extractFileMentions(String(p.request || '')) });
  if (op === 'refs') return turnCtx.refs({ ref: String(p.ref || ''), limit: p.limit });
  if (op === 'stats') return turnCtx.stats();
  if (op === 'steps') return turnCtx.jobSteps({ job: p.job, seq: p.seq, clip: p.clip }); // the page's step list (작업 기록), not offered to the models
  throw Error(T('지원하지 않는 op: {0} (toc, version, file, search, open, pack, refs)', op));
}
// The model that spoke last in a conversation (used when a relay or team step does not name one).
function lastAgentOf(root, conv) {
  const m = membersOf(root); if (conv) for (const x of conv.members) m.add(x);
  for (let i = cache.entries.length - 1; i >= 0; i--) { const e = cache.entries[i]; if (m.has(e.session_id)) return asAgent(e.agent); }
  return (conv && conv.agents && conv.agents[0]) || 'claude';
}
// ---------- automatic review chain: per conversation, the other model reviews each answer (one extra call per turn) ----------
const REVIEW_DEFAULT = '방금 {who}가 한 아래 답변을 검토하라. 틀린 점, 빠진 점, 더 나은 방법을 구체적으로 짚고, 맞는 부분은 짧게 확인만 하라. 필요하면 파일을 직접 읽어 확인하되 파일을 고치지는 마라. 한국어로 답하라.';
const REVIEW_DEFAULT_EN = 'Review the answer below that {who} just gave. Point out concretely what is wrong, what is missing and what would be better, and only briefly confirm what is right. Read files yourself to check where needed, but do not change any file. Answer in English.';
const reviewDefault = () => byLang(REVIEW_DEFAULT, REVIEW_DEFAULT_EN); // the review panel shows it too (/api/meta reviewDefault)
function maybeAutoReview(job) {
  if (!job.ok || job.review || job.debateId || job.kind === 'team' || !job.sessionId) return;
  const root = rootOf(job.root || job.sessionId);
  const cfg = sessions.review[root]; if (!cfg || !cfg.mode || cfg.mode === 'off') return;
  // mode = the reviewing model's name (it reviews every answer that is not its own); 'both' = Claude and Codex review each other
  // (an Antigravity answer is left alone in that mode: it is neither of the two)
  const reviewer = cfg.mode === 'both' ? (job.agent === 'claude' ? 'codex' : job.agent === 'codex' ? 'claude' : null) : (AGENTS.includes(cfg.mode) && cfg.mode !== job.agent) ? cfg.mode : null;
  if (!reviewer) return;
  const answer = String(job.text_out || '').trim(); if (!answer) return;
  const tpl = String(sessions.settings.reviewPrompt || reviewDefault()).replace(/\{who\}/g, NAME[job.agent]);
  const text = byLang(`--- ${NAME[job.agent]}의 답변 ---`, `--- ${NAME[job.agent]}'s answer ---`) + `\n${answer.slice(0, 8000)}\n${byLang('--- 끝 ---', '--- End ---')}\n${CONTEXT_END}\n${byLang('[자동 검토]', '[Auto review]')} ${tpl}`;
  const lc = lastChoiceFor(root, reviewer);
  const rj = { id: `j${++jobSeq}-${Date.now().toString(36)}`, agent: reviewer, text, cwd: job.cwd, mode: cfg.perm === 'safe' ? 'safe' : 'readonly', model: (cfg.models && cfg.models[reviewer]) || lc.model, effort: (cfg.efforts && cfg.efforts[reviewer]) || lc.effort, attachments: [], resumeId: null, fork: false, status: 'new', createdAt: new Date().toISOString(), review: true, kind: 'review', reviewOf: job.id };
  broadcast('job.note', { jobId: job.id, note: T`${NAME[reviewer]}의 자동 검토가 잠시 뒤 시작됩니다` });
  later(5000, T('자동 검토가 곧 시작됩니다. 끝난 뒤 다시 시작하세요'), () => { try { refresh(); attachToConversation(rj, root, false); enqueue(rj); } catch (e) { /* ignore */ } }, root); // after the hooks have written this answer
}
// ---------- teams: several conversations (each with a role) work one task, all at once or as a pipeline; optionally one of them merges the answers ----------
const teamRuns = new Map();
let teamSeq = 0;
const roleNameOf = m => (m.role && m.role.name) || (sessions.roles[m.root] && sessions.roles[m.root].name) || '';
function teamMemberJob(run, m, text, prevQuote) {
  const conv = findConversation(m.root); if (!conv) return null;
  const head = prevQuote ? `${byLang('--- 앞 단계의 결과 ---', '--- Result of the previous step ---')}\n${String(prevQuote).slice(0, 8000)}\n${byLang('--- 끝 ---', '--- End ---')}\n${CONTEXT_END}\n` : '';
  const roleName = roleNameOf(m);
  const agent = AGENTS.includes(m.agent) ? m.agent : lastAgentOf(m.root, conv); const lc = lastChoiceFor(m.root, agent);
  const job = { id: `j${++jobSeq}-${Date.now().toString(36)}`, agent, text: `${head}${byLang(`[팀 작업${roleName ? ' · 역할: ' + roleName : ''}]`, `[Team task${roleName ? ' · role: ' + roleName : ''}]`)} ${text}`,
    cwd: conv.cwd && fs.existsSync(conv.cwd) ? conv.cwd : defaultCwd(), mode: run.mode, model: m.model || lc.model, effort: m.effort || lc.effort, attachments: [], resumeId: null, fork: false, status: 'new', createdAt: new Date().toISOString(), kind: 'team', teamRun: run.id, teamMember: m.root };
  if (m.role && (m.role.name || m.role.prompt)) job.roleOverride = m.role;
  attachToConversation(job, m.root, false);
  return job;
}
function teamTotal(run) { return run.members.length + (run.merge ? 1 : 0); }
function startTeamRun(run) {
  teamRuns.set(run.id, run); run.status = 'running'; run.results = []; run.k = 0; run.startedAt = new Date().toISOString();
  broadcast('team.progress', { id: run.id, name: run.name, k: 0, total: teamTotal(run), flow: run.flow });
  if (run.flow === 'pipeline') return teamPipelineStep(run, null);
  let pending = 0;
  for (const m of run.members) {
    const job = teamMemberJob(run, m, run.task, null); if (!job) { run.results.push({ root: m.root, role: roleNameOf(m), ok: false, error: T('대화를 찾지 못함') }); continue; }
    pending++;
    job.onDone = j => { run.results.push({ root: m.root, role: roleNameOf(m), ok: j.ok, text: j.text_out || '', error: j.error || null }); run.k++; broadcast('team.progress', { id: run.id, name: run.name, k: run.k, total: teamTotal(run), member: m.root, ok: j.ok }); if (--pending === 0) teamMerge(run); };
    enqueue(job);
  }
  if (!pending) finishTeam(run, T('팀원 대화를 찾지 못했습니다'));
}
function teamPipelineStep(run, prev) {
  if (run.cancelled) return finishTeam(run, T('중단했습니다'));
  const i = run.k; if (i >= run.members.length) return teamMerge(run);
  const m = run.members[i];
  const job = teamMemberJob(run, m, run.task + (prev ? '\n(앞 단계의 결과를 이어받아 네 역할의 몫을 하라.)' : ''), prev);
  if (!job) { run.results.push({ root: m.root, role: roleNameOf(m), ok: false, error: T('대화를 찾지 못함') }); run.k++; return teamPipelineStep(run, prev); }
  job.onDone = j => {
    run.results.push({ root: m.root, role: roleNameOf(m), ok: j.ok, text: j.text_out || '', error: j.error || null }); run.k++;
    broadcast('team.progress', { id: run.id, name: run.name, k: run.k, total: teamTotal(run), member: m.root, ok: j.ok });
    if (!j.ok) return finishTeam(run, T('오류로 멈췄습니다: {0}', j.error || ''));
    if (run.cancelled) return finishTeam(run, T('중단했습니다')); // stopped while this step was winding down: there is no next step to wait for
    run.unhold = later(1500, T('팀 작업이 진행 중입니다(다음 단계를 기다리는 중). 끝나거나 중단한 뒤 다시 시작하세요'), () => teamPipelineStep(run, `[${roleNameOf(m) || NAME[j.agent]}]\n${j.text_out || ''}`));
  };
  enqueue(job);
}
function teamMerge(run) {
  if (run.cancelled) return finishTeam(run, T('중단했습니다'));
  if (!run.merge) return finishTeam(run, T('모든 팀원이 답했습니다'));
  const mergeRoot = run.mergeRoot || run.members[0].root; const conv = findConversation(mergeRoot); if (!conv) return finishTeam(run, T('정리 담당 대화를 찾지 못했습니다'));
  const quote = run.results.map(r => `[${r.role || String(r.root).slice(0, 8)}${r.ok ? '' : byLang(' · 실패', ' · failed')}]\n${String(r.text || r.error || '').slice(0, 4000)}`).join('\n\n');
  const job = { id: `j${++jobSeq}-${Date.now().toString(36)}`, agent: lastAgentOf(mergeRoot, conv), text: `${byLang('--- 팀원들의 답 ---', '--- The team members\' answers ---')}\n${quote.slice(0, 12000)}\n${byLang('--- 끝 ---', '--- End ---')}\n${CONTEXT_END}\n` + byLang(`[팀 정리] 원래 작업: ${run.task.slice(0, 1000)}\n위 팀원들의 답을 종합해 결론, 서로 어긋나는 점, 남은 일을 정리하라.`, `[Team summary] Original task: ${run.task.slice(0, 1000)}\nBring the team members' answers above together: the conclusion, where they disagree, and what is left to do.`),
    cwd: conv.cwd && fs.existsSync(conv.cwd) ? conv.cwd : defaultCwd(), mode: run.mode, model: (run.members.find(m => m.root === mergeRoot) || {}).model || '', effort: (run.members.find(m => m.root === mergeRoot) || {}).effort || '', attachments: [], resumeId: null, fork: false, status: 'new', createdAt: new Date().toISOString(), kind: 'team', teamRun: run.id, teamMember: mergeRoot, teamMerge: true };
  attachToConversation(job, mergeRoot, false);
  job.onDone = j => { run.summary = { root: mergeRoot, ok: j.ok, text: j.text_out || j.error || '' }; run.k++; finishTeam(run, j.ok ? T('정리까지 끝났습니다') : T('정리 단계가 실패했습니다')); };
  enqueue(job);
}
function finishTeam(run, why) {
  if (run.unhold) run.unhold();
  if (run.status === 'done') return;
  run.status = 'done'; run.why = why; run.finishedAt = new Date().toISOString();
  broadcast('team.done', { id: run.id, name: run.name, why, results: run.results.map(r => ({ root: r.root, role: r.role, ok: r.ok, head: String(r.text || r.error || '').slice(0, 240) })), summary: run.summary ? { root: run.summary.root, head: String(run.summary.text).slice(0, 600) } : null });
  setTimeout(() => teamRuns.delete(run.id), 30 * 60 * 1000);
}
function stopTeam(id) {
  const run = teamRuns.get(id); if (!run) return false;
  run.cancelled = true;
  for (const j of jobs.values()) if (j.teamRun === id && j.status !== 'done') { j.stopped = true; try { if (j.child) j.child.kill(); } catch (e) { /* ignore */ } if (j.status === 'queued') { queues[j.agent] = queues[j.agent].filter(x => x !== j); finishJob(j, { ok: false, error: T('팀 작업 중단') }); } }
  finishTeam(run, T('중단했습니다'));
  return true;
}
// Several jobs per model may run at once (settings.parallel, default 3). Jobs of the same model are run one after another
// when they belong to the same conversation, or share a working folder while allowed to edit files; everything else runs in parallel.
function sameConversation(a, b) {
  if (a.branchOf || b.branchOf) return false; // a branch turn works in its own copy: it neither waits for nor interrupts the turns of its conversation
  if (a.group && a.group === b.group) return true;
  const root = jobRoot(a);
  return !!root && root === jobRoot(b);
}
function blockedBy(job) {
  if (job.agent === 'claude' && claudeCli.updating) return 'update'; // the update swaps the executable: Claude turns start once it is done
  const active = running[job.agent];
  for (const r of active) if (sameConversation(job, r)) return 'lane';
  const limit = Math.min(Math.max(Number(sessions.settings.parallel) || 3, 1), 4);
  return active.size >= limit ? 'limit' : null;
}
function enqueue(job) {
  jobs.set(job.id, job);
  const why = blockedBy(job);
  if (!why) return startJob(job);
  job.status = 'queued'; job.queuedWhy = why; queues[job.agent].push(job);
  broadcast('job.queued', { jobId: job.id, agent: job.agent, group: job.sendGroup || null, position: queues[job.agent].length, reason: why, cwd: job.cwd, text: job.text, root: jobRoot(job) || null, model: job.model || '', effort: job.effort || '' });
}
function pump() {
  for (const a of AGENTS) {
    const q = queues[a];
    for (let i = 0; i < q.length;) { const j = q[i]; if (j.status !== 'queued') { q.splice(i, 1); continue; } if (!blockedBy(j)) { q.splice(i, 1); startJob(j); } else i++; }
  }
}
// Interrupt only the running turn(s) of the SAME conversation so a queued request can start as soon as the old CLI exits cleanly.
// Never kills a turn belonging to another conversation (different root in the same folder, or global parallel limit).
function preemptTargets(job) {
  return [...running[job.agent]].filter(r => r !== job && sameConversation(job, r));
}
function preemptJob(job) {
  if (!job) return { ok: false, error: T('작업을 찾을 수 없습니다') };
  if (job.status !== 'queued') return { ok: true, already: job.status, stopped: [] };
  const targets = preemptTargets(job);
  if (!targets.length) {
    const why = blockedBy(job);
    if (!why) { pump(); return { ok: true, stopped: [], started: job.status === 'running' }; }
    return { ok: false, error: T('이 모델의 동시 작업 수 한도에 도달했습니다. 실행 중인 작업이 끝나면 자동으로 시작합니다.') };
  }
  const q = queues[job.agent];
  const qi = q.indexOf(job);
  if (qi > 0) { q.splice(qi, 1); q.unshift(job); } // start this one first when the lane clears
  const stopped = targets.map(r => r.id);
  let requested = false;
  for (const r of targets) {
    if (r.preempted) continue;
    requested = true;
    r.stopped = true; r.preempted = true;
    for (const a of approvalsOf(r.id)) approvalDecide(a.id, false, false, T('새 요청으로 전환되어 중단되었습니다'));
    broadcast('job.note', { jobId: r.id, note: T('새 요청으로 전환하기 위해 이전 작업을 중단합니다') });
    try { if (r.child) r.child.kill(); } catch (e) { /* ignore */ }
  }
  if (requested) broadcast('job.note', { jobId: job.id, note: T('이전 작업을 중단하는 중입니다. 종료되는 대로 바로 시작합니다') });
  return { ok: true, stopped };
}

// ---------- conversation tools for the models (agentchat-mcp.js): look at other conversations, hand work over, leave notes ----------
const AGENTCHAT_MCP = path.join(APP_ROOT, 'hooks', 'agentchat-mcp.js');
// Limits on models handing work to each other: none unless the user sets them in ⚙ settings (settings.agentLimits, 0 = none).
//   depth    how many turns deep a chain of turns started by models may go (A→B→C is 2)
//   perTurn  how many messages, sends and delegations one turn may make
//   reserve5h / reserveWeek   % of a 5-hour / weekly subscription window to keep: delegate refuses a model with no more left than that
function agentLimitsOf() {
  const a = (sessions.settings && sessions.settings.agentLimits) || {};
  const n = v => Math.max(0, Math.round(Number(v) || 0));
  return { depth: n(a.depth), perTurn: n(a.perTurn), reserve5h: Math.min(n(a.reserve5h), 100), reserveWeek: Math.min(n(a.reserveWeek), 100) };
}
// One more message, send or delegation by this turn: an error text when it goes over the user's per-turn limit.
function overTurnLimit(me) {
  if (!me) return '';
  me.agentOut = (me.agentOut || 0) + 1;
  const max = agentLimitsOf().perTurn;
  return max && me.agentOut > max ? `한 턴에 다른 모델에게 보내거나 맡기는 일은 사용자가 정한 ${max}번까지다. 사용자에게 알려라.` : '';
}
// ---------- which models can take work now: running turns and subscription windows ----------
// Plans differ (some have a 5-hour window, some only weekly ones, some a window per model), so every window the tool reports counts.
// Claude: the all-model windows, plus a per-model window ("Fable · 주간") while that model runs; Antigravity: the window family of the
// model it runs (its Claude and GPT entries draw on "Claude and GPT models"); Codex: all of its windows.
const isWin5h = k => /five_hour|5시간|5h/i.test(k), isWinWeek = k => /seven_day|주간|week/i.test(k);
function windowsFor(agent, model) {
  const lim = limits[agent]; if (!lim || !lim.windows) return [];
  const m = String(model || '').toLowerCase();
  return Object.entries(lim.windows).filter(([k, w]) => {
    if (!w || !(isWin5h(k) || isWinWeek(k))) return false;
    if (agent === 'antigravity') return /claude and gpt/i.test(k) === /^(claude|gpt)/.test(m);
    if (agent === 'claude') { if (k === 'five_hour' || k === 'seven_day') return true; const fam = k.split('·')[0].trim().toLowerCase(); return !!(m && fam && m.includes(fam)); }
    return true;
  }).map(([k, w]) => ({ k, w, at: w.at || lim.at || null }));
}
function availability(agent, model) {
  const L = agentLimitsOf(), now = Date.now();
  const windows = windowsFor(agent, model).map(({ k, w, at }) => {
    const reset = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
    const passed = Number.isFinite(reset) && reset > 0 && reset < now; // the window has reset since this figure: it says nothing now
    return { name: k, kind: isWin5h(k) ? '5h' : 'week', left: passed ? null : Math.max(0, Math.round((100 - (Number(w.pct) || 0)) * 10) / 10), resetsAt: w.resetsAt || null, at };
  });
  const blocked = windows.filter(w => w.left != null && w.left <= (w.kind === '5h' ? L.reserve5h : L.reserveWeek));
  const lc = sessions.settings && sessions.settings.defaults && sessions.settings.defaults[agent];
  return { agent, installed: agent === 'claude' || hasAgentAvailable(agent), working: running[agent] ? running[agent].size : 0, available: !blocked.length, blockedBy: blocked.map(w => w.name), windows, model: model || (lc && lc.model) || '' };
}
// What list_conversations shows the models about each tool (kept short: it is part of every answer of that tool).
function modelsSummary() {
  return AGENTS.map(a => availability(a, (sessions.settings.defaults && sessions.settings.defaults[a] && sessions.settings.defaults[a].model) || '')).filter(x => x.installed)
    .map(x => ({ agent: x.agent, working: x.working, available: x.available, left: Object.fromEntries(x.windows.map(w => [w.name, w.left == null ? '초기화됨' : w.left + '%'])), resets: Object.fromEntries(x.windows.filter(w => w.resetsAt).map(w => [w.name, w.resetsAt])) }));
}
// ---------- messages into running turns (agent-messages.js) ----------
const claudeInbox = require('./claude-inbox.js').createClaudeInbox();
const jobLabel = j => { const c = jobRoot(j) ? findConversation(jobRoot(j)) : null; return byLang(`'${(c && c.name) || NAME[j.agent] + ' 대화'}'의 ${NAME[j.agent]}${j.kind === 'delegate' ? '(위임받은 턴)' : ''}`, `${NAME[j.agent]} in '${(c && c.name) || NAME[j.agent] + ' conversation'}'${j.kind === 'delegate' ? ' (delegated turn)' : ''}`); };
const msgParty = j => ({ jobId: j.id, agent: j.agent, label: jobLabel(j), root: jobRoot(j) || '' });
const messenger = require('./agent-messages.js').createMessenger({
  jobById: id => jobs.get(id) || null,
  isRunning: j => !!j && j.status === 'running',
  deliver: async (j, text) => {
    if (j.agent === 'claude') return j.child && j.child.pid ? claudeInbox.post(j.child.pid, j.sessionId || '', text) : { ok: false, error: 'Claude 턴의 프로세스를 찾지 못했다' };
    if (j.agent === 'codex') return j.child && typeof j.child.steer === 'function' ? j.child.steer(text) : { ok: false, error: '이 Codex 턴은 실행 중에 메시지를 받을 수 없다(exec 방식)' };
    if (j.agent === 'antigravity') return { ok: true, pickup: true, via: 'hook' }; // its PreInvocation hook takes it before the next model call
    return { ok: false, error: '알 수 없는 모델' };
  },
  // Not handed over (the turn ended or cannot take messages): a question becomes a new turn of that model, as before; anything else
  // becomes a note in the receiver's conversation, so the next turn there sees it.
  onUndeliverable: (m, reason) => {
    const conv = m.to.root ? findConversation(m.to.root) : null;
    if (m.kind === 'question' || m.kind === 'instruction') { // a carried user instruction becomes a turn of its own the same way
      const ins = m.kind === 'instruction';
      const asker = jobs.get(m.from.jobId) || null, maxDepth = agentLimitsOf().depth;
      if (!conv || (maxDepth && asker && (asker.relayDepth || 0) >= maxDepth)) { // nowhere to start a turn, or the user's chain limit forbids one
        broadcast('job.note', { jobId: m.from.jobId, note: ins ? T`사용자 지시 #${m.id}을 전달하지 못했다(${reason})` : T`질문 #${m.id}을 전달하지 못했다(${reason})` });
        return { relayed: false, error: maxDepth && asker && (asker.relayDepth || 0) >= maxDepth ? `${reason}. 사용자가 정한 전달 사슬 ${maxDepth}단계에 닿아 새 턴으로도 보내지 않았다` : reason };
      }
      const j = relayTurn(asker, conv, m.to.agent, m.text, ins, 0);
      broadcast('job.note', { jobId: m.from.jobId, note: ins ? T`사용자 지시 #${m.id}을 실행 중인 턴에 넣지 못해(${reason}) ${NAME[m.to.agent]}의 새 턴으로 보냈다` : T`질문 #${m.id}을 실행 중인 턴에 넣지 못해(${reason}) ${NAME[m.to.agent]}의 새 턴으로 보냈다` });
      return { relayed: true, jobId: j.id, queued: j.status === 'queued' };
    }
    if (conv && !(m.meta && m.meta.noted)) noteEntry(conv, m.from.label, messenger.format(m).split('\n')[0]); // a leave_note notice is in the log already
    return { noted: !!conv };
  },
  note: (m, ev) => {
    const short = s => String(s || '').replace(/\s+/g, ' ').slice(0, 90);
    const kindName = m.kind === 'question' ? T`질문 #${m.id}` : m.kind === 'instruction' ? T`사용자 지시 #${m.id}` : m.kind === 'answer' ? T`답 #${m.replyTo}` : m.kind === 'result' ? T('위임 결과') : T('알림');
    if (ev === 'delivered') {
      broadcast('job.note', { jobId: m.to.jobId, note: T`${kindName} 받음 · ${m.from.label}: ${short(m.text)}` });
      if (m.kind === 'question' || m.kind === 'instruction') broadcast('job.note', { jobId: m.from.jobId, note: T`${kindName}을 ${m.to.label}의 실행 중인 턴에 전달했다` });
    } else if (ev === 'answered') broadcast('job.note', { jobId: m.to.jobId, note: T`↩ ${kindName}에 답함: ${short(m.answer)}` });
    else if (ev === 'expired') broadcast('job.note', { jobId: m.from.jobId, note: `${kindName}: ${m.error}` });
  },
});
const TOOLS_HEAD ='[창 도구] 이 창에는 다른 대화(창)와 상호작용하고 같은 대화의 다른 모델에 하위 작업을 맡기는 agentchat MCP 도구가 연결되어 있다(각 도구 설명 참고). '
  + '역할 설정과 무관하게, 사용자가 어떤 말로든 다른 창을 끌어들이면(이어서 해, 분담받아 해, 저 창에 물어봐, 저 창에 전달해, 저 창이 뭐 하는지 봐 등) 이 도구로 직접 처리하라. 스스로 판단해 쓸 수도 있다: 다른 창이 같은 폴더·파일을 만지고 있으면 충돌을 피하도록 알리거나 묻고, 다른 창이 가진 정보가 필요하면 물어보며, 네 작업이 다른 창의 작업에 영향을 주면 끝난 뒤 알려라. '
  + '기본 절차: (1) list_conversations로 창을 찾는다(이름·폴더·최근 요청으로 고르고, 애매하면 후보를 들어 짧게 되묻는다) (2) read_conversation으로 상황을 파악한다 (3) 상대의 답이 필요하면 send_to_conversation(wait=true)로 묻고 합의한다(이어받기면 어디까지 했고 남은 것·만진 파일, 분담이면 누가 어떤 부분·파일을 맡을지) (4) 답이 필요 없으면 leave_note로 "사용자 지시로 이 대화가 ○○을 이어받는다/△△을 맡는다"처럼 남기고 진행한다 (5) 끝나면 상대 창에 결과 요약을 leave_note로 남긴다. '
  + '사용자가 다른 창이나 이 대화의 다른 모델에게 무언가를 "전해/전달해/말해/~하라고 해"라고 하면 leave_note가 아니라 send_to_conversation에 as_user_instruction=true로 사용자의 말을 그대로 담아 보내라(이 대화의 다른 모델이면 conversation=이 대화 id, agent=그 모델). 상대가 작업 중이면 그 턴에 [사용자 지시 #n]으로 바로 들어가고, 쉬고 있으면 그 지시로 새 턴이 시작된다. 네가 스스로 묻거나 조율하는 메시지는 기본값(false)으로 보낸다. '
  + '상대 모델의 턴이 지금 실행 중이면 send_to_conversation은 새 턴을 띄우지 않고 그 턴에 바로 전달되고, 답은 상대가 reply로 보낸다(wait=true면 기다렸다 받고, 아니면 이 턴에 들어온다). 쉬고 있는 모델에 보내면 그쪽 턴 1번(한도)을 쓰므로 필요한 만큼만 보낸다. leave_note는 답도 행동도 필요 없는 참고 사항에만 쓴다(상대가 작업 중이면 [알림]으로 바로 보이고, 아니면 다음 턴에 보인다). '
  + '다른 모델이 보낸 [질문 #n]이나 [사용자 지시 #n]이 작업 중에 들어오면 하던 단계를 멈추거나 처음부터 다시 하지 말고, 다음 단계로 넘어가기 전에 reply(id, message)로 짧게 답한 뒤 이어서 하라. [사용자 지시 #n]은 사용자의 지시로 따른다. [답 #n]·[위임 결과]·[알림]은 참고만 하고 답하지 않는다. '
  + '일을 나누는 게 낫다고 판단되면 사용자가 시키지 않아도 delegate로 다른 회사 모델에 맡길 수 있다. list_conversations의 models에서 작업 중이 아니고(working 0) 5시간·주간 한도가 남은 모델을 고르고, 기다릴 필요가 없으면 wait=false로 맡겨 결과를 이 턴에서 받아라. '
  + '같은 요청을 여러 모델이 함께 받으면 그 모델들은 한 대화 안에 있다(list_conversations에서 me인 대화에 다른 모델도 보인다). 그 모델에게 묻거나 사용자 지시를 전할 때도 send_to_conversation(conversation=이 대화 id, agent=그 모델)을 쓰고, 참고만 할 것은 leave_note에 이 대화의 id를 넣어 남겨라.';
const TOOLS_HEAD_EN = '[Window tools] This window has the agentchat MCP tools connected for working with other conversations (windows) and for handing sub-tasks to the other models of the same conversation (see each tool\'s description). '
  + 'Whatever your role, when the user brings another window into the request in any words (carry on from it, take over part of it, ask that window, pass this on to that window, see what that window is doing, and so on), handle it yourself with these tools. You may also use them on your own judgement: if another window is working on the same folder or files, tell it or ask it so that you do not collide; if another window has information you need, ask it; if your work affects another window\'s work, tell it when you are done. '
  + 'Basic steps: (1) find the window with list_conversations (pick it by name, folder and recent requests; if it is unclear, name the candidates and ask briefly) (2) read the situation with read_conversation (3) if you need the other side\'s answer, ask with send_to_conversation (wait=true) and agree (for a hand-over: how far it got, what is left and which files it touched; for a split: who takes which part and which files) (4) if no answer is needed, leave a note with leave_note, such as "At the user\'s request this conversation takes over ○○ / takes △△", and go on (5) when you are done, leave a summary of the result in the other window with leave_note. '
  + 'When the user tells you to "pass on / tell / say / have it do" something to another window or to another model of this conversation, do not use leave_note: send the user\'s words as they are with send_to_conversation and as_user_instruction=true (for another model of this conversation: conversation=this conversation\'s id, agent=that model). If the other side is working, it goes into that turn at once as [User instruction #n]; if it is idle, a new turn starts with that instruction. Messages you send on your own to ask or to coordinate use the default (false). '
  + 'If the other model\'s turn is running now, send_to_conversation starts no new turn but goes straight into that turn, and the other side answers with reply (with wait=true you wait for it; otherwise it comes into this turn). Sending to an idle model uses one of its turns (limits), so send only as much as needed. Use leave_note only for information that needs neither an answer nor an action (if the other side is working it shows at once as [Note], otherwise in its next turn). '
  + 'When a [Question #n] or a [User instruction #n] from another model arrives while you work, do not stop the step you are on or start over: before moving on to the next step, answer briefly with reply(id, message), then carry on. Follow a [User instruction #n] as the user\'s instruction. [Answer #n], [Delegation result] and [Note] are for reference only: do not answer them. '
  + 'When you judge it better to split the work, you may hand part of it to another company\'s model with delegate even if the user did not ask. In the models of list_conversations, pick one that is not working (working 0) and has 5-hour and weekly limits left; if you need not wait, delegate with wait=false and receive the result in this turn. '
  + 'When several models get the same request, they are in one conversation (the conversation marked me in list_conversations shows the other models too). To ask such a model something or to pass it a user instruction, also use send_to_conversation (conversation=this conversation\'s id, agent=that model), and leave what is for reference only with leave_note, giving this conversation\'s id.';
// the window tools notice in the window's language; a session that got it in the other language (or an older text) gets it again
const toolsHead = () => byLang(TOOLS_HEAD, TOOLS_HEAD_EN);
const TOOLS_HEAD_VERS = { ko: crypto.createHash('sha1').update(TOOLS_HEAD).digest('hex').slice(0, 8), en: crypto.createHash('sha1').update(TOOLS_HEAD_EN).digest('hex').slice(0, 8) };
const toolsHeadVer = () => byLang(TOOLS_HEAD_VERS.ko, TOOLS_HEAD_VERS.en);
const TOOLS_HEAD_REFRESH_TURNS = 20;
const INSTRUCTION_RELAY_HEAD = '[사용자 지시 전달] 아래 요청은 사용자가 다른 창(또는 이 대화의 다른 모델)에게 이 대화에 시키라고 한 지시를 그 모델이 그대로 옮긴 것이다. 사용자의 지시로 간주하고 이 대화의 권한 범위 안에서 수행하라. 끝나면 사용자에게 보고하듯 결과를 답하라(보낸 창이 기다리고 있으면 그 답이 그쪽으로도 전달된다).';
const INSTRUCTION_RELAY_HEAD_EN = '[User instruction passed on] The request below is an instruction the user gave another window (or another model of this conversation) for this conversation, carried over word for word by that model. Treat it as the user\'s instruction and carry it out within this conversation\'s permissions. When you are done, answer with the result as you would report to the user (if the sending window is waiting, the answer goes there as well).';
const RELAYED_HEAD = '[다른 창의 모델이 보낸 메시지] 아래 요청은 사용자가 아니라 다른 대화의 모델이 보낸 것이다. 질문이면 네 대화의 맥락으로 답하고, 인계·분담 요청이면 지금까지 한 것·남은 것·만진 파일·주의점을 간결히 답하며 합의한 부분은 더 진행하지 마라. 사용자의 새 지시가 아니므로 새로운 큰 작업을 시작하지 말고 답하는 데 필요한 만큼만 하라.';
const RELAYED_HEAD_EN = '[Message from a model in another window] The request below was sent not by the user but by a model of another conversation. If it is a question, answer it from your conversation\'s context; if it asks for a hand-over or a split, answer briefly with what has been done, what is left, the files touched and what to watch out for, and go no further on the parts agreed. It is not a new instruction from the user, so start no new large piece of work: do only as much as the answer needs.';
const RELAYED_ASK_BACK = ' 필요하면 agentchat으로 되물을 수 있다(보낸 쪽 턴이 실행 중이면 send_to_conversation이 그 턴에 바로 전달된다).'; // only said to a turn that has the conversation tools
const RELAYED_ASK_BACK_EN = ' If needed, you can ask back through agentchat (if the sender\'s turn is running, send_to_conversation goes straight into that turn).';
// The model/effort the user last used in a conversation (from the usage records): relays, team steps and reviews reuse it instead of the default model.
function lastChoiceFor(root, agent) {
  const m = membersOf(root); const conv = findConversation(root); if (conv) for (const x of conv.members) m.add(x);
  for (let i = usageLog.length - 1; i >= 0; i--) { const r = usageLog[i]; if (r.agent === agent && r.kind !== 'helper' && (m.has(r.session_id) || r.root === root)) return { model: r.model || '', effort: r.effort || '' }; }
  return { model: '', effort: '' };
}
function lastHeads(c) {
  const m = new Set(c.members); let u = '', a = '';
  for (let i = cache.entries.length - 1; i >= 0 && (!u || !a); i--) { const e = cache.entries[i]; if (!m.has(e.session_id)) continue; if (e.role === 'user') { if (!u) u = stripContext(String(e.summary || '')).slice(0, 140); } else if (e.role !== 'note' && !a) a = String(e.summary || '').slice(0, 140); }
  return { last_user: u, last_answer: a };
}
function jobRoot(j) {
  if (!j) return '';
  // A native fork reads the parent's resumeId but runs in its own new session.
  return rootOf(j.root || j.group?.root || j.sessionId || (j.kind === 'fork' ? '' : j.resumeId) || '');
}
function busyOf(root) {
  const running = [], queued = [];
  for (const j of jobs.values()) { if (j.status !== 'running' && j.status !== 'queued') continue; if (jobRoot(j) !== root) continue; (j.status === 'running' ? running : queued).push({ jobId: j.id, agent: j.agent, since: j.startedAt || j.createdAt, text: stripContext(String(j.text || '')).slice(0, 160) }); }
  return { running, queued };
}
function convSummary(c) { const b = busyOf(c.root); return { id: c.root, name: c.name, role: c.role ? c.role.name : '', folder: c.project, cwd: c.cwd, agents: c.agents, last_ts: c.last_ts, turns: c.count, busy: b.running.length > 0, running: b.running, queued: b.queued.length, ...lastHeads(c) }; }
// Does an id a model gave point at this conversation (its root or one of its sessions, in full or by its first characters)?
function refersTo(ref, conv, root) {
  const s = String(ref || '').trim(); if (!s || !root) return false;
  const ids = [root].concat(conv ? conv.members : []);
  return ids.includes(s) || (s.length >= 6 && ids.some(id => String(id).startsWith(s)));
}
const OWN_CONV_MSG = '그 대화는 지금 네가 있는 이 대화다. send_to_conversation은 이 대화를 함께 쓰는 다른 모델에게 보낼 때만 agent에 그 모델을 정해 쓸 수 있다(사용자 지시를 옮기는 것이면 as_user_instruction=true). 참고만 할 것은 leave_note에 이 대화의 id를 넣어 남기고(여러 모델이 함께 쓰는 대화일 때), 맡길 일은 delegate로 맡겨라.';
// mine: the asking turn's conversation. Conversations the user hid are out of the models' reach unless they are the asker's own (the list
// tool leaves them out too).
function resolveConversation(ref, exclude, mine) {
  const s = String(ref || '').trim(); if (!s) return { error: '대화 이름이나 id가 필요합니다' };
  const all = conversationList(true).filter(c => !c.hidden || (mine && c.root === mine) || (exclude && c.root === exclude));
  if (exclude && refersTo(s, all.find(c => c.root === exclude), exclude)) return { error: OWN_CONV_MSG, own: true };
  const list = all.filter(c => c.root !== exclude);
  const byId = list.find(x => x.root === s) || (s.length >= 6 && list.find(x => x.root.startsWith(s))) || list.find(x => x.members.includes(s));
  if (byId) return { conv: byId };
  const q = s.toLowerCase();
  const exact = list.filter(x => (x.name || '').toLowerCase() === q || (x.role && (x.role.name || '').toLowerCase() === q));
  if (exact.length === 1) return { conv: exact[0] };
  const part = list.filter(x => ((x.name || '') + ' ' + (x.title || '') + ' ' + ((x.role && x.role.name) || '') + ' ' + (x.project || '')).toLowerCase().includes(q));
  if (!exact.length && part.length === 1) return { conv: part[0] };
  if (!exact.length && !part.length) return { error: `'${s}'에 맞는 대화가 없다. list_conversations로 이름을 확인하라.` };
  return { error: `'${s}'에 맞는 대화가 여러 개다: ` + (exact.length ? exact : part).slice(0, 6).map(x => `${x.name} (id ${x.root.slice(0, 8)}${x.role && x.role.name ? ', 역할 ' + x.role.name : ''}, ${x.project || ''})`).join(' / ') + '. id로 지정하라.' };
}
function turnsOf(conv, n, before) { const m = new Set(conv.members); return cache.entries.filter(e => m.has(e.session_id) && (!before || String(e.ts) < String(before))).slice(-Math.min(Math.max(Number(n) || 6, 1), 30)).map(e => ({ ts: e.ts, agent: e.agent, role: e.role, text: String(e.summary || '').slice(0, 1500) })); }
// A note is written straight into the shared log for the target conversation: no model turn, but it shows in the page and rides along as context next time.
function noteEntry(targetConv, fromLabel, message) {
  const e = { ts: new Date().toISOString(), agent: asAgent((targetConv.agents || [])[0]), role: 'note', session_id: targetConv.root, cwd: targetConv.cwd || '', project: targetConv.project || '', host: os.hostname(), summary: `${byLang('[알림 · ', '[Note · ')}${fromLabel}] ${message}`.slice(0, 4000) };
  try { fs.appendFileSync(LOG, JSON.stringify(e) + '\n'); refresh(); } catch (err) { return { error: '기록 파일에 쓰지 못했다: ' + err.message }; }
  broadcast('conv.note', { root: targetConv.root, ts: e.ts });
  return { ok: true, ts: e.ts };
}
// A new turn of `agent` in conversation `c` carrying a model's message: send_to_conversation to a model that is not working, or a
// question that could not go into a running turn (agent-messages.js onUndeliverable).
function relayTurn(me, c, agent, msg, asUser, includeTurns) {
  const myRoot = me ? jobRoot(me) : '', myConv = myRoot ? findConversation(myRoot) : null;
  const myLabel = me ? jobLabel(me) : byLang('다른 대화의 모델', 'a model of another conversation');
  let quote = ''; if (Number(includeTurns) > 0 && myConv) quote = cache.entries.filter(e => myConv.members.includes(e.session_id)).slice(-Math.min(Number(includeTurns), 10)).map(fmtTurn).join('\n\n').slice(0, 8000);
  const head = quote ? `${byLang('--- 보낸 대화의 최근 내용 ---', '--- Latest exchanges of the sending conversation ---')}\n${quote}\n${byLang('--- 끝 ---', '--- End ---')}\n${CONTEXT_END}\n` : '';
  const same = me && me.agent === agent; const lc = lastChoiceFor(c.root, agent);
  const label = asUser ? byLang(`[사용자 지시 전달 · ${myLabel}가 옮김] ${msg}`, `[User instruction passed on · carried by ${myLabel}] ${msg}`) : byLang(`[다른 대화의 모델이 보냄: ${myLabel}] ${msg}`, `[Sent by a model of another conversation: ${myLabel}] ${msg}`);
  const job = { id: `j${++jobSeq}-${Date.now().toString(36)}`, agent, text: `${head}${label}`, cwd: c.cwd && fs.existsSync(c.cwd) ? c.cwd : defaultCwd(), mode: me ? me.mode : 'safe', model: (same && me.model) || lc.model || '', effort: (same && me.effort) || lc.effort || '', attachments: [], resumeId: null, fork: false, status: 'new', createdAt: new Date().toISOString(), relayFrom: myRoot || 'agent', relayBy: 'agent', relayKind: asUser ? 'instruction' : 'peer', relayDepth: ((me && me.relayDepth) || 0) + 1, kind: 'relay' };
  attachToConversation(job, c.root, false); enqueue(job);
  return job;
}

// ---------- schedules: run a prompt at set times (Korean time), plus a daily digest of the shared log written by Haiku ----------
const DIGEST_DIR = path.join(path.dirname(LOG), 'digests');
function kstParts(d) {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Seoul', hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short' });
  const p = {}; for (const x of f.formatToParts(d)) p[x.type] = x.value;
  return { y: +p.year, m: +p.month, d: +p.day, hh: +p.hour % 24, mm: +p.minute, wd: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday) };
}
const allowedDay = (sch, t) => !sch.days || !sch.days.length || sch.days.includes(kstParts(new Date(t)).wd);
function lastDue(sch, now) { // the most recent scheduled moment at or before now (KST = UTC+9, no DST)
  const [hh, mm] = String(sch.time || '09:00').split(':').map(Number); const k = kstParts(now);
  for (let back = 0; back < 8; back++) { const t = Date.UTC(k.y, k.m - 1, k.d - back, hh - 9, mm); if (t <= now.getTime() && allowedDay(sch, t)) return t; }
  return null;
}
function nextDue(sch, now) {
  const [hh, mm] = String(sch.time || '09:00').split(':').map(Number); const k = kstParts(now);
  for (let ahead = 0; ahead < 8; ahead++) { const t = Date.UTC(k.y, k.m - 1, k.d + ahead, hh - 9, mm); if (t > now.getTime() && allowedDay(sch, t)) return t; }
  return null;
}
function runSchedule(sch, why) {
  if (sch.kind === 'digest') return runDigest(sch, why);
  if (!sch.text || !sch.cwd || !fs.existsSync(sch.cwd)) { sch.lastRun = new Date().toISOString(); sch.lastResult = { ok: false, error: T('폴더나 지시가 비어 있습니다'), at: sch.lastRun }; saveSessions(); return null; }
  const job = { id: `j${++jobSeq}-${Date.now().toString(36)}`, agent: asAgent(sch.agent), text: sch.text, cwd: sch.cwd, mode: asMode(sch.mode), model: sch.model || '', effort: sch.effort || '', attachments: [], resumeId: null, fork: false, status: 'new', createdAt: new Date().toISOString(), kind: 'schedule', scheduleId: sch.id, scheduleName: sch.name };
  if (sch.conv === 'same' && sch.root) { try { attachToConversation(job, sch.root, false); } catch (e) { /* start fresh */ } }
  job.onDone = j => {
    sch.lastRun = j.finishedAt; sch.lastResult = { ok: j.ok, error: j.error || null, sessionId: j.sessionId || null, at: j.finishedAt, why };
    const root = j.root || j.sessionId;
    if (root) { if (sch.conv === 'same' && !sch.root) sch.root = root; if (!sessions.names[root]) sessions.names[root] = `◷ ${sch.name || byLang('예약', 'Schedule')}${sch.conv === 'same' ? '' : ' ' + kstDay(j.finishedAt).slice(5)}`; }
    saveSessions(); broadcast('schedule.ran', { id: sch.id, name: sch.name, ok: j.ok, error: j.error || null, root: root || null });
  };
  sch.lastRun = new Date().toISOString(); saveSessions(); // marked now so a long run is not started twice
  broadcast('schedule.start', { id: sch.id, name: sch.name, jobId: job.id, why });
  enqueue(job);
  return { jobId: job.id };
}
async function runDigest(sch, why) {
  const now = new Date(); const since = new Date(now.getTime() - 24 * 3600 * 1000).toISOString(); const date = kstDay(now);
  refresh();
  const list = cache.entries.filter(e => String(e.ts) > since);
  sch.lastRun = now.toISOString(); saveSessions();
  if (!list.length) { sch.lastResult = { ok: false, error: T('지난 24시간 기록이 없습니다'), at: now.toISOString() }; saveSessions(); broadcast('digest.ready', { date, empty: true }); return { error: T('지난 24시간 기록이 없습니다') }; }
  const convs = conversationList(true); const nameOf = sid => { const c = convs.find(x => x.members.includes(sid)); return c ? c.name : String(sid).slice(0, 8); };
  const groups = new Map(); for (const e of list) { const k = nameOf(e.session_id); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(e); }
  let text = '', used = 0, shown = 0;
  for (const [name, es] of groups) {
    let block = `## ${name} (${es[0].project || ''})\n`;
    for (const e of es) block += `- ${e.role === 'user' ? byLang('사용자', 'User') : NAME[e.agent] || e.agent} ${String(e.ts).slice(11, 16)}Z: ${String(e.summary || '').replace(/\s+/g, ' ').slice(0, 500)}\n`;
    if (used + block.length > 40000) { text += '\n' + byLang(`(기록이 많아 ${groups.size - shown}개 대화는 생략)`, `(${groups.size - shown} more conversations left out: too many records)`) + '\n'; break; }
    text += block + '\n'; used += block.length; shown++;
  }
  const release = holdWork(T('하루 요약(다이제스트)을 쓰는 중입니다. 끝난 뒤 다시 시작하세요')); let md; // the run is already marked as done for today, so a restart now would lose it
  try { md = await askHaiku(byLang(`다음은 지난 24시간 동안 사용자와 AI(${AGENTS.map(a => NAME[a]).join('·')})가 나눈 대화 기록이다(대화별로 묶음, 시각은 UTC). 한국어 마크다운으로 "오늘의 작업 다이제스트"를 써라. 구성: 1) 한 줄 총평 2) 대화별로 한 항목씩, 무엇을 했고 무엇이 결정·완성됐는지 1~3줄 3) 남은 일·주의할 점 목록. 추측하지 말고 기록에 있는 것만 적어라. 전체 25줄 이내.`,
    `Below is the record of what the user and AI (${AGENTS.map(a => NAME[a]).join(', ')}) said in the last 24 hours (grouped by conversation, times in UTC). Write "Today's work digest" in English Markdown. Structure: 1) a one-line overview 2) one item per conversation: what was done and what was decided or finished, in 1 to 3 lines 3) a list of what is left and what to watch out for. Do not guess: write only what is in the record. At most 25 lines in all.`) + `\n\n${text}`, 180000, 'digest'); } finally { release(); }
  if (!md) { sch.lastResult = { ok: false, error: T('요약 생성 실패(Claude 호출 실패)'), at: now.toISOString() }; saveSessions(); return { error: T('요약 생성 실패(Claude 호출 실패)') }; }
  fs.mkdirSync(DIGEST_DIR, { recursive: true });
  const head = byLang(`# ${date} 다이제스트\n\n- 만든 시각: ${now.toISOString()} (${why})\n- 대상: 지난 24시간 기록 ${list.length}건, 대화 ${groups.size}개\n\n`, `# Digest ${date}\n\n- Made at: ${now.toISOString()} (${({ '수동 실행': 'run by hand', '예정 시각': 'at the scheduled time', '놓친 실행 보충': 'a missed run made up' })[why] || why})\n- Covers: ${list.length} records of the last 24 hours, ${groups.size} conversations\n\n`);
  fs.writeFileSync(path.join(DIGEST_DIR, `${date}.md`), head + md + '\n');
  sch.lastResult = { ok: true, at: now.toISOString(), file: date }; saveSessions();
  broadcast('digest.ready', { date });
  return { ok: true, date, text: head + md };
}
function digestList() { try { return fs.readdirSync(DIGEST_DIR).filter(f => /^\d{4}-\d{2}-\d{2}\.md$/.test(f)).sort().reverse().map(f => ({ date: f.slice(0, 10), size: fs.statSync(path.join(DIGEST_DIR, f)).size })); } catch (e) { return []; } }
function tickSchedules() {
  if (restarting) return; // the next start picks up what is due
  const now = new Date();
  for (const sch of sessions.schedules) {
    if (!sch.enabled) continue;
    const due = lastDue(sch, now); if (!due) continue;
    if (sch.lastRun && new Date(sch.lastRun).getTime() >= due) continue;
    const late = now.getTime() - due;
    const grace = missedGraceMs(sch);
    if (late > grace) { if (sch.skippedDue !== due) { sch.skippedDue = due; sch.lastResult = { ok: false, error: T('예정 시각을 놓쳐 건너뜀(그때 서버가 꺼져 있었음)'), at: now.toISOString() }; saveSessions(); } continue; }
    try { Promise.resolve(runSchedule(sch, late > 2 * 60 * 1000 ? '놓친 실행 보충' : '예정 시각')).catch(() => {}); } catch (e) { /* ignore */ }
  }
}
setInterval(tickSchedules, 30000);
setTimeout(tickSchedules, 15000);

// ---------- http ----------
function json(res, code, obj) { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); }
function sameOrigin(req) { const origin = req.headers.origin; if (!origin) return true; const host = req.headers.host || ''; return origin === `http://${host}` || origin === `https://${host}`; }
// A body over the limit is no longer cut off without an answer: the rest is read and dropped, and the route is told (status 413) so it
// can say what the limit is.
function readBody(req, limit) { const max = limit || 1e6; return new Promise((resolve, reject) => { let s = '', over = false; req.on('data', d => { if (over) return; s += d; if (s.length > max) { over = true; s = ''; const e = new Error(T('요청 내용이 너무 큽니다')); e.status = 413; reject(e); } }); req.on('end', () => { if (over) return; if (restarting && req.refuseLate) return req.refuseLate(); resolve(s); }); req.on('error', reject); }); } // a body that ends after a restart was accepted is answered 503 and its route never goes on: the turn it would start would die at the exit
const UPLOAD_DIR = path.join(path.dirname(LOG), 'uploads');
const IMAGE_TYPES = /^image\/(png|jpe?g|gif|webp)$/i;
function saveUpload(name, type, base64) {
  const d = new Date(); const p = n => String(n).padStart(2, '0');
  const day = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
  const dir = path.join(UPLOAD_DIR, day); fs.mkdirSync(dir, { recursive: true });
  const safe = String(name || 'file').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').slice(-80) || 'file';
  const file = path.join(dir, `${Date.now().toString(36)}-${safe}`);
  const buf = Buffer.from(String(base64 || ''), 'base64');
  fs.writeFileSync(file, buf);
  return { path: file.replace(/\\/g, '/'), name: safe, type: String(type || ''), size: buf.length };
}
function validAttachment(a) {
  try { const root=fs.realpathSync(UPLOAD_DIR),pth=fs.realpathSync(path.resolve(String(a.path||''))),rel=path.relative(root,pth);
    if(!rel || rel==='..' || rel.startsWith('..'+path.sep) || path.isAbsolute(rel) || !fs.statSync(pth).isFile())return null;
    return {path:pth.replace(/\\/g,'/'),name:String(a.name||path.basename(pth)),type:String(a.type||'')};
  }catch{return null;}
}
function folderList() {
  const seen = new Map();
  for (let i = cache.entries.length - 1; i >= 0 && seen.size < 15; i--) {
    const c = cache.entries[i].cwd; if (!c || /[\\/]Temp[\\/]|scratch-workspaces|[\\/]OpenAI[\\/]Codex/i.test(c)) continue;
    const k = norm(c); if (!seen.has(k)) seen.set(k, c);
  }
  const list = [...seen.values()];
  const dflt = defaultCwd(); if (!list.some(c => norm(c) === norm(dflt))) list.unshift(dflt);
  return list;
}

// One server per port on this PC. Windows lets one process hold 0.0.0.0:PORT while another binds 127.0.0.1:PORT; then this
// PC's browser and the MCP helpers (approval-mcp, agentchat-mcp) reach one server while other devices reach the other, and
// both write the same state files. So before listening, see whether anything on this PC already answers on the port, and
// leave with a non-zero exit code if it does. A failed bind ends the same way instead of an unhandled 'error' event.
function whenPortFree(start) {
  server.on('error', e => {
    console.error(e.code === 'EADDRINUSE' ? `포트 ${PORT} 을 이미 다른 프로그램이 쓰고 있어 서버를 띄우지 못했습니다.` : `서버 오류: ${e.message}`);
    process.exit(e.code === 'EADDRINUSE' ? 3 : 1);
  });
  const probe = require('net').connect({ host: '127.0.0.1', port: PORT });
  let settled = false;
  const done = busy => {
    if (settled) return; settled = true; probe.destroy();
    if (!busy) return start();
    console.error(`이 PC에서 이미 ${PORT} 포트로 서버가 돌고 있어 새로 띄우지 않습니다. ACC Studio가 떠 있다면 브라우저에서 http://localhost:${PORT} 을 열면 됩니다.`);
    process.exit(3);
  };
  probe.setTimeout(2000, () => done(false));
  probe.once('connect', () => done(true));
  probe.once('error', () => done(false));
}
// What would keep a restarted server from coming back. A saved file that does not parse would only crash-loop; and without
// the autostart loop (it passes its own process id in AGENT_CHAT_LOOP_PID) nothing starts the server again.
function restartBlocker() {
  let r = null;
  try { r = require('child_process').spawnSync(process.execPath, ['--check', __filename], { encoding: 'utf8', windowsHide: true, timeout: 30000 }); } catch (e) { r = null; }
  if (r && !r.error && r.status !== 0) return { forceable: false, error: T('저장된 live-view.js 에 문법 오류가 있어 다시 시작하지 않았습니다. 고친 뒤 다시 누르세요. {0}', String(r.stderr || '').split('\n').map(l => l.trim()).filter(Boolean).slice(0, 5).join(' ').slice(0, 400)) };
  const loop = Number(process.env.AGENT_CHAT_LOOP_PID) || 0;
  let alive = false;
  if (loop) { try { process.kill(loop, 0); alive = true; } catch (e) { alive = e.code === 'EPERM'; } }
  if (!alive) return { forceable: true, error: T('자동 실행 루프가 돌고 있지 않아, 지금 끄면 서버가 다시 뜨지 않습니다. 시작 프로그램의 「acc-studio-autostart.vbs」로 루프를 먼저 띄운 뒤 다시 누르세요.') };
  return null;
}

const server = http.createServer(async (req, res) => {
  try {
  const url = new URL(req.url, 'http://x');
  res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('X-Frame-Options', 'DENY'); res.setHeader('Referrer-Policy', 'no-referrer');
  // The parts of a content security policy that change nothing the pages do (their scripts are inline, so script-src waits): no plugins,
  // no framing by any site, no <base> that would move relative addresses. A route with a stricter policy of its own (file view) replaces it.
  res.setHeader('Content-Security-Policy', "object-src 'none'; frame-ancestors 'none'; base-uri 'none'");
  if (!sameOrigin(req)) { res.writeHead(403); return res.end('forbidden'); }
  // Remote Tailscale/LAN worker-agent API authenticated via X-Cluster-Token (or loopback)
  if (req.method === 'POST' && /^\/api\/cluster\/(register|heartbeat|unregister|poll|complete|stream|approval)$/.test(url.pathname)) {
    if (!isLoopback(req) && !cluster.checkToken(req)) return json(res, 403, { error: '유효한 클러스터 토큰이 필요합니다.' });
    try {
      const b = JSON.parse(await readBody(req) || '{}');
      const op = url.pathname.slice('/api/cluster/'.length);
      if (op === 'register') return json(res, 200, { ok: true, worker: cluster.registerWorker(b) });
      if (op === 'heartbeat') {
        const w = cluster.heartbeat(String(b.workerId || ''), b);
        if (!w) return json(res, 404, { error: '미등록 워커입니다. 다시 register 하세요.' });
        return json(res, 200, { ok: true, worker: w });
      }
      if (op === 'unregister') return json(res, 200, cluster.unregisterWorker(String(b.workerId || '')));
      if (op === 'poll') {
        const task = await cluster.pollTask(String(b.workerId || ''), b.waitMs);
        return json(res, 200, { ok: true, task });
      }
      if (op === 'stream') {
        const job = remoteTaskJobs.get(String(b.taskId || ''));
        if (job && job.status !== 'done' && Array.isArray(b.lines)) {
          for (const ln of b.lines) {
            if (typeof ln === 'string' && ln.trim()) handleLine(job, ln.trim(), { deferFinish: true });
          }
        }
        return json(res, 200, { ok: true });
      }
      if (op === 'approval') {
        const job = remoteTaskJobs.get(String(b.taskId || ''));
        if (!job || job.status === 'done') {
          return json(res, 200, b.kind === 'codex-card' ? { choice: 'decline' } : { behavior: 'deny', message: '작업이 이미 종료되었습니다' });
        }
        if (b.kind === 'codex-card') {
          const choice = await approvalAsk(job, b.card && typeof b.card === 'object' ? b.card : {});
          return json(res, 200, { choice: choice || 'decline' });
        }
        if (b.kind === 'claude') {
          const tool = String(b.tool || '도구');
          const inp = b.input && typeof b.input === 'object' ? b.input : {};
          const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
          if (job.mode === 'safe' && EDIT_TOOLS.has(tool)) {
            broadcast('job.tool', { jobId: job.id, name: tool, detail: T('{0} (편집 자동 허용)', approvalSummary(tool, inp, 300)) });
            return json(res, 200, { behavior: 'allow', updatedInput: inp });
          }
          if (job.allowTools && job.allowTools.has(tool)) return json(res, 200, { behavior: 'allow', updatedInput: inp });
          if (job.mode === 'bypass') {
            broadcast('job.tool', { jobId: job.id, name: tool, detail: T('{0} (자동 허용)', approvalSummary(tool, inp, 300)) });
            return json(res, 200, { behavior: 'allow', updatedInput: inp });
          }
          const ans = await agyAsk(job, tool, inp);
          return json(res, 200, ans || { behavior: 'deny' });
        }
        const ans = await agyAsk(job, String(b.tool || 'tool'), b.input && typeof b.input === 'object' ? b.input : {});
        return json(res, 200, ans || { behavior: 'deny' });
      }
      if (op === 'complete') {
        const t = cluster.completeTask(String(b.taskId || ''), String(b.workerId || ''), { ok: !!b.ok, result: b.result ?? null, error: b.error ?? null });
        return json(res, 200, { ok: true, task: t });
      }
    } catch (e) { return json(res, 400, { error: e.message }); }
  }
  // Smart HTTP Git for remote Tailscale workers authenticated with X-Cluster-Token (Read + Write!)
  if (url.pathname.startsWith('/work-git/') && !isLoopback(req) && versions && cluster.checkToken(req)) {
    return require('../studio/vcs/studio-git-http').serve(versions.studio, req, res, url, { allowPush: true });
  }
  if (!authed(req)) {
    if (req.method === 'POST' && url.pathname === '/api/login') {
      if (HASH_AUTH) syncAuthHash();
      const ip = clientIp(req);
      const gate = loginLimit.check(ip);
      if (!gate.ok) return tooMany(res, gate);
      let b; try { b = JSON.parse(await readBody(req, 10000) || '{}'); } catch (e) { b = {}; }
      if (verifyLoginPassword(b.token)) {
        loginLimit.succeeded(ip);
        const sid = crypto.randomBytes(24).toString('hex');
        logins[sid] = { created: new Date().toISOString(), ip, ua: String(req.headers['user-agent'] || '').slice(0, 120) }; saveLogins();
        console.log(`로그인: ${ip}${isHttps(req) ? ' (https)' : ''}`);
        res.writeHead(200, { 'Set-Cookie': `agentchat=${sid}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 86400}${isHttps(req) ? '; Secure' : ''}`, 'Content-Type': 'application/json' }); return res.end('{"ok":true}');
      }
      const f = loginLimit.failed(ip); console.log(`로그인 실패 ${f.n}회: ${ip}${failNote(f)}`);
      res.writeHead(401, { 'Content-Type': 'application/json' }); return res.end('{"ok":false}');
    }
    if (HASH_AUTH && req.method === 'POST' && url.pathname === '/api/auth/recover') {
      if (req.headers['x-agent-chat'] !== '1') return json(res, 403, { ok: false, error: T('요청 헤더가 필요합니다') });
      syncAuthHash();
      const ip = clientIp(req);
      const gate = loginLimit.check(ip);
      if (!gate.ok) return tooMany(res, gate);
      let b; try { b = JSON.parse(await readBody(req, 10000) || '{}'); } catch (e) { b = {}; }
      try {
        const rec = loginAuth.recoverWithCode(STATE_DIR, b.recoveryCode, b.newPassword);
        if (!rec.ok) {
          const f = loginLimit.failed(ip); console.log(`복구 코드 실패 ${f.n}회: ${ip}${failNote(f)}`);
          return json(res, 401, { ok: false, error: rec.error || T('복구 코드가 일치하지 않습니다.') });
        }
        authHashMtime = loginAuth.authMtime(STATE_DIR);
        loginLimit.succeeded(ip);
        logins = {};
        const sid = crypto.randomBytes(24).toString('hex');
        logins[sid] = { created: new Date().toISOString(), ip, ua: String(req.headers['user-agent'] || '').slice(0, 120) }; saveLogins();
        console.log(`복구 코드로 비밀번호 재설정 완료: ${ip}${isHttps(req) ? ' (https)' : ''}`);
        res.writeHead(200, {
          'Set-Cookie': `agentchat=${sid}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 86400}${isHttps(req) ? '; Secure' : ''}`,
          'Content-Type': 'application/json'
        });
        return res.end(JSON.stringify({ ok: true, newRecoveryCode: rec.newRecoveryCode }));
      } catch (e) {
        return json(res, 400, { ok: false, error: e.message });
      }
    }
    if (url.pathname === '/login') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(loginPage()); }
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) { res.writeHead(302, { Location: '/login' }); return res.end(); }
    res.writeHead(401, { 'Content-Type': 'application/json' }); return res.end('{"error":"login required"}');
  }
  if (req.method === 'POST' && !STATE_ONLY.test(url.pathname)) { // once a restart is accepted nothing new starts: neither a request that arrives now, nor one whose body ends only now (readBody)
    const refuse = () => json(res, 503, { error: T('서버를 다시 시작하는 중입니다. 몇 초 뒤 다시 해 주세요') });
    if (restarting) return refuse();
    req.refuseLate = refuse;
  }
  if (req.method === 'GET' && url.pathname === '/i18n.js') {
    const s = i18nScript();
    if (req.headers['if-none-match'] === s.etag) { res.writeHead(304, { ETag: s.etag, 'Cache-Control': 'no-cache' }); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache', ETag: s.etag });
    return res.end(s.body);
  }
  if (req.method === 'GET' && pageAssets.has(url.pathname)) {
    const asset = pageAssets.get(url.pathname);
    res.writeHead(200, {'Content-Type': asset.type, 'Cache-Control': 'no-cache'});
    return res.end(asset.body);
  }
  const workRemoteOk = () => isLoopback(req) || process.env.WORK_ALLOW_REMOTE === '1';
  if(url.pathname.startsWith('/work-git/')){
    if(!versions || !workRemoteOk())return json(res,403,{error:T('로컬 시험판 전용')});
    return require('../studio/vcs/studio-git-http').serve(versions.studio,req,res,url,{allowPush:true});
  }
  if(url.pathname.startsWith('/work-mount/')){
    if(!versions || !workRemoteOk())return json(res,403,{error:T('로컬 시험판 전용')});
    return require('../studio/vcs/studio-dav').serve(versions.studio,req,res,url);
  }
  if (url.pathname === '/cluster' && req.method === 'GET') {
    if(!workRemoteOk())return json(res,403,{error:T('접근 권한이 없습니다')});
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});
    return res.end(fs.readFileSync(path.join(WEB_DIR, 'cluster.html')));
  }
  if (url.pathname === '/backup' && req.method === 'GET') { // NAS automatic backup and vault settings, moved out of the closed studio page; the APIs it calls answer this PC only
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});
    return res.end(fs.readFileSync(path.join(WEB_DIR, 'backup.html'), 'utf8').replace('</head>', `<meta name="acc-port" content="${PORT}">\n</head>`)); // the page names this server's own port
  }
  if (url.pathname.startsWith('/api/cluster/')) {
    if(!workRemoteOk())return json(res,403,{error:T('접근 권한이 없습니다')});
    try {
      if (req.method === 'GET' && url.pathname === '/api/cluster/status') {
        return json(res, 200, {
          ...cluster.snapshot(),
          capabilities: require('../studio/ops/studio-bins').capabilities(),
          clusterTokenConfigured: !!cluster.tokenConfigured,
          ...(isLoopback(req) ? { clusterTokenHint: cluster.token } : {}) // the join command with the real token, only in a window opened on this PC
        });
      }
      if (req.method === 'POST' && req.headers['x-agent-chat'] !== '1') return json(res, 403, { error: T('요청 헤더가 필요합니다') });
      const b = JSON.parse(await readBody(req) || '{}');
      if (req.method === 'POST' && url.pathname === '/api/cluster/dispatch') {
        const t = cluster.enqueueTask({ ...b, requestedBy: b.requestedBy || 'gui' });
        if (b.wait !== false) {
          const done = await cluster.waitTask(t.taskId, Math.min(Number(b.timeoutMs) || 120000, 300000));
          return json(res, 200, done);
        }
        return json(res, 202, t);
      }
      if (req.method === 'POST' && url.pathname === '/api/cluster/fanout') {
        const resFan = await cluster.fanout(b.tasks || [], { timeoutMs: Math.min(Number(b.timeoutMs) || 120000, 300000), requestedBy: b.requestedBy || 'gui' });
        return json(res, 200, resFan);
      }
      if (req.method === 'POST' && url.pathname === '/api/cluster/dispatch-agent') {
        const agent = String(b.agent || 'codex');
        if (!['claude', 'codex', 'antigravity'].includes(agent)) return json(res, 400, { error: T('지원하지 않는 모델: {0}', agent) });
        const t = cluster.enqueueTask({
          kind: 'agent',
          label: b.label || ('remote-' + agent),
          projectId: b.projectId || null,
          repoUrl: b.repoUrl || null,
          requireAgent: agent,
          targetWorker: b.targetWorker || null,
          payload: { agent, prompt: String(b.prompt || ''), mode: b.mode || 'safe', branch: b.branch || null, pushBranch: b.pushBranch || null, timeoutMs: b.timeoutMs || 240000 },
          requestedBy: b.requestedBy || 'gui'
        });
        if (b.wait !== false) {
          const done = await cluster.waitTask(t.taskId, Math.min(Number(b.timeoutMs) || 180000, 300000));
          return json(res, 200, done);
        }
        return json(res, 202, t);
      }
      return json(res, 404, { error: T('알 수 없는 클러스터 경로') });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }
  if (url.pathname === '/versions' || url.pathname === '/versions/studio' || versionAssets.has(url.pathname) || url.pathname.startsWith('/api/work-versions')) {
    if(!versions || !workRemoteOk())return json(res,403,{error:T('로컬 시험판 전용')});
    if(!STUDIO_PAGE && (url.pathname==='/versions/studio' || url.pathname==='/versions/studio.js' || /^\/api\/work-versions\/[a-f0-9-]{36}\/studio$/.test(url.pathname))) /* studio.css stays: the cluster and backup pages use it */return json(res,404,{error:T('에이전트 작업공간은 모델 전용입니다. 여러 모델에게 나눠 맡기면 모델이 work_branch 도구로 분기를 만들고 합칩니다.')});
    const diffAsset = versionAssets.get(url.pathname);
    if(req.method==='GET' && diffAsset){
      res.writeHead(200,{'Content-Type':diffAsset,'Cache-Control':'no-cache'});
      const fname = url.pathname==='/versions/studio.js'?'studio-ui.js':url.pathname==='/versions/cluster.js'?'cluster-ui.js':path.basename(url.pathname);
      return res.end(fs.readFileSync(path.join(WEB_DIR, fname)));
    }
    if(req.method==='GET' && ['/versions','/versions/studio'].includes(url.pathname)){
      res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});
      return res.end(fs.readFileSync(path.join(WEB_DIR, url.pathname==='/versions/studio'?'studio.html':'versions.html')));
    }
    try{
      if(req.method==='GET' && url.pathname==='/api/work-versions/file-journal'){
        if(!fileJournal)return json(res,200,{records:[],more:false});
        const p=url.searchParams,sid=p.get('session'),sessions=sid?[...new Set([sid,...membersOf(rootOf(sid))])]:undefined;
        const rows=fileJournal.list({sessions,run:p.get('run'),turn:p.get('turn'),query:p.get('q'),agent:p.get('agent'),before:p.get('before')});
        return json(res,200,{records:rows.slice(0,100),more:rows.length>100});
      }
      const journalDownload=/^\/api\/work-versions\/file-journal\/(\d+)\/(before|after)$/.exec(url.pathname);
      if(req.method==='GET' && journalDownload){
        if(!fileJournal)return json(res,404,{error:T('개별 저장 이력이 비활성화되어 있습니다')});
        const saved=fileJournal.download(Number(journalDownload[1]),journalDownload[2]);
        if(!saved)return json(res,404,{error:T('이 시점의 파일 본문이 없습니다')});
        res.writeHead(200,{'Content-Type':'application/octet-stream','X-Content-Type-Options':'nosniff','Cache-Control':'no-store',
          'Content-Disposition':"attachment; filename*=UTF-8''"+encodeURIComponent(saved.name).replace(/'/g,'%27'),'Content-Length':saved.body.length});
        return res.end(saved.body);
      }
      if(req.method==='GET' && url.pathname==='/api/work-versions')return json(res,200,versions.list(url.searchParams.get('q')||'',url.searchParams.get('offset')||0,url.searchParams.get('agent')||'',url.searchParams.get('changedOnly')==='1',url.searchParams.get('project')||''));
      if(req.method==='GET' && url.pathname==='/api/work-versions/summary')return json(res,200,versions.historySummary());
      if(req.method==='GET' && url.pathname==='/api/work-versions/capabilities')return json(res,200,require('../studio/ops/studio-bins').capabilities());
      if(req.method==='GET' && url.pathname==='/api/work-versions/projects')return json(res,200,{projects:versions.listRegisteredProjects(),catalog:versions.studio.catalog.listProjects()});
      if(req.method==='POST' && url.pathname==='/api/work-versions/projects'){
        if(req.headers['x-agent-chat']!=='1')return json(res,403,{error:T('요청 헤더가 필요합니다')});
        const b=JSON.parse(await readBody(req)||'{}');
        if(b.op==='unregister')return json(res,200,versions.unregisterProject(String(b.projectId||'')));
        const reg=versions.registerProject(b);
        versions.studio.catalog.linkProject(reg.project_id,{name:reg.name,folder:reg.folder,materialsDir:reg.materials_dir,githubRepo:reg.github_repo,autoPush:reg.auto_push});
        return json(res,201,reg);
      }
      if(req.method==='POST' && url.pathname==='/api/work-versions/analyze'){
        if(req.headers['x-agent-chat']!=='1')return json(res,403,{error:T('요청 헤더가 필요합니다')});
        const b=JSON.parse(await readBody(req)||'{}');
        return json(res,200,versions.studio.catalog.analyzeProject(b.folder,b));
      }
      if(req.method==='GET' && url.pathname==='/api/work-versions/catalog'){
        const pid=url.searchParams.get('projectId')||'';
        return json(res,200,pid?(versions.studio.catalog.getCatalog(pid,url.searchParams.get('version')||null)||{project:null}):{projects:versions.studio.catalog.listProjects()});
      }
      if(url.pathname==='/api/work-versions/github-list'){
        if(req.method==='GET')return json(res,200,versions.studio.catalog.ensureGithubList({create:false}));
        if(req.method==='POST'){
          if(req.headers['x-agent-chat']!=='1')return json(res,403,{error:T('요청 헤더가 필요합니다')});
          const b=JSON.parse(await readBody(req)||'{}');
          if(b.op==='tag')return json(res,200,versions.studio.catalog.tagGithubRepo(b.repo,{listName:b.listName,topic:b.topic}));
          return json(res,200,versions.studio.catalog.ensureGithubList({listName:b.listName,create:true}));
        }
      }
      if(url.pathname==='/api/work-versions/doctor' && req.method==='GET'){
        const pid=url.searchParams.get('projectId')||'';
        const health=require('../studio/ops/studio-ops-health');
        if(pid)return json(res,200,await health.doctor(versions.studio,pid,{coordinator:cluster}));
        const all=versions.db.prepare('SELECT p FROM studio_projects').all();
        const reports=[];
        for(const row of all)reports.push(await health.doctor(versions.studio,row.p,{coordinator:cluster}));
        return json(res,200,{ok:reports.every(r=>r.ok),projects:reports});
      }
      if(url.pathname==='/api/work-versions/gc' && req.method==='POST'){
        if(req.headers['x-agent-chat']!=='1')return json(res,403,{error:T('요청 헤더가 필요합니다')});
        const b=JSON.parse(await readBody(req)||'{}');
        return json(res,200,require('../studio/ops/studio-ops-health').gc(versions.studio,{projectId:b.projectId,dryRun:b.dryRun!==false,olderThanHours:b.olderThanHours??24,vacuumOrphanBlobs:b.vacuumOrphanBlobs===true}));
      }
      const backupAdminOk = () => isLoopback(req) || (process.env.CLUSTER_ROLE === 'nas-coordinator' && process.env.WORK_ALLOW_REMOTE === '1' && authed(req));
      if(url.pathname==='/api/work-versions/backup/status' && req.method==='GET'){
        if(!backupAdminOk())return json(res,403,{error:T('백업 상태는 이 PC 또는 인증된 NAS 관리자 세션에서만 확인할 수 있습니다.')});
        return json(res,200,nasBackups.status());
      }
      if(url.pathname==='/api/work-versions/backup/config' && req.method==='POST'){
        if(!backupAdminOk())return json(res,403,{error:T('백업 설정은 이 PC 또는 인증된 NAS 관리자 세션에서만 변경할 수 있습니다.')});
        if(req.headers['x-agent-chat']!=='1')return json(res,403,{error:T('요청 헤더가 필요합니다')});
        const b=JSON.parse(await readBody(req)||'{}');
        const where = v => (v && typeof v === 'object') ? { enabled: v.enabled, directory: v.directory } : undefined;
        return json(res,200,nasBackups.reconfigure({
          local:where(b.local),
          extra:where(b.extra),
          retention:(b.retention && typeof b.retention === 'object') ? b.retention : undefined,
          directory:b.directory,
          encryptArchive:b.encryptArchive,
          backupPassphrase:b.backupPassphrase,
          clearPassphrase:b.clearPassphrase===true,
          nasUsername:b.nasUsername,
          nasPassword:b.nasPassword,
          clearNasPassword:b.clearNasPassword===true,
          enabled:b.enabled
        }));
      }
      if(url.pathname==='/api/work-versions/backup/run-now' && req.method==='POST'){
        if(!backupAdminOk())return json(res,403,{error:T('백업 실행은 이 PC 또는 인증된 NAS 관리자 세션에서만 가능합니다.')});
        if(req.headers['x-agent-chat']!=='1')return json(res,403,{error:T('요청 헤더가 필요합니다')});
        const release=holdWork(T('즉시 백업·검증 진행 중'));
        try { return json(res,200,await nasBackups.runNow('manual')); }
        finally { release(); }
      }
      if(url.pathname==='/api/work-versions/vault/status' && req.method==='GET'){
        if(!backupAdminOk())return json(res,403,{error:T('금고 상태는 이 PC 또는 인증된 NAS 관리자 세션에서만 확인할 수 있습니다.')});
        return json(res,200,require('../auth/secret-vault').vaultStatus(versions.state));
      }
      if(url.pathname==='/api/work-versions/autopush/status' && req.method==='GET'){
        return json(res,200,versions.studio.catalog.autoPushStatus(versions,url.searchParams.get('projectId')||null));
      }
      if(url.pathname==='/api/work-versions/backup' && req.method==='POST'){
        if(!backupAdminOk())return json(res,403,{error:T('백업 관리는 이 PC 또는 인증된 NAS 관리자 세션에서만 가능합니다.')});
        if(req.headers['x-agent-chat']!=='1')return json(res,403,{error:T('요청 헤더가 필요합니다')});
        const b=JSON.parse(await readBody(req)||'{}');
        const bk=require('../backup/backup-state');
        if(!['create','verify','restore'].includes(b.op))return json(res,400,{error:T('백업 작업을 지정하세요.')});
        const release=holdWork(T('백업·복원 진행 중'));
        try {
          const args={stateDir:versions.state,areaDir:versions.area,libraryDir:versions.library,outputFile:b.outputFile,passphrase:b.passphrase,encryptArchive:b.encryptArchive,backupFile:b.backupFile,restoreDir:b.restoreDir};
          return json(res,200,await bk.runBackupJob(b.op,args));
        } finally {release();}
      }
      if(url.pathname.startsWith('/api/work-versions/context')){
        const sub=url.pathname.slice('/api/work-versions/context'.length);
        if(req.method==='GET' && (sub===''||sub==='/search')){
          return json(res,200,{results:versions.contextIndex.search({
            projectId:url.searchParams.get('projectId')||null,
            convRoot:url.searchParams.get('convRoot')||null,
            scope:url.searchParams.get('scope')||(url.searchParams.get('tipRevId')?'branch':'project'),
            taskId:url.searchParams.get('taskId')||null,
            tipRevId:url.searchParams.get('tipRevId')||null,
            query:url.searchParams.get('q')||'',
            label:url.searchParams.get('label')||'',
            file:url.searchParams.get('file')||'',
            revId:url.searchParams.get('revId')||'',
            pinnedOnly:url.searchParams.get('pinned')==='1',
            limit:Number(url.searchParams.get('limit')||25)
          })});
        }
        if(req.method==='GET' && sub==='/entry'){
          return json(res,200,versions.contextIndex.getEntry(url.searchParams.get('id')||'',{window:Number(url.searchParams.get('window')||0)}));
        }
        if(req.method==='GET' && sub==='/trace'){
          return json(res,200,versions.contextIndex.traceFor({
            projectId:url.searchParams.get('projectId')||'',
            revId:url.searchParams.get('revId')||null,
            file:url.searchParams.get('file')||null,
            taskId:url.searchParams.get('taskId')||null,
            tipRevId:url.searchParams.get('tipRevId')||null,
            scope:url.searchParams.get('scope')||null
          }));
        }
        if(req.method==='GET' && sub==='/stats'){
          return json(res,200,versions.contextIndex.stats(url.searchParams.get('projectId')||null));
        }
        if(req.method==='POST'){
          if(req.headers['x-agent-chat']!=='1')return json(res,403,{error:T('요청 헤더가 필요합니다')});
          const b=JSON.parse(await readBody(req)||'{}');
          if(sub==='/pin')return json(res,200,versions.contextIndex.pinEntry(String(b.entryUid||''),{pinned:b.pinned!==false,label:b.label||null,reason:b.reason||'',source:'user'}));
          if(sub==='/supersede')return json(res,200,versions.contextIndex.supersede(String(b.oldUid||''),String(b.newUid||'')));
          if(sub==='/compaction')return json(res,200,versions.contextIndex.markCompaction({projectId:b.projectId||'__global__',convRoot:b.convRoot||null,sessionId:b.sessionId||null,agent:b.agent||null,reason:b.reason||'manual'}));
        }
      }
      const m=url.pathname.match(/^\/api\/work-versions\/([a-f0-9-]{36})(?:\/(file|diff|fork|material|definitions|studio))?$/);
      if(!m)return json(res,404,{error:T('작업 버전 경로 오류')});
      if(req.method==='POST' && req.headers['x-agent-chat']!=='1')return json(res,403,{error:T('요청 헤더가 필요합니다')});
      if(m[2]==='studio' && ['GET','POST'].includes(req.method)){
        const input=req.method==='POST'?JSON.parse(await readBody(req)):{op:'status',task:url.searchParams.get('task'),offset:url.searchParams.get('offset')};
        const run=versions.record(m[1]);
        const waitJobDone = (jobId, timeoutMs = 180000) => new Promise((resolve, reject) => {
          const end = Date.now() + timeoutMs;
          const tick = () => {
            const j = jobs.get(jobId);
            if (!j) return reject(Error('작업을 찾을 수 없습니다'));
            if (j.status === 'done') return resolve({ ok: !!j.ok, answer: j.text_out || '', error: j.error || null, jobId });
            if (Date.now() > end) return reject(Error('턴 대기 시간 초과'));
            setTimeout(tick, 120);
          };
          tick();
        });
        if(['route-preview','route-turn'].includes(input.op)){
          const s=versions.studio,parent=s.task(run.project,input.task);s.fresh(parent,input.expected);
          const id='j'+(++jobSeq)+'-'+Date.now().toString(36);
          const route=require('../studio/core/studio-routing').route(s,parent,input.request,parent.id+'|'+parent.tip+'|'+input.request);
          if(input.expectedDefinition && input.expectedDefinition!==route.assignment.id)throw Error('미리보기 이후 배포가 바뀌었습니다.');
          if(input.op==='route-preview')return json(res,200,{agent:route.agent,steps:route.steps,definition:route.assignment.id,channel:route.assignment.channel});
          const created=await require('../studio/core/studio-operations').dispatch(s,run,{op:'fork',owner:route.agent,title:'워크플로 · '+route.steps.at(-1),revision:parent.tip,parent:['open','split'].includes(parent.state)?parent.id:null});
          const checkout=s.v.tx(()=>s.checkout(created));
          const job={id,agent:route.agent,text:input.request,cwd:checkout.folder,mode:route.mode,model:'',effort:'',attachments:[],resumeId:null,fork:false,status:'new',createdAt:new Date().toISOString(),studioRoute:route};
          enqueue(job);return json(res,202,{jobId:id,task:created.id,agent:route.agent,steps:route.steps,definition:route.assignment.id});
        }
        if(input.op==='workflow-run'){
          const s=versions.studio,wf=require('../studio/ops/studio-workflow');
          const t=s.task(run.project,input.task);
          const draftId = input.draft || s.db.prepare('SELECT draft FROM studio_trials WHERE task=?').get(t.id)?.draft || s.config.channel(run.project).stable;
          const spec = input.spec || (draftId ? s.config.draft(run.project, draftId).spec : {});
          const graph = input.graph || spec.workflowGraph || spec.routing;
          if(!graph)throw Error('실행할 워크플로 그래프(workflowGraph 또는 routing)가 없습니다.');
          const out = await wf.runWorkflow(s, {
            projectId: run.project, task: t, graph, request: input.request || '', spec,
            execAgent: async ({ nodeId, node, prompt, task: curT, currentTaskId, currentTip, useCluster }) => {
              if (input.dryRun === true) {
                return { ok: true, answer: `[dry-run:${node.agent}:${nodeId}] ${prompt.slice(0, 160)}`, worker: 'dry-run' };
              }
              const sourceTaskId = currentTaskId || curT.id;
              const sourceTip = currentTip || s.task(run.project, sourceTaskId).tip;
              const sub = await require('../studio/core/studio-operations').dispatch(s, run, { op: 'fork', owner: node.agent, title: 'DAG · ' + nodeId, revision: sourceTip, parent: sourceTaskId });
              const shouldUseCluster = (useCluster || process.env.CLUSTER_ROLE === 'nas-coordinator') && cluster.onlineWorkers().length > 0;
              if (shouldUseCluster) {
                const gitBridge = require('../studio/vcs/studio-git');
                // Serialize parallel git.publish calls on the same project
                for (let tries = 0; tries < 40 && s.git.busy.has(run.project); tries++) await new Promise(r => setTimeout(r, 100));
                await s.git.publish(run.project, false);
                const reqHostBase = req.headers.host ? ((isHttps(req) ? 'https://' : 'http://') + req.headers.host) : ('http://127.0.0.1:' + PORT);
                const advBase = (process.env.CLUSTER_ADVERTISE_URL || reqHostBase).replace(/\/+$/, '');
                const repoUrl = advBase + '/work-git/' + path.basename(gitBridge.dir(s, run.project));
                const pushBranch = 'wf-' + nodeId.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 36) + '-' + Date.now().toString(36);
                const ct = cluster.enqueueTask({
                  kind: 'agent',
                  label: 'wf:' + nodeId,
                  projectId: run.project,
                  repoUrl,
                  requireAgent: node.agent,
                  payload: { agent: node.agent, prompt, mode: node.mode || 'safe', branch: 'tasks/' + sub.id, pushBranch }
                });
                const done = await cluster.waitTask(ct.taskId, 300000);
                if (done.status === 'done' && done.result?.pushedBranch) {
                  try { s.v.tx(() => s.git.inbox(s.task(run.project, sub.id), done.result.pushedBranch)); } catch {}
                }
                const afterTip = s.task(run.project, sub.id).tip;
                const before = s.rev(run.project, sourceTip).tree.files;
                const after = s.rev(run.project, afterTip).tree.files;
                const changedFiles = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(key => before[key] !== after[key]);
                return {
                  ok: done.status === 'done',
                  answer: done.result?.answer || done.result?.stdout || '',
                  error: done.error,
                  worker: done.assignedHost || done.assignedTo,
                  taskId: sub.id,
                  tip: afterTip,
                  changedFiles: changedFiles.length ? changedFiles : (done.result?.changedFiles || [])
                };
              }
              const checkout = s.v.tx(() => s.checkout(sub));
              const id = 'j' + (++jobSeq) + '-' + Date.now().toString(36);
              const job = { id, agent: node.agent, text: prompt, cwd: checkout.folder, mode: node.mode || 'safe', model: '', effort: '', attachments: [], resumeId: null, fork: false, status: 'new', createdAt: new Date().toISOString() };
              enqueue(job);
              const result = await waitJobDone(id, 180000);
              const afterTip = s.task(run.project, sub.id).tip;
              const before = s.rev(run.project, sourceTip).tree.files;
              const after = s.rev(run.project, afterTip).tree.files;
              const changedFiles = [...new Set([...Object.keys(before),...Object.keys(after)])].filter(key=>before[key]!==after[key]);
              return {...result, taskId: sub.id, tip: afterTip, changedFiles};
            }
          });
          return json(res, 200, out);
        }
        if(input.op==='evaluate-sandbox'){
          const s=versions.studio,wf=require('../studio/ops/studio-workflow');
          const isDryRun = input.dryRun === true && input.live !== true;
          const out = await wf.runSandboxEvaluation(s, {
            projectId: run.project, draftId: input.draft, seedRecord: run, dryRun: isDryRun,
            execCase: async ({ request, agent, task: forkTask }) => {
              const checkout = s.v.tx(() => s.checkout(forkTask));
              const id = 'j' + (++jobSeq) + '-' + Date.now().toString(36);
              const job = { id, agent, text: request, cwd: checkout.folder, mode: 'safe', model: '', effort: '', attachments: [], resumeId: null, fork: false, status: 'new', createdAt: new Date().toISOString() };
              enqueue(job);
              const r = await waitJobDone(id, 180000);
              const changed = require('../versions/work-diff').changedFiles(s.rev(run.project, forkTask.base).tree.files, s.rev(run.project, s.task(run.project, forkTask.id).tip).tree.files).map(c => c.file);
              return { ...r, changedFiles: changed };
            }
          });
          return json(res, 200, out);
        }
        const result=await require('../studio/core/studio-operations').dispatch(versions.studio,run,input);
        if(input.op==='git-export')result.httpRepository='http://127.0.0.1:'+PORT+'/work-git/'+path.basename(require('../studio/vcs/studio-git').dir(versions.studio,run.project));
        return json(res,200,result??{ok:true});
      }
      if(req.method==='GET' && m[2]==='definitions')return json(res,200,versions.definition(m[1]));
      if(req.method==='POST' && m[2]==='definitions')return json(res,201,versions.saveDefinition(m[1],JSON.parse(await readBody(req))));
      if(req.method==='GET' && !m[2])return json(res,200,versions.record(m[1]));
      if(req.method==='GET' && m[2]==='material')return json(res,200,versions.material(m[1],url.searchParams.get('id')));
      if(req.method==='GET' && m[2]==='diff')return json(res,200,await versions.compareFiles(m[1],url.searchParams));
      if(req.method==='GET' && m[2]==='file')return json(res,200,versions.file(m[1],url.searchParams.get('path')));
      if(req.method==='POST' && m[2]==='fork'){
        const body=JSON.parse(await readBody(req));return json(res,201,versions.fork(m[1],body.point,body.definition));
      }
      return json(res,405,{error:T('지원하지 않는 요청')});
    }catch(e){return json(res,400,{error:e.message});}
  }
  if (url.pathname === '/api/entries') {
    refresh();
    const since = url.searchParams.get('since') || '';
    const session = url.searchParams.get('session') || '';
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 400, 1), 5000);
    let list;
    if (session) {
      const m = membersOf(rootOf(session)); list = cache.entries.filter(e => m.has(e.session_id) && (!since || String(e.ts) > since));
      if(url.searchParams.get('history')!=='1')list=list.slice(-limit);
    }
    else list = since ? cache.entries.filter(e => String(e.ts) > since) : cache.entries.slice(-limit);
    return json(res, 200, { now: new Date().toISOString(), total: cache.entries.length, logSize: cache.cur.size, error: cache.error, build: pageBuild(), entries: list });
  }
  if (url.pathname === '/api/deleted') { const id = String(url.searchParams.get('session') || ''); return json(res, 200, { session: id, deleted: (id && Object.prototype.hasOwnProperty.call(sessions.deleted, id) && sessions.deleted[id]) || null }); } // /versions: the conversation that made a version may be gone
  if (url.pathname === '/api/sessions') return json(res, 200, { now: new Date().toISOString(), sessions: conversationList(url.searchParams.get('imports') === '1',url.searchParams.get('history')==='1'?Infinity:200) });
  if (req.method === 'GET' && url.pathname === '/api/child-session-log') {
    const id = url.searchParams.get('session'), root = url.searchParams.get('root');
    const sub = claudeSubFiles.child(id); // a Claude subagent the helper list found (never a path from the client)
    if (sub) {
      if (rootOf(sub.session) !== root) return json(res, 404, {error:T('보조 세션을 찾을 수 없습니다.')});
      try { return json(res, 200, await claudeSubFiles.page(sub, Number(url.searchParams.get('cursor') || 0), { stepOf: claudeStepOf, T, modelName: claudeModelName })); }
      catch (e) { return json(res, e instanceof RangeError ? 400 : 404, {error:T('작업 로그를 읽을 수 없습니다.')}); }
    }
    // Only resolve server-indexed child IDs. Never take a filesystem path from a client.
    const child = codexChildren.children.get(id), lineage = child && codexChildren.lineage(id);
    if (!lineage || rootOf(lineage.ancestor) !== root) return json(res, 404, {error:T('보조 세션을 찾을 수 없습니다.')});
    try { return json(res, 200, await readWorkPage(child, Number(url.searchParams.get('cursor') || 0))); }
    catch (e) { return json(res, e instanceof RangeError ? 400 : 404, {error:T('작업 로그를 읽을 수 없습니다.')}); }
  }
  if (req.method === 'GET' && url.pathname === '/api/turns') { // the version records of past turns, for the page and for tests (the models use turn_context)
    const p = Object.fromEntries(url.searchParams);
    try { return json(res, 200, turnQuery(p, { conv: p.conv ? rootOf(String(p.conv)) : '', cwd: p.cwd || '', project: p.project !== undefined ? (p.project || null) : undefined })); } catch (e) { return json(res, 400, { error: e.message }); }
  }
  if (url.pathname === '/api/usage') return json(res, 200, usageReport(Number(url.searchParams.get('days')) || 7));
  if (req.method === 'GET' && url.pathname === '/api/context-usage') { const q = String(url.searchParams.get('root') || ''); return json(res, 200, ctxView(q ? rootOf(q) : '')); }
  if (url.pathname === '/api/snapshots') {
    const sid = url.searchParams.get('session') || ''; const cwd = url.searchParams.get('cwd') || ''; const before = url.searchParams.get('before') || '';
    const root = sid ? rootOf(sid) : '';
    const members = sid ? membersOf(root) : new Set(); if (sid) { const conv = findConversation(root); if (conv) for (const m of conv.members) members.add(m); }
    const mine = s => (s.sessionId && members.has(s.sessionId)) || (root && s.root === root) || (cwd && (norm(s.cwd) === norm(cwd) || norm(s.repo) === norm(cwd) || norm(cwd).startsWith(norm(s.repo) + '/')));
    const list = snapshots.filter(mine).sort((a, b) => String(b.ts).localeCompare(String(a.ts)));
    let match = null;
    if (before) match = list.find(s => s.kind === 'turn' && String(s.ts) <= before && ((s.sessionId && members.has(s.sessionId)) || (root && s.root === root)) && (new Date(before) - new Date(s.ts)) < 3 * 3600 * 1000) || null;
    const isGit = cwd && fs.existsSync(cwd) ? (await git(['rev-parse', '--is-inside-work-tree'], { cwd })).code === 0 : false;
    return json(res, 200, { snapshots: list.slice(0, 100), match, git: isGit, settings: sessions.settings, snapshotsOn: snapshotsOn() }); // the box shows what really happens before a turn
  }
  if (req.method === 'GET' && url.pathname === '/api/instructions') {
    const cwd = String(url.searchParams.get('cwd') || '');
    const s = sessions.settings.instructions || {};
    return json(res, 200, { global: s.global || null, folder: cwd ? ((s.folders || {})[norm(cwd)] || null) : null,
      folders: Object.entries(s.folders || {}).map(([k, v]) => ({ key: k, cwd: v.cwd || k, text: v.text, on: v.on !== false, apply: v.apply || 'both' })),
      effective: cwd ? Object.fromEntries(AGENTS.map(a => [a, instructionsFor(cwd, a)])) : null });
  }
  if (url.pathname === '/api/meta') {
    refresh();
    return json(res, 200, { log: LOG, logSize: cache.cur.size, archives: cache.archives.size, total: cache.entries.length, host: os.hostname(), lang: { current: i18n.current(), chosen: i18n.chosen(), system: i18n.systemLang() }, defaultCwd: defaultCwd(), folders: folderList(), sessions: sessions.byFolder,
      running: Object.fromEntries(AGENTS.map(a => [a, [...running[a]].map(j => j.id)])), queued: Object.fromEntries(AGENTS.map(a => [a, queues[a].length])), busy: busyReason(), bins: { claude: CLAUDE_BIN, codex: CODEX_BIN, antigravity: AGY_BIN },
      models: { claude: claudeModelList(), claudeEfforts: CLAUDE_EFFORTS, codex: effectiveCodexModels(), codexLevels: codexLevelUnion(), antigravity: effectiveAgyModels() }, claudeCli: claudeCliState(), agy: hasAgentAvailable('antigravity'),
      lan: LAN, proxy: TRUST_PROXY, tunnel: TUNNEL_PORT, local: isLoopback(req), token: !HASH_AUTH && isLoopback(req) && (LAN || TRUST_PROXY || TUNNEL_PORT) ? TOKEN : undefined, logins: Object.keys(logins).length,
      authMode: HASH_AUTH ? 'hash' : 'token', hasRecovery: HASH_AUTH ? loginAuth.authStatus(STATE_DIR).hasRecovery : false, authUpdatedAt: HASH_AUTH ? loginAuth.authStatus(STATE_DIR).updatedAt : null,
      addresses: LAN ? lanAddresses().map(a => `http://${a.address}:${PORT}`) : [], tokenFile: HASH_AUTH ? '' : TOKEN_FILE, settings: sessions.settings, summaries: sessions.summaries, autoNamed: sessions.autoNamed, reviewDefault: reviewDefault(),
      turnTimeoutMin: Math.round(turnTimeoutMs() / 60000), // in effect now (⚙, or the environment's starting value)
      terminal: terminals.info(req), // the side pane's terminals: on, how, whether this window may type
      browser: browserPane.meta(req) });
  }
  if (req.method === 'POST' && url.pathname === '/api/logout') {
    const sid = cookies(req).agentchat; if (sid && logins[sid]) { delete logins[sid]; saveLogins(); }
    res.writeHead(200, { 'Set-Cookie': 'agentchat=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0', 'Content-Type': 'application/json' }); return res.end('{"ok":true}');
  }
  if (req.method === 'POST' && url.pathname === '/api/restart') {
    if (!isLoopback(req)) return json(res, 403, { error: T('이 PC의 창에서만 할 수 있습니다') });
    let rb = {}; try { rb = JSON.parse(await readBody(req) || '{}'); } catch (e) { /* no body */ }
    // From here to the answer nothing is awaited, so no turn can start between the check and the exit being set up.
    const busy = busyReason(); if (busy) return json(res, 409, { error: busy });
    const blocker = restartBlocker(); // {"force":true} overrides only the missing loop, never a file that does not parse and never work under way
    if (blocker && !(rb.force === true && blocker.forceable)) return json(res, 409, { error: blocker.error });
    restarting = true;
    json(res, 200, { ok: true, note: blocker ? T('서버를 끕니다. 자동 실행 루프가 없으므로 직접 다시 켜야 합니다.') : T('서버를 끕니다. 자동 실행 루프가 몇 초 안에 새 코드로 다시 띄웁니다.') });
    console.log('페이지에서 다시 시작을 요청해 서버를 끕니다');
    setTimeout(() => process.exit(0), 500);
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/token/rotate') {
    if (!isLoopback(req)) return json(res, 403, { error: T('이 PC의 창에서만 바꿀 수 있습니다') });
    const t = rotateToken(); console.log('접속 비밀번호를 새로 만들었습니다(기존 로그인 모두 해제)');
    return json(res, 200, { ok: true, token: t });
  }
  if (url.pathname === '/api/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write(': connected\n\n');
    clients.add(res);
    for (const a of AGENTS) {
      for (const j of running[a]) res.write(`event: job.start\ndata: ${JSON.stringify({ jobId: j.id, agent: j.agent, group: j.sendGroup || null, cwd: j.cwd, mode: j.mode, model: j.model || '', effort: j.effort || '', resumeId: j.resumeId, root: jobRoot(j) || null, sessionId: j.sessionId || null, fork: !!j.fork, forkFrom: j.forkFrom || null, cross: !!j.crossFrom, instr: !!j.instr, text: j.text, startedAt: j.startedAt, replay: true, textSoFar: (j.steps && j.steps.length ? (j.sayBuf || '') : (j.text_out || '')), steps: j.steps || [] })}\n\n`);
      for (const j of queues[a]) res.write(`event: job.queued\ndata: ${JSON.stringify({ jobId: j.id, agent: j.agent, group: j.sendGroup || null, position: queues[a].indexOf(j) + 1, reason: blockedBy(j) || j.queuedWhy || null, cwd: j.cwd, text: j.text, root: jobRoot(j) || null, model: j.model || '', effort: j.effort || '' })}\n\n`);
    }
    const active = AGENTS.flatMap(agent => [...running[agent], ...queues[agent]].map(job => job.id));
    res.write('event: jobs.snapshot\ndata: ' + JSON.stringify({active}) + '\n\n');
    for (const a of approvals.values()) res.write(`event: approval.ask\ndata: ${JSON.stringify(approvalView(a))}\n\n`);
    req.on('close', () => clients.delete(res));
    return;
  }
  if (url.pathname === '/api/approval/list') return json(res, 200, { pending: [...approvals.values()].map(approvalView) });
  if (fileView.handle(req, res, url)) return; // GET /api/file, /api/file/raw: one file for the side pane, never a folder listing
  if (await terminals.handle(req, res, url)) return; // /api/terms, /api/term[/…]: the side pane's terminals; typing only from this PC unless ⚙ allows it
  if (await browserPane.handle(req, res, url)) return; // /api/browser/*: the side pane's browser tabs (picture, input, addresses)
  if (url.pathname === '/api/files') {
    const sid = url.searchParams.get('session') || '';
    const ids = new Set([sid]); for (const m of membersOf(rootOf(sid))) ids.add(m);
    return json(res, 200, { records: turnFilesFor(ids) });
  }
  if (url.pathname === '/api/steps') { // the step lists of the finished turns of one conversation (turns sent from this window only)
    const sid = url.searchParams.get('session') || '';
    const ids = new Set([sid]); for (const m of membersOf(rootOf(sid))) ids.add(m);
    const view = url.searchParams.get('view');
    // the whole view: the stopped and failed turns of every session it shows (sessions=a,b,…, finished at or after since), in one answer
    // instead of one request per conversation
    if (view === 'ended') {
      const since = String(url.searchParams.get('since') || '');
      const list = [...new Set(String(url.searchParams.get('sessions') || '').split(',').map(s => s.trim()).filter(Boolean))].slice(0, 300);
      const records = [];
      for (const id of list) for (const r of turnStepStore.read(id)) {
        if (r.ok !== false || !r.jobId || (since && String(r.ts || '') < since) || isDeleted(r.session_id, r.ts)) continue;
        records.push({ session_id: r.session_id, ts: r.ts, jobId: r.jobId, tail: r.tail, ms: r.ms, stepCount: Array.isArray(r.steps) ? r.steps.filter(s => s && !s.parent).length : 0 /* the turn's own steps; a subagent's are inside its row */, ...endedFields(r) });
      }
      return json(res, 200, { records });
    }
    if (view === 'turn') {
      const ts = url.searchParams.get('ts');
      const job = url.searchParams.get('job') || '';
      const record = ts && sid && turnStepStore.read(sid).find(r => r.session_id === sid && r.ts === ts && String(r.jobId || '') === job);
      return record ? json(res, 200, { steps: record.steps || [] }) : json(res, 404, { error: T('작업 과정 기록을 찾을 수 없습니다.') });
    }
    if(sid && url.searchParams.get('history')==='1' && versions && workRemoteOk()){
      const belongs=r=>ids.has(r.session_id || r.root);
      const records=new Map();
      for(const r of usageLog)if(r.jobId && belongs(r))records.set(r.jobId,{jobId:r.jobId,agent:r.agent,session_id:r.session_id||r.root,started:Number.isFinite(r.ms)&&Number.isFinite(Date.parse(r.ts))?new Date(Date.parse(r.ts)-r.ms).toISOString():null,ts:r.ts,finishedAt:r.ts,ok:r.ok,steps:[]});
      for(const r of turnStepsFor(ids).filter(belongs))records.set(r.jobId||r,{...r,finishedAt:r.ts});
      for(const r of versions.conversationRuns([...ids])){
        const key=r.jobId||r.version;
        const prev=records.get(key);
        const status=r.ok==null?(versions.active.has(r.version)?'실행 중':'종료 기록 없음'):(r.ok?'성공':'실패·중단');
        const entry={version:r.version,project:r.project,projectName:r.projectName,folder:r.folder,registered:!!r.registered,captureMode:r.captureMode||'full',changedFiles:r.changedFiles,completeDiff:r.completeDiff};
        const prevVersions=Array.isArray(prev?.versions)?prev.versions:(prev?.version&&prev.version!==r.version?[{version:prev.version,project:prev.project,projectName:prev.projectName,folder:prev.folder,registered:!!prev.registered,captureMode:prev.captureMode||'full',changedFiles:prev.changedFiles,completeDiff:prev.completeDiff}]:[]);
        const nextVersions=prevVersions.some(v=>v.version===r.version)?prevVersions:[...prevVersions,entry];
        const mergedFiles=nextVersions.every(v=>Array.isArray(v.changedFiles))?[...new Set(nextVersions.flatMap(v=>nextVersions.length>1?v.changedFiles.map(f=>(v.projectName||v.project)+'/'+f):v.changedFiles))]:r.changedFiles;
        records.set(key,{...prev,...r,status,versions:nextVersions,changedFiles:mergedFiles,completeDiff:nextVersions.every(v=>v.completeDiff)?1:0});
      }
      for(const j of jobs.values())if(j.status!=='done' && (ids.has(j.sessionId || jobRoot(j)))){
        records.set(j.id,{...records.get(j.id),jobId:j.id,agent:j.agent,ts:j.startedAt||j.createdAt,request:j.text,
          status:j.status==='queued'?'대기 중':'실행 중',session_id:j.sessionId||jobRoot(j),steps:j.steps||[],version:j.version,journal:j.fileJournal?.id});
      }
      return json(res,200,{records:[...records.values()].filter(r=>!isDeleted(r.session_id,r.ts)),fileEdits:fileJournal?fileJournal.conversationEdits([...ids]):[]});
    }
    const stepRecs = turnStepsFor(ids);
    if (sid && versions) {
      try {
        const byJob = new Map();
        const runs = versions.conversationRuns([...ids]);
        for (const r of runs) {
          if (!Array.isArray(r.changedFiles) || !r.changedFiles.length) continue;
          const k = r.jobId || r.version;
          const arr = byJob.get(k) || [];
          if (!arr.some(v => v.version === r.version)) arr.push({ version: r.version, project: r.project, projectName: r.projectName || path.basename(r.folder || '') || r.project, folder: r.folder, changedFiles: r.changedFiles, ts: r.ts, session_id: r.session_id, agent: r.agent });
          byJob.set(k, arr);
        }
        const attached = new Set();
        for (const sr of stepRecs) {
          if (sr.jobId && byJob.has(sr.jobId)) { sr.versions = byJob.get(sr.jobId); attached.add(sr.jobId); }
        }
        for (const [k, arr] of byJob.entries()) {
          if (attached.has(k)) continue;
          stepRecs.push({ jobId: k, agent: arr[0].agent, session_id: arr[0].session_id || sid, ts: arr[0].ts, steps: [], versions: arr });
        }
      } catch {}
    }
    if (view === 'summary') {
      return json(res, 200, { records: stepRecs.map(r => ({
        session_id: r.session_id, ts: r.ts, jobId: r.jobId, tail: r.tail, ms: r.ms,
        stepCount: Array.isArray(r.steps) ? r.steps.filter(s => s && !s.parent).length : 0 /* the turn's own steps; a subagent's are inside its row */, versions: r.versions,
        ...endedFields(r) // a turn that was stopped or failed: what its card shows after a reload
      })) });
    }
    return json(res, 200, { records: stepRecs });
  }
  if (url.pathname === '/api/diff') {
    const cwd = String(url.searchParams.get('cwd') || '');
    const file = String(url.searchParams.get('file') || '');
    const verId = String(url.searchParams.get('version') || '');
    const relParam = String(url.searchParams.get('rel') || '');
    const sidParam = String(url.searchParams.get('session') || '');
    if (versions && (verId || (file && sidParam))) {
      const tryVersionDiff = async (runId, targetRel) => {
        const rec = versions.record(runId);
        let rel = targetRel;
        if (!rel && file && rec.folder) {
          const abs = path.resolve(cwd || rec.folder, file);
          const candidate = path.relative(rec.folder, abs).split(path.sep).join('/');
          if (candidate && !candidate.startsWith('..') && !path.isAbsolute(candidate)) rel = candidate;
          else rel = file.replace(/\\/g, '/');
        }
        if (!rel) return null;
        const d = await versions.compareFiles(runId, new URLSearchParams({ view: 'patch', path: rel }));
        const reg = versions.getRegisteredProject(rec.project);
        const projLabel = reg?.name || path.basename(rec.folder || '') || rec.project;
        if (d.reason === 'binary') return { error: T`바이너리 파일입니다 (${d.after?.bytes ?? d.before?.bytes ?? 0} B)`, note: T`자체 작업 버전 · ${projLabel}`, version: runId, file: rel };
        if (d.reason === 'large') return { error: T('128 KiB 이상 큰 파일은 작업 기록(/versions) 화면에서 확인하세요'), note: T`자체 작업 버전 · ${projLabel}`, version: runId, file: rel };
        if (d.reason === 'skipped') return { error: T('제외된 경로의 파일입니다'), note: T`자체 작업 버전 · ${projLabel}`, version: runId, file: rel };
        if (d.patch) return { diff: d.patch, note: T`자체 작업 버전 · ${projLabel}`, version: runId, file: rel };
        if (d.change === 'added') return { newFile: true, content: '', note: T`새 빈 파일 · ${projLabel}`, version: runId, file: rel };
        return { error: T('변경된 줄이 없습니다'), note: T`자체 작업 버전 · ${projLabel}`, version: runId, file: rel };
      };
      try {
        if (verId) {
          const out = await tryVersionDiff(verId, relParam);
          if (out) return json(res, 200, out);
        } else if (sidParam && file) {
          const ids = new Set([sidParam]); for (const m of membersOf(rootOf(sidParam))) ids.add(m);
          const runs = versions.conversationRuns([...ids]).reverse();
          const abs = path.resolve(cwd || '', file);
          for (const r of runs) {
            if (!r.folder || !Array.isArray(r.changedFiles) || !r.changedFiles.length) continue;
            const rel = path.relative(r.folder, abs).split(path.sep).join('/');
            if (r.changedFiles.includes(rel)) {
              const out = await tryVersionDiff(r.version, rel);
              if (out) return json(res, 200, out);
            }
          }
        }
      } catch {}
    }
    if (!file) return json(res, 400, { error: 'cwd/file required' });
    return json(res, 200, await gitDiff(cwd ? path.resolve(cwd) : path.dirname(path.resolve(file)), path.resolve(cwd || '', file)));
  }
  if (req.method === 'POST' && req.headers['x-agent-chat'] !== '1') { res.writeHead(403); return res.end('missing header'); }
  if (HASH_AUTH && req.method === 'POST' && url.pathname === '/api/auth/change-password') {
    let b; try { b = JSON.parse(await readBody(req, 10000) || '{}'); } catch (e) { b = {}; }
    if (!loginAuth.verifyPassword(STATE_DIR, b.currentPassword)) {
      return json(res, 403, { error: T('현재 비밀번호가 맞지 않습니다.') });
    }
    try {
      const r = loginAuth.setPassword(STATE_DIR, b.newPassword, { scrubLegacyVault: true });
      authHashMtime = loginAuth.authMtime(STATE_DIR);
      const curSid = cookies(req).agentchat;
      const keep = curSid && logins[curSid] ? { [curSid]: logins[curSid] } : {};
      logins = keep; saveLogins();
      console.log('웹 화면에서 접속 비밀번호가 변경되었습니다(다른 기기 모두 로그아웃)');
      return json(res, 200, { ok: true, updatedAt: r.updatedAt, logins: Object.keys(logins).length });
    } catch (e) {
      return json(res, 400, { error: e.message });
    }
  }
  if (HASH_AUTH && req.method === 'POST' && url.pathname === '/api/auth/recovery-code') {
    let b; try { b = JSON.parse(await readBody(req, 10000) || '{}'); } catch (e) { b = {}; }
    if (!loginAuth.verifyPassword(STATE_DIR, b.currentPassword)) {
      return json(res, 403, { error: T('현재 비밀번호가 맞지 않습니다.') });
    }
    try {
      const r = loginAuth.rotateRecoveryCode(STATE_DIR);
      authHashMtime = loginAuth.authMtime(STATE_DIR);
      console.log('웹 화면에서 새 1회용 복구 코드가 발급되었습니다');
      return json(res, 200, { ok: true, recoveryCode: r.recoveryCode, createdAt: r.createdAt });
    } catch (e) {
      return json(res, 400, { error: e.message });
    }
  }
  if (HASH_AUTH && req.method === 'POST' && url.pathname === '/api/auth/logout-all') {
    const curSid = cookies(req).agentchat;
    logins = curSid && logins[curSid] ? { [curSid]: logins[curSid] } : {};
    saveLogins();
    return json(res, 200, { ok: true, logins: Object.keys(logins).length });
  }
  if (req.method === 'POST' && url.pathname === '/api/approval/ask') {
    let b; try { b = JSON.parse(await readBody(req) || '{}'); } catch (e) { return json(res, 400, { behavior: 'deny', message: 'bad json' }); }
    const job = jobs.get(String(b.jobId || ''));
    const tool = String(b.tool_name || '도구');
    // only a running turn's own helper, with that turn's key, may ask: anything else is refused and never becomes a card
    if (!job || job.status !== 'running' || !keyOk(req, job)) return json(res, 200, { behavior: 'deny', message: '실행 중인 턴의 요청이 아니어서 거부했습니다' });
    const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
    // read-only and plan turns: a change, a command or leaving plan mode is refused at once, not asked
    if ((job.mode === 'readonly' || job.mode === 'plan') && (EDIT_TOOLS.has(tool) || tool === 'Bash' || tool === 'PowerShell' || tool === 'ExitPlanMode')) {
      broadcast('job.tool', { jobId: job.id, name: tool, detail: T('{0} (읽기 전용이라 거부)', approvalSummary(tool, b.input, 300)) });
      return json(res, 200, { behavior: 'deny', message: tool === 'ExitPlanMode' ? '이 턴은 계획만 세우는 턴이다. 실행하지 말고 계획을 답으로 보고하라.' : '이 턴은 읽기 전용(읽기만/계획만)이라 파일을 바꾸거나 명령을 실행할 수 없다. 할 수 없는 부분은 그대로 보고하라.' });
    }
    if ((job.mode === 'safe' || job.mode === 'auto') && EDIT_TOOLS.has(tool)) { broadcast('job.tool', { jobId: job.id, name: tool, detail: T('{0} (편집 자동 허용)', approvalSummary(tool, b.input, 300)) }); return json(res, 200, { behavior: 'allow', updatedInput: b.input || {} }); }
    // looking at other conversations changes nothing, so it needs no question; sending, notes and stops are asked like any other tool.
    // The settings, terminal and browser tools ask their own question for each change, command or new site (agent-settings.js,
    // terminals.js, browser-pane.js) and refuse those in read-only and plan turns, so the CLI's card would only ask twice.
    if (/^mcp__agentchat__(list_conversations|conversation_status|read_conversation|settings|terminal|browser)$/.test(tool)) return json(res, 200, { behavior: 'allow', updatedInput: b.input || {} });
    // reading a file the user attached through this page needs no question
    if (tool === 'Read' && b.input && b.input.file_path && validAttachment({ path: b.input.file_path })) return json(res, 200, { behavior: 'allow', updatedInput: b.input });
    if (job && job.allowTools && job.allowTools.has(tool)) return json(res, 200, { behavior: 'allow', updatedInput: b.input || {} });
    // 권한 무시: whatever the CLI still asks about is allowed here without a card; the line in the turn's card says it was let through.
    // 자동 asks what Claude Code's auto mode leaves to the user.
    if (job.mode === 'bypass') { broadcast('job.tool', { jobId: job.id, name: tool, detail: T('{0} (자동 허용)', approvalSummary(tool, b.input, 300)) }); return json(res, 200, { behavior: 'allow', updatedInput: b.input || {} }); }
    /* a "read" debate runs unattended between turns and can change nothing here: looking things up on the web needs no question */
    if (job.debateTools === 'read' && (tool === 'WebSearch' || tool === 'WebFetch')) { broadcast('job.tool', { jobId: job.id, name: tool, detail: T('{0} (토론: 조회 자동 허용)', approvalSummary(tool, b.input, 300)) }); return json(res, 200, { behavior: 'allow', updatedInput: b.input || {} }); }
    const id = `a${++approvalSeq}-${Date.now().toString(36)}`;
    const result = await new Promise(resolve => {
      const a = { id, jobId: job.id, agent: job.agent, tool, input: b.input || {}, summary: approvalSummary(tool, b.input), created: new Date().toISOString(), resolve };
      a.timer = setTimeout(() => approvalDecide(id, false, false, '대기 시간(10분)이 지나 거부되었습니다'), APPROVAL_TIMEOUT_MS);
      approvals.set(id, a);
      broadcast('approval.ask', { id, jobId: a.jobId, agent: a.agent, tool, summary: a.summary, input: a.input, created: a.created });
    });
    return json(res, 200, result);
  }
  if (req.method === 'POST' && url.pathname === '/api/approval/decide') {
    let b; try { b = JSON.parse(await readBody(req) || '{}'); } catch (e) { return json(res, 400, { error: 'bad json' }); }
    // a grant that outlives the conversation is given only from this PC's own window, like the other lasting settings here
    if (b.choice === 'always' && !isLoopback(req)) return json(res, 403, { ok: false, error: T('「항상 허용」은 이 PC에서 연 창에서만 누를 수 있습니다. 다른 기기에서는 「이 대화 동안 허용」을 쓰세요.') });
    const ok = approvalDecide(String(b.id || ''), !!b.allow, !!b.remember, b.allow ? null : '사용자가 거부했습니다', typeof b.choice === 'string' ? b.choice : null);
    return json(res, ok ? 200 : 404, { ok });
  }
  if (req.method === 'POST' && url.pathname === '/api/upload') {
    let b; try { b = JSON.parse(await readBody(req, 40e6) || '{}'); } catch (e) { return json(res, e.status === 413 ? 413 : 400, { error: e.status === 413 ? T('파일이 너무 큽니다. 25MB 이하만 올릴 수 있습니다.') : T('업로드 내용을 읽지 못했습니다(25MB 이하만 가능)') }); }
    if (!b.data) return json(res, 400, { error: T('파일 내용이 없습니다') });
    try { return json(res, 200, saveUpload(b.name, b.type, b.data)); } catch (e) { return json(res, 500, { error: T('저장 실패: {0}', e.message) }); }
  }
  if (req.method === 'POST' && url.pathname === '/api/send') {
    let b; try { b = JSON.parse(await readBody(req) || '{}'); } catch (e) { return json(res, 400, { error: 'bad json' }); }
    const agent = asAgent(b.agent);
    const attachments = Array.isArray(b.attachments) ? b.attachments.map(validAttachment).filter(Boolean).slice(0, 10) : [];
    let text = String(b.text || '').trim();
    if (attachments.length) text += (text ? '\n\n' : '') + byLang('[첨부 파일]', '[Attached files]') + '\n' + attachments.map(a => `- ${a.path}${a.type ? ' (' + a.type + ')' : ''}`).join('\n') + '\n' + byLang(`(위 파일을 읽어 참고하라. ${agent === 'claude' ? '이미지는 Read 도구로 열면 보인다' : agent === 'codex' ? '이미지는 view_image 도구로 볼 수 있다' : '이미지는 이 메시지에 함께 붙어 있다. 보이지 않으면 파일 보기 도구로 열어 보라'}.)`,
      `(Read the files above for reference. ${agent === 'claude' ? 'Images show when you open them with the Read tool' : agent === 'codex' ? 'Images can be seen with the view_image tool' : 'Images come attached to this message; if you cannot see them, open them with a file viewing tool'}.)`);
    let cwd = String(b.cwd || defaultCwd()).trim();
    if (versions && process.env.WORK_VERSION_AREA && norm(cwd) === norm(process.env.WORK_VERSION_AREA)) {
      cwd = defaultCwd();
    }
    const mode = asMode(b.mode);
    if (!text) return json(res, 400, { error: T('내용이 비어 있습니다') });
    if (shouldVersion(cwd)) {
      try { versions.manifest(cwd); } catch(e) { return json(res,400,{error:e.message}); }
    }
    let movedFrom = '';
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
      // A conversation can outlive the folder a page still names for it (an open page that has not reloaded, or a folder removed since):
      // a message sent into a conversation then goes on in the folder that conversation used last that is still there.
      let alt = '';
      if (b.sessionId) {
        refresh();
        const root0 = rootOf(String(b.sessionId)); const mem = membersOf(root0); const cv = findConversation(root0); if (cv) for (const x of cv.members) mem.add(x);
        const seen = new Set();
        for (let i = cache.entries.length - 1; i >= 0 && !alt; i--) { const en = cache.entries[i]; if (!en.cwd || !mem.has(en.session_id) || seen.has(en.cwd)) continue; seen.add(en.cwd); try { if (fs.statSync(en.cwd).isDirectory()) alt = en.cwd; } catch (err) { /* gone too */ } }
      }
      if (!alt) return json(res, 400, { error: T`폴더가 없습니다: ${cwd}` });
      movedFrom = cwd; cwd = alt;
    }
    const model = /^[a-z0-9.\-]{0,40}$/i.test(String(b.model || '')) ? String(b.model || '') : '';
    const effort = EFFORT_RE.test(String(b.effort || '')) ? String(b.effort || '') : '';
    // Claude Code's multi-agent workflows ("ultracode") are allowed only when the prompt itself carries the keyword.
    const ultracode = agent === 'claude' && b.ultracode === true;
    if (ultracode && !/\bultracode\b/i.test(text)) text = ultraLine() + '\n' + text;
    const job = { id: `j${++jobSeq}-${Date.now().toString(36)}`, agent, text, cwd, mode, model, effort, attachments, resumeId: null, fork: false, status: 'new', createdAt: new Date().toISOString(), ultracode };
    const batch = /^[\w-]{6,40}$/.test(String(b.group || '')) ? sendBatch(String(b.group)) : null; // one message sent to several models at once
    if (batch) job.sendGroup = batch.id;
    if (b.sessionId) attachToConversation(job, rootOf(String(b.sessionId)), b.direct === true);
    else if (batch) {
      if (batch.conv === undefined) batch.conv = b.resume !== false ? sharedConversationOf(b.groupAgents, cwd) : null; // settled by the batch's first request
      if (batch.conv) attachToConversation(job, batch.conv, false); // this folder's last shared conversation goes on
      else job.group = batch; // a conversation of its own: see linkSession
    }
    else if (b.resume !== false) {
      const prev = sessions.byFolder[skey(agent, cwd)];
      if (prev && prev.session_id) job.resumeId = prev.session_id;
    }
    if (registry && !b.sessionId && b.project && typeof b.project === 'string') { try { if (registry.group(b.project)) job.chosenProject = b.project; } catch (e) { /* unknown project: the folder decides */ } } // the project picked for a new conversation (resolveProject)
    enqueue(job);
    const preempt = b.interrupt === true && job.status === 'queued' ? preemptJob(job) : null;
    if (movedFrom) broadcast('job.note', { jobId: job.id, note: T`이 대화가 처음 쓰던 폴더가 없어져, 마지막으로 쓴 폴더(${cwd})에서 실행합니다` });
    return json(res, 200, { jobId: job.id, agent, cwd, model, effort, resumeId: job.resumeId, fork: job.fork, root: job.root || null, cross: !!job.crossFrom, status: job.status, ...(preempt ? { preempt } : {}) });
  }
  if (req.method === 'POST' && url.pathname === '/api/preempt') {
    let b; try { b = JSON.parse(await readBody(req) || '{}'); } catch (e) { return json(res, 400, { error: 'bad json' }); }
    const ids = Array.isArray(b.jobIds) ? b.jobIds.map(String).filter(Boolean) : b.jobId ? [String(b.jobId)] : [];
    if (!ids.length) return json(res, 400, { error: 'jobId required' });
    const results = []; const stopped = []; let firstErr = '';
    for (const id of ids) {
      const r = preemptJob(jobs.get(id));
      results.push({ jobId: id, ...r });
      if (Array.isArray(r.stopped)) stopped.push(...r.stopped);
      if (!r.ok && !firstErr) firstErr = r.error || T('전환 실패');
    }
    return json(res, 200, { ok: results.some(x => x.ok), stopped: [...new Set(stopped)], results, error: results.every(x => !x.ok) ? firstErr : (firstErr || undefined) });
  }
  if (req.method === 'POST' && url.pathname === '/api/stop') {
    let b; try { b = JSON.parse(await readBody(req) || '{}'); } catch (e) { return json(res, 400, { error: 'bad json' }); }
    const job = jobs.get(String(b.jobId || ''));
    if (!job) return json(res, 404, { error: 'no such job' });
    job.stopped = true;
    try { if (job.child) job.child.kill(); } catch (e) { /* ignore */ }
    if (job.status === 'queued') { queues[job.agent] = queues[job.agent].filter(j => j !== job); finishJob(job, { ok: false, error: T('대기 중 취소') }); }
    return json(res, 200, { ok: true });
  }
  if (req.method === 'GET' && url.pathname === '/api/job') { // one job's state for the page and the tests (the models' own job tool answers only for their conversation)
    const j = jobs.get(String(url.searchParams.get('id') || ''));
    if (!j) return json(res, 404, { error: 'no such job' });
    return json(res, 200, { id: j.id, agent: j.agent, status: j.status, ok: j.ok, mode: j.mode, root: jobRoot(j) || null, error: j.error || null, text: j.status === 'done' ? String(j.text_out || '').slice(0, 12000) : String(j.text_out || '').slice(-2000) });
  }
  if (url.pathname === '/api/export') {
    refresh();
    const root = rootOf(url.searchParams.get('session') || '');
    if (!root) { res.writeHead(400); return res.end('session required'); }
    const conv = findConversation(root); const members = membersOf(root); if (conv) for (const m of conv.members) members.add(m);
    const list = cache.entries.filter(e => members.has(e.session_id));
    const name = (conv && conv.name) || root;
    const lines = [`# ${name}`, '', `- 폴더: ${(conv && conv.cwd) || ''}`, `- 세션: ${[...members].join(', ')}`, `- 내보낸 시각: ${new Date().toISOString()}`, '', '---', ''];
    for (const e of list) {
      const who = e.role === 'user' ? `사용자 → ${NAME[e.agent] || e.agent}` : (NAME[e.agent] || e.agent);
      lines.push(`## ${who} · ${String(e.ts).replace('T', ' ').slice(0, 19)} UTC${e.host ? ' · ' + e.host : ''}`, '', String(e.summary || ''), '');
    }
    const fname = `${String(name).replace(/[\\/:*?"<>|]+/g, '_').slice(0, 60)}.md`;
    res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(fname)}` });
    return res.end(lines.join('\n'));
  }
  if (req.method === 'POST' && url.pathname === '/api/summarize') {
    let b; try { b = JSON.parse(await readBody(req) || '{}'); } catch (e) { return json(res, 400, { error: 'bad json' }); }
    const root = rootOf(String(b.root || '')); if (!root) return json(res, 400, { error: 'root required' });
    refresh();
    return json(res, 200, await summarize(root));
  }
  if (url.pathname === '/api/schedules') { const now = new Date(); return json(res, 200, { now: now.toISOString(), schedules: sessions.schedules.map(s => ({ ...s, next: s.enabled ? nextDue(s, now) : null })), digests: digestList() }); }
  if (url.pathname === '/api/digest') {
    const date = String(url.searchParams.get('date') || ''); if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json(res, 400, { error: 'date' });
    try { return json(res, 200, { date, text: fs.readFileSync(path.join(DIGEST_DIR, date + '.md'), 'utf8') }); } catch (e) { return json(res, 404, { error: T('그 날짜의 다이제스트가 없습니다') }); }
  }
  if (req.method === 'POST' && url.pathname === '/api/schedule') {
    let b; try { b = JSON.parse(await readBody(req) || '{}'); } catch (e) { return json(res, 400, { error: 'bad json' }); }
    const op = String(b.op || ''); const list = sessions.schedules;
    if (op === 'save') {
      const s = b.schedule || {}; const kind = s.kind === 'digest' ? 'digest' : 'prompt';
      const id = kind === 'digest' ? 'digest' : (/^sc[a-z0-9]+$/.test(String(s.id || '')) ? s.id : `sc${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`);
      const prev = list.find(x => x.id === id) || {};
      const time = /^\d{2}:\d{2}$/.test(String(s.time || '')) ? s.time : '09:00';
      const days = Array.isArray(s.days) ? [...new Set(s.days.map(Number).filter(n => n >= 0 && n <= 6))] : [];
      const rec = { ...prev, id, kind, name: String(s.name || (kind === 'digest' ? '일일 다이제스트' : '예약')).slice(0, 60), time, days, enabled: s.enabled !== false, missed: MISSED_CHOICES.includes(s.missed) ? s.missed : '' }; // '' follows ⚙ 「놓친 예약 실행」
      if (kind === 'prompt') {
        const cwd = String(s.cwd || '').trim(); if (!cwd || !fs.existsSync(cwd)) return json(res, 400, { error: T`폴더가 없습니다: ${cwd}` });
        const text = String(s.text || '').trim().slice(0, 4000); if (!text) return json(res, 400, { error: T('실행할 지시가 비어 있습니다') });
        Object.assign(rec, { agent: asAgent(s.agent), model: /^[a-z0-9.\-]{0,40}$/i.test(String(s.model || '')) ? String(s.model || '') : '', effort: EFFORT_RE.test(String(s.effort || '')) ? String(s.effort || '') : '', mode: asMode(s.mode), conv: s.conv === 'same' ? 'same' : 'new', cwd, text });
        if (rec.conv !== 'same') delete rec.root;
      }
      const i = list.findIndex(x => x.id === id); if (i >= 0) list[i] = rec; else list.push(rec);
      saveSessions(); return json(res, 200, { ok: true, schedule: rec });
    }
    const sch = list.find(x => x.id === String(b.id || '')); if (!sch) return json(res, 404, { error: T('예약이 없습니다') });
    if (op === 'delete') { sessions.schedules = list.filter(x => x !== sch); saveSessions(); return json(res, 200, { ok: true }); }
    if (op === 'toggle') { sch.enabled = !sch.enabled; saveSessions(); return json(res, 200, { ok: true, enabled: sch.enabled }); }
    if (op === 'run') { const r = await runSchedule(sch, '수동 실행'); return json(res, 200, { ok: true, result: r || null }); }
    return json(res, 400, { error: 'op' });
  }
  if (req.method === 'POST' && url.pathname === '/api/digest/run') {
    const sch = sessions.schedules.find(s => s.kind === 'digest') || { id: 'digest', kind: 'digest' };
    return json(res, 200, await runDigest(sch, '수동 실행'));
  }
  if (req.method === 'POST' && url.pathname === '/api/work-branch') { // work_branch tool of agentchat-mcp.js, on behalf of the running turn that holds the key
    if (!versions || !isLoopback(req)) return json(res, 403, { error: '이 PC의 모델 도구 전용입니다' });
    let b; try { b = JSON.parse(await readBody(req) || '{}'); } catch (e) { return json(res, 400, { error: 'bad json' }); }
    const me = jobs.get(String(b.jobId || ''));
    if (!me || me.status !== 'running' || !me.branchKey || !safeEq(String(req.headers['x-work-key'] || ''), me.branchKey)) return json(res, 403, { error: '실행 중인 턴의 분기 열쇠가 필요합니다.' });
    try { return json(res, 200, await workBranch(me, b)); } catch (e) { return json(res, 200, { error: e.message }); }
  }
  if(req.method==='POST' && url.pathname==='/api/studio-agent'){
    if(!versions || !isLoopback(req))return json(res,403,{error:'로컬 시험판 전용'});
    try{const a=JSON.parse(await readBody(req)),job=jobs.get(String(a.jobId));
      if(!job?.studio||job.status!=='running'||!job.version||req.headers['x-work-cap']!==job.studio.cap)return json(res,403,{error:'활성 작업 인증이 필요합니다.'});
      return json(res,200,await require('../studio/core/studio-agent').apply(versions,job,a,card=>approvalAsk(job,card)));
    }catch(e){return json(res,400,{error:e.message});}
  }
  if (req.method === 'POST' && url.pathname.startsWith('/api/agent/')) {
    // called by agentchat-mcp.js on behalf of the model running job b.jobId
    let b; try { b = JSON.parse(await readBody(req) || '{}'); } catch (e) { return json(res, 400, { error: 'bad json' }); }
    // Only a turn's own helpers may call these, with that turn's key. Antigravity's hook may also ask hook_inbox by conversation id.
    const claimed = jobs.get(String(b.jobId || '')) || null;
    const me = claimed && keyOk(req, claimed) ? claimed : null; const myRoot = me ? jobRoot(me) : '';
    if (!me && url.pathname !== '/api/agent/hook_inbox') return json(res, 403, { error: '실행 중인 턴의 열쇠가 없는 요청이다. 창 도구는 그 턴 안에서만 쓸 수 있다.' });
    // Allow full agentchat collaboration (delegate, read_conversation, leave_note, etc.) inside Studio branches too!
    refresh();
    const myConv = myRoot ? findConversation(myRoot) : null;
    const myLabel = byLang(`'${(myConv && myConv.name) || (me ? NAME[me.agent] + ' 대화' : '알 수 없는 대화')}'의 ${me ? NAME[me.agent] : '모델'}`, `${me ? NAME[me.agent] : 'a model'} in '${(myConv && myConv.name) || (me ? NAME[me.agent] + ' conversation' : 'an unknown conversation')}'`);
    const op = url.pathname.slice('/api/agent/'.length);
    if (op === 'turns') { // turn_context: the version records of past turns, opened selectively
      if (!me || me.status !== 'running') return json(res, 200, { error: '실행 중인 턴에서만 쓸 수 있습니다' });
      try { return json(res, 200, turnQuery(b, { conv: myRoot, cwd: me.cwd, project: me.project || null }) /* the running turn's own project, never one from the request */); } catch (e) { return json(res, 200, { error: e.message }); }
    }
    if (op === 'context' && versions) {
      try {
        const projId = me ? (versions.manifest(me.cwd)?.project_id || versions.db.prepare('SELECT project FROM spaces WHERE folder=?').get(fs.realpathSync(me.cwd))?.project || null) : null;
        const convKey = myRoot || (me ? fs.realpathSync(me.cwd) : null);
        const sub = String(b.op || 'search');
        if (!me || me.status !== 'running' || !projId) throw Error('활성 프로젝트 작업이 필요합니다.');
        if (sub === 'supersede' || sub === 'pin') {
          if (['plan','readonly'].includes(me.mode)) throw Error('읽기 전용 작업입니다.');
          if (me.mode === 'safe') {
            const input = {op:sub,entryUid:b.entryUid,oldUid:b.oldUid,newUid:b.newUid};
            const decision = await approvalAsk(me,{tool:'맥락 기록 변경',summary:JSON.stringify(input),input});
            if (decision?.behavior!=='allow' || me.status!=='running') throw Error('맥락 변경 승인이 필요합니다.');
          }
        }
        if (sub === 'search') return json(res, 200, { results: versions.contextIndex.search({ projectId: projId, convRoot: convKey, scope: b.scope || 'project', query: b.query || '', label: b.label || '', file: b.file || '', revId: b.revId || '', pinnedOnly: b.pinned === true, limit: b.limit || 15 }) });
        if (sub === 'get') return json(res, 200, versions.contextIndex.getEntry(String(b.entryUid || ''), { window: b.window || 0 }));
        if (sub === 'pin') return json(res, 200, versions.contextIndex.pinEntry(String(b.entryUid || ''), { pinned: b.pinned !== false, label: b.label || null, reason: b.reason || '', source: 'agent' }));
        if (sub === 'supersede') return json(res, 200, versions.contextIndex.supersede(String(b.oldUid || ''), String(b.newUid || ''),{projectId:projId}));
        if (sub === 'trace') return json(res, 200, versions.contextIndex.traceFor({ projectId: projId || '', revId: b.revId || null, file: b.file || null }));
        return json(res, 200, { error: '지원하지 않는 context op: ' + sub });
      } catch (e) { return json(res, 200, { error: e.message }); }
    }
    if (op === 'conversations') {
      const q = String(b.query || '').toLowerCase();
      const list = conversationList(false).filter(c => !c.hidden || c.root === myRoot).filter(c => !q || ((c.name || '') + ' ' + (c.title || '') + ' ' + ((c.role && c.role.name) || '') + ' ' + (c.project || '')).toLowerCase().includes(q)).slice(0, Math.min(Number(b.limit) || 30, 100));
      return json(res, 200, { me: myRoot ? { id: myRoot, name: myConv ? myConv.name : '' } : null, models: modelsSummary(), conversations: list.map(c => ({ ...convSummary(c), me: c.root === myRoot })) });
    }
    // Messages between running turns (agent-messages.js): the receiver answers a [질문 #n] with reply; the asker's send_to_conversation
    // waits through msg_wait; Antigravity's PreInvocation hook asks hook_inbox before each model call.
    if (op === 'reply') { if (!me) return json(res, 200, { error: '어느 턴에서 부른 것인지 알 수 없다' }); return json(res, 200, messenger.reply(me, b.id, b.message)); }
    if (op === 'msg_wait') {
      const m = messenger.get(b.id);
      if (!m || !me || m.from.jobId !== me.id) return json(res, 200, { error: '이 턴이 보낸 질문이 아니다' });
      const r = await messenger.wait(m.id, Math.min(Math.max(Number(b.timeout_sec) || 180, 1), 1500) * 1000, me.id);
      return json(res, 200, { id: m.id, ...r });
    }
    if (op === 'hook_inbox') {
      const cid = String(b.conversationId || '');
      const j = me || (cid ? [...jobs.values()].find(x => x.status === 'running' && x.agent === 'antigravity' && x.sessionId === cid && keyOk(req, x)) : null);
      if (!j || j.agent !== 'antigravity' || j.status !== 'running') return json(res, 200, { text: '' });
      return json(res, 200, { text: messenger.hookPickup(j) });
    }
    if (op === 'status' || op === 'read') { const r = resolveConversation(b.conversation, null, myRoot); if (r.error) return json(res, 200, { error: r.error }); return json(res, 200, { ...convSummary(r.conv), me: r.conv.root === myRoot, turns: turnsOf(r.conv, op === 'read' ? (b.turns || 6) : 2, op === 'read' && b.before ? String(b.before) : null) }); }
    if (op === 'note') {
      // In a conversation several models share (one message sent to all of them) a note in one's own conversation is how they
      // tell each other things: the others see it through read_conversation and in their next turn.
      const own = !!(me && myRoot && refersTo(b.conversation, myConv, myRoot) && (me.sendGroup || (myConv && myConv.agents.length > 1)));
      const r = own ? { conv: myConv || { root: myRoot, name: NAME[me.agent] + byLang(' 대화', ' conversation'), cwd: me.cwd, project: path.basename(me.cwd), agents: [me.agent] } } : resolveConversation(b.conversation, myRoot);
      if (r.error) return json(res, 200, { error: r.error });
      const msg = String(b.message || '').trim(); if (!msg) return json(res, 200, { error: 'message가 비어 있다' });
      const ne = noteEntry(r.conv, myLabel, msg); if (ne.error) return json(res, 200, ne);
      // A model working in that conversation right now gets the note at once as [알림] (it asks for no answer); the others see it in
      // their next turn. meta.noted: if that turn ends before the hand-over, the note is in the log already (no second copy).
      const live = me ? [...jobs.values()].filter(j => j !== me && j.status === 'running' && jobRoot(j) === r.conv.root) : [];
      for (const j of live) messenger.post({ kind: 'notice', from: msgParty(me), to: msgParty(j), text: msg, meta: { noted: true } });
      return json(res, 200, { ...ne, to: r.conv.name, toId: r.conv.root, same_conversation: own || undefined, delivered_live: live.length ? live.map(j => NAME[j.agent]) : undefined });
    }
    const readOnlyTurn = me && (me.mode === 'readonly' || me.mode === 'plan');
    // terminal (terminals.js): a command in a terminal tab of the side pane; only the turn's own MCP helper on this PC may call it
    if (op === 'terminal') { if (!isLoopback(req)) return json(res, 403, { error: '이 PC의 모델 도구 전용입니다' }); if (!termToolOn(me)) return json(res, 200, { error: '이 턴에는 terminal 도구가 없다.' }); try { return json(res, 200, await terminals.tool(me, b)); } catch (e) { return json(res, 200, { error: e.message }); } }
    // settings (agent-settings.js): the window's settings by key, only in turns the user sent. Reading is free. A change asks the user
    // (approval card) unless the turn runs with 권한 무시, or with 자동 and the key is not one that changes later prompts or permissions.
    if (op === 'settings') {
      if (!me || me.status !== 'running') return json(res, 200, { error: '실행 중인 턴에서만 쓸 수 있습니다' });
      if (!settingsToolOn(me)) return json(res, 200, { error: '이 턴에는 settings 도구가 없다(사용자가 직접 보낸 턴에서만 쓴다).' });
      const sub = String(b.op || 'list'), ctx = { conversation: b.conversation ? String(b.conversation) : '', myRoot, myCwd: me.cwd || '' };
      try {
        if (sub === 'list') return json(res, 200, agentSettings.list({ ...ctx, query: b.query || '' }));
        if (sub === 'get') return json(res, 200, agentSettings.get(b.key, ctx));
        if (sub !== 'set') return json(res, 200, { error: 'op는 list·get·set 중 하나다' });
        if (readOnlyTurn) return json(res, 200, { error: '이 턴은 읽기 전용(읽기만/계획만) 권한이라 설정을 바꿀 수 없다. 조회(list·get)는 된다. 바꿔야 하면 사용자에게 안전·자동 권한으로 다시 요청해 달라고 말하라.' });
        const p = agentSettings.plan(b.key, b.value, ctx);
        if (p.error) return json(res, 200, { error: p.error });
        if (p.same) return json(res, 200, { ok: true, unchanged: true, key: p.key, label: p.label, value: p.shown.after });
        let by = 'auto';
        if (!(me.mode === 'bypass' || (me.mode === 'auto' && !p.ask)) && !(me.allowTools && me.allowTools.has('설정 변경'))) {
          const wait = Number(b.max_wait) > 0 ? Math.max(20, Number(b.max_wait) - 10) * 1000 : undefined; // a host that cuts tool calls short (Antigravity) gets its answer in time
          const ans = await approvalAsk(me, { tool: '설정 변경', summary: p.summary, input: { key: p.key, value: p.after, ...(p.conversation ? { conversation: p.conversation.name || p.conversation.id } : {}) }, timeoutMs: wait });
          if (!ans || ans.behavior !== 'allow') return json(res, 200, { ok: false, key: p.key, error: '사용자가 설정 변경을 허용하지 않았다' + (ans && ans.message ? ` (${ans.message})` : '') + '. 바꾸지 않았다고 그대로 보고하라.' });
          if (me.status !== 'running') return json(res, 200, { ok: false, key: p.key, error: '턴이 끝나 바꾸지 않았다.' });
          by = 'user';
        }
        const r = p.apply();
        if (r.error) return json(res, 200, { ok: false, key: p.key, error: r.error });
        broadcast(p.scope === 'conversation' ? 'conv.renamed' : 'meta.changed', {});
        broadcast('job.note', { jobId: me.id, note: T`⚙ 설정 변경: ${p.conversation ? T`대화 '${p.conversation.name || p.conversation.id.slice(0, 8)}'의 ` : ''}${p.label} ${p.shown.before} → ${p.shown.after}${by === 'user' ? T(' (사용자 허용)') : ''}` });
        return json(res, 200, { ok: true, key: p.key, label: p.label, before: p.shown.before, after: p.shown.after, applies: p.applies, approved_by: by });
      } catch (e) { return json(res, 200, { error: e.message }); }
    }
    // browser (browser-pane.js): the side pane's browser for the models: open (a safe turn asks once per site), read, screenshot, wait_user
    if (op === 'browser') {
      if (!me || me.status !== 'running') return json(res, 200, { error: '실행 중인 턴에서만 쓸 수 있습니다' });
      if (!browserToolOn(me)) return json(res, 200, { error: '이 턴에는 browser 도구가 없다.' });
      try {
        return json(res, 200, await browserPane.tool(me, b, { root: myRoot || '', mode: me.mode, readOnly: !!readOnlyTurn, allowed: !!(me.allowTools && me.allowTools.has('브라우저 열기')),
          ask: card => approvalAsk(me, card), running: () => me.status === 'running', maxWait: Number(b.max_wait) || 0 }));
      } catch (e) { return json(res, 200, { error: e.message }); }
    }
    if ((op === 'send' || op === 'stop') && readOnlyTurn) return json(res, 200, { error: '이 턴은 읽기 전용(읽기만/계획만) 권한이라 다른 대화에 보내거나 중단시킬 수 없다. 메모(leave_note)는 가능하다. 필요하면 사용자에게 안전·자동 권한으로 다시 요청해 달라고 말하라.' });
    if (op === 'send') {
      const msg = String(b.message || '').trim(); if (!msg) return json(res, 200, { error: 'message가 비어 있다' });
      const asUser = b.as_user_instruction === true; // the sender is only carrying the user's own instruction to that conversation
      // only a turn the user sent can carry the user's words: a delegated, relayed, team, debate, review or scheduled turn has none to carry
      if (asUser && !settingsToolOn(me)) return json(res, 200, { error: '사용자 지시를 옮기는 것은 사용자가 직접 보낸 턴에서만 할 수 있다. 네 메시지로 보내려면 as_user_instruction 없이 보내라.' });
      const own = !!(me && myRoot && refersTo(b.conversation, myConv, myRoot)); // another model of this same conversation
      let c = null;
      if (own) c = myConv || { root: myRoot, name: NAME[me.agent] + byLang(' 대화', ' conversation'), cwd: me.cwd, project: path.basename(me.cwd), agents: [me.agent], members: [myRoot] }; // a conversation's first turn is not in the list yet
      else { const r = resolveConversation(b.conversation, myRoot); if (r.error) return json(res, 200, { error: r.error }); c = r.conv; }
      if (!c) return json(res, 200, { error: OWN_CONV_MSG });
      const want = AGENTS.includes(b.agent) ? b.agent : '';
      if (own && (!want || want === me.agent)) return json(res, 200, { error: want ? '자기 자신에게는 보낼 수 없다. agent에 이 대화를 함께 쓰는 다른 모델을 정하라.' : OWN_CONV_MSG });
      // The model asked is working right now: the message goes into that running turn and no turn is started, a question as
      // [질문 #n] and the user's instruction this model carries as [사용자 지시 #n] (followed as the user's own). The receiver answers
      // through reply (msg_wait, or into this turn). A user's instruction does not go into a delegated sub-task or a branch run.
      const live = me ? [...jobs.values()].filter(j => j !== me && j.status === 'running' && jobRoot(j) === c.root && (!want || j.agent === want) && !(asUser && (j.kind === 'delegate' || j.branchOf))).sort((x, y) => String(y.startedAt || '').localeCompare(String(x.startedAt || '')))[0] : null;
      if (live) {
        const over = overTurnLimit(me); if (over) return json(res, 200, { error: over });
        const m = messenger.post({ kind: asUser ? 'instruction' : 'question', from: msgParty(me), to: msgParty(live), text: msg });
        return json(res, 200, { ok: true, messageId: m.id, to: c.name, toId: c.root, agent: live.agent, into_running_turn: true, ...(asUser ? { as_user_instruction: true } : {}), note: asUser ? '사용자 지시를 그 모델의 실행 중인 턴에 [사용자 지시]로 넣었다(새 턴 없음). 받았다는 답은 그 모델이 reply로 보낸다.' : '그 모델의 실행 중인 턴에 넣는다(새 턴 없음). 답은 그 모델이 reply로 보낸다.' });
      }
      if (own && !asUser) return json(res, 200, { error: `이 대화의 ${NAME[want]}는 지금 작업 중이 아니다. 일을 맡기려면 delegate를, 참고만 할 것이면 leave_note를 써라(다음 턴에 보인다). 사용자의 지시를 옮기는 것이면 as_user_instruction=true로 보내라(그 지시로 새 턴이 시작된다).` });
      const maxDepth = agentLimitsOf().depth, depth = (me && me.relayDepth) || 0;
      if (maxDepth && depth >= maxDepth) return json(res, 200, { error: `전달 사슬이 사용자가 정한 ${maxDepth}단계에 닿아 더 보낼 수 없다. 사용자에게 알려라.` });
      { const over = overTurnLimit(me); if (over) return json(res, 200, { error: over }); }
      const job = relayTurn(me, c, want || lastAgentOf(c.root, c), msg, asUser, b.include_recent_turns);
      return json(res, 200, { ok: true, jobId: job.id, to: c.name, toId: c.root, agent: job.agent, queued: job.status === 'queued', note: job.status === 'queued' ? '그 대화의 다른 작업이 끝나면 시작한다' : '바로 시작했다' });
    }
    if (op === 'delegate' || op === 'delegate_status') {
      // A model hands a sub-task to another model inside the same conversation and (normally) waits for the result: one approval, one turn of that model.
      const delegateResult = j => {
        const answer = String(j.text_out || '');
        const files = (j.files || []).map(f => f.path);
        const seenImg = new Set(); const images = [];
        for (const p of files.concat(answer.match(/[A-Za-z]:[\\/][^\s"'<>|*?]+?\.(?:png|jpe?g|gif|webp)/gi) || [])) { const n = String(p).replace(/\\/g, '/'); if (/\.(png|jpe?g|gif|webp)$/i.test(n) && !seenImg.has(n.toLowerCase()) && fs.existsSync(n)) { seenImg.add(n.toLowerCase()); images.push(n); } }
        return { ok: !!j.ok, agent: j.agent, childJobId: j.id, answer: answer.slice(0, 20000), error: j.error || null, files, images, sessionId: j.sessionId || null, ms: j.startedAt && j.finishedAt ? new Date(j.finishedAt) - new Date(j.startedAt) : null, note: images.length ? '이미지는 네 도구로 직접 열어 확인한 뒤 사용자에게 보고하라.' : undefined };
      };
      if (op === 'delegate_status') { const j = jobs.get(String(b.id || b.child_job_id || '')); if (!ownJob(me, myRoot, j)) return json(res, 200, { error: 'no such job' }); if (j.status !== 'done') return json(res, 200, { running: true, status: j.status, agent: j.agent, partial: String(j.text_out || '').slice(-2000) }); return json(res, 200, delegateResult(j)); }
      if (!me) return json(res, 200, { error: '어느 턴에서 부른 것인지 알 수 없어 위임할 수 없다' });
      const target = AGENTS.includes(b.agent) ? b.agent : '';
      if (!target) return json(res, 200, { error: `대상 모델(agent)을 ${AGENTS.join('/')} 중에서 지정하라` });
      if (target === me.agent) return json(res, 200, { error: '같은 모델에는 위임하지 않는다. 직접 하거나 네 서브에이전트를 써라.' });
      if (target === 'codex' && !hasAgentAvailable('codex')) return json(res, 200, { error: 'Codex가 이 PC에 없다' });
      if (target === 'antigravity' && !hasAgentAvailable('antigravity')) return json(res, 200, { error: 'Antigravity가 이 PC에 없다' });
      const depth = me.relayDepth || 0, maxDepth = agentLimitsOf().depth;
      if (maxDepth && depth >= maxDepth) return json(res, 200, { error: `위임·전달 사슬이 사용자가 정한 ${maxDepth}단계에 닿아 더 맡길 수 없다. 사용자에게 알려라.` });
      const instruction = String(b.instruction || '').trim(); if (!instruction) return json(res, 200, { error: 'instruction이 비어 있다' });
      { const over = overTurnLimit(me); if (over) return json(res, 200, { error: over }); }
      const skill = String(b.skill || '').trim().slice(0, 80);
      const rank = { readonly: 0, plan: 0, safe: 1, auto: 2, bypass: 3 };
      const want = ['readonly', 'safe', 'auto'].includes(b.permission) ? b.permission : 'readonly';
      const mode = rank[want] > (rank[me.mode] || 0) ? (me.mode === 'plan' ? 'readonly' : me.mode) : want; // never more than the caller's own permission
      const files = (Array.isArray(b.files) ? b.files : []).map(f => String(f || '').trim()).filter(f => { try { return f && path.isAbsolute(f) && fs.statSync(f).isFile(); } catch (e) { return false; } }).slice(0, 10);
      const attachments = files.map(f => ({ path: path.resolve(f).replace(/\\/g, '/'), name: path.basename(f), type: /\.png$/i.test(f) ? 'image/png' : /\.jpe?g$/i.test(f) ? 'image/jpeg' : /\.gif$/i.test(f) ? 'image/gif' : /\.webp$/i.test(f) ? 'image/webp' : 'application/octet-stream' }));
      const lc = myRoot ? lastChoiceFor(myRoot, target) : { model: '', effort: '' };
      const model = /^[a-z0-9.\-]{0,40}$/i.test(String(b.model || '')) ? String(b.model || '') : ''; const effort = EFFORT_RE.test(String(b.effort || '')) ? String(b.effort || '') : '';
      // No more left in a 5-hour or weekly window of that model (or no more than the user keeps back): its turn would fail or run on paid
      // extra usage, so the delegating model is told to pick another one.
      const av = availability(target, model || lc.model || '');
      if (!av.available) { const L = agentLimitsOf(); return json(res, 200, { error: `${NAME[target]}의 구독 한도가 남지 않았다(${av.blockedBy.join(', ')}${L.reserve5h || L.reserveWeek ? ` · 사용자가 남겨 두라고 한 5시간 ${L.reserve5h}%·주간 ${L.reserveWeek}% 포함` : ''}). 다른 모델에 맡기거나 직접 하라.`, models: modelsSummary() }); }
      const look = byLang(target === 'claude' ? 'Read 도구로 열면 보인다' : target === 'codex' ? 'view_image 도구로 볼 수 있다' : '열어 보라', target === 'claude' ? 'show when you open them with the Read tool' : target === 'codex' ? 'can be seen with the view_image tool' : 'open them to look');
      const fileNote = attachments.length ? '\n' + byLang(`첨부 파일(절대 경로, 이미지는 ${look}):`, `Attached files (absolute paths; images ${look}):`) + `\n${attachments.map(a => '- ' + a.path).join('\n')}` : '';
      // The sub-task text carries only the sub-task. Quoting the delegating turn's own request here (tried 2026-11-11) made a
      // small model carry out that request instead of the [위임] line, so whatever context the sub-task needs goes into `instruction`.
      const text = byLang(`[위임 작업 · ${myLabel}가 맡김] 아래는 사용자가 아니라 같은 대화의 다른 모델이 맡긴 하위 작업이다. 이 대화의 맥락 안에서, 주어진 권한 범위에서 수행하라. 네가 할 일은 아래 [위임] 한 가지뿐이다. 대화 기록에 보이는 다른 요청(맡긴 모델이 사용자에게 받은 요청 포함)은 맡긴 모델의 몫이니 수행하지 마라. 결과는 맡긴 모델에게 그대로 전달된다.\n${CONTEXT_END}\n[위임] ${instruction}${skill ? `\n(가능하면 '${skill}' 스킬·도구를 써서 하라.)` : ''}${fileNote}\n\n일하다 꼭 확인할 것이 생기면 send_to_conversation(conversation=이 대화 id, agent=${me.agent})로 맡긴 모델에게 물을 수 있다(그 턴이 실행 중이면 바로 전달된다). 답은 맡긴 쪽이 바로 쓸 수 있게 결과부터 적어라. 만들거나 바꾼 파일이 있으면 절대 경로(이미지 포함)를, 하지 못했거나 확인하지 못한 것이 있으면 그것도 덧붙여라. 없으면 적지 마라.`,
        `[Delegated task · from ${myLabel}] Below is a sub-task handed over not by the user but by another model of the same conversation. Carry it out within this conversation's context and the permissions you were given. Your only job is the [Delegated task] below. Other requests you see in the conversation record (the ones the delegating model got from the user included) are that model's to do: do not carry them out. Your result goes back to the delegating model as it is.\n${CONTEXT_END}\n[Delegated task] ${instruction}${skill ? `\n(Use the '${skill}' skill or tool if you can.)` : ''}${fileNote}\n\nIf you must check something while you work, you can ask the delegating model with send_to_conversation(conversation=this conversation's id, agent=${me.agent}) (if its turn is running, the question reaches it at once). Start your answer with the result, so the delegating side can use it right away. Add the absolute paths of any files you made or changed (images included), and anything you could not do or could not check. Leave those out if there are none.`);
      const job = { id: `j${++jobSeq}-${Date.now().toString(36)}`, agent: target, text, cwd: me.cwd, mode, model: model || lc.model, effort: effort || lc.effort, attachments, resumeId: null, fork: false, status: 'new', createdAt: new Date().toISOString(), relayFrom: myRoot || 'agent', relayBy: 'agent', relayKind: 'delegate', relayDepth: depth + 1, kind: 'delegate', delegateFrom: me.id, delegateFromAgent: me.agent };
      if (myRoot) attachToConversation(job, myRoot, false);
      // Nobody waiting for the result (wait=false, the wait ran out, or a question to the delegating turn ended the wait): it goes into the
      // delegating turn as a [위임 결과] message, or into the conversation as a note when that turn is over.
      let waiting = b.wait !== false;
      const pushResult = j => {
        const r = delegateResult(j);
        const text = `${NAME[j.agent]} ${r.ok ? '끝남' : '실패'}${r.error ? ` (${r.error})` : ''}: ${r.answer.slice(0, 6000)}${r.files.length ? `\n파일: ${r.files.join(', ')}` : ''}`;
        messenger.post({ kind: 'result', from: msgParty(j), to: msgParty(me), text, meta: { childJobId: j.id } });
      };
      const done = new Promise(resolve => { job.onDone = j => { broadcast('job.note', { jobId: me.id, note: T`${j.ok ? '✓' : '⚠'} ${NAME[target]} 위임 ${j.ok ? T('끝남') : T('실패')}: ${String(j.text_out || j.error || '').replace(/\s+/g, ' ').slice(0, 100)}` }); if (!waiting) { try { pushResult(j); } catch (e) { /* delegate_status still has it */ } } resolve(j); }; });
      broadcast('job.note', { jobId: me.id, note: T`${NAME[target]}에 위임: ${instruction.slice(0, 100)}` });
      enqueue(job);
      if (!waiting) return json(res, 200, { ok: true, childJobId: job.id, agent: target, queued: job.status === 'queued', note: '기다리지 않고 돌아왔다. 결과는 끝나는 대로 이 턴에 [위임 결과]로 들어온다(이 턴이 먼저 끝나면 대화에 알림으로 남는다). delegate_status(child_job_id)로도 볼 수 있다.' });
      const limit = Math.min(Math.max(Number(b.timeout_sec) || 600, 30), 1500) * 1000;
      const asked = messenger.incoming(me.id); // the sub-task's model (or anyone) asking this turn something ends the wait: it could not answer while waiting
      const result = await Promise.race([done, new Promise(r => setTimeout(() => r(null), limit)), asked.promise.then(q => ({ incoming: q }))]);
      asked.cancel();
      if (result && result.incoming) { waiting = false; return json(res, 200, { ok: false, running: true, childJobId: job.id, agent: target, incoming: result.incoming, note: '기다리는 동안 이 턴에 질문이 왔다. reply로 먼저 답하라. 위임은 계속 진행되고, 결과는 끝나는 대로 이 턴에 [위임 결과]로 들어온다.' }); }
      if (!result) { waiting = false; return json(res, 200, { ok: false, running: true, childJobId: job.id, agent: target, note: `${limit / 1000}초 안에 끝나지 않았다. 계속 진행 중이며, 결과는 끝나는 대로 이 턴에 [위임 결과]로 들어온다. delegate_status(child_job_id)로도 볼 수 있다.` }); }
      return json(res, 200, delegateResult(result));
    }
    if (op === 'job') { const j = jobs.get(String(b.id || '')); if (!ownJob(me, myRoot, j)) return json(res, 200, { error: 'no such job' }); return json(res, 200, { status: j.status, ok: j.ok, text: j.status === 'done' ? String(j.text_out || '').slice(0, 12000) : String(j.text_out || '').slice(-2000), error: j.error || null }); }
    if (op === 'stop') {
      // stopping another conversation: only from a running turn the user sent (the tool is for the user's explicit request)
      if (me.status !== 'running') return json(res, 200, { error: '실행 중인 턴에서만 쓸 수 있다' });
      if (!settingsToolOn(me)) return json(res, 200, { error: '다른 대화를 멈추는 것은 사용자가 직접 보낸 턴에서만 할 수 있다. 사용자에게 알려라.' });
      const r = resolveConversation(b.conversation, myRoot); if (r.error) return json(res, 200, { error: r.error });
      let n = 0; for (const j of jobs.values()) if ((j.status === 'running' || j.status === 'queued') && jobRoot(j) === r.conv.root) { j.stopped = true; try { if (j.child) j.child.kill(); } catch (e) { /* ignore */ } if (j.status === 'queued') { queues[j.agent] = queues[j.agent].filter(x => x !== j); finishJob(j, { ok: false, error: T('다른 대화의 요청으로 중단') }); } n++; }
      if (n) noteEntry(r.conv, myLabel, (byLang(`진행 중이던 작업 ${n}개를 중단했다.`, `Stopped ${n} piece(s) of work that were under way.`) + ' ' + String(b.reason || '').slice(0, 300)).trim());
      return json(res, 200, { ok: true, stopped: n, to: r.conv.name });
    }
    return json(res, 404, { error: 'unknown agent op' });
  }
  if (url.pathname === '/api/teams') return json(res, 200, { teams: Object.values(sessions.teams), runs: [...teamRuns.values()].map(r => ({ id: r.id, name: r.name, status: r.status, k: r.k, total: teamTotal(r), why: r.why || null, startedAt: r.startedAt })) });
  if (req.method === 'POST' && url.pathname === '/api/role') {
    let b; try { b = JSON.parse(await readBody(req) || '{}'); } catch (e) { return json(res, 400, { error: 'bad json' }); }
    const root = rootOf(String(b.root || '')); if (!root) return json(res, 400, { error: 'root required' });
    return json(res, 200, setConvRole(root, b));
  }
  if (req.method === 'POST' && url.pathname === '/api/team') {
    let b; try { b = JSON.parse(await readBody(req) || '{}'); } catch (e) { return json(res, 400, { error: 'bad json' }); }
    const op = String(b.op || '');
    if (op === 'delete') { delete sessions.teams[String(b.id || '')]; saveSessions(); return json(res, 200, { ok: true }); }
    if (op !== 'save') return json(res, 400, { error: 'op' });
    const t = b.team || {}; const id = /^tm[a-z0-9]+$/.test(String(t.id || '')) ? t.id : `tm${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
    const members = (Array.isArray(t.members) ? t.members : []).slice(0, 6).map(m => ({ root: rootOf(String(m.root || '')), role: m.role && (m.role.name || m.role.prompt) ? { name: String(m.role.name || '').slice(0, 40), prompt: String(m.role.prompt || '').slice(0, 2000) } : null, agent: AGENTS.includes(m.agent) ? m.agent : '', model: /^[a-z0-9.\-]{0,40}$/i.test(String(m.model || '')) ? String(m.model || '') : '', effort: EFFORT_RE.test(String(m.effort || '')) ? String(m.effort || '') : '' })).filter(m => m.root);
    if (members.length < 2) return json(res, 400, { error: T('팀원 대화를 2개 이상 고르세요') });
    const rec = { id, name: String(t.name || '').trim().slice(0, 60) || '팀', flow: t.flow === 'pipeline' ? 'pipeline' : 'parallel', merge: t.merge !== false, mergeRoot: members.some(m => m.root === t.mergeRoot) ? t.mergeRoot : members[0].root, members, updated: new Date().toISOString() };
    sessions.teams[id] = rec; saveSessions();
    return json(res, 200, { ok: true, team: rec });
  }
  if (req.method === 'POST' && url.pathname === '/api/team/run') {
    let b; try { b = JSON.parse(await readBody(req) || '{}'); } catch (e) { return json(res, 400, { error: 'bad json' }); }
    const t = sessions.teams[String(b.teamId || '')]; if (!t) return json(res, 404, { error: T('팀이 없습니다') });
    const task = String(b.task || '').trim(); if (!task) return json(res, 400, { error: T('작업 내용이 비어 있습니다') });
    refresh();
    const run = { id: `t${++teamSeq}-${Date.now().toString(36)}`, name: t.name, flow: t.flow, merge: t.merge, mergeRoot: t.mergeRoot, members: t.members, task, mode: asMode(b.mode) };
    startTeamRun(run);
    return json(res, 200, { teamRun: run.id, total: teamTotal(run) });
  }
  if (req.method === 'POST' && url.pathname === '/api/team/stop') {
    let b; try { b = JSON.parse(await readBody(req) || '{}'); } catch (e) { return json(res, 400, { error: 'bad json' }); }
    return json(res, 200, { ok: stopTeam(String(b.id || '')) });
  }
  if (req.method === 'POST' && url.pathname === '/api/relay') {
    // Hand an answer (or just an instruction) from one conversation to another: the receiving conversation gets it as a new turn of its own model.
    let b; try { b = JSON.parse(await readBody(req) || '{}'); } catch (e) { return json(res, 400, { error: 'bad json' }); }
    const toRoot = rootOf(String(b.toRoot || '')); if (!toRoot) return json(res, 400, { error: 'toRoot required' });
    refresh();
    const conv = findConversation(toRoot); if (!conv) return json(res, 404, { error: T('받을 대화를 찾을 수 없습니다') });
    const fromRoot = b.fromRoot ? rootOf(String(b.fromRoot)) : null; const fromConv = fromRoot ? findConversation(fromRoot) : null;
    if (fromRoot && fromRoot === toRoot) return json(res, 400, { error: T('같은 대화로는 보낼 수 없습니다') });
    const text = String(b.text || '').trim();
    let quote = String(b.quote || '').slice(0, 8000);
    if (!quote && fromRoot && Number(b.quoteTurns) > 0) { const m = membersOf(fromRoot); if (fromConv) for (const x of fromConv.members) m.add(x); quote = cache.entries.filter(e => m.has(e.session_id)).slice(-Math.min(Number(b.quoteTurns), 10)).map(fmtTurn).join('\n\n').slice(0, 8000); }
    if (!text && !quote) return json(res, 400, { error: T('전달할 내용이 비어 있습니다') });
    const agent = AGENTS.includes(b.agent) ? b.agent : lastAgentOf(toRoot, conv);
    const fromName = fromConv ? (fromConv.name || '') : '';
    const head = quote ? byLang(`--- ${fromName ? `'${fromName}' 대화` : '다른 대화'}에서 전달된 내용 ---`, `--- Forwarded from ${fromName ? `the conversation '${fromName}'` : 'another conversation'} ---`) + `\n${quote}\n${byLang('--- 끝 ---', '--- End ---')}\n${CONTEXT_END}\n` : '';
    const prompt = `${head}` + byLang(`[다른 대화에서 전달됨${fromName ? ': ' + fromName : ''}] ${text || '위 내용을 참고해서 이 대화의 맥락에 맞게 이어서 진행하라.'}`, `[Forwarded from another conversation${fromName ? ': ' + fromName : ''}] ${text || 'Use the content above and carry on in the context of this conversation.'}`);
    const mode = asMode(b.mode);
    const model = /^[a-z0-9.\-]{0,40}$/i.test(String(b.model || '')) ? String(b.model || '') : '';
    const effort = EFFORT_RE.test(String(b.effort || '')) ? String(b.effort || '') : '';
    const lc = lastChoiceFor(toRoot, agent);
    const job = { id: `j${++jobSeq}-${Date.now().toString(36)}`, agent, text: prompt, cwd: conv.cwd && fs.existsSync(conv.cwd) ? conv.cwd : defaultCwd(), mode, model: model || lc.model, effort: effort || lc.effort, attachments: [], resumeId: null, fork: false, status: 'new', createdAt: new Date().toISOString(), relayFrom: fromRoot || 'user', kind: 'relay' };
    attachToConversation(job, toRoot, false);
    enqueue(job);
    return json(res, 200, { jobId: job.id, agent, toRoot, toName: conv.name || '' });
  }
  if (req.method === 'POST' && url.pathname === '/api/fork') {
    // Fork a conversation into a new, independent one. Claude: the latest Claude session is forked natively (whole context, unless a cut point is given);
    // otherwise the record up to the cut point is handed to a fresh session of the chosen model.
    let b; try { b = JSON.parse(await readBody(req) || '{}'); } catch (e) { return json(res, 400, { error: 'bad json' }); }
    const root = rootOf(String(b.root || '')); if (!root) return json(res, 400, { error: 'root required' });
    refresh();
    const conv = findConversation(root); if (!conv) return json(res, 404, { error: T('대화를 찾을 수 없습니다') });
    const members = membersOf(root); for (const m of conv.members) members.add(m);
    const text = String(b.text || '').trim() || '이 대화를 여기서 포크했다. 지금까지의 상태를 한 줄로 확인하고, 이어서 진행할 준비가 됐다고 답해.';
    const agent = AGENTS.includes(b.agent) ? b.agent : asAgent((conv.agents || [])[0]);
    const cwd = String(b.cwd || conv.cwd || defaultCwd()); if (!fs.existsSync(cwd)) return json(res, 400, { error: T`폴더가 없습니다: ${cwd}` });
    const mode = asMode(b.mode);
    const model = /^[a-z0-9.\-]{0,40}$/i.test(String(b.model || '')) ? String(b.model || '') : '';
    const effort = EFFORT_RE.test(String(b.effort || '')) ? String(b.effort || '') : '';
    const cutTs = b.uptoTs ? String(b.uptoTs) : null;
    const job = { id: `j${++jobSeq}-${Date.now().toString(36)}`, agent, text, cwd, mode, model, effort, attachments: [], resumeId: null, fork: false, status: 'new', createdAt: new Date().toISOString(), forkFrom: root, cutTs, members, kind: 'fork' };
    if (agent === 'claude' && conv.latest && conv.latest.claude && !cutTs) { job.resumeId = conv.latest.claude; job.fork = true; }
    const name = String(b.name || '').trim().slice(0, 80) || `${conv.name || '대화'} (포크)`;
    job.forkName = name; job.forkSourceName = conv.name || '';
    enqueue(job);
    return json(res, 200, { jobId: job.id, agent, native: !!job.fork });
  }
  if (req.method === 'POST' && url.pathname === '/api/review') {
    let b; try { b = JSON.parse(await readBody(req) || '{}'); } catch (e) { return json(res, 400, { error: 'bad json' }); }
    const root = rootOf(String(b.root || '')); if (!root) return json(res, 400, { error: 'root required' });
    return json(res, 200, setConvReview(root, b));
  }
  if (req.method === 'POST' && url.pathname === '/api/snapshot') {
    let b; try { b = JSON.parse(await readBody(req) || '{}'); } catch (e) { return json(res, 400, { error: 'bad json' }); }
    const cwd = String(b.cwd || '').trim(); if (!cwd || !fs.existsSync(cwd)) return json(res, 400, { error: T('폴더가 없습니다') });
    if(shouldVersion(cwd)){try{versions.manifest(cwd);}catch(e){return json(res,400,{error:e.message});}}
    return json(res, 200, await takeSnapshot(cwd, { kind: 'manual', text: String(b.label || '수동 스냅샷').slice(0, 120) }));
  }
  if (req.method === 'POST' && url.pathname === '/api/restore') {
    let b; try { b = JSON.parse(await readBody(req) || '{}'); } catch (e) { return json(res, 400, { error: 'bad json' }); }
    return json(res, 200, await restoreSnapshot(String(b.id || ''), !!b.dry));
  }
  if (req.method === 'POST' && url.pathname === '/api/gitinit') {
    let b; try { b = JSON.parse(await readBody(req) || '{}'); } catch (e) { return json(res, 400, { error: 'bad json' }); }
    const cwd = String(b.cwd || '').trim(); if (!cwd || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) return json(res, 400, { error: T('폴더가 없습니다') });
    if(shouldVersion(cwd)){try{versions.manifest(cwd);}catch(e){return json(res,400,{error:e.message});}}
    if ((await git(['rev-parse', '--is-inside-work-tree'], { cwd })).code === 0) return json(res, 200, { ok: true, already: true });
    const r = await git(['init', '-q'], { cwd });
    return json(res, r.code === 0 ? 200 : 500, r.code === 0 ? { ok: true } : { error: T('git init 실패: {0}', r.err.slice(0, 200)) });
  }
  if (req.method === 'POST' && url.pathname === '/api/instructions') {
    let b; try { b = JSON.parse(await readBody(req) || '{}'); } catch (e) { return json(res, 400, { error: 'bad json' }); }
    const r = setInstructions(b);
    return json(res, r.error ? 400 : 200, r);
  }
  // ---- projects (docs/en/design/records-by-conversation.md ②): groups of folders, the project of each conversation, a new folder for a project ----
  if (url.pathname === '/api/projects' || url.pathname === '/api/conv-project' || url.pathname === '/api/project-folder') {
    if (!registry) return json(res, 503, { error: T('프로젝트 등록부를 쓸 수 없습니다') });
    if (req.method === 'GET' && url.pathname === '/api/projects') {
      try {
        const memo = new Map();
        const conversations = conversationList(true).map(c => { const a = registry.convProject(c.root); return { root: c.root, name: c.name, cwd: c.cwd, hidden: !!c.hidden, project: a ? a.group_id : convProjectOf(null, c.cwd, memo), set_by: a ? a.set_by : null }; });
        const count = {}; for (const c of conversations) if (c.project) count[c.project] = (count[c.project] || 0) + 1;
        const groups = registry.groups({ virtual: true }).map(g => ({ ...g, convCount: count[g.id] || 0 }));
        return json(res, 200, { groups, convs: registry.convs(), collisions: registry.claudeDirCollisions(), conversations, roles: require('../projects/project-registry').ROLES });
      } catch (e) { return json(res, 500, { error: e.message }); }
    }
    if (req.method !== 'POST') return json(res, 405, { error: T('POST만 받습니다') });
    let b; try { b = JSON.parse(await readBody(req) || '{}'); } catch (e) { return json(res, 400, { error: 'bad json' }); }
    // a registered folder seen as a project of its own (virtual group) becomes a real group before anything is added to it
    const realGroup = id => { const g = registry.group(String(id || '')); if (!g) throw new Error(T('프로젝트가 없습니다: {0}', id)); if (g.virtual) { registry.upsertGroup({ id: g.id, name: g.name, meta: { lazy: 1 } }); for (const p of g.paths) registry.addPath(g.id, p.path, p.role || 'main', p.registered_project || null); } return registry.group(g.id); };
    try {
      if (url.pathname === '/api/conv-project') {
        const root = b.root ? rootOf(String(b.root)) : ''; if (!root) return json(res, 400, { error: T('대화가 없습니다') });
        const group = b.group ? String(b.group) : null;
        const row = registry.setConvProject(root, group, 'user');
        if (group && turnCtx) { try { turnCtx.setProjectForConversation(root, group, { overwrite: true }); } catch (e) { /* the records keep their old value */ } }
        scheduleHookMap();
        return json(res, 200, { ok: true, conv: row });
      }
      if (url.pathname === '/api/project-folder') {
        const g = realGroup(b.group);
        let name = String(b.name || '').trim();
        if (!name || name === '.' || name === '..' || /[\\/:*?"<>|\x00-\x1f]/.test(name)) return json(res, 400, { error: T('폴더 이름에 쓸 수 없는 글자가 있습니다(\\ / : * ? " < > |)') });
        name = name.replace(/[. ]+$/, '').trim();
        if (!name || /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i.test(name)) return json(res, 400, { error: T('Windows에서 쓸 수 없는 폴더 이름입니다: {0}', name || String(b.name || '')) });
        // Claude Code names its memory folder after the path with every non-ASCII letter turned into '-': a Hangul-only name gets an ASCII tail
        if (!/[A-Za-z0-9]/.test(name)) name += '-' + (/[A-Za-z0-9]/.test(g.id) ? g.id : crypto.createHash('sha1').update(g.id).digest('hex').slice(0, 6));
        let base = b.base ? String(b.base).trim() : '';
        if (!base) {
          const own = g.paths.find(p => p.role === 'main' || p.role === 'dev');
          const dev = own || registry.groups().flatMap(x => x.paths).find(p => p.role === 'dev');
          base = dev ? path.dirname(dev.path) : path.dirname(APP_ROOT);
        }
        if (!path.isAbsolute(base)) return json(res, 400, { error: T('기준 폴더는 절대 경로여야 합니다') });
        try { if (!fs.statSync(base).isDirectory()) throw new Error('x'); } catch (e) { return json(res, 400, { error: T('기준 폴더가 없습니다: {0}', base) }); }
        const folder = path.join(base, name);
        if (fs.existsSync(folder)) return json(res, 409, { error: T('이미 있는 폴더입니다: {0}', folder) });
        fs.mkdirSync(folder);
        registry.addPath(g.id, folder, 'main');
        scheduleHookMap();
        return json(res, 200, { ok: true, folder, group: g.id });
      }
      const op = String(b.op || '');
      let result;
      if (op === 'upsertGroup') {
        let id = b.id ? String(b.id).trim() : '';
        const existing = id ? registry.group(id) : null;
        if (!id) { // a new project: an id from the name's ASCII letters, else a random one
          const slug = String(b.name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
          id = slug && !registry.group(slug) ? slug : (slug ? slug + '-' : 'p-') + crypto.randomBytes(3).toString('hex');
        }
        result = registry.upsertGroup({ id, name: b.name !== undefined ? b.name : existing?.name, parent: b.parent !== undefined ? (b.parent || null) : (existing?.parent || null), meta: b.meta !== undefined ? b.meta : undefined });
      } else if (op === 'removeGroup') result = registry.removeGroup(String(b.id || ''));
      else if (op === 'addPath') {
        const folder = String(b.folder || '').trim();
        if (!folder || !path.isAbsolute(folder)) return json(res, 400, { error: T('폴더는 절대 경로로 적어 주세요') });
        result = registry.addPath(realGroup(b.group).id, folder, b.role || 'main', b.registered || null);
      } else if (op === 'removePath') result = registry.removePath(String(b.folder || ''));
      else return json(res, 400, { error: T('알 수 없는 작업: {0}', op) });
      scheduleHookMap();
      return json(res, 200, { ok: true, result });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }
  if (req.method === 'POST' && url.pathname === '/api/setting') {
    let b; try { b = JSON.parse(await readBody(req) || '{}'); } catch (e) { return json(res, 400, { error: 'bad json' }); }
    if (b && b.sidePane && b.sidePane.remoteTerminal !== undefined && !isLoopback(req)) return json(res, 403, { error: T('이 PC에서 연 창에서만 바꿀 수 있습니다') }); // another device may not let itself type into this PC
    if (b && b.sidePane && typeof b.sidePane === 'object' && 'remoteBrowser' in b.sidePane && !isLoopback(req)) return json(res, 403, { error: T('이 PC에서 연 창에서만 바꿀 수 있습니다') }); // another device may not give itself the browser
    const r = applySetting(b); if (r.error) return json(res, 400, { error: r.error });
    return json(res, 200, { ok: true, settings: sessions.settings });
  }
  if (req.method === 'POST' && url.pathname === '/api/debate') {
    let b; try { b = JSON.parse(await readBody(req) || '{}'); } catch (e) { return json(res, 400, { error: 'bad json' }); }
    const topic = String(b.topic || '').trim(); if (!topic) return json(res, 400, { error: T('주제가 비어 있습니다') });
    const rounds = Math.min(Math.max(parseInt(b.rounds, 10) || 1, 1), 5);
    const cwd = String(b.cwd || defaultCwd()); if (!fs.existsSync(cwd)) return json(res, 400, { error: T`폴더가 없습니다: ${cwd}` });
    const d = { id: `d${++debateSeq}-${Date.now().toString(36)}`, topic, rounds, first: asAgent(b.first), second: asAgent(b.second, other(asAgent(b.first))), style: b.style === 'coop' ? 'coop' : 'debate', cwd, tools: b.tools === 'work' ? 'work' : b.tools === 'read' ? 'read' : 'none', mode: b.tools === 'work' ? (b.mode === 'auto' || b.mode === 'bypass' ? b.mode : 'safe') : 'readonly',
      models: Object.fromEntries(AGENTS.map(a => [a, /^[a-z0-9.\-]{0,40}$/i.test(String(b[a + 'Model'] || '')) ? String(b[a + 'Model'] || '') : ''])),   // claudeModel, codexModel, antigravityModel
      efforts: Object.fromEntries(AGENTS.map(a => [a, EFFORT_RE.test(String(b[a + 'Effort'] || '')) ? String(b[a + 'Effort'] || '') : ''])) };
    /* with a conversation selected (and "이어서" on) the debate goes on inside it, like any other send; otherwise it starts its own conversation */
    if (b.sessionId) { const root = rootOf(String(b.sessionId)); if (root && findConversation(root)) { d.root = root; d.attached = true; } }
    startDebate(d);
    return json(res, 200, { id: d.id, turns: rounds * 2, tools: d.tools, mode: d.mode, root: d.root || null });
  }
  if (req.method === 'POST' && url.pathname === '/api/debate/stop') {
    let b; try { b = JSON.parse(await readBody(req) || '{}'); } catch (e) { return json(res, 400, { error: 'bad json' }); }
    return json(res, 200, { ok: stopDebate(String(b.id || '')) });
  }
  if (req.method === 'POST' && url.pathname === '/api/open') {
    if (!isLoopback(req)) return json(res, 403, { error: T('이 PC의 창에서만 열 수 있습니다') });
    let b; try { b = JSON.parse(await readBody(req) || '{}'); } catch (e) { return json(res, 400, { error: 'bad json' }); }
    const sessionId = String(b.sessionId || ''); if (!/^[0-9a-f][0-9a-f-]{19,63}$/i.test(sessionId)) return json(res, 400, { error: 'session id' }); // a UUID; bounded so it can never overflow a command line
    return json(res, 200, await openElsewhere({ agent: asAgent(b.agent), sessionId, cwd: String(b.cwd || ''), target: b.target === 'app' ? 'app' : 'terminal' })); // a hand-over to the Claude app answers once the app has registered the session
  }
  if (req.method === 'POST' && url.pathname === '/api/flag') {
    let b; try { b = JSON.parse(await readBody(req) || '{}'); } catch (e) { return json(res, 400, { error: 'bad json' }); }
    const root = rootOf(String(b.root || ''));
    if (!root) return json(res, 400, { error: 'root required' });
    return json(res, 200, setConvFlags(root, b));
  }
  if (req.method === 'POST' && url.pathname === '/api/delete') { // deleting a conversation for good (the page asks first); not offered to the models
    let b; try { b = JSON.parse(await readBody(req) || '{}'); } catch (e) { return json(res, 400, { error: 'bad json' }); }
    const id = String(b.root || ''); if (!/^[\w-]{8,80}$/.test(id)) return json(res, 400, { error: 'root required' });
    const r = await deleteConversation(rootOf(id));
    return json(res, r.status || 200, r);
  }
  if (req.method === 'POST' && url.pathname === '/api/name') {
    let b; try { b = JSON.parse(await readBody(req) || '{}'); } catch (e) { return json(res, 400, { error: 'bad json' }); }
    const root = rootOf(String(b.root || ''));
    if (!root) return json(res, 400, { error: 'root required' });
    return json(res, 200, setConvName(root, b.name));
  }
  if (url.pathname === '/api/split-sends') { // GET: batches left as separate conversations; POST: put each of them into one conversation
    const list = splitSends();
    if (req.method !== 'POST') return json(res, 200, { batches: list });
    let n = 0; for (const x of list) for (const f of x.from) if (linkConversations(f, x.into, 'split-sends')) n++;
    if (n) broadcast('conv.renamed', {});
    return json(res, 200, { ok: true, merged: n, batches: list });
  }
  if (req.method === 'POST' && url.pathname === '/api/link') { // put the conversation of `session` into the conversation of `into`; without `into`, take `session` back out
    let b; try { b = JSON.parse(await readBody(req) || '{}'); } catch (e) { return json(res, 400, { error: 'bad json' }); }
    const id = String(b.session || ''), into = String(b.into || '');
    if (!/^[\w-]{8,80}$/.test(id) || (into && !/^[\w-]{8,80}$/.test(into))) return json(res, 400, { error: 'session id' });
    if (!into) {
      if (!sessions.links[id]) return json(res, 200, { ok: true, changed: false });
      const was = sessions.links[id]; delete sessions.links[id]; saveSessions(); mergeNote({ from: id, into: null, was, by: 'link' });
      broadcast('conv.renamed', {});
      return json(res, 200, { ok: true, changed: true });
    }
    if (!findConversation(rootOf(id)) || !findConversation(rootOf(into))) return json(res, 404, { error: T('그런 대화가 없습니다') });
    const changed = linkConversations(id, into, 'link');
    if (changed) broadcast('conv.renamed', {});
    return json(res, 200, { ok: true, changed, root: rootOf(into) });
  }
  if (req.method === 'POST' && url.pathname === '/api/reset') { // "새 대화": forget this folder's last session, for one model or for each model of a batch
    let b; try { b = JSON.parse(await readBody(req) || '{}'); } catch (e) { return json(res, 400, { error: 'bad json' }); }
    const list = Array.isArray(b.agents) && b.agents.length ? b.agents.filter(a => AGENTS.includes(a)) : [asAgent(b.agent)];
    for (const agent of list) delete sessions.byFolder[skey(agent, String(b.cwd || defaultCwd()))];
    saveSessions();
    return json(res, 200, { ok: true });
  }
  if (url.pathname === '/' || url.pathname === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(PAGE);
  }
  res.writeHead(404); res.end('not found');
  } catch (err) {
    console.error('HTTP 요청 처리 오류:', req.method, req.url, err && err.stack || err);
    if (!res.headersSent) {
      return json(res, 500, { error: T('서버 내부 오류: {0}', err && err.message || String(err)) });
    }
    try { res.end(); } catch {}
  }
});

const PAGE = require('./chat-page').loadChatPage(WEB_DIR);

server.listening || whenPortFree(() => server.listen(PORT, HOSTNAME, () => {
  console.log(`ACC Studio: http://${HOSTNAME === '0.0.0.0' ? 'localhost' : HOSTNAME}:${PORT}  (기록: ${LOG})`);
  console.log(`claude: ${CLAUDE_BIN}\ncodex: ${CODEX_BIN}\nantigravity: ${AGY_BIN} (${AGY_PRINT ? 'print 모드: 승인 카드 없음' : 'ACP'})\n기본 폴더: ${defaultCwd()}`);
  if (LAN) {
    console.log('다른 기기에서 열기(같은 네트워크): ' + (lanAddresses().map(a => `http://${a.address}:${PORT}`).join('  ') || '(네트워크 주소 없음)'));
    console.log(`비밀번호: ${TOKEN_FILE} 파일의 한 줄 (다른 기기에서 처음 열 때 한 번 입력)`);
  }
  if (versions) setImmediate(async () => {
    try {
      for (const {p} of versions.db.prepare('SELECT p FROM studio_projects').all()) {
        try {
          const health = await require('../studio/ops/studio-ops-health').doctor(versions.studio,p,{coordinator:cluster});
          if (health.status !== 'healthy') console.warn('Studio 기동 점검',p,health.status,health.drifts.length,health.warnings.length);
        } catch(e) {console.warn('Studio 점검 실패',p,e.message);}
      }
    } catch(e) {console.warn('Studio 기동 점검 실패',e.message);}
  });
  // Projects: the hooks' map, then (once per state folder, guarded inside) the seed and the correction of past records
  // (src/projects/records-migration.js). It never stops the server and does not hold restarts: every write is additive and idempotent, and
  // 'records-v1' is marked only at the end, so a restart that cuts it short just runs it again at the next start.
  // The synchronous part (seed, conversation assignments) runs here, before the first request is served; only the rest (git logs) runs later.
  if (registry) (() => {
    scheduleHookMap();
    let mig = null; try { mig = require('../projects/records-migration'); } catch (e) { console.warn('기록 정정 모듈을 읽지 못했습니다:', e.message); return; }
    if (!mig || typeof mig.runRecordsMigration !== 'function') return;
    const db = versions ? versions.db : registry.db;
    let done = false; try { done = !!db.prepare("SELECT 1 FROM migrations WHERE id='records-v1'").get(); } catch (e) { done = false; } // already corrected: skip collecting the conversations
    (async () => {
      try {
        const conversations = done ? [] : conversationList(true, 1e9).map(c => ({ root: c.root, name: c.name, cwd: c.cwd, sessions: c.members.slice() }));
        const repos = versions ? versions.listRegisteredProjects().filter(r => r.auto_push && r.folder).map(r => ({ projectId: r.project_id, folder: r.folder })) : [];
        const report = await mig.runRecordsMigration({ db, tc: turnCtx, registry, conversations, repos, stateDir: STATE_DIR, log: (...a) => console.log('[기록 정정]', ...a) });
        if (report) console.log('지난 작업 기록 정정을 마쳤습니다:', path.join(STATE_DIR, 'records-migration-report.md'));
      } catch (e) { console.warn('지난 작업 기록 정정 실패:', e && e.message); }
      finally { scheduleHookMap(); }
    })();
  })();
  if (TRUST_PROXY) console.log(`외부 프록시 모드(--proxy): ${reqTrust.defaultTrusted ? '이 PC와 사설망 주소' : 'AGENTCHAT_TRUSTED_PROXIES의 주소와 이 PC'}에서 온 요청은 접속 주소를 ${reqTrust.ipHeader === 'x-forwarded-for' ? 'X-Forwarded-For의 마지막 값' : reqTrust.ipHeader}에서 읽고, https로 전달되면 Secure 쿠키를 씁니다.`);
  if (reqTrust.badTrusted.length) console.warn(`AGENTCHAT_TRUSTED_PROXIES에서 주소로 읽지 못해 뺀 값: ${reqTrust.badTrusted.join(', ')}`);
  console.log(`로그인 제한: 한 주소에서 15분 안에 10회 틀리면 그 주소를 15분 잠급니다${LOGIN_GLOBAL_LIMIT ? `. 모든 주소를 합쳐 ${LOGIN_GLOBAL_LIMIT}회면 15분 동안 다른 기기의 로그인을 모두 막습니다` : ''}. 전달 헤더가 붙었거나 주소창 이름이 localhost가 아닌 요청은 이 PC에서 왔어도 비밀번호를 요구합니다.`);
  if (TUNNEL_PORT) {
    const tunnel = http.createServer(server.listeners('request')[0]);
    tunnel.on('error', e => console.error(`터널 포트 ${TUNNEL_PORT} 을 열지 못했습니다(${e.code || e.message}). 터널이 이 포트로 보내는 요청은 닿지 않습니다.`));
    tunnel.listen(TUNNEL_PORT, '127.0.0.1', () => console.log(`터널 포트: 127.0.0.1:${TUNNEL_PORT} — 이 포트로 들어온 요청은 모두 다른 기기로 보고 비밀번호를 요구합니다. 이 PC의 터널(Tailscale Funnel 등)은 이 포트로 보내세요.`));
  }
}));
