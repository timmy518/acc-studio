'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createModelCatalog } = require('../src/server/model-catalog');

const { createCodexModelList, queryCodexModels } = require('../src/server/codex-models');

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-model-catalog-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const oldRole = process.env.CLUSTER_ROLE;
  delete process.env.CLUSTER_ROLE;
  t.after(() => {
    if (oldRole === undefined) delete process.env.CLUSTER_ROLE;
    else process.env.CLUSTER_ROLE = oldRole;
  });
  const stateDir = path.join(home, 'state');
  const workerFile = path.join(stateDir, 'worker-models-cache.json');
  const localFile = path.join(home, '.codex', 'models_cache.json');
  fs.mkdirSync(path.dirname(localFile));
  const worker = { codex: [], antigravity: [] };
  const signals = [];
  const localAgy = [{ slug: 'local-agy' }];
  const workers = [];
  const deps = {
    HOME: home, STATE_DIR: stateDir, queryCodexModels: async () => [],
    CLAUDE_BIN: path.join(home, 'claude'), CODEX_BIN: path.join(home, 'codex'), AGY_BIN: path.join(home, 'agy'),
    cluster: { mergedModels: () => worker, onlineWorkers: () => workers },
    agyModels: () => localAgy,
    broadcast: (...args) => signals.push(args),
  };
  return { deps, stateDir, workerFile, localFile, worker, workers, localAgy, signals };
}

test('PC and NAS select the available live, persisted and local model lists in priority order', async t => {
  const f = fixture(t);
  const saved = { codex: [{ slug: 'saved-codex' }], antigravity: [{ slug: 'saved-agy' }] };
  fs.mkdirSync(f.stateDir);
  fs.writeFileSync(f.workerFile, JSON.stringify(saved));
  f.deps.queryCodexModels = async () => [{ slug: 'local-codex' }];
  fs.writeFileSync(f.deps.AGY_BIN, '');
  f.worker.codex = [{ slug: 'online-codex' }];
  f.worker.antigravity = [{ slug: 'online-agy' }];
  let api = createModelCatalog(f.deps);
  await api.refreshCodexModels();
  const selected = () => [api.effectiveCodexModels()[0].slug, api.effectiveAgyModels()[0].slug];
  assert.deepEqual(selected(), ['local-codex', 'local-agy']);
  process.env.CLUSTER_ROLE = 'nas-coordinator';
  assert.deepEqual(selected(), ['online-codex', 'online-agy']);
  f.worker.codex = []; f.worker.antigravity = [];
  assert.deepEqual(selected(), ['saved-codex', 'saved-agy']);
  delete process.env.CLUSTER_ROLE;
  fs.unlinkSync(f.deps.AGY_BIN);
  f.deps.queryCodexModels = async () => [];
  api = createModelCatalog(f.deps);
  await api.refreshCodexModels();
  assert.deepEqual(selected(), ['saved-codex', 'saved-agy']);
  f.worker.codex = [{ slug: 'new-codex' }];
  f.worker.antigravity = [{ slug: 'new-agy' }];
  assert.deepEqual(selected(), ['new-codex', 'new-agy']);
});

test('NAS uses local models before its built-in lists when no worker has reported', async t => {
  const f = fixture(t);
  process.env.CLUSTER_ROLE = 'nas-coordinator';
  f.deps.queryCodexModels = async () => [{ slug: 'local' }];
  let api = createModelCatalog(f.deps);
  await api.refreshCodexModels();
  fs.writeFileSync(f.deps.AGY_BIN, '');
  assert.equal(api.effectiveCodexModels()[0].slug, 'local');
  assert.deepEqual(api.effectiveAgyModels(), f.localAgy);
  f.deps.queryCodexModels = async () => [];
  api = createModelCatalog(f.deps);
  await api.refreshCodexModels();
  fs.unlinkSync(f.deps.AGY_BIN);
  assert.ok(api.effectiveCodexModels().every(m => m.slug && m.levels.length));
  assert.ok(api.effectiveCodexModels().length > 0);
  assert.ok(api.effectiveAgyModels().some(m => m.name && m.slug));
  delete process.env.CLUSTER_ROLE;
  assert.deepEqual(api.effectiveCodexModels(), []);
  assert.deepEqual(api.effectiveAgyModels(), []);
});

