'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fileURLToPath } = require('node:url');

let defaultSecretName;
try {
  ({ secretName: defaultSecretName } = require('./file-view'));
} catch {
  defaultSecretName = p => /(?:^|[\\/])(?:\.env(?:\.|$)|master\.key|password|credentials|auth\.json|vault|id_rsa|id_ed25519)/i.test(String(p || ''));
}

// Protected path segments and browser credential/cookie stores.
const PROTECTED_SUBPATH_RE = /(?:^|\/)(?:\.git\/hooks|\.ssh|\.gnupg|\.aws|\.acc-studio\/cli-accounts)(?:\/|$)/i;
const EXTRA_SECRET_SEGMENT_RE = /^(?:\.?vault(?:\.(?:json|db|key|enc|sqlite3?))?|\.?credentials(?:\.(?:json|xml|ya?ml|ini|txt|db))?|auth\.json|master\.key|password\.txt|\.env(?:\..+)?|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?)$/i;
const BROWSER_SECRET_PATH_RE = /(?:^|\/)(?:Google\/Chrome\/User Data|Microsoft\/Edge\/User Data|BraveSoftware\/Brave-Browser\/User Data|Chromium\/User Data|Vivaldi\/User Data|Arc\/User Data|Opera Software\/Opera Stable|Mozilla\/Firefox\/Profiles|\.mozilla\/firefox|(?:browser|chrome|chromium)[-_]profile|\.config\/(?:google-chrome|chromium|microsoft-edge|BraveSoftware)|Library\/Application Support\/(?:Google\/Chrome|Microsoft Edge|BraveSoftware|Firefox\/Profiles)|Library\/Safari|Login Data(?: For Account|-journal)?|Web Data(?:-journal)?|Extension Cookies|Safe Browsing Cookies|cookies\.sqlite(?:-wal|-shm)?|key4\.db|logins\.json|(?:Default|Profile \d+|Network)\/Cookies(?:-journal)?|User Data\/Local State)(?:\/|$)/i;
const SHORT_83_SEGMENT_RE = /~[0-9]/;
const WIN_DEVICE_SEGMENT_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;

function isWinStylePath(p) {
  return /^[A-Za-z]:(?:[\\/]|$)/.test(p) || /^[\\/]{2}/.test(p);
}

function isUncPath(p) {
  return /^[\\/]{2}/.test(p) || /^file:[\\/]{2}[^\\/]/i.test(p);
}

function uncShareRoot(p) {
  let s = String(p || '');
  if (/^file:/i.test(s)) {
    try { s = fileURLToPath(s); } catch { return null; }
  }
  const m = /^[\\/]{2}([^\\/]+)[\\/]+([^\\/]+)/.exec(s);
  if (!m || /^[?.]$/.test(m[1]) || /^\.\.?$/.test(m[2])) return null;
  return (m[1] + '/' + m[2]).toLowerCase();
}

function isFilesystemRoot(raw, resolved) {
  const s = String(raw || '').trim();
  if (/^[\\/]+$/.test(s) || /^[A-Za-z]:[\\/]*$/.test(s)) return true;
  if (/^[\\/]{2}[^\\/]+[\\/]+[^\\/]+[\\/]*$/.test(s)) return true;
  if (resolved) {
    if (/^[A-Za-z]:[\\/]*$/.test(resolved) || resolved === '/') return true;
    const parsed = (isWinStylePath(resolved) ? path.win32 : path).parse(resolved);
    if (parsed.root && resolved === parsed.root) return true;
  }
  return false;
}

function withinPath(parentDir, candidate) {
  if (!parentDir || !candidate) return false;
  const win = process.platform === 'win32' || isWinStylePath(parentDir) || isWinStylePath(candidate);
  const pMod = win ? path.win32 : path;
  const a = win ? pMod.resolve(parentDir).replace(/\//g, '\\').toLowerCase() : pMod.resolve(parentDir);
  const b = win ? pMod.resolve(candidate).replace(/\//g, '\\').toLowerCase() : pMod.resolve(candidate);
  const rel = pMod.relative(a, b);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + pMod.sep) && !pMod.isAbsolute(rel));
}

