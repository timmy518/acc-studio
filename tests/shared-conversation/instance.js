'use strict';
// Start the real HTTP server with independent CLI processes in a temporary
// profile. The same HTTP suite can supply a JS entry point or a native server.
const path = require('node:path'), fs = require('node:fs'), { spawn } = require('node:child_process');

function fakeBins(st) {
  const dir = path.join(st, 'bin');
  fs.mkdirSync(dir, { recursive: true });
  const fixture = path.join(__dirname, 'fake-cli.js');
  const bins = {};
  for (const [key, agent] of Object.entries({ CLAUDE_BIN: 'claude', CODEX_BIN: 'codex', AGY_BIN: 'antigravity' })) {
    const file = path.join(dir, agent + '.cjs');
    if (!fs.existsSync(file)) {
      const script = '#!/usr/bin/env node\nprocess.argv.splice(2, 0, ' + JSON.stringify(agent) + ');\nrequire(' + JSON.stringify(fixture) + ');\n';
      fs.writeFileSync(file, script, { mode: 0o755 });
    }
    bins[key] = file;
  }
  return bins;
}

function testEnv(input) {
  if (!input.SHARED_TEST_DIR) throw Error('SHARED_TEST_DIR is required');
  const st = path.resolve(input.SHARED_TEST_DIR);
  // These .cjs fixtures exchange mock CLI reports via the temporary profile.
  // Keep sandbox-specific tests on their own runners and honor explicit overrides.
  const env = { ...input, ...fakeBins(st), AGENT_CHAT_CLI_RUNNER: process.execPath, AGENTS_HANDOFF_LOG: path.join(st, 'handoff.jsonl'),
    AGENT_CHAT_SANDBOX_DISABLE: input.AGENT_CHAT_SANDBOX_DISABLE ?? '1',
    AGENTS_STATE_DIR: path.join(st, 'state'), LIVE_VIEW_TOKEN_DIR: path.join(st, 'token'),
    AGENTS_DEFAULT_CWD: path.join(st, 'work'), AGY_PRINT: input.FAKE_ACP === '1' ? '0' : '1' };
  delete env.AGENT_CHAT_LOOP_PID;
  for (const folder of [env.AGENTS_STATE_DIR, env.LIVE_VIEW_TOKEN_DIR]) fs.mkdirSync(folder, { recursive: true });
  if (!fs.existsSync(env.AGENTS_HANDOFF_LOG)) fs.writeFileSync(env.AGENTS_HANDOFF_LOG, '');
  const sessions = path.join(env.AGENTS_STATE_DIR, 'webchat-sessions.json');
  if (!fs.existsSync(sessions)) fs.writeFileSync(sessions, JSON.stringify({byFolder:{},settings:{autoName:false,snapshots:false,codexRunner:'exec'}}));
  if (input.FAKE_ACP === '1') {
    const profile = path.join(st, 'fake-acp-profile');
    fs.mkdirSync(profile, {recursive:true});
    env.USERPROFILE = profile;
    env.HOME = profile;
  }
  return env;
}

function startTestServer(file, port, options = {}) {
  const entry = path.resolve(file), js = /\.[cm]?js$/i.test(entry);
  return spawn(js ? process.execPath : entry, js ? [entry, String(port)] : [String(port)], {
    ...options, env: testEnv(options.env || process.env), windowsHide:true
  });
}

if (require.main === module) {
  const file = path.resolve(process.argv[2]), port = process.argv[3] || '47843';
  const env = testEnv(process.env);
  delete process.env.AGENT_CHAT_LOOP_PID;
  Object.assign(process.env, env);
  process.argv = [process.execPath, file, port];
  require(file);
}
module.exports = { fakeBins, startTestServer };
