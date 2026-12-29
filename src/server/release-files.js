'use strict';

// The updater understands two layouts: an official main checkout and an
// extracted source archive. Both consume the exact commit confirmed in chat.
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { execFile } = require('node:child_process');
const { T } = require('./i18n');

const remote = 'https://github.com/timmy518/acc-studio.git';
const maxBytes = 64 * 1024 * 1024;
const hashPattern = /^[a-f0-9]{40}$/;
const allowedRoot = /^(?:(?:src|web|bin|hooks|scripts|chrome-extension|tests|docs|deploy|\.github\/workflows)\/|(?:[\w.-]+\.md|LICENSE|NOTICE|\.gitignore|\.gitattributes|\.dockerignore|package(?:-lock)?\.json)$)/;
const required = ['package.json', 'package-lock.json', 'src/server/live-view.js', 'web/chat.html'];

class UpdateError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
function invalid() {
  throw new UpdateError('invalid_release', T('배포 파일의 경로, 내용 또는 버전이 올바르지 않아 업데이트를 중단했습니다.'));
}
function modified() {
  throw new UpdateError('modified', T('설치 폴더에 변경 사항이나 충돌하는 파일이 있습니다. 작업을 보관한 뒤 다시 시도하세요.'));
}
function manual() {
  throw new UpdateError('manual', T('이 설치본은 자동으로 교체할 수 없습니다. 설치 안내에 따라 직접 업데이트하세요.'));
}
function manifest(entries) {
  const files = new Map(), folded = new Set();
  let total = 0;
  if (!Array.isArray(entries) || entries.length > 5000) invalid();
  for (const row of entries) {
    if (row.type === 'tree' && row.mode === '040000') continue;
    const { path: name, sha, size, mode } = row;
    if (row.type !== 'blob' || mode !== '100644' || typeof name !== 'string' || !allowedRoot.test(name) ||
        /^deploy\/(?:data|backups)\//i.test(name) ||
        !hashPattern.test(sha) || !Number.isSafeInteger(size) || size < 0 || size > 8 * 1024 * 1024 ||
        (total += size) > maxBytes || folded.has(name.toLowerCase())) invalid();
    for (const part of name.split('/')) {
      if (!/^[\w.-]+$/.test(part) || part.endsWith('.') || /^(?:con|aux|nul|prn|com\d|lpt\d)(?:\.|$)/i.test(part) ||
          (part.startsWith('.') && !['.github','.gitignore','.gitattributes','.dockerignore'].includes(part)) ||
          /^(?:node_modules|handoff|access|backups|lab-data|nas-data|\.git)$/i.test(part) ||
          /(?:\.local\.|\.private\.|[-.]local\.json$|\.sqlite$)/i.test(part)) invalid();
    }
    files.set(name, { sha, size });
    folded.add(name.toLowerCase());
  }
  if (required.some(name => !files.has(name))) invalid();
  return files;
}

function blob(bytes) {
  return crypto.createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
}
function matches(bytes, entry) {
  if (!bytes || !entry) return !bytes && !entry;
  if (bytes.length === entry.size && blob(bytes) === entry.sha) return true;
  // Git for Windows commonly checks text out with CRLF.
  return !bytes.includes(0) && bytes.includes('\r\n') &&
    blob(Buffer.from(bytes.toString('utf8').replace(/\r\n/g, '\n'))) === entry.sha;
}
async function stat(file) {
  try { return await fs.lstat(file); }
  catch (err) { if (err.code !== 'ENOENT') throw err; return null; }
}
async function localFile(root, name) {
  let file = root;
  for (const part of name.split('/')) {
    file = path.join(file, part);
    const info = await stat(file);
    if (!info) return null;
    if (info.isSymbolicLink()) modified();
    if (file !== path.join(root, name)) {
      if (!info.isDirectory()) modified();
    } else if (!info.isFile() || info.nlink !== 1 || info.size > 16 * 1024 * 1024) modified();
  }
  return fs.readFile(file);
}

async function replace(root, name, before, after) {
  const file = path.join(root, name);
  // Check existing parents before mkdir as well as just before replacement.
  const original = await localFile(root, name);
  if (before ? !original?.equals(before) : original) modified();
  if (after) await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = file + '.acc-' + crypto.randomUUID();
  try {
    if (after) await fs.writeFile(temp, after, { flag: 'wx' });
    const actual = await localFile(root, name);
    if (before ? !actual?.equals(before) : actual) modified();
    if (!after) await fs.unlink(file);
    else if (!before) await fs.copyFile(temp, file, fs.constants.COPYFILE_EXCL);
    else await fs.rename(temp, file);
  } finally {
    if (after) await fs.rm(temp, { force: true }).catch(() => {});
  }
}