function canonicalUserProtectedDirs(targetPaths = []) {
  const dirs = new Set();
  // Expand each spelling once per target. Never retain a home or a real path across checks.
  const winHomes = new Set();
  const posixHomes = new Set();
  const addWinHome = home => {
    if (!home || winHomes.has(home)) return;
    winHomes.add(home);
    for (const rel of [
      '.ssh',
      '.gnupg',
      '.aws',
      '.acc-studio\\cli-accounts',
      'AppData\\Local\\.acc-studio\\cli-accounts',
      'AppData\\Local\\Google\\Chrome\\User Data',
      'AppData\\Local\\Microsoft\\Edge\\User Data',
      'AppData\\Local\\BraveSoftware\\Brave-Browser\\User Data',
      'AppData\\Local\\Chromium\\User Data',
      'AppData\\Local\\Vivaldi\\User Data',
      'AppData\\Local\\Arc\\User Data',
      'AppData\\Roaming\\Mozilla\\Firefox\\Profiles',
      'AppData\\Roaming\\Opera Software\\Opera Stable',
    ]) {
      dirs.add(path.win32.join(home, rel));
    }
  };
  const addPosixHome = home => {
    if (!home || posixHomes.has(home)) return;
    posixHomes.add(home);
    for (const rel of [
      '.ssh',
      '.gnupg',
      '.aws',
      '.acc-studio/cli-accounts',
      '.mozilla/firefox',
      '.config/google-chrome',
      '.config/chromium',
      '.config/microsoft-edge',
      '.config/BraveSoftware',
      'Library/Application Support/Google/Chrome',
      'Library/Application Support/Microsoft Edge',
      'Library/Application Support/BraveSoftware',
      'Library/Application Support/Firefox/Profiles',
      'Library/Safari',
    ]) {
      dirs.add(path.posix.join(home, rel));
    }
  };

  const hostHome = os.homedir();
  if (hostHome) {
    if (isWinStylePath(hostHome)) addWinHome(hostHome);
    else addPosixHome(hostHome);
  }
  if (process.env.USERPROFILE && isWinStylePath(process.env.USERPROFILE)) {
    addWinHome(process.env.USERPROFILE);
  }
  if (process.env.LOCALAPPDATA && isWinStylePath(process.env.LOCALAPPDATA)) {
    for (const rel of [
      '.acc-studio\\cli-accounts',
      'Google\\Chrome\\User Data',
      'Microsoft\\Edge\\User Data',
      'BraveSoftware\\Brave-Browser\\User Data',
      'Chromium\\User Data',
      'Vivaldi\\User Data',
      'Arc\\User Data',
    ]) {
      dirs.add(path.win32.join(process.env.LOCALAPPDATA, rel));
    }
  }
  if (process.env.APPDATA && isWinStylePath(process.env.APPDATA)) {
    for (const rel of ['Mozilla\\Firefox\\Profiles', 'Opera Software\\Opera Stable']) {
      dirs.add(path.win32.join(process.env.APPDATA, rel));
    }
  }

  for (const p of targetPaths) {
    const s = String(p || '');
    const winMatch = /^([A-Za-z]:[\\/]Users[\\/][^\\/]+)/i.exec(s);
    if (winMatch) addWinHome(winMatch[1]);
    const macMatch = /^(\/Users\/[^/]+)/.exec(s);
    if (macMatch) addPosixHome(macMatch[1]);
    const linuxMatch = /^(\/home\/[^/]+)/.exec(s);
    if (linuxMatch) addPosixHome(linuxMatch[1]);
  }
  return [...dirs];
}

function protectedHit(dir, lexicalAbs, resolvedReal, allowParent) {
  if (withinPath(dir, lexicalAbs)) return 'inside';
  if (!allowParent && withinPath(lexicalAbs, dir)) return 'parent';
  if (resolvedReal !== lexicalAbs) {
    if (withinPath(dir, resolvedReal)) return 'inside';
    if (!allowParent && withinPath(resolvedReal, dir)) return 'parent';
  }
  return '';
}

function matchesProtectedName(targetPath, secretFn) {
  const raw = String(targetPath || '');
  const norm = raw.replace(/\\/g, '/').replace(/\/+/g, '/');
  if (PROTECTED_SUBPATH_RE.test(norm) || BROWSER_SECRET_PATH_RE.test(norm)) return true;
  const segments = norm.split('/').filter(Boolean);
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (i === 0 && /^[A-Za-z]:$/.test(seg)) continue;
    if (EXTRA_SECRET_SEGMENT_RE.test(seg)) return true;
  }
  try {
    if (typeof secretFn === 'function' && secretFn(raw)) return true;
    if (typeof secretFn === 'function' && isWinStylePath(raw) && process.platform !== 'win32') {
      const posixLike = '/' + segments.filter((s, idx) => !(idx === 0 && /^[A-Za-z]:$/.test(s))).join('/');
      if (secretFn(posixLike)) return true;
    }
  } catch {
    return true;
  }
  return false;
}

