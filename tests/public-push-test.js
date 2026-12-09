'use strict';
// Auto-push to a public repository (per project, /cluster), token-free and offline:
// - public-scan.js finds e-mail addresses, user folder paths of named accounts, LAN, Tailscale and public IP addresses,
//   DDNS host names and the project's forbidden words, and leaves examples, loopback, generic accounts and the like alone;
// - scanPublicPush reads every commit the target lacks (added lines, message, author, committer), asks the target for its
//   tip when it is given one, and reads the whole history for a target without the branch;
// - runAutoPush asks syncGitRemote for private-only unless the project allows public pushes, hands over the forbidden
//   words, and turns a GitHub URL into owner/name so gh can check the repository.
// Personal-looking samples are put together at run time, so this file passes the very checks it tests.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { execFileSync } = require('node:child_process');
const { CatalogManager } = require('../src/studio/vcs/studio-catalog');
const { findPersonal } = require('../src/studio/vcs/public-scan');
const AT = '@', BS = '\\';
const ip = (...p) => p.join('.');
const host = (...p) => p.join('.');
const winPath = (account, rest = '') => 'C:' + BS + 'Users' + BS + account + (rest ? BS + rest : '');

function repo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'public-push-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@localhost'); git('config', 'core.autocrlf', 'false');
  const commit = (file, text, message = file) => { fs.writeFileSync(path.join(dir, file), text); git('add', file); git('commit', '-q', '-m', message); return git('rev-parse', 'HEAD'); };
  return { dir, git, commit };
}
function bare(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'public-push-remote-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', '--bare', dir], { windowsHide: true });
  return dir;
}
const catalog = t => { const st = fs.mkdtempSync(path.join(os.tmpdir(), 'public-push-cat-')); t.after(() => fs.rmSync(st, { recursive: true, force: true })); return new CatalogManager(st); };
const types = list => list.map(f => f.type).sort();

test('the rules find personal details and network addresses and leave examples alone', () => {
  const none = [
    'listen ' + ip(0, 0, 0, 0) + ', ' + ip(127, 0, 0, 1) + ', mask ' + ip(255, 255, 255, 0),
    'examples ' + ip(192, 0, 2, 1) + ' ' + ip(198, 51, 100, 2) + ' ' + ip(203, 0, 113, 3) + ', dns ' + ip(1, 1, 1, 1),
    'Mozilla/5.0 Chrome/' + ip(131, 0, 0, 0) + ' Safari/537.36, v' + ip(1, 2, 3, 4) + ', build 10.0.26300.1, at 09.12.10.30',
    'ipv6 ::1 and 2001:' + 'db8::1, time 12:34:56, std::vector',
    winPath('USER', 'Desktop') + ' ' + winPath('%USERNAME%') + ' C:/' + 'Users/Public/x ' + winPath('USER') + '$',
    'A:' + BS + 'NAS' + BS + 'Name' + BS + 'project',
    host('example', 'synology', 'me') + ' <name>.synology.me',
    'co' + AT + 'localhost noreply' + AT + 'google.com git' + AT + 'github.com:o/r t' + AT + 'x.invalid icon' + AT + '2x.png',
  ];
  for (const line of none) assert.deepEqual(findPersonal(line), [], line);
  const some = [
    ['nas ' + ip(192, 168, 7, 8) + ' and ' + ip(10, 1, 2, 3), ['LAN IP', 'LAN IP']],
    ['tailnet ' + ip(100, 100, 1, 2), ['Tailscale/CGNAT IP']],
    ['home http://' + ip(140, 82, 112, 3) + ':9443', ['public IP']],
    ['v6 2400:' + 'cb00::1 and fd7a:' + '115c:a1e0::5', ['IPv6 address', 'IPv6 address']],
    ['ddns ' + host('myhome', 'synology', 'me') + ', ' + host('pc', 'tail9', 'ts', 'net'), ['DDNS host', 'DDNS host']],
    ['path ' + winPath('Alice', 'x') + ' and /c/' + 'Users/bob/x', ['user folder path', 'user folder path']],
    ['mail person' + AT + 'gmail.com', ['email']],
  ];
  for (const [line, want] of some) assert.deepEqual(types(findPersonal(line)), want, line);
  assert.deepEqual(findPersonal('by Hong Gildong', { deny: ['hong gildong', '  '] }).map(f => f.value), ['hong gildong']);
});

test('a public push is checked on what it adds', t => {
  const r = repo(t), cat = catalog(t);
  const first = r.commit('old.md', 'already public: old' + AT + 'gmail.com\n');
  r.git('update-ref', 'refs/remotes/origin/main', first); // no remote given: the tracking branch stands in for the target
  const head = r.commit('new.md', [
    'Co-authored-by: Claude <noreply' + AT + 'anthropic.com>',
    'by 12345+someone' + AT + 'users.noreply.github.com and dev' + AT + 'localhost',
    'mail me: person' + AT + 'gmail.com',
    'path ' + winPath('Alice', 'Desktop' + BS + 'notes.txt') + ' and C:' + BS + 'Users' + BS + '<you>' + BS + 'x and ' + winPath('USER', 'Desktop'),
    'nas at ' + ip(192, 168, 7, 8) + ', outside ' + host('myhome', 'synology', 'me'),
    'written by Hong Gildong',
  ].join('\n') + '\n');
  const scan = cat.scanPublicPush(r.dir, head, 'main', ['hong gildong', '  ']);
  assert.equal(scan.ok, false);
  assert.equal(scan.base, first);
  assert.equal(scan.commits, 1);
  assert.deepEqual(scan.findings.map(f => `${f.type}|${f.value}|${f.file}`).sort(), [
    'DDNS host|' + host('myhome', 'synology', 'me') + '|new.md',
    'LAN IP|' + ip(192, 168, 7, 8) + '|new.md',
    'email|person' + AT + 'gmail.com|new.md',
    'forbidden word|hong gildong|new.md',
    'user folder path|' + winPath('Alice') + '|new.md',
  ]);
});

