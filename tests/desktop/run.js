'use strict';
// Launch the compiled WinForms/WebView2 test target on a fresh private profile.
// No browser debug port, real CLI login or live history is required.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { profile } = require('./fixtures');

(async () => {
  const f = await profile();
  const exe = path.join(process.argv[2], 'WindowTest.exe');
  try {
    const child = spawn(exe, [String(f.port)], {
      env: { ...f.env, AGENT_CHAT_CLI_RUNNER: path.join(process.argv[2],'server/node.exe') },
      windowsHide: true, stdio: 'inherit', timeout: 210000,
    });
    const result = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', resolve);
    });
    const report = fs.readFileSync(path.join(f.profile,'test-results.txt'), 'utf8');
    console.log(report);
    if (result !== 0 || !report.includes('PASS complete')) throw Error('Window integration failed: ' + result);
  } finally {
    await f.stop();
    f.clean();
  }
})().catch(e => { console.error(e); process.exitCode = 1; });