async function archivePlan({ root, current, source, release }) {
  async function tree(sha) {
    const data = await source.tree(sha);
    if (data.truncated !== false || !hashPattern.test(data.sha)) invalid();
    return manifest(data.tree);
  }
  // Never infer a clean baseline from whatever happens to be on disk.
  let original;
  try { original = await source.resolve('v' + current); } catch { manual(); }
  const from = await tree(original), to = await tree(release.sha);
  const journal = [];
  return {
    from, to,
    async download(changes) {
      const result = new Map();
      for (let i = 0; i < changes.length; i += 4) {
        await Promise.all(changes.slice(i, i + 4).map(async name => {
          result.set(name, await source.file(release.sha, name, to.get(name).size));
        }));
      }
      return result;
    },
    async write(changes) {
      for (const change of changes) {
        await replace(root, change.name, change.before, change.after);
        journal.push(change);
      }
    },
    async rollback({ published = false } = {}) {
      // A late runtime fault must not partially rewind a later installation
      // or a manual edit. Check the complete journal before the first write.
      if (published) {
        for (const { name, after } of journal) {
          const current = await localFile(root, name);
          if (after ? !current?.equals(after) : current) modified();
        }
      }
      let failed = false;
      for (const change of journal.slice().reverse()) {
        try { await replace(root, change.name, change.after, change.before); }
        catch { failed = true; } // never clobber an edit made during recovery
      }
      if (failed) modified();
    },
  };
}

