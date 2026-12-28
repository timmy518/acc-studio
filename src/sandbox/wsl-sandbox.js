'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { authFiles, sandboxCwd, isForbiddenSandboxCwd, stageAttachments } = require('./win-sandbox');
const { killTree } = require('../server/kill-tree');
const { BILLING_ENV } = require('../server/launch-guard');
const PROFILE_OVERRIDES = new Set([
  ...BILLING_ENV, 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
  'CLAUDE_SESSIONS_DIR', 'CODEX_ACCESS_TOKEN', 'CODEX_AUTH_JSON', 'CODEX_SQLITE_HOME',
  'CODEX_CLI_AUTH_CREDENTIALS_STORE',
]);

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const VALID_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SAFE_HOME_DIR_RE = /^\/tmp\/acc-home-[0-9a-f]{16}$/;
const SANDBOX_HOME = '/home/sandbox';
const SANDBOX_LOCAL = `${SANDBOX_HOME}/.local`;
const SANDBOX_LOCAL_BIN = `${SANDBOX_HOME}/.local/bin`;
const SAFE_AGENT_RE = /^[a-z0-9_-]{0,32}$/;
const ALLOWED_AGENT_SUBPATH_RE = /^\/api\/agent\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/;
const ALLOWED_EXACT_ROUTES = new Set([
  '/api/approval/ask',
  '/api/work-branch',
  '/api/studio-agent',
]);

// Server-only secrets and host-specific keys that must never enter a container.
const SERVER_ONLY_ENV = new Set([
  'WORK_VERSION_STATE_DIR', 'WORK_VERSION_AREA', 'WORK_VERSION_LIBRARY',
  'NAS_CATALOG_DIR', 'WORK_ALLOW_ANY_FOLDER', 'WORK_ALLOW_REMOTE',
  'WORK_TRACK_ONLY', 'WORK_ISOLATE_IMPORTS', 'WORK_ENABLE_FILE_JOURNAL',
  'WORK_VERSIONS_DISABLE', 'WORK_ALLOW_TEMP_AUTO', 'WORK_STUDIO_UI',
  'AGENT_CHAT_LOOP_PID', 'WORK_VERSION_CONNECTIONS',
  'LIVE_VIEW_TOKEN', 'LIVE_VIEW_TOKEN_DIR', 'LIVE_VIEW_AUTH_MODE', 'LIVE_VIEW_PROXY', 'LIVE_VIEW_HOST',
  'CLUSTER_TOKEN', 'CLUSTER_ROLE', 'BACKUP_PASSPHRASE',
  'AGENTCHAT_MASTER_KEY_FILE', 'AGENTCHAT_VAULT_FILE', 'AGENTCHAT_TUNNEL_PORT',
  'AGENTCHAT_TRUSTED_PROXIES', 'AGENTCHAT_CLIENT_IP_HEADER', 'AGENTCHAT_LOGIN_GLOBAL_LIMIT',
  'AGENTCHAT_PRIVACY_DENY_FILE', 'AGENTCHAT_LOCAL_TICKET',
]);

// Reserved container env keys controlled strictly by buildBwrapArgs.
const RESERVED_CONTAINER_ENV = new Set([
  'HOME', 'PATH', 'TERM', 'LANG', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME',
  'AGENT_CHAT_PIPE', 'AGENT_CHAT_SANDBOX', 'AGENT_CHAT_SANDBOX_TIER',
]);

// Host/runtime-injection env vars never forwarded into the container.
const BLOCKED_CONTAINER_ENV = new Set([
  'WSL_INTEROP', 'WSL_DISTRO_NAME', 'WSLENV',
  'LD_PRELOAD', 'LD_LIBRARY_PATH', 'LD_AUDIT',
  'NODE_OPTIONS', 'BASH_ENV', 'ENV', 'PROMPT_COMMAND', 'IFS', 'CDPATH',
  'USER', 'LOGNAME', 'SHELL',
  'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'USERNAME', 'COMPUTERNAME',
  'HOMEDRIVE', 'HOMEPATH', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP',
  'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMDATA', 'PUBLIC', 'OS',
]);

const SAFE_CONTAINER_ENV_PREFIXES = [
  'AGENT_CHAT_',
  'AGENTS_HANDOFF_',
  'CLAUDE_',
  'ANTHROPIC_',
  'OPENAI_',
  'CODEX_',
  'GEMINI_',
  'GOOGLE_',
  'AGY_',
];

const SAFE_CONTAINER_ENV_EXACT = new Set([
  'WORK_BRANCH_KEY',
  'WORK_CAP',
  'WORK_CONTEXT_INDEX',
  'MCP_TOOL_TIMEOUT',
  'NO_COLOR',
  'FORCE_COLOR',
  'CI',
  'TZ',
  'LC_ALL',
  'LC_CTYPE',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
]);

const DEFAULT_USR_LINKS = Object.freeze({
  bin: 'usr/bin',
  lib: 'usr/lib',
  lib64: 'usr/lib64',
  sbin: 'usr/sbin',
});

const ETC_RO_BINDS = Object.freeze([
  '/etc/resolv.conf',
  '/etc/hosts',
  '/etc/ssl',
  '/etc/ca-certificates',
  '/etc/passwd',
  '/etc/group',
  '/etc/alternatives',
  '/etc/nsswitch.conf',
]);

const HOP_BY_HOP_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'content-length',
]);

const RESPONSE_HEADERS = new Set(['content-type', 'content-length', 'cache-control', 'transfer-encoding', 'connection']);

const STRIPPED_REQ_HEADERS = new Set([
  ...HOP_BY_HOP_HEADERS,
  'cookie', 'authorization', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip',
]);

const MAX_RELAY_BODY_BYTES = 16 * 1024 * 1024;
const DEFAULT_RELAY_REQ_TIMEOUT_MS = 30 * 60 * 1000;

function isBlockedEnvKey(key) {
  const upper = String(key || '').toUpperCase();
  return SERVER_ONLY_ENV.has(upper) || BLOCKED_CONTAINER_ENV.has(upper) || RESERVED_CONTAINER_ENV.has(upper);
}

function isSafeFullEnvKey(key) {
  if (!VALID_ENV_KEY_RE.test(key) || isBlockedEnvKey(key)) return false;
  if (SAFE_CONTAINER_ENV_EXACT.has(key)) return true;
  return SAFE_CONTAINER_ENV_PREFIXES.some(p => key.startsWith(p));
}

