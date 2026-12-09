'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { formatAgentCommitMessage, commitIdentity, CatalogManager } = require('../src/studio/vcs/studio-catalog');
const { modelLabel, coauthorFor, ownerIdentity, isAgentEmail, parseOwner } = require('../src/studio/vcs/coauthors');

test('Git recognizes a new Codex credit alongside existing trailers', () => {
  const original = 'Change\n\nSigned-off-by: Maintainer <maintainer@example.com>';
  const once = formatAgentCommitMessage(original, ['codex']);
  assert.equal(formatAgentCommitMessage(once, ['codex']), once);
  const parsed = execFileSync('git', ['interpret-trailers', '--parse'], { input: once, encoding: 'utf8' });
  assert.deepEqual(parsed.trim().split(/\r?\n/), [
    'Signed-off-by: Maintainer <maintainer@example.com>',
    'Co-authored-by: Codex <codex@openai.com>'
  ]);
});

test('a credit quoted in prose does not suppress the actual trailer', () => {
  const original = 'Docs\n\nExample: use Co-authored-by: Codex <codex@openai.com> here.\nMore prose.';
  const msg = formatAgentCommitMessage(original, ['codex']);
  const parsed = execFileSync('git', ['interpret-trailers', '--parse'], { input: msg, encoding: 'utf8' });
  assert.equal(parsed.trim(), 'Co-authored-by: Codex <codex@openai.com>');
});

test('the credit names the model the turn ran on; the email still picks the GitHub account', () => {
  assert.equal(modelLabel('claude-opus-5-5'), 'Opus 5.5');
  assert.equal(modelLabel('claude-fable-5-2'), 'Fable 5.2');
  assert.equal(modelLabel('claude-opus-4-1-20250805'), 'Opus 4.1');
  assert.equal(modelLabel('opus'), 'Opus');
  assert.equal(modelLabel('gpt-6.2-astra'), 'GPT-6.2-Astra');
  assert.equal(modelLabel('gemini-4-neon-xhigh'), 'Gemini 4 Neon');
  assert.equal(modelLabel('gpt-oss-120b-medium'), 'GPT-OSS-120B');
  assert.equal(modelLabel(''), '');
  assert.equal(modelLabel('odd<model>'), '');
  assert.deepEqual(coauthorFor({ agent: 'claude', model: 'claude-opus-5-5' }), { name: 'Claude Opus 5.5', email: 'noreply@anthropic.com', account: true });
  assert.deepEqual(coauthorFor({ agent: 'codex', model: 'gpt-6.2-astra' }), { name: 'Codex (GPT-6.2-Astra)', email: 'codex@openai.com', account: true });
  assert.deepEqual(coauthorFor({ agent: 'antigravity', model: 'gemini-4-neon-xhigh' }), { name: 'Gemini 4 Neon', email: 'gemini@google.com', account: false });
  assert.deepEqual(coauthorFor({ agent: 'antigravity', model: 'claude-sonnet-5-5-low' }), { name: 'Claude Sonnet 5.5 (Antigravity)', email: 'noreply@anthropic.com', account: true });
  assert.deepEqual(coauthorFor('claude'), { name: 'Claude', email: 'noreply@anthropic.com', account: true });
  assert.deepEqual(coauthorFor({ agent: 'codex', model: null }), { name: 'Codex', email: 'codex@openai.com', account: true });
  assert.equal(coauthorFor({ agent: 'nobody', model: 'claude-opus-5-5' }), null);
  const msg = formatAgentCommitMessage('auto-push turn 1a2b3c4d', [{ agent: 'claude', model: 'claude-opus-5-5' }], [{ name: 'Owner', email: 'owner@example.com' }]);
  assert.equal(msg, 'auto-push turn 1a2b3c4d\n\nCo-authored-by: Claude Opus 5.5 <noreply@anthropic.com>\nCo-authored-by: Owner <owner@example.com>');
  assert.equal(commitIdentity([{ agent: 'claude', model: 'claude-opus-5-5' }], 'Owner', 'owner@example.com', { author: 'model' }).author, 'Claude Opus 5.5 <noreply@anthropic.com>');
});

