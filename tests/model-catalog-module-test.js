'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createModelCatalog } = require('../src/server/model-catalog');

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
    HOME: home, STATE_DIR: stateDir,
    CLAUDE_BIN: path.join(home, 'claude'), CODEX_BIN: path.join(home, 'codex'), AGY_BIN: path.join(home, 'agy'),
    cluster: { mergedModels: () => worker, onlineWorkers: () => workers },
    agyModels: () => localAgy,
    broadcast: (...args) => signals.push(args),
  };
  function writeLocal(value, second) {
    fs.writeFileSync(localFile, typeof value === 'string' ? value : JSON.stringify(value));
    fs.utimesSync(localFile, second, second);
  }
  return { deps, stateDir, workerFile, localFile, worker, workers, localAgy, signals, writeLocal };
}

test('PC and NAS select the available live, persisted and local model lists in priority order', t => {
  const f = fixture(t);
  const saved = { codex: [{ slug: 'saved-codex' }], antigravity: [{ slug: 'saved-agy' }] };
  fs.mkdirSync(f.stateDir);
  fs.writeFileSync(f.workerFile, JSON.stringify(saved));
  f.writeLocal([{ slug: 'local-codex', visibility: 'list' }], 1000);
  fs.writeFileSync(f.deps.AGY_BIN, '');
  f.worker.codex = [{ slug: 'online-codex' }];
  f.worker.antigravity = [{ slug: 'online-agy' }];
  const api = createModelCatalog(f.deps);
  const selected = () => [api.effectiveCodexModels()[0].slug, api.effectiveAgyModels()[0].slug];
  assert.deepEqual(selected(), ['local-codex', 'local-agy']);
  process.env.CLUSTER_ROLE = 'nas-coordinator';
  assert.deepEqual(selected(), ['online-codex', 'online-agy']);
  f.worker.codex = []; f.worker.antigravity = [];
  assert.deepEqual(selected(), ['saved-codex', 'saved-agy']);
  delete process.env.CLUSTER_ROLE;
  fs.unlinkSync(f.deps.AGY_BIN);
  f.writeLocal([], 1001);
  assert.deepEqual(selected(), ['saved-codex', 'saved-agy']);
  f.worker.codex = [{ slug: 'new-codex' }];
  f.worker.antigravity = [{ slug: 'new-agy' }];
  assert.deepEqual(selected(), ['new-codex', 'new-agy']);
});

test('NAS uses local models before its built-in lists when no worker has reported', t => {
  const f = fixture(t);
  const api = createModelCatalog(f.deps);
  process.env.CLUSTER_ROLE = 'nas-coordinator';
  f.writeLocal([{ visibility: 'list', slug: 'local' }], 1000);
  fs.writeFileSync(f.deps.AGY_BIN, '');
  assert.equal(api.effectiveCodexModels()[0].slug, 'local');
  assert.deepEqual(api.effectiveAgyModels(), f.localAgy);
  f.writeLocal([], 1001);
  fs.unlinkSync(f.deps.AGY_BIN);
  assert.ok(api.effectiveCodexModels().every(m => m.slug && m.levels.length));
  assert.ok(api.effectiveCodexModels().length > 0);
  assert.ok(api.effectiveAgyModels().some(m => m.name && m.slug));
  delete process.env.CLUSTER_ROLE;
  assert.deepEqual(api.effectiveCodexModels(), []);
  assert.deepEqual(api.effectiveAgyModels(), []);
});

test('Codex normalizes visible models, reloads changed files, and retains the last good list on errors', t => {
  const f = fixture(t);
  const api = createModelCatalog(f.deps);
  f.writeLocal({ models: [
    { slug: 'hidden', visibility: 'hide' }, { visibility: 'list' },
    { slug: 'one', visibility: 'list', display_name: 'One', default_reasoning_level: 'high',
      supported_reasoning_levels: ['low', { effort: 'high' }, {}] },
  ] }, 1000);
  const first = [{ slug: 'one', name: 'One', default_level: 'high', levels: ['low', 'high'] }];
  assert.deepEqual(api.effectiveCodexModels(), first);
  const next = [{ slug: 'two', visibility: 'list' }];
  f.writeLocal(next, 1000);
  assert.deepEqual(api.effectiveCodexModels(), first);
  f.writeLocal('{', 1001);
  assert.deepEqual(api.effectiveCodexModels(), first);
  fs.unlinkSync(f.localFile);
  assert.deepEqual(api.effectiveCodexModels(), first);
  f.writeLocal(next, 1001);
  assert.deepEqual(api.effectiveCodexModels(), [{ slug: 'two', name: 'two', default_level: '', levels: [] }]);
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
  f.worker.codex = [{ levels: ['ultra', 'minimal', 'max'] }, { levels: ['max', 'unsupported', 'xhigh'] }, {}];
  assert.deepEqual(api.codexLevelUnion(), ['minimal', 'xhigh', 'max', 'ultra']);
  f.worker.codex = [{ levels: ['unknown'] }];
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
