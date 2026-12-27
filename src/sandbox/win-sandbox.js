'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { T } = require('../server/i18n');
const { CS_SOURCE, CS_HASH } = require('./win-sandbox-source');

const nonce = () => crypto.randomBytes(6).toString('hex');
const failure = error => ({ ok: false, error: error.message || String(error) });

function profileNameFor(convKey) {
  return 'AccStudio.Sb.' + crypto.createHash('sha256').update(String(convKey || 'default')).digest('hex').slice(0, 16);
}

function createWinSandboxPipeName(jobId) {
  const safeJobId = String(jobId || 'job').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);
  return 'acc-mcp-' + safeJobId + '-' + nonce();
}

function findCsc() {
  if (process.platform !== 'win32') return null;
  const compiler = path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  return fs.existsSync(compiler) ? compiler : null;
}

function invoke(file, args, cwd) {
  const result = spawnSync(file, args, { cwd, windowsHide: true, encoding: 'utf8', timeout: 60000 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error((result.stderr || result.stdout).trim() || path.basename(file) + ' failed');
}

function absolute(dir) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) throw new Error('Expected an absolute directory path');
  return path.resolve(dir);
}

// Check every ancestor, including existing directories inside the writable
// home. A previous turn must not redirect a privileged copy via a junction.
function directory(dir, create = false) {
  const full = absolute(dir);
  const parent = path.dirname(full);
  if (parent !== full) directory(parent, create);
  let stat = fs.lstatSync(full, { throwIfNoEntry: false });
  if (!stat && create) {
    try { fs.mkdirSync(full, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    stat = fs.lstatSync(full);
  }
  if (!stat?.isDirectory() || stat.isSymbolicLink()) throw new Error('Unsafe or missing sandbox directory: ' + full);
  return full;
}

function atomicWrite(file, data) {
  const tmp = file + '.' + nonce() + '.tmp';
  try {
    fs.writeFileSync(tmp, data, { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, { force: true }); }
}

function ensureWinSandboxBinary(stateDir) {
  try {
    if (process.platform !== 'win32') throw new Error('Windows sandbox requires Windows');
    const compiler = findCsc();
    if (!compiler) throw new Error('The x64 .NET Framework C# compiler (csc.exe) was not found');
    const dir = directory(path.join(absolute(stateDir), 'sandbox-bin'), true);
    const binPath = path.join(dir, 'acc-sandbox-' + CS_HASH.slice(0, 10) + '.exe');
    const cached = fs.lstatSync(binPath, { throwIfNoEntry: false });
    if (cached && !cached.isFile()) throw new Error('Invalid sandbox executable');
    if (!cached) {
      const tmp = path.join(dir, 'build-' + nonce());
      try {
        fs.writeFileSync(tmp + '.cs', CS_SOURCE, { flag: 'wx', mode: 0o600 });
        invoke(compiler, ['/nologo', '/target:exe', '/optimize+', '/platform:x64', '/langversion:5',
          '/out:' + tmp + '.exe', tmp + '.cs'], dir);
        try { fs.renameSync(tmp + '.exe', binPath); } catch (error) {
          // A concurrent compiler may have published and opened the same binary.
          if (!fs.lstatSync(binPath, { throwIfNoEntry: false })?.isFile()) throw error;
        }
      } finally {
        fs.rmSync(tmp + '.cs', { force: true });
        fs.rmSync(tmp + '.exe', { force: true });
      }
    }
    return { available: true, binPath };
  } catch (error) {
    return { available: false, binPath: null, error: error.message };
  }
}

// Some Node MSI installs omit ALL APPLICATION PACKAGES and a standard
// user cannot edit Program Files. The launcher can start Node there, but
// an AppContainer cannot subsequently open it to launch its own helpers.
// Cache a single read/execute-only copy per installed version, never a
// hard link (changing its ACL would change the installed executable too).
function sandboxNode(base) {
  const stat = fs.statSync(process.execPath);
  const key = crypto.createHash('sha256').update(JSON.stringify([process.execPath, stat.size, stat.mtimeMs]))
    .digest('hex').slice(0, 16);
  const dir = directory(path.join(base, 'runtime', key), true);
  const exe = path.join(dir, 'node.exe');
  const cached = fs.lstatSync(exe, { throwIfNoEntry: false });
  if (cached && (!cached.isFile() || cached.size !== stat.size || cached.nlink !== 1)) {
    throw new Error('Invalid cached Node executable');
  }
  if (!cached) {
    const tmp = path.join(dir, nonce() + '.tmp');
    try {
      fs.copyFileSync(process.execPath, tmp, fs.constants.COPYFILE_EXCL);
      fs.renameSync(tmp, exe);
    } finally { fs.rmSync(tmp, { force: true }); }
  }
  return exe;
}

function limits(maxProcs, memMb, cwd) {
  const args = ['--max-procs', String(maxProcs), '--mem-mb', String(memMb)];
  if (cwd) args.push('--cwd', absolute(cwd));
  return args;
}

function buildHostJobArgs({ maxProcs = 256, memMb = 0, cwd, exe, args = [] }) {
  return ['run', '--tier', 'host', ...limits(maxProcs, memMb, cwd), '--', exe, ...args];
}

const AUTH_FILES = {
  claude: ['.claude.json', '.claude/.credentials.json'],
  codex: ['.codex/auth.json', '.codex/config.toml'],
  antigravity: ['.gemini/config/config.json', '.gemini/antigravity-cli/settings.json',
    '.gemini/oauth_creds.json', '.gemini/antigravity-cli/auth.json', '.gemini/antigravity-cli/tokens.json'],
};

const WIN_ENV = new Set([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'SYSTEMDRIVE', 'OS', 'PROCESSOR_ARCHITECTURE',
  'PROCESSOR_IDENTIFIER', 'PROCESSOR_LEVEL', 'PROCESSOR_REVISION', 'NUMBER_OF_PROCESSORS', 'LANG', 'LC_ALL',
  'TERM', 'TZ', 'TEMP', 'TMP', 'USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'NPM_CONFIG_CACHE',
  'PIP_CACHE_DIR', 'NUGET_PACKAGES', 'MCP_TOOL_TIMEOUT', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME',
  'AGENT_CHAT_CONV', 'AGENT_CHAT_PROMPT_SOURCE', 'AGENT_CHAT_PROJECT', 'AGENT_CHAT_AGENT', 'AGENT_CHAT_MODEL',
  'AGENT_CHAT_COMMIT_AUTHOR', 'AGENT_CHAT_COMMIT_OWNER', 'AGENT_CHAT_COMMIT_CREDIT',
  'AGENT_CHAT_PORT', 'AGENT_CHAT_JOB', 'AGENT_CHAT_KEY', 'AGENT_CHAT_MAX_WAIT', 'AGENT_CHAT_COMMAND',
  'AGENT_CHAT_TURN_CONTEXT', 'AGENT_CHAT_SETTINGS', 'AGENT_CHAT_GEMINI', 'AGENT_CHAT_TERMINAL',
  'AGENT_CHAT_BROWSER', 'AGENT_CHAT_SANDBOX', 'AGENT_CHAT_SANDBOX_TIER', 'AGENT_CHAT_SANDBOX_NODE',
  'AGENT_CHAT_PIPE', 'WORK_BRANCH_KEY', 'WORK_CAP', 'WORK_CONTEXT_INDEX',
]);

function pickSafeWinEnv(env) {
  const safe = {};
  for (const [key, value] of Object.entries(env || {})) {
    if (WIN_ENV.has(key.toUpperCase()) && typeof value === 'string') safe[key.toUpperCase()] = value;
  }
  return safe;
}

// Profiles store credentials directly under CODEX_HOME / CLAUDE_CONFIG_DIR.
// A supplied user home instead has the usual .codex / .claude subdirectories.
function authFiles(agent, { accountAuthDir, homeDir, accountId = 'auto' } = {}) {
  const selected = !!accountId && accountId !== 'auto';
  const unavailable = () => Error(T('이 계정을 사용할 수 없습니다. AI 계정 관리에서 로그인과 실행 PC를 확인하세요.'));
  if (selected && !accountAuthDir && !homeDir) throw unavailable();
  const source = absolute(accountAuthDir || homeDir || os.homedir());
  if (selected && !path.relative(source, os.homedir())) throw unavailable();
  const files = new Map();
  for (const relative of AUTH_FILES[agent] || []) {
    const short = relative.replace(/^\.(?:claude|codex|gemini)\//, '');
    const candidates = accountAuthDir || selected ? [short, relative] : [relative];
    for (const name of new Set(candidates)) {
      const file = path.join(source, name);
      try {
        const stat = fs.lstatSync(file, { throwIfNoEntry: false });
        if (!stat) continue;
        directory(path.dirname(file));
        if (!stat.isFile() || stat.nlink !== 1 || (selected && !stat.size)) throw unavailable();
        fs.accessSync(file, fs.constants.R_OK);
        files.set(relative, file);
        break;
      } catch {
        if (selected) throw unavailable();
      }
    }
  }
  if (selected && ![...files.keys()].some(name => /(?:^|\/)(?:\.credentials|auth|oauth_creds|tokens)\.json$/.test(name))) {
    throw unavailable();
  }
  return files;
}

function provisionHome(sandboxHome, agent, files) {
  const dirs = {};
  for (const dir of ['home', 'appdata', 'localappdata', 'temp', 'npm-cache', 'pip-cache', 'nuget']) {
    dirs[dir] = directory(path.join(sandboxHome, dir), true);
  }
  for (const relative of AUTH_FILES[agent] || []) {
    const target = path.join(dirs.home, relative);
    if (files.has(relative)) {
      directory(path.dirname(target), true);
      atomicWrite(target, fs.readFileSync(files.get(relative)));
    } else if (fs.existsSync(path.dirname(target))) {
      directory(path.dirname(target));
      fs.rmSync(target, { force: true });
    }
  }
  return {
    USERPROFILE: dirs.home, HOME: dirs.home, APPDATA: dirs.appdata, LOCALAPPDATA: dirs.localappdata,
    TEMP: dirs.temp, TMP: dirs.temp, NPM_CONFIG_CACHE: dirs['npm-cache'], PIP_CACHE_DIR: dirs['pip-cache'],
    NUGET_PACKAGES: dirs.nuget, CODEX_HOME: path.join(dirs.home, '.codex'),
    CLAUDE_CONFIG_DIR: path.join(dirs.home, '.claude'),
  };
}

function inside(root, file) {
  const rel = path.relative(root, file);
  return !rel || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
}

// Both adapters copy the blocked list before checking cwd again. Carry an
// exact, server-verified exception with it, never remove a whole state root.
class VerifiedCheckout {
  constructor(cwd, roots, tokenDir) {
    this.cwd = cwd;
    this.roots = roots;
    this.tokenDir = tokenDir;
  }
}

function verifiedCheckout(dir, isVerifiedCopy, workStateDir, stateDir, tokenDir) {
  if (!workStateDir || typeof isVerifiedCopy !== 'function') return null;
  try {
    const work = path.resolve(workStateDir);
    const cwd = path.resolve(dir);
    if (!inside(work, cwd) || !path.relative(work, cwd)) return null;
    const real = fs.realpathSync.native(directory(dir));
    if (path.relative(cwd, real) || isVerifiedCopy(real) !== true) return null;
    const roots = [work];
    // Work state can be the main state directory or live below it.
    if (stateDir && inside(stateDir, work)) roots.push(path.resolve(stateDir));
    return new VerifiedCheckout(real, roots, tokenDir);
  } catch { return null; }
}

// Apply the same checks to lexical paths and their filesystem targets. A
// parent of a secret directory exposes the secret as surely as a child does.
function isForbiddenSandboxCwd(dir, blockedDirs = []) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir) || /^[\\/]{2}/.test(dir)) return true;
  const home = os.homedir();
  const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const roaming = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const checkout = blockedDirs.find(d => d instanceof VerifiedCheckout);
  const stateDirs = [...blockedDirs.filter(d => d !== checkout), process.env.WORK_VERSION_STATE_DIR].filter(Boolean);
  const privateDirs = [
    checkout?.tokenDir, process.env.LIVE_VIEW_TOKEN_DIR,
    ...['.ssh', '.gnupg', '.aws', '.mozilla', '.config/google-chrome', '.config/chromium',
      '.config/microsoft-edge', '.config/BraveSoftware', 'Library/Application Support/Google/Chrome',
      'Library/Application Support/Firefox', 'Library/Safari'].map(p => path.join(home, p)),
    ...['Google/Chrome/User Data', 'Microsoft/Edge/User Data', 'Chromium/User Data',
      'BraveSoftware/Brave-Browser/User Data', 'Mozilla/Firefox/Profiles'].map(p => path.join(local, p)),
    path.join(roaming, 'Mozilla/Firefox/Profiles'), path.join(roaming, 'Opera Software'),
  ].filter(Boolean);
  function paths(p) {
    const full = path.resolve(p);
    try { return [full, fs.realpathSync.native(full)]; }
    catch (e) { if (e.code === 'ENOENT') return [full]; throw e; }
  }
  try {
    const targets = paths(dir);
    if (targets.some(p => p === path.parse(p).root || paths(home).some(h => inside(p, h)) ||
        /(?:^|[\\/])\.(?:ssh|gnupg|aws)(?:[\\/]|$)/i.test(p))) return true;
    const overlaps = d => paths(d).some(b => targets.some(p => inside(b, p) || inside(p, b)));
    if (privateDirs.some(overlaps)) return true;
    const verified = checkout && targets.length === 2 && targets.every(p => !path.relative(checkout.cwd, p));
    return stateDirs.some(d => !(verified && checkout.roots.some(root => !path.relative(root, d))) && overlaps(d));
  } catch { return true; }
}

function sandboxCwd(dir, blockedDirs) {
  if (isForbiddenSandboxCwd(dir, blockedDirs)) {
    throw Error(T('이 폴더는 격리할 수 없습니다. 프로젝트 하위 폴더를 선택하거나 격리 설정을 직접 Host로 변경하세요.'));
  }
  return directory(dir);
}

function publicFolder(stateDir, dir) {
  return sandboxCwd(dir, [stateDir]);
}

function stageAttachments(stateDir, attachments, container = false) {
  const attachmentMap = {};
  let dir;
  const close = () => { if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); };
  try {
    for (const item of attachments || []) {
      const file = typeof item === 'string' ? item : item?.path;
      if (!file || !path.isAbsolute(file) || Object.hasOwn(attachmentMap, file)) continue;
      directory(path.dirname(file));
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.nlink !== 1 || /[:\x00-\x1f]/.test(path.basename(file))) {
        throw Error('Invalid sandbox attachment');
      }
      if (!dir) {
        const base = directory(path.join(absolute(stateDir), 'sandbox', 'attachments'), true);
        dir = fs.mkdtempSync(path.join(base, 'turn-'));
      }
      const name = nonce() + '-' + path.basename(file);
      const copy = path.join(dir, name);
      fs.copyFileSync(file, copy, fs.constants.COPYFILE_EXCL);
      attachmentMap[file] = container ? '/run/acc-attachments/' + name : copy;
    }
    return { dir, attachmentMap, close };
  } catch (error) { close(); throw error; }
}

