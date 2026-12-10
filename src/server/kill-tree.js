'use strict';
// Ending a turn or a terminal ends what it started too. On Windows ChildProcess.kill() ends only that one process, so a shell, npm or a dev
// server the CLI launched would keep running after 「중단」; taskkill /T ends the whole tree (as browser-pane.js does for its browser).
// Elsewhere, and when taskkill cannot run, the plain kill.
const { spawn } = require('node:child_process');

function killTree(pid, fallback) {
  const plain = () => { if (fallback) { try { fallback(); } catch (e) { /* gone */ } } };
  if (process.platform !== 'win32' || !pid) return plain();
  try {
    const p = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    p.on('error', plain);
    p.on('exit', code => { if (code !== 0) plain(); }); // 128: already gone; anything else: try the plain kill as well
  } catch (e) { plain(); }
}
// From now on child.kill() ends this child's whole tree; every stop path of the server calls job.child.kill().
function treeKillOn(child) {
  if (!child || typeof child.kill !== 'function') return child;
  const plain = child.kill.bind(child);
  child.kill = sig => {
    if (child.exitCode !== null || child.signalCode !== null) return false;
    killTree(child.pid, () => plain(sig));
    return true;
  };
  return child;
}
module.exports = { killTree, treeKillOn };