test('a person the footer already credits under another name is not credited twice', () => {
  const original = 'Fix\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>';
  assert.equal(formatAgentCommitMessage(original, ['claude']), original);
  const both = formatAgentCommitMessage(original, ['claude', 'codex'], [{ name: 'Owner', email: 'Owner@example.com' }]);
  assert.equal(both, original + '\nCo-authored-by: Codex <codex@openai.com>\nCo-authored-by: Owner <Owner@example.com>');
  assert.equal(formatAgentCommitMessage(both, ['claude', 'codex'], [{ name: 'Owner', email: 'owner@example.com' }]), both);
});

test('one rule for every model: the owner authors by default; with author "model" a one-model turn is authored by that model', () => {
  for (const [agent, author] of [['claude', 'Claude <noreply@anthropic.com>'], ['codex', 'Codex <codex@openai.com>'], ['antigravity', 'Gemini <gemini@google.com>']]) {
    assert.deepEqual(commitIdentity([agent], 'Owner', 'owner@example.com'), { author: null, extra: [] }, agent);
    assert.deepEqual(commitIdentity([agent], 'Owner', 'owner@example.com', { author: 'owner' }), { author: null, extra: [] }, agent);
    const who = commitIdentity([agent], 'Owner', 'owner@example.com', { author: 'model' });
    assert.equal(who.author, author, agent);
    assert.deepEqual(who.extra, [{ name: 'Owner', email: 'owner@example.com' }], agent);
  }
  assert.equal(commitIdentity(['claude', 'codex'], 'Owner', 'owner@example.com', { author: 'model' }).author, null);
  assert.equal(commitIdentity([], 'Owner', 'owner@example.com', { author: 'model' }).author, null);
  assert.deepEqual(parseOwner('timmy <1+timmy@users.noreply.github.com>'), { name: 'timmy', email: '1+timmy@users.noreply.github.com' });
  assert.deepEqual(parseOwner('  Kim Lee  <kim@example.com> '), { name: 'Kim Lee', email: 'kim@example.com' });
  for (const bad of ['', 'no address', '<kim@example.com>', 'Kim <not-an-address>', 'Claude <noreply@anthropic.com>', 'A <a@b.c> <d@e.f>']) assert.equal(parseOwner(bad), null, bad);
});

test('an agent identity is never taken for the owner', () => {
  assert.equal(isAgentEmail('Noreply@Anthropic.com'), true);
  assert.equal(isAgentEmail('owner@example.com'), false);
  assert.deepEqual(commitIdentity(['codex'], 'Claude', 'noreply@anthropic.com', { author: 'model' }).extra, []);
  const fake = (cfg, log) => args => {
    if (args[0] === 'config') { if (cfg[args[1]] == null) throw Error('unset'); return cfg[args[1]]; }
    if (args[0] === 'log') return log;
    throw Error('unexpected git ' + args.join(' '));
  };
  const US = String.fromCharCode(0x1f); // git log --format=%an%x1f%ae
  const log = [['Codex', 'codex@openai.com'], ['Claude', 'noreply@anthropic.com'], ['Owner', 'owner@example.com']].map(p => p.join(US)).join('\n');
  assert.deepEqual(ownerIdentity(fake({ 'user.name': 'Me', 'user.email': 'me@example.com' }, log)), { name: 'Me', email: 'me@example.com' });
  assert.deepEqual(ownerIdentity(fake({}, log)), { name: 'Owner', email: 'owner@example.com' });
  assert.deepEqual(ownerIdentity(fake({ 'user.name': 'Claude', 'user.email': 'noreply@anthropic.com' }, log)), { name: 'Owner', email: 'owner@example.com' });
  assert.deepEqual(ownerIdentity(fake({}, ['Claude', 'noreply@anthropic.com'].join(US))), { name: 'Work Versions', email: 'studio@localhost' });
});