test('a clean push passes, and a first push reads the whole history', t => {
  const r = repo(t), cat = catalog(t);
  const head = r.commit('a.md', 'hello\n');
  assert.equal(cat.scanPublicPush(r.dir, head, 'main', ['secret name']).ok, true);
  const second = r.commit('b.md', 'contact: boss' + AT + 'company.co.kr\n');
  const scan = cat.scanPublicPush(r.dir, second, 'main', []); // no origin/main yet: everything is new
  assert.equal(scan.base, null);
  assert.equal(scan.commits, 2);
  assert.deepEqual(scan.findings.map(f => f.value), ['boss' + AT + 'company.co.kr']);
});

test('every commit the push carries counts, its message, author and committer too', t => {
  const r = repo(t), cat = catalog(t);
  const first = r.commit('a.md', 'start\n');
  r.git('update-ref', 'refs/remotes/origin/main', first);
  r.commit('b.md', 'proxy ' + ip(140, 82, 112, 3) + '\n');
  r.commit('b.md', 'proxy (removed again)\n', 'proxy moved to ' + host('myhome', 'synology', 'me'));
  r.git('-c', 'user.email=me' + AT + 'gmail.com', 'commit', '-q', '--allow-empty', '-m', 'empty');
  const scan = cat.scanPublicPush(r.dir, r.git('rev-parse', 'HEAD'), 'main', []);
  assert.equal(scan.commits, 3);
  assert.deepEqual(scan.findings.map(f => `${f.type}|${f.value}|${f.file}`).sort(), [
    'DDNS host|' + host('myhome', 'synology', 'me') + '|(commit message)',
    'email|me' + AT + 'gmail.com|(commit message)',
    'public IP|' + ip(140, 82, 112, 3) + '|b.md', // added and removed again before the push: still published
  ]);
  assert.ok(scan.findings.every(f => /^[0-9a-f]{7,}$/.test(f.commit)));
});

test('the target says what is new: a stale tracking branch or a new repository does not shorten the check', t => {
  const r = repo(t), cat = catalog(t);
  const first = r.commit('a.md', 'mail old' + AT + 'gmail.com\n');
  const remote = bare(t);
  r.git('push', '-q', remote, 'HEAD:refs/heads/main');
  const second = r.commit('b.md', 'nas ' + ip(192, 168, 7, 8) + '\n');
  r.git('update-ref', 'refs/remotes/origin/main', second); // left over from another remote: it would hide b.md
  const third = r.commit('c.md', 'plain\n');
  const scan = cat.scanPublicPush(r.dir, third, 'main', [], remote);
  assert.equal(scan.base, first);
  assert.deepEqual(types(scan.findings), ['LAN IP']);
  const all = cat.scanPublicPush(r.dir, third, 'main', [], bare(t)); // a new, empty repository gets the whole history
  assert.equal(all.base, null);
  assert.equal(all.commits, 3);
  assert.deepEqual(types(all.findings), ['LAN IP', 'email']);
  // a target that cannot be asked: origin's tracking branch stands in only when origin is that target
  const gone = path.join(os.tmpdir(), 'public-push-gone-' + process.pid + '.git');
  r.git('remote', 'add', 'origin', gone);
  r.git('update-ref', 'refs/remotes/origin/main', second);
  assert.equal(cat.scanPublicPush(r.dir, third, 'main', [], gone).base, second);
  assert.equal(cat.scanPublicPush(r.dir, third, 'main', [], gone + '-other').base, null);
});

test('runAutoPush asks for private-only unless the project allows its public repository', t => {
  const cat = catalog(t);
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'public-push-folder-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const calls = [];
  cat.syncGitRemote = (id, opts) => { calls.push(opts); return { ok: true, pushed: true, remote: 'x', branch: 'main', head: 'h' }; };
  const db = { exec() {}, prepare: () => ({ run() {}, get() { return null; }, all() { return []; } }) };
  const versions = (meta, repoName = 'me/repo') => ({ db, getRegisteredProject: () => ({ project_id: 'p1', auto_push: true, github_repo: repoName, folder, name: 'p', meta }) });
  assert.equal(cat.runAutoPush(versions({ trackMode: 'full' }), { projectId: 'p1', paths: ['a.txt'] }).pushed, true);
  assert.equal(calls[0].requirePrivate, true);
  assert.deepEqual(calls[0].publicDeny, []);
  cat.runAutoPush(versions({ allowPublicPush: true, publicDeny: ['Hong Gildong'] }), { projectId: 'p1', paths: ['a.txt'] });
  assert.equal(calls[1].requirePrivate, false);
  assert.deepEqual(calls[1].publicDeny, ['Hong Gildong']);
  assert.equal(calls[1].createPrivate, true); // a missing repository is still created private
  cat.runAutoPush(versions({ allowPublicPush: true }, 'https://github.com/me/repo.git'), { projectId: 'p1', paths: ['a.txt'] });
  assert.equal(calls[2].githubRepo, 'me/repo'); // owner/name: gh checks whether it is public before the push
});
