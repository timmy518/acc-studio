'use strict';

const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { isForbiddenSandboxCwd, verifiedCheckout, pickSafeWinEnv } = require('../sandbox/win-sandbox');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { T: defaultT } = require('./i18n');
const { killTree } = require('./kill-tree');
const defaultWslSandbox = require('../sandbox/wsl-sandbox');

const ISOLATION_MODES = Object.freeze(['auto', 'win', 'container', 'host']);
const TIER_RANK = Object.freeze({ host: 0, win: 1, container: 2 });

const WINDOWS_PROJECT_EXT_RE = /\.(?:csproj|sln|vcxproj|ps1|bat|cmd)$/i;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const MAX_BROKER_OUTPUT_BYTES = 64 * 1024;

let cachedWinSandbox = null;
function lazyWinSandbox() {
  if (cachedWinSandbox) return cachedWinSandbox;
  try {
    cachedWinSandbox = require('../sandbox/win-sandbox');
  } catch {
    return null;
  }
  return cachedWinSandbox;
}

function asIsolation(v) {
  return typeof v === 'string' && ISOLATION_MODES.includes(v) ? v : 'auto';
}

function isWindowsProject(cwd) {
  if (typeof cwd !== 'string' || !cwd || CONTROL_CHARS_RE.test(cwd)) return false;
  try {
    const desktopWin = path.join(cwd, 'desktop', 'windows');
    if (fs.statSync(desktopWin, { throwIfNoEntry: false })?.isDirectory()) return true;
  } catch { /* ignore */ }
  try {
    const entries = fs.readdirSync(cwd, { withFileTypes: true });
    for (const entry of entries) {
      if (WINDOWS_PROJECT_EXT_RE.test(entry.name)) return true;
    }
  } catch {
    return false;
  }
  return false;
}

function checkTierAvailability(tier, { agent, wsl, win, platform, T }) {
  if (tier === 'host') return { ok: true };
  if (tier === 'win') {
    if (platform !== 'win32') {
      return { ok: false, error: T('Windows 격리 모드는 Windows 환경에서만 사용할 수 있습니다.') };
    }
    if (!win?.available) {
      return {
        ok: false,
        error: T('Windows 격리 실행기를 사용할 수 없습니다{0}.', win?.error ? ` (${win.error})` : ''),
      };
    }
    return { ok: true };
  }
  if (tier === 'container') {
    if (!wsl?.available) {
      return {
        ok: false,
        error: T('컨테이너(WSL2/bwrap) 격리를 사용할 수 없습니다. WSL2 배포판과 bubblewrap(bwrap), Node.js 설치를 확인하세요.'),
      };
    }
    if (!agent || !wsl?.agents?.[agent]) {
      return {
        ok: false,
        error: T('컨테이너 격리에 필요한 Linux용 {0} CLI가 WSL2에 설치되어 있지 않습니다.', agent || '모델'),
      };
    }
    return { ok: true };
  }
  return { ok: false, error: T('알 수 없는 격리 수준입니다: {0}', String(tier)) };
}

function resolveEffectiveTier(job, { wsl, win, settings, platform = process.platform, T = defaultT } = {}) {
  const requested = asIsolation(job?.isolation);
  const agent = String(job?.agent || '');
  const minTier = job?.minTier && Object.hasOwn(TIER_RANK, job.minTier) ? job.minTier : null;

  // Manual tier: never silently downgrade.
  if (requested !== 'auto') {
    let target = requested;
    let clamped = false;
    if (minTier && TIER_RANK[target] < TIER_RANK[minTier]) {
      target = minTier;
      clamped = true;
    }
    const check = checkTierAvailability(target, { agent, wsl, win, platform, T });
    if (!check.ok) {
      return {
        error: clamped
          ? T('상위 턴의 격리 수준({0}) 이하로 낮출 수 없습니다: {1}', minTier, check.error)
          : check.error,
      };
    }
    return { tier: target, isolation: requested, clamped };
  }

  // Automatic tier selection.
  const hasWslAgent = !!(wsl?.available && agent && wsl?.agents?.[agent]);
  const hasWin = !!(platform === 'win32' && win?.available);
  const winProject = isWindowsProject(job?.cwd);
  const containerResumeOk = !job?.resumeId || job?.resumeTier === 'container';
  const preferContainer = job?.mode === 'bypass' || settings?.sandbox?.preferContainer === true;

  let candidate;
  if (hasWslAgent && !winProject && containerResumeOk && preferContainer) {
    candidate = 'container';
  } else if (hasWin) {
    candidate = 'win';
  } else if (hasWslAgent && !winProject) {
    candidate = 'container';
  } else {
    candidate = 'host';
  }

  if (minTier && TIER_RANK[candidate] < TIER_RANK[minTier]) {
    const check = checkTierAvailability(minTier, { agent, wsl, win, platform, T });
    if (!check.ok) {
      return {
        error: T('상위 턴의 격리 수준({0}) 이하로 낮출 수 없습니다: {1}', minTier, check.error),
      };
    }
    return { tier: minTier, isolation: 'auto', clamped: true };
  }

  return { tier: candidate, isolation: 'auto', clamped: false };
}

