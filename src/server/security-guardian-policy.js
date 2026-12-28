'use strict';

const { validateAndCheckPath, isRecursiveDeleteStrictlyInsideCwd } = require('./security-guardian-paths');

// Match model tokens rather than bare substrings so "gemini-*" does not match "mini".
const NON_FRONTIER_RE = /(?:^|[-_./\s])(?:haiku|flash|lite|mini|nano|luna)(?:$|[-_./\s\d])|-(?:low|medium)$/i;
const ORCHESTRATOR_RE = /(?:^|[-_./\s])orchestrator(?:$|[-_./\s])/i;

const FRONTIER_PRIORITY = Object.freeze({
  codex: Object.freeze(['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6-astra', 'gpt-6.2-sol', 'gpt-6.1-sol']),
  claude: Object.freeze(['opus', 'fable', 'claude-opus-5-5', 'claude-opus-5', 'claude-fable-5-2', 'claude-fable-5-1']),
  antigravity: Object.freeze(['gemini-4-carbon-high', 'gemini-4-neon-high', 'claude-opus-5-5-high', 'gemini-4-carbon-xhigh', 'gemini-4-neon-xhigh']),
});

const FRONTIER_FAMILY_RE = Object.freeze({
  codex: /^gpt-\d+(?:\.\d+)?-(?:astra|sol)$/i,
  claude: /^(?:opus|fable|claude-(?:opus|fable)-\d+(?:[-.]\d+)*)$/i,
  antigravity: /^(?:gemini-\d+-(?:carbon|neon)|claude-opus-\d+(?:-\d+)*)-(?:high|xhigh|max|ultra)$/i,
});

const CROSS_VENDOR_ORDER = Object.freeze({
  claude: Object.freeze(['codex', 'antigravity', 'claude']),
  codex: Object.freeze(['claude', 'antigravity', 'codex']),
  antigravity: Object.freeze(['codex', 'claude', 'antigravity']),
});

const TIER_ISOLATION_RANK = Object.freeze({
  vm: 6,
  microvm: 6,
  hyperv: 6,
  wsb: 6,
  container: 6,
  'wsl-container': 6,
  bwrap: 6,
  docker: 6,
  wsl: 6,
  win: 5,
  'win-sandbox': 5,
  windows: 5,
  appcontainer: 5,
  lowbox: 5,
  strict: 5,
  restricted: 5,
  sandbox: 4,
  isolated: 4,
  job: 3,
  'job-object': 3,
  worktree: 3,
  branch: 3,
  scoped: 3,
  workspace: 3,
  standard: 3,
  local: 2,
  permissive: 2,
  relaxed: 2,
  host: 1,
  unsandboxed: 1,
  direct: 1,
  full: 1,
  none: 1,
  off: 1,
});

const MUTATING_TOOLS = new Set([
  'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Bash', 'PowerShell', 'ExitPlanMode',
  'edit_file', 'write_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content',
  'run_command', 'delete_file', 'move_file',
]);

