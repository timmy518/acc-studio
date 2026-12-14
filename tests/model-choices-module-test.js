'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  AGENTS, NAME, MODES, EFFORT_RE, asAgent, asMode, other, othersOf, createModelChoices,
} = require('../src/server/model-choices');

test('the three agents keep their order, identifiers and display names', () => {
  assert.deepEqual(AGENTS, ['claude', 'codex', 'antigravity']);
  assert.deepEqual(AGENTS.map(a => NAME[a]), ['Claude', 'Codex(GPT)', 'Antigravity(Gemini)']);
  for (const agent of AGENTS) assert.equal(asAgent(agent, 'fallback'), agent);
});

test('unknown agent names use the caller default or Claude', () => {
  for (const value of ['Codex', ' codex', 'both', 'constructor', null, undefined, {}, 0]) {
    assert.equal(asAgent(value), 'claude');
    assert.equal(asAgent(value, 'antigravity'), 'antigravity');
    assert.equal(asAgent(value, ''), 'claude');
  }
});

test('debate counterpart selection and lists of peers have separate purposes', () => {
  assert.equal(other('claude'), 'codex');
  assert.equal(other('codex'), 'claude');
  assert.equal(other('antigravity'), 'claude');
  assert.equal(othersOf('claude'), 'Codex(GPT)·Antigravity(Gemini)');
  assert.equal(othersOf('codex'), 'Claude·Antigravity(Gemini)');
  assert.equal(othersOf('antigravity'), 'Claude·Codex(GPT)');
});

test('only exact permission names are accepted and the caller can supply a fallback', () => {
  assert.deepEqual(MODES, ['safe', 'auto', 'bypass', 'readonly', 'plan']);
  for (const mode of MODES) assert.equal(asMode(mode, 'fallback'), mode);
  for (const value of ['Bypass', 'bypass ', 'read-only', '', 'constructor', false, {}, null, undefined]) {
    assert.equal(asMode(value), 'safe');
    assert.equal(asMode(value, 'plan'), 'plan');
    assert.equal(asMode(value, ''), '');
  }
});

