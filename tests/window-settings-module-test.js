'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createWindowSettings } = require('../src/server/window-settings');
const { T } = require('../src/server/i18n');

function fixture(overrides = {}) {
  const sessions = { settings: {}, roles: {}, review: {}, pins: {}, hidden: {}, names: {} };
  const events = [];
  const models = [
    { slug: 'one', levels: ['high', 'persistent'], isDefault: true },
    { slug: 'two', levels: ['low'] },
  ];
  const api = createWindowSettings({
    getSessions: () => sessions, saveSessions: () => events.push('save'),
    norm: s => s.toLowerCase(), broadcast: (type, data) => events.push([type, data]),
    T, i18n: { SUPPORTED: ['ko', 'en'], setLang: l => events.push(['lang', l]) },
    invalidatePageBuild: () => events.push('invalidate'),
    pump: () => events.push(['pump', sessions.settings.parallel]),
    isMissedChoice: v => ['skip', 'always', '1h'].includes(v),
    revokeCodex: id => events.push(['revoke', id]),
    onBrowserSettingChanged: () => events.push(['browser', sessions.settings.sidePane?.remoteBrowser]),
    effectiveCodexModels: () => models,
    AGENTS: ['claude', 'codex', 'antigravity'], MODES: ['safe', 'auto', 'readonly', 'plan', 'bypass'],
    EFFORT_RE: /^(low|high|persistent)?$/, HOME: 'home', DEFAULT_CWD_ENV: '', ENV_TIMEOUT_MS: 7500,
    ...overrides,
  });
  return { ...api, sessions, events, models };
}

test('time limits, missed runs, context reset and worker limits keep zero and absent distinct', () => {
  const { applySetting, turnTimeoutMs, sessions: { settings }, events } = fixture();
  assert.equal(turnTimeoutMs(), 7500);
  assert.deepEqual(applySetting({ parallel: 8, turnTimeoutMin: '30', missedRuns: 'always',
    contextResetTokens: 99999.9, autoName: false, snapshots: true, codexRunner: 'exec' }), { ok: true });
  assert.deepEqual(events, [['pump', 4], ['meta.changed', {}], 'save']);
  assert.equal(turnTimeoutMs(), 1800000);
  applySetting({ parallel: 0, turnTimeoutMin: 31, missedRuns: 'bad', codexRunner: 'other', snapshots: 'false' });
  assert.deepEqual(settings, { parallel: 1, turnTimeoutMin: 30, missedRuns: 'always',
    contextResetTokens: 100000, autoName: false, snapshots: true, codexRunner: 'exec' });
  applySetting({ turnTimeoutMin: 0, contextResetTokens: -3, missedRuns: 'skip' });
  assert.equal(turnTimeoutMs(), 0);
  assert.equal(settings.contextResetTokens, 0);
  assert.ok(!('missedRuns' in settings));
});

test('only the explicit unlimited choice removes the cap and wakes queued jobs immediately', () => {
  const { applySetting, sessions, events } = fixture();
  applySetting({ parallel: 'unlimited' });
  assert.deepEqual(events, [['pump', 'unlimited'], ['meta.changed', {}], 'save']);
  assert.equal(JSON.parse(JSON.stringify(sessions)).settings.parallel, 'unlimited');
  applySetting({ parallel: 'Infinity' });
  assert.equal(sessions.settings.parallel, 'unlimited');
  applySetting({ parallel: '3' });
  assert.equal(sessions.settings.parallel, 3);
});

test('language, grants and remote controls notify in order and unset cleanly', () => {
  const { applySetting, sessions: { settings }, events } = fixture();
  applySetting({ lang: 'en', codexAllowRemove: 'one', sidePane: { remoteBrowser: true, remoteTerminal: true } });
  const meta = ['meta.changed', {}];
  assert.deepEqual(events, [['lang', 'en'], 'invalidate', meta, ['revoke', 'one'], meta, ['browser', true], meta, 'save']);
  assert.deepEqual(settings.sidePane, { remoteTerminal: true, remoteBrowser: true });
  events.length = 0;
  applySetting({ lang: 'unsupported', sidePane: { remoteBrowser: false, remoteTerminal: false } });
  assert.deepEqual(settings, {});
  assert.deepEqual(events, [['lang', ''], 'invalidate', meta, meta, ['browser', undefined], meta, 'save']);
});

