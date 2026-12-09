'use strict';
// Checks shared by every way of starting ACC Studio: bin/*.js (npm start, npm run start:pc, npm run lab, npm run worker, ...),
// deploy/start-nas.js and src/server/live-view.js run directly. Built-in modules only, so it can run before anything else loads.
//   * checkNode(): Node.js 24 or later. The work database, the project registry and the backups use the built-in node:sqlite
//     (DatabaseSync.isTransaction exists from Node 24.0 / 22.16; node:sqlite needs no flag from 23.4 / 22.13). Tested on 24.
//   * stripApiKeys(): the three CLIs bill an API account instead of the user's subscription login when one of these variables is
//     set (Claude Code: "the key is always used when present" with -p). The server removes them from its own environment, so no
//     CLI it starts sees them. AGENTCHAT_ALLOW_API_KEYS=1 keeps them for someone who wants to run on API keys.
//     Only names confirmed in each CLI's documentation are listed (code.claude.com/docs/en/env-vars, Codex non-interactive mode,
//     Gemini CLI authentication).
const MIN_NODE_MAJOR = 24;

const BILLING_ENV = [
  // OpenAI / Codex
  'OPENAI_API_KEY', 'CODEX_API_KEY',
  // Anthropic / Claude Code: API keys and tokens
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_AWS_API_KEY', 'ANTHROPIC_FOUNDRY_API_KEY', 'ANTHROPIC_FOUNDRY_AUTH_TOKEN', 'AWS_BEARER_TOKEN_BEDROCK',
  // Claude Code: switches to a cloud provider's billing
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_ANTHROPIC_AWS', 'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD', 'CLAUDE_CODE_USE_MANTLE',
  // Google / Gemini
  'GEMINI_API_KEY', 'GOOGLE_API_KEY',
];

function nodeMajor(version = process.versions.node) { return Number(String(version).replace(/^v/, '').split('.')[0]) || 0; }

// Returns true when this Node is new enough. Otherwise prints what is needed and, unless exit is false, ends the process.
function checkNode({ version = process.versions.node, exit = true, log = console.error } = {}) {
  if (nodeMajor(version) >= MIN_NODE_MAJOR) return true;
  log(`ACC Studio에는 Node.js ${MIN_NODE_MAJOR} 이상이 필요합니다(지금 ${version}). 내장 node:sqlite를 쓰기 때문입니다. https://nodejs.org 에서 Node.js ${MIN_NODE_MAJOR} LTS를 설치한 뒤 다시 실행하세요.\n` +
    `ACC Studio needs Node.js ${MIN_NODE_MAJOR} or later (found ${version}) for the built-in node:sqlite. Install Node.js ${MIN_NODE_MAJOR} LTS from https://nodejs.org and run it again.`);
  if (exit) process.exit(1);
  return false;
}

// Removes the variables above from env (process.env by default) and returns the names it removed. Values are never printed.
function stripApiKeys(env = process.env, { log = console.log } = {}) {
  if (String(env.AGENTCHAT_ALLOW_API_KEYS || '') === '1') return [];
  const removed = BILLING_ENV.filter(k => Object.prototype.hasOwnProperty.call(env, k) && env[k] !== undefined);
  for (const k of removed) delete env[k];
  if (removed.length && log) log(`[ACC Studio] CLI가 구독 대신 API로 과금되지 않게 환경변수를 지웠습니다: ${removed.join(', ')} (그대로 쓰려면 AGENTCHAT_ALLOW_API_KEYS=1)`);
  return removed;
}

module.exports = { MIN_NODE_MAJOR, BILLING_ENV, nodeMajor, checkNode, stripApiKeys };