// Extracts only safe turn/model env keys from a full host process environment.
function pickSafeContainerEnv(fullEnv) {
  const out = {};
  if (!fullEnv || typeof fullEnv !== 'object') return out;
  for (const [k, v] of Object.entries(fullEnv)) {
    if (typeof v !== 'string' || CONTROL_CHARS_RE.test(v)) continue;
    if (isSafeFullEnvKey(k)) out[k] = v;
  }
  return out;
}

function isNativeLinuxPath(p) {
  if (typeof p !== 'string' || !p.startsWith('/') || CONTROL_CHARS_RE.test(p)) return false;
  if (p === '/mnt' || p.startsWith('/mnt/')) return false;
  return true;
}

function isValidPosixAbsPath(p) {
  if (typeof p !== 'string' || !p.startsWith('/') || CONTROL_CHARS_RE.test(p)) return false;
  const parts = p.split('/');
  return !parts.some(seg => seg === '..');
}

function toWslPath(winPath) {
  if (typeof winPath !== 'string' || !winPath || CONTROL_CHARS_RE.test(winPath)) return null;
  if (winPath.trim() !== winPath) return null;
  // Reject UNC paths (\\server\share, //server/share) and Windows device paths (\\?\..., \\.\...)
  if (/^[\\/]{2}/.test(winPath)) return null;
  const m = /^([A-Za-z]):[\\/](.*)$/.exec(winPath);
  if (!m) return null;
  const drive = m[1].toLowerCase();
  const restRaw = m[2];
  // Reject colon inside remainder (NTFS ADS or malformed drive prefix) and invalid Windows chars
  if (restRaw.includes(':') || /[<>"|?*]/.test(restRaw)) return null;
  const posixRest = restRaw.replace(/\\/g, '/');
  const norm = path.posix.normalize('/' + posixRest);
  const clean = norm === '/' ? '' : norm.replace(/\/+$/, '');
  return `/mnt/${drive}${clean}`;
}

function normalizeWinBase(cwdWin) {
  if (typeof cwdWin !== 'string' || !cwdWin || CONTROL_CHARS_RE.test(cwdWin)) return null;
  if (/^[\\/]{2}/.test(cwdWin)) return null;
  if (!/^[A-Za-z]:[\\/]/.test(cwdWin)) return null;
  const norm = path.win32.normalize(cwdWin);
  if (/^[A-Za-z]:\\$/.test(norm)) return norm;
  return norm.replace(/\\+$/, '');
}

function toWinPath(wslPath, cwdWin, grants) {
  if (typeof wslPath !== 'string' || !wslPath || CONTROL_CHARS_RE.test(wslPath)) return null;
  if (!wslPath.startsWith('/')) return null;
  const norm = path.posix.normalize(wslPath).replace(/\/+$/, '') || '/';

  if (norm === '/workspace' || norm.startsWith('/workspace/')) {
    const base = normalizeWinBase(cwdWin);
    if (!base) return null;
    const rel = norm === '/workspace' ? '' : norm.slice('/workspace/'.length);
    return rel ? path.win32.join(base, ...rel.split('/')) : base;
  }

  if (Array.isArray(grants) && (norm === '/mnt/grants' || norm.startsWith('/mnt/grants/'))) {
    for (const g of grants) {
      if (!g || !g.name || !g.pathWin) continue;
      const prefix = `/mnt/grants/${g.name}`;
      if (norm === prefix || norm.startsWith(prefix + '/')) {
        const base = normalizeWinBase(g.pathWin);
        if (!base) return null;
        const rel = norm === prefix ? '' : norm.slice(prefix.length + 1);
        return rel ? path.win32.join(base, ...rel.split('/')) : base;
      }
    }
  }

  const m = /^\/mnt\/([A-Za-z])(?:\/(.*))?$/.exec(norm);
  if (m) {
    const drive = m[1].toUpperCase();
    const rest = m[2] || '';
    return rest ? path.win32.join(`${drive}:\\`, ...rest.split('/')) : `${drive}:\\`;
  }

  return null;
}

function decodeWslOutput(buf) {
  if (!buf || !buf.length) return '';
  if (typeof buf === 'string') return buf.replace(/^\uFEFF/, '').replace(/\0/g, '');
  let text;
  if ((buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) || buf.includes(0)) {
    text = buf.toString('utf16le');
  } else {
    text = buf.toString('utf8');
  }
  return text.replace(/^\uFEFF/, '').replace(/\0/g, '');
}

function parseDistroList(buf, preferredDistro) {
  const lines = decodeWslOutput(buf)
    .split(/\r?\n/)
    .map(s => s.trim())
    .filter(Boolean);
  const nonDocker = lines.filter(name => !/^docker-desktop(?:-data)?$/i.test(name));
  if (!nonDocker.length) return '';
  if (preferredDistro) {
    const exact = nonDocker.find(d => d === preferredDistro);
    if (exact) return exact;
  }
  const ubuntuExact = nonDocker.find(d => d === 'Ubuntu');
  if (ubuntuExact) return ubuntuExact;
  const ubuntuAny = nonDocker.find(d => /^ubuntu/i.test(d));
  if (ubuntuAny) return ubuntuAny;
  return nonDocker[0];
}

const PROBE_SCRIPT = [
  'find_native() {',
  '  bin="$1"',
  '  old_ifs="$IFS"',
  '  set -f',
  '  IFS=:',
  '  for d in $PATH "$HOME/.local/bin" "$HOME/.npm-global/bin" /usr/local/bin /usr/bin; do',
  '    IFS="$old_ifs"',
  '    [ -z "$d" ] && continue',
  '    case "$d" in /mnt|/mnt/*) continue ;; esac',
  '    cand="$d/$bin"',
  '    if [ -x "$cand" ] && [ ! -d "$cand" ]; then',
  '      real=$(readlink -f "$cand" 2>/dev/null || printf "%s" "$cand")',
  '      case "$real" in /mnt|/mnt/*) continue ;; esac',
  '      printf "%s\\n" "$cand"',
  '      set +f',
  '      return 0',
  '    fi',
  '  done',
  '  IFS="$old_ifs"',
  '  set +f',
  '  return 1',
  '}',
  'printf "BWRAP=%s\\n" "$(find_native bwrap || true)"',
  'printf "NODE=%s\\n" "$(find_native node || true)"',
  'CLAUDE=$(find_native claude || true)',
  'CODEX=$(find_native codex || true)',
  'AGY=$(find_native agy || true)',
  'printf "CLAUDE=%s\\n" "$CLAUDE"',
  'printf "CODEX=%s\\n" "$CODEX"',
  'printf "AGY=%s\\n" "$AGY"',
  'printf "CLAUDE_REAL=%s\\n" "$([ -n "$CLAUDE" ] && readlink -f "$CLAUDE" 2>/dev/null || true)"',
  'printf "CODEX_REAL=%s\\n" "$([ -n "$CODEX" ] && readlink -f "$CODEX" 2>/dev/null || true)"',
  'printf "AGY_REAL=%s\\n" "$([ -n "$AGY" ] && readlink -f "$AGY" 2>/dev/null || true)"',
  'for d in bin lib lib64 sbin; do',
  '  if [ -L "/$d" ]; then',
  '    printf "LINK_%s=%s\\n" "$d" "$(readlink "/$d" 2>/dev/null || true)"',
  '  elif [ -d "/$d" ]; then',
  '    printf "LINK_%s=DIR\\n" "$d"',
  '  else',
  '    printf "LINK_%s=NONE\\n" "$d"',
  '  fi',
  'done',
  'if [ -d /proc/sys/fs/binfmt_misc ]; then printf "BINFMT=1\\n"; else printf "BINFMT=0\\n"; fi',
].join('\n');

function emptyCapabilities(reason, extra = {}) {
  return {
    available: false,
    distro: '',
    bwrapPath: '',
    nodePath: '',
    agents: { claude: null, codex: null, antigravity: null },
    reason,
    ...extra,
  };
}

// Use one decision path for both the synchronous tooling API and the live
// server. A synchronous WSL launch in a Worker can block process.exit until
// the Windows command returns, even while the HTTP loop itself is free.
function probeWslCapabilities(opts = {}) {
  const runSync = opts.spawnSync || spawnSync;
  const probe = probeCommands(opts);
  let step = probe.next();
  while (!step.done) {
    let result;
    try { result = runSync(...step.value); }
    catch (error) { step = probe.throw(error); continue; }
    step = probe.next(result);
  }
  return step.value;
}

function runProbe(file, args, options) {
  return new Promise(resolve => {
    const command = require('node:child_process').execFile(file, args, {
      ...options, encoding: options.encoding || 'buffer',
    }, (error, stdout) => {
      process.removeListener('exit', stop);
      if (error?.killed && error.signal) error.code = 'ETIMEDOUT';
      resolve({ stdout, error, status: error ? 1 : 0 });
    });
    function stop() { try { command.kill(); } catch {} }
    process.once('exit', stop);
  });
}

async function probeWslCapabilitiesAsync(opts = {}) {
  const run = opts.run || runProbe;
  const probe = probeCommands(opts);
  let step = probe.next();
  while (!step.done) {
    let result;
    try { result = await run(...step.value); }
    catch (error) { step = probe.throw(error); continue; }
    step = probe.next(result);
  }
  return step.value;
}

function* probeCommands(opts = {}) {
  const platform = opts.platform || process.platform;
  if (platform !== 'win32') {
    return emptyCapabilities('non-windows');
  }
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 10000;


  let listRes;
  try {
    listRes = yield ['wsl.exe', ['-l', '-q'], {
      timeout: timeoutMs,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    }];
  } catch {
    return emptyCapabilities('wsl-unavailable');
  }
  if (listRes.error || listRes.status !== 0) {
    return emptyCapabilities(listRes.error?.code === 'ETIMEDOUT' ? 'wsl-timeout' : 'wsl-unavailable');
  }

  const distro = parseDistroList(listRes.stdout, opts.distro);
  if (!distro) {
    return emptyCapabilities('no-distro');
  }

  let probeRes;
  try {
    probeRes = yield ['wsl.exe', ['-d', distro, '--exec', '/bin/sh', '-lc', PROBE_SCRIPT], {
      timeout: timeoutMs,
      windowsHide: true,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }];
  } catch {
    return emptyCapabilities('probe-failed', { distro });
  }
  if (probeRes.error || probeRes.status !== 0) {
    const timedOut = probeRes.error?.code === 'ETIMEDOUT';
    return emptyCapabilities(timedOut ? 'probe-timeout' : 'probe-failed', { distro });
  }

  const kv = {};
  for (const rawLine of String(probeRes.stdout || '').split(/\r?\n/)) {
    const eq = rawLine.indexOf('=');
    if (eq <= 0) continue;
    kv[rawLine.slice(0, eq).trim()] = rawLine.slice(eq + 1).trim();
  }

  const cleanPath = (val, real) => {
    if (!isNativeLinuxPath(val)) return null;
    if (real && !isNativeLinuxPath(real)) return null;
    return val;
  };

  const bwrapPath = cleanPath(kv.BWRAP) || '';
  const nodePath = cleanPath(kv.NODE) || '';
  const agents = {
    claude: cleanPath(kv.CLAUDE, kv.CLAUDE_REAL),
    codex: cleanPath(kv.CODEX, kv.CODEX_REAL),
    antigravity: cleanPath(kv.AGY, kv.AGY_REAL),
  };
  const agentRealPaths = {
    claude: cleanPath(kv.CLAUDE_REAL) || agents.claude,
    codex: cleanPath(kv.CODEX_REAL) || agents.codex,
    antigravity: cleanPath(kv.AGY_REAL) || agents.antigravity,
  };

  const usrLinks = {};
  for (const name of ['bin', 'lib', 'lib64', 'sbin']) {
    const v = kv[`LINK_${name}`];
    if (!v || v === 'NONE') usrLinks[name] = null;
    else if (v === 'DIR') usrLinks[name] = false;
    else usrLinks[name] = v.replace(/^\/+/, '');
  }

  const available = !!(distro && bwrapPath && nodePath);
  let reason = '';
  if (!bwrapPath && !nodePath) reason = 'missing-bwrap-and-node';
  else if (!bwrapPath) reason = 'missing-bwrap';
  else if (!nodePath) reason = 'missing-node';

  return {
    available,
    distro,
    bwrapPath,
    nodePath,
    agents,
    agentRealPaths,
    usrLinks,
    hasBinfmtMisc: kv.BINFMT !== '0',
    reason,
  };
}

function isAllowedAgentRoute(method, rawPath) {
  if (method !== 'POST') return false;
  if (typeof rawPath !== 'string' || !rawPath) return false;
  if (CONTROL_CHARS_RE.test(rawPath) || /\s/.test(rawPath)) return false;
  if (rawPath.includes('\\') || rawPath.includes('%') || rawPath.includes('?') || rawPath.includes('#')) return false;
  if (rawPath.includes('//')) return false;
  const parts = rawPath.split('/');
  if (parts.some(seg => seg === '.' || seg === '..')) return false;
  // Ordinary assignments are retired. Lead requests use command_workers
  // and the server checks the identity of the running lead and its plan.
  if (/^\/api\/agent\/delegate(?:\/|$)/i.test(rawPath)) return false;
  if (ALLOWED_EXACT_ROUTES.has(rawPath)) return true;
  return ALLOWED_AGENT_SUBPATH_RE.test(rawPath);
}

// Relay helper executed inside WSL2. Its stdin/stdout carry NDJSON frames directly
// between the Unix domain socket (/tmp/acc-mcp-<id>.sock) and the host Node process.
const RELAY_SCRIPT = `'use strict';
const fs = require('node:fs');
const http = require('node:http');
const readline = require('node:readline');
const sockPath = process.argv[1];
const MAX_BODY = ${MAX_RELAY_BODY_BYTES};
const STRIP_REQ = new Set(${JSON.stringify([...STRIPPED_REQ_HEADERS])});
const ALLOW_RES = new Set(${JSON.stringify([...RESPONSE_HEADERS])});
if (!sockPath) process.exit(2);
try { fs.unlinkSync(sockPath); } catch {}
let seq = 0;
let closing = false;
const pending = new Map();
function send(obj) {
  if (!closing) {
    try { process.stdout.write(JSON.stringify(obj) + '\\n'); } catch {}
  }
}
function cleanup(code) {
  if (closing) return;
  closing = true;
  for (const { res } of pending.values()) {
    try {
      if (!res.writableEnded) { res.writeHead(502, { 'content-type': 'application/json' }); res.end('{"error":"relay closed"}'); }
    } catch {}
  }
  pending.clear();
  try { server.close(); } catch {}
  try { fs.unlinkSync(sockPath); } catch {}
  process.exit(code);
}
process.on('exit', () => { try { fs.unlinkSync(sockPath); } catch {} });
process.on('SIGTERM', () => cleanup(0));
process.on('SIGINT', () => cleanup(0));
const server = http.createServer((req, res) => {
  const chunks = [];
  let total = 0;
  let tooLarge = false;
  req.on('data', chunk => {
    total += chunk.length;
    if (total > MAX_BODY) {
      tooLarge = true;
      req.resume();
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', () => {
    if (tooLarge) {
      res.writeHead(413, { 'content-type': 'application/json' });
      res.end('{"error":"payload too large"}');
      return;
    }
    const id = ++seq;
    const headers = {};
    for (const [k, v] of Object.entries(req.headers || {})) {
      const lk = k.toLowerCase();
      if (STRIP_REQ.has(lk) || v === undefined) continue;
      headers[lk] = Array.isArray(v) ? v.join(', ') : String(v);
    }
    pending.set(id, { req, res });
    res.on('close', () => {
      if (pending.delete(id)) send({ type: 'abort', id });
    });
    send({
      type: 'req',
      id,
      method: req.method || '',
      path: req.url || '',
      headers,
      bodyB64: Buffer.concat(chunks).toString('base64'),
    });
  });
});
server.on('error', err => {
  send({ type: 'error', error: err.message });
  cleanup(1);
});
server.listen(sockPath, () => {
  try { fs.chmodSync(sockPath, 0o600); } catch {}
  send({ type: 'ready', socket: sockPath });
});
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => {
  if (!line) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'shutdown') return cleanup(0);
  if (msg.type === 'res') {
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    const outHeaders = {};
    for (const [k, v] of Object.entries(msg.headers || {})) {
      const lk = k.toLowerCase();
      if (!ALLOW_RES.has(lk) || lk === 'transfer-encoding' || lk === 'connection' || v === undefined) continue;
      outHeaders[lk] = v;
    }
    const body = msg.bodyB64 ? Buffer.from(msg.bodyB64, 'base64') : Buffer.alloc(0);
    outHeaders['content-length'] = String(body.length);
    outHeaders.connection = 'close';
    entry.res.sendDate = false;
    try {
      entry.res.writeHead(Number(msg.status) || 500, outHeaders);
      entry.res.end(body);
    } catch {}
  }
});
rl.on('close', () => cleanup(0));
`;

function startWslMcpRelay({
  distro,
  nodePath = '/usr/bin/node',
  mcpPort,
  mcpHost = '127.0.0.1',
  id,
  readyTimeoutMs = 10000,
  requestTimeoutMs = DEFAULT_RELAY_REQ_TIMEOUT_MS,
  spawnFn = spawn,
} = {}) {
  return new Promise((resolve, reject) => {
    if (!distro || !isNativeLinuxPath(nodePath)) {
      return reject(new Error('Invalid WSL relay configuration'));
    }
    const port = Number(mcpPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return reject(new Error('Invalid MCP port for WSL relay'));
    }

    const token = String(id || crypto.randomBytes(8).toString('hex')).replace(/[^A-Za-z0-9_-]/g, '');
    const socketPathWsl = `/tmp/acc-mcp-${token || crypto.randomBytes(8).toString('hex')}.sock`;

    let child;
    try {
      child = spawnFn('wsl.exe', ['-d', distro, '--exec', nodePath, '-e', RELAY_SCRIPT, socketPathWsl], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (e) {
      return reject(e);
    }

    let settled = false;
    let closed = false;
    let closePromise = null;
    let stdoutBuf = '';
    let stderrBuf = '';
    const activeHostReqs = new Map();

    const writeFrame = obj => {
      if (closed || !child.stdin || child.stdin.destroyed) return;
      try { child.stdin.write(JSON.stringify(obj) + '\n'); } catch {}
    };

    const failReady = err => {
      if (settled) return;
      settled = true;
      clearTimeout(readyTimer);
      try { child.stdin?.end(); } catch {}
      try { killTree(child.pid, () => child.kill()); } catch {}
      reject(err);
    };

    const readyTimer = setTimeout(() => {
      failReady(new Error(`WSL MCP relay timed out waiting for ready${stderrBuf ? ': ' + stderrBuf.trim().slice(0, 300) : ''}`));
    }, readyTimeoutMs);

    function handleRelayReq(msg) {
      const idNum = msg.id;
      const method = String(msg.method || '');
      const rawPath = String(msg.path || '');

      if (!isAllowedAgentRoute(method, rawPath)) {
        const body = Buffer.from(JSON.stringify({ error: 'forbidden sandbox route' }), 'utf8');
        writeFrame({
          type: 'res',
          id: idNum,
          status: 403,
          headers: { 'content-type': 'application/json; charset=utf-8' },
          bodyB64: body.toString('base64'),
        });
        return;
      }

      const reqBody = msg.bodyB64 ? Buffer.from(String(msg.bodyB64), 'base64') : Buffer.alloc(0);
      const fwdHeaders = {};
      for (const [k, v] of Object.entries(msg.headers || {})) {
        const lk = k.toLowerCase();
        if (STRIPPED_REQ_HEADERS.has(lk) || v === undefined || CONTROL_CHARS_RE.test(String(v))) continue;
        fwdHeaders[lk] = String(v);
      }
      fwdHeaders['content-length'] = String(reqBody.length);

      const hostReq = http.request({
        host: mcpHost,
        port,
        path: rawPath,
        method: 'POST',
        headers: fwdHeaders,
      }, hostRes => {
        const chunks = [];
        let total = 0;
        let overflow = false;
        hostRes.on('data', chunk => {
          total += chunk.length;
          if (total > MAX_RELAY_BODY_BYTES) {
            overflow = true;
            hostRes.resume();
            return;
          }
          chunks.push(chunk);
        });
        hostRes.on('end', () => {
          activeHostReqs.delete(idNum);
          if (overflow) {
            const errBody = Buffer.from(JSON.stringify({ error: 'response too large' }), 'utf8');
            writeFrame({
              type: 'res',
              id: idNum,
              status: 502,
              headers: { 'content-type': 'application/json; charset=utf-8' },
              bodyB64: errBody.toString('base64'),
            });
            return;
          }
          const resHeaders = {};
          for (const [k, v] of Object.entries(hostRes.headers || {})) {
            const lk = k.toLowerCase();
            if (!RESPONSE_HEADERS.has(lk) || v === undefined) continue;
            resHeaders[lk] = Array.isArray(v) ? v.join(', ') : String(v);
          }
          writeFrame({
            type: 'res',
            id: idNum,
            status: hostRes.statusCode || 200,
            headers: resHeaders,
            bodyB64: Buffer.concat(chunks).toString('base64'),
          });
        });
      });

      activeHostReqs.set(idNum, hostReq);
      hostReq.setTimeout(requestTimeoutMs, () => {
        hostReq.destroy(new Error('host request timeout'));
      });
      hostReq.on('error', err => {
        activeHostReqs.delete(idNum);
        const errBody = Buffer.from(JSON.stringify({ error: 'host bridge error: ' + err.message }), 'utf8');
        writeFrame({
          type: 'res',
          id: idNum,
          status: 502,
          headers: { 'content-type': 'application/json; charset=utf-8' },
          bodyB64: errBody.toString('base64'),
        });
      });
      hostReq.end(reqBody);
    }

    function close() {
      if (closePromise) return closePromise;
      closed = true;
      for (const req of activeHostReqs.values()) {
        try { req.destroy(); } catch {}
      }
      activeHostReqs.clear();

      closePromise = new Promise(done => {
        if (child.exitCode !== null || child.signalCode !== null) {
          return done();
        }
        let finished = false;
        const finish = () => {
          if (finished) return;
          finished = true;
          clearTimeout(forceTimer);
          done();
        };
        child.once('close', finish);
        child.once('error', finish);
        try { child.stdin?.write('{"type":"shutdown"}\n'); } catch {}
        try { child.stdin?.end(); } catch {}
        const forceTimer = setTimeout(() => {
          try { killTree(child.pid, () => child.kill()); } catch {}
          // Best-effort socket removal if the relay hung before unlinking.
          try {
            spawnSync('wsl.exe', ['-d', distro, '--exec', '/bin/rm', '-f', '--', socketPathWsl], {
              timeout: 3000, windowsHide: true, stdio: 'ignore',
            });
          } catch {}
          finish();
        }, 1200);
        forceTimer.unref?.();
      });
      return closePromise;
    }

    child.stdin?.on('error', () => {});
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', chunk => { stderrBuf = (stderrBuf + chunk).slice(-4000); });
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', chunk => {
      stdoutBuf += chunk;
      let idx;
      while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, idx).trim();
        stdoutBuf = stdoutBuf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.type === 'ready' && !settled) {
          settled = true;
          clearTimeout(readyTimer);
          resolve({ socketPathWsl, child, close });
        } else if (msg.type === 'error' && !settled) {
          failReady(new Error('WSL MCP relay error: ' + (msg.error || 'unknown')));
        } else if (msg.type === 'req') {
          handleRelayReq(msg);
        } else if (msg.type === 'abort') {
          const req = activeHostReqs.get(msg.id);
          if (req) {
            activeHostReqs.delete(msg.id);
            try { req.destroy(); } catch {}
          }
        }
      }
    });

    child.on('error', err => failReady(err));
    child.on('close', code => {
      for (const req of activeHostReqs.values()) {
        try { req.destroy(); } catch {}
      }
      activeHostReqs.clear();
      if (!settled) {
        failReady(new Error(`WSL MCP relay exited (${code})${stderrBuf ? ': ' + stderrBuf.trim().slice(0, 300) : ''}`));
      }
    });
  });
}

