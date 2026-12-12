'use strict';
// Connect running turns and the turn store to the context readings shown for a conversation.
// context-usage owns window measurements, estimates and the live and last-known readings.
const fs = require('node:fs');
const { createContextUsage, agyEstimate, AGENTS } = require('./context-usage');

function createContextMonitor({
  file, jobs, jobRoot, turnCtx, contextResetLimit, findConversation, broadcast,
  CLAUDE_BIN, isRestarting, helperDir, spawnModel, cleanChildEnv, recordUsage, claudeUsage,
}) {
  const ctxUsage = createContextUsage({ file });

  // Store every reading but ask the page to refresh at most once per turn every 1.5 seconds.
  function ctxLive(job, used, window) {
    if (!ctxUsage.noteLive(job, used, window)) return;
    const t = Date.now();
    if (t - (job.ctxSentAt || 0) < 1500) return;
    job.ctxSentAt = t;
    broadcast('ctx.usage', { root: jobRoot(job) || null, agent: job.agent, jobId: job.id });
  }

  function ctxCodex(job, c) {
    if (c.window) ctxUsage.noteWindow('codex', job.modelSeen || job.model, c.window, 'app-server');
    ctxLive(job, c.used, c.window);
  }

  // Run before the turn is stored so the next session check sees Antigravity's estimate.
  function ctxFinish(job, usage) {
    if (job.agent === 'antigravity' && !job.ctxTokens && usage) {
      const tools = (job.steps || []).filter(s => s.kind === 'tool').length;
      job.ctxTokens = agyEstimate(usage, tools) || 0;
    }
    ctxUsage.endLive(job, job.ctxTokens || (usage && usage.ctx) || 0);
    const model = job.modelSeen || (usage && usage.model) || '';
    if (job.agent === 'claude' && ctxUsage.needProbe(model)) setTimeout(() => claudeCtxProbe(model), 1000);
  }

  // A request from the page may have filled the window while a delayed probe was waiting.
  function claudeCtxProbe(model) {
    if (isRestarting() || !fs.existsSync(CLAUDE_BIN) || !ctxUsage.needProbe(model)) return;
    const t0 = Date.now(), cwd = helperDir();
    const spawn = args => spawnModel(CLAUDE_BIN, args, {
      cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: cleanChildEnv({ AGENTS_HANDOFF_SKIP: '1' }),
    });
    const onPaid = result => recordUsage({
      agent: 'claude', model, effort: '', kind: 'limits', startedAt: new Date(t0).toISOString(),
      finishedAt: new Date().toISOString(), ok: !result.is_error, sessionId: result.session_id || null, cwd,
    }, claudeUsage({ model }, result));
    ctxUsage.probeClaude(model, spawn, onPaid).then(w => {
      if (w) broadcast('ctx.usage', { root: null });
    });
  }

  // GET /api/context-usage uses the session the next turn would resume, unless a job is running.
  function ctxView(root) {
    const reset = turnCtx ? contextResetLimit() : 0;
    const conv = root ? findConversation(root) : null;
    const models = AGENTS.map(agent => {
      let session = conv && conv.latest ? conv.latest[agent] || null : null;
      let live = null, running = false;
      if (root) {
        for (const job of jobs.values()) {
          if (job.agent !== agent || job.status !== 'running' || jobRoot(job) !== root) continue;
          running = true;
          live = ctxUsage.liveOf(job) || live;
          if (job.sessionId) session = job.sessionId;
        }
      }
      if (live) return ctxUsage.entry(agent, { session, model: live.model, used: live.used, window: live.window, at: live.at, running });
      if (!session) return ctxUsage.entry(agent, { running });
      let info;
      try { info = turnCtx && turnCtx.lastCtxInfo(agent, session); } catch { /* fall back to memory */ }
      if (!info) info = ctxUsage.lastMem(agent, session);
      const model = (info && info.model) || '';
      if (agent === 'claude' && ctxUsage.needProbe(model)) claudeCtxProbe(model);
      return ctxUsage.entry(agent, { session, model, used: info ? info.tokens : 0, at: info ? info.at : null, running });
    });
    return { root: root || null, resetTokens: reset, models };
  }

  return { ctxLive, ctxCodex, ctxFinish, ctxView };
}

module.exports = { createContextMonitor };
