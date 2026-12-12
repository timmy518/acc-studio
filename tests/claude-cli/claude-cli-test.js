'use strict';
// Token-free test of the Claude model names with versions and the daily Claude CLI update (claude-cli.js and live-view.js: claudeProbe,
// claudeNoteModel, claudeModelList, claudeUpdate, blockedBy 'update'). The picker used to show plain "Opus" and "Fable" whatever the
// CLI ran, and a window that only runs `claude -p` never updated its CLI (it stayed on 2.1.318, where `fable` is Fable 5.1).
// It starts live-view.js as a test instance on port 47861 with the fake CLIs of tests/shared-conversation (instance.js); CLAUDE_BIN
// points at a small file in the temp folder so a "new build" can be simulated by changing it. No model is called and the production
// server is not touched. Three short runs:
//   A  names: the five aliases are read with free `claude -p /cost` runs (no turn in the log, no session), the picker shows
//      "Fable 9.2" and so on, 기본 carries the model as `resolved`; a later turn's init line updates its alias
//   B  update: once the server is idle `claude update` runs, a Claude turn sent meanwhile waits (reason 'update') and starts after
//      it, a restart is refused meanwhile, the new build is read again, and it runs once a day only
//   C  a failed update: the error is kept and Claude turns are not held
// Usage: node tests/claude-cli/claude-cli-test.js [path to a live-view.js]      Exit code 0 = all checks passed.
const { spawn } = require('child_process');
const http = require('http'), fs = require('fs'), os = require('os'), path = require('path');
const FILE = path.resolve(process.argv[2] || path.join(__dirname, '..', '..', 'src', 'server', 'live-view.js'));
const WRAP = path.join(__dirname, '..', 'shared-conversation', 'instance.js');
const PORT = 47861;
const MODELS = { '': 'claude-opus-9-5', fable: 'claude-fable-9-2', opus: 'claude-opus-9-5', sonnet: 'claude-sonnet-9-5', haiku: 'claude-haiku-9-5' };