function resolveClosestRealPath(lexicalAbs) {
  // On non-Windows hosts testing synthetic Windows paths (e.g. C:\vault\master.key), keep lexical check without probing local C: filenames.
  if (process.platform !== 'win32' && /^[A-Za-z]:[\\/]/.test(lexicalAbs)) {
    return { ok: true, real: lexicalAbs };
  }
  let cur = lexicalAbs;
  while (true) {
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        const next = path.dirname(cur);
        if (next === cur) return { ok: true, real: lexicalAbs };
        cur = next;
        continue;
      }
      // Unreadable ancestor (EACCES/EPERM/ELOOP/etc.) — fail closed!
      return { ok: false, reason: 'Unreadable or inaccessible path ancestor.' };
    }
    // `cur` exists as a directory entry (could be a symlink, junction, directory, or file).
    let realBase;
    try {
      realBase = fs.realpathSync.native(cur);
    } catch {
      // Dangling or unreadable symlink — never treat as safe!
      return { ok: false, reason: 'Dangling or unreadable symbolic link is blocked.' };
    }
    const rel = path.relative(cur, lexicalAbs);
    const resolved = rel ? path.resolve(realBase, rel) : realBase;
    return { ok: true, real: resolved, realAncestor: realBase, existingEntry: cur, isSymlink: st.isSymbolicLink() };
  }
}

function hasSymlinkBeforeDotDot(rawTarget, baseDir) {
  if (!/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(rawTarget)) return false;
  if (process.platform !== 'win32' && /^[A-Za-z]:[\\/]/.test(rawTarget)) return false;
  const parsed = path.parse(rawTarget);
  let cur = parsed.root ? parsed.root : path.resolve(baseDir || process.cwd());
  const rest = parsed.root ? rawTarget.slice(parsed.root.length) : rawTarget;
  for (const part of rest.split(/[\\/]+/).filter(Boolean)) {
    if (part === '.') continue;
    if (part === '..') {
      try {
        const st = fs.lstatSync(cur);
        if (st.isSymbolicLink()) return true;
      } catch (err) {
        if (err && err.code !== 'ENOENT' && err.code !== 'ENOTDIR') return true;
      }
    }
    cur = path.join(cur, part);
  }
  return false;
}