function safeGrantName(rawName, used) {
  const base = path.posix.basename(String(rawName || 'grant')).replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '');
  const root = base && base !== '.' && base !== '..' ? base.slice(0, 64) : 'grant';
  let candidate = root;
  let n = 2;
  while (used.has(candidate.toLowerCase())) {
    candidate = `${root}-${n++}`;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

function detectNpmPrefix(realPath) {
  if (!isNativeLinuxPath(realPath)) return null;
  if (realPath.startsWith('/usr/') || realPath.startsWith('/bin/') || realPath.startsWith('/sbin/')) return null;
  const marker = '/lib/node_modules/';
  const idx = realPath.indexOf(marker);
  if (idx <= 1) return null;
  const prefix = realPath.slice(0, idx);
  // Never mount root or /home/<user> directly as an npm prefix.
  if (/^\/(?:home\/[^/]+)?$/.test(prefix)) return null;
  return prefix;
}

function buildBwrapArgs({
  distro,
  bwrapPath = '/usr/bin/bwrap',
  nodePath,
  cwdWsl,
  hooksWsl,
  homeWsl,
  socketPathWsl,
  mode = 'readonly',
  grants = [],
  attachmentsWsl,
  cliBin,
  cliRealBin,
  cliArgs = [],
  env = {},
  usrLinks,
  hasBinfmtMisc = true,
} = {}) {
  if (!isValidPosixAbsPath(cwdWsl)) {
    throw new Error('Invalid cwdWsl for bubblewrap');
  }
  if (homeWsl && (
    !isNativeLinuxPath(homeWsl) || !isValidPosixAbsPath(homeWsl) ||
    homeWsl === '/' || /^\/(?:root|home\/[^/]+)\/?$/.test(homeWsl)
  )) {
    throw new Error('Invalid homeWsl for bubblewrap');
  }
  if (hooksWsl && !isValidPosixAbsPath(hooksWsl)) {
    throw new Error('Invalid hooksWsl for bubblewrap');
  }
  if (socketPathWsl && (!isNativeLinuxPath(socketPathWsl) || !isValidPosixAbsPath(socketPathWsl))) {
    throw new Error('Invalid socketPathWsl for bubblewrap');
  }

  const bwrapFlags = [
    '--die-with-parent',
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
    '--new-session',
    '--ro-bind', '/usr', '/usr',
  ];

  // Merged-/usr symlinks (or --ro-bind-try fallback when a distro uses real directories).
  const links = usrLinks || DEFAULT_USR_LINKS;
  for (const name of ['bin', 'lib', 'lib64', 'sbin']) {
    const val = links[name];
    if (typeof val === 'string' && val && !CONTROL_CHARS_RE.test(val)) {
      bwrapFlags.push('--symlink', val, `/${name}`);
    } else if (val === false) {
      bwrapFlags.push('--ro-bind-try', `/${name}`, `/${name}`);
    }
  }

  for (const etcPath of ETC_RO_BINDS) {
    bwrapFlags.push('--ro-bind-try', etcPath, etcPath);
  }

  bwrapFlags.push('--proc', '/proc');
  if (hasBinfmtMisc !== false) {
    bwrapFlags.push('--tmpfs', '/proc/sys/fs/binfmt_misc');
  }
  bwrapFlags.push('--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', '/run');

  // Workspace bind: ro for readonly/plan, rw for safe/auto/bypass.
  const writableWorkspace = mode === 'safe' || mode === 'auto' || mode === 'bypass';
  bwrapFlags.push(writableWorkspace ? '--bind' : '--ro-bind', cwdWsl, '/workspace');
  bwrapFlags.push('--chdir', '/workspace');

  if (attachmentsWsl) {
    if (!isValidPosixAbsPath(attachmentsWsl)) throw Error('Invalid attachment path');
    bwrapFlags.push('--ro-bind', attachmentsWsl, '/run/acc-attachments');
  }

  // Extra explicitly granted folders under /mnt/grants/<safeName> (never mounting host /mnt).
  const usedGrantNames = new Set();
  for (const grant of Array.isArray(grants) ? grants : []) {
    if (!grant) continue;
    const gWsl = grant.pathWsl || (grant.pathWin ? toWslPath(grant.pathWin) : null);
    if (!isValidPosixAbsPath(gWsl)) continue;
    const name = grant.name && /^[A-Za-z0-9._-]+$/.test(grant.name) && grant.name !== '.' && grant.name !== '..'
      ? (usedGrantNames.has(grant.name.toLowerCase()) ? safeGrantName(grant.name, usedGrantNames) : (usedGrantNames.add(grant.name.toLowerCase()), grant.name))
      : safeGrantName(gWsl, usedGrantNames);
    const rw = grant.mode === 'rw' || grant.mode === 'write' || grant.access === 'write';
    bwrapFlags.push(rw ? '--bind' : '--ro-bind', gWsl, `/mnt/grants/${name}`);
  }

  // Isolated container home (never host $HOME).
  if (homeWsl) {
    bwrapFlags.push('--bind', homeWsl, SANDBOX_HOME);
  } else {
    bwrapFlags.push('--tmpfs', SANDBOX_HOME);
  }

  if (hooksWsl) {
    bwrapFlags.push('--ro-bind', hooksWsl, '/opt/acc-hooks');
  }
  if (socketPathWsl) {
    bwrapFlags.push('--bind', socketPathWsl, '/run/acc-mcp.sock');
  }

  let localBinReady = false;
  const ensureLocalBin = () => {
    if (localBinReady) return;
    localBinReady = true;
    bwrapFlags.push('--dir', SANDBOX_LOCAL, '--dir', SANDBOX_LOCAL_BIN);
  };

  // Expose node if it lives outside /usr (e.g., nvm).
  if (nodePath && isNativeLinuxPath(nodePath) && !/^\/(?:usr|bin|sbin)\//.test(nodePath)) {
    ensureLocalBin();
    bwrapFlags.push('--ro-bind', nodePath, `${SANDBOX_LOCAL_BIN}/node`);
  }

  // Expose native CLI binary if it lives outside /usr (e.g., $HOME/.local/bin/claude or npm-global).
  let containerCliBin = cliBin || '';
  if (containerCliBin) {
    if (!isValidPosixAbsPath(containerCliBin)) {
      throw new Error('Invalid cliBin for bubblewrap');
    }
    const alreadyMounted = /^\/(?:usr|bin|sbin|opt\/acc-hooks|workspace)\//.test(containerCliBin)
      || containerCliBin.startsWith(`${SANDBOX_HOME}/`);
    if (containerCliBin === nodePath && localBinReady) {
      containerCliBin = SANDBOX_LOCAL_BIN + '/node';
    } else if (!alreadyMounted) {
      const npmPrefix = detectNpmPrefix(cliRealBin || containerCliBin);
      const binName = path.posix.basename(containerCliBin).replace(/[^A-Za-z0-9._-]/g, '_') || 'cli';
      if (npmPrefix) {
        bwrapFlags.push('--ro-bind', npmPrefix, '/opt/acc-cli');
        containerCliBin = `/opt/acc-cli/bin/${binName}`;
      } else {
        ensureLocalBin();
        bwrapFlags.push('--ro-bind', containerCliBin, `${SANDBOX_LOCAL_BIN}/${binName}`);
        containerCliBin = `${SANDBOX_LOCAL_BIN}/${binName}`;
      }
    }
  }

  bwrapFlags.push(
    '--clearenv',
    '--setenv', 'HOME', SANDBOX_HOME,
    '--setenv', 'PATH', `/usr/local/bin:/usr/bin:/bin:${SANDBOX_LOCAL_BIN}`,
    '--setenv', 'TERM', 'xterm',
    '--setenv', 'LANG', 'C.UTF-8',
    '--setenv', 'AGENT_CHAT_SANDBOX', '1',
    '--setenv', 'AGENT_CHAT_SANDBOX_TIER', 'container',
  );
  if (socketPathWsl) {
    bwrapFlags.push('--setenv', 'AGENT_CHAT_PIPE', '/run/acc-mcp.sock');
  }

  for (const [k, v] of Object.entries(env || {})) {
    if (!VALID_ENV_KEY_RE.test(k) || isBlockedEnvKey(k)) continue;
    if (typeof v !== 'string' || CONTROL_CHARS_RE.test(v)) continue;
    bwrapFlags.push('--setenv', k, v);
  }

  if (containerCliBin) {
    bwrapFlags.push('--', containerCliBin, ...(Array.isArray(cliArgs) ? cliArgs.map(String) : []));
  }

  if (distro) {
    return ['-d', distro, '--exec', bwrapPath || '/usr/bin/bwrap', ...bwrapFlags];
  }
  return bwrapFlags;
}

const SEED_HOME_SCRIPT = [
  'set -e',
  'HOME_DIR="$1"',
  'AGENT="$2"',
  'umask 077',
  'mkdir -m 0700 "$HOME_DIR"',
  'mkdir -p "$HOME_DIR/.local/bin"',
  'shift 2',
  // A selected account is supplied as explicit source/destination pairs.
  // Never enter the default WSL $HOME branch, including on a failed copy.
  'if [ "$1" = "--profile" ]; then',
  '  shift',
  '  while [ "$#" -gt 0 ]; do',
  '    test -f "$1" && test ! -L "$1" || exit 1',
  '    mkdir -p "$(dirname "$HOME_DIR/$2")"',
  '    cp -- "$1" "$HOME_DIR/$2"',
  '    chmod 0600 "$HOME_DIR/$2"',
  '    shift 2',
  '  done',
  '  exit 0',
  'fi',
  'copy_file() {',
  '  src="$1"; dst="$2"',
  '  if [ -f "$src" ]; then',
  '    mkdir -p "$(dirname "$dst")"',
  '    cp -p "$src" "$dst" 2>/dev/null || cp "$src" "$dst"',
  '    chmod 0600 "$dst" 2>/dev/null || true',
  '  fi',
  '}',
  'case "$AGENT" in',
  '  claude)',
  '    copy_file "$HOME/.claude.json" "$HOME_DIR/.claude.json"',
  '    copy_file "$HOME/.claude/.credentials.json" "$HOME_DIR/.claude/.credentials.json"',
  '    ;;',
  '  codex)',
  '    copy_file "$HOME/.codex/auth.json" "$HOME_DIR/.codex/auth.json"',
  '    copy_file "$HOME/.codex/config.toml" "$HOME_DIR/.codex/config.toml"',
  '    ;;',
  '  antigravity)',
  '    copy_file "$HOME/.gemini/oauth_creds.json" "$HOME_DIR/.gemini/oauth_creds.json"',
  '    copy_file "$HOME/.gemini/google_accounts.json" "$HOME_DIR/.gemini/google_accounts.json"',
  '    copy_file "$HOME/.gemini/config/config.json" "$HOME_DIR/.gemini/config/config.json"',
  '    copy_file "$HOME/.gemini/antigravity-cli/settings.json" "$HOME_DIR/.gemini/antigravity-cli/settings.json"',
  '    copy_file "$HOME/.gemini/antigravity-cli/auth.json" "$HOME_DIR/.gemini/antigravity-cli/auth.json"',
  '    copy_file "$HOME/.gemini/antigravity-cli/tokens.json" "$HOME_DIR/.gemini/antigravity-cli/tokens.json"',
  '    copy_file "$HOME/.config/agy/auth.json" "$HOME_DIR/.config/agy/auth.json"',
  '    ;;',
  'esac',
].join('\n');

function createIsolatedWslHome(distro, homeWsl, agent, runSync, files) {
  if (!SAFE_HOME_DIR_RE.test(homeWsl)) {
    throw new Error('Invalid isolated home path');
  }
  const safeAgent = SAFE_AGENT_RE.test(String(agent || '')) ? String(agent || '') : '';
  const profile = [];
  if (files) {
    profile.push('--profile');
    for (const [relative, source] of files) {
      const src = toWslPath(source);
      if (!src) throw Error('Invalid WSL account path');
      profile.push(src, relative);
    }
  }
  const r = runSync('wsl.exe', ['-d', distro, '--exec', '/bin/sh', '-c', SEED_HOME_SCRIPT, '--', homeWsl, safeAgent, ...profile], {
    timeout: 10000,
    windowsHide: true,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (r.error || r.status !== 0) {
    throw new Error(`Failed to prepare isolated WSL home: ${r.error?.message || (r.stderr || '').trim() || `exit ${r.status}`}`);
  }
}

function removeIsolatedWslHome(distro, homeWsl, runSync = spawnSync) {
  if (!distro || !SAFE_HOME_DIR_RE.test(homeWsl)) return;
  try {
    runSync('wsl.exe', ['-d', distro, '--exec', '/bin/rm', '-rf', '--', homeWsl], {
      timeout: 5000,
      windowsHide: true,
      stdio: 'ignore',
    });
  } catch { /* best-effort cleanup */ }
}

// Pin the approved real path. Check again when rebuilding the command line,
// including after asynchronous relay startup and before each CLI launch.
function checkedGrant(grant, cwd, blocked) {
  const requested = grant.requestedPath || grant.pathWin || grant.path;
  if (!requested) return null;
  try {
    const real = fs.realpathSync.native(requested);
    const approved = grant.realPath || grant.approvedRealPath || grant.pathWin || grant.path;
    if (path.relative(approved, real) || isForbiddenSandboxCwd(real, blocked)) return null;
    if (!fs.statSync(real).isDirectory()) return null;
    fs.accessSync(real, fs.constants.R_OK);
    const rel = path.relative(cwd, real);
    if (!rel || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep))) return null;
    const pathWsl = toWslPath(real);
    return pathWsl && { ...grant, requestedPath: requested, realPath: real, pathWin: real, pathWsl };
  } catch { return null; }
}

async function prepareWslContainerTurn(job, opts = {}) {
  const blocked = [opts.stateDir, opts.tokenDir, ...(opts.blockedDirs || [])];
  let cwd;
  try { cwd = fs.realpathSync.native(sandboxCwd(job?.cwd, blocked)); }
  catch (error) { return { ok: false, error: error.message }; }
  const wsl = opts.wsl || probeWslCapabilities(opts);
  if (!wsl || !wsl.available) {
    return { ok: false, error: `WSL2 container unavailable (${wsl?.reason || 'unknown'})` };
  }

  const cwdWsl = toWslPath(cwd);
  if (!cwdWsl || (opts.cwdWsl && opts.cwdWsl !== cwdWsl)) {
    return { ok: false, error: 'Invalid workspace path for WSL2 container' };
  }

  let hooksWsl = opts.hooksWsl || '';
  if (!hooksWsl && opts.hooksDir && fs.existsSync(opts.hooksDir)) {
    hooksWsl = toWslPath(opts.hooksDir) || '';
  } else if (!hooksWsl && opts.appRoot) {
    const candidate = path.join(opts.appRoot, 'hooks');
    if (fs.existsSync(candidate)) hooksWsl = toWslPath(candidate) || '';
  }

  const turnToken = crypto.randomBytes(8).toString('hex');
  const homeWsl = `/tmp/acc-home-${turnToken}`;
  const runSync = opts.spawnSync || spawnSync;

  const accountId = opts.accountId || job.accountId || job.account?.id || 'auto';
  let staged, files;
  try {
    const accountAuthDir = opts.accountAuthDir || job.accountAuthDir;
    files = accountId !== 'auto' || accountAuthDir || opts.homeDir
      ? authFiles(job.agent, { accountId, accountAuthDir, homeDir: opts.homeDir }) : null;
    staged = stageAttachments(opts.stateDir, opts.attachments || job.attachments, true);
    if (staged.dir && !toWslPath(staged.dir)) throw Error('Invalid WSL attachment path');
  } catch (e) {
    staged?.close();
    return { ok: false, error: e.message };
  }
  try {
    createIsolatedWslHome(wsl.distro, homeWsl, job?.agent || '', runSync, files);
  } catch (e) {
    staged?.close();
    removeIsolatedWslHome(wsl.distro, homeWsl, runSync);
    return { ok: false, error: e.message };
  }

  let relay = null;
  const mcpPort = opts.mcpPort ?? opts.port;
  if (opts.bridge !== false && mcpPort) {
    try {
      relay = await startWslMcpRelay({
        distro: wsl.distro,
        nodePath: wsl.nodePath,
        mcpPort,
        mcpHost: opts.mcpHost || '127.0.0.1',
        id: turnToken,
        readyTimeoutMs: opts.readyTimeoutMs || 10000,
        spawnFn: opts.spawnFn || spawn,
      });
    } catch (e) {
      staged.close();
      removeIsolatedWslHome(wsl.distro, homeWsl, runSync);
      return { ok: false, error: e.message };
    }
  }

  const grants = [];
  const usedNames = new Set();
  for (const input of Array.isArray(opts.grants) ? opts.grants : []) {
    const g = input && checkedGrant(input, cwd, blocked);
    if (!g) continue;
    grants.push({
      ...g,
      mode: g.mode || (g.access === 'write' ? 'rw' : 'rx'),
      access: g.access || (g.mode === 'rw' ? 'write' : 'read'),
      scope: g.scope || 'session',
      name: safeGrantName(g.name || g.pathWsl, usedNames),
    });
  }

  const agent = job?.agent || '';
  const cliBin = opts.cliBin || wsl.agents?.[agent] || '';
  const cliRealBin = opts.cliRealBin || wsl.agentRealPaths?.[agent] || cliBin;
  const mode = opts.mode || job?.mode || 'readonly';
  const socketPathWsl = relay?.socketPathWsl || '';

  const containerNodePath = /^\/(?:usr|bin|sbin)\//.test(wsl.nodePath)
    ? wsl.nodePath : SANDBOX_LOCAL_BIN + '/node';
  // Keep the current mount list independent of grants queued during this turn.
  const approved = grants.map(g => ({ ...g }));
  function buildSpawnArgs(overrideBin, overrideArgs, overrideEnv) {
    if (path.relative(cwd, fs.realpathSync.native(job.cwd))) throw Error('Sandbox workspace changed');
    const env = { ...(overrideEnv || opts.env || {}) };
    if (accountId !== 'auto') {
      for (const key of Object.keys(env)) if (PROFILE_OVERRIDES.has(key.toUpperCase())) delete env[key];
    }
    return buildBwrapArgs({
      distro: wsl.distro,
      bwrapPath: wsl.bwrapPath,
      nodePath: wsl.nodePath,
      cwdWsl,
      hooksWsl,
      homeWsl,
      socketPathWsl,
      mode,
      attachmentsWsl: staged.dir && toWslPath(staged.dir),
      grants: approved.map(g => checkedGrant(g, cwd, blocked)).filter(Boolean),
      cliBin: overrideBin || cliBin,
      cliRealBin: overrideBin && overrideBin !== cliBin ? overrideBin : cliRealBin,
      cliArgs: overrideArgs !== undefined ? overrideArgs : (opts.cliArgs || []),
      env,
      usrLinks: wsl.usrLinks,
      hasBinfmtMisc: wsl.hasBinfmtMisc,
    });
  }

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    try {
      if (relay) await relay.close();
    } catch { /* ignore relay close errors */ }
    removeIsolatedWslHome(wsl.distro, homeWsl, runSync);
    staged.close();
  }

  let args;
  try { args = cliBin ? buildSpawnArgs(cliBin, opts.cliArgs || [], opts.env || {}) : []; }
  catch (error) { await close(); return { ok: false, error: error.message }; }

  return {
    ok: true,
    tier: 'container',
    exe: 'wsl.exe',
    distro: wsl.distro,
    bwrapPath: wsl.bwrapPath,
    nodePath: wsl.nodePath,
    containerNodePath,
    attachmentMap: staged.attachmentMap,
    cliBin,
    cliRealBin,
    cwdWsl,
    hooksWsl,
    homeWsl,
    socketPathWsl,
    grants,
    args,
    env: {
      AGENT_CHAT_SANDBOX: '1',
      AGENT_CHAT_SANDBOX_TIER: 'container',
      ...(socketPathWsl ? { AGENT_CHAT_PIPE: '/run/acc-mcp.sock' } : {}),
    },
    buildSpawnArgs,
    close,
  };
}

module.exports = {
  isForbiddenSandboxCwd,
  toWslPath,
  toWinPath,
  probeWslCapabilities, probeWslCapabilitiesAsync,
  isAllowedAgentRoute,
  startWslMcpRelay,
  buildBwrapArgs,
  prepareWslContainerTurn,
  pickSafeContainerEnv,
  safeGrantName,
  SERVER_ONLY_ENV,
};
