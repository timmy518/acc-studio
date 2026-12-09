'use strict';
// The commit-msg hook (scripts/install-git-hooks.js + src/studio/vcs/coauthors.js): a commit a model makes by hand in a window
// turn keeps the repository owner and the turn's model, in the order the user chose (by default the owner authors and the model
// follows as co-author). Temp repositories only; no model calls.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { install } = require('../scripts/install-git-hooks');

function setup(t, { owner = 'Owner <owner@example.com>' } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'commit-hook-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  const globalCfg = path.join(tmp, 'gitconfig-global');
  fs.writeFileSync(globalCfg, '');
  const base = { ...process.env, GIT_CONFIG_GLOBAL: globalCfg };
  for (const k of Object.keys(base)) if (/^(AGENT_CHAT_|GIT_(AUTHOR|COMMITTER)_|GIT_DIR$|GIT_WORK_TREE$)/.test(k)) delete base[k];
  const git = (args, { env = {}, cwd = repo } = {}) => spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, env: { ...base, ...env } });
  const ok = (args, opts) => { const r = git(args, opts); if (r.status !== 0) throw Error(`git ${args.join(' ')}: ${r.stderr}`); return String(r.stdout).trim(); };
  ok(['init', '-q', '-b', 'main']);
  let n = 0;
  // tryCommit: { status, stderr } and, when it went through, the new commit's body and identities
  const tryCommit = (msg, { env = {}, pre = [], post = [], cwd = repo } = {}) => {
    fs.writeFileSync(path.join(cwd, 'f.txt'), `change ${++n}\n`);
    ok(['add', '-A'], { cwd });
    const r = git([...pre, 'commit', '-q', '-m', msg, ...post], { env, cwd });
    const res = { status: r.status, stderr: String(r.stderr || '') };
    if (r.status === 0) { res.body = ok(['log', '-1', '--format=%B'], { cwd }); res.who = ok(['log', '-1', '--format=%an <%ae>|%cn <%ce>'], { cwd }); }
    return res;
  };
  const commit = (msg, opts) => { const r = tryCommit(msg, opts); if (r.status !== 0) throw Error('commit refused: ' + r.stderr); return r; };
  install({ repo, owner });
  return { tmp, repo, ok, commit, tryCommit };
}
const credits = body => body.split(/\r?\n/).filter(line => /^co-authored-by:/i.test(line));
const CLAUDE = { AGENT_CHAT_AGENT: 'claude', AGENT_CHAT_MODEL: 'claude-opus-5-5' };
const CODEX = { AGENT_CHAT_AGENT: 'codex', AGENT_CHAT_MODEL: 'gpt-6.2-astra' };
const AS_CODEX = ['-c', 'user.name=Codex', '-c', 'user.email=codex@openai.com'];

test('by default the owner authors a commit a model makes by hand, and the turn\'s model follows as co-author', t => {
  const { commit } = setup(t);
  const r = commit('Add a thing', { env: CLAUDE });
  assert.equal(r.who, 'Owner <owner@example.com>|Owner <owner@example.com>');
  assert.deepEqual(credits(r.body), ['Co-authored-by: Claude Opus 5.5 <noreply@anthropic.com>']);
  assert.match(r.body, /^Add a thing\n\nCo-authored-by: /);
  const g = commit('Gemini change', { env: { AGENT_CHAT_AGENT: 'antigravity', AGENT_CHAT_MODEL: 'gemini-4-neon-xhigh' } });
  assert.deepEqual(credits(g.body), ['Co-authored-by: Gemini 4 Neon <gemini@google.com>']);
  const x = commit('Codex change', { env: CODEX });
  assert.deepEqual(credits(x.body), ['Co-authored-by: Codex (GPT-6.2-Astra) <codex@openai.com>']);
});

test('in a window turn a commit authored as a model is turned back with the way to fix it', t => {
  const { tryCommit, commit } = setup(t);
  for (const opts of [{ env: CODEX, pre: AS_CODEX }, { env: CLAUDE, post: ['--author', 'Claude <noreply@anthropic.com>'] }]) {
    const r = tryCommit('As the model', opts);
    assert.notEqual(r.status, 0, 'refused');
    assert.match(r.stderr, /커밋 작성자는 사용자\(Owner <owner@example\.com>\)/);
    assert.match(r.stderr, /--author와 -c user\.name\/user\.email 없이/);
  }
  const plain = commit('Made plainly', { env: CODEX });
  assert.equal(plain.who, 'Owner <owner@example.com>|Owner <owner@example.com>');
  assert.deepEqual(credits(plain.body), ['Co-authored-by: Codex (GPT-6.2-Astra) <codex@openai.com>']);
});

test('with author "model" (another user\'s setting) the turn\'s model must author, and the owner follows', t => {
  const { tryCommit, commit } = setup(t);
  const env = { ...CLAUDE, AGENT_CHAT_COMMIT_AUTHOR: 'model' };
  const r = tryCommit('Plain commit', { env });
  assert.notEqual(r.status, 0, 'refused');
  assert.match(r.stderr, /git commit --author "Claude Opus 5\.5 <noreply@anthropic\.com>"/);
  const other = tryCommit('Another model as author', { env, pre: AS_CODEX });
  assert.notEqual(other.status, 0, 'another model is not the turn\'s model');
  const m = commit('As the model', { env, post: ['--author', 'Claude Opus 5.5 <noreply@anthropic.com>'] });
  assert.equal(m.who, 'Claude Opus 5.5 <noreply@anthropic.com>|Owner <owner@example.com>');
  assert.deepEqual(credits(m.body), ['Co-authored-by: Owner <owner@example.com>']);
  // model credit off overrides it: no model on the commit, so the owner authors and nothing is added
  const off = commit('Credit off', { env: { ...env, AGENT_CHAT_COMMIT_CREDIT: '0' } });
  assert.equal(off.body, 'Credit off');
});

