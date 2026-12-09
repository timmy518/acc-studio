'use strict';
// How full each model's context is in a conversation, per company, the way Claude Code's /context puts it:
// "{percent}% used ({used} of {window} tokens)", percent = used ÷ the model's context window.
//
// used: the context the latest model call of that session carried. It is the very number maybeStartFresh compares with the
//   new-session threshold (turn-context's tc_turns.ctx_tokens, read by lastCtxInfo), and while a turn runs the value its stream
//   reports: Claude's usage per model call (input + cache read + cache write), Codex's thread/tokenUsage/updated (last.totalTokens,
//   as the Codex app counts it: min(totalTokens, modelContextWindow) ÷ modelContextWindow). Antigravity only reports what a turn
//   used in all, so its value is an estimate (see agyEstimate).
// window: Claude from `claude -p /context --model <id>` run without a session (no model call: num_turns 0, cost 0, about 2 s),
//   Codex from the same notification (modelContextWindow), Antigravity never: a table of known models, marked as an estimate.
//   Measured windows are kept in state/context-windows.json. Where nothing was measured the table stands in, marked as an estimate.
// The /context run is rare: once per Claude model, a failure tried again after 30 minutes. Should a run ever show that a model
// was called (turns or tokens in its result), runs are held to once a day from then on (the user's rule: no paid checks).
const fs = require('fs');

// known windows, used only where none was measured (always shown as an estimate)
const TABLE = {
  claude: [[/opus-5-5/, 1000000]],
  codex: [[/^gpt-6\.2-astra/, 258400]],
  antigravity: [[/^gemini/, 1048576], [/claude/, 200000], [/gpt-oss/, 131072]]
};
const DEFAULT = { claude: 200000, codex: 258400, antigravity: 1048576 };
const PROBE_RETRY = 30 * 60000, PROBE_PAID = 24 * 3600000;
const AGENTS = ['claude', 'codex', 'antigravity'];

// Antigravity's turn: input and cache reads of all its model calls together. Context grows call by call, so the last call carried
// at least the average; the estimate is that average, calls = the turn's tool calls + 1 (one more call writes the answer).
function agyEstimate(usage, toolCalls) {
  const u = usage || {};
  const all = (Number(u.input) || 0) + (Number(u.cached) || 0) + (Number(u.cache_write) || 0);
  if (!all) return 0;
  return Math.round(all / Math.max(1, (Number(toolCalls) || 0) + 1));
}