test('auto-push follows the commit settings and keeps finding the owner after agent-authored commits (no git identity configured)', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coauthor-owner-'));
  const globalCfg = path.join(tmp, 'gitconfig-global');
  fs.writeFileSync(globalCfg, '');
  const saved = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = globalCfg; // no global identity on any machine running this
  t.after(() => {
    if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = saved;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q', '-b', 'main');
  git('-c', 'user.name=Owner', '-c', 'user.email=owner@example.com', 'commit', '-q', '--allow-empty', '-m', 'start');
  git('-c', 'user.name=Claude', '-c', 'user.email=noreply@anthropic.com', 'commit', '-q', '--allow-empty', '-m', 'by an agent');
  const catalog = new CatalogManager(tmp, path.join(tmp, 'catalog'));
  const sync = (file, agents, extra = {}) => {
    fs.writeFileSync(path.join(repo, file), file + '\n');
    catalog.syncGitRemote('owner-test', { folder: repo, agents, commitMessage: 'auto-push turn ' + file, ...extra });
    return { who: git('log', '-1', '--format=%an <%ae>|%cn <%ce>'), body: git('log', '-1', '--format=%B') };
  };
  const OWNER = 'Owner <owner@example.com>|Owner <owner@example.com>';
  // default: the owner authors, the model follows as co-author
  let r = sync('a.txt', [{ agent: 'codex', model: 'gpt-6.2-astra' }]);
  assert.equal(r.who, OWNER);
  assert.equal(r.body, 'auto-push turn a.txt\n\nCo-authored-by: Codex (GPT-6.2-Astra) <codex@openai.com>');
  // author "model" (another user's choice): the model authors, the owner commits and follows; the newest commit is then an
  // agent's, and the next one must still find the person behind it
  r = sync('b.txt', [{ agent: 'claude', model: 'claude-opus-5-5' }], { credit: { author: 'model' } });
  assert.equal(r.who, 'Claude Opus 5.5 <noreply@anthropic.com>|Owner <owner@example.com>');
  assert.equal(r.body, 'auto-push turn b.txt\n\nCo-authored-by: Claude Opus 5.5 <noreply@anthropic.com>\nCo-authored-by: Owner <owner@example.com>');
  r = sync('c.txt', [{ agent: 'antigravity', model: 'gemini-4-neon-xhigh' }], { credit: { author: 'model' } });
  assert.equal(r.who, 'Gemini 4 Neon <gemini@google.com>|Owner <owner@example.com>');
  // changes no turn can be named for: the owner authors them whatever the setting
  r = sync('d.txt', [{ agent: 'claude', model: 'claude-opus-5-5' }], { credit: { author: 'model' }, ownerAuthors: true });
  assert.equal(r.who, OWNER);
  assert.match(r.body, /Co-authored-by: Claude Opus 5\.5 <noreply@anthropic\.com>/);
  // model credit off leaves only the owner, whatever the author setting
  r = sync('e.txt', [{ agent: 'claude', model: 'claude-opus-5-5' }], { credit: { credit: false, author: 'model' } });
  assert.equal(r.who, OWNER);
  assert.equal(r.body, 'auto-push turn e.txt');
  // a set owner wins over the repository (and, with no git config, is then the newest person a later commit falls back to)
  r = sync('f.txt', [{ agent: 'codex', model: 'gpt-6.2-astra' }], { credit: { owner: 'Set Owner <set@example.com>' } });
  assert.equal(r.who, 'Set Owner <set@example.com>|Set Owner <set@example.com>');
  assert.equal(r.body, 'auto-push turn f.txt\n\nCo-authored-by: Codex (GPT-6.2-Astra) <codex@openai.com>');
});