test('model credit off leaves the model out of a plain commit, and the window owner setting reaches the hook', t => {
  const { commit, tryCommit } = setup(t, { owner: null });
  assert.equal(commit('Off', { env: { ...CLAUDE, AGENT_CHAT_COMMIT_CREDIT: '0' }, pre: ['-c', 'user.name=Owner', '-c', 'user.email=owner@example.com'] }).body, 'Off');
  // no owner in the repository config and none set: the order cannot be checked, only the model is credited
  const unknown = commit('No owner known', { env: CLAUDE, pre: AS_CODEX });
  assert.deepEqual(credits(unknown.body), ['Co-authored-by: Claude Opus 5.5 <noreply@anthropic.com>']);
  // the owner set in the window (AGENT_CHAT_COMMIT_OWNER) is the owner the hook checks against
  const env = { ...CLAUDE, AGENT_CHAT_COMMIT_OWNER: 'Set Owner <set@example.com>' };
  const refused = tryCommit('As a model', { env, pre: AS_CODEX });
  assert.match(refused.stderr, /사용자\(Set Owner <set@example\.com>\)/);
  const set = commit('As the set owner', { env, pre: ['-c', 'user.name=Set Owner', '-c', 'user.email=set@example.com'] });
  assert.deepEqual(credits(set.body), ['Co-authored-by: Claude Opus 5.5 <noreply@anthropic.com>']);
});

test('outside a window turn nothing is refused; credits already present under any name are not repeated', t => {
  const { commit } = setup(t);
  const byHand = commit('Agent identity outside the window', { post: ['--author', 'Claude <noreply@anthropic.com>'] });
  assert.deepEqual(credits(byHand.body), ['Co-authored-by: Owner <owner@example.com>']);
  assert.equal(commit('Owner alone').body, 'Owner alone');
  const r = commit('Docs\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>', { env: CLAUDE });
  assert.deepEqual(credits(r.body), ['Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>']);
  const generic = commit('Docs 2\n\nCo-authored-by: Claude <noreply@anthropic.com>', { env: CLAUDE });
  assert.deepEqual(credits(generic.body), ['Co-authored-by: Claude <noreply@anthropic.com>']);
  const block = commit('Signed\n\nSigned-off-by: Owner <owner@example.com>', { env: CODEX });
  assert.equal(block.body, 'Signed\n\nSigned-off-by: Owner <owner@example.com>\nCo-authored-by: Codex (GPT-6.2-Astra) <codex@openai.com>');
  assert.equal(commit('Odd agent', { env: { AGENT_CHAT_AGENT: 'someone-else', AGENT_CHAT_MODEL: '<x>' } }).body, 'Odd agent');
});

test('finishing a merge is not refused even when the order would be off', t => {
  const { ok, commit, repo } = setup(t);
  commit('Start');
  ok(['checkout', '-q', '-b', 'side']);
  fs.writeFileSync(path.join(repo, 'side.txt'), 'side\n');
  ok(['add', '-A']);
  ok(['commit', '-q', '-m', 'Side']);
  ok(['checkout', '-q', 'main']);
  fs.writeFileSync(path.join(repo, 'main.txt'), 'main\n');
  ok(['add', '-A']);
  ok(['commit', '-q', '-m', 'Main']);
  const env = { ...CLAUDE, AGENT_CHAT_COMMIT_AUTHOR: 'model' };
  ok(['merge', '-q', '--no-ff', '-m', 'Merge side', 'side'], { env });
  assert.match(ok(['log', '-1', '--format=%s|%an']), /^Merge side\|Owner$/);
});

test('a linked worktree uses the same hook', t => {
  const { tmp, ok, commit } = setup(t);
  commit('Start');
  const wt = path.join(tmp, 'wt');
  ok(['worktree', 'add', '-q', wt, '-b', 'side']);
  const r = commit('In the worktree', { env: CLAUDE, cwd: wt });
  assert.deepEqual(credits(r.body), ['Co-authored-by: Claude Opus 5.5 <noreply@anthropic.com>']);
});

test('the installer keeps a foreign commit-msg hook unless forced, and replaces its own quietly', t => {
  const { repo, ok } = setup(t);
  const hooks = path.resolve(repo, ok(['rev-parse', '--git-path', 'hooks']));
  fs.writeFileSync(path.join(hooks, 'commit-msg'), '#!/bin/sh\nexit 0\n');
  assert.throws(() => install({ repo }), /another commit-msg hook/);
  assert.doesNotThrow(() => install({ repo, force: true }));
  assert.doesNotThrow(() => install({ repo }));
  assert.match(fs.readFileSync(path.join(hooks, 'commit-msg'), 'utf8'), /acc-coauthors/);
  assert.ok(fs.existsSync(path.join(hooks, 'acc-coauthors.js')));
  assert.throws(() => install({ repo, owner: 'no address here' }), /--owner/);
});
