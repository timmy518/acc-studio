'use strict';
const AK = require('../shared-conversation/agent-key'); // the turn keys the fake CLI records, for the model tool routes
// Token-free test of the commit settings (⚙ 커밋 표기, settings tool keys commit.author / commit.credit / commit.owner) in a
// running window: live-view.js as a second instance on port 47877 with the fake CLIs of tests/shared-conversation.
// The page route stores and refuses the same values the models' tool does; every model process (Claude, Codex, Antigravity) gets
// the turn's agent and model and the commit settings in its environment, for the commit-msg hook; a change through the tool
// raises an approval card even in an auto turn, and a malformed owner is refused before any card. No model is called; production
// is not touched (everything lives in a temp folder).
// Usage: node tests/commit-credit/commit-credit-window-test.js [path to a live-view.js]      Exit code 0 = all checks passed.
const { spawn } = require('child_process');
const http = require('http'), fs = require('fs'), os = require('os'), path = require('path');
const FILE = path.resolve(process.argv[2] || path.join(__dirname, '..', '..', 'src', 'server', 'live-view.js'));
const WRAP = path.join(__dirname, '..', 'shared-conversation', 'instance.js');
const PORT = 47877;
const ST = AK.useDir(fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-commit-')));
const WORK = path.join(ST, 'work');
for (const d of [WORK, path.join(ST, 'state')]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(ST, 'state', 'webchat-sessions.json'), JSON.stringify({ byFolder: {}, settings: { autoName: false, snapshots: false, codexRunner: 'exec' } }));
const ENV = ['AGENT_CHAT_AGENT', 'AGENT_CHAT_MODEL', 'AGENT_CHAT_COMMIT_AUTHOR', 'AGENT_CHAT_COMMIT_OWNER', 'AGENT_CHAT_COMMIT_CREDIT'];
const fake = cfg => fs.writeFileSync(path.join(ST, 'fake.json'), JSON.stringify({ args: true, env: ENV, ...cfg }));

let failed = 0; const out = [];
const check = (name, ok, detail) => { out.push(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : '  <- ' + detail}`); if (!ok) failed++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const call = (method, pth, body, timeout = 20000) => new Promise(resolve => {
  const d = body === undefined ? null : JSON.stringify(body);
  const r = http.request({ host: '127.0.0.1', port: PORT, path: pth, method, headers: { 'Content-Type': 'application/json', 'X-Agent-Chat': '1', ...AK.agentHeadersSync(pth, body), ...(d ? { 'Content-Length': Buffer.byteLength(d) } : {}) }, timeout }, x => { let s = ''; x.on('data', c => s += c); x.on('end', () => { let j = null; try { j = JSON.parse(s); } catch (e) { /* not json */ } resolve({ status: x.statusCode, json: j }); }); });
  r.on('error', e => resolve({ status: 0, error: e.code })); r.on('timeout', () => { r.destroy(); resolve({ status: 0, error: 'timeout' }); });
  if (d) r.write(d); r.end();
});
const until = async (pred, ms) => { const t0 = Date.now(); while (Date.now() - t0 < (ms || 30000)) { const hit = await pred(); if (hit) return hit; await sleep(100); } return null; };
const envOf = jobId => { try { return fs.readFileSync(path.join(ST, 'fake-env.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(x => x.job === jobId).map(x => x.env).pop() || null; } catch (e) { return null; } };
const tool = (jobId, body, timeout) => call('POST', '/api/agent/settings', { jobId, ...body }, timeout).then(r => r.json || {});
const cardFor = jobId => call('GET', '/api/approval/list').then(r => ((r.json && r.json.pending) || []).find(a => a.jobId === jobId && a.tool === '설정 변경'));
async function setWithCard(jobId, body, allow) {
  const pending = tool(jobId, { op: 'set', ...body }, 60000);
  const card = await until(() => cardFor(jobId), 15000);
  if (card) await call('POST', '/api/approval/decide', { id: card.id, allow });
  return { card, r: await pending };
}
const commitOf = () => call('GET', '/api/meta').then(r => ((r.json && r.json.settings) || {}).commit);
const send = body => call('POST', '/api/send', { cwd: WORK, mode: 'readonly', resume: false, ...body }).then(r => r.json && r.json.jobId);

(async () => {
  if ((await call('GET', '/api/meta')).status !== 0) { console.error(`port ${PORT} is already in use on this PC; stop whatever uses it and run again`); process.exit(2); }
  fake({ delay: { claude: 60000, codex: 60000, antigravity: 60000 } });
  const server = spawn(process.execPath, [WRAP, FILE, String(PORT)], { cwd: os.homedir(), env: { ...process.env, SHARED_TEST_DIR: ST }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let log = ''; server.stdout.on('data', d => { log += d; }); server.stderr.on('data', d => { log += d; });
  const up = await until(() => new RegExp(':' + PORT).test(log), 20000);
  if (!up) { console.error('the test instance did not start:\n' + log.slice(-800)); try { server.kill(); } catch (e) { /* gone */ } process.exit(2); }
  try {
    // ---- the page's route ----
    let r = await call('POST', '/api/setting', { commit: { owner: 'no address' } });
    check('the page route refuses a malformed owner', r.status === 400 && /이름 <이메일>/.test((r.json || {}).error || ''), JSON.stringify(r.json));
    r = await call('POST', '/api/setting', { commit: { owner: 'Claude <noreply@anthropic.com>' } });
    check('the page route refuses a model address as the owner', r.status === 400, JSON.stringify(r.json));
    check('nothing was stored by the refused requests', (await commitOf()) === undefined, JSON.stringify(await commitOf()));
    // the default (the owner authors, the model follows, credit on) is not stored at all
    const d0 = await send({ agent: 'claude', model: 'claude-opus-5-5', text: '커밋 설정 기본값' });
    const e0 = await until(() => envOf(d0), 15000);
    check('by default a turn is told: owner authors, credit on, owner from the repository', e0 && e0.AGENT_CHAT_COMMIT_AUTHOR === 'owner' && e0.AGENT_CHAT_COMMIT_CREDIT === '' && e0.AGENT_CHAT_COMMIT_OWNER === '', JSON.stringify(e0));
    await call('POST', '/api/stop', { jobId: d0 });
    r = await call('POST', '/api/setting', { commit: { author: 'model', credit: false, owner: '  Set Owner   <set@example.com> ' } });
    check('the page route stores another user\'s choice: author, credit and owner', r.status === 200 && JSON.stringify(await commitOf()) === JSON.stringify({ author: 'model', credit: false, owner: 'Set Owner <set@example.com>' }), JSON.stringify(await commitOf()));
    r = await call('POST', '/api/setting', { commit: { author: 'nobody' } });
    check('an unknown author value is ignored', r.status === 200 && (await commitOf()).author === 'model', JSON.stringify(await commitOf()));

    // ---- every model's process gets the turn's agent and model and the same commit settings ----
    for (const [agent, model] of [['claude', 'claude-opus-5-5'], ['codex', 'gpt-6.2-astra'], ['antigravity', 'gemini-4-neon-xhigh']]) {
      const id = await send({ agent, model, text: `커밋 설정 시험 ${agent}` });
      const e = await until(() => envOf(id), 15000);
      check(`a ${agent} turn gets its agent, model and the commit settings`, e && e.AGENT_CHAT_AGENT === agent && e.AGENT_CHAT_MODEL === model && e.AGENT_CHAT_COMMIT_AUTHOR === 'model' && e.AGENT_CHAT_COMMIT_OWNER === 'Set Owner <set@example.com>' && e.AGENT_CHAT_COMMIT_CREDIT === '0', JSON.stringify(e));
      await call('POST', '/api/stop', { jobId: id });
    }

    // ---- the models' settings tool ----
    const a = await send({ agent: 'claude', mode: 'auto', text: '커밋 설정 바꾸기(자동)' });
    await until(async () => { const x = await tool(a, { op: 'get', key: 'parallel' }); return !x.error; }, 15000);
    const l = await tool(a, { op: 'list', query: 'commit' });
    const keys = (l.window || []).map(x => x.key);
    check('list shows the three commit keys with their values', ['commit.author', 'commit.credit', 'commit.owner'].every(k => keys.includes(k)) && (l.window.find(x => x.key === 'commit.author') || {}).value === 'model', JSON.stringify(l.window || l).slice(0, 300));
    const bad = await tool(a, { op: 'set', key: 'commit.owner', value: 'no address' });
    check('a malformed owner is refused before any approval card', /이름 <이메일>/.test(bad.error || '') && !(await cardFor(a)), JSON.stringify(bad));
    const odd = await tool(a, { op: 'set', key: 'commit.author', value: 'everyone' });
    check('an author value the screen cannot show is refused', /쓸 수 있는 값/.test(odd.error || ''), JSON.stringify(odd));
    let res = await setWithCard(a, { key: 'commit.author', value: 'owner' }, true);
    check('changing the author asks a card even in an auto turn, then applies (the default is not kept)', !!res.card && res.r.ok === true && !('author' in ((await commitOf()) || {})), JSON.stringify(res.r));
    res = await setWithCard(a, { key: 'commit.credit', value: 'true' }, false);
    check('a refused card changes nothing', !!res.card && !res.r.ok && (await commitOf()).credit === false, JSON.stringify(res.r));
    res = await setWithCard(a, { key: 'commit.credit', value: 'true' }, true);
    check('model credit back on is stored as the default (not kept)', res.r.ok === true && !('credit' in ((await commitOf()) || {})), JSON.stringify(await commitOf()));
    res = await setWithCard(a, { key: 'commit.owner', value: '' }, true);
    check('an empty owner goes back to the repository settings; all defaults leave nothing stored', res.r.ok === true && (await commitOf()) === undefined, JSON.stringify(await commitOf()));
    await call('POST', '/api/stop', { jobId: a });
  } finally {
    try { server.kill(); } catch (e) { /* gone */ }
    await sleep(500);
    try { fs.rmSync(ST, { recursive: true, force: true }); } catch (e) { /* a file still open */ }
  }
  console.log(out.join('\n'));
  console.log(failed ? `${failed} check(s) failed` : `all ${out.length} checks passed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('harness error', e); process.exit(2); });