function samePathKey(p, platform) {
  return platform === 'win32' ? p.toLowerCase() : p;
}

function within(root, file) {
  const rel = path.relative(root, file);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function canonicalReal(p) {
  const abs = path.resolve(p);
  let cur = abs;
  while (!fs.lstatSync(cur, { throwIfNoEntry: false })) {
    const parent = path.dirname(cur);
    if (parent === cur) return abs;
    cur = parent;
  }
  try {
    const realParent = fs.realpathSync.native(cur);
    const rel = path.relative(cur, abs);
    return rel ? path.resolve(realParent, rel) : realParent;
  } catch {
    return abs;
  }
}

function stripServerOnlyEnv(env, serverOnlySet) {
  const out = {};
  if (!env || typeof env !== 'object') return out;
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (serverOnlySet.has(k.toUpperCase())) continue;
    out[k] = v;
  }
  return out;
}

function mergeEnv(base, overrides, serverOnlySet, platform) {
  const out = stripServerOnlyEnv(base, serverOnlySet);
  if (!overrides || typeof overrides !== 'object') return out;
  const ci = platform === 'win32';
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) continue;
    if (serverOnlySet.has(k.toUpperCase())) continue;
    if (ci) {
      const upper = k.toUpperCase();
      for (const existing of Object.keys(out)) {
        if (existing !== k && existing.toUpperCase() === upper) delete out[existing];
      }
    }
    out[k] = v;
  }
  return out;
}

function convKeyFor(job) {
  return String(job?.sandboxKey || job?.convKey || job?.root || job?.convRoot || job?.sessionId || job?.id || 'default');
}

function appendCapped(chunks, state, buf) {
  if (state.bytes >= MAX_BROKER_OUTPUT_BYTES) {
    state.truncated = true;
    return;
  }
  const rem = MAX_BROKER_OUTPUT_BYTES - state.bytes;
  if (buf.length > rem) {
    chunks.push(buf.subarray(0, rem));
    state.bytes += rem;
    state.truncated = true;
  } else {
    chunks.push(buf);
    state.bytes += buf.length;
  }
}

function stopBroker(child) {
  if (child.exitCode != null || child.signalCode != null) return;
  try { killTree(child.pid, () => child.kill()); } catch { /* already gone */ }
}

function killBrokerChildren(job) {
  for (const child of job?.brokerChildren || []) stopBroker(child);
  job?.brokerChildren?.clear();
}

