'use strict';
// Generate a small previous MSI with the shipping component/upgrade IDs.
// Only install-runner.ps1 on a disposable GitHub VM may install this fixture.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const installer = require('../../desktop/installer');

const build = path.resolve(__dirname, '../../desktop/out');
const out = fs.mkdtempSync(path.join(build, 'upgrade-check-'));
const app = path.join(out, 'ACC Studio');
const deps = { wix314: path.join(build, 'deps/wix314') };
const name = 'OlderFixture';
fs.mkdirSync(path.join(app, 'server/desktop'), { recursive: true });
fs.copyFileSync(path.join(build, 'studio.ico'), path.join(out, 'studio.ico'));
fs.copyFileSync(path.join(build, 'ACC Studio/ACC Studio.exe'), path.join(app, 'ACC Studio.exe'));
fs.writeFileSync(path.join(app, 'old-only.txt'), 'obsolete');
fs.writeFileSync(path.join(app, 'server/desktop/engine.js'), '// pre-upgrade fixture\n');
installer({
  deps, app, out, name, version: '0.0.1',
  write: (rel, bytes) => fs.writeFileSync(path.join(out, rel), bytes, { flag: 'wx' }),
  run: (file, args, cwd) => execFileSync(file, args, { cwd, timeout: 60000, windowsHide: true }),
});
console.log(path.join(out, name + '.msi'));
