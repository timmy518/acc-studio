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

// Read the current catalog on every request. Claude discovery is initialized later in startup.
function createModelChoices({ claudeModelList, effectiveCodexModels, codexLevelUnion, effectiveAgyModels }) {
  return function modelChoices() {
    return {
      claude: claudeModelList(), claudeEfforts: CLAUDE_EFFORTS, codex: effectiveCodexModels(),
      codexLevels: codexLevelUnion(), antigravity: effectiveAgyModels(),
    };
  };
}

module.exports = { AGENTS, NAME, MODES, EFFORT_RE, asAgent, asMode, other, othersOf, createModelChoices };
