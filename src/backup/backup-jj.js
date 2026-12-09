'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { T } = require('../server/i18n');
const { execFileSync } = require('node:child_process');
const { findBin } = require('../studio/ops/studio-bins');

const projectKey = /^[a-f0-9]{12}$/;
const workspaceName = /^[a-zA-Z0-9_-]{1,64}$/;
const opId = /^[a-f0-9]{64,128}$/;

function directories(root, valid) {
  const stat = fs.lstatSync(root, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!stat.isDirectory()) throw Error(T('jj 폴더를 확인하세요: {0}', root));
  return fs.readdirSync(root, { withFileTypes: true }).map(entry => {
    if (!entry.isDirectory() || !valid.test(entry.name)) throw Error(T('지원하지 않는 jj 폴더: {0}', entry.name));
    return entry.name;
  }).sort();
}

function pointer(file, prefix = '') {
  if (!fs.lstatSync(file).isFile()) throw Error(T('jj 포인터 파일이 올바르지 않습니다: {0}', file));
  const line = fs.readFileSync(file, 'utf8').trim();
  if (!line.startsWith(prefix) || !line.slice(prefix.length)) throw Error(T('잘못된 jj 포인터: {0}', file));
  return path.resolve(path.dirname(file), line.slice(prefix.length));
}

function relativePointer(root, file, expected, prefix, restore) {
  if (restore) {
    // Never follow the backed-up pointer. Construct it from the checked, in-archive layout.
    const rel = path.relative(path.dirname(file), expected).split(path.sep).join('/');
    if (!fs.lstatSync(file).isFile()) throw Error(T('백업에서 jj 포인터 파일이 누락되었습니다: {0}', file));
    const before = fs.readFileSync(file, 'utf8').trim();
    if (before === prefix + rel) return;
    const gitMetadata = prefix || ['gitdir', 'commondir'].includes(path.basename(file));
    const fd = fs.openSync(file, 'r+'); // 'w' cannot open a Git-hidden file on Windows.
    try {
      fs.ftruncateSync(fd, 0);
      fs.writeFileSync(fd, prefix + rel + (gitMetadata ? '\n' : ''));
    } finally { fs.closeSync(fd); }
  } else if (path.relative(pointer(file, prefix), expected) !== '') {
    throw Error(T('jj 저장소 외부 참조를 발견했습니다: {0}', path.relative(root, file)));
  }
}

function inspect(stateDir, restoring) {
  const repoBase = path.join(stateDir, 'jj'), workspaceBase = path.join(stateDir, 'jj-workspaces');
  const projects = directories(repoBase, projectKey), workspaceProjects = directories(workspaceBase, projectKey);
  if (workspaceProjects.some(id => !projects.includes(id))) throw Error(T('보조 작업공간의 jj 원본 저장소가 없습니다.'));
  const bin = projects.length && findBin('jj');
  if (projects.length && !bin) throw Error(T('작업 이력과 작업공간의 무결성 검사에 jj CLI가 필요합니다.'));

  return projects.map(id => {
    const repo = path.join(repoBase, id), jjRepo = path.join(repo, '.jj', 'repo'), git = path.join(repo, '.git');
    if (!fs.lstatSync(jjRepo).isDirectory() || !fs.lstatSync(git).isDirectory()) throw Error(T('독립된 colocated jj 저장소가 필요합니다: {0}', id));
    for (const file of ['alternates', 'http-alternates']) {
      if (fs.existsSync(path.join(git, 'objects', 'info', file))) throw Error(T('외부 Git 객체 저장소를 사용하는 jj 백업은 지원하지 않습니다.'));
    }
    const gitTarget = path.join(jjRepo, 'store', 'git_target');
    relativePointer(stateDir, gitTarget, git, '', restoring);
    const projectWorkspaces = path.join(workspaceBase, id);
    const names = directories(projectWorkspaces, workspaceName);
    const worktrees = directories(path.join(git, 'worktrees'), workspaceName);
    const usedTrees = new Set(), paths = [repo];
    for (const name of names) {
      const folder = path.join(projectWorkspaces, name);
      paths.push(folder);
      relativePointer(stateDir, path.join(folder, '.jj', 'repo'), jjRepo, '', restoring);
      const gitFile = path.join(folder, '.git');
      if (!fs.existsSync(gitFile)) continue; // A non-colocated secondary workspace shares only the jj store.
      const key = path.basename(pointer(gitFile, 'gitdir: '));
      if (!worktrees.includes(key) || usedTrees.has(key)) throw Error(T('jj 보조 Git 작업공간 참조가 올바르지 않습니다: {0}', name));
      usedTrees.add(key);
      const admin = path.join(git, 'worktrees', key);
      relativePointer(stateDir, gitFile, admin, 'gitdir: ', restoring);
      relativePointer(stateDir, path.join(admin, 'gitdir'), gitFile, '', restoring);
      relativePointer(stateDir, path.join(admin, 'commondir'), git, '', restoring);
    }
    if (usedTrees.size !== worktrees.length) throw Error(T('jj 백업 범위 밖에 연결된 Git 작업공간이 있습니다: {0}', id));
    const headDir = path.join(jjRepo, 'op_heads', 'heads');
    const heads = fs.readdirSync(headDir).sort();
    if (!heads.length || heads.some(head => !opId.test(head))) throw Error(T('jj operation heads를 확인하세요: {0}', id));
    // Pin the operation to avoid snapshots or concurrent-head reconciliation while reading.
    for (const head of heads) {
      const registered = execFileSync(bin, ['--no-pager', '--ignore-working-copy', '--at-operation', head,
        'workspace', 'list', '-T', 'json(self.root()) ++ "\\n"'], {
        cwd: repo, encoding: 'utf8', windowsHide: true, timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, JJ_CONFIG: '', NO_COLOR: '1' }
      }).trim();
      for (const line of registered ? registered.split(/\r?\n/) : []) {
        const registeredPath = JSON.parse(line);
        if (typeof registeredPath !== 'string' || !paths.some(folder => path.relative(folder, registeredPath) === '')) {
          throw Error(T('jj에 등록된 작업공간이 백업 범위 밖에 있습니다: {0}', id));
        }
      }
    }
    return { id, workspaces: names, heads };
  });
}

function captureJj({ stateDir, addTree }) {
  const repositories = inspect(stateDir, false);
  for (const { id, workspaces } of repositories) {
    addTree('jj/' + id, path.join(stateDir, 'jj', id));
    for (const name of workspaces) addTree('jj-workspaces/' + id + '/' + name, path.join(stateDir, 'jj-workspaces', id, name));
  }
  const latest = inspect(stateDir, false);
  if (JSON.stringify(repositories) !== JSON.stringify(latest)) throw Error(T('백업 중 jj 작업 이력이 변경되었습니다. 다시 시도하세요.'));
  return { repositories };
}

function restoreJj({ targetDir, manifest }) {
  const actual = inspect(targetDir, true);
  if (!manifest || JSON.stringify(actual) !== JSON.stringify(manifest.repositories)) throw Error(T('복원한 jj 작업공간 또는 작업 이력이 백업 목록과 다릅니다.'));
}

module.exports = { captureJj, restoreJj };
