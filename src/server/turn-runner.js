'use strict';

const { turns: turnTimes, record: measureStep } = require('./service-timing');

const crypto = require('node:crypto');
const fs = require('node:fs');
const { needsCatalog, effortNames } = require('./model-choices');
const { TIER_RANK } = require('./sandbox-runtime');
const { visibilityOf, resumeStoreOf } = require('./context-continuation');
const { T } = require('./i18n');

function stricterTier(a, b) {
  const va = a && Object.hasOwn(TIER_RANK, a) ? a : null;
  const vb = b && Object.hasOwn(TIER_RANK, b) ? b : null;
  if (!va) return vb;
  if (!vb) return va;
  return TIER_RANK[va] >= TIER_RANK[vb] ? va : vb;
}

function rewritePromptAttachments(promptText, job) {
  const map = job?.sandbox && !job.sandbox.disabled ? job.sandbox.attachmentMap : null;
  if (!map || typeof map !== 'object' || typeof promptText !== 'string' || !promptText) return promptText;
  let out = promptText;
  for (const [hostPath, isolatedPath] of Object.entries(map)) {
    if (!hostPath || !isolatedPath || hostPath === isolatedPath) continue;
    const slashHost = String(hostPath).replace(/\\/g, '/');
    const backHost = String(hostPath).replace(/\//g, '\\');
    if (out.includes(hostPath)) out = out.split(hostPath).join(isolatedPath);
    if (slashHost !== hostPath && out.includes(slashHost)) out = out.split(slashHost).join(isolatedPath);
    if (backHost !== hostPath && out.includes(backHost)) out = out.split(backHost).join(isolatedPath);
  }
  return out;
}

// A note can arrive before the page knows the request and model. The completion
// path also flushes these notes if setup ends before job.start.
function createTurnNotes(broadcast) {
  function preStartNote(job, note) {
    if (job.startSent) broadcast('job.note', { jobId: job.id, note });
    else (job.preNotes ||= []).push(note);
  }

  function flushPreNotes(job) {
    job.startSent = true;
    const notes = job.preNotes;
    job.preNotes = null;
    if (notes) for (const note of notes) broadcast('job.note', { jobId: job.id, note });
  }

  return { preStartNote, flushPreNotes };
}

const { promptSource } = require('./prompts');

function startEvent(job) {
  return {
    ...(job.isolation && { isolation: job.isolation, effectiveTier: job.effectiveTier }),
    promptSource: job.promptSource,
    jobId: job.id, agent: job.agent, group: job.sendGroup || null, cwd: job.cwd, mode: job.mode,
    model: job.model || '', effort: job.effort || '', resumeId: job.resumeId, fork: !!job.fork,
    root: job.root || null, cross: !!job.crossFrom, instr: !!job.instr, review: !!job.review,
    ultracode: !!job.ultracode, forkFrom: job.forkFrom || null, relayFrom: job.relayFrom || null,
    relayBy: job.relayBy || null, role: job.roleName || '', team: job.teamRun || null,
    ...(job.command && { command: job.command }), ...(job.worker && { worker: job.worker }),
    delegateFrom: job.delegateFromAgent || null, text: job.text, startedAt: job.startedAt,
  };
}

function createTurnRunner({
  sandboxRuntime, sandboxReady, binFor, sessionGrantsOf = () => [],
  accounts,
  command,
  jobs = null, turnCtx = null, getHiddenConvs = null, approvalAsk = null,
  running, broadcast, finishJob, flushPreNotes, sessions,
  setup: { refreshCodexModels, applyDefaults, resolveProject, effortModel, maybeStartFresh, prepareCross },
  records: { versions, shouldVersion, beginTurnRecords, prepareRecording, snapshotsOn, takeSnapshot },
  buildCommand, composePrompt, shouldUseWorker, runRemoteTurn, codexRunner, startCliProcess,
  antigravity: { agyCreditsOn, AGY_CREDITS_MSG, startAgyAcp, AGY_PRINT },
}) {
  async function launch(job, bin, args, prompt) {
    if (job.remoteTurn ?? shouldUseWorker(job, bin)) {
      const reqTier = job.turnOnlyTier || job.isolation;
      if (job.turnOnlyTier || ['win', 'container'].includes(job.minTier) || ['win', 'container'].includes(reqTier)) {
        const why = (job.turnOnlyTier || ['win', 'container'].includes(job.minTier))
          ? T('상위 턴의 격리 수준({0}) 이하로 낮출 수 없습니다: {1}', job.minTier || job.turnOnlyTier, 'remote')
          : T('원격 워커가 요청한 격리 수준({0})을 증명하지 않아 실행을 거부했습니다.', reqTier);
        return finishJob(job, { ok: false, error: why });
      }
      if (job.account && (job.account.id !== 'auto' || job.verifyAccount))
        return finishJob(job, { ok: false, error: T('이 계정을 사용할 수 없습니다. AI 계정 관리에서 로그인과 실행 PC를 확인하세요.') });
      return runRemoteTurn(job, prompt);
    }
    if (job.agent === 'codex' && codexRunner && sessions.settings.codexRunner !== 'exec') {
      job.runner = 'app-server';
      return codexRunner.run(job, prompt);
    }
    if (job.agent === 'antigravity') {
      if (job.verifyAccount) {
        try { await job.verifyAccount(); }
        catch (e) { return finishJob(job, { ok: false, error: e.message }); }
        if (job.status === 'done') return;
        if (job.stopped) return finishJob(job, { ok: false, error: T('사용자가 중단') });
      }
      if (agyCreditsOn() && process.env.AGY_ALLOW_CREDITS !== '1') {
        return finishJob(job, { ok: false, error: T(AGY_CREDITS_MSG) });
      }
      if (!job.agyPrint) return startAgyAcp(job, prompt);
      if (!AGY_PRINT) {
        broadcast('job.note', { jobId: job.id, note: T('agy 설정에 미리 허용해 둔 규칙이 있어, 이 읽기만·계획만 턴은 인쇄 모드로 실행합니다(쓰기와 명령은 거부 규칙으로 막고, 승인 카드와 창 도구는 없습니다).') });
      }
    }
    return startCliProcess(job, bin, args, prompt);
  }

  async function startJob(job) {
    turnTimes.start(job);
    // Reserve the queue slot before the first await, including on a cold catalog.
    job.promptSource = promptSource(job);
    running[job.agent].add(job);
    if (!job.logicalStartedAt) {
      job.startedAt = new Date().toISOString();
      job.logicalStartedAt = job.startedAt;
      job.logicalStartedAtMs = Date.now();
    } else {
      job.startedAt = job.logicalStartedAt;
    }
    job.status = 'running';
    // Also close the queue race on upgrade: an old relay or free-standing
    // delegation cannot start later when a slot becomes available.
    if (job.promptSource.kind === 'peer' ||
        (job.promptSource.kind === 'delegate' && !job.worker && job.delegateFromAgent !== 'gemini')) {
      return finishJob(job, { ok: false, error: T('지휘 모드에서만 작업을 맡길 수 있습니다.') });
    }

    // Opus H1 + M2: Enforce privilege ceiling whenever a parent job exists.
    const parentId = job.parentJobId || job.delegateFrom || job.reviewOf || '';
    const parent = job.parentJob || (jobs && parentId ? jobs.get(parentId) : null);
    if (parent) {
      if (!job.isolation && parent.isolation) job.isolation = parent.isolation;
      const parentCeiling = stricterTier(
        parent.effectiveTier,
        stricterTier(parent.minTier, ['win', 'container'].includes(parent.isolation) ? parent.isolation : null)
      );
      if (parentCeiling) job.minTier = stricterTier(job.minTier, parentCeiling);
    }

    try { if (!job.turnOnlyTier) accounts?.start(job); } catch (e) { return finishJob(job, { ok: false, error: e.message }); }
    if (job.command || job.worker || job.agent === 'codex') {
      if (job.command || job.worker) await command.refreshModels(!!job.queuedWhy, job.worker?.agent);
      else await refreshCodexModels();
      if (job.status === 'done') return;
      if (job.stopped) return finishJob(job, { ok: false, error: T('사용자가 중단') });
    }

    if (!job.worker && !job.commandChoice) applyDefaults(job);
    resolveProject(job);
    if (versions && !job.turnOnlyTier) {
      try { job.studio = versions.studio.runtime.prepare(job); }
      catch (e) { return finishJob(job, { ok: false, error: e.message }); }
    }
    // A checkout can override both model and effort. Validate the final choice.
    if (!job.command && !job.worker && needsCatalog(job.effort)) {
      const model = effortModel(job.agent, job.model);
      if (!effortNames(model?.levels).includes(job.effort)) {
        return finishJob(job, { ok: false, error: job.effort === 'persistent' ?
          T('선택한 모델은 persistent 강도를 지원하지 않습니다.') : T('선택한 모델은 이 추론 강도를 지원하지 않습니다.') });
      }
      if (!job.model) job.model = model.slug;
    }
    if (versions && !job.studio && !job.command && !job.worker && !job.branchKey && shouldVersion(job.cwd)) {
      job.branchKey = crypto.randomBytes(24).toString('hex');
    }

    // A session rollover or a cross-model handoff may change which tools the command needs.
    if (!job.turnOnlyTier) {
      maybeStartFresh(job);
      prepareCross(job);
    }
    if (sandboxRuntime) {
      const bin = binFor(job);
      job.isolation ||= sessions.settings.defaults?.isolation || 'auto';
      const requestedTier = job.turnOnlyTier || job.isolation;
      job.remoteTurn = shouldUseWorker(job, bin);
      if (job.remoteTurn && (job.turnOnlyTier || ['win', 'container'].includes(job.minTier) || ['win', 'container'].includes(requestedTier))) {
        const why = (job.turnOnlyTier || ['win', 'container'].includes(job.minTier))
          ? T('상위 턴의 격리 수준({0}) 이하로 낮출 수 없습니다: {1}', job.minTier || job.turnOnlyTier, 'remote')
          : T('원격 워커가 요청한 격리 수준({0})을 증명하지 않아 실행을 거부했습니다.', requestedTier);
        return finishJob(job, { ok: false, error: why });
      }
      if (!job.remoteTurn) {
        try {
          // The runtime still validates every turn. An explicitly disabled
          // sandbox uses no probe results. All automatic or higher-tier
          // choices must wait for WSL before the policy can be resolved.
          if (process.env.AGENT_CHAT_SANDBOX_DISABLE !== '1') {
            const windowsOnly = (requestedTier === 'win' || requestedTier === 'host') && job.minTier !== 'container';
            const probeStart = performance.now();
            await sandboxReady?.(windowsOnly);
            measureStep('sandbox.wait', performance.now() - probeStart, true);
          }
          if (job.status === 'done') return;
          if (job.stopped) return finishJob(job, { ok: false, error: T('사용자가 중단') });
          const root = job.root || (job.kind === 'fork' ? null : job.resumeId);
          const prevMeta = job.resumeId && sessions.resumeMeta?.[job.resumeId];
          if (prevMeta?.resumeTier && !job.resumeTier) job.resumeTier = prevMeta.resumeTier;
          job.sandboxKey ||= sessions.sandboxKeys?.[root] || root || job.id;

          // Pass the real job (preserving non-enumerable accountEnv) plus explicit accountId / accountAuthDir,
          // while keeping Auto-Relock job.isolation intact after turnOnlyTier preparation.
          const origIsolation = job.isolation;
          if (job.turnOnlyTier) job.isolation = job.turnOnlyTier;
          let result;
          try {
            result = await sandboxRuntime.prepareTurn(job, {
              bin,
              attachments: job.attachments,
              extraGrants: sessionGrantsOf(job),
              accountId: job.account?.id,
              accountGeneration: job.account?.generation,
              accountAuthDir: job.accountEnv?.CODEX_HOME || job.accountEnv?.CLAUDE_CONFIG_DIR,
              isVerifiedCopy: dir => !!versions?.isVerifiedCopy?.(dir),
            });
          } finally {
            job.isolation = origIsolation;
          }
          job.effectiveTier = job.effectiveTier || result.tier;
          if (!result.ok) return finishJob(job, { ok: false, error: result.error });
          if (job.stopped) return finishJob(job, { ok: false, error: T('사용자가 중단') });

          // Opus M3 / Astra H8: Refuse silent auto -> host drop under bypass (require local confirmation card or manual host).
          if (!result.disabled && !job.sandbox?.disabled && job.mode === 'bypass' &&
              requestedTier === 'auto' && job.effectiveTier === 'host') {
            if (typeof approvalAsk !== 'function') {
              await sandboxRuntime.finishTurn?.(job);
              return finishJob(job, {
                ok: false,
                error: T('권한 무시(bypass) 모드에서는 격리 환경을 쓸 수 없을 때 호스트로 자동 전환하지 않습니다. 호스트(비격리)를 직접 선택하거나 격리 환경을 확인하세요.'),
              });
            }
            broadcast('job.start', startEvent(job));
            flushPreNotes(job);
            job.earlyStartSent = true;
            const ans = await approvalAsk(job, {
              tool: '호스트(비격리) 전환 확인',
              localOnly: true,
              summary: T('사용 가능한 샌드박스(컨테이너/Windows 격리)가 없어 권한 무시(bypass) 작업이 호스트(비격리)에서 실행되려 합니다. 이 PC에서 호스트 실행을 허용하시겠습니까?'),
              input: { mode: job.mode, requestedIsolation: 'auto', effectiveTier: 'host', cwd: job.cwd },
            });
            if (job.status === 'done') return;
            if (job.stopped) {
              await sandboxRuntime.finishTurn?.(job);
              return finishJob(job, { ok: false, error: T('사용자가 중단') });
            }
            if (!ans || ans.behavior !== 'allow') {
              await sandboxRuntime.finishTurn?.(job);
              return finishJob(job, {
                ok: false,
                error: T('권한 무시(bypass) 모드의 호스트(비격리) 자동 전환이 거부되어 실행하지 않았습니다.'),
              });
            }
          }

          // Astra H2 / H3: Never pass --resume across mismatched stores or vanished container homes — use turnCtx.pack instead!
          if (!job.sandbox?.disabled && job.resumeId) {
            const savedTier = prevMeta?.resumeTier || job.resumeTier ||
              (sessions.created && !sessions.created[job.resumeId] ? 'host' : '');
            const savedStore = prevMeta?.resumeStore || (savedTier ? resumeStoreOf(job, savedTier) : '');
            const currentStore = resumeStoreOf(job, job.effectiveTier);
            const vanishedContainer = (job.effectiveTier === 'container' || savedTier === 'container') &&
              !(job.sandbox?.persistentHome && fs.existsSync(job.sandbox.persistentHome));
            const mismatchedStore = Boolean(savedStore && currentStore && savedStore !== currentStore);
            if (vanishedContainer || mismatchedStore) {
              const convRoot = job.root || job.resumeId;
              job.freshFrom = job.resumeId;
              job.root = convRoot;
              job.resumeId = null;
              job.fork = false;
              job.interim = null;
              job.interimFrom = null;
              let packed = '';
              try {
                const visibility = visibilityOf(getHiddenConvs, convRoot);
                packed = turnCtx?.pack({
                  conv: convRoot, ...visibility, cwd: job.cwd, project: job.project || null,
                  request: job.userText || job.text || '',
                })?.text || '';
              } catch { /* fall back to crossFrom handoff below */ }
              if (packed) job.contextPack = [packed, job.contextPack].filter(Boolean).join('\n');
              else if (!job.contextPack) {
                job.crossFrom = convRoot;
                prepareCross?.(job);
              }
            }
          }
        } catch (e) { return finishJob(job, { ok: false, error: e.message }); }
      }
    }
    const { bin, args } = buildCommand(job);
    if ((job.worker || job.command) && !job.turnOnlyTier) {
      try {
        if (job.remoteTurn ?? shouldUseWorker(job, bin)) throw Error(T('지휘 모드는 이 PC에서 실행할 수 있는 CLI가 필요합니다.'));
        command.prepare(job);
      } catch (e) { return finishJob(job, { ok: false, error: e.message }); }
    }
    const bodyPrompt = composePrompt(job);
    let recResult;
    if (job.turnOnlyTier) {
      recResult = { prompt: (job.recordedPromptPrefix || '') + bodyPrompt };
    } else {
      const probe = prepareRecording?.(bin);
      if (probe) await probe;
      if (job.status === 'done') return;
      if (job.stopped) return finishJob(job, { ok: false, error: T('사용자가 중단') });
      const scans = versions?.prepareTurnSnapshots?.(job, 'start', shouldVersion);
      const prepared = scans && await scans;
      if (job.status === 'done') return;
      if (job.stopped) return finishJob(job, { ok: false, error: job.preempted ? T('새 요청으로 전환되어 중단') : T('사용자가 중단') });
      recResult = beginTurnRecords(job, bin, bodyPrompt, prepared);
      if (!recResult.error && typeof recResult.prompt === 'string' && recResult.prompt.endsWith(bodyPrompt)) {
        job.recordedPromptPrefix = recResult.prompt.slice(0, recResult.prompt.length - bodyPrompt.length);
      }
    }
    const { prompt: rawPrompt, error } = recResult;
    const prompt = rewritePromptAttachments(rawPrompt, job);
    if (error) return finishJob(job, { ok: false, error });
    if (!job.earlyStartSent) {
      broadcast('job.start', startEvent(job));
      flushPreNotes(job);
    }

    const useLegacyGitSnap = snapshotsOn();
    if (!job.turnOnlyTier && !job.studio && useLegacyGitSnap && (!job.debateId || job.debateTools === 'work') &&
        job.mode !== 'readonly' && job.mode !== 'plan') {
      try {
        const s = await takeSnapshot(job.cwd, {
          kind: 'turn', jobId: job.id, agent: job.agent, text: String(job.text).slice(0, 120),
          root: job.root || null, sessionId: job.resumeId || null,
        });
        job.snapshot = s;
        broadcast('job.note', {
          jobId: job.id,
          note: s.skipped
            ? T('스냅샷 없음: {0}', s.skipped)
            : T`턴 전 스냅샷 저장 ${s.commit.slice(0, 7)}${s.same ? T(' (직전 스냅샷과 같은 내용)') : ''}`
        });
      } catch { /* A missing snapshot must not prevent the turn from running. */ }
      if (job.stopped) {
        return finishJob(job, { ok: false, error: job.preempted ? T('새 요청으로 전환되어 중단') : T('사용자가 중단') });
      }
    }
    turnTimes.dispatch(job);
    return launch(job, bin, args, prompt);
  }

  return { startJob };
}

module.exports = { createTurnNotes, createTurnRunner, rewritePromptAttachments };
