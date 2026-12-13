'use strict';

const { treeKillOn } = require('./kill-tree');
const { T } = require('./i18n');

function createCliProcess({
  spawnModel, cleanChildEnv, PORT, jobKey, projEnv, turnTimeoutMs, timeoutLabel,
  handleLine, broadcast, finishJob, claudeFinal, claudeUsage,
}) {
  function finishOnClose(job, code, stderr) {
    if (job.status === 'done') return;
    if (job.claudeHeld && !job.timedOut && !job.stopped && !job.preempted) {
      return finishJob(job, claudeFinal(job));
    }

    const ok = code === 0 && !job.timedOut && !job.stopped;
    let error = null;
    if (job.timedOut) error = T`시간 초과(${timeoutLabel(job.limitMs)})로 중단`;
    else if (job.preempted) error = T('새 요청으로 전환되어 중단');
    else if (job.stopped) error = T('사용자가 중단');
    else if (code !== 0) error = T`종료 코드 ${code}. ${stderr.trim().split('\n').slice(-3).join(' ').slice(0, 400)}`;
    // A Claude process can exit early after reporting partial usage.
    finishJob(job, {
      ok, error: ok ? null : error,
      ...(job.resAcc && job.resAcc.n ? { usage: claudeUsage(job, job.resAcc.last) } : {}),
    });
  }

  // Claude print, Codex exec and Antigravity print each run one child process per turn.
  function startCliProcess(job, bin, args, prompt) {
    let child;
    try {
      child = spawnModel(bin, args, {
        cwd: job.cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
        env: cleanChildEnv({
          AGENT_CHAT_PORT: String(PORT), AGENT_CHAT_JOB: job.id, AGENT_CHAT_KEY: jobKey(job),
          ...projEnv(job), MCP_TOOL_TIMEOUT: process.env.MCP_TOOL_TIMEOUT || '1800000',
        }),
      });
    } catch (e) {
      return finishJob(job, { ok: false, error: T`실행 실패: ${e.message}` });
    }
    job.child = treeKillOn(child);
    try {
      child.stdin.on('error', () => {});
      const input = job.agent === 'antigravity'
        ? JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n'
        : prompt;
      child.stdin.end(input);
    } catch { /* The process may already have closed its input. */ }

    let buf = '', stderr = '';
    job.limitMs = turnTimeoutMs();
    const timer = job.limitMs > 0 ? setTimeout(() => {
      job.timedOut = true;
      try { child.kill(); } catch {}
    }, job.limitMs) : null;

    child.stdout.on('data', d => {
      buf += d.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) handleLine(job, line);
      }
    });
    child.stderr.on('data', d => {
      const t = d.toString('utf8');
      stderr = (stderr + t).slice(-20000);
      // In print mode agy only reports ignored or unavailable modes on stderr.
      if (job.agent === 'antigravity' && job.status !== 'done') {
        for (const line of t.split(/\r?\n/)) {
          if (/^warning:/i.test(line.trim())) {
            broadcast('job.note', { jobId: job.id, note: '⚠ agy ' + line.trim().slice(0, 300) });
          }
        }
      }
    });
    child.on('error', e => {
      clearTimeout(timer);
      finishJob(job, { ok: false, error: T`실행 실패: ${e.message}` });
    });
    child.on('close', code => {
      clearTimeout(timer);
      // A final line without a newline can itself finish the job.
      if (buf.trim()) handleLine(job, buf.trim());
      return finishOnClose(job, code, stderr);
    });
  }

  return { startCliProcess };
}

module.exports = { createCliProcess };