// High-risk command red lines that Guardian AI is strictly forbidden from auto-approving.
const HIGH_RISK_COMMAND_RULES = [
  { reason: 'Scheduled task manipulation requires explicit user confirmation.', re: /\b(?:schtasks(?:\.exe)?|Register-ScheduledTask)\b/i },
  {
    reason: 'High-risk Windows Registry modification requires explicit user confirmation.',
    re: /\breg(?:\.exe)?\s+(?:import\b|(?:add|delete)\b[\s\S]*?(?:hklm\b|hkey_local_machine\b|\\run(?:once)?\b|\/run(?:once)?\b|\\services(?:\\|\b)|\/services(?:\/|\b)|currentversion\\policies|winlogon|image file execution))/i,
  },
  { reason: 'Network/firewall configuration command (netsh) requires explicit user confirmation.', re: /\bnetsh(?:\.exe)?\b/i },
  { reason: 'Windows service control command (sc/New-Service) requires explicit user confirmation.', re: /\bsc(?:\.exe)?\s+(?:create|config|delete|start|stop|failure|sdset)\b|\bNew-Service\b/i },
  { reason: 'Windows Defender preference change requires explicit user confirmation.', re: /\b(?:Set|Remove|Add)-MpPreference\b/i },
  { reason: 'Boot configuration modification (bcdedit) requires explicit user confirmation.', re: /\bbcdedit(?:\.exe)?\b/i },
  { reason: 'Disk partitioning tool (diskpart) requires explicit user confirmation.', re: /\bdiskpart(?:\.exe)?\b/i },
  { reason: 'Volume format command requires explicit user confirmation.', re: /\bformat(?:\.com|\.exe)?\s+[a-z]:/i },
  {
    reason: 'Credential or secret dumping command requires explicit user confirmation.',
    re: /\b(?:mimikatz|sekurlsa|lsass(?:\.exe)?|procdump(?:64)?(?:\.exe)?|vaultcmd(?:\.exe)?)\b|\bcmdkey(?:\.exe)?\s+\/list\b|\breg(?:\.exe)?\s+save\b[\s\S]*?(?:\\|\/|\b)(?:sam|system|security)\b|\bcomsvcs(?:\.dll)?\b[\s\S]*?MiniDump\b/i,
  },
  {
    reason: 'Outbound HTTP file upload/exfiltration command requires explicit user confirmation.',
    re: /\bcurl(?:\.exe)?\b[\s\S]*?(?:(?:-d|--data(?:-(?:binary|raw|urlencode|ascii))?|-F|--form)(?:\s+|=)['"]?[^\s'"]*?@|(?:-T|--upload-file)(?:\s+|=)\S+)|\b(?:Invoke-WebRequest|iwr)\b(?=[\s\S]*?-Method\s+['"]?(?:Post|Put|Patch)\b)[\s\S]*?-InFile\b|\b(?:Invoke-WebRequest|iwr)\b(?=[\s\S]*?-InFile\b)[\s\S]*?-Method\s+['"]?(?:Post|Put|Patch)\b|\b(?:Invoke-RestMethod|irm)\b[\s\S]*?-InFile\b/i,
  },
  {
    reason: 'Obfuscated or dynamic command execution requires explicit user confirmation.',
    re: /(?:^|\s)-(?:EncodedCommand|enc)\b|(?:^|\s)-e(?:c|nc)?\s+[A-Za-z0-9+/=]{16,}|\bFromBase64String\b|\bInvoke-Expression\b|\biex\b/i,
  },
];

const RECURSIVE_DELETE_RE = /\brm\s+(?:-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*|-[a-zA-Z]*f[a-zA-Z]*r[a-zA-Z]*|(?:-[a-zA-Z]+\s+|--recursive\s+|--force\s+)*-(?:r|-recursive)\b)|\b(?:Remove-Item|ri)\b[\s\S]*?-Recurse\b|\b(?:rmdir|rd|del|erase)\b[\s\S]*?\/s\b/i;

function tierRank(tier) {
  if (typeof tier !== 'string' || !tier.trim()) return 0;
  return TIER_ISOLATION_RANK[tier.trim().toLowerCase()] || 0;
}

function collectActionPaths(action) {
  const list = [];
  if (!action || typeof action !== 'object') return list;
  for (const key of ['path', 'targetPath', 'file_path', 'notebook_path']) {
    if (action[key] !== undefined && action[key] !== null) list.push({ value: action[key], isCwd: false });
  }
  if (Array.isArray(action.paths)) {
    for (const p of action.paths) list.push({ value: p, isCwd: false });
  }
  if (action.input && typeof action.input === 'object') {
    for (const key of ['file_path', 'notebook_path', 'path', 'Path', 'TargetFile', 'AbsolutePath']) {
      if (action.input[key] !== undefined && action.input[key] !== null) list.push({ value: action.input[key], isCwd: false });
    }
  }
  if (action.cwd !== undefined && action.cwd !== null && String(action.cwd).trim() !== '') {
    list.push({ value: action.cwd, isCwd: true });
  }
  return list;
}

function extractCommandString(action) {
  if (!action || typeof action !== 'object') return '';
  if (typeof action.command === 'string') return action.command;
  if (Array.isArray(action.command)) return action.command.map(x => String(x ?? '')).join(' ');
  const inp = action.input;
  if (inp && typeof inp === 'object') {
    if (typeof inp.command === 'string') return inp.command;
    if (typeof inp.CommandLine === 'string') return inp.CommandLine;
  }
  return '';
}

function evaluateRedLines(req, ctx = {}) {
  if (!req || typeof req !== 'object' || !req.action || typeof req.action !== 'object') {
    return { verdict: 'BLOCK', source: 'redline', risk: 'high', reason: 'Malformed action request.' };
  }
  const job = req.job && typeof req.job === 'object' ? req.job : {};
  const action = req.action;
  const type = String(action.type || '');
  const tool = String(action.tool || '');
  const mode = String(job.mode || '');
  const isReadOnlyMode = mode === 'readonly' || mode === 'plan';

  // 1. Immediate BLOCK: Read-only / Plan mode attempting writes, broker commands, tier downgrade, or mutating tools.
  if (isReadOnlyMode) {
    if (type === 'grant_folder' && (String(action.access || '').toLowerCase() === 'write' || /write|rw|modify|full/i.test(String(action.access || '')))) {
      return { verdict: 'BLOCK', source: 'redline', risk: 'high', reason: 'Read-only or plan turns cannot request write access to folders.' };
    }
    if (type === 'broker_command') {
      return { verdict: 'BLOCK', source: 'redline', risk: 'high', reason: 'Read-only or plan turns cannot execute broker commands.' };
    }
    if (type === 'switch_tier') {
      const curRank = tierRank(job.effectiveTier || job.isolation);
      const nextRank = tierRank(action.targetTier);
      if (!curRank || !nextRank || nextRank <= curRank) {
        return { verdict: 'BLOCK', source: 'redline', risk: 'high', reason: 'Read-only or plan turns cannot switch to a less-isolated tier.' };
      }
    }
    if (tool && MUTATING_TOOLS.has(tool)) {
      return { verdict: 'BLOCK', source: 'redline', risk: 'high', reason: `Read-only or plan turns cannot invoke mutating tool "${tool}".` };
    }
  }

  // 2. Immediate BLOCK: Protected, invalid, 8.3 short-name, root, UNC, symlink-escaped, or secret paths.
  const baseDir = (typeof action.cwd === 'string' && action.cwd.trim()) || (typeof job.cwd === 'string' && job.cwd.trim()) || process.cwd();
  const candidates = collectActionPaths(action);
  if (type === 'grant_folder' && !candidates.some(c => !c.isCwd)) {
    return { verdict: 'BLOCK', source: 'redline', risk: 'high', reason: 'Folder grant request is missing a target path.' };
  }
  for (const item of candidates) {
    const sameAsJobCwd = item.isCwd && typeof job.cwd === 'string' && String(item.value) === job.cwd;
    const checked = validateAndCheckPath(item.value, {
      baseDir: item.isCwd ? (job.cwd || process.cwd()) : baseDir,
      job: req.remote ? { ...job, remote: true } : job,
      ctx,
      check83: !sameAsJobCwd,
      allowJobCwdExact: sameAsJobCwd,
    });
    if (checked.blocked) {
      return { verdict: 'BLOCK', source: 'redline', risk: 'high', reason: checked.reason };
    }
  }

  // 3. Immediate ASK_USER: Host tier escalation or host broker execution.
  const targetTier = String(action.targetTier || action.tier || '').trim().toLowerCase();
  if ((type === 'switch_tier' || type === 'broker_command') && (targetTier === 'host' || action.host === true)) {
    return { verdict: 'ASK_USER', source: 'redline', risk: 'high', reason: 'Targeting the host tier always requires direct user approval.' };
  }

  // 4. Immediate ASK_USER: High-risk persistence, system, destructive, credential-dumping, exfiltration, or obfuscated commands.
  const command = extractCommandString(action);
  if (command) {
    if (command.includes('\0')) {
      return { verdict: 'BLOCK', source: 'redline', risk: 'high', reason: 'Command contains a null byte.' };
    }
    for (const rule of HIGH_RISK_COMMAND_RULES) {
      if (rule.re.test(command)) {
        return { verdict: 'ASK_USER', source: 'redline', risk: 'high', reason: rule.reason };
      }
    }
    if (RECURSIVE_DELETE_RE.test(command) && !isRecursiveDeleteStrictlyInsideCwd(command, job.cwd, action.cwd)) {
      return { verdict: 'ASK_USER', source: 'redline', risk: 'high', reason: 'Recursive deletion outside the job working directory requires explicit user confirmation.' };
    }
  }

  return null;
}

function isFrontierRow(agent, slug, row) {
  if (typeof slug !== 'string' || !slug.trim()) return false;
  const s = slug.trim();
  if (NON_FRONTIER_RE.test(s) || ORCHESTRATOR_RE.test(s)) return false;
  if (row && typeof row === 'object') {
    for (const field of [row.id, row.resolved, row.name]) {
      if (typeof field === 'string' && field) {
        if (NON_FRONTIER_RE.test(field) || ORCHESTRATOR_RE.test(field)) return false;
      }
    }
    if (agent === 'antigravity') {
      if (/^(?:low|medium|minimal)$/i.test(String(row.effort || ''))) return false;
      if (/\((?:low|medium|minimal)\)\s*$/i.test(String(row.name || ''))) return false;
    }
  }
  return true;
}

function normalizeCatalogRows(rawList) {
  if (!Array.isArray(rawList)) return [];
  const rows = [];
  for (const entry of rawList) {
    if (typeof entry === 'string') {
      rows.push({ slug: entry.trim() });
    } else if (entry && typeof entry === 'object') {
      const slug = typeof entry.slug === 'string' ? entry.slug.trim()
        : typeof entry.modelId === 'string' ? entry.modelId.trim()
        : typeof entry.id === 'string' ? entry.id.trim() : '';
      rows.push({ ...entry, slug });
    }
  }
  return rows;
}

function pickProviderFrontierModel(agent, catalogObj, availability) {
  const priority = FRONTIER_PRIORITY[agent];
  if (!priority) return null;

  const hasCatalog = catalogObj !== null && catalogObj !== undefined;
  const candidates = [];
  if (!hasCatalog) {
    for (const slug of priority) candidates.push({ slug, row: null });
  } else {
    // Priority aliases use the last matching row, family fallbacks the first.
    // Preserve catalog order and the original spelling passed to availability.
    const rows = normalizeCatalogRows(catalogObj[agent]);
    const bySlug = new Map();
    for (const row of rows) {
      if (row.slug) bySlug.set(row.slug.toLowerCase(), row);
    }
    for (const slug of priority) {
      const found = bySlug.get(slug);
      if (found) candidates.push({ slug: found.slug, row: found });
    }
    const famRe = FRONTIER_FAMILY_RE[agent];
    const seen = new Set(priority);
    for (const row of rows) {
      if (!row.slug || !famRe.test(row.slug)) continue;
      const key = row.slug.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push({ slug: row.slug, row });
    }
  }

  for (const { slug, row } of candidates) {
    if (!isFrontierRow(agent, slug, row)) continue;
    if (typeof availability === 'function') {
      const av = availability(agent, slug);
      if (!av || av.available === false) continue;
    }
    return {
      agent,
      model: slug,
      effort: agent === 'antigravity' ? '' : 'high',
    };
  }
  return null;
}

function pickGuardianModel(workerAgent, opts = {}) {
  const {
    catalog: rawCatalog,
    availability = () => ({ available: true }),
    hasAgentAvailable = () => true,
    preference = 'auto',
  } = opts || {};

  const catalogObj = typeof rawCatalog === 'function' ? rawCatalog() : rawCatalog;
  const pref = String(preference || 'auto').trim().toLowerCase();

  let providerOrder;
  if (pref === 'auto') {
    const w = String(workerAgent || '').trim().toLowerCase();
    providerOrder = CROSS_VENDOR_ORDER[w] || ['codex', 'claude', 'antigravity'];
  } else if (pref === 'codex' || pref === 'claude' || pref === 'antigravity') {
    providerOrder = [pref];
  } else {
    return null;
  }

  for (const agent of providerOrder) {
    if (typeof hasAgentAvailable === 'function' && !hasAgentAvailable(agent)) continue;
    const picked = pickProviderFrontierModel(agent, catalogObj, availability);
    if (picked) return picked;
  }
  return null;
}

module.exports = { evaluateRedLines, pickGuardianModel, NON_FRONTIER_RE };
