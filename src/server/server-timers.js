'use strict';

// Register each timer when its service is ready. Loading this module starts no work.
const fs = require('node:fs');

function startLogRotation(rotateIfNeeded) {
  setInterval(rotateIfNeeded, 60 * 60_000);
  setTimeout(rotateIfNeeded, 10_000);
}

function startWindowPings(ping) {
  setInterval(ping, 15_000);
}

function scheduleSnapshotCleanup(pruneSnapshots) {
  setTimeout(pruneSnapshots, 20_000);
}

// Claude's recurring checks start at the first invocation. Log rotation and schedule
// polling instead measure their intervals from registration, independently of the early check.
function repeatAfter(check, firstMs, intervalMs) {
  setTimeout(() => {
    check();
    setInterval(check, intervalMs);
  }, firstMs);
}

function startClaudeLimits(claudeLimitsRefresh, maxAge) {
  repeatAfter(() => claudeLimitsRefresh(maxAge), 60_000, 30 * 60_000);
}

function claudeTiming(env = process.env) {
  const probeStart = Number(env.CLAUDE_PROBE_START_MS) || 90_000;
  const updateCheck = Number(env.CLAUDE_UPDATE_CHECK_MS) || 10 * 60_000;
  const updateStart = Number(env.CLAUDE_UPDATE_START_MS) || updateCheck;
  return { probeStart, updateCheck, updateStart };
}

function primeAntigravity({ AGY_BIN, agyModels, agyLimitsRefresh }) {
  setTimeout(() => { if (fs.existsSync(AGY_BIN)) agyModels(); }, 1_500);
  setTimeout(() => agyLimitsRefresh(true), 8_000);
}

function startScheduleChecks(tickSchedules) {
  setInterval(tickSchedules, 30_000);
  setTimeout(tickSchedules, 15_000);
}

function schedulePendingCleanup(sessions, purgePending) {
  setTimeout(() => {
    if (!sessions.deletePending.length) return;
    purgePending().then(r => {
      if (!r.complete) console.warn('대화 삭제: 끝내지 못한 정리가 남아 있습니다(다음 시작 때 다시 합니다)');
    }).catch(() => {});
  }, 3_000);
}

module.exports = {
  startLogRotation, startWindowPings, scheduleSnapshotCleanup, repeatAfter, startClaudeLimits,
  claudeTiming, primeAntigravity, startScheduleChecks, schedulePendingCleanup,
};
