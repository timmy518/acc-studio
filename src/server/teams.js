'use strict';
// Team member jobs, parallel and sequential runs, and result merging.
// Current server state and queue/lifecycle operations are supplied by the caller.
const fs = require('fs');
const { CONTEXT_END } = require('./prompts');
const { TIER_RANK, asIsolation } = require('./sandbox-runtime');

function stricterTier(a, b) {
  const va = a && Object.hasOwn(TIER_RANK, a) ? a : null;
  const vb = b && Object.hasOwn(TIER_RANK, b) ? b : null;
  if (!va) return vb;
  if (!vb) return va;
  return TIER_RANK[va] >= TIER_RANK[vb] ? va : vb;
}

function createTeams({
  getSessions, getJobs, getQueues, nextJobId, T, byLang, NAME, AGENTS,
  findConversation, lastAgentOf, lastChoiceFor, defaultCwd, attachToConversation,
  broadcast, enqueue, later, finishJob,
}) {
  // ---------- teams: several conversations (each with a role) work one task, all at once or as a pipeline; optionally one of them merges the answers ----------
  const teamRuns = new Map();
  const roleNameOf = m => (m.role && m.role.name) || (getSessions().roles[m.root] && getSessions().roles[m.root].name) || '';
  function runIsolation(run) {
    return asIsolation(run.isolation || getSessions?.()?.settings?.defaults?.isolation || 'auto');
  }
  function runMinTier(run, isolation) {
    return stricterTier(run.minTier, ['win', 'container'].includes(isolation) ? isolation : null);
  }
  function teamMemberJob(run, m, text, prevQuote) {
    const conv = findConversation(m.root); if (!conv) return null;
    const head = prevQuote ? `${byLang('--- 앞 단계의 결과 ---', '--- Result of the previous step ---')}\n${String(prevQuote).slice(0, 8000)}\n${byLang('--- 끝 ---', '--- End ---')}\n${CONTEXT_END}\n` : '';
    const roleName = roleNameOf(m);
    const agent = AGENTS.includes(m.agent) ? m.agent : lastAgentOf(m.root, conv); const lc = lastChoiceFor(m.root, agent);
    const isolation = runIsolation(run);
    const minTier = runMinTier(run, isolation);
    const job = { id: nextJobId(), agent, text: `${head}${byLang(`[팀 작업${roleName ? ' · 역할: ' + roleName : ''}]`, `[Team task${roleName ? ' · role: ' + roleName : ''}]`)} ${text}`,
      cwd: conv.cwd && fs.existsSync(conv.cwd) ? conv.cwd : defaultCwd(), mode: run.mode,
      isolation, ...(minTier ? { minTier } : {}), ...(run.lastJobId ? { parentJobId: run.lastJobId } : {}),
      model: m.model || lc.model, effort: m.effort || lc.effort, attachments: [], resumeId: null, fork: false, status: 'new', createdAt: new Date().toISOString(), kind: 'team', teamRun: run.id, teamMember: m.root };
    if (m.role && (m.role.name || m.role.prompt)) job.roleOverride = m.role;
    attachToConversation(job, m.root, false);
    return job;
  }
  function teamTotal(run) { return run.members.length + (run.merge ? 1 : 0); }
  function startTeamRun(run) {
    run.isolation = runIsolation(run);
    run.minTier = runMinTier(run, run.isolation);
    teamRuns.set(run.id, run); run.status = 'running'; run.results = []; run.k = 0; run.startedAt = new Date().toISOString();
    broadcast('team.progress', { id: run.id, name: run.name, k: 0, total: teamTotal(run), flow: run.flow });
    if (run.flow === 'pipeline') return teamPipelineStep(run, null);
    let pending = 0;
    for (const m of run.members) {
      const job = teamMemberJob(run, m, run.task, null); if (!job) { run.results.push({ root: m.root, role: roleNameOf(m), ok: false, error: T('대화를 찾지 못함') }); continue; }
      pending++;
      job.onDone = j => {
        run.minTier = stricterTier(run.minTier, stricterTier(j.effectiveTier, j.minTier));
        run.lastJobId = j.id;
        run.results.push({ root: m.root, role: roleNameOf(m), ok: j.ok, text: j.text_out || '', error: j.error || null }); run.k++;
        broadcast('team.progress', { id: run.id, name: run.name, k: run.k, total: teamTotal(run), member: m.root, ok: j.ok });
        if (--pending === 0) teamMerge(run);
      };
      enqueue(job);
    }
    if (!pending) finishTeam(run, T('팀원 대화를 찾지 못했습니다'));
  }
  function teamPipelineStep(run, prev) {
    if (run.cancelled) return finishTeam(run, T('중단했습니다'));
    const i = run.k; if (i >= run.members.length) return teamMerge(run);
    const m = run.members[i];
    const job = teamMemberJob(run, m, run.task + (prev ? '\n(앞 단계의 결과를 이어받아 네 역할의 몫을 하라.)' : ''), prev);
    if (!job) { run.results.push({ root: m.root, role: roleNameOf(m), ok: false, error: T('대화를 찾지 못함') }); run.k++; return teamPipelineStep(run, prev); }
    job.onDone = j => {
      run.minTier = stricterTier(run.minTier, stricterTier(j.effectiveTier, j.minTier));
      run.lastJobId = j.id;
      run.results.push({ root: m.root, role: roleNameOf(m), ok: j.ok, text: j.text_out || '', error: j.error || null }); run.k++;
      broadcast('team.progress', { id: run.id, name: run.name, k: run.k, total: teamTotal(run), member: m.root, ok: j.ok });
      if (!j.ok) return finishTeam(run, T('오류로 멈췄습니다: {0}', j.error || ''));
      if (run.cancelled) return finishTeam(run, T('중단했습니다')); // stopped while this step was winding down: there is no next step to wait for
      run.unhold = later(1500, T('팀 작업이 진행 중입니다(다음 단계를 기다리는 중). 끝나거나 중단한 뒤 다시 시작하세요'), () => teamPipelineStep(run, `[${roleNameOf(m) || NAME[j.agent]}]\n${j.text_out || ''}`));
    };
    enqueue(job);
  }
  function teamMerge(run) {
    if (run.cancelled) return finishTeam(run, T('중단했습니다'));
    if (!run.merge) return finishTeam(run, T('모든 팀원이 답했습니다'));
    const mergeRoot = run.mergeRoot || run.members[0].root; const conv = findConversation(mergeRoot); if (!conv) return finishTeam(run, T('정리 담당 대화를 찾지 못했습니다'));
    const quote = run.results.map(r => `[${r.role || String(r.root).slice(0, 8)}${r.ok ? '' : byLang(' · 실패', ' · failed')}]\n${String(r.text || r.error || '').slice(0, 4000)}`).join('\n\n');
    const isolation = runIsolation(run);
    const minTier = runMinTier(run, isolation);
    const job = { id: nextJobId(), agent: lastAgentOf(mergeRoot, conv), text: `${byLang('--- 팀원들의 답 ---', '--- The team members\' answers ---')}\n${quote.slice(0, 12000)}\n${byLang('--- 끝 ---', '--- End ---')}\n${CONTEXT_END}\n` + byLang(`[팀 정리] 원래 작업: ${run.task.slice(0, 1000)}\n위 팀원들의 답을 종합해 결론, 서로 어긋나는 점, 남은 일을 정리하라.`, `[Team summary] Original task: ${run.task.slice(0, 1000)}\nBring the team members' answers above together: the conclusion, where they disagree, and what is left to do.`),
      cwd: conv.cwd && fs.existsSync(conv.cwd) ? conv.cwd : defaultCwd(), mode: run.mode,
      isolation, ...(minTier ? { minTier } : {}), ...(run.lastJobId ? { parentJobId: run.lastJobId } : {}),
      model: (run.members.find(m => m.root === mergeRoot) || {}).model || '', effort: (run.members.find(m => m.root === mergeRoot) || {}).effort || '', attachments: [], resumeId: null, fork: false, status: 'new', createdAt: new Date().toISOString(), kind: 'team', teamRun: run.id, teamMember: mergeRoot, teamMerge: true };
    attachToConversation(job, mergeRoot, false);
    job.onDone = j => { run.summary = { root: mergeRoot, ok: j.ok, text: j.text_out || j.error || '' }; run.k++; finishTeam(run, j.ok ? T('정리까지 끝났습니다') : T('정리 단계가 실패했습니다')); };
    enqueue(job);
  }
  function finishTeam(run, why) {
    if (run.unhold) run.unhold();
    if (run.status === 'done') return;
    run.status = 'done'; run.why = why; run.finishedAt = new Date().toISOString();
    broadcast('team.done', { id: run.id, name: run.name, why, results: run.results.map(r => ({ root: r.root, role: r.role, ok: r.ok, head: String(r.text || r.error || '').slice(0, 240) })), summary: run.summary ? { root: run.summary.root, head: String(run.summary.text).slice(0, 600) } : null });
    setTimeout(() => teamRuns.delete(run.id), 30 * 60 * 1000);
  }
  function stopTeam(id) {
    const run = teamRuns.get(id); if (!run) return false;
    run.cancelled = true;
    for (const j of getJobs().values()) if (j.teamRun === id && j.status !== 'done') { j.stopped = true; try { if (j.child) j.child.kill(); } catch (e) { /* ignore */ } if (j.status === 'queued') { getQueues()[j.agent] = getQueues()[j.agent].filter(x => x !== j); finishJob(j, { ok: false, error: T('팀 작업 중단') }); } }
    finishTeam(run, T('중단했습니다'));
    return true;
  }

  return { teamRuns, roleNameOf, teamMemberJob, teamTotal, startTeamRun, teamPipelineStep, teamMerge, finishTeam, stopTeam };
}

module.exports = { createTeams };
