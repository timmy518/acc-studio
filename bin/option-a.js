'use strict';
// Option A Main Server Launcher (PC Native Main Server + Local SSD VCS State + NAS Materials & Auto-Backup).
// - Runs Claude / Codex / Antigravity directly on this PC (zero remote relay bugs, full native ACP / app-server / approval cards / MCP).
// - Keeps SQLite WAL / FTS5 / jj / Dolt on fast local SSD (%LOCALAPPDATA%\agentchat-vcs-local\state) for 100% crash-safe integrity.
// - Backs up to a local folder by default (<local data>/backups); when a NAS is mounted it is added as a second backup
//   location (AGBK03 path-only integrity mode), and the materials catalog moves there.
// - Supports LAN + Synology Reverse Proxy (--lan --proxy) with one-way scrypt login hash + one-time external recovery code.
require('../src/server/launch-guard').checkNode();
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vault = require('../src/auth/secret-vault');
const loginAuth = require('../src/auth/login-auth');

function defaultLocalRoot() {
  if (process.env.AGENTCHAT_LOCAL_DATA) return path.resolve(process.env.AGENTCHAT_LOCAL_DATA);
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    return path.join(process.env.LOCALAPPDATA, 'agentchat-vcs-local');
  }
  return path.join(os.homedir(), '.local', 'share', 'agentchat-vcs-local');
}

const localRoot = defaultLocalRoot();
const area = path.join(localRoot, 'projects');
const defaultProj = path.join(area, 'default');
const history = path.join(localRoot, 'handoff');
const state = path.join(history, 'state');
const accessDir = path.join(localRoot, 'access');

// Prefer NAS mount for large materials & backups when available, falling back to localRoot cleanly
const nasRoot = (process.env.AGENTCHAT_NAS_ROOT || '').trim();
const nasReady = !!(nasRoot && fs.existsSync(nasRoot));
const library = nasReady ? path.join(nasRoot, 'data', 'materials') : path.join(localRoot, 'materials');
const catalog = nasReady ? path.join(nasRoot, 'data', 'nas-catalog') : path.join(localRoot, 'nas-catalog');
const backupDir = (process.env.AGENTCHAT_NAS_BACKUP_DIR || (nasReady ? path.join(nasRoot, 'backups') : '')).trim();

for (const dir of [area, defaultProj, history, state, library, catalog, path.join(localRoot, 'pending'), accessDir]) {
  fs.mkdirSync(dir, { recursive: true });
}
if (backupDir) {
  try { fs.mkdirSync(backupDir, { recursive: true }); } catch {}
}

const seed = (p, body) => { try { fs.writeFileSync(p, body, { flag: 'wx' }); } catch (e) { if (e.code !== 'EEXIST') throw e; } };
seed(path.join(defaultProj, 'work-context.json'), JSON.stringify({ project_id: 'default' }, null, 2) + '\n');
seed(path.join(history, 'handoff.jsonl'), '');
seed(path.join(state, 'webchat-sessions.json'), JSON.stringify({ byFolder: {}, settings: { autoName: false, snapshots: false } }));

// Migrate existing one-way scrypt login hash from NAS deployment if present and local doesn't have one yet
const localAuthFile = loginAuth.authFilePath(state);
if (!fs.existsSync(localAuthFile) && nasReady) {
  const nasAuth = path.join(nasRoot, 'data', 'handoff', 'state', 'login-auth.json');
  if (fs.existsSync(nasAuth)) {
    try { fs.copyFileSync(nasAuth, localAuthFile); } catch {}
  }
}

// Auto-configure NAS automatic backup in path-only integrity mode (AGBK03) if not configured yet
if (backupDir && fs.existsSync(backupDir) && !fs.existsSync(vault.backupSettingsPath(state))) {
  try {
    vault.saveBackupSettings(state, { directory: backupDir, encryptArchive: false, enabled: true });
  } catch {}
}

const port = String(process.env.PORT || 47862);
const useHashAuth = loginAuth.authStatus(state).hasPassword;

Object.assign(process.env, {
  WORK_VERSION_AREA: area,
  WORK_VERSION_LIBRARY: library,
  WORK_ALLOW_ANY_FOLDER: '1',
  NAS_CATALOG_DIR: catalog,
  AGENTS_HANDOFF_DIR: history,
  AGENTS_HANDOFF_PENDING: path.join(localRoot, 'pending'),
  AGENTS_HANDOFF_LOG: path.join(history, 'handoff.jsonl'),
  AGENTS_STATE_DIR: state,
  AGENTS_DEFAULT_CWD: defaultProj,
  LIVE_VIEW_HOST: process.env.LIVE_VIEW_HOST || '0.0.0.0',
  LIVE_VIEW_PROXY: '1',
  LIVE_VIEW_TOKEN_DIR: accessDir,
  PORT: port
});
if (useHashAuth) process.env.LIVE_VIEW_AUTH_MODE = 'hash';
for (const k of ['AGENT_CHAT_JOB', 'AGENT_CHAT_PORT', 'LIVE_VIEW_TOKEN', 'AGENTS_HANDOFF_SKIP', 'CLUSTER_ROLE']) { // API keys: live-view.js removes them (src/server/launch-guard.js)
  delete process.env[k];
}

console.log(`[Option A PC Server] port=${port} localState=${state} nasBackup=${backupDir || '(local only)'} auth=${useHashAuth ? 'scrypt-hash' : 'token-file'}`);
process.argv = [process.execPath, path.resolve(__dirname, '..', 'src', 'server', 'live-view.js'), port, '--lan', '--proxy'];
require('../src/server/live-view.js');
