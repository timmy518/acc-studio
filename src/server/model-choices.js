'use strict';

const NAME = { claude: 'Claude', codex: 'Codex(GPT)', antigravity: 'Antigravity(Gemini)' };
const AGENTS = ['claude', 'codex', 'antigravity'];
const asAgent = (v, d) => (AGENTS.includes(v) ? v : (d || 'claude'));
const other = a => (a === 'claude' ? 'codex' : 'claude'); // the Claude↔Codex counterpart (debate default, "상대" review)
const othersOf = a => AGENTS.filter(x => x !== a).map(x => NAME[x]).join('·');

// Permission modes (the user's decision, 2026-12-10): safe, auto, read-only and plan follow each program's own modes; bypass (권한 무시)
// asks nothing at all.
const MODES = ['safe', 'auto', 'bypass', 'readonly', 'plan'];
const asMode = (m, d = 'safe') => (MODES.includes(m) ? m : d);
const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const EFFORT_RE = /^(minimal|low|medium|high|xhigh|max|ultra|persistent|none)?$/; // Model-specific support for persistent is checked after resolving the model.

// Compatibility for existing preferences and clients that cannot list models.
// Any other level must be verified against the specific CLI row before launch.
const needsCatalog = level => !!level && (level === 'persistent' || !EFFORT_RE.test(level));

// CLI tokens are data, never flags, quoted config or shell syntax. The legacy
// list is for an old client that cannot report capabilities, not an allow-list
// for a model that does. A reported [] means no effort argument.
const MODEL_TOKEN = /^[a-z0-9][a-z0-9._:@/-]{0,159}(?:\[[a-z0-9._-]{1,20}\])?$/i;
const LEVEL_TOKEN = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
function effortNames(levels) {
  return [...new Set((Array.isArray(levels) ? levels : []).filter(e => typeof e === 'string' && LEVEL_TOKEN.test(e)))];
}

function modelAt(models, agent, slug) {
  return (models[agent] || []).find(m => slug ? m.slug === slug : (agent === 'claude' ? !m.slug : m.isDefault));
}

function modelEfforts(models, agent, row) {
  if (agent === 'antigravity') return row?.effort ? [row.effort] : [];
  if (Array.isArray(row?.levels)) return effortNames(row.levels);
  if (agent === 'claude') return effortNames(models.claudeEfforts || CLAUDE_EFFORTS);
  return [];
}

// agy models are full IDs. A matching label and suffix (e.g. "(Deep Focus)"
// and "-deep-focus") can introduce a new level. Do not guess from a last word
// alone: e.g. the Orchestrator suffixes are model names.
function agyVariants(rows) {
  if (!Array.isArray(rows)) return [];
  const variants = rows.map(row => {
    if (!row?.slug || row.effort) return row;
    const slug = row.slug, known = /-(minimal|low|medium|high|xhigh|max|ultra|persistent)$/i.exec(slug);
    const title = /[([]([^()[\]]+)[)\]]\s*$/.exec(row.name || '')?.[1]?.trim();
    const tail = title && slug.toLowerCase().endsWith('-' + title.toLowerCase().replace(/\s+/g, '-'))
      ? slug.slice(-title.length) : '';
    const level = known?.[1] || tail;
    if (!level || !LEVEL_TOKEN.test(level)) return row;
    const family = slug.slice(0, -level.length - 1);
    if (!family || (!known && rows.some(other => other?.slug === family))) return row;
    return { ...row, family, effort: level };
  });
  return variants;
}

// A failed probe is different from a successful empty list. Coalesce probes
// across concurrent opens, assignments and queued workers.
function createCatalogCache({ bin, query, now = Date.now, onChange }) {
  let list = [];
  let refreshAt = 0;
  let pending;
  let known = false;
  function refresh(force = false) {
    if (pending) return pending;
    if (!bin || (!force && now() < refreshAt)) return Promise.resolve(list);
    pending = Promise.resolve().then(() => query(bin)).then(next => {
      if (!Array.isArray(next)) throw Error('Invalid model list');
      known = true;
      refreshAt = now() + 5 * 60 * 1000;
      if (JSON.stringify(next) !== JSON.stringify(list)) {
        list = next;
        onChange?.(list);
      }
      return list;
    }).catch(() => {
      refreshAt = now() + 30000;
      return list;
    }).finally(() => { pending = undefined; });
    return pending;
  }
  return { refresh, current: () => list, known: () => known };
}

// Read the current catalog on every request. Claude discovery is initialized later in startup.
function createModelChoices({ claudeModelList, effectiveCodexModels, codexLevelUnion, effectiveAgyModels }) {
  return function modelChoices() {
    const claude = claudeModelList();
    const claudeEfforts = claude.some(m => Array.isArray(m.levels))
      ? effortNames(claude.flatMap(m => m.levels || [])) : CLAUDE_EFFORTS;
    return { claude, claudeEfforts, codex: effectiveCodexModels(),
      codexLevels: codexLevelUnion(), antigravity: agyVariants(effectiveAgyModels()) };
  };
}

module.exports = { needsCatalog, createCatalogCache, MODEL_TOKEN, effortNames, modelEfforts, modelAt, agyVariants, AGENTS, NAME, MODES, EFFORT_RE, asAgent, asMode, other, othersOf, createModelChoices };
