'use strict';
// Windows x64. All build-only downloads are pinned. Never package the checkout,
// a user profile, installed CLI credentials or the builder's node_modules.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { version } = require('./release.json');
const packages = require('./packages.json');
const { icon } = require('./artwork');
const root = path.resolve(__dirname, '..');
const out = path.join(__dirname, 'out');
const app = path.join(out, 'ACC Studio');
const windowOnly = process.argv.includes('--test-window');
const check = windowOnly || process.argv.includes('--test');
const signature = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const mkdir = dir => fs.mkdirSync(dir, { recursive: true });
const write = (name, data) => fs.writeFileSync(path.join(out, name), data);
function run(cmd, args, cwd = root) {
  execFileSync(cmd, args, { cwd, windowsHide: true, stdio: 'inherit', timeout: 600000 });
}
function copy(from, name) {
  const dest = path.join(app, name);
  mkdir(path.dirname(dest));
  fs.copyFileSync(from, dest);
}

function extract(id, url, digest) {
  const cache = path.join(process.env.LOCALAPPDATA, 'ACC-Desktop-Build');
  mkdir(cache);
  const archive = path.join(cache, id + '.zip');
  if (!fs.existsSync(archive) || signature(archive) !== digest) {
    run('curl.exe', ['-fsSL', '--proto', '=https', '--retry', '3', url, '-o', archive]);
  }
  if (signature(archive) !== digest) throw Error(id + ' failed SHA-256 verification');
  // Extract a fresh, verified tree on each clean build. Never run scripts from downloaded packages.
  const dir = path.join(out, 'deps', id);
  mkdir(dir);
  run(path.join(process.env.SystemRoot, 'System32', 'tar.exe'), ['-xf', archive, '-C', dir]);
  return dir;
}

function compile(compiler, webview, testing) {
  const src = path.join(__dirname, 'windows');
  const files = fs.readdirSync(src).filter(f => f.endsWith('.cs')).sort().map(f => path.join(src, f));
  if (testing) files.push(path.join(root, 'tests', 'desktop', 'WindowTest.cs'));
  const title = testing ? 'WindowTest.exe' : 'ACC Studio.exe';
  const args = ['/nologo', '/target:winexe', '/optimize+', '/platform:x64', '/utf8output',
    '/warnaserror+', '/deterministic', '/codepage:65001', '/langversion:latest',
    '/out:' + path.join(app, title), '/win32icon:' + path.join(out, 'studio.ico'),
    '/win32manifest:' + path.join(out, 'Assembly.manifest'),
    '/reference:System.Windows.Forms.dll,System.Drawing.dll,System.Net.Http.dll,System.Web.Extensions.dll',
    ...['Core', 'WinForms'].map(name => '/reference:' + path.join(webview, 'lib/net462/Microsoft.Web.WebView2.' + name + '.dll')),
    ...['ko.html', 'en.html', 'strings.json'].map(name => '/resource:' + path.join(out, name) + ',' + name),
    path.join(out, 'Version.cs'), ...files];
  if (testing) args.push('/define:INTEGRATION');
  run(compiler, args);
}

function build() {
  if (process.platform !== 'win32' || process.arch !== 'x64' || Number(process.versions.node.split('.')[0]) < 24)
    throw Error('Use Windows and x64 Node.js 24+');
  const clean = dir => {
    if (path.dirname(dir) !== __dirname || path.basename(dir) !== 'out' ||
        fs.lstatSync(dir).isSymbolicLink() || fs.realpathSync(dir) !== path.join(fs.realpathSync(__dirname), 'out'))
      throw Error('Unexpected output directory');
    fs.rmSync(dir, { recursive: true, maxRetries: 3, retryDelay: 300 });
  };
  if (fs.existsSync(out)) clean(out);
  mkdir(app);
  const deps = {};
  for (const [id, values] of Object.entries(packages)) {
    deps[id] = extract(id, ...values);
  }
  const { webview2, roslyn, node } = deps;
  for (const [id, tool] of Object.entries(require('../scripts/tools.json'))) {
    if (!['jj', 'dolt'].includes(id)) continue;
    const { url, sha256 } = tool.files['win32-x64'];
    const dir = extract(id, url, sha256);
    const prefix = id === 'jj' ? dir : path.join(dir, 'dolt-windows-amd64');
    copy(path.join(prefix, id === 'jj' ? 'jj.exe' : 'bin/dolt.exe'), 'server/tools/bin/' + id + '.exe');
    copy(path.join(prefix, id === 'jj' ? 'LICENSE' : 'LICENSES'), 'licenses/' + id + '.txt');
  }
  const nodeRoot = path.join(node, fs.readdirSync(node)[0]);
  copy(path.join(nodeRoot, 'node.exe'), 'server/node.exe');
  copy(path.join(nodeRoot, 'LICENSE'), 'licenses/Node.txt');
  for (const name of ['LICENSE.txt', 'NOTICE.txt']) copy(path.join(webview2, name), 'licenses/WebView2-' + name);
  for (const name of ['Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll'])
    copy(path.join(webview2, 'lib/net462', name), name);
  copy(path.join(webview2, 'build/native/x64/WebView2Loader.dll'), 'WebView2Loader.dll');
  for (const file of ['LICENSE', 'NOTICE']) copy(path.join(root, file), file + '.txt');
  const shared = execFileSync('git', ['ls-files','-z','--','src','web','bin','hooks'], { cwd: root, encoding: 'utf8' })
    .split('\0').filter(Boolean);
  for (const rel of [...shared, 'package.json', 'package-lock.json', 'desktop/engine.js']) {
    const src = path.join(root, rel);
    if (!fs.lstatSync(src).isFile() || /(?:^|\/)\.|\.local\.|\.private\.|\.(?:log|pem|key|db|sqlite)$/i.test(rel))
      throw Error('Unexpected file in package: ' + rel);
    copy(src, 'server/' + rel);
  }
  const npm = process.env.npm_execpath || path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
  run(process.execPath, [npm, 'ci', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund', '--no-bin-links'], path.join(app,'server'));
  fs.unlinkSync(path.join(app, 'server/node_modules/.package-lock.json'));
  write('studio.ico', icon());
  write('Assembly.manifest', fs.readFileSync(path.join(__dirname, 'Assembly.manifest'), 'utf8').replace('@VERSION@', version + '.0'));
  const { render, strings } = require('./render');
  for (const lang of ['ko','en']) write(lang + '.html', render(lang));
  write('strings.json', JSON.stringify(strings));
  write('Version.cs', 'using System.Reflection;\n[assembly: AssemblyTitle("ACC Studio")]\n' +
    '[assembly: AssemblyProduct("ACC Studio Desktop")]\n[assembly: AssemblyVersion("' + version + '.0")]\n');
  const compiler = path.join(roslyn, 'tasks/net472/csc.exe');
  compile(compiler, webview2, false);
  console.log('Desktop ' + version + ' / ACC Studio ' + require('../package.json').version + ': ' + app);
  if (check) {
    if (!windowOnly) run(process.execPath, ['--test', 'tests/desktop/desktop-test.js']);
    compile(compiler, webview2, true);
    try { run(process.execPath, ['tests/desktop/run.js', app]); }
    finally { fs.unlinkSync(path.join(app, 'WindowTest.exe')); }
  }
}
build();