// No shell, local hooks, credential prompt, inherited index, or user-provided
// remote. Git fetches objects only; it never merges a branch chosen by origin.
function gitRunner(root) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  Object.assign(env, { GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'https', GIT_NO_REPLACE_OBJECTS: '1' });
  return (args, input) => new Promise((resolve, reject) => {
    const child = execFile('git', ['-c', 'core.hooksPath=' + path.join(root, '.git', 'HEAD'),
      '-c', 'core.fsmonitor=false', '-c', 'credential.helper=', '-c', 'submodule.recurse=false', ...args],
    { cwd: root, windowsHide: true, timeout: 120000, env, encoding: 'buffer', maxBuffer: maxBytes + 1024 * 1024 },
    (err, out) => err ? reject(err) : resolve(out));
    child.stdin.on('error', () => {}); // EPIPE when git rejects a batch
    child.stdin.end(input);
  });
}
async function checkoutPlan({ root, release, git = gitRunner(root) }) {
  const text = async args => (await git(args)).toString().trim();
  const head = await text(['rev-parse', '--verify', 'HEAD']);
  const next = release.sha;
  async function clean(expected) {
    if (await text(['symbolic-ref', '-q', 'HEAD']) !== 'refs/heads/main' ||
        await text(['rev-parse', '--verify', 'HEAD']) !== expected ||
        !/^https:\/\/github\.com\/timmy518\/acc-studio(?:\.git)?\/?$/i.test(await text(['remote', 'get-url', 'origin']))) manual();
    if (await text(['status', '--porcelain', '--untracked-files=no'])) modified();
    for (const marker of ['MERGE_HEAD', 'REVERT_HEAD', 'CHERRY_PICK_HEAD', 'rebase-merge', 'rebase-apply', 'index.lock']) {
      if (await stat(path.join(root, '.git', marker))) modified();
    }
  }
  if (!hashPattern.test(head) || !hashPattern.test(next)) invalid();
  await clean(head);
  await git(['fetch', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', remote, next]);
  if (await text(['rev-parse', '--verify', next + '^{commit}']) !== next) invalid();
  try { await git(['merge-base', '--is-ancestor', head, next]); } catch { manual(); }
  async function tree(commit) {
    const output = await git(['ls-tree', '-rlz', commit]);
    return manifest(output.toString().split('\0').filter(Boolean).map(line => {
      const [meta, name] = line.split('\t');
      const [mode, type, sha, size] = meta.split(/ +/);
      return { path: name, mode, type, sha, size: Number(size) };
    }));
  }
  const from = await tree(head), to = await tree(next);
  let moved = false;
  return {
    from, to,
    async download(names) {
      const result = new Map();
      const objects = await git(['cat-file', '--batch'], names.map(n => to.get(n).sha + '\n').join(''));
      let pos = 0;
      for (const name of names) {
        const { sha, size } = to.get(name);
        const end = objects.indexOf(10, pos);
        if (end < 0 || objects.toString('utf8', pos, end) !== sha + ' blob ' + size) invalid();
        result.set(name, objects.subarray(end + 1, end + 1 + size));
        pos = end + 2 + size;
      }
      if (pos !== objects.length) invalid();
      return result;
    },
    async write() {
      await clean(head);
      await git(['merge', '--ff-only', '--no-overwrite-ignore', '--no-edit', next]);
      moved = true;
      await clean(next);
    },
    async rollback() {
      if (!moved) return;
      await clean(next);
      // Two-tree checkout refuses to overwrite intervening edits. Move the
      // branch back only if it still names the commit we installed.
      await git(['read-tree', '-m', '-u', next, head]);
      await git(['update-ref', '-m', 'ACC Studio update rollback', 'refs/heads/main', head, next]);
    },
  };
}

function packageShape(name, bytes, version) {
  const pkg = JSON.parse(bytes);
  if (pkg.name !== 'acc-studio' || pkg.version !== version) invalid();
  if (name === 'package.json') delete pkg.scripts;
  else {
    if (pkg.packages?.['']?.version !== version) invalid();
    delete pkg.packages[''].version;
  }
  delete pkg.version;
  return JSON.stringify(pkg);
}

async function prepareRelease(options) {
  const { root, current, release } = options;
  const repo = await stat(path.join(root, '.git'));
  if (repo && !repo.isDirectory()) manual();
  const plan = await (repo ? checkoutPlan(options) : archivePlan(options));
  const { from, to } = plan;
  const changes = [];
  const names = new Set([...from.keys(), ...to.keys()]);
  if (new Set([...names].map(n => n.toLowerCase())).size !== names.size) manual();
  for (const name of names) {
    const changed = from.get(name)?.sha !== to.get(name)?.sha;
    if (!changed && !/^(?:src|web|bin|hooks)\//.test(name) && !/^package(?:-lock)?\.json$/.test(name)) continue;
    const before = await localFile(root, name);
    if (!matches(before, from.get(name))) modified();
    if (changed) changes.push({ name, before });
  }
  const added = changes.filter(c => to.has(c.name)).map(c => c.name);
  const files = await plan.download(added);
  for (const change of changes) {
    const { name } = change;
    const entry = to.get(name);
    const bytes = change.after = files.get(name);
    if (!entry) continue;
    if (!bytes || bytes.length !== entry.size || blob(bytes) !== entry.sha) invalid();
    try {
      // Node runs these as CommonJS. A hook can legitimately return early
      // from the module wrapper. Compile without executing its top-level code.
      if (/^(?:src|hooks|bin)\/.*\.js$/.test(name)) {
        vm.compileFunction(bytes.toString(), ['exports', 'require', 'module', '__filename', '__dirname'], { filename: name });
      }
      if (/^(?:src|web)\/.*\.json$/.test(name)) JSON.parse(bytes);
    } catch { invalid(); }
  }
  for (const name of ['package.json', 'package-lock.json']) {
    const change = changes.find(c => c.name === name);
    if (!change) invalid();
    if (packageShape(name, change.before, current) !== packageShape(name, change.after, release.version)) {
      throw new UpdateError('dependencies', T('실행 환경이나 패키지가 바뀌었습니다. 작업을 마치고 서버를 종료한 뒤 설치 안내에 따라 업데이트하세요.'));
    }
  }
  // Publish the version last for archive installs. A partially copied tree
  // must not look like a complete newer installation to other readers.
  changes.sort((a, b) => Number(a.name === 'package.json') - Number(b.name === 'package.json'));
  return {
    version: release.version,
    // These programs are launched by path. The live host must keep its
    // pinned helpers until the next ordinary start.
    restart: changes.some(({ name }) => /^(?:bin|hooks|chrome-extension)\//.test(name)),
    async write() {
      await plan.write(changes);
      for (const { name } of changes) {
        if (!matches(await localFile(root, name), to.get(name))) invalid();
      }
    },
    verify(bytes) {
      for (const [name, value] of bytes) if (!matches(value, to.get(name))) modified();
      for (const name of to.keys()) {
        if (/^src\/.*\.(?:[cm]?js|json)$/.test(name) && !bytes.has(name)) modified();
      }
    },
    rollback: plan.rollback,
  };
}

module.exports = { prepareRelease, UpdateError, manifest, gitRunner };
