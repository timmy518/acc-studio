'use strict';
const { asIsolation } = require('./sandbox-runtime');

const fs = require('node:fs');
const { needsCatalog, effortNames, MODEL_TOKEN } = require('./model-choices');

// Only an explicit choice lifts the per-model limit. Older installations
// keep their numeric setting and the default of three.
const PARALLEL_CHOICES = Object.freeze([1, 2, 3, 4, 'unlimited']);
function parallelSetting(value) {
  return value === 'unlimited' ? value : Math.min(Math.max(Number(value) || 3, 1), 4);
}

const TURN_LIMITS = [0, 30, 60, 120, 180, 360, 720, 1440];

function isDirectory(folder) {
  try { return fs.statSync(folder).isDirectory(); } catch { return false; }
}

// Shared by HTTP handlers and agent-settings. Callers check access before writing.
// Read the live settings and model catalog each time a turn resolves its defaults.
function createWindowSettings({
  getSessions, saveSessions, norm, broadcast, T, i18n, invalidatePageBuild,
  pump, isMissedChoice, revokeCodex, onBrowserSettingChanged, effectiveCodexModels, claudeModels = () => [],
  AGENTS, MODES, EFFORT_RE, HOME, DEFAULT_CWD_ENV, ENV_TIMEOUT_MS,
}) {
  function turnTimeoutMs() {
    const m = getSessions().settings.turnTimeoutMin;
    return m === undefined ? ENV_TIMEOUT_MS : Math.max(0, Number(m) || 0) * 60000;
  }

  // Codex advertises persistent per model. Resolve an empty window model using the CLI catalog.
  function codexEffortModel(slug) {
    const models = effectiveCodexModels();
    return slug ? models.find(m => m.slug === slug) : models.find(m => m.isDefault);
  }

  function effortModel(agent, model) {
    if (agent === 'codex') return codexEffortModel(model);
    if (agent === 'claude') return claudeModels().find(m => m.slug === (model || ''));
  }
  function supportsEffort(agent, model, effort) {
    const row = effortModel(agent, model);
    if (Array.isArray(row?.levels)) return effortNames(row.levels).includes(effort);
    return !needsCatalog(effort) && EFFORT_RE.test(effort);
  }

  function defaultsOf() {
    const d = getSessions().settings.defaults;
    return d && typeof d === 'object' ? d : {};
  }

  // The default working folder: ⚙ 「창을 처음 열었을 때 → 작업 폴더」 (settings.defaults.cwd) → AGENTS_DEFAULT_CWD → the user's home folder.
  // One that is not a folder (any more) is skipped for the next, so a fresh install's first message is never refused for its folder;
  // each skipped value is reported once on the console.
  const cwdSkipped = new Set();
  function defaultCwd() {
    for (const [from, c] of [['⚙ settings.defaults.cwd', defaultsOf().cwd], ['AGENTS_DEFAULT_CWD', DEFAULT_CWD_ENV]]) {
      if (!c) continue;
      if (isDirectory(c)) return c;
      if (!cwdSkipped.has(from + '\0' + c)) { cwdSkipped.add(from + '\0' + c); console.log(`기본 작업 폴더를 건너뜁니다(폴더가 없음): ${from} = ${c}`); }
    }
    return HOME;
  }

  // A turn that names no model takes the window's default for its tool; a turn that names no effort takes the default effort when the model in use has that level.
  function applyDefaults(job) {
    const d = defaultsOf()[job.agent] || {};
    if (!job.model && d.model) job.model = d.model;
    if (!job.effort && d.effort && job.agent !== 'antigravity') {
      if (supportsEffort(job.agent, job.model, d.effort)) job.effort = d.effort;
    }
  }

  function updateDefaults(settings, x) {
    const cur = { ...defaultsOf() };
    if (x.isolation !== undefined) cur.isolation = asIsolation(x.isolation);
    for (const a of AGENTS) if (x[a] && typeof x[a] === 'object') {
      const t = { ...(cur[a] || {}) };
      if (typeof x[a].model === 'string' && (!x[a].model || MODEL_TOKEN.test(x[a].model))) t.model = x[a].model;
      if (typeof x[a].effort === 'string') t.effort = a === 'antigravity' ? '' : x[a].effort;
      if (t.effort && !supportsEffort(a, t.model, t.effort)) {
        if (x[a].effort) return { error: t.effort === 'persistent' ? T('선택한 모델은 persistent 강도를 지원하지 않습니다.') :
          T('선택한 모델은 이 추론 강도를 지원하지 않습니다.') };
        t.effort = '';
      }
      cur[a] = t;
    }
    if (['claude', 'codex', 'antigravity', 'both'].includes(x.agent)) cur.agent = x.agent;
    if (MODES.includes(x.mode)) cur.mode = x.mode;
    if (typeof x.cwd === 'string') {
      const c = x.cwd.trim();
      if (!c) delete cur.cwd;
      else {
        if (!isDirectory(c)) return { error: T`폴더가 없습니다: ${c}` };
        cur.cwd = c;
      }
    }
    settings.defaults = cur; broadcast('meta.changed', {});
  }

  function updateCommit(settings, x) {
    const cur = { ...(settings.commit || {}) };
    if (x.author === 'model' || x.author === 'owner') cur.author = x.author;
    if (typeof x.credit === 'boolean') cur.credit = x.credit;
    if (typeof x.owner === 'string') {
      const o = x.owner.trim();
      if (!o) delete cur.owner;
      else {
        const p = require('../studio/vcs/coauthors').parseOwner(o);
        if (!p) return { error: T`커밋 주인은 「이름 <이메일>」 모양이어야 하고, 모델의 주소는 쓸 수 없습니다: ${o}` };
        cur.owner = `${p.name} <${p.email}>`;
      }
    }
    if (cur.author !== 'model') delete cur.author; // the defaults (the owner authors, credit on) are not stored
    if (cur.credit !== false) delete cur.credit;
    if (Object.keys(cur).length) settings.commit = cur; else delete settings.commit;
  }

  // Keep the order of the existing partial updates and notifications. In particular,
  // a language change or queue wake-up takes effect before defaults are validated.
  function applySetting(b) {
    const sessions = getSessions();
    if (typeof b.autoName === 'boolean') sessions.settings.autoName = b.autoName;
    if (typeof b.snapshots === 'boolean') sessions.settings.snapshots = b.snapshots;
    if (b.lang !== undefined) { // the UI language of every page and of the server's messages: '' automatic, 'ko', 'en'
      const l = i18n.SUPPORTED.includes(b.lang) ? b.lang : '';
      if (l) sessions.settings.lang = l; else delete sessions.settings.lang;
      i18n.setLang(l); invalidatePageBuild(); broadcast('meta.changed', {});
    }
    if (b.parallel === 'unlimited' || (b.parallel != null && Number.isFinite(Number(b.parallel)))) {
      const value = b.parallel === 'unlimited' ? b.parallel : Math.min(Math.max(Math.round(Number(b.parallel)), 1), 4);
      const changed = sessions.settings.parallel !== value;
      sessions.settings.parallel = value;
      pump();
      if (changed) broadcast('meta.changed', {});
    }
    if (b.turnTimeoutMin != null && TURN_LIMITS.includes(Number(b.turnTimeoutMin))) {
      sessions.settings.turnTimeoutMin = Number(b.turnTimeoutMin) || 0;
    }
    if (isMissedChoice(b.missedRuns)) { if (b.missedRuns === 'skip') delete sessions.settings.missedRuns; else sessions.settings.missedRuns = b.missedRuns; }
    if (b.contextResetTokens != null && Number.isFinite(Number(b.contextResetTokens))) sessions.settings.contextResetTokens = Math.max(0, Math.round(Number(b.contextResetTokens)));
    if (typeof b.reviewPrompt === 'string') { const t = b.reviewPrompt.trim().slice(0, 2000); if (t) sessions.settings.reviewPrompt = t; else delete sessions.settings.reviewPrompt; }
    if (b.codexRunner === 'appserver' || b.codexRunner === 'exec') sessions.settings.codexRunner = b.codexRunner; // how Codex turns run: with approval cards, or the old exec runner
    if (b.agentLimits && typeof b.agentLimits === 'object') { // limits on models handing work to each other: 0 or empty = none (the default)
      const cur = { ...(sessions.settings.agentLimits || {}) }, x = b.agentLimits;
      const put = (k, max) => { if (x[k] === undefined) return; const v = Math.round(Number(x[k])); if (x[k] === '' || x[k] === null || !Number.isFinite(v) || v <= 0) delete cur[k]; else cur[k] = Math.min(v, max); };
      put('depth', 20); put('perTurn', 100); put('reserve5h', 100); put('reserveWeek', 100);
      if (Object.keys(cur).length) sessions.settings.agentLimits = cur; else delete sessions.settings.agentLimits;
    }
    if (typeof b.codexAllowRemove === 'string') revokeCodex(b.codexAllowRemove); // withdraw one of this PC's "always allow" entries
    if (b.defaults && typeof b.defaults === 'object') {
      const failure = updateDefaults(sessions.settings, b.defaults);
      if (failure) return failure;
    }
    if (b.sidePane && typeof b.sidePane === 'object') { // ⚙ 옆 패널: whether another device may type into this PC's terminals (off unless true)
      const cur = { ...(sessions.settings.sidePane || {}) };
      if (typeof b.sidePane.remoteTerminal === 'boolean') { if (b.sidePane.remoteTerminal) cur.remoteTerminal = true; else delete cur.remoteTerminal; broadcast('meta.changed', {}); }
      if (Object.keys(cur).length) sessions.settings.sidePane = cur; else delete sessions.settings.sidePane;
    }
    if (b.sandbox && typeof b.sandbox === 'object') {
      const cur = { guardian: 'auto', ...sessions.settings.sandbox };
      if (['auto', ...AGENTS].includes(b.sandbox.guardian)) cur.guardian = b.sandbox.guardian;
      if (typeof b.sandbox.preferContainer === 'boolean') cur.preferContainer = b.sandbox.preferContainer;
      sessions.settings.sandbox = cur;
      broadcast('meta.changed', {});
    }
    if (b.commit && typeof b.commit === 'object') {
      const failure = updateCommit(sessions.settings, b.commit);
      if (failure) return failure;
    }
    if (b.sidePane && typeof b.sidePane === 'object' && typeof b.sidePane.remoteBrowser === 'boolean') { // the side pane's browser: driven from other devices too (off: this PC only)
      const cur = { ...(sessions.settings.sidePane || {}) };
      if (b.sidePane.remoteBrowser) cur.remoteBrowser = true; else delete cur.remoteBrowser;
      if (Object.keys(cur).length) sessions.settings.sidePane = cur; else delete sessions.settings.sidePane;
      onBrowserSettingChanged(); broadcast('meta.changed', {});
    }
    saveSessions();
    return { ok: true };
  }

  function setInstructions(b) {
    const sessions = getSessions();
    const s = sessions.settings.instructions = sessions.settings.instructions || { global: null, folders: {} };
    s.folders = s.folders || {};
    const apply = ['both', ...AGENTS].includes(b.apply) ? b.apply : 'both'; // 'both' has always meant every model
    const text = String(b.text || '').trim().slice(0, 4000);
    if (b.scope === 'global') s.global = text ? { text, on: b.on !== false, apply } : null;
    else {
      const cwd = String(b.cwd || '').trim(); if (!cwd) return { error: 'cwd required' };
      if (b.remove || !text) delete s.folders[norm(cwd)]; else s.folders[norm(cwd)] = { cwd, text, on: b.on !== false, apply };
    }
    saveSessions();
    return { ok: true };
  }

  function setConvRole(root, b) {
    const sessions = getSessions();
    const name = String(b.name || '').trim().slice(0, 40), prompt = String(b.prompt || '').trim().slice(0, 2000);
    if (!name && !prompt) delete sessions.roles[root]; else sessions.roles[root] = { name, prompt };
    saveSessions(); broadcast('conv.role', { root, role: sessions.roles[root] || null });
    return { ok: true, role: sessions.roles[root] || null };
  }

  function setConvReview(root, b) {
    const sessions = getSessions();
    const mode = ['off', 'codex', 'claude', 'antigravity', 'both'].includes(b.mode) ? b.mode : 'off';
    const okModel = v => (/^[a-z0-9.\-]{0,40}$/i.test(String(v || '')) ? String(v || '') : '');
    const okEffort = v => (EFFORT_RE.test(String(v || '')) ? String(v || '') : '');
    if (mode === 'off') delete sessions.review[root];
    else sessions.review[root] = { mode, perm: b.perm === 'safe' ? 'safe' : 'readonly', models: Object.fromEntries(AGENTS.map(a => [a, okModel(b.models && b.models[a])])), efforts: Object.fromEntries(AGENTS.map(a => [a, okEffort(b.efforts && b.efforts[a])])) };
    saveSessions();
    broadcast('conv.review', { root, review: sessions.review[root] || null });
    return { ok: true, root, review: sessions.review[root] || null };
  }

  function setConvFlags(root, b) {
    const sessions = getSessions();
    if (typeof b.pinned === 'boolean') { if (b.pinned) sessions.pins[root] = true; else delete sessions.pins[root]; }
    if (typeof b.hidden === 'boolean') { if (b.hidden) sessions.hidden[root] = new Date().toISOString(); else delete sessions.hidden[root]; }
    saveSessions();
    return { ok: true, root, pinned: !!sessions.pins[root], hidden: !!sessions.hidden[root] };
  }

  function setConvName(root, raw) {
    const sessions = getSessions();
    const name = String(raw || '').trim().slice(0, 80);
    if (name) sessions.names[root] = name; else delete sessions.names[root];
    saveSessions();
    return { ok: true, root, name };
  }

  return {
    turnTimeoutMs, codexEffortModel, effortModel, supportsEffort, defaultsOf, defaultCwd, applyDefaults,
    applySetting, setInstructions, setConvRole, setConvReview, setConvFlags, setConvName,
  };
}

module.exports = { createWindowSettings, PARALLEL_CHOICES, parallelSetting };