// The server calls these synchronously. Persist intent before giving the
// runner a path so even a killed or partially started turn can be cleaned up.
const activeHomes = new Map();

function grants(stateDir, sidName) {
  if (!/^[a-zA-Z0-9._ -]{1,64}$/.test(sidName)) throw new Error('Invalid sandbox profile');
  const binary = ensureWinSandboxBinary(stateDir);
  if (!binary.available) throw new Error(binary.error);
  const base = directory(path.join(stateDir, 'sandbox'), true);
  const file = path.join(base, 'grants.json');
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error('Invalid grants file');
  const records = stat ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  // Older releases stored an array directly under the conversation SID.
  const prior = Object.hasOwn(records, sidName) ? records[sidName] : null;
  const meta = Array.isArray(prior) ? {} : { ...prior };
  const entries = new Map();
  for (const item of (Array.isArray(prior) ? prior : meta.entries || [])) {
    entries.set(absolute(item.path).toLowerCase(), item);
  }
  const save = (remove = false) => {
    if (remove || (!entries.size && !meta.owner)) delete records[sidName];
    else Object.defineProperty(records, sidName, {
      value: { ...meta, entries: [...entries.values()] }, enumerable: true, configurable: true,
    });
    atomicWrite(file, JSON.stringify(records, null, 2) + '\n');
  };
  function run(command, ...args) {
    invoke(binary.binPath, [command, '--sid-name', sidName, ...args], base);
  }
  function revoke(dir) {
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (stat) {
      if (stat.isFile() && entries.get(dir.toLowerCase())?.mode === 'deny') {
        directory(path.dirname(dir));
        run('revoke', '--path', dir);
      } else run('revoke', '--path', directory(dir));
    }
    entries.delete(dir.toLowerCase());
  }
  return { base, binPath: binary.binPath, records, meta, entries, save, run, revoke };
}