test('explicit unsupported persistent is rejected, changing models clears an inherited value', () => {
  const { applySetting, defaultsOf, supportsEffort, models, events } = fixture();
  assert.equal(supportsEffort('codex', '', 'persistent'), true);
  assert.equal(supportsEffort('claude', 'one', 'persistent'), false);
  assert.ok(applySetting({ defaults: { codex: { effort: 'persistent' } } }).ok);
  events.length = 0;
  const bad = applySetting({ parallel: 2, defaults: { codex: { model: 'two', effort: 'persistent' } } });
  assert.match(bad.error, /persistent/);
  assert.deepEqual(events, [['pump', 2], ['meta.changed', {}]]);
  assert.deepEqual(defaultsOf().codex, { effort: 'persistent' });
  applySetting({ defaults: { codex: { model: 'two' } } });
  assert.deepEqual(defaultsOf().codex, { model: 'two', effort: '' });
  models[0].levels = ['high'];
  assert.equal(supportsEffort('codex', '', 'persistent'), false);
});

test('turn defaults respect explicit choices, the current model catalog and replaced settings', () => {
  const { applySetting, applyDefaults, sessions, models } = fixture();
  applySetting({ defaults: { agent: 'both', mode: 'safe', codex: { model: 'one', effort: 'persistent' },
    claude: { model: 'sonnet', effort: 'high' }, antigravity: { model: 'agy-high', effort: 'high' } } });
  const resolve = (agent, options) => { const job = { agent, ...options }; applyDefaults(job); return [job.model, job.effort]; };
  assert.deepEqual(resolve('codex'), ['one', 'persistent']);
  assert.deepEqual(resolve('codex', { model: 'two' }), ['two', undefined]);
  assert.deepEqual(resolve('claude', { effort: 'low' }), ['sonnet', 'low']);
  assert.deepEqual(resolve('antigravity'), ['agy-high', undefined]);
  models[0].levels = ['high'];
  assert.deepEqual(resolve('codex'), ['one', undefined]);
  sessions.settings = { defaults: { codex: { model: 'two', effort: 'high' } } };
  assert.deepEqual(resolve('codex'), ['two', undefined]);
  assert.deepEqual(resolve('codex', { model: 'one' }), ['one', 'high']);
});

test('working folder prefers a saved directory, then the environment, then home', () => {
  const { applySetting, defaultCwd, events } = fixture({ DEFAULT_CWD_ENV: __dirname });
  assert.equal(defaultCwd(), __dirname);
  assert.equal(applySetting({ defaults: { cwd: '  .  ' } }).ok, true);
  assert.equal(defaultCwd(), '.');
  events.length = 0;
  assert.ok(applySetting({ defaults: { cwd: __filename } }).error);
  assert.equal(defaultCwd(), '.');
  assert.deepEqual(events, []);
  applySetting({ defaults: { cwd: '' } });
  assert.equal(defaultCwd(), __dirname);
  assert.equal(fixture({ DEFAULT_CWD_ENV: __filename }).defaultCwd(), 'home');
});

test('delegation limits merge, clamp and clear independently and an empty prompt restores the default', () => {
  const { applySetting, sessions: { settings } } = fixture();
  applySetting({ reviewPrompt: 'x'.repeat(2050), agentLimits: { depth: 42, reserveWeek: 101, perTurn: 4.9 } });
  assert.equal(settings.reviewPrompt.length, 2000);
  assert.deepEqual(settings.agentLimits, { depth: 20, reserveWeek: 100, perTurn: 5 });
  applySetting({ reviewPrompt: ' ', agentLimits: { depth: null, reserve5h: 15, perTurn: 'bad' } });
  assert.deepEqual(settings, { agentLimits: { reserveWeek: 100, reserve5h: 15 } });
  applySetting({ agentLimits: { reserveWeek: 0, reserve5h: '' } });
  assert.deepEqual(settings, {});
});

