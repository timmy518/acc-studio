'use strict';
// Auto-discovers native CLI binaries (jj, dolt, git, gh, python, tailscale) across PATH and user-space install folders.
// ACC Studio's own copies of jj and Dolt (scripts/install-tools.js, which `npm ci` runs) sit in <program folder>/tools/bin, or in
// AGENTCHAT_TOOLS_DIR/bin when that is set. That folder is searched first: it is filled only when a tool was missing on this PC or
// the user asked for ACC Studio's copy (npm run tools -- --force). STUDIO_BIN_<NAME> still beats every folder.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const cache = new Map();
const APP_ROOT = path.resolve(__dirname, '..', '..', '..');
const toolsBin = () => path.join(process.env.AGENTCHAT_TOOLS_DIR ? path.resolve(process.env.AGENTCHAT_TOOLS_DIR) : path.join(APP_ROOT, 'tools'), 'bin');
const isWin = process.platform === 'win32';
const candidates = name => (isWin && !/\.(exe|cmd|bat)$/i.test(name) ? [name + '.exe', name + '.cmd', name + '.bat'] : [name]);

function extraDirs() {
  const dirs = [];
  if (isWin) {
    const home = process.env.USERPROFILE || require('node:os').homedir() || '';
    const local = process.env.LOCALAPPDATA || (home ? path.join(home, 'AppData', 'Local') : '');
    const roaming = process.env.APPDATA || (home ? path.join(home, 'AppData', 'Roaming') : '');
    const prog = process.env.ProgramFiles || 'C:\\Program Files';
    if (home) {
      dirs.push(path.join(home, '.local', 'bin'));
    }
    if (roaming) {
      dirs.push(
        path.join(roaming, 'npm', 'node_modules', '@openai', 'codex', 'node_modules', '@openai', 'codex-win32-x64', 'vendor', 'x86_64-pc-windows-msvc', 'bin'),
        path.join(roaming, 'npm')
      );
    }
    if (local) {
      dirs.push(
        path.join(local, 'agy', 'bin'),
        path.join(local, 'Programs', 'dolt', 'dolt-windows-amd64', 'bin'),
        path.join(local, 'Programs', 'dolt', 'bin'),
        path.join(local, 'Microsoft', 'WinGet', 'Links'),
        path.join(local, 'Microsoft', 'WinGet', 'Packages', 'jj-vcs.jj_Microsoft.Winget.Source_8wekyb3d8bbwe')
      );
      try {
        const pkgs = path.join(local, 'Microsoft', 'WinGet', 'Packages');
        if (fs.existsSync(pkgs)) {
          for (const d of fs.readdirSync(pkgs)) {
            if (/^(jj-vcs\.jj|DoltHub\.Dolt)/i.test(d)) {
              const p = path.join(pkgs, d);
              dirs.push(p, path.join(p, 'bin'));
            }
          }
        }
      } catch { /* ignore */ }
    }
    dirs.push(
      path.join(prog, 'Dolt', 'bin'),
      path.join(prog, 'Git', 'cmd'),
      path.join(prog, 'GitHub CLI'),
      path.join(prog, 'Tailscale')
    );
  } else {
    dirs.push('/usr/local/bin', '/opt/homebrew/bin', path.join(process.env.HOME || '', '.local', 'bin'), path.join(process.env.HOME || '', '.cargo', 'bin'));
  }
  return dirs;
}

function findBin(name) {
  const envKey = 'STUDIO_BIN_' + name.toUpperCase().replace(/[^A-Z0-9]/g, '_');
  if (process.env[envKey] && fs.existsSync(process.env[envKey])) return process.env[envKey];
  if (cache.has(name)) return cache.get(name);

  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const allDirs = [toolsBin(), ...pathDirs, ...extraDirs()];
  // Prefer native .exe across all dirs before falling back to .cmd/.bat wrappers
  for (const file of candidates(name)) {
    for (const dir of allDirs) {
      const full = path.join(dir, file);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) {
          cache.set(name, full);
          return full;
        }
      } catch { /* ignore */ }
    }
  }
  cache.set(name, null);
  return null;
}

function probeBin(name, versionArgs = ['--version']) {
  const bin = findBin(name);
  if (!bin) return { installed: false, path: null, version: null };
  try {
    const out = execFileSync(bin, versionArgs, { encoding: 'utf8', windowsHide: true, timeout: 4000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    return { installed: true, path: bin, version: out.split(/\r?\n/)[0] || '' };
  } catch (e) {
    return { installed: true, path: bin, version: null, error: e.message };
  }
}

function capabilities() {
  return {
    git: probeBin('git', ['--version']),
    jj: probeBin('jj', ['--version']),
    dolt: probeBin('dolt', ['version']),
    gh: probeBin('gh', ['--version']),
    python: probeBin('python', ['--version']),
    tailscale: probeBin('tailscale', ['version'])
  };
}

function clearCache() { cache.clear(); }

module.exports = { findBin, probeBin, capabilities, clearCache };