function grantFolder(stateDir, sidName, folderPath, mode = 'rx', convKey = '') {
  try {
    if (!['rw', 'rx'].includes(mode)) throw new Error('Invalid sandbox grant mode');
    const profile = grants(stateDir, sidName || profileNameFor(convKey));
    if (convKey) profile.meta.owner ||= profileNameFor(convKey);
    const dir = publicFolder(stateDir, folderPath);
    const key = dir.toLowerCase();
    if (profile.entries.get(key)?.mode === 'deny') throw new Error('Protected sandbox path');
    profile.entries.set(key, { path: dir, mode });
    profile.save();
    profile.run('grant', '--mode', mode, '--path', dir);
    return { ok: true };
  } catch (error) { return failure(error); }
}

function revokeFolder(stateDir, sidName, folderPath, convKey = '') {
  try {
    const profile = grants(stateDir, sidName || profileNameFor(convKey));
    profile.revoke(absolute(folderPath));
    profile.save();
    return { ok: true };
  } catch (error) { return failure(error); }
}

function removeSandboxDir(base, subdir, key) {
  if (!key) return;
  const parent = path.join(base, subdir);
  const target = path.resolve(parent, key);
  if (path.dirname(target) !== parent || path.basename(target) !== key) throw Error('Invalid sandbox cleanup path');
  if (fs.lstatSync(target, { throwIfNoEntry: false })) {
    directory(target);
    fs.rmSync(target, { recursive: true, force: true, maxRetries: 5 });
  }
  activeHomes.delete(target);
}