test('the CLI list survives another Codex client rewriting its shared cache and a server restart', async t => {
  const f = fixture(t);
  const models = [{ slug: 'gpt-6.3-astra', levels: ['high', 'persistent'], isDefault: true }];
  let requests = 0;
  f.deps.queryCodexModels = async bin => { assert.equal(bin, f.deps.CODEX_BIN); requests++; return models; };
  const api = createModelCatalog(f.deps);
  await Promise.all([api.refreshCodexModels(), api.refreshCodexModels()]);
  assert.equal(requests, 1);
  fs.writeFileSync(f.localFile, JSON.stringify({ client_version: 'other', models: [{ slug: 'older', visibility: 'list' }] }));
  assert.deepEqual(api.effectiveCodexModels(), models);
  await api.refreshCodexModels();
  assert.equal(requests, 1);
  const restarted = createModelCatalog(f.deps);
  await restarted.refreshCodexModels();
  assert.equal(requests, 2);
  assert.deepEqual(restarted.effectiveCodexModels(), models);
});

test('catalog refresh retries failures and accepts a changed or empty list from the CLI', async () => {
  let at = 0, result = [{ slug: 'first' }], calls = 0;
  const list = createCodexModelList({ bin: 'codex', now: () => at, query: async () => {
    calls++;
    if (!result) throw Error('offline');
    return result;
  } });
  assert.deepEqual(await list.refresh(), result);
  at += 300001;
  result = null;
  assert.deepEqual(await list.refresh(), [{ slug: 'first' }]);
  result = [];
  at += 2000;
  assert.deepEqual(await list.refresh(), [{ slug: 'first' }]);
  at += 30000;
  assert.deepEqual(await list.refresh(), []);
  assert.equal(calls, 3);
});

test('the configured executable serves paginated model/list requests without a model turn', async t => {
  const f = fixture(t);
  const runner = process.env.AGENT_CHAT_CLI_RUNNER;
  process.env.AGENT_CHAT_CLI_RUNNER = process.execPath;
  t.after(() => {
    if (runner === undefined) delete process.env.AGENT_CHAT_CLI_RUNNER;
    else process.env.AGENT_CHAT_CLI_RUNNER = runner;
  });
  const fake = path.join(f.deps.HOME, 'catalog.cjs');
  const program = [
    "'use strict';",
    "if (process.argv[2] !== 'app-server') process.exit(2);",
    "const rl = require('node:readline').createInterface({input:process.stdin});",
    "rl.on('line', line => {",
    "  const m = JSON.parse(line);",
    "  if (m.method === 'initialized') return;",
    "  let result;",
    "  if (m.method === 'initialize') result = {};",
    "  else if (m.method === 'model/list' && !m.params.cursor) result = {data:[{model:'m1',displayName:'First',defaultReasoningEffort:'high',isDefault:true,supportedReasoningEfforts:[{reasoningEffort:'persistent'}]},{model:'private',hidden:true}],nextCursor:'second'};",
    "  else if (m.method === 'model/list' && m.params.cursor === 'second') result = {data:[{model:'m2'}]};",
    "  else process.exit(3);",
    "  console.log(JSON.stringify({id:m.id,result}));",
    "});",
  ].join('\n');
  fs.writeFileSync(fake, program);
  assert.deepEqual(await queryCodexModels(fake), [
    {slug:'m1', name:'First', default_level:'high', levels:['persistent'], isDefault:true},
    {slug:'m2', name:'m2', default_level:'', levels:[]},
  ]);
  fs.writeFileSync(fake, program.replace("result = {data:[{model:'m2'}]}", "result = {data:[],nextCursor:'second'}"));
  await assert.rejects(queryCodexModels(fake), /cursor/);
});

test('worker sync persists only changed nonempty lists and announces one update for both models', t => {
  const f = fixture(t);
  const api = createModelCatalog(f.deps);
  api.syncWorkerModelsCache();
  assert.equal(fs.existsSync(f.workerFile), false);
  f.worker.codex = [{ slug: 'c1' }];
  f.worker.antigravity = [{ slug: 'a1' }];
  api.syncWorkerModelsCache();
  const saved = JSON.parse(fs.readFileSync(f.workerFile, 'utf8'));
  assert.deepEqual(saved.codex, f.worker.codex);
  assert.deepEqual(saved.antigravity, f.worker.antigravity);
  assert.ok(Number.isFinite(Date.parse(saved.updatedAt)));
  fs.utimesSync(f.workerFile, 1000, 1000);
  const mtime = fs.statSync(f.workerFile).mtimeMs;
  f.worker.codex = []; f.worker.antigravity = [{ slug: 'a1' }];
  api.syncWorkerModelsCache();
  assert.equal(fs.statSync(f.workerFile).mtimeMs, mtime);
  assert.deepEqual(f.signals, [['meta.changed', {}]]);
  f.worker.antigravity = [{ slug: 'a2' }];
  api.syncWorkerModelsCache();
  assert.deepEqual(f.signals, [['meta.changed', {}], ['meta.changed', {}]]);
  f.worker.antigravity = [];
  const reopened = createModelCatalog(f.deps);
  assert.deepEqual(reopened.effectiveCodexModels(), saved.codex);
  assert.deepEqual(reopened.effectiveAgyModels(), [{ slug: 'a2' }]);
});

