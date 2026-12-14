'use strict';
// Intentionally no process.exit(). Lingering handles are a test failure.
const path = require('node:path');
const pty = require(path.join(process.argv[2], 'node_modules/node-pty'));
const term = pty.spawn(path.join(process.env.SystemRoot, 'System32', 'cmd.exe'),
  ['/d', '/q', '/c', 'echo ACC_TERMINAL_OK'], { cwd: process.cwd(), env: process.env, cols: 80, rows: 20 });
let output = '';
const limit = setTimeout(() => { term.kill(); throw Error('Terminal timed out'); }, 12000);
term.onData(s => { output += s; });
term.onExit(e => {
  clearTimeout(limit);
  if (e.exitCode !== 0 || !output.includes('ACC_TERMINAL_OK')) throw Error('No terminal output');
  console.log('ACC_TERMINAL_OK');
});
