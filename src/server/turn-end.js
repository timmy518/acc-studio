'use strict';
// How a turn ended, the same word in the job.done event, the turn's step record and the window's cards (field `end`):
//   ok         it finished
//   stopped    the user (or a debate, team or another conversation's request) stopped it while it ran
//   preempted  a new request took its place (⚡ 바로 실행, or a send with interrupt)
//   cancelled  it was stopped while it still waited in the queue
//   timeout    it ran past the per-turn time limit
//   error      anything else that went wrong
// The window reads stopped, preempted and cancelled as 「■ 중지됨」 and timeout and error as 「✕ 실패」.
const END_KINDS = ['ok', 'stopped', 'preempted', 'cancelled', 'timeout', 'error'];

// job: the server's job with the flags the runners set (timedOut, preempted, stopped); ok: how finishJob ends it;
// wasQueued: the job had not started yet when it ended.
function turnEnd(job, ok, wasQueued) {
  if (ok) return 'ok';
  if (job.timedOut) return 'timeout';
  if (job.preempted) return 'preempted';
  if (job.stopped) return wasQueued ? 'cancelled' : 'stopped';
  return 'error';
}

module.exports = { END_KINDS, turnEnd };