test('malformed caches and unavailable storage do not prevent in-memory worker updates', t => {
  const f = fixture(t);
  fs.mkdirSync(f.stateDir);
  fs.writeFileSync(f.workerFile, '{');
  const api = createModelCatalog(f.deps);
  assert.deepEqual(api.effectiveCodexModels(), []);
  fs.unlinkSync(f.workerFile);
  fs.mkdirSync(f.workerFile);
  f.worker.codex = [{ slug: 'available' }];
  api.syncWorkerModelsCache();
  f.worker.codex = [];
  assert.deepEqual(api.effectiveCodexModels(), [{ slug: 'available' }]);
  assert.deepEqual(f.signals, [['meta.changed', {}]]);
});

test('Codex effort levels are deduplicated, filtered and ordered with a fallback', t => {
  const f = fixture(t);
  const api = createModelCatalog(f.deps);
  f.worker.codex = [{ levels: ['ultra', 'minimal', 'max'] }, { levels: ['max', 'new-level', 'xhigh', 'persistent', 'bad flag', '--bad', null] }, {}];
  assert.deepEqual(api.codexLevelUnion(), ['minimal', 'xhigh', 'max', 'ultra', 'persistent', 'new-level']);
  f.worker.codex = [{ levels: ['future_1'] }];
  assert.deepEqual(api.codexLevelUnion(), ['future_1']);
  f.worker.codex = [{ levels: [] }];
  assert.deepEqual(api.codexLevelUnion(), ['low', 'medium', 'high', 'xhigh']);
});

test('availability follows local binaries, online workers and the coordinator role', t => {
  const f = fixture(t);
  const api = createModelCatalog(f.deps);
  const available = () => ['claude', 'codex', 'antigravity', 'other'].map(agent => api.hasAgentAvailable(agent));
  assert.deepEqual(available(), [false, false, false, false]);
  fs.writeFileSync(f.deps.CLAUDE_BIN, '');
  f.workers.push({ agents: ['codex'] });
  f.worker.antigravity = [{ slug: 'reported-agy' }];
  assert.deepEqual(available(), [true, true, true, false]);
  fs.unlinkSync(f.deps.CLAUDE_BIN);
  f.workers.length = 0; f.worker.antigravity = [];
  fs.writeFileSync(f.deps.CODEX_BIN, '');
  fs.writeFileSync(f.deps.AGY_BIN, '');
  assert.deepEqual(available(), [false, true, true, false]);
  fs.unlinkSync(f.deps.CODEX_BIN); fs.unlinkSync(f.deps.AGY_BIN);
  process.env.CLUSTER_ROLE = 'nas-coordinator';
  assert.deepEqual(available(), [true, true, true, false]);
});

test('a mixed NAS worker pool advertises combined efforts and dispatches to a supporting worker', () => {
  const { ClusterCoordinator } = require('../src/cluster/cluster-coordinator');
  const cluster = new ClusterCoordinator();
  const add = (workerId, cpus, codex) => cluster.registerWorker({ workerId, cpus, agents: ['codex'], models: { codex }, maxJobs: 1 });
  const old = add('old', 16, [{ slug: 'm', levels: ['high'] }]);
  const modern = add('modern', 1, [{ slug: 'm', levels: ['high', 'persistent'], isDefault: true }, { slug: 'other', levels: ['low'] }]);
  const legacy = add('legacy', 2, []);
  const merged = cluster.mergedModels().codex;
  assert.deepEqual(merged[0].levels, ['high', 'persistent']);
  assert.equal(merged[0].isDefault, true);
  assert.deepEqual(old.models.codex[0].levels, ['high']);
  const pick = (model, effort) => cluster.pickWorker({ kind: 'agent', requireAgent: 'codex', payload: { model, effort } });
  assert.equal(pick('m', 'persistent'), modern);
  assert.equal(pick('', 'persistent'), modern);
  assert.equal(pick('other', ''), modern);
  assert.equal(pick('m', 'high'), old);
  modern.activeJobs = 1;
  assert.equal(pick('m', 'persistent'), null);
  assert.equal(pick('private-alias', ''), legacy);
  assert.equal(pick('', ''), old);
  cluster.unregisterWorker('modern');
  cluster.unregisterWorker('legacy');
  assert.equal(pick('private-alias', ''), old);
});
