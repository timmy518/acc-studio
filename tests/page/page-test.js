'use strict';
// Token-free checks of the page that live-view.js serves. Usage: node tests/page/page-test.js [path to a live-view.js]
//   1. the server file parses, and so does the browser script in the HTML page (node --check cannot see inside the string);
//   2. every element id the page script looks up exists, in the markup or in markup the script builds itself.
const fs = require('fs'), os = require('os'), path = require('path');
const { execFileSync } = require('child_process');
const file = process.argv[2] || path.join(__dirname, '..', '..', 'src', 'server', 'live-view.js');
let failed = 0;
const ok = (c, m) => { console.log((c ? 'ok   ' : 'FAIL ') + m); if (!c) failed++; };

try { execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' }); ok(true, 'server file parses'); }
catch (e) { ok(false, 'server file parses: ' + String(e.stderr || e.message).split('\n').slice(0, 6).join(' | ')); }

const { readPage } = require('./read-page');
{
  const page = readPage(file);
  const cut = page.indexOf('<script>'), close = page.lastIndexOf('</script>');
  ok(cut >= 0 && close > cut, 'page has a script block');
  const markup = page.slice(0, Math.max(cut, 0)), script = cut >= 0 ? page.slice(cut + 8, close) : '';

  const tmp = path.join(os.tmpdir(), 'agentchat-page-check-' + process.pid + '.js');
  fs.writeFileSync(tmp, script);
  try { execFileSync(process.execPath, ['--check', tmp], { stdio: 'pipe' }); ok(true, 'page script parses (' + (script.length / 1024).toFixed(0) + ' KB)'); }
  catch (e) { ok(false, 'page script parses: ' + String(e.stderr || e.message).split('\n').slice(0, 8).join(' | ')); }
  try { fs.unlinkSync(tmp); } catch (e) { /* ignore */ }

  const all = [...markup.matchAll(/\sid="([^"]+)"/g)].map(m => m[1]);
  const inMarkup = new Set(all);
  const built = new Set([...script.matchAll(/\sid="([A-Za-z][\w-]*)"/g)].map(m => m[1]));
  for (const m of script.matchAll(/\.id='([A-Za-z][\w-]*)'/g)) built.add(m[1]);
  const used = new Set();
  for (const m of script.matchAll(/\$\('#([A-Za-z][\w-]*)'\)/g)) used.add(m[1]);
  for (const m of script.matchAll(/getElementById\('([A-Za-z][\w-]*)'\)/g)) used.add(m[1]);
  const KNOWN = new Set(['instrGApply', 'instrFApply']); // built by a helper that takes the id as an argument: sel('instrGApply', …)
  const missing = [...used].filter(id => !inMarkup.has(id) && !built.has(id) && !KNOWN.has(id));
  ok(!missing.length, 'every id the script looks up exists (' + used.size + ' looked up)' + (missing.length ? ': missing ' + missing.join(', ') : ''));
  const dup = all.filter((id, i) => all.indexOf(id) !== i);
  ok(!dup.length, 'no duplicate ids in the markup' + (dup.length ? ': ' + dup.join(', ') : ''));
}
console.log(failed ? failed + ' check(s) failed' : 'all checks passed');
process.exit(failed ? 1 : 0);