function cleanupProfile(stateDir, sidName) {
  const profile = grants(stateDir, sidName);
  const errors = [];
  let revoked = 0;
  for (const { path: dir } of profile.entries.values()) {
    try { profile.revoke(dir); revoked++; } catch (error) { errors.push(error.message); }
  }
  try { profile.run('delete-profile'); } catch (error) { errors.push(error.message); }
  try {
    removeSandboxDir(profile.base, 'attachments', profile.meta.attachments);
    for (const key of profile.meta.homes || [profile.meta.home || sidName]) {
      removeSandboxDir(profile.base, 'homes', key);
    }
  } catch (error) { errors.push(error.message); }
  profile.save(!errors.length);
  return { revoked, errors };
}

function cleanupConversationSandbox(stateDir, convKey) {
  const errors = [];
  let revoked = 0;
  try {
    const owner = profileNameFor(convKey);
    const { records } = grants(stateDir, owner);
    const names = Object.keys(records).filter(name => name === owner || records[name]?.owner === owner);
    // A pre-migration profile can still have a home without any recorded grants.
    for (const name of new Set([...names, owner])) {
      try {
        const result = cleanupProfile(stateDir, name);
        revoked += result.revoked;
        errors.push(...result.errors);
      } catch (error) { errors.push(error.message); }
    }
  } catch (error) { errors.push(error.message); }
  return { ok: !errors.length, revoked, errors };
}

