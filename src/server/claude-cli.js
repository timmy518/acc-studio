'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { MODEL_TOKEN, createCatalogCache, effortNames } = require('./model-choices');
const { num } = require('./usage');

// ---- Claude model names with their versions, and a Claude CLI that keeps itself current ----
// The picker's Claude entries are aliases (fable, opus, …) that each CLI version maps to a model of its own: CLI 2.1.318 ran `fable`
// as Fable 5.1, 2.1.321 and later run Fable 5.2. Which model an alias stands for is read from the CLI: the init line of
// `claude -p /cost --model <alias>` names it (num_turns 0, no tokens, about 6 s; checked on 2.1.318 and 2.1.339), and so does the init
// line of every local Claude turn. Kept per build of the executable (its size and time) in state/claude-models.json.
// A window that only runs `claude -p` never updates the CLI (the interactive CLI updates itself, -p does not), which kept this window
// on 2.1.318 from 2026-11-04 to 2026-12-08. So `claude update` runs at most once a day while nothing else is under way; Claude turns that
// arrive meanwhile wait in the queue (blockedBy 'update') and a restart is refused (holdWork) until it has finished. The update moves
// the running executable aside (claude.exe.old.*) before it puts the new one in place. CLAUDE_AUTO_UPDATE=0 turns the update off.
const CLAUDE_MODELS = [
  { slug: '', name: '기본' },
  { slug: 'fable', name: 'Fable' },
  { slug: 'opus', name: 'Opus' },
  { slug: 'sonnet', name: 'Sonnet' },
  { slug: 'haiku', name: 'Haiku' }
];
const CLAUDE_PROBE_RETRY = 30 * 60000, CLAUDE_UPDATE_EVERY = 24 * 3600000;

// "claude-opus-5-5" → "Opus 5.5", "claude-fable-5-2" → "Fable 5.2", "claude-opus-4-1-20250805" → "Opus 4.1",
// "claude-sonnet-4-5@20250929" → "Sonnet 4.5", "us.anthropic.claude-3-5-sonnet-20241022-v2:0" → "Sonnet 3.5"; '' when no family is named
function claudeModelName(id) {
  const s = String(id || '').toLowerCase().replace(/\[[^\]]*\]$/, '').replace(/^.*?anthropic\./, '').replace(/-v\d+(:\d+)?$/, '');
  const fam = (s.match(/(?:^|[-_.@])(fable|opus|sonnet|haiku)(?=$|[-_.@])/) || [])[1];
  if (!fam) return '';
  const nums = s.split(/[-_.@]/).filter(t => /^\d{1,2}$/.test(t));
  return fam[0].toUpperCase() + fam.slice(1) + (nums.length ? ' ' + nums.join('.') : '');
}

// Only the initialize control message, no user input, session, tools or turn.
// The response also contains account data. Only project model fields out of it.
function claudeCatalog(models) {
  if (!Array.isArray(models)) throw Error('Invalid Claude model list');
  const seen = new Set(), rows = [];
  for (const m of models) {
    if (!m || m.hidden || typeof m.value !== 'string' || !MODEL_TOKEN.test(m.value) || seen.has(m.value)) continue;
    seen.add(m.value);
    const slug = m.value === 'default' ? '' : m.value;
    const id = typeof m.resolvedModel === 'string' && MODEL_TOKEN.test(m.resolvedModel) ? m.resolvedModel : '';
    const levels = m.supportsEffort === false ? [] : effortNames(m.supportedEffortLevels);
    const name = String(m.displayName || id || slug);
    rows.push({ slug, name: slug ? name : '기본', levels, ...(id ? { id } : {}),
      ...(!slug && id ? { resolved: claudeModelName(id) || id } : {}) });
  }
  if (!seen.has('default')) rows.unshift({ slug: '', name: '기본', levels: [] });
  return rows;
}

function queryClaudeModels(bin, { spawnModel, cleanChildEnv, helperDir }) {
  return new Promise((resolve, reject) => {
    const request_id = crypto.randomUUID();
    const child = spawnModel(bin, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json',
      '--verbose', '--no-session-persistence', '--strict-mcp-config', '--tools', '', '--setting-sources', 'user'], {
      cwd: helperDir(), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
      env: cleanChildEnv({ AGENTS_HANDOFF_SKIP: '1' }),
    });
    const lines = require('node:readline').createInterface({ input: child.stdout, crlfDelay: Infinity });
    let done = false;
    const timer = setTimeout(() => end(Error('Claude model list timed out')), 15000);
    function end(error, rows) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      lines.close();
      if (error) { try { child.kill(); } catch {} reject(error); }
      else {
        const grace = setTimeout(() => { try { child.kill(); } catch {} }, 1500);
        grace.unref();
        child.once('exit', () => clearTimeout(grace));
        resolve(rows);
      }
    }
    child.on('error', end);
    child.stdin.on('error', end);
    child.on('close', () => end(Error('Claude model list unavailable')));
    lines.on('line', line => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg?.type !== 'control_response' || msg.response?.request_id !== request_id) return;
      try { end(null, claudeCatalog(msg.response.response?.models)); } catch (e) { end(e); }
    });
    child.stdin.end(JSON.stringify({ type: 'control_request', request_id, request: { subtype: 'initialize' } }) + '\n');
  });
}

