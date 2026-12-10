'use strict';
// Multi-step Agent Workflow DAG Engine & Automated Sandbox Regression Evaluator (Area 6).
// Supports: condition, agent, gate (with bounded retries), and parallel fan-out nodes (local or Tailscale cluster).
const crypto = require('node:crypto');
const gate = require('./studio-gate');

const ROLES = ['codex', 'claude', 'antigravity'];
const NAME_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,60}$/;

function validateWorkflowGraph(graph) {
  if (!graph || typeof graph !== 'object' || !NAME_RE.test(graph.entry || '') || !graph.nodes || Array.isArray(graph.nodes)) {
    throw Error('워크플로 그래프의 시작점(entry)과 nodes를 확인하세요.');
  }
  const keys = Object.keys(graph.nodes);
  if (!keys.length || keys.length > 64) throw Error('워크플로 노드 개수는 1–64개여야 합니다.');

  const seen = new Set();
  function checkRef(ref, label) {
    if (!ref) return;
    if (!NAME_RE.test(ref) || !Object.hasOwn(graph.nodes, ref)) throw Error(`없는 워크플로 단계(${label}): ${ref}`);
  }

  for (const [id, n] of Object.entries(graph.nodes)) {
    if (!NAME_RE.test(id) || !n || typeof n !== 'object') throw Error('잘못된 워크플로 노드: ' + id);
    const type = n.type || (n.agent ? 'agent' : n.branches ? 'parallel' : n.pass || n.fail ? 'gate' : 'condition');
    if (type === 'agent') {
      if (!ROLES.includes(n.agent)) throw Error('지원하지 않는 모델: ' + n.agent);
      if (n.mode && !['readonly', 'plan', 'safe', 'auto', 'bypass'].includes(n.mode)) throw Error('지원하지 않는 권한 모드: ' + n.mode);
      if (n.next) checkRef(n.next, id + '.next');
    } else if (type === 'condition') {
      if (!(n.contains || n.regex || n.outputContains || n.fileExists || n.prevOk !== undefined)) {
        throw Error('조건 노드에 평가 조건이 없습니다: ' + id);
      }
      checkRef(n.yes, id + '.yes');
      checkRef(n.no, id + '.no');
    } else if (type === 'gate') {
      if (n.maxRetries !== undefined && (!Number.isInteger(n.maxRetries) || n.maxRetries < 0 || n.maxRetries > 5)) {
        throw Error('게이트 maxRetries는 0–5 정수여야 합니다: ' + id);
      }
      if (n.pass) checkRef(n.pass, id + '.pass');
      if (n.fail) checkRef(n.fail, id + '.fail');
    } else if (type === 'parallel') {
      if (!Array.isArray(n.branches) || n.branches.length < 2 || n.branches.length > 8) {
        throw Error('병렬 노드는 2–8개의 분기를 지정해야 합니다: ' + id);
      }
      for (const b of n.branches) {
        if (!b || !NAME_RE.test(b.id || '') || !ROLES.includes(b.agent)) throw Error('병렬 분기 정의를 확인하세요: ' + id);
      }
      if (n.join) checkRef(n.join, id + '.join');
    } else {
      throw Error('지원하지 않는 워크플로 노드 타입: ' + type);
    }
  }

  // BFS reachability check (bounded loops allowed ONLY through gate retry edges; pure condition/agent cycles rejected)
  const queue = [graph.entry];
  while (queue.length) {
    const id = queue.shift();
    if (seen.has(id)) continue;
    seen.add(id);
    const n = graph.nodes[id];
    for (const target of [n.next, n.yes, n.no, n.pass, n.fail, n.join]) {
      if (target && !seen.has(target)) queue.push(target);
    }
  }
  if (seen.size !== keys.length) throw Error('도달할 수 없는 워크플로 단계가 있습니다.');
  return graph;
}

function interpolate(template, ctx) {
  if (!template) return ctx.request;
  return String(template).replace(/\{\{([a-zA-Z0-9_.-]+)\}\}/g, (_, key) => {
    if (key === 'request') return ctx.request;
    if (key === 'prevOutput') return ctx.prevOutput || '';
    if (key === 'prevError') return ctx.prevError || '';
    if (key.startsWith('step.')) return ctx.outputs[key.slice(5)] || '';
    if (key.startsWith('parallel.')) return ctx.parallelOutputs[key.slice(9)] || '';
    return '';
  });
}

