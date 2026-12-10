#!/usr/bin/env node
'use strict';
// Installs the optional native tools Jujutsu (jj) and Dolt into <program folder>/tools/bin (AGENTCHAT_TOOLS_DIR/bin when set),
// from their official GitHub releases at the versions the NAS Docker image uses (deploy/Dockerfile), each download checked
// against the SHA-256 written in scripts/tools.json. ACC Studio finds them there by itself (src/studio/ops/studio-bins.js,
// findBin). No administrator rights, no PATH change; deleting the program folder removes them.
// `npm ci` and `npm install` run it at their end (postinstall); `npm run tools` runs it by hand.
//   node scripts/install-tools.js [--force] [--only jj|dolt] [--postinstall] [--manifest <file>]
//   --force        install ACC Studio's own copy even when the tool is already on this PC (PATH, the usual install folders,
//                  STUDIO_BIN_<NAME>) or the same version is already in tools/bin
//   --only <name>  one tool
//   --postinstall  as npm runs it: skipped when CI is set or AGENTCHAT_SKIP_TOOLS=1, and a failure prints a note and exits 0,
//                  so the install itself always goes on (ACC Studio works without these tools)
//   --manifest     another list than scripts/tools.json (tests; "versionArgs": null skips running the installed file)
// What it installed is written to tools/versions.json. Downloads go to tools/.download, which is removed afterwards.
// Console text is plain ASCII English: npm shows it in any console, whatever its code page.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const ROOT = path.resolve(__dirname, '..');
const argv = process.argv.slice(2);
const flag = name => argv.includes(name);
const value = name => { const i = argv.indexOf(name); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : null; };
const postinstall = flag('--postinstall'), force = flag('--force'), only = value('--only');
const manifestFile = value('--manifest') || path.join(__dirname, 'tools.json');
const isWin = process.platform === 'win32';
const toolsDir = process.env.AGENTCHAT_TOOLS_DIR ? path.resolve(process.env.AGENTCHAT_TOOLS_DIR) : path.join(ROOT, 'tools');
const binDir = path.join(toolsDir, 'bin'), dlDir = path.join(toolsDir, '.download'), versionsFile = path.join(toolsDir, 'versions.json');
const say = s => console.log(s);
const mb = n => (n / 1048576).toFixed(1) + ' MB';