function createContextUsage({ file, now = () => Date.now() } = {}) {
  let s = {}; try { s = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch (e) { /* first run */ }
  const obj = x => (x && typeof x === 'object' && !Array.isArray(x) ? x : {});
  const st = { windows: { claude: obj(s.windows && s.windows.claude), codex: obj(s.windows && s.windows.codex) }, paidAt: Number(s.paidAt) || 0 };
  const failed = {}, live = new Map(), last = new Map();
  let probing = false, lastProbeAt = 0;
  function save() {
    if (!file) return;
    try { const tmp = file + '.tmp-' + process.pid; fs.writeFileSync(tmp, JSON.stringify({ windows: st.windows, paidAt: st.paidAt }, null, 1)); fs.renameSync(tmp, file); } catch (e) { /* memory only */ }
  }
  function windowOf(agent, model) {
    const m = String(model || ''), hit = st.windows[agent] && st.windows[agent][m];
    if (hit && hit.window > 0) return { window: hit.window, estimated: false, source: hit.source || '' };
    for (const [re, n] of TABLE[agent] || []) if (re.test(m)) return { window: n, estimated: true, source: 'table' };
    return { window: DEFAULT[agent] || 0, estimated: true, source: 'table' };
  }
  function noteWindow(agent, model, window, source) {
    const n = Math.round(Number(window)); const m = String(model || '');
    if (!m || !(n > 0) || !st.windows[agent]) return false;
    const cur = st.windows[agent][m]; if (cur && cur.window === n) return false;
    st.windows[agent][m] = { window: n, at: new Date(now()).toISOString(), source: source || '' }; save(); return true;
  }
  // a running turn's latest value (job: { id, agent, sessionId, modelSeen, model })
  function noteLive(job, used, window) {
    const n = Math.round(Number(used) || 0); if (!job || !(n > 0)) return false;
    const prev = live.get(job.id);
    live.set(job.id, { used: n, window: Math.round(Number(window) || 0) || (prev && prev.window) || 0, model: job.modelSeen || job.model || '', at: new Date(now()).toISOString() });
    return !prev || prev.used !== n;
  }
  function liveOf(job) { return (job && live.get(job.id)) || null; }
  // the turn ended: its value stays in memory as the session's latest (used where the turn store is not available)
  function endLive(job, used) {
    const lv = live.get(job.id); live.delete(job.id);
    const n = Math.round(Number(used) || 0) || (lv && lv.used) || 0;
    if (n && job.sessionId) { last.set(job.agent + '|' + job.sessionId, { tokens: n, at: new Date(now()).toISOString(), model: job.modelSeen || job.model || '' }); if (last.size > 2000) last.delete(last.keys().next().value); }
  }
  function lastMem(agent, session) { return last.get(agent + '|' + session) || null; }
  // one model of a conversation: { agent, session, model, used, window, percent, estimated, windowSource, at, running }; used null = no value yet
  function entry(agent, { session = null, model = '', used = 0, window = 0, at = null, running = false } = {}) {
    const w = window > 0 ? { window, estimated: false, source: agent === 'codex' ? 'app-server' : 'stream' } : windowOf(agent, model);
    const est = agent === 'antigravity' || w.estimated;
    if (!(used > 0)) return { agent, session, model: model || null, used: null, window: session ? w.window : null, percent: null, estimated: est, windowSource: w.source, at: null, running };
    const u = Math.min(used, w.window || used);
    return { agent, session, model: model || null, used: u, window: w.window, percent: w.window ? Math.round(u / w.window * 100) : null, estimated: est, windowSource: w.source, at, running };
  }
  function needProbe(model) {
    const m = String(model || '');
    if (!/^claude-/.test(m) || probing || (st.windows.claude[m] && st.windows.claude[m].window > 0) || (failed[m] || 0) > now()) return false;
    if (st.paidAt && now() - Math.max(st.paidAt, lastProbeAt) < PROBE_PAID) return false;
    return true;
  }
  // `claude -p /context --model <id>` without a session; spawn(args) gives the child process. Resolves with the window or 0.
  function probeClaude(model, spawn, onPaid) {
    if (!needProbe(model)) return Promise.resolve(0);
    probing = true; lastProbeAt = now();
    return new Promise(resolve => {
      const args = ['-p', '/context', '--model', String(model), '--max-turns', '1', '--no-session-persistence', '--strict-mcp-config', '--output-format', 'stream-json', '--verbose'];
      let child, buf = '', win = 0, seen = '', result = null, over = false;
      const onLine = line => {
        let o; try { o = JSON.parse(line); } catch (e) { return; }
        const cu = o.context_usage; if (cu && Number(cu.raw_max_tokens) > 0) { win = Number(cu.raw_max_tokens); seen = String(cu.model || ''); }
        if (o.type === 'result') result = o;
      };
      const finish = () => {
        if (over) return; over = true; clearTimeout(timer); if (buf.trim()) onLine(buf.trim()); probing = false;
        const u = (result && result.usage) || {};
        const paid = result && ((Number(result.num_turns) || 0) || (Number(result.total_cost_usd) || 0) || (Number(u.input_tokens) || 0) || (Number(u.output_tokens) || 0) || (Number(u.cache_read_input_tokens) || 0) || (Number(u.cache_creation_input_tokens) || 0));
        if (paid) { st.paidAt = now(); save(); if (onPaid) { try { onPaid(result); } catch (e) { /* recorded elsewhere */ } } }
        if (!win && result && typeof result.result === 'string') { // the text says it as well: "**Tokens:** 20.2k / 1m (2%)"
          const m = result.result.match(/Tokens:\**\s*[\d.,]+\s*[kKmM]?\s*\/\s*([\d.,]+)\s*([kKmM]?)/);
          if (m) win = Math.round(parseFloat(m[1].replace(/,/g, '')) * ({ k: 1e3, m: 1e6 }[m[2].toLowerCase()] || 1));
        }
        if (win > 0 && (!seen || seen === String(model))) { noteWindow('claude', model, win, '/context'); resolve(win); }
        else { failed[model] = now() + PROBE_RETRY; resolve(0); }
      };
      const timer = setTimeout(() => { try { child && child.kill(); } catch (e) { /* gone */ } }, 60000);
      try { child = spawn(args); } catch (e) { child = null; }
      if (!child) { over = true; clearTimeout(timer); probing = false; failed[model] = now() + PROBE_RETRY; return resolve(0); }
      child.stdout.on('data', d => { buf += d.toString('utf8'); let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (line) onLine(line); } });
      if (child.stderr) child.stderr.on('data', () => {});
      child.on('error', finish); child.on('close', finish);
      try { child.stdin.on('error', () => {}); child.stdin.end(); } catch (e) { /* no stdin */ }
    });
  }
  return { windowOf, noteWindow, noteLive, liveOf, endLive, lastMem, entry, needProbe, probeClaude, state: () => ({ windows: st.windows, paidAt: st.paidAt ? new Date(st.paidAt).toISOString() : null, probing }) };
}

module.exports = { createContextUsage, agyEstimate, AGENTS, TABLE, DEFAULT };
