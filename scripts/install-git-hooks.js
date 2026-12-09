#!/usr/bin/env node
'use strict';
// Installs ACC Studio's commit-msg hook into a Git repository. Every commit a model makes there by hand during a window turn
// then keeps the repository owner and the turn's model, in the order the user chose in ⚙ 커밋 표기 (by default the owner
// authors and the model follows as co-author; a commit made the other way is refused with the command that fixes it). The
// rules are in src/studio/vcs/coauthors.js, which is copied next to the hook. Auto-pushed commits follow the same settings.
//
//   node scripts/install-git-hooks.js [--repo <folder>] [--owner "Name <email>"] [--force]
//
// --owner sets the repository's user.name / user.email: the owner auto-push and the hook credit. Use an address GitHub
// links to your account (for example the noreply one) if commits should show your account.
// --force replaces a commit-msg hook that is not ACC Studio's.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const MARK = 'acc-coauthors';
const HOOK = [
  '#!/bin/sh',
  `# ${MARK}: ACC Studio commit credit, installed by scripts/install-git-hooks.js.`,
  '# Keeps the owner and the window turn\'s model on every commit, in the order the user chose (AGENT_CHAT_* from the server).',
  '# Only a commit made against that order in a window turn is refused (exit code 3 from the script); any other failure lets it through.',
  'command -v node >/dev/null 2>&1 || exit 0',
  'node "$(dirname "$0")/acc-coauthors.js" --commit-msg "$1" >/dev/null',
  '[ $? -eq 3 ] && exit 1',
  'exit 0',
  ''
].join('\n');

function install({ repo = process.cwd(), owner = null, force = false } = {}) {
  const git = args => {
    const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true });
    if (r.status !== 0) throw Error(String(r.stderr || r.stdout || 'git failed').trim());
    return String(r.stdout || '').trim();
  };
  git(['rev-parse', '--show-toplevel']); // refuses outside a work tree
  if (owner) {
    const m = /^\s*([^<>]*?)\s*<([^<>\s]+@[^<>\s]+)>\s*$/.exec(String(owner));
    if (!m || !m[1]) throw Error('--owner must look like "Name <email>"');
    git(['config', '--local', 'user.name', m[1]]);
    git(['config', '--local', 'user.email', m[2]]);
  }
  // --git-path follows core.hooksPath, and a linked worktree's hooks are the main repository's
  const hooks = path.resolve(repo, git(['rev-parse', '--git-path', 'hooks']));
  const hookFile = path.join(hooks, 'commit-msg');
  if (fs.existsSync(hookFile) && !fs.readFileSync(hookFile, 'utf8').includes(MARK) && !force) {
    throw Error(`another commit-msg hook is installed: ${hookFile} (--force replaces it)`);
  }
  fs.mkdirSync(hooks, { recursive: true });
  fs.copyFileSync(path.join(__dirname, '..', 'src', 'studio', 'vcs', 'coauthors.js'), path.join(hooks, 'acc-coauthors.js'));
  fs.writeFileSync(hookFile, HOOK, { mode: 0o755 });
  const read = key => { try { return git(['config', '--local', '--get', key]); } catch { return ''; } };
  return { hooks, hookFile, owner: { name: read('user.name'), email: read('user.email') } };
}

if (require.main === module) {
  const arg = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };
  try {
    const res = install({ repo: arg('--repo') || process.cwd(), owner: arg('--owner'), force: process.argv.includes('--force') });
    console.log(`commit-msg hook installed: ${res.hookFile}`);
    console.log(res.owner.email ? `owner: ${res.owner.name} <${res.owner.email}>` : 'owner: not set (git config user.name / user.email, or --owner)');
  } catch (e) {
    console.error(String(e.message || e));
    process.exit(1);
  }
}

module.exports = { install, MARK };
