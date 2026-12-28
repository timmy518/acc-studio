'use strict';

const path = require('node:path');
const { timed, turns: turnTimes } = require('./service-timing');
const { T } = require('./i18n');
const { turnEnd } = require('./turn-end');
const { TIER_RANK } = require('./sandbox-runtime');
const { visibilityOf, resumeStoreOf } = require('./context-continuation');

// At twice the target size, keep the most recent half. These maps have different timestamp fields.
function prune(map, stamp, keep = 500) {
  const keys = Object.keys(map);
  if (keys.length <= keep * 2) return;
  keys.sort((a, b) => String(stamp(map[a])).localeCompare(String(stamp(map[b]))));
  for (const key of keys.slice(0, keys.length - keep)) delete map[key];
}

function mergeUsage(acc, u) {
  if (!u) return acc;
  if (!acc) return { ...u };
  const out = { ...acc };
  for (const k of ['input', 'cached', 'cache_write', 'output', 'cost', 'api_ms', 'turns']) {
    if (typeof u[k] === 'number' || typeof out[k] === 'number') {
      out[k] = (Number(out[k]) || 0) + (Number(u[k]) || 0);
    }
  }
  if (u.ctx) out.ctx = u.ctx;
  if (u.model) out.model = u.model;
  return out;
}