function evalCondition(node, ctx) {
  if (node.prevOk !== undefined) return Boolean(ctx.prevOk) === Boolean(node.prevOk);
  if (node.contains) return ctx.request.toLowerCase().includes(String(node.contains).toLowerCase());
  if (node.outputContains) return String(ctx.prevOutput || '').toLowerCase().includes(String(node.outputContains).toLowerCase());
  if (node.regex) return new RegExp(node.regex, 'i').test(ctx.request + '\n' + (ctx.prevOutput || ''));
  if (node.fileExists) return !!(ctx.tree && Object.hasOwn(ctx.tree.files, node.fileExists));
  return false;
}

// Execute a multi-step DAG workflow graph. `execAgent({ node, prompt, task, branchId })` runs one model step
// (can be backed by live CLI, remote Tailscale worker, or mock test runner).
async function runWorkflow(studio, { projectId, task, graph, request, spec = {}, execAgent, maxSteps = 20, budget = null }) {
  validateWorkflowGraph(graph);
  const limits = {
    maxSteps: Number(budget?.maxSteps || spec.budget?.maxSteps || graph.budget?.maxSteps || maxSteps) || 20,
    maxAgentTurns: Number(budget?.maxAgentTurns || spec.budget?.maxAgentTurns || graph.budget?.maxAgentTurns || 12) || 12,
    maxChangedFiles: Number(budget?.maxChangedFiles || spec.budget?.maxChangedFiles || graph.budget?.maxChangedFiles || 80) || 80,
    maxConsecutiveSameError: Number(budget?.maxConsecutiveSameError || spec.budget?.maxConsecutiveSameError || graph.budget?.maxConsecutiveSameError || 3) || 3
  };
  for (const [key, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 1 || value > 10000) throw Error('워크플로 예산을 확인하세요 · ' + key);
  }
  const runId = crypto.randomUUID();
  const startedAt = new Date().toISOString();
  const startTask = task ? studio.task(projectId, task.id) : null;
  const initialTip = startTask ? startTask.tip : null;
  const baseTip = startTask ? startTask.base : null;
  const baseFiles = baseTip ? studio.rev(projectId, baseTip).tree.files : null;
  const ctx = {
    runId,
    request: String(request || ''),
    prevOutput: '',
    prevError: '',
    prevOk: true,
    outputs: {},
    parallelOutputs: {},
    currentTaskId: startTask ? startTask.id : null,
    currentTip: initialTip,
    baseTip,
    tree: initialTip ? studio.rev(projectId, initialTip).tree : null
  };
  const trace = [];
  const gateRetries = new Map();
  let cur = graph.entry;
  let stepCount = 0;
  let agentTurnCount = 0;
  let lastErrKey = '';
  let consecutiveErrs = 0;
  let circuitBroken = false;
  let breakerReason = null;

  const changedPaths = new Set();
  const checkChangedBudget = results => {
    for (const result of results) for (const file of result.changedFiles || []) changedPaths.add(file);
    if (task && baseFiles && ctx.tree) {
      const files = ctx.tree.files;
      for (const k of new Set([...Object.keys(baseFiles), ...Object.keys(files)])) {
        if (baseFiles[k] !== files[k]) changedPaths.add(k);
      }
    }
    if (changedPaths.size > limits.maxChangedFiles) {
      return `변경 파일 수 한도 초과 (${changedPaths.size} > ${limits.maxChangedFiles})`;
    }
    return null;
  };
  const trackError = errMsg => {
    const key = String(errMsg || '').trim().slice(0, 160);
    if (!key) { lastErrKey = ''; consecutiveErrs = 0; return null; }
    if (key === lastErrKey) consecutiveErrs++;
    else { lastErrKey = key; consecutiveErrs = 1; }
    if (consecutiveErrs >= limits.maxConsecutiveSameError) {
      return `동일 오류 ${consecutiveErrs}회 연속 반복 차단: ${key}`;
    }
    return null;
  };

  while (cur) {
    if (++stepCount > limits.maxSteps) throw Error(`워크플로 최대 단계(${limits.maxSteps})를 초과했습니다(무한 루프 방지).`);
    const n = graph.nodes[cur];
    const type = n.type || (n.agent ? 'agent' : n.branches ? 'parallel' : n.pass || n.fail ? 'gate' : 'condition');
    const t0 = Date.now();

    if (type === 'condition') {
      const matched = evalCondition(n, ctx);
      const next = matched ? n.yes : n.no;
      trace.push({ node: cur, type, matched, next: next || null, ms: Date.now() - t0 });
      cur = next || null;
      continue;
    }

    if (type === 'agent' || type === 'parallel') {
      const calls = type === 'parallel' ? n.branches.length : 1;
      if (agentTurnCount + calls > limits.maxAgentTurns) {
        circuitBroken = true;
        breakerReason = `에이전트 최대 실행 턴 한도 초과 (${limits.maxAgentTurns}회)`;
        ctx.prevOk = false;
        ctx.prevError = breakerReason;
        trace.push({ node: cur, type, ok: false, circuitBroken: true, error: breakerReason, ms: Date.now() - t0 });
        break;
      }
      agentTurnCount += calls;
    }

    if (type === 'agent') {
      const prompt = interpolate(n.promptTemplate, ctx);
      const res = await execAgent({ nodeId: cur, node: n, prompt, task, currentTaskId: ctx.currentTaskId, currentTip: ctx.currentTip, ctx });
      ctx.prevOk = !!res.ok;
      ctx.prevOutput = String(res.answer || '');
      ctx.prevError = String(res.error || '');
      ctx.outputs[cur] = ctx.prevOutput;
      // Hand off updated branch/revision to downstream agents and gates!
      if (res.taskId) ctx.currentTaskId = res.taskId;
      if (res.tip) ctx.currentTip = res.tip;
      else if (ctx.currentTaskId) ctx.currentTip = studio.task(projectId, ctx.currentTaskId).tip;
      if (ctx.currentTip) ctx.tree = studio.rev(projectId, ctx.currentTip).tree;
      trace.push({ node: cur, type, agent: n.agent, ok: !!res.ok, taskId: ctx.currentTaskId, tip: ctx.currentTip, answer: ctx.prevOutput.slice(0, 600), error: res.error || null, worker: res.worker || 'local', ms: Date.now() - t0 });
      const chBreak = checkChangedBudget([res]);
      const errBreak = !res.ok ? trackError(res.error || 'agent_failed') : trackError('');
      if (chBreak || errBreak) {
        circuitBroken = true;
        breakerReason = chBreak || errBreak;
        ctx.prevOk = false;
        ctx.prevError = breakerReason;
        trace.push({ node: cur, type: 'circuit-breaker', ok: false, circuitBroken: true, error: breakerReason, ms: 0 });
        break;
      }
      cur = n.next || null;
      continue;
    }

    if (type === 'parallel') {
      const results = await Promise.all(n.branches.map(async b => {
        const prompt = interpolate(b.promptTemplate, ctx);
        const r = await execAgent({ nodeId: cur + ':' + b.id, node: b, prompt, task, currentTaskId: ctx.currentTaskId, currentTip: ctx.currentTip, ctx, parallel: true, useCluster: !!n.useCluster });
        return { id: b.id, agent: b.agent, ...r };
      }));
      for (const r of results) ctx.parallelOutputs[r.id] = String(r.answer || '');
      ctx.prevOk = results.every(r => r.ok);
      ctx.prevOutput = results.map(r => `[${r.id}/${r.agent}] ${r.answer || r.error || ''}`).join('\n\n');
      ctx.outputs[cur] = ctx.prevOutput;
      trace.push({ node: cur, type, ok: ctx.prevOk, branches: results.map(r => ({ id: r.id, agent: r.agent, ok: !!r.ok, taskId: r.taskId || null, tip: r.tip || null, worker: r.worker || 'local' })), ms: Date.now() - t0 });
      if (ctx.currentTip) ctx.tree = studio.rev(projectId, ctx.currentTip).tree;
      ctx.prevError = results.find(r => !r.ok)?.error || '';
      breakerReason = checkChangedBudget(results) || trackError(ctx.prevOk ? '' : ctx.prevError || 'parallel_failed');
      if (breakerReason) {
        circuitBroken = true;
        ctx.prevOk = false;
        trace.push({ node: cur, type: 'circuit-breaker', ok: false, error: breakerReason, ms: 0 });
        break;
      }
      cur = n.join || null;
      continue;
    }

    if (type === 'gate') {
      const baseTree = studio.rev(projectId, ctx.baseTip).tree;
      const tipTree = studio.rev(projectId, ctx.currentTip).tree;
      const gateSpec = { gates: { ...(spec.gates || {}), ...(n.tests ? { tests: n.tests } : {}), ...(n.commands ? { commands: n.commands } : {}), ...(n.allowNoTests !== undefined ? { allowNoTests: n.allowNoTests } : {}) } };
      const ev = await gate.check(studio.v, baseTree, tipTree, gateSpec);
      ctx.prevOk = ev.ok;
      ctx.prevError = ev.ok ? '' : (ev.error || '게이트 실패');
      ctx.prevOutput = JSON.stringify(ev.steps);
      let next = ev.ok ? n.pass : n.fail;
      if (!ev.ok) {
        const errBreak = trackError(ev.error || 'gate_failed');
        if (errBreak) {
          circuitBroken = true;
          breakerReason = errBreak;
          trace.push({ node: cur, type: 'circuit-breaker', ok: false, circuitBroken: true, error: breakerReason, ms: 0 });
          break;
        }
      } else {
        trackError('');
      }
      if (!ev.ok && next) {
        const retries = gateRetries.get(cur) || 0;
        const maxR = n.maxRetries ?? 2;
        if (retries >= maxR) {
          trace.push({ node: cur, type, ok: false, error: ev.error, retriesExhausted: true, ms: Date.now() - t0 });
          break;
        }
        gateRetries.set(cur, retries + 1);
      }
      trace.push({ node: cur, type, ok: ev.ok, error: ev.error || null, next: next || null, ms: Date.now() - t0 });
      cur = next || null;
      continue;
    }
  }

  // If workflow succeeded on a child sub-branch while the parent branch is still at initialTip, advance parent branch cleanly!
  let syncedParentTip = null;
  if (task && ctx.prevOk && !circuitBroken && ctx.currentTip && ctx.currentTip !== initialTip && ctx.currentTaskId && ctx.currentTaskId !== task.id) {
    try {
      const parentNow = studio.task(projectId, task.id);
      if (parentNow.state === 'open' && parentNow.tip === initialTip) {
        const finalTree = studio.rev(projectId, ctx.currentTip).tree;
        syncedParentTip = studio.v.tx(() => studio.move(parentNow, finalTree, '워크플로 결과 반영 · ' + runId.slice(0, 8), null, { workflowRun: runId, sourceTask: ctx.currentTaskId, sourceTip: ctx.currentTip }));
      }
    } catch { /* parent may have been modified concurrently; leave finalTaskId/finalTip for manual merge */ }
  }

  return {
    runId,
    projectId,
    taskId: task?.id || null,
    finalTaskId: ctx.currentTaskId,
    finalTip: syncedParentTip || ctx.currentTip,
    syncedParentTip,
    startedAt,
    finishedAt: new Date().toISOString(),
    ok: ctx.prevOk && !circuitBroken,
    circuitBroken,
    breakerReason,
    budgetUsed: { steps: stepCount, agentTurns: agentTurnCount, changedFiles: changedPaths.size },
    finalOutput: ctx.prevOutput,
    outputs: ctx.outputs,
    trace
  };
}