function createSandboxRuntime({
  STATE_DIR,
  WORK_STATE_DIR = process.env.WORK_VERSION_STATE_DIR || STATE_DIR,
  isVerifiedCopy,
  TOKEN_DIR,
  APP_ROOT,
  PORT,
  spawnModel = spawn,
  cleanChildEnv,
  blockedDirs = [],
  getSettings = () => ({}),
  T = defaultT,
  winSandbox: injectedWinSandbox,
  wslSandbox = defaultWslSandbox,
  platform = process.platform,
} = {}) {
  const getWin = () => (injectedWinSandbox !== undefined ? injectedWinSandbox : lazyWinSandbox());
  const serverOnlySet = wslSandbox.SERVER_ONLY_ENV || defaultWslSandbox.SERVER_ONLY_ENV;
  const protectedDirs = [...new Set([...blockedDirs, WORK_STATE_DIR].filter(Boolean))];
  const privateDirs = [STATE_DIR, TOKEN_DIR, ...protectedDirs].filter(Boolean);
  const checkoutBySandbox = new WeakMap();

  let cachedCaps = null;
  // Map<convKey, Map<normalizedPathKey, GrantRecord>>
  const sessionGrantsByConv = new Map();
  const nextTurnGrants = new Map();
  const profileKeys = new Map();

  function registerProfileKey(convKey, key) {
    if (!convKey || !key) return;
    if (!profileKeys.has(convKey)) profileKeys.set(convKey, new Set());
    profileKeys.get(convKey).add(key);
  }

  function consumeNextTurnGrants(convKey) {
    const queue = nextTurnGrants.get(convKey);
    nextTurnGrants.delete(convKey);
    return [...(queue?.values() || [])];
  }

  function getSessionGrantMap(convKey) {
    let map = sessionGrantsByConv.get(convKey);
    if (!map) {
      map = new Map();
      sessionGrantsByConv.set(convKey, map);
    }
    return map;
  }

  function refreshCapabilities() {
    const winMod = getWin();
    let win;
    if (platform !== 'win32') {
      win = { available: false, binPath: '', error: 'non-windows' };
    } else if (!winMod || typeof winMod.ensureWinSandboxBinary !== 'function') {
      win = { available: false, binPath: '', error: 'win-sandbox unavailable' };
    } else {
      try {
        const res = winMod.ensureWinSandboxBinary(STATE_DIR);
        win = {
          available: !!res?.available,
          binPath: String(res?.binPath || ''),
          ...(res?.error ? { error: String(res.error) } : {}),
        };
      } catch (e) {
        win = { available: false, binPath: '', error: e.message };
      }
    }

    let wsl;
    try {
      wsl = wslSandbox.probeWslCapabilities({ platform });
    } catch (e) {
      wsl = {
        available: false,
        distro: '',
        bwrapPath: '',
        nodePath: '',
        agents: { claude: null, codex: null, antigravity: null },
        reason: e.message || 'probe-failed',
      };
    }

    cachedCaps = { win, wsl, probedAt: Date.now() };
    return cachedCaps;
  }

  function capabilities() {
    return cachedCaps || refreshCapabilities();
  }

  function metaInfo() {
    const caps = capabilities();
    const agents = caps.wsl?.agents || {};
    return {
      platform,
      win: !!caps.win?.available,
      ...(caps.win?.error ? { winError: caps.win.error } : {}),
      container: {
        available: !!caps.wsl?.available,
        distro: caps.wsl?.distro || '',
        agents: {
          claude: !!agents.claude,
          codex: !!agents.codex,
          antigravity: !!agents.antigravity,
        },
        reason: caps.wsl?.reason || '',
      },
      defaultIsolation: asIsolation(getSettings()?.defaults?.isolation),
    };
  }

  function buildCleanEnv(extra = {}) {
    if (typeof cleanChildEnv === 'function') {
      return stripServerOnlyEnv(cleanChildEnv(extra), serverOnlySet);
    }
    return stripServerOnlyEnv({ ...process.env, ...extra }, serverOnlySet);
  }

  function isPathBlocked(targetPath) {
    const resolved = path.resolve(targetPath);
    const real = canonicalReal(resolved);
    for (const dir of privateDirs) {
      if (!dir) continue;
      const bResolved = path.resolve(dir);
      const bReal = canonicalReal(bResolved);
      if (
        within(bResolved, resolved) || within(bReal, real) ||
        within(bResolved, real) || within(bReal, resolved) ||
        within(resolved, bResolved) || within(real, bReal)
      ) {
        return true;
      }
    }
    return false;
  }

  async function prepareTurn(job, opts = {}) {
    job.isolation = asIsolation(job.isolation);
    if (process.env.AGENT_CHAT_SANDBOX_DISABLE === '1') {
      job.effectiveTier = 'host';
      job.sandbox = { disabled: true, tier: 'host' };
      job.sandboxEnv = { AGENT_CHAT_SANDBOX_TIER: 'host' };
      return { ok: true, isolation: job.isolation, tier: 'host', disabled: true, sandbox: job.sandbox };
    }
    const checkout = job.isolation !== 'host' && verifiedCheckout(
      job.cwd, opts.isVerifiedCopy ?? isVerifiedCopy, WORK_STATE_DIR, STATE_DIR, TOKEN_DIR,
    );
    const turnDirs = checkout ? [...protectedDirs, checkout] : protectedDirs;
    if (job.isolation !== 'host' && isForbiddenSandboxCwd(job.cwd, [STATE_DIR, TOKEN_DIR, ...turnDirs])) {
      return { ok: false, error: T('이 폴더는 격리할 수 없습니다. 프로젝트 하위 폴더를 선택하거나 격리 설정을 직접 Host로 변경하세요.') };
    }
    const caps = capabilities();
    const settings = (typeof getSettings === 'function' ? getSettings() : null) || {};
    const resolved = resolveEffectiveTier(job, {
      wsl: caps.wsl,
      win: caps.win,
      settings,
      platform,
      T,
    });

    if (resolved.error) {
      return { ok: false, error: resolved.error };
    }
    job.effectiveTier = resolved.tier;
    const convKey = convKeyFor(job);
    if (job.root && job.sandboxKey) registerProfileKey(job.root, job.sandboxKey);
    const account = {
      accountId: opts.accountId || job.accountId || job.account?.id || 'auto',
      accountGeneration: opts.accountGeneration ?? job.accountGeneration ?? job.account?.generation,
      accountAuthDir: opts.accountAuthDir || job.accountAuthDir ||
        (job.agent === 'claude' ? job.accountEnv?.CLAUDE_CONFIG_DIR : job.accountEnv?.CODEX_HOME),
      homeDir: opts.homeDir,
    };

    if (job.effectiveTier === 'host') {
      job.sandbox = {
        tier: 'host',
        binPath: caps.win?.available ? caps.win.binPath : '',
        convKey,
        onceGrants: [],
        grants: [],
      };
      job.sandboxEnv = { AGENT_CHAT_SANDBOX_TIER: 'host' };
      return { ok: true, isolation: job.isolation, tier: 'host', sandbox: job.sandbox };
    }

    if (job.effectiveTier === 'win') {
      const winMod = getWin();
      if (!winMod || typeof winMod.prepareWinSandboxTurn !== 'function') {
        return { ok: false, error: T('Windows 격리 실행기를 사용할 수 없습니다.') };
      }
      const extraGrants = [...(sessionGrantsByConv.get(convKey)?.values() || [])]
        .map(g => ({ path: g.path, access: g.access }));
      const cliBin = opts.bin || job.bin || '';
      const prep = winMod.prepareWinSandboxTurn(job, {
        stateDir: STATE_DIR,
        tokenDir: TOKEN_DIR,
        ...account,
        appRoot: APP_ROOT,
        bin: cliBin,
        cwd: job.cwd,
        mode: job.mode,
        attachments: opts.attachments || job.attachments || [],
        extraGrants,
        port: PORT,
        mcpPort: PORT,
        blockedDirs: turnDirs,
        settings,
        convKey,
      });
      if (!prep || !prep.ok) {
        return { ok: false, error: prep?.error || T('Windows 격리 환경 준비에 실패했습니다.') };
      }
      job.sandbox = {
        ...prep,
        tier: 'win',
        convKey,
        onceGrants: [],
      };
      if (checkout) checkoutBySandbox.set(job.sandbox, checkout);
      job.sandboxEnv = pickSafeWinEnv({
        ...(prep.env || {}),
        AGENT_CHAT_SANDBOX: '1',
        AGENT_CHAT_SANDBOX_TIER: 'win',
        ...(prep.pipePath ? { AGENT_CHAT_PIPE: prep.pipePath } : {}),
        ...(prep.nodePath && !prep.env?.AGENT_CHAT_SANDBOX_NODE ? { AGENT_CHAT_SANDBOX_NODE: prep.nodePath } : {}),
      });
      return { ok: true, isolation: job.isolation, tier: 'win', sandbox: job.sandbox };
    }

    // tier === 'container'
    // Drain synchronously, before another concurrent preparation can consume the same grant.
    const mounts = new Map(sessionGrantsByConv.get(convKey));
    for (const grant of consumeNextTurnGrants(convKey)) mounts.set(samePathKey(grant.path, platform), grant);
    const prep = await wslSandbox.prepareWslContainerTurn(job, {
      wsl: caps.wsl,
      appRoot: APP_ROOT,
      hooksDir: APP_ROOT ? path.join(APP_ROOT, 'hooks') : '',
      mcpPort: PORT,
      grants: [...mounts.values()],
      stateDir: STATE_DIR,
      tokenDir: TOKEN_DIR,
      blockedDirs: turnDirs,
      attachments: opts.attachments || job.attachments || [],
      ...account,
      settings,
    });
    if (!prep || !prep.ok) {
      return { ok: false, error: prep?.error || T('컨테이너 격리 환경 준비에 실패했습니다.') };
    }
    job.sandbox = {
      ...prep,
      tier: 'container',
      convKey,
      onceGrants: [],
    };
    if (checkout) checkoutBySandbox.set(job.sandbox, checkout);
    job.sandboxEnv = stripServerOnlyEnv({
      ...(prep.env || {}),
      AGENT_CHAT_SANDBOX: '1',
      AGENT_CHAT_SANDBOX_TIER: 'container',
      ...(prep.socketPathWsl ? { AGENT_CHAT_PIPE: '/run/acc-mcp.sock' } : {}),
    }, serverOnlySet);
    return { ok: true, isolation: job.isolation, tier: 'container', sandbox: job.sandbox };
  }

  function spawnForJob(job, bin, args = [], options = {}) {
    const sb = job?.sandbox;
    if (!sb || sb.disabled) {
      return spawnModel(bin, args, options);
    }

    const mergedEnv = mergeEnv(
      options.env || buildCleanEnv(),
      job.sandboxEnv || {},
      serverOnlySet,
      platform,
    );
    const tier = sb.tier || job.effectiveTier || 'host';
    const winMod = getWin();

    if (tier === 'win') {
      const winArgs = [...(sb.args || []), '--', bin, ...args];
      return spawnModel(sb.binPath, winArgs, {
        ...options,
        windowsHide: true,
        env: pickSafeWinEnv(mergedEnv),
      });
    }

    if (tier === 'host') {
      const caps = capabilities();
      const hostBin = sb.binPath || (caps.win?.available ? caps.win.binPath : '');
      if (platform === 'win32' && hostBin && winMod && typeof winMod.buildHostJobArgs === 'function') {
        const jobArgs = winMod.buildHostJobArgs({
          maxProcs: job.maxProcs ?? 256,
          memMb: job.memMb ?? 0,
          cwd: options.cwd || job.cwd || process.cwd(),
          exe: bin,
          args,
        });
        return spawnModel(hostBin, jobArgs, {
          ...options,
          windowsHide: true,
          env: mergedEnv,
        });
      }
      return spawnModel(bin, args, { ...options, env: mergedEnv });
    }

    // tier === 'container'
    const effectiveCliBin = typeof bin === 'string' && bin.startsWith('/') ? bin : (sb.cliBin || bin);
    const containerEnv = wslSandbox.pickSafeContainerEnv(mergedEnv);
    const wslArgs = typeof sb.buildSpawnArgs === 'function'
      ? sb.buildSpawnArgs(effectiveCliBin, args, containerEnv)
      : sb.args || [];
    const hostEnv = buildCleanEnv();

    const caps = capabilities();
    if (platform === 'win32' && caps.win?.available && caps.win.binPath && winMod && typeof winMod.buildHostJobArgs === 'function') {
      const jobArgs = winMod.buildHostJobArgs({
        maxProcs: job.maxProcs ?? 256,
        memMb: job.memMb ?? 0,
        cwd: options.cwd || job.cwd || process.cwd(),
        exe: 'wsl.exe',
        args: wslArgs,
      });
      return spawnModel(caps.win.binPath, jobArgs, {
        ...options,
        windowsHide: true,
        env: hostEnv,
      });
    }

    return spawnModel('wsl.exe', wslArgs, {
      ...options,
      windowsHide: true,
      env: hostEnv,
    });
  }

  function grantFolder(job, targetDir, access = 'read', scope = 'once') {
    if (typeof targetDir !== 'string' || !targetDir.trim() || CONTROL_CHARS_RE.test(targetDir)) {
      return { ok: false, path: '', access: 'read', scope: 'once', error: T('유효하지 않은 폴더 경로입니다.') };
    }
    if (/^[\\/]{2}/.test(targetDir)) {
      return { ok: false, path: targetDir, access: 'read', scope: 'once', error: T('네트워크(UNC) 경로는 허용할 수 없습니다.') };
    }
    const isAbs = platform === 'win32'
      ? /^[A-Za-z]:[\\/]/.test(targetDir)
      : path.isAbsolute(targetDir);
    if (!isAbs) {
      return { ok: false, path: targetDir, access: 'read', scope: 'once', error: T('절대 경로가 필요합니다.') };
    }

    const normAccess = (access === 'write' || access === 'rw') ? 'write' : 'read';
    const mode = normAccess === 'write' ? 'rw' : 'rx';
    const normScope = scope === 'session' ? 'session' : 'once';

    let realTarget;
    try {
      realTarget = fs.realpathSync.native(targetDir);
      if (!fs.statSync(realTarget).isDirectory()) throw Error('Expected directory');
      fs.accessSync(realTarget, fs.constants.R_OK);
    } catch {
      return { ok: false, path: targetDir, access: normAccess, scope: normScope, error: T('유효하지 않은 폴더 경로입니다.') };
    }
    const pinned = { realPath: realTarget, requestedPath: path.resolve(targetDir) };
    if (isForbiddenSandboxCwd(targetDir, privateDirs) || isPathBlocked(realTarget) || isPathBlocked(targetDir)) {
      return {
        ok: false,
        path: realTarget,
        access: normAccess,
        scope: normScope,
        error: T('보호된 경로는 모델에 허용할 수 없습니다.'),
      };
    }

    const sb = job?.sandbox;
    const convKey = sb?.convKey || convKeyFor(job);
    const tier = sb?.tier || job?.effectiveTier || 'host';
    const pKey = samePathKey(realTarget, platform);

    if (!sb || sb.disabled || tier === 'host') {
      const rec = { ...pinned, path: realTarget, pathWin: realTarget, mode, access: normAccess, scope: normScope };
      if (normScope === 'session') getSessionGrantMap(convKey).set(pKey, rec);
      else if (sb) (sb.onceGrants ||= []).push(rec);
      return { ok: true, path: realTarget, access: normAccess, scope: normScope };
    }

    if (tier === 'win') {
      const winMod = getWin();
      if (!winMod || typeof winMod.grantFolder !== 'function') {
        return { ok: false, path: realTarget, access: normAccess, scope: normScope, error: T('Windows 격리 실행기를 사용할 수 없습니다.') };
      }
      const r = winMod.grantFolder(STATE_DIR, sb.sidName, realTarget, mode, convKey);
      if (!r?.ok) {
        return {
          ok: false,
          path: realTarget,
          access: normAccess,
          scope: normScope,
          error: r?.error || T('폴더 권한 부여에 실패했습니다.'),
        };
      }
      const rec = { ...pinned, path: realTarget, pathWin: realTarget, mode, access: normAccess, scope: normScope };
      const sessMap = getSessionGrantMap(convKey);
      if (normScope === 'session') {
        sessMap.set(pKey, rec);
        if (Array.isArray(sb.onceGrants)) {
          sb.onceGrants = sb.onceGrants.filter(g => samePathKey(g.path, platform) !== pKey);
        }
      } else {
        const previous = sessMap.get(pKey);
        if (previous && previous.access !== normAccess) rec.prevAccess = previous.access;
        sb.onceGrants = (sb.onceGrants || []).filter(g => samePathKey(g.path, platform) !== pKey);
        if (!previous || rec.prevAccess) sb.onceGrants.push(rec);
      }
      return { ok: true, path: realTarget, access: normAccess, scope: normScope };
    }

    // tier === 'container': mount takes effect on next turn / continuation.
    const pathWsl = wslSandbox.toWslPath(realTarget);
    if (!pathWsl) {
      return { ok: false, path: realTarget, access: normAccess, scope: normScope, error: T('WSL 경로로 변환할 수 없는 폴더입니다.') };
    }
    const pending = nextTurnGrants.get(convKey) || new Map();
    const usedNames = new Set([
      ...[...pending.values()].map(g => g.name.toLowerCase()),
      ...(sb.grants || []).map(g => String(g.name || '').toLowerCase()),
      ...[...(sessionGrantsByConv.get(convKey)?.values() || [])].map(g => String(g.name || '').toLowerCase()),
    ].filter(Boolean));
    const name = pending.get(pKey)?.name || sessionGrantsByConv.get(convKey)?.get(pKey)?.name ||
      wslSandbox.safeGrantName(pathWsl, usedNames);
    const rec = { ...pinned, path: realTarget, pathWin: realTarget, pathWsl, name, mode, access: normAccess, scope: normScope };
    if (normScope === 'session') {
      pending.delete(pKey);
      getSessionGrantMap(convKey).set(pKey, rec);
    } else {
      pending.set(pKey, rec);
      nextTurnGrants.set(convKey, pending);
    }
    return {
      ok: true,
      path: realTarget,
      pathWsl,
      mountPath: `/mnt/grants/${name}`,
      access: normAccess,
      scope: normScope,
      appliesOnNextTurn: true,
    };
  }

  function brokerExec(job, { command, cwd, tier = 'win', timeoutMs = 60000, shell } = {}) {
    return new Promise(resolve => {
      if (typeof command !== 'string' || !command.trim() || command.includes('\0')) {
        return resolve({ ok: false, exitCode: -1, stdout: '', stderr: '', error: T('유효하지 않은 명령입니다.') });
      }
      if (tier !== 'win' && tier !== 'host') {
        return resolve({
          ok: false,
          exitCode: -1,
          stdout: '',
          stderr: '',
          error: T('브로커 명령은 win 또는 host 격리에서만 실행할 수 있습니다.'),
        });
      }

      const execCwd = cwd || job?.cwd || process.cwd();
      const limitMs = Math.min(Math.max(Number(timeoutMs) || 60000, 100), 600000);
      const winMod = getWin();
      const caps = capabilities();
      let env = buildCleanEnv();
      let broker;

      let shellExe;
      let shellArgs;
      if (platform === 'win32') {
        if (shell === 'cmd') {
          shellExe = process.env.ComSpec || 'cmd.exe';
          shellArgs = ['/d', '/s', '/c', command];
        } else {
          shellExe = 'powershell.exe';
          shellArgs = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command];
        }
      } else {
        shellExe = '/bin/sh';
        shellArgs = ['-c', command];
      }

      let targetExe = shellExe;
      let targetArgs = shellArgs;

      if (tier === 'win') {
        if (platform !== 'win32') {
          return resolve({ ok: false, exitCode: -1, stdout: '', stderr: '', error: T('Windows 격리 모드는 Windows 환경에서만 사용할 수 있습니다.') });
        }
        if (!caps.win?.available || !winMod) {
          return resolve({ ok: false, exitCode: -1, stdout: '', stderr: '', error: T('Windows 격리 실행기를 사용할 수 없습니다.') });
        }
        // A broker has its own SID, writable home and lifetime. It has no
        // model credentials or MCP pipe, even when its cwd equals the main job's.
        const convKey = job?.sandbox?.convKey || convKeyFor(job);
        const extraGrants = [...(sessionGrantsByConv.get(convKey)?.values() || [])]
          .map(g => ({ path: g.path, access: g.access }));
        const checkout = checkoutBySandbox.get(job?.sandbox);
        broker = winMod.prepareWinSandboxTurn?.(
          { id: randomUUID(), cwd: execCwd, mode: job?.mode || 'safe' },
          { stateDir: STATE_DIR, tokenDir: TOKEN_DIR, bin: shellExe, cwd: execCwd,
            mode: job?.mode || 'safe', extraGrants, convKey, broker: true,
            blockedDirs: checkout ? [...protectedDirs, checkout] : protectedDirs,
            attachments: [], port: 0, mcpPort: 0, maxProcs: 64 },
        );
        if (!broker?.ok || !broker.binPath || !Array.isArray(broker.args) ||
            broker.args.includes('--pipe-name') || broker.args.includes('--mcp-port') ||
            (broker.sidName && broker.sidName === job?.sandbox?.sidName)) {
          broker?.close?.();
          return resolve({ ok: false, exitCode: -1, stdout: '', stderr: '', error: broker?.error || T('Windows 격리 환경 준비에 실패했습니다.') });
        }
        env = pickSafeWinEnv(mergeEnv(env, broker.env, serverOnlySet, platform));
        for (const key of Object.keys(env)) {
          if (/^(?:AGENT_CHAT_|WORK_)/.test(key) && !/^AGENT_CHAT_SANDBOX(?:_|$)/.test(key)) delete env[key];
        }
        targetExe = broker.binPath;
        targetArgs = [...broker.args, '--', shellExe, ...shellArgs];
      } else if (platform === 'win32' && caps.win?.available && caps.win.binPath && winMod && typeof winMod.buildHostJobArgs === 'function') {
        targetExe = caps.win.binPath;
        targetArgs = winMod.buildHostJobArgs({
          maxProcs: 64,
          memMb: 0,
          cwd: execCwd,
          exe: shellExe,
          args: shellArgs,
        });
      }

      let child;
      try {
        child = spawnModel(targetExe, targetArgs, {
          cwd: execCwd,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          env,
        });
      } catch (e) {
        broker?.close?.();
        return resolve({ ok: false, exitCode: -1, stdout: '', stderr: '', error: e.message });
      }
      if (job) (job.brokerChildren ||= new Set()).add(child);

      const stdoutChunks = [];
      const stderrChunks = [];
      const outState = { bytes: 0, truncated: false };
      const errState = { bytes: 0, truncated: false };
      let timedOut = false;
      let settled = false;

      const finish = result => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        job?.brokerChildren?.delete(child);
        try { broker?.close?.(); } catch { /* The grant journal remains available for purge. */ }
        resolve(result);
      };

      const timer = setTimeout(() => {
        timedOut = true;
        stopBroker(child);
      }, limitMs);

      child.stdout?.on('data', chunk => appendCapped(stdoutChunks, outState, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      child.stderr?.on('data', chunk => appendCapped(stderrChunks, errState, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));

      child.on('error', err => {
        finish({
          ok: false,
          exitCode: -1,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
          error: err.message,
        });
      });

      child.on('close', code => {
        const exitCode = typeof code === 'number' ? code : -1;
        const stdout = Buffer.concat(stdoutChunks).toString('utf8');
        const stderr = Buffer.concat(stderrChunks).toString('utf8');
        if (timedOut) {
          return finish({
            ok: false,
            exitCode,
            stdout,
            stderr,
            error: T('명령 실행 시간이 초과되었습니다.'),
          });
        }
        finish({
          ok: exitCode === 0,
          exitCode,
          stdout,
          stderr,
        });
      });
    });
  }

  async function finishTurn(job) {
    if (!job) return;
    killBrokerChildren(job);
    const sb = job.sandbox;
    // Clear job references synchronously before awaiting async bridge shutdown.
    // Never mutate conversation isolation settings (Auto-Relock invariant).
    job.sandbox = null;
    job.sandboxEnv = null;
    if (!sb) return;

    const convKey = sb.convKey || convKeyFor(job);

    if (sb.tier === 'win' && !sb.disabled && Array.isArray(sb.onceGrants) && sb.onceGrants.length) {
      const winMod = getWin();
      for (const grant of sb.onceGrants) {
        try {
          if (grant.prevAccess) {
            const mode = grant.prevAccess === 'read' ? 'rx' : 'rw';
            if (winMod?.grantFolder?.(STATE_DIR, sb.sidName, grant.path, mode, convKey)?.ok) continue;
          }
          winMod?.revokeFolder?.(STATE_DIR, sb.sidName, grant.path, convKey);
        } catch { /* best-effort revoke */ }
      }
    }

    if (typeof sb.close === 'function') {
      try {
        await sb.close(job);
      } catch { /* best-effort bridge cleanup */ }
    }
  }

  function cleanupConversation(convRoot) {
    const convKey = String(convRoot || '');
    const keys = new Set([convKey, ...(profileKeys.get(convKey) || [])]);
    profileKeys.delete(convKey);
    const winMod = getWin();
    let revoked = 0;
    const errors = [];
    for (const key of keys) {
      sessionGrantsByConv.delete(key);
      nextTurnGrants.delete(key);
      try {
        const result = winMod?.cleanupConversationSandbox?.(STATE_DIR, key);
        revoked += result?.revoked || 0;
        if (result?.errors?.length) errors.push(...result.errors);
        else if (result?.ok === false) errors.push(result.error || 'Sandbox cleanup failed');
      } catch (error) { errors.push(error.message); }
    }
    return { ok: !errors.length, revoked, errors };
  }

  function rewritePathForHost(job, p) {
    if (!job || job.effectiveTier !== 'container' || typeof p !== 'string') return p;
    const mapped = wslSandbox.toWinPath(p, job.cwd, job.sandbox?.grants);
    return mapped || p;
  }

  function getSessionGrants(convRoot) {
    return [...(sessionGrantsByConv.get(String(convRoot || ''))?.values() || [])];
  }

  return {
    capabilities,
    refreshCapabilities,
    metaInfo,
    prepareTurn,
    spawnForJob,
    grantFolder,
    brokerExec,
    killBrokerChildren,
    consumeNextTurnGrants,
    registerProfileKey,
    finishTurn,
    cleanupConversation,
    rewritePathForHost,
    getSessionGrants,
  };
}

module.exports = {
  ISOLATION_MODES,
  TIER_RANK,
  asIsolation,
  isForbiddenSandboxCwd,
  killBrokerChildren,
  isWindowsProject,
  resolveEffectiveTier,
  createSandboxRuntime,
};