function readJson(file, fallback) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } }
const inside = (p, dir) => { const r = path.relative(dir, p); return !!r && !r.startsWith('..') && !path.isAbsolute(r); };
// the tool where ACC Studio would look for it (the same search the server does); null when the search itself cannot load
function foundOnThisPc(name) { try { return require('../src/studio/ops/studio-bins.js').findBin(name); } catch { return null; } }
// Windows 10 and later ship bsdtar, which unpacks .zip too; the tar of Git for Windows may come first on PATH and does not
function tarBin() {
  if (isWin) { const t = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'); if (fs.existsSync(t)) return t; }
  return 'tar';
}
// breadth first: the binary in the unpacked release (jj sits at the top, dolt under dolt-<system>/bin)
function findFile(dir, name) {
  const queue = [dir];
  while (queue.length) {
    const d = queue.shift();
    let list = [];
    try { list = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of list) if (e.isFile() && e.name.toLowerCase() === name.toLowerCase()) return path.join(d, e.name);
    for (const e of list) if (e.isDirectory()) queue.push(path.join(d, e.name));
  }
  return null;
}
async function download(url, file, expect) {
  const res = await fetch(url, { redirect: 'follow', headers: { 'User-Agent': 'acc-studio-install-tools' }, signal: AbortSignal.timeout(15 * 60 * 1000) });
  if (!res.ok || !res.body) throw Error('HTTP ' + res.status + ' for ' + url);
  const hash = crypto.createHash('sha256');
  await pipeline(Readable.fromWeb(res.body), async function* (src) { for await (const chunk of src) { hash.update(chunk); yield chunk; } }, fs.createWriteStream(file));
  const got = hash.digest('hex'), want = String(expect || '').toLowerCase();
  if (got !== want) {
    try { fs.unlinkSync(file); } catch { /* gone */ }
    throw Error('the download does not match its SHA-256 (got ' + got.slice(0, 12) + '..., want ' + want.slice(0, 12) + '...); nothing was installed');
  }
}

async function installOne(id, tool, key, versions) {
  const exe = id + (isWin ? '.exe' : ''), target = path.join(binDir, exe), label = tool.name || id;
  const have = versions[id];
  if (!force && have && have.version === tool.version && fs.existsSync(target)) { say(`  ${id}: ${label} ${tool.version} is already in ${binDir}`); return 'kept'; }
  if (!force) {
    const found = foundOnThisPc(id);
    if (found && !inside(found, binDir)) { say(`  ${id}: found at ${found}; left alone (npm run tools -- --force installs ACC Studio's own copy)`); return 'found'; }
  }
  const file = tool.files && tool.files[key];
  if (!file) { say(`  ${id}: ${label} ${tool.version} has no release file for this system (${key}); install it yourself if you need it`); return 'none'; }
  fs.mkdirSync(dlDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  const archive = path.join(dlDir, path.basename(new URL(file.url).pathname) || id + '-download');
  say(`  ${id}: downloading ${path.basename(archive)}${file.size ? ' (' + mb(file.size) + ')' : ''}`);
  await download(file.url, archive, file.sha256);
  const unpack = path.join(dlDir, id + '-unpacked');
  fs.rmSync(unpack, { recursive: true, force: true });
  fs.mkdirSync(unpack, { recursive: true });
  const t = spawnSync(tarBin(), ['-xf', archive, '-C', unpack], { encoding: 'utf8', windowsHide: true, timeout: 5 * 60 * 1000 });
  if (t.status !== 0) throw Error('could not unpack ' + path.basename(archive) + ': ' + String(t.stderr || t.error || 'exit ' + t.status).trim().slice(0, 300));
  const bin = findFile(unpack, exe);
  if (!bin) throw Error(exe + ' is not in ' + path.basename(archive));
  const tmp = target + '.new';
  fs.copyFileSync(bin, tmp);
  if (!isWin) fs.chmodSync(tmp, 0o755);
  try { fs.renameSync(tmp, target); }
  catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* gone */ }
    throw Error(`could not replace ${target} (${e.code || e.message}); if ACC Studio is running, stop it and run npm run tools again`);
  }
  let shown = '';
  if (Array.isArray(tool.versionArgs)) {
    const r = spawnSync(target, tool.versionArgs, { encoding: 'utf8', windowsHide: true, timeout: 20000 });
    if (r.status !== 0) throw Error(`${exe} was put into ${binDir} but did not run: ` + String(r.stderr || r.error || 'exit ' + r.status).trim().slice(0, 200));
    shown = String(r.stdout || '').trim().split(/\r?\n/)[0];
  }
  versions[id] = { version: tool.version, file: path.basename(archive), sha256: String(file.sha256).toLowerCase(), installed: new Date().toISOString() };
  fs.writeFileSync(versionsFile, JSON.stringify(versions, null, 2) + '\n');
  say(`  ${id}: installed ${target}${shown ? ' (' + shown + ')' : ''}`);
  return 'installed';
}

async function main() {
  const skip = process.env.AGENTCHAT_SKIP_TOOLS === '1' ? 'AGENTCHAT_SKIP_TOOLS=1' : process.env.CI ? 'CI' : '';
  if (postinstall && skip) { say(`ACC Studio tools (jj, Dolt): skipped (${skip}); install them later with: npm run tools`); return 0; }
  const manifest = readJson(manifestFile, null);
  if (!manifest || typeof manifest !== 'object') throw Error('cannot read ' + manifestFile);
  const all = Object.keys(manifest).filter(k => k !== '_'), ids = all.filter(k => !only || k === only);
  if (!ids.length) throw Error('no tool named ' + only + ' (there are: ' + all.join(', ') + ')');
  const key = process.platform + '-' + process.arch;
  say(`ACC Studio tools: ${ids.map(id => (manifest[id].name || id) + ' ' + manifest[id].version).join(', ')} into ${binDir}`);
  const versions = readJson(versionsFile, {}) || {};
  let failed = 0;
  for (const id of ids) {
    try { await installOne(id, manifest[id], key, versions); }
    catch (e) { failed++; say(`  ${id}: could not install: ${e.message}`); }
  }
  fs.rmSync(dlDir, { recursive: true, force: true });
  if (failed) say(postinstall ? '  ACC Studio works without them (they serve the work record\'s jj and Dolt features). Try again later with: npm run tools' : '  Not every tool was installed (see above).');
  return failed && !postinstall ? 1 : 0;
}

main().then(code => { process.exitCode = code; }, e => { say('ACC Studio tools: ' + (e && e.message || e)); process.exitCode = postinstall ? 0 : 1; });