test('commit settings validate the owner and store only overrides', () => {
  const { applySetting, sessions: { settings }, events } = fixture();
  const commit = { owner: 'Example <owner@example.com>', author: 'model', credit: false };
  assert.ok(applySetting({ commit }).ok);
  assert.deepEqual(settings.commit, commit);
  assert.ok(applySetting({ commit: { owner: 'invalid', credit: true } }).error);
  assert.deepEqual(settings.commit, commit);
  assert.deepEqual(events, ['save']);
  applySetting({ commit: { author: 'owner', credit: true, owner: '' } });
  assert.deepEqual(settings, {});
});

test('global and folder instructions use independent scopes and normalized keys', () => {
  const { setInstructions, sessions: { settings }, events } = fixture();
  setInstructions({ scope: 'global', text: ' answer ', on: false, apply: 'unknown' });
  setInstructions({ cwd: ' Work ', text: 'y'.repeat(4100), apply: 'claude' });
  const s = settings.instructions;
  assert.deepEqual(s.global, { text: 'answer', on: false, apply: 'both' });
  assert.deepEqual(s.folders.work, { cwd: 'Work', text: 'y'.repeat(4000), on: true, apply: 'claude' });
  assert.deepEqual(setInstructions({ cwd: ' ' }), { error: 'cwd required' });
  setInstructions({ cwd: 'WORK', remove: true });
  setInstructions({ scope: 'global', text: '' });
  assert.deepEqual(s, { global: null, folders: {} });
  assert.deepEqual(events, ['save', 'save', 'save', 'save']);
});

test('conversation role and review are saved before broadcast, flags and names stay local to the root', () => {
  const { setConvRole, setConvReview, setConvFlags, setConvName, sessions, events } = fixture();
  const role = setConvRole('r', { name: 'n'.repeat(60), prompt: ' p ' }).role;
  assert.deepEqual(role, { name: 'n'.repeat(40), prompt: 'p' });
  const review = setConvReview('r', { mode: 'both', perm: 'bypass', models: { claude: 'a b', codex: 'one' },
    efforts: { claude: 'bad', codex: 'high' } }).review;
  assert.equal(review.perm, 'readonly');
  assert.deepEqual(review.models, { claude: '', codex: 'one', antigravity: '' });
  assert.deepEqual(review.efforts, { claude: '', codex: 'high', antigravity: '' });
  assert.deepEqual(events, ['save', ['conv.role', { root: 'r', role }], 'save', ['conv.review', { root: 'r', review }]]);
  setConvName('other', ' keep ');
  assert.equal(setConvName('r', 'n'.repeat(100)).name.length, 80);
  setConvFlags('r', { hidden: true, pinned: true });
  assert.ok(Date.parse(sessions.hidden.r));
  assert.deepEqual(setConvFlags('r', { hidden: false }), { ok: true, root: 'r', hidden: false, pinned: true });
  assert.equal(setConvReview('r', { mode: 'off' }).review, null);
  assert.equal(setConvRole('r', {}).role, null);
  setConvName('r', '');
  assert.deepEqual(sessions.names, { other: 'keep' });
});

test('a new advertised effort works as a saved default and is never inherited on another model', () => {
  const { models, applySetting, applyDefaults, defaultsOf } = fixture();
  models[0].levels = ['next-mode'];
  assert.ok(applySetting({ defaults: { codex: { model: 'one', effort: 'next-mode' } } }).ok);
  const job = { agent: 'codex' };
  applyDefaults(job);
  assert.equal(job.effort, 'next-mode');
  const wrong = { agent: 'codex', model: 'two' };
  applyDefaults(wrong);
  assert.ok(!wrong.effort);
  assert.ok(applySetting({ defaults: { codex: { model: 'two', effort: 'next-mode' } } }).error);
  assert.equal(defaultsOf().codex.model, 'one');
});