function validateAndCheckPath(rawInput, { baseDir, job, ctx, check83 = true, allowJobCwdExact = false }) {
  if (typeof rawInput !== 'string') {
    return { blocked: true, reason: 'Target path must be a non-empty string.' };
  }
  if (rawInput.includes('\0') || /[\x00-\x1f]/.test(rawInput)) {
    return { blocked: true, reason: 'Target path contains null byte or control characters.' };
  }
  let raw = rawInput.trim();
  if (!raw || raw.length > 4096) {
    return { blocked: true, reason: 'Target path is empty or exceeds maximum length.' };
  }
  // Win32 device namespace prefix (\\.\, \\?\) is blocked outright.
  if (/^[\\/]{2}[.?][\\/]/.test(raw)) {
    return { blocked: true, reason: 'Win32 device namespace paths are blocked.' };
  }
  if (/^file:/i.test(raw)) {
    if (isUncPath(raw)) {
      return { blocked: true, reason: 'Untrusted UNC file URL is blocked.' };
    }
    try { raw = fileURLToPath(raw); } catch {
      return { blocked: true, reason: 'Malformed file URL path.' };
    }
  }
  if (isUncPath(raw)) {
    const isRemote = job?.remote === true || job?.fromLocal === false || ctx?.remote === true;
    const share = uncShareRoot(raw);
    const trustedShares = Array.isArray(ctx?.trustedUncRoots)
      ? new Set(ctx.trustedUncRoots.map(s => String(s).toLowerCase()))
      : new Set();
    if (!share || isRemote || !trustedShares.has(share)) {
      return { blocked: true, reason: 'UNC network share path is blocked.' };
    }
  }

  // Validate individual raw segments for 8.3 short names, invalid chars, ADS colons, trailing dots/spaces, and reserved devices.
  const rawSegments = raw.split(/[\\/]+/).filter(Boolean);
  for (let i = 0; i < rawSegments.length; i++) {
    const seg = rawSegments[i];
    if (i === 0 && /^[A-Za-z]:$/.test(seg)) continue;
    if (check83 && SHORT_83_SEGMENT_RE.test(seg)) {
      return { blocked: true, reason: 'Windows 8.3 short-name path segment is blocked.' };
    }
    if (/[<>"|?*:]/.test(seg)) {
      return { blocked: true, reason: 'Target path contains invalid characters or alternate data stream.' };
    }
    if (seg !== '.' && seg !== '..' && /[ .]$/.test(seg)) {
      return { blocked: true, reason: 'Target path segment has trailing dot or space.' };
    }
    if (WIN_DEVICE_SEGMENT_RE.test(seg)) {
      return { blocked: true, reason: 'Target path references a reserved Windows device name.' };
    }
  }

  const winAbs = /^[A-Za-z]:(?:[\\/]|$)/.test(raw);
  const lexicalAbs = winAbs && process.platform !== 'win32'
    ? path.win32.resolve(raw)
    : path.resolve(baseDir || process.cwd(), raw);

  if (isFilesystemRoot(raw, lexicalAbs)) {
    return { blocked: true, reason: 'Filesystem root access is blocked.' };
  }

  if (hasSymlinkBeforeDotDot(raw, baseDir)) {
    return { blocked: true, reason: 'Parent traversal across a symbolic link is blocked.' };
  }

  const secretFn = ctx?.secretName || defaultSecretName;
  if (matchesProtectedName(raw, secretFn) || matchesProtectedName(lexicalAbs, secretFn)) {
    return { blocked: true, reason: 'Target path matches a protected secret or credential path.' };
  }

  const realInfo = isUncPath(lexicalAbs) ? { ok: true, real: lexicalAbs } : resolveClosestRealPath(lexicalAbs);
  if (!realInfo.ok) {
    return { blocked: true, reason: realInfo.reason };
  }
  const resolvedReal = realInfo.real;

  if (isFilesystemRoot(resolvedReal, resolvedReal)) {
    return { blocked: true, reason: 'Resolved target path is a filesystem root.' };
  }

  // A "~" followed by a digit cannot span a separator or occur in a drive prefix.
  if (check83 && SHORT_83_SEGMENT_RE.test(resolvedReal) && !(allowJobCwdExact && withinPath(resolvedReal, baseDir))) {
    return { blocked: true, reason: 'Resolved target path contains a Windows 8.3 short-name segment.' };
  }

  if (matchesProtectedName(resolvedReal, secretFn)) {
    return { blocked: true, reason: 'Resolved real path matches a protected secret or credential path.' };
  }

  // If a path lexically appears to sit inside job.cwd, ensure no internal symlink escapes outside job.cwd.
  if (job?.cwd && !isUncPath(job.cwd) && !(process.platform !== 'win32' && isWinStylePath(job.cwd))) {
    const cwdLex = path.resolve(job.cwd);
    const cwdRealInfo = resolveClosestRealPath(cwdLex);
    if (!cwdRealInfo.ok) return { blocked: true, reason: cwdRealInfo.reason };
    const cwdReal = cwdRealInfo.real;
    if (withinPath(cwdLex, lexicalAbs) && !withinPath(cwdReal, resolvedReal)) {
      return { blocked: true, reason: 'Symbolic link inside workspace escapes outside job working directory.' };
    }
  }

  const protectedEntries = [
    ...(Array.isArray(ctx?.blockedDirs) ? ctx.blockedDirs : []).map(dir => ({ dir, allowParent: false })),
    ...canonicalUserProtectedDirs([raw, lexicalAbs, resolvedReal]).map(dir => ({ dir, allowParent: false })),
    ...[ctx?.stateDir, ctx?.workStateDir, ctx?.tokenDir].map(dir => ({ dir, allowParent: allowJobCwdExact })),
  ].filter(e => typeof e.dir === 'string' && e.dir.trim());

  for (const { dir: rawDir, allowParent } of protectedEntries) {
    const dirTrim = rawDir.trim();
    const dirLex = isWinStylePath(dirTrim) && process.platform !== 'win32'
      ? path.win32.resolve(dirTrim)
      : path.resolve(dirTrim);
    let hit = protectedHit(dirLex, lexicalAbs, resolvedReal, allowParent);
    if (!hit && !isUncPath(dirLex) && !(process.platform !== 'win32' && isWinStylePath(dirLex))) {
      // Re-probe even repeated entries. Only the pure string comparisons can be reused.
      const dirRealInfo = resolveClosestRealPath(dirLex);
      if (dirRealInfo.ok && dirRealInfo.real !== dirLex) {
        hit = protectedHit(dirRealInfo.real, lexicalAbs, resolvedReal, allowParent);
      }
    }
    if (hit) {
      return {
        blocked: true,
        reason: hit === 'parent'
          ? 'Target path contains a protected credential, browser, state, or blocked directory.'
          : 'Target path resolves inside a protected state or blocked directory.',
      };
    }
  }

  return { blocked: false, lexicalAbs, resolvedReal };
}

function isRecursiveDeleteStrictlyInsideCwd(command, jobCwd, actionCwd) {
  if (!jobCwd || typeof jobCwd !== 'string' || !jobCwd.trim()) return false;
  const cmd = String(command || '').trim();
  // Fail closed to ASK_USER if chained, piped, redirected, or using env/subshell/home/wildcard expansion.
  if (/[;|&`\r\n$%~*?]/.test(cmd)) return false;

  const baseCwd = actionCwd ? String(actionCwd).trim() : jobCwd.trim();
  if (!withinPath(jobCwd, baseCwd)) return false;

  const tokens = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(cmd)) !== null) {
    tokens.push(m[1] ?? m[2] ?? m[3]);
  }
  if (tokens.length < 2) return false;

  const head = path.basename(tokens[0]).toLowerCase().replace(/\.(?:exe|cmd|bat)$/i, '');
  const targets = [];

  if (head === 'rm') {
    let afterDashDash = false;
    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!afterDashDash && tok === '--') { afterDashDash = true; continue; }
      if (!afterDashDash && tok.startsWith('-')) continue;
      targets.push(tok);
    }
  } else if (head === 'remove-item' || head === 'ri') {
    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i];
      if (/^-(?:Path|LiteralPath)$/i.test(tok)) {
        if (i + 1 >= tokens.length) return false;
        targets.push(tokens[++i]);
      } else if (tok.startsWith('-')) {
        if (/^-(?:Filter|Include|Exclude|Stream)$/i.test(tok)) return false;
        continue;
      } else {
        targets.push(tok);
      }
    }
  } else if (head === 'rmdir' || head === 'rd' || head === 'del' || head === 'erase') {
    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.startsWith('/')) continue;
      targets.push(tok);
    }
  } else {
    return false;
  }

  if (!targets.length) return false;

  const win = process.platform === 'win32' || isWinStylePath(jobCwd);
  const pMod = win ? path.win32 : path;
  const resolvedJobCwd = pMod.resolve(jobCwd);
  const resolvedBase = pMod.resolve(resolvedJobCwd, baseCwd);
  if (!withinPath(resolvedJobCwd, resolvedBase)) return false;

  for (const t of targets) {
    if (!t || isUncPath(t)) return false;
    const resolvedTarget = isWinStylePath(t) && !win ? path.win32.resolve(t) : pMod.resolve(resolvedBase, t);
    // Must be strictly inside job.cwd (never job.cwd itself, never outside).
    if (!withinPath(resolvedJobCwd, resolvedTarget)) return false;
    const sameRoot = win
      ? resolvedTarget.replace(/\//g, '\\').toLowerCase() === resolvedJobCwd.replace(/\//g, '\\').toLowerCase()
      : resolvedTarget === resolvedJobCwd;
    if (sameRoot) return false;
    if (!win || process.platform === 'win32') {
      const realJob = resolveClosestRealPath(resolvedJobCwd);
      const realTarget = resolveClosestRealPath(resolvedTarget);
      if (!realJob.ok || !realTarget.ok) return false;
      if (!withinPath(realJob.real, realTarget.real) || realJob.real.toLowerCase() === realTarget.real.toLowerCase()) {
        return false;
      }
    }
  }
  return true;
}

module.exports = { validateAndCheckPath, isRecursiveDeleteStrictlyInsideCwd };