function createTurnCompletion({
  sandboxRuntime, enqueue, userPrompts,
  accounts,
  command,
  sessions, skey, stripContext, markBranchSession, toolsHeadVer, linkSession, saveSessions,
  approvalsOf, approvalDecide, versions, AUTO_EXCLUDES, fileJournal, jobRoot,
  recordTurnFiles, recordTurnSteps, recordUsage, ctxFinish, turnCtx, tcToolOn, getHiddenConvs = null,
  snapshotStore, saveSnapshots, flushPreNotes, broadcast, running, messenger, pump,
  maybeAutoReview, refresh, maybeAutoName, jobs, setTimer = setTimeout,
}) {
  // Keep the running slot and restart guard until the final file set is
  // available. A late CLI exit must not initiate a second completion.
  const finalizing = new WeakSet();
  const readChanges = id => versions.completionRecord?.(id) ?? versions.record(id);
  function rememberSession(job, ok) {
    const id = job.sessionId;
    if (!id) return;
    // Delegated work does not replace the folder's most recent conversation.
    if (job.kind !== 'delegate') {
      sessions.byFolder[skey(job.agent, job.cwd)] = { session_id: id, updated: job.finishedAt, cwd: job.cwd };
    }
    sessions.created[id] = job.finishedAt;
    if (!ok && job.kind !== 'delegate' && !job.studio) {
      // A turn with no answer may have no shared-log entry.
      const quiet = sessions.quiet || (sessions.quiet = {});
      if (!quiet[id]) {
        quiet[id] = {
          agent: job.agent, cwd: job.cwd || '', at: job.startedAt || job.finishedAt,
          request: stripContext(String(job.text || '')).trim().replace(/\s+/g, ' ').slice(0, 120),
        };
      }
      prune(quiet, row => row.at);
    }
    markBranchSession(job);
    if (ok && job.agentTools && !job.debateId) {
      const seen = sessions.toolsSeen || (sessions.toolsSeen = {});
      if (job.toolsHeadSent) {
        seen[id] = { v: toolsHeadVer(), n: 1, at: job.finishedAt };
      } else {
        const prev = seen[id] || (job.resumeId && seen[job.resumeId]);
        if (prev && prev.v === toolsHeadVer()) {
          seen[id] = { v: toolsHeadVer(), n: (prev.n || 1) + 1, at: job.finishedAt };
        }
      }
      prune(seen, row => (row && row.at) || '');
    }
    // The next turn picks up messages received since this one started.
    if (job.startedAt) {
      const starts = sessions.turnStart || (sessions.turnStart = {});
      starts[id] = job.logicalStartedAt || job.startedAt;
      prune(starts, time => time);
    }
    if (job.effectiveTier) {
      const resumeMeta = sessions.resumeMeta || (sessions.resumeMeta = {});
      resumeMeta[id] = {
        resumeTier: job.effectiveTier,
        resumeStore: resumeStoreOf(job, job.effectiveTier),
        at: job.finishedAt,
      };
      prune(resumeMeta, row => (row && row.at) || '');
    }
    linkSession(job);
    saveSessions();
  }

  const finishVersions = timed('turn.close', commitVersions);
  function commitVersions(job, ok, error, finalText, usage, prepared) {
    const result = () => ({
      ok, answer: finalText || job.text_out || '', error,
      model: job.modelSeen || usage?.model || job.model || null, usage: usage || null,
    });
    const cwdVersion = job.version;
    if (job.version) {
      try { versions.finish(job.version, job, result(), prepared); } catch (e) { job.versionError = e.message; }
      if (job.versionError) {
        job.error = T('작업 버전 기록 불완전 · {0}{1}', job.versionError, job.error ? ' · ' + job.error : '');
        ok = false;
        job.ok = false;
      }
    }
    if (versions && job.watchedMeta) {
      const turnResult = result();
      const recorded = [];
      if (job.watchedBaselines?.length) {
        try {
          recorded.push(...versions.commitWatchedChanges(
            job.watchedBaselines, job, job.watchedMeta.config, job.watchedMeta.workflow, job.watchedMeta.prompt, turnResult, ...(prepared ? [prepared] : [])
          ));
        } catch (e) { console.error('등록 프로젝트 버전 기록 실패', e.message); }
      }
      if (process.env.WORK_DISABLE_TOUCHED !== '1' && (job.touchedBefore?.size || job.editedPaths?.length)) {
        try {
          recorded.push(...versions.commitTouchedEdits(
            job, job.watchedMeta.config, job.watchedMeta.workflow, job.watchedMeta.prompt, turnResult, AUTO_EXCLUDES
          ));
        } catch (e) { console.error('수정 파일 자동 버전 기록 실패', e.message); }
      }
      if (recorded.length) {
        job.watchedVersions = recorded;
        if (!job.version) job.version = recorded[0].version;
        broadcast('job.note', { jobId: job.id, note: T`턴별 변경 기록 · ${recorded.map(r => T`${r.projectName} (${r.changedFiles.length}개 파일)`).join(', ')}` });
      }
    }
    try { versions?.watchEnd(job); } catch {}
    if (job.fileJournal) {
      try {
        try {
          // A fallback version may belong to another folder. Its relative paths
          // cannot be resolved against this working folder's journal.
          if (cwdVersion) {
            const record = readChanges(cwdVersion);
            for (const change of record.final?.changes || []) {
              fileJournal.capture(job.fileJournal, change.file, 'finish');
            }
          }
        } finally {
          fileJournal.stop(job.fileJournal, job.sessionId || jobRoot(job));
        }
      } catch (e) {
        job.error = T('파일 버전 종료 기록 실패 · {0}', e.message);
        ok = false;
        job.ok = false;
      }
    }
    return ok;
  }

  function finishContext(job, finalText, usage) {
    if (!turnCtx || !job.tc) return;
    try {
      if (tcToolOn(job) && job.sessionId) {
        const map = sessions.tcSessions || (sessions.tcSessions = {});
        map[job.sessionId] = job.finishedAt;
        prune(map, time => time, 1000);
        saveSessions();
      }
      turnCtx.finish(job, {
        ok: job.ok !== false, error: job.error || null, finalText: finalText || job.text_out || '',
        usage, ctxTokens: job.ctxTokens || 0, vcsId: job.version || null,
        files: (job.files || []).map(f => f && f.path).filter(Boolean), convRoot: jobRoot(job) || null,
      });
    } catch { job.tc = null; }
  }

  function updateSnapshot(job) {
    if (!job.snapshot || !job.snapshot.id) return;
    const s = snapshotStore.list().find(x => x.id === job.snapshot.id);
    if (!s) return;
    s.sessionId = job.sessionId || s.sessionId || null;
    s.root = job.root || s.root || job.sessionId || null;
    saveSnapshots();
  }

  function completedVersions(job) {
    const done = Array.isArray(job.watchedVersions) ? [...job.watchedVersions] : [];
    if (versions && job.version && !done.some(v => v.version === job.version)) {
      try {
        const rec = readChanges(job.version);
        const changedFiles = (rec.final?.changes || []).map(c => c.file);
        if (changedFiles.length) {
          const reg = versions.getRegisteredProject(rec.project);
          done.unshift({
            version: job.version, project: rec.project,
            projectName: reg?.name || path.basename(rec.folder || '') || rec.project, folder: rec.folder, changedFiles,
          });
        }
      } catch {}
    }
    return done;
  }

  function continueTurn(job, target, prevTier) {
    const root = jobRoot(job) || job.root || job.sessionId;
    const prevStore = resumeStoreOf(job, prevTier);
    const nextStore = resumeStoreOf(job, target);
    const crossing = prevTier === 'container' || target === 'container' || prevStore !== nextStore;
    const session = crossing ? null : (job.sessionId || job.resumeId || null);
    let contextPack = job.contextPack;
    if (crossing) {
      let packed = '';
      try {
        const visibility = visibilityOf(getHiddenConvs, root);
        packed = turnCtx?.pack({
          conv: root, ...visibility, cwd: job.cwd, project: job.project || null,
          request: job.userText || job.text || '',
        })?.text || '';
      } catch { /* The partial answer still carries the current turn forward. */ }
      contextPack = [packed || contextPack, String(job.text_out || '').slice(-6000)].filter(Boolean).join('\n');
    }
    // Keep the exact same logical job object so stop/callbacks/leases stay bound,
    // while incremented job.execGen makes any late events from the old child harmless.
    Object.assign(job, {
      root,
      child: null,
      key: null,
      pendingTierSwitch: null,
      switchingTier: false,
      switchDepth: (job.switchDepth || 0) + 1,
      turnOnlyTier: target,
      effectiveTier: target,
      sessionId: session,
      resumeId: session,
      fork: false,
      crossFrom: null,
      contextPack,
      resAcc: null,
      claudeInit: false,
      claudeHeld: false,
      claudeHoldTimer: null,
      agyDenied: null,
      allowTools: new Set(),
      startSent: false,
      earlyStartSent: false,
    });
    running[job.agent].delete(job);
    job.status = 'new';
    enqueue(job);
  }

  function finalizeTurn(job, result) {
    const work = versions?.prepareTurnSnapshots?.(job, 'finish');
    if (!work) return publishTurn(job, result);
    finalizing.add(job);
    return work.then(prepared => publishTurn(job, result, prepared), () => publishTurn(job, result));
  }

  function publishTurn(job, { ok, error, finalText, usage, wasQueued, publishMessages }, prepared) {
    publishMessages?.();
    job.switchingTier = false;
    job.turnOnlyTier = null;
    job.status = 'done';
    userPrompts?.cancel(job);
    const mergedUsage = mergeUsage(job.usageAcc, usage);
    if (job.worker) job.workerAnswer = finalText || job.text_out || '';
    if (job.command) {
      const incomplete = ok && command.checkCompletion(job);
      if (incomplete) { ok = false; error = incomplete; }
      command.stopChildren(job);
    }
    job.ok = ok;
    job.error = error || null;
    job.finishedAt = new Date().toISOString();
    try { accounts?.finish(job, finalText || job.text_out); }
    catch { ok = job.ok = false; job.error = error = T('계정 대화 기록을 저장하지 못했습니다. 저장 공간과 연결을 확인하세요.'); }
    rememberSession(job, ok);
    for (const a of approvalsOf(job.id)) approvalDecide(a.id, false, false, T('작업이 끝났습니다'));

    ok = finishVersions(job, ok, error, finalText, mergedUsage, prepared);
    // Close the version and file journal before deciding the outcome used by records and the page.
    job.end = turnEnd(job, ok, wasQueued);
    recordTurnFiles(job);
    recordTurnSteps(job);
    recordUsage(job, mergedUsage);
    ctxFinish(job, mergedUsage);
    finishContext(job, finalText, mergedUsage);
    updateSnapshot(job);

    const doneVersions = completedVersions(job);
    if (job.preNotes) flushPreNotes(job);
    turnTimes.published(job);
    broadcast('job.done', {
      jobId: job.id, agent: job.agent, ok, end: job.end, error: job.error,
      sessionId: job.sessionId || null, root: job.root || null, forkedFrom: job.fork ? job.resumeId : null,
      finalText: finalText || job.text_out || '', usage: mergedUsage || null, finishedAt: job.finishedAt,
      files: job.files || [], cwd: job.cwd, version: job.version || null, versions: doneVersions,
      snapshot: job.snapshot ? {
        id: job.snapshot.id || null, commit: job.snapshot.commit || null, skipped: job.snapshot.skipped || null,
      } : null,
    });
    running[job.agent].delete(job);
    try { messenger.jobEnded(job, finalText || job.text_out || ''); } catch {}
    pump();
    if (!job.worker) { try { maybeAutoReview(job); } catch {} }
    if (job.onDone) { try { job.onDone(job, finalText || job.text_out || ''); } catch {} }
    // Give the hooks time to write the turn before choosing a name.
    if (!job.worker) setTimer(() => { refresh(); maybeAutoName(job).catch(() => {}); }, 4000);
    setTimer(() => jobs.delete(job.id), 10 * 60 * 1000);
  }

  function finishJob(job, { ok, error, finalText, usage } = {}, publishMessages) {
    // Both a result event and a process exit may arrive for this job.
    if (job.status === 'done' || job.switchingTier || finalizing.has(job)) return;
    turnTimes.finish(job);
    if (job.claudeHoldTimer) {
      clearTimeout(job.claudeHoldTimer);
      job.claudeHoldTimer = null;
    }
    job.execGen = (job.execGen || 0) + 1;
    const wasQueued = job.status === 'queued' || job.status === 'new';

    // Astra H4: Capture isolation state BEFORE finishTurn(job) clears job.sandbox!
    const legIsolated = Boolean(!job.sandbox?.disabled && job.effectiveTier && job.effectiveTier !== 'host');
    if (legIsolated) job.wasIsolated = true;
    job.finalWasIsolated = legIsolated;

    const root = job.sandboxKey && jobRoot(job);
    if (root && root !== job.sandboxKey) {
      (sessions.sandboxKeys ||= {})[root] = job.sandboxKey;
      const list = (sessions.sandboxProfileKeys ||= {})[root] || [];
      if (!list.includes(job.sandboxKey)) list.push(job.sandboxKey);
      sandboxRuntime?.registerProfileKey?.(root, job.sandboxKey);
    }

    const prevTier = job.effectiveTier;
    const target = job.pendingTierSwitch?.to;
    const canSwitch = Boolean(
      enqueue && !job.stopped && !job.timedOut && !job.preempted &&
      (job.switchDepth || 0) < 2 && ['win', 'host'].includes(target) &&
      (!job.minTier || TIER_RANK[target] >= TIER_RANK[job.minTier])
    );

    if (canSwitch) {
      // Astra H1: Keep logical turn running during pendingTierSwitch transition!
      job.switchingTier = true;
      job.pendingTierSwitch = null;
      job.usageAcc = mergeUsage(job.usageAcc, usage);
      userPrompts?.cancel(job);
      for (const a of approvalsOf(job.id)) approvalDecide(a.id, false, false, T('격리 수준을 전환합니다'));
      // Astra Medium: Close interrupted running step rows as 'stop' (not 'done').
      for (const s of job.steps || []) {
        if (s.kind === 'tool' && s.state === 'run') {
          s.state = 'stop';
          try { if (s.id) turnCtx?.toolState?.(job, String(s.id), 'stop'); } catch {}
          broadcast('job.step', { jobId: job.id, step: s });
        }
      }
      const afterSwitchCleanup = () => {
        if (job.stopped || job.timedOut || job.preempted) {
          const abortErr = job.timedOut ? T('시간 초과로 중단')
            : job.preempted ? T('새 요청으로 전환되어 중단')
            : T('사용자가 중단');
          return finalizeTurn(job, { ok: false, error: abortErr, finalText, usage: null, wasQueued });
        }
        return continueTurn(job, target, prevTier);
      };
      const cleanup = sandboxRuntime?.finishTurn?.(job);
      if (cleanup?.then) {
        return cleanup.then(afterSwitchCleanup, err => {
          finalizeTurn(job, { ok: false, error: err?.message || String(err), finalText, usage: null, wasQueued });
        });
      }
      return afterSwitchCleanup();
    }

    job.pendingTierSwitch = null;
    sandboxRuntime?.finishTurn?.(job);
    return finalizeTurn(job, { ok, error, finalText, usage, wasQueued, publishMessages });
  }

  return { finishJob };
}

module.exports = { createTurnCompletion };
