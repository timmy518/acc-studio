'use strict';
// Loaded before every test file: package.json runs `node --require ./tests/setup-env.js --test ...`, and
// scripts/run-all-tests.js sets the same variable for the suites it starts.
// The tests compare the server's Korean messages. The server's language follows the computer's unless AGENTCHAT_LANG is
// set (src/server/i18n.js), so on an English system the same tests would fail for the wrong reason.
// A value that is already set is kept, so a test can still be run in English on purpose.
if (!process.env.AGENTCHAT_LANG) process.env.AGENTCHAT_LANG = 'ko';