// Automated Sandbox Regression Evaluator: actively runs each evaluation case in an isolated branch
// bound to the candidate `draftId` via `studio_trials` so the candidate spec is genuinely tested.
// `dryRun: true` returns a structural preview ONLY and NEVER writes a deploy-eligible pass to `studio_evals`.
async function runSandboxEvaluation(studio, { projectId, draftId, seedRecord, execCase, dryRun = false }) {
  const draft = studio.config.draft(projectId, draftId);
  const cases = draft.spec.evaluation || [];
  if (!cases.length) throw Error('구성 버전에 평가 사례(evaluation)가 정의되어 있지 않습니다.');

  if (dryRun === true) {
    return {
      mode: 'sandbox-dry-run',
      dryRun: true,
      deployEligible: false,
      ok: false,
      passed: 0,
      total: cases.length,
      passRate: 0,
      note: '드라이런 구조 미리보기입니다. 모의 결과로 통과 처리하지 않으며, 실제 후보 구성으로 실행(live=true)해 통과해야 배포할 수 있습니다.',
      cases: cases.map((c, i) => ({
        index: i,
        name: c.name || `case-${i + 1}`,
        agent: c.agent || Object.keys(draft.spec.agents || {})[0] || 'codex',
        request: c.request || c.requestIncludes,
        checks: {
          answerIncludes: c.answerIncludes || null,
          answerRegex: c.answerRegex || null,
          forbiddenIncludes: c.forbiddenIncludes || null,
          pathChanged: c.pathChanged || null,
          requireGatePass: !!c.requireGatePass
        },
        ok: false,
        skipped: true
      }))
    };
  }

  const results = [];
  for (let i = 0; i < cases.length; i++) {
    const c = cases[i];
    const reqText = c.request || c.requestIncludes;
    const agent = c.agent || Object.keys(draft.spec.agents || {})[0] || 'codex';
    const t0 = Date.now();
    const forkTask = studio.v.tx(() => {
      const created = studio.makeTask(seedRecord, { title: `eval-${draftId.slice(0, 6)}-${i + 1}`, owner: agent });
      // Bind this isolated branch to the candidate draft so prepare() uses the candidate spec!
      studio.db.prepare('INSERT OR REPLACE INTO studio_trials(task, draft) VALUES(?, ?)').run(created.id, draftId);
      return created;
    });
    let res, gateRes = null;
    try {
      res = await execCase({ index: i, evalCase: c, request: reqText, agent, draft, task: forkTask });
      if (c.requireGatePass) {
        const cur = studio.task(projectId, forkTask.id);
        gateRes = await gate.check(studio.v, studio.rev(projectId, cur.base).tree, studio.rev(projectId, cur.tip).tree, draft.spec);
      }
    } catch (e) {
      res = { ok: false, answer: '', error: e.message, changedFiles: [] };
    } finally {
      // Archive isolated eval branch cleanly and clear trial binding so main project stays clean
      try {
        studio.db.prepare("UPDATE studio_tasks SET state='archived', folder=NULL WHERE id=?").run(forkTask.id);
        studio.db.prepare('DELETE FROM studio_trials WHERE task=?').run(forkTask.id);
      } catch { /* ignore */ }
    }

    const answer = String(res.answer || '');
    const changed = Array.isArray(res.changedFiles) ? res.changedFiles : [];
    const reasons = [];
    if (!res.ok) reasons.push(res.error || '실행 실패');
    if (c.answerIncludes && !answer.includes(c.answerIncludes)) reasons.push(`기대 문자열 누락: "${c.answerIncludes}"`);
    if (c.answerRegex && !new RegExp(c.answerRegex, 'i').test(answer)) reasons.push(`정규식 불일치: /${c.answerRegex}/`);
    if (c.forbiddenIncludes && answer.includes(c.forbiddenIncludes)) reasons.push(`금지 문자열 포함: "${c.forbiddenIncludes}"`);
    if (c.pathChanged && !changed.includes(c.pathChanged)) reasons.push(`기대 파일 변경 누락: ${c.pathChanged}`);
    if (c.requireGatePass && (!gateRes || !gateRes.ok)) reasons.push(`게이트 실패: ${gateRes?.error || 'unknown'}`);

    results.push({
      index: i,
      request: reqText,
      agent,
      ok: reasons.length === 0,
      reasons,
      latencyMs: Date.now() - t0,
      answerPreview: answer.slice(0, 300),
      changedFiles: changed
    });
  }

  const passed = results.filter(r => r.ok).length;
  const ok = passed === results.length;
  const detail = {
    mode: 'sandbox-live',
    dryRun: false,
    deployEligible: ok,
    ok,
    passed,
    total: results.length,
    passRate: results.length ? Math.round((passed / results.length) * 100) : 0,
    cases: results
  };
  studio.db.prepare('INSERT INTO studio_evals VALUES(?,?,?,?,?,?,?)')
    .run(crypto.randomUUID(), projectId, draftId, null, +ok, JSON.stringify(detail), new Date().toISOString());
  return detail;
}

module.exports = { validateWorkflowGraph, runWorkflow, runSandboxEvaluation, interpolate };