function createClaudeCli({
  STATE_DIR, CLAUDE_BIN, spawnModel, cleanChildEnv, helperDir, recordUsage, claudeUsage,
  broadcast, isRestarting, claudeLimitState, busyReason, holdWork, pump, T,
}) {
  const CLAUDE_MODELS_FILE = path.join(STATE_DIR, 'claude-models.json');
  const claudeCli = (() => {
    let s = {};
    try { s = JSON.parse(fs.readFileSync(CLAUDE_MODELS_FILE, 'utf8')) || {}; } catch (e) { /* first run */ }
    return {
      stamp: String(s.stamp || ''),
      version: String(s.version || ''),
      ids: s.ids && typeof s.ids === 'object' ? s.ids : {},
      paidStamp: String(s.paidStamp || ''),
      updateAt: Number(s.updateAt) || 0,
      updated: s.updated || null,
      updateError: String(s.updateError || ''),
      probing: false,
      updating: false,
      failed: {}
    };
  })();

  function saveClaudeCli() {
    try {
      fs.mkdirSync(STATE_DIR, { recursive: true });
      const tmp = CLAUDE_MODELS_FILE + '.tmp-' + crypto.randomUUID().slice(0, 8);
      const { stamp, version, ids, paidStamp, updateAt, updated, updateError } = claudeCli;
      fs.writeFileSync(tmp, JSON.stringify({ stamp, version, ids, paidStamp, updateAt, updated, updateError }, null, 1));
      fs.renameSync(tmp, CLAUDE_MODELS_FILE);
    } catch (e) { /* memory only */ }
  }

  function claudeBinStamp() {
    try {
      const s = fs.statSync(CLAUDE_BIN);
      return s.isFile() ? `${s.size}:${Math.round(s.mtimeMs)}` : '';
    } catch (e) { return ''; }
  }

  // a new build of the CLI may map the aliases differently: what was read for the old one is dropped
  function claudeStampCheck() {
    const stamp = claudeBinStamp();
    if (!stamp || stamp === claudeCli.stamp) return false;
    claudeCli.stamp = stamp;
    claudeCli.ids = {};
    claudeCli.version = '';
    claudeCli.failed = {};
    saveClaudeCli();
    return true;
  }

  // the picker's list: an alias that has been read shows its model ("Opus 5.5"); "기본" keeps its name and carries the model as `resolved`
  const localClaude = createCatalogCache({
    bin: CLAUDE_BIN, query: bin => queryClaudeModels(bin, { spawnModel, cleanChildEnv, helperDir }),
    onChange: () => broadcast('meta.changed', {}),
  });
  function claudeModelList() {
    if (localClaude.known()) return localClaude.current();
    return CLAUDE_MODELS.map(m => {
      const id = claudeCli.ids[m.slug], nm = claudeModelName(id);
      if (!nm) return m;
      return m.slug ? { ...m, name: nm, id } : { ...m, id, resolved: nm };
    });
  }

  function claudeCliState() {
    return {
      version: claudeCli.version,
      probing: claudeCli.probing,
      updating: claudeCli.updating,
      updateAt: claudeCli.updateAt ? new Date(claudeCli.updateAt).toISOString() : null,
      updated: claudeCli.updated,
      updateError: claudeCli.updateError
    };
  }

  // what the init line of a local Claude turn says the alias it was started with stands for
  function claudeNoteModel(job, model, version) {
    const slug = String((job && job.model) || '');
    if (!CLAUDE_MODELS.some(m => m.slug === slug) || !claudeModelName(model)) return;
    const fresh = claudeStampCheck();
    let changed = fresh;
    if (version && claudeCli.version !== String(version)) {
      claudeCli.version = String(version);
      changed = true;
    }
    if (claudeCli.ids[slug] !== String(model)) {
      claudeCli.ids[slug] = String(model);
      changed = true;
    }
    if (changed) {
      saveClaudeCli();
      broadcast('meta.changed', {});
    }
    if (fresh) setTimeout(claudeProbe, 5000); // the other aliases of the new build
  }

  // One alias at a time, each run going on with the next one that has not been read; a failed alias is tried again after 30 minutes.
  function claudeProbe() {
    if (claudeCli.probing || claudeCli.updating || isRestarting() || !fs.existsSync(CLAUDE_BIN)) return;
    claudeStampCheck();
    const stamp = claudeCli.stamp;
    if (!stamp || claudeCli.paidStamp === stamp) return;
    const slug = CLAUDE_MODELS.map(m => m.slug).find(s => !claudeCli.ids[s] && !(claudeCli.failed[s] > Date.now()));
    if (slug === undefined) return;
    claudeCli.probing = true;
    const t0 = Date.now(), cwd = helperDir();
    const args = [
      '-p', '/cost', '--max-turns', '1', '--no-session-persistence', '--strict-mcp-config',
      '--output-format', 'stream-json', '--verbose'
    ];
    if (slug) args.push('--model', slug);
    let child;
    try {
      child = spawnModel(CLAUDE_BIN, args, {
        cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: cleanChildEnv({ AGENTS_HANDOFF_SKIP: '1' })
      });
    } catch (e) {
      claudeCli.probing = false;
      claudeCli.failed[slug] = Date.now() + CLAUDE_PROBE_RETRY;
      return;
    }
    let buf = '', model = '', version = '', result = null, over = false;
    const onLine = line => {
      let o;
      try { o = JSON.parse(line); } catch (e) { return; }
      if (o.type === 'system' && o.subtype === 'init') {
        model = String(o.model || '');
        version = String(o.claude_code_version || '');
      } else if (o.type === 'result') result = o;
    };
    const timer = setTimeout(() => { try { child.kill(); } catch (e) { /* ignore */ } }, 60000);
    child.stdout.on('data', d => {
      buf += d.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) onLine(line);
      }
    });
    child.stderr.on('data', () => {});
    const finish = () => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      if (buf.trim()) onLine(buf.trim());
      claudeCli.probing = false;
      const u = (result && result.usage) || {};
      // /cost calls no model today; should a future CLI send it to one, what it cost is recorded and this build is not asked again
      if (result && (num(result.num_turns) || num(u.input_tokens) || num(u.output_tokens) ||
          num(u.cache_read_input_tokens) || num(u.cache_creation_input_tokens))) {
        claudeCli.paidStamp = stamp;
        saveClaudeCli();
        recordUsage({
          agent: 'claude',
          model: slug || 'default',
          effort: '',
          kind: 'limits',
          startedAt: new Date(t0).toISOString(),
          finishedAt: new Date().toISOString(),
          ok: !result.is_error,
          sessionId: result.session_id || null,
          cwd
        }, claudeUsage({ model: slug }, result));
      }
      if (claudeBinStamp() !== stamp) {
        setTimeout(claudeProbe, 1000);
        return;
      } // the executable changed while it ran
      if (claudeModelName(model)) {
        claudeCli.ids[slug] = model;
        if (version) claudeCli.version = version;
        saveClaudeCli();
        broadcast('meta.changed', {});
        setTimeout(claudeProbe, 500);
      } else claudeCli.failed[slug] = Date.now() + CLAUDE_PROBE_RETRY;
    };
    child.on('error', finish);
    child.on('close', finish);
    try {
      child.stdin.on('error', () => {});
      child.stdin.end();
    } catch (e) { /* ignore */ }
  }

  function claudeUpdate() {
    if (process.env.CLAUDE_AUTO_UPDATE === '0' || claudeCli.updating || claudeCli.probing ||
        claudeLimitState().busy || isRestarting() || !fs.existsSync(CLAUDE_BIN)) return;
    if (Date.now() - claudeCli.updateAt < CLAUDE_UPDATE_EVERY || busyReason()) return; // once a day, and only while no turn runs or waits
    claudeCli.updating = true;
    claudeCli.updateAt = Date.now();
    saveClaudeCli();
    const release = holdWork(T('Claude CLI를 업데이트하는 중입니다'));
    let child = null, out = '', over = false;
    const timer = setTimeout(() => { try { if (child) child.kill(); } catch (e) { /* ignore */ } }, 10 * 60000);
    const finish = code => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      claudeCli.updating = false;
      release();
      const text = out.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').trim();
      const m = text.match(/updated from (\S+) to (?:version )?(\S+)/i);
      if (m) claudeCli.updated = { from: m[1], to: m[2].replace(/[.,]$/, ''), at: new Date().toISOString() };
      claudeCli.updateError = code === 0 ? '' : (text.split('\n').filter(Boolean).pop() || T`종료 코드 ${code}`).slice(0, 300);
      saveClaudeCli();
      pump();
      if (m) broadcast('meta.changed', {});
      setTimeout(claudeProbe, 1000);
    };
    try {
      child = spawnModel(CLAUDE_BIN, ['update'], {
        cwd: helperDir(),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: cleanChildEnv({ AGENTS_HANDOFF_SKIP: '1' })
      });
    } catch (e) {
      out = T('Claude CLI를 띄우지 못함');
      return finish(-1);
    }
    child.stdout.on('data', d => { out += d.toString('utf8'); });
    child.stderr.on('data', d => { out += d.toString('utf8'); });
    child.on('error', () => {
      out += T('\nClaude CLI를 띄우지 못함');
      finish(-1);
    });
    child.on('close', code => finish(code));
  }

  return {
    localClaude, claudeModelList,
    claudeCliState,
    claudeNoteModel,
    claudeProbe,
    claudeUpdate,
    CLAUDE_PROBE_RETRY,
    getClaudeIds: () => claudeCli.ids,
    isClaudeUpdating: () => claudeCli.updating,
  };
}

module.exports = { claudeCatalog, queryClaudeModels, claudeModelName, createClaudeCli };
