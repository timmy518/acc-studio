'use strict';

const fs = require('fs');
const path = require('path');

const LEVEL_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const NAS_FALLBACK_CODEX_MODELS = [
  { slug: 'gpt-6.2-sol', name: 'GPT-6.2-Sol', default_level: 'high', levels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
  { slug: 'gpt-6.2-astra', name: 'GPT-6.2-Astra', default_level: 'high', levels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
  { slug: 'gpt-6.1-terra', name: 'GPT-6.1 Terra', default_level: 'high', levels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
  { slug: 'gpt-6.1-sol', name: 'GPT-6.1-Sol', default_level: 'high', levels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
  { slug: 'gpt-6-astra', name: 'GPT-6-Astra', default_level: 'high', levels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
  { slug: 'gpt-6-sol', name: 'GPT-6-Sol', default_level: 'high', levels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
  { slug: 'gpt-6-luna', name: 'GPT-6-Luna', default_level: 'high', levels: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { slug: 'gpt-5.6-luna', name: 'GPT-5.6-Luna', default_level: 'high', levels: ['low', 'medium', 'high', 'xhigh', 'max'] }
];
const NAS_FALLBACK_AGY_MODELS = [
  { slug: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
  { slug: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' },
  { slug: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)' },
  { slug: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
  { slug: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)' },
  { slug: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)' },
  { slug: 'gemini-4-carbon-low', name: 'Gemini 4 Carbon (Low)' },
  { slug: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)' },
  { slug: 'gemini-4-hydrogen-xhigh', name: 'Gemini 4 Hydrogen (XHigh)' },
  { slug: 'gemini-4-hydrogen-medium', name: 'Gemini 4 Hydrogen (Medium)' },
  { slug: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen (Low)' },
  { slug: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
  { slug: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
  { slug: 'gemini-pro-orchestrator-argon', name: 'Orchestrator (Argon)' },
  { slug: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
  { slug: 'claude-opus-5-5-medium', name: 'Claude Opus 5.5 (Medium)' },
  { slug: 'claude-opus-5-5-low', name: 'Claude Opus 5.5 (Low)' },
  { slug: 'claude-sonnet-5-5-high', name: 'Claude Sonnet 5.5 (High)' },
  { slug: 'claude-sonnet-5-5-medium', name: 'Claude Sonnet 5.5 (Medium)' },
  { slug: 'claude-sonnet-5-5-low', name: 'Claude Sonnet 5.5 (Low)' }
];

function createModelCatalog({ HOME, STATE_DIR, CLAUDE_BIN, CODEX_BIN, AGY_BIN, cluster, agyModels, broadcast }) {
  const CODEX_MODELS_CACHE = path.join(HOME, '.codex', 'models_cache.json');
  const WORKER_MODELS_FILE = path.join(STATE_DIR, 'worker-models-cache.json');

  const workerModelsCache = { codex: [], antigravity: [] };
  try {
    const saved = JSON.parse(fs.readFileSync(WORKER_MODELS_FILE, 'utf8'));
    if (saved && typeof saved === 'object') {
      if (Array.isArray(saved.codex)) workerModelsCache.codex = saved.codex;
      if (Array.isArray(saved.antigravity)) workerModelsCache.antigravity = saved.antigravity;
    }
  } catch {}
  function syncWorkerModelsCache() {
    const m = cluster.mergedModels();
    let changed = false;
    if (m.codex.length && JSON.stringify(m.codex) !== JSON.stringify(workerModelsCache.codex)) {
      workerModelsCache.codex = m.codex;
      changed = true;
    }
    if (m.antigravity.length && JSON.stringify(m.antigravity) !== JSON.stringify(workerModelsCache.antigravity)) {
      workerModelsCache.antigravity = m.antigravity;
      changed = true;
    }
    if (changed) {
      try {
        fs.mkdirSync(STATE_DIR, { recursive: true });
        fs.writeFileSync(WORKER_MODELS_FILE, JSON.stringify({ ...workerModelsCache, updatedAt: new Date().toISOString() }, null, 2) + '\n');
      } catch {}
      try { broadcast('meta.changed', {}); } catch {}
    }
  }
  function effectiveCodexModels() {
    const fromCluster = cluster.mergedModels().codex;
    if (process.env.CLUSTER_ROLE === 'nas-coordinator') {
      if (fromCluster.length) return fromCluster;
      if (workerModelsCache.codex.length) return workerModelsCache.codex;
      const local = codexModels();
      if (local.length) return local;
      return NAS_FALLBACK_CODEX_MODELS;
    }
    const local = codexModels();
    if (local.length) return local;
    if (fromCluster.length) return fromCluster;
    return workerModelsCache.codex;
  }
  function effectiveAgyModels() {
    const fromCluster = cluster.mergedModels().antigravity;
    if (process.env.CLUSTER_ROLE === 'nas-coordinator') {
      if (fromCluster.length) return fromCluster;
      if (workerModelsCache.antigravity.length) return workerModelsCache.antigravity;
      const local = fs.existsSync(AGY_BIN) ? agyModels() : [];
      if (local.length) return local;
      return NAS_FALLBACK_AGY_MODELS;
    }
    const local = fs.existsSync(AGY_BIN) ? agyModels() : [];
    if (local.length) return local;
    if (fromCluster.length) return fromCluster;
    return workerModelsCache.antigravity;
  }
  function hasAgentAvailable(agent) {
    if (agent === 'claude') return fs.existsSync(CLAUDE_BIN) || process.env.CLUSTER_ROLE === 'nas-coordinator' || cluster.onlineWorkers().some(w => w.agents.includes('claude'));
    if (agent === 'codex') return fs.existsSync(CODEX_BIN) || process.env.CLUSTER_ROLE === 'nas-coordinator' || cluster.onlineWorkers().some(w => w.agents.includes('codex'));
    if (agent === 'antigravity') return fs.existsSync(AGY_BIN) || process.env.CLUSTER_ROLE === 'nas-coordinator' || cluster.onlineWorkers().some(w => w.agents.includes('antigravity')) || effectiveAgyModels().length > 0;
    return false;
  }
  function codexLevelUnion() {
    const levels = new Set();
    for (const model of effectiveCodexModels()) {
      for (const level of model.levels || []) levels.add(level);
    }
    const sorted = LEVEL_ORDER.filter(level => levels.has(level));
    return sorted.length ? sorted : ['low', 'medium', 'high', 'xhigh'];
  }
  let codexModelsCache = { mtime: 0, list: [] };
  function codexModels() {
    try {
      const st = fs.statSync(CODEX_MODELS_CACHE);
      if (st.mtimeMs !== codexModelsCache.mtime) {
        const j = JSON.parse(fs.readFileSync(CODEX_MODELS_CACHE, 'utf8'));
        const arr = Array.isArray(j) ? j : (j.models || []);
        codexModelsCache = { mtime: st.mtimeMs, list: arr.filter(m => m.visibility === 'list' && m.slug).map(m => ({
          slug: m.slug, name: m.display_name || m.slug, default_level: m.default_reasoning_level || '',
          levels: (m.supported_reasoning_levels || []).map(l => (typeof l === 'string' ? l : l.effort)).filter(Boolean) })) };
      }
    } catch (e) { /* keep the previous list */ }
    return codexModelsCache.list;
  }

  return { syncWorkerModelsCache, effectiveCodexModels, effectiveAgyModels, hasAgentAvailable, codexLevelUnion };
}

module.exports = { createModelCatalog };