let failed = 0; const out = [];
const check = (name, ok, detail) => { out.push(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : '  <- ' + detail}`); if (!ok) failed++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (pred, ms) => { const t0 = Date.now(); while (Date.now() - t0 < (ms || 10000)) { const hit = await pred(); if (hit) return hit; await sleep(100); } return null; };
const call = (method, pth, body, timeout) => new Promise(resolve => {
  const d = body === undefined ? null : JSON.stringify(body);
  const r = http.request({ host: '127.0.0.1', port: PORT, path: pth, method, headers: { 'Content-Type': 'application/json', 'X-Agent-Chat': '1', ...(d ? { 'Content-Length': Buffer.byteLength(d) } : {}) }, timeout: timeout || 8000 }, x => { let s = ''; x.on('data', c => s += c); x.on('end', () => { let j = null; try { j = JSON.parse(s); } catch (e) { /* not json */ } resolve({ status: x.statusCode, json: j }); }); });
  r.on('error', e => resolve({ status: 0, error: e.code })); r.on('timeout', () => { r.destroy(); resolve({ status: 0, error: 'timeout' }); });
  if (d) r.write(d); r.end();
});
const meta = async () => (await call('GET', '/api/meta')).json || {};
const named = m => Object.fromEntries(((m.models || {}).claude || []).map(x => [x.slug, x]));
const lines = (ST, f) => { try { return fs.readFileSync(path.join(ST, f), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch (e) { return []; } };

function folder(fake, seed) {
  const ST = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-claudecli-'));
  for (const d of ['state', 'work', 'bin']) fs.mkdirSync(path.join(ST, d), { recursive: true });
  fs.writeFileSync(path.join(ST, 'state', 'webchat-sessions.json'), JSON.stringify({ byFolder: {}, settings: { autoName: false, snapshots: false, codexRunner: 'exec' } }));
  const bin = require(WRAP).fakeBins(ST).CLAUDE_BIN;
  if (seed) { const s = fs.statSync(bin); fs.writeFileSync(path.join(ST, 'state', 'claude-models.json'), JSON.stringify({ ...seed, stamp: `${s.size}:${Math.round(s.mtimeMs)}` })); }
  fs.writeFileSync(path.join(ST, 'fake.json'), JSON.stringify(typeof fake === 'function' ? fake(bin) : fake));
  return { ST, bin };
}
async function start(ST, bin, extra) {
  const env = { ...process.env }; for (const k of Object.keys(env)) if (/^(CLAUDE|ANTHROPIC)/i.test(k)) delete env[k];
  Object.assign(env, { SHARED_TEST_DIR: ST, CLAUDE_BIN: bin, CLAUDE_CONFIG_DIR: path.join(ST, 'state') }, extra);
  const server = spawn(process.execPath, [WRAP, FILE, String(PORT)], { cwd: os.homedir(), env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const run = { server, log: '', exited: null, events: [] };
  server.stdout.on('data', d => { run.log += d; }); server.stderr.on('data', d => { run.log += d; });
  run.closed = new Promise(r => server.on('close', c => { run.exited = c; r(c); }));
  if (!await until(() => new RegExp(':' + PORT).test(run.log), 15000)) { console.error('the test instance did not start:\n' + run.log.slice(-600)); try { server.kill(); } catch (e) { /* gone */ } process.exit(2); }
  http.get({ host: '127.0.0.1', port: PORT, path: '/api/events' }, res => { let buf = ''; res.on('error', () => {}); res.on('data', d => { buf += d.toString('utf8'); let i; while ((i = buf.indexOf('\n\n')) >= 0) { const part = buf.slice(0, i); buf = buf.slice(i + 2); const ev = (part.match(/^event: (.*)$/m) || [])[1], data = (part.match(/^data: (.*)$/m) || [])[1]; if (ev && data) { try { run.events.push({ ev, d: JSON.parse(data) }); } catch (e) { /* skip */ } } } }); }).on('error', () => {});
  return run;
}
async function stop(run, ST) {
  if (run.exited === null) { try { run.server.kill(); } catch (e) { /* gone */ } await Promise.race([run.closed, sleep(3000)]); }
  await sleep(300); try { fs.rmSync(ST, { recursive: true, force: true }); } catch (e) { /* leave it to the temp folder */ }
}
const done = (run, id) => run.events.find(x => x.ev === 'job.done' && x.d.jobId === id);

(async () => {
  if ((await call('GET', '/api/meta')).status !== 0) { console.error(`port ${PORT} is already in use on this PC; stop whatever uses it and run again`); process.exit(2); }

  // ---- A: the aliases are read for free, the picker shows the versions, a turn's init line updates its alias ----
  let { ST, bin } = folder({ models: MODELS, args: true, delay: { claude: 200, cost: 80 } });
  let run = await start(ST, bin, { CLAUDE_PROBE_START_MS: '300', CLAUDE_AUTO_UPDATE: '0' });
  const m1 = await until(async () => { const n = named(await meta()); return n.haiku && n.haiku.name === 'Haiku 9.5' && n.fable && n.fable.name === 'Fable 9.2' ? n : null; }, 15000) || named(await meta());
  check('A: the picker names each alias with the model it runs (Fable 9.2, Opus 9.5, Sonnet 9.5, Haiku 9.5)', ['fable:Fable 9.2', 'opus:Opus 9.5', 'sonnet:Sonnet 9.5', 'haiku:Haiku 9.5'].every(p => { const [s, n] = p.split(':'); return m1[s] && m1[s].name === n; }), JSON.stringify(m1));
  check('A: 기본 keeps its name and carries the model the CLI picks by itself', m1[''] && m1[''].name === '기본' && m1[''].resolved === 'Opus 9.5' && m1[''].id === 'claude-opus-9-5', JSON.stringify(m1['']));
  const probes = lines(ST, 'fake-probe.jsonl');
  check('A: one free run per alias, five in all', probes.length === 5 && new Set(probes.map(p => p.alias)).size === 5, JSON.stringify(probes.map(p => p.alias)));
  check('A: each run is `claude -p /cost` with no saved session, no MCP servers and a one-turn cap', probes.every(p => ['-p', '/cost', '--no-session-persistence', '--strict-mcp-config', '--max-turns', 'stream-json'].every(x => p.args.includes(x))), JSON.stringify(probes[0]));
  check('A: 기본 is read without --model, the others with their alias', probes.every(p => p.alias ? p.args.includes('--model') : !p.args.includes('--model')), JSON.stringify(probes.map(p => p.args.join(' '))));
  const strayTurns = lines(ST, 'fake-args.jsonl').filter(x => x.who === 'claude'), strayLog = lines(ST, 'handoff.jsonl').filter(x => x.agent === 'claude');
  check('A: the runs leave nothing in the log or among the turns', !strayTurns.length && !strayLog.length, JSON.stringify(strayTurns.concat(strayLog)).slice(0, 300));
  let stored = {}; try { stored = JSON.parse(fs.readFileSync(path.join(ST, 'state', 'claude-models.json'), 'utf8')); } catch (e) { /* checked below */ }
  check('A: what was read is stored per build of the executable', stored.ids && stored.ids.fable === 'claude-fable-9-2' && stored.version === '9.9.9' && /^\d+:\d+$/.test(stored.stamp || ''), JSON.stringify(stored));
  check('A: /api/meta reports the CLI version', ((await meta()).claudeCli || {}).version === '9.9.9', JSON.stringify((await meta()).claudeCli));
  // a turn on `sonnet` whose init line names a newer Sonnet
  fs.writeFileSync(path.join(ST, 'fake.json'), JSON.stringify({ models: { ...MODELS, sonnet: 'claude-sonnet-9-6' }, args: true, delay: { claude: 200, cost: 80 } }));
  const sent = (await call('POST', '/api/send', { agent: 'claude', text: '이름 시험', cwd: path.join(ST, 'work'), mode: 'safe', model: 'sonnet', resume: false })).json || {};
  await until(() => done(run, sent.jobId), 10000);
  const m2 = await until(async () => { const n = named(await meta()); return n.sonnet && n.sonnet.name === 'Sonnet 9.6' ? n : null; }, 5000);
  check('A: a turn\'s init line updates the name of the alias it ran with', !!m2, JSON.stringify(named(await meta()).sonnet));
  check('A: and does not start more runs (all aliases are known)', lines(ST, 'fake-probe.jsonl').length === 5, String(lines(ST, 'fake-probe.jsonl').length));
  await stop(run, ST);

  // ---- B: the daily update holds Claude turns and restarts, then the new build is read again ----
  const OLD = { '': 'claude-opus-9-5', fable: 'claude-fable-9-1', opus: 'claude-opus-9-5', sonnet: 'claude-sonnet-9-5', haiku: 'claude-haiku-9-5' };
  ({ ST, bin } = folder(b => ({ models: MODELS, delay: { claude: 200, cost: 50, update: 3000 }, touchBin: b }), { version: '9.9.8', ids: OLD, updateAt: 0 }));
  run = await start(ST, bin, { CLAUDE_UPDATE_START_MS: '1200', CLAUDE_UPDATE_CHECK_MS: '400', CLAUDE_PROBE_START_MS: '600000' });
  check('B: names stored for this build are shown at once (Fable 9.1)', (named(await meta()).fable || {}).name === 'Fable 9.1', JSON.stringify(named(await meta()).fable));
  const upd = await until(async () => { const m = await meta(); return m.claudeCli && m.claudeCli.updating ? m : null; }, 10000);
  check('B: once the server is idle `claude update` runs', !!upd && !!await until(() => lines(ST, 'fake-update.jsonl').length === 1, 2000), JSON.stringify((await meta()).claudeCli));
  check('B: while it runs the server reports itself busy with it (a restart is refused)', upd && upd.busy === 'Claude CLI를 업데이트하는 중입니다', upd && upd.busy);
  const r409 = await call('POST', '/api/restart', {});
  check('B: POST /api/restart is refused while it runs, for that reason', r409.status === 409 && (r409.json || {}).error === 'Claude CLI를 업데이트하는 중입니다', r409.status + ' ' + JSON.stringify(r409.json));
  const held = (await call('POST', '/api/send', { agent: 'claude', text: '업데이트 중 시험', cwd: path.join(ST, 'work'), mode: 'safe', resume: false })).json || {};
  const q = await until(() => run.events.find(x => x.ev === 'job.queued' && x.d.jobId === held.jobId), 3000);
  check('B: a Claude turn sent meanwhile waits with reason "update"', q && q.d.reason === 'update', JSON.stringify(q && q.d));
  check('B: and has not started yet', !run.events.find(x => x.ev === 'job.start' && x.d.jobId === held.jobId));
  const fin = await until(() => done(run, held.jobId), 15000);
  check('B: after the update the waiting turn runs and finishes', fin && fin.d.ok !== false, JSON.stringify(fin && fin.d).slice(0, 200));
  const after = await meta();
  check('B: the update is recorded (9.9.8 → 9.9.9, no error)', after.claudeCli && after.claudeCli.updating === false && after.claudeCli.updated && after.claudeCli.updated.from === '9.9.8' && after.claudeCli.updated.to === '9.9.9' && !after.claudeCli.updateError, JSON.stringify(after.claudeCli));
  const m3 = await until(async () => { const n = named(await meta()); return n.fable && n.fable.name === 'Fable 9.2' && n.haiku && n.haiku.name === 'Haiku 9.5' ? n : null; }, 15000);
  check('B: the new build of the executable is read again (Fable 9.1 → 9.2)', !!m3, JSON.stringify(named(await meta()).fable));
  // the turn that waited ran on 기본 right after the update, and its init line already named that alias for the new build
  let st2 = {}; try { st2 = JSON.parse(fs.readFileSync(path.join(ST, 'state', 'claude-models.json'), 'utf8')); } catch (e) { /* checked below */ }
  const reread = lines(ST, 'fake-probe.jsonl').map(p => p.alias);
  check('B: every alias is known again for the new build: read by a free run or named by that turn', Object.keys(MODELS).every(k => (st2.ids || {})[k] === MODELS[k]) && ['fable', 'opus', 'sonnet', 'haiku'].every(k => reread.includes(k)) && new Set(reread).size === reread.length, JSON.stringify({ ids: st2.ids, reread }));
  await sleep(1500);
  check('B: the update runs once a day only (no second run on later checks)', lines(ST, 'fake-update.jsonl').length === 1, String(lines(ST, 'fake-update.jsonl').length));
  await stop(run, ST);

  // ---- C: a failed update keeps its error and does not hold Claude turns ----
  ({ ST, bin } = folder({ models: MODELS, delay: { claude: 200, cost: 50, update: 200 }, updateFail: true }, { version: '9.9.8', ids: MODELS, updateAt: 0 }));
  run = await start(ST, bin, { CLAUDE_UPDATE_START_MS: '600', CLAUDE_UPDATE_CHECK_MS: '300', CLAUDE_PROBE_START_MS: '600000' });
  const bad = await until(async () => { const m = await meta(); return m.claudeCli && m.claudeCli.updateError ? m : null; }, 10000);
  check('C: a failed update keeps what the CLI said', bad && /fake update failure/.test(bad.claudeCli.updateError) && bad.claudeCli.updating === false, JSON.stringify((await meta()).claudeCli));
  const t2 = (await call('POST', '/api/send', { agent: 'claude', text: '실패 뒤 시험', cwd: path.join(ST, 'work'), mode: 'safe', resume: false })).json || {};
  const f2 = await until(() => done(run, t2.jobId), 10000);
  check('C: Claude turns run right after it', f2 && f2.d.ok !== false && !run.events.find(x => x.ev === 'job.queued' && x.d.jobId === t2.jobId), JSON.stringify(f2 && f2.d).slice(0, 200));
  await sleep(1000);
  check('C: and it is not retried before the day is over', lines(ST, 'fake-update.jsonl').length === 1, String(lines(ST, 'fake-update.jsonl').length));
  await stop(run, ST);

  console.log(out.join('\n'));
  console.log(failed ? `\n${failed} check(s) failed` : `\nall ${out.length} checks passed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e && e.stack || e); process.exit(2); });