function prepareWinSandboxTurn(job, {
  stateDir, appRoot, bin, cwd = job.cwd, mode = job.mode || 'safe', convKey = job.convKey,
  extraGrants = [], attachments = job.attachments || [], port = 0, mcpPort = port, pipeName = '', homeDir = '',
  maxProcs = 256, memMb = 0, blockedDirs = [], tokenDir, broker = false,
  accountAuthDir = job.accountAuthDir, accountId = job.accountId || job.account?.id || 'auto',
  accountGeneration = job.accountGeneration ?? job.account?.generation,
}) {
  let staged;
  try {
    const blocked = [stateDir, tokenDir, ...blockedDirs];
    cwd = sandboxCwd(cwd, blocked);
    const readonly = mode === 'readonly' || mode === 'plan';
    if (!readonly && !['safe', 'auto', 'bypass'].includes(mode)) throw new Error('Unknown sandbox permission mode');
    const sidName = profileNameFor(convKey + ':' + (job.id || crypto.randomUUID()));
    const files = broker ? new Map() : authFiles(job.agent, { accountAuthDir, accountId, homeDir });
    const profile = grants(stateDir, sidName);
    const homeKey = profileNameFor(convKey + ':' + job.agent + ':' + (accountId || 'auto') + ':' + (accountGeneration || ''));
    const sessionKey = id => profileNameFor(homeKey + ':' + id);
    // An overlapping turn may have started a different native CLI session.
    // Keep that session paired with its own home on subsequent resumes.
    const prior = !broker && job.resumeId && Object.values(profile.records)
      .find(record => record.session === sessionKey(job.resumeId) && record.owner === profileNameFor(convKey));
    const savedHome = prior?.sessionHome;
    if (savedHome && !/^AccStudio\.Sb\.[0-9a-f]{16}$/.test(savedHome)) throw Error('Invalid session home');
    const primary = path.join(profile.base, 'homes', savedHome || homeKey);
    const holder = activeHomes.get(primary);
    // A second simultaneous turn must not share a writable authentication
    // directory. Sequential turns keep their CLI history for --resume.
    const sandboxHome = broker || (holder && holder !== sidName) ? path.join(profile.base, 'homes', sidName) : primary;
    profile.meta.owner = profileNameFor(convKey);
    profile.meta.homes = [...new Set([...(profile.meta.homes || []), path.basename(sandboxHome)])];
    const next = new Map();
    function add(dir, access) {
      const key = dir.toLowerCase();
      if (next.get(key)?.mode === 'rw' && access === 'rx') return;
      next.set(key, { path: dir, mode: access });
    }
    const nodePath = sandboxNode(profile.base);
    add(path.dirname(nodePath), 'rx');
    if (bin && path.isAbsolute(bin)) add(sandboxCwd(path.dirname(bin), blocked), 'rx');
    add(sandboxCwd(path.dirname(process.execPath), blocked), 'rx');
    if (appRoot) {
      const hooks = path.join(absolute(appRoot), 'hooks');
      if (fs.existsSync(hooks)) add(sandboxCwd(hooks, blocked), 'rx');
    }
    staged = stageAttachments(stateDir, broker ? [] : attachments);
    if (staged.dir) add(staged.dir, 'rx');
    profile.meta.attachments = staged.dir && path.basename(staged.dir);
    add(sandboxHome, 'rw');
    add(cwd, readonly ? 'rx' : 'rw');
    const dot = path.join(cwd, '.git');
    const gitDir = fs.lstatSync(dot, { throwIfNoEntry: false })?.isDirectory();
    const hooks = path.join(dot, 'hooks');
    for (const grant of extraGrants) {
      if (grant?.access !== 'read' && grant?.access !== 'write') continue;
      const dir = sandboxCwd(grant.path, blocked);
      if (grant.access === 'write' && (inside(hooks, dir) || (readonly && (inside(cwd, dir) || inside(dir, cwd))))) {
        throw new Error('Write grant conflicts with protected sandbox path');
      }
      add(dir, grant.access === 'write' ? 'rw' : 'rx');
    }
    // An absent config cannot carry a file ACL. In an incomplete .git
    // directory stop inheritance at the parent until the host initializes it.
    if (gitDir && !fs.existsSync(path.join(dot, 'config'))) add(directory(dot), 'deny');
    // Never create hooks or deny creation across an initialized .git: Git
    // needs index.lock and new objects/refs. For hooks added after this check,
    // hostGitFlags rechecks config and forces -c core.hooksPath= on host Git.
    if (gitDir && fs.lstatSync(hooks, { throwIfNoEntry: false })) add(directory(hooks), 'deny');
    for (const name of gitDir ? ['config', 'config.worktree'] : []) {
      const file = path.join(cwd, '.git', name);
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat) continue;
      directory(path.dirname(file));
      if (!stat.isFile() || stat.nlink !== 1) throw Error('Unsafe Git configuration file');
      add(file, 'deny');
    }
    // A continuation can reuse the SID. Remove its ancestor Modify grants
    // before protecting a new config or hooks path, or the launcher can
    // preserve inherited write access when it freezes the new target's ACL.
    const newGuards = [...next].filter(([key, entry]) =>
      entry.mode === 'deny' && profile.entries.get(key)?.mode !== 'deny');
    for (const [key, entry] of profile.entries) {
      if (next.get(key)?.mode !== entry.mode ||
          (entry.mode === 'rw' && newGuards.some(([, guard]) => inside(entry.path, guard.path)))) {
        profile.revoke(entry.path);
      }
    }
    const env = provisionHome(sandboxHome, job.agent, files);
    pipeName = broker ? '' : pipeName || createWinSandboxPipeName(job.id);
    const pipePath = broker ? '' : '\\\\.\\pipe\\' + pipeName;
    Object.assign(env, {
      ...(!broker && { AGENT_CHAT_PIPE: pipePath }), AGENT_CHAT_SANDBOX: '1', AGENT_CHAT_SANDBOX_TIER: 'win',
      AGENT_CHAT_SANDBOX_NODE: nodePath, PATH: path.dirname(nodePath) + path.delimiter + (process.env.PATH || ''),
    });
    const args = ['run', '--tier', 'win', '--sid-name', sidName, ...limits(maxProcs, memMb, cwd)];
    const allowRx = [], allowRw = [], denyW = [];
    for (const [key, entry] of next) {
      profile.entries.set(key, entry);
      const dir = entry.path;
      if (entry.mode === 'rw') { allowRw.push(dir); args.push('--allow-rw', dir); }
      else if (entry.mode === 'rx') { allowRx.push(dir); args.push('--allow-rx', dir); }
      else { denyW.push(dir); args.push('--deny-w', dir); }
    }
    if (!broker && mcpPort > 0) args.push('--pipe-name', pipeName, '--mcp-port', String(mcpPort));
    profile.save();
    activeHomes.set(sandboxHome, sidName);
    let closed = false;
    function close(completed = job) {
      if (closed) return;
      closed = true;
      if (activeHomes.get(sandboxHome) === sidName) activeHomes.delete(sandboxHome);
      if (broker) return cleanupProfile(stateDir, sidName);
      if (completed?.sessionId && path.basename(sandboxHome) !== homeKey) {
        // Load the latest journal after any concurrent turns and live grants.
        const latest = grants(stateDir, sidName);
        if (latest.meta.owner) {
          latest.meta.session = sessionKey(completed.sessionId);
          latest.meta.sessionHome = path.basename(sandboxHome);
          latest.save();
        }
      }
      if (staged.dir) {
        revokeFolder(stateDir, sidName, staged.dir, convKey);
        staged.close();
      }
    }
    return { ok: true, tier: 'win', binPath: profile.binPath, sidName, sandboxHome, nodePath, pipeName, pipePath,
      allowRx, allowRw, denyW, env: pickSafeWinEnv(env), args, attachmentMap: staged.attachmentMap, close };
  } catch (error) {
    staged?.close();
    return failure(error);
  }
}

module.exports = {
  isForbiddenSandboxCwd, verifiedCheckout, sandboxCwd, authFiles, stageAttachments, pickSafeWinEnv,
  findCsc, ensureWinSandboxBinary, profileNameFor, createWinSandboxPipeName,
  buildHostJobArgs, prepareWinSandboxTurn, grantFolder, revokeFolder, cleanupConversationSandbox,
};