test('the effort syntax allows an empty choice and persistent before the per-model check', () => {
  for (const value of ['', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent', 'none']) {
    assert.equal(EFFORT_RE.test(value), true, value);
  }
  for (const value of ['Persistent', 'persistent ', ' high', 'persist', 'normal', 'default', 'extra-high', 'auto']) {
    assert.equal(EFFORT_RE.test(value), false, value);
  }
});

function catalog() {
  const state = { claude: ['sonnet'], codex: [{ slug: 'a' }], levels: ['high'], agy: ['one'] };
  const calls = [];
  const get = key => () => { calls.push(key); return state[key]; };
  const choices = createModelChoices({
    claudeModelList: get('claude'), effectiveCodexModels: get('codex'),
    codexLevelUnion: get('levels'), effectiveAgyModels: get('agy'),
  });
  return { calls, state, choices };
}

test('building a reader performs no lookups and each read follows the same order', () => {
  const { calls, state, choices } = catalog();
  assert.deepEqual(calls, []);
  assert.deepEqual(choices(), {
    claude: state.claude, claudeEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    codex: state.codex, codexLevels: state.levels, antigravity: state.agy,
  });
  assert.deepEqual(calls, ['claude', 'codex', 'levels', 'agy']);
});

test('the window and the settings tool see catalog changes without replacing the reader', () => {
  const { calls, state, choices } = catalog();
  const before = choices();
  state.claude = ['opus'];
  state.codex = [{ slug: 'b', levels: ['high', 'persistent'] }];
  state.levels = ['high', 'persistent'];
  state.agy = [];
  const after = choices();
  assert.notEqual(before, after);
  assert.deepEqual(before.codex, [{ slug: 'a' }]);
  assert.deepEqual(before.codexLevels, ['high']);
  assert.deepEqual(after, {
    claude: ['opus'], claudeEfforts: before.claudeEfforts,
    codex: state.codex, codexLevels: state.levels, antigravity: [],
  });
  assert.deepEqual(calls, ['claude', 'codex', 'levels', 'agy', 'claude', 'codex', 'levels', 'agy']);
});

test('an empty catalog keeps all fields, and each server uses its own catalog providers', () => {
  const a = catalog(), b = catalog();
  for (const name of Object.keys(a.state)) a.state[name] = [];
  assert.deepEqual(a.choices(), {
    claude: [], claudeEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    codex: [], codexLevels: [], antigravity: [],
  });
  assert.deepEqual(b.calls, []);
  assert.deepEqual(b.choices().codexLevels, ['high']);
});

test('a failed lookup stops later lookups and the next request retries', () => {
  let available = false;
  const calls = [];
  const choices = createModelChoices({
    claudeModelList: () => [],
    effectiveCodexModels: () => {
      if (!available) throw new Error('catalog unavailable');
      return [];
    },
    codexLevelUnion: () => calls.push('levels'),
    effectiveAgyModels: () => calls.push('agy'),
  });
  assert.throws(choices, /catalog unavailable/);
  assert.deepEqual(calls, []);
  available = true;
  choices();
  assert.deepEqual(calls, ['levels', 'agy']);
});

test('new effort names come from each provider and never act as config syntax', () => {
  const { effortNames, modelEfforts, MODEL_TOKEN } = require('../src/server/model-choices');
  assert.deepEqual(effortNames(['new-level', 'new-level', 'New_1.2', 'none', 'bad=1', '-x', '', '"', 'x\ny', null, {}]),
    ['new-level', 'New_1.2', 'none']);
  for (const name of ['provider/product:v3', 'next.v2@rc', 'opus[1m]']) assert.ok(MODEL_TOKEN.test(name));
  for (const name of ['--model', 'name;exit', 'x\nother', 'a"b']) assert.ok(!MODEL_TOKEN.test(name));
  const models = { claudeEfforts: ['medium'], codexLevels: ['low', 'next'] };
  assert.deepEqual(modelEfforts(models, 'claude', { levels: ['new-level'] }), ['new-level']);
  assert.deepEqual(modelEfforts(models, 'claude', { levels: [] }), []);
  assert.deepEqual(modelEfforts(models, 'codex', { levels: [] }), []);
  assert.deepEqual(modelEfforts(models, 'codex', { levels: ['next'] }), ['next']);
});

test('Antigravity labels can introduce a level while named variants stay whole', () => {
  const { agyVariants } = require('../src/server/model-choices');
  const rows = [
    { slug: 'family-deep-focus', name: 'Family (Deep Focus)' },
    { slug: 'family-high', name: 'Family (High)' },
    { slug: 'orchestrator', name: 'Orchestrator (Carbon)' },
    { slug: 'orchestrator-neon', name: 'Orchestrator (Neon)' },
    { slug: 'gemini-20', name: 'Gemini 20' },
  ];
  const got = agyVariants(rows);
  assert.deepEqual(got.slice(0, 2).map(x => [x.family, x.effort]), [['family', 'deep-focus'], ['family', 'high']]);
  assert.deepEqual(got.slice(2), rows.slice(2));
  assert.equal(rows[0].effort, undefined);
});

test('a forced refresh is shared, distinguishes failure from withdrawal and bypasses the normal TTL', async () => {
  const { createCatalogCache } = require('../src/server/model-choices');
  let result = [{ slug: 'first' }], calls = 0;
  const read = createCatalogCache({ bin: 'fake', query: async () => {
    calls++;
    if (!result) throw Error('offline');
    return result;
  } });
  await read.refresh();
  result = [{ slug: 'new' }];
  assert.equal((await read.refresh())[0].slug, 'first');
  await Promise.all(Array.from({ length: 100 }, () => read.refresh(true)));
  assert.equal(calls, 2);
  assert.equal(read.current()[0].slug, 'new');
  result = null;
  assert.deepEqual(await read.refresh(true), [{ slug: 'new' }]);
  result = [];
  assert.deepEqual(await read.refresh(true), []);
  assert.equal(read.known(), true);
});
