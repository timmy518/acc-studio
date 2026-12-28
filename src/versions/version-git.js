'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { hostGitFlags } = require('../server/snapshots');

function versionGit(root, args, options) {
  let flags;
  try { flags = hostGitFlags(root); }
  catch (error) { return { status: -1, error }; }
  return spawnSync('git', [...flags, '-c', 'safe.directory=' + root.replace(/\\/g, '/'), '-C', root, ...args], {
    windowsHide: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }, ...options,
  });
}

function gitHead(root) {
  if (!fs.existsSync(path.join(root, '.git'))) return null;
  const result = versionGit(root, ['rev-parse', '--verify', 'HEAD'], { encoding: 'utf8', timeout: 3000 });
  const head = result.stdout?.trim();
  return result.status === 0 && /^[a-f0-9]{40,64}$/.test(head) ? head : null;
}

module.exports = { versionGit, gitHead };
