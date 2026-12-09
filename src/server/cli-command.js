'use strict';

// Service-managed CLI processes accept either a native executable or a script
// launcher via AGENT_CHAT_CLI_RUNNER. The contract is runner, script, then the original argv.
function cliCommand(bin, args) {
  const runner = process.env.AGENT_CHAT_CLI_RUNNER;
  return runner ? [runner, [bin, ...args]] : [bin, args];
}

module.exports = { cliCommand };
