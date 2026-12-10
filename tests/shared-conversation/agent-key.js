'use strict';
// The key the server gives each turn's MCP helpers (AGENT_CHAT_KEY). The fake CLI writes it to fake-keys.jsonl beside the test log, so a
// test can call the model tool routes (/api/agent/*, /api/approval/ask) the way that turn's helper does.
//   const AK = require('../shared-conversation/agent-key');
//   const ST = AK.useDir(fs.mkdtempSync(...));                  the folder of the test log (SHARED_TEST_DIR)
//   headers: { ...AK.agentHeadersSync(pth, body) }              in the test's request helper
const fs = require('node:fs'), path = require('node:path');
const dirs = new Set();
function useDir(d) { if (d) dirs.add(d); return d; }
function agentKey(dir, jobId) {
  if (!jobId) return '';
  for (const d of dir ? [dir] : [...dirs]) {
    try {
      for (const l of fs.readFileSync(path.join(d, 'fake-keys.jsonl'), 'utf8').split('\n')) {
        if (!l) continue;
        const x = JSON.parse(l);
        if (x.job === jobId) return x.key;
      }
    } catch (e) { /* not written yet */ }
  }
  return '';
}
// job.start is announced before the CLI process that writes the key is up: wait a little for it
async function agentKeyWait(dir, jobId, ms = 8000) {
  const t0 = Date.now();
  for (;;) {
    const k = agentKey(dir, jobId);
    if (k || Date.now() - t0 > ms) return k;
    await new Promise(r => setTimeout(r, 100));
  }
}
const pause = new Int32Array(new SharedArrayBuffer(4));
function agentKeySync(jobId, ms = 5000) {
  const t0 = Date.now();
  for (;;) {
    const k = agentKey('', jobId);
    if (k || Date.now() - t0 > ms) return k;
    Atomics.wait(pause, 0, 0, 50);
  }
}
const isAgentRoute = p => /^\/api\/(agent\/|approval\/ask)/.test(String(p || ''));
async function agentHeaders(dir, p, body) { return isAgentRoute(p) && body && body.jobId ? { 'X-Agent-Key': await agentKeyWait(dir, body.jobId) } : {}; }
function agentHeadersSync(p, body) { return isAgentRoute(p) && body && body.jobId ? { 'X-Agent-Key': agentKeySync(body.jobId) } : {}; }
module.exports = { useDir, agentKey, agentKeyWait, agentKeySync, agentHeaders, agentHeadersSync };
