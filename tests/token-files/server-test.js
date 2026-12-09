'use strict';
// The sign-in password file on a running server, token-free: a live-view.js on port 47891 with the fake CLIs of
// tests/shared-conversation, started four times with LIVE_VIEW_TOKEN_DIR=<temp>\<case>\access:
//   old   only the old folder <temp>\<case>\접속용 비밀번호 with 비밀번호.txt and 읽어주세요.txt (the layout up to 1.3.0)
//   new   only access\password.txt
//   both  access\password.txt and the old folder, each with another password
//   none  nothing yet (and the English screen)
// Each time: the expected password signs a device in (a forwarded request in proxy mode), the files carry the English names
// (access\password.txt, access\README.txt), /api/meta names password.txt, and the sign-in screen points at access\password.txt.
// A hand edit of password.txt is picked up without a restart. No model is called and the production server is not touched.
// Usage: node tests/token-files/server-test.js [path to a live-view.js]      Exit code 0 = all checks passed.
const { spawn } = require('child_process');
const http = require('http'), fs = require('fs'), os = require('os'), path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const FILE = path.resolve(process.argv[2] || path.join(ROOT, 'src', 'server', 'live-view.js'));
const { fakeBins } = require(path.join(ROOT, 'tests', 'shared-conversation', 'instance.js'));
const PORT = 47891;
const OLD_DIR = '접속용 비밀번호', OLD_FILE = '비밀번호.txt', OLD_README = '읽어주세요.txt';
let failed = 0;
const check = (name, ok, detail) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : '  <- ' + detail}`); if (!ok) failed++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const call = (method, pth, { body, headers = {} } = {}) => new Promise(resolve => {
  const d = body === undefined ? null : JSON.stringify(body);
  const r = http.request({ host: '127.0.0.1', port: PORT, path: pth, method, headers: { 'Content-Type': 'application/json', 'X-Agent-Chat': '1', ...headers, ...(d ? { 'Content-Length': Buffer.byteLength(d) } : {}) }, timeout: 8000 }, x => {
    let s = ''; x.setEncoding('utf8'); x.on('data', c => s += c); x.on('end', () => { let j = null; try { j = JSON.parse(s); } catch (e) { /* not json */ } resolve({ status: x.statusCode, text: s, json: j }); });
  });
  r.on('error', e => resolve({ status: 0, error: e.code })); r.on('timeout', () => { r.destroy(); resolve({ status: 0, error: 'timeout' }); });
  if (d) r.write(d); r.end();
});
const AWAY = { 'X-Forwarded-For': '198.51.100.40' }; // another device, through the proxy
const put = (f, text) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
const first = f => { try { return fs.readFileSync(f, 'utf8').split(/\r?\n/)[0].trim(); } catch (e) { return null; } };
const ls = d => { try { return fs.readdirSync(d).sort(); } catch (e) { return null; } };

async function startServer(st, caseDir, lang) {
  const env = { ...process.env, ...fakeBins(st), AGENT_CHAT_CLI_RUNNER: process.execPath, AGENTS_HANDOFF_LOG: path.join(st, 'handoff.jsonl'),
    AGENTS_STATE_DIR: path.join(caseDir, 'state'), LIVE_VIEW_TOKEN_DIR: path.join(caseDir, 'access'), AGENTS_DEFAULT_CWD: path.join(st, 'work'),
    AGY_PRINT: '1', AGENTCHAT_LANG: lang, LIVE_VIEW_PROXY: '1' };
  for (const k of ['AGENT_CHAT_LOOP_PID', 'LIVE_VIEW_TOKEN', 'LIVE_VIEW_AUTH_MODE', 'AGENTCHAT_TRUSTED_PROXIES', 'AGENTCHAT_CLIENT_IP_HEADER', 'AGENTCHAT_TUNNEL_PORT']) delete env[k];
  for (const d of [env.AGENTS_STATE_DIR, env.AGENTS_DEFAULT_CWD]) fs.mkdirSync(d, { recursive: true });
  if (!fs.existsSync(env.AGENTS_HANDOFF_LOG)) fs.writeFileSync(env.AGENTS_HANDOFF_LOG, '');
  fs.writeFileSync(path.join(env.AGENTS_STATE_DIR, 'webchat-sessions.json'), JSON.stringify({ byFolder: {}, settings: { autoName: false, snapshots: false, codexRunner: 'exec' } }));
  const server = spawn(process.execPath, [FILE, String(PORT)], { cwd: os.homedir(), env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const out = { log: '' }; server.stdout.on('data', c => { out.log += c; }); server.stderr.on('data', c => { out.log += c; });
  let up = false; for (let i = 0; i < 80 && !up; i++) { await sleep(250); up = (await call('GET', '/api/meta')).status === 200; }
  if (!up) { try { server.kill(); } catch (e) { /* gone */ } throw Error('the test instance did not start:\n' + out.log.slice(-800)); }
  return { server, out };
}
async function stopServer(s) {
  try { s.server.kill(); } catch (e) { /* gone */ }
  for (let i = 0; i < 40 && (await call('GET', '/api/meta')).status !== 0; i++) await sleep(150);
}

(async () => {
  if ((await call('GET', '/api/meta')).status !== 0) { console.error(`port ${PORT} is already in use on this PC; stop whatever uses it and run again`); process.exit(2); }
  const ST = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-token-files-'));
  const cases = [
    { name: 'old', lang: 'ko', setup: c => { put(path.join(c, OLD_DIR, OLD_FILE), 'pw-old-111\r\n'); put(path.join(c, OLD_DIR, OLD_README), '설명'); }, want: 'pw-old-111', oldGone: true },
    { name: 'new', lang: 'ko', setup: c => { put(path.join(c, 'access', 'password.txt'), 'pw-new-222\r\n'); }, want: 'pw-new-222' },
    { name: 'both', lang: 'ko', setup: c => { put(path.join(c, 'access', 'password.txt'), 'pw-new-333\r\n'); put(path.join(c, OLD_DIR, OLD_FILE), 'pw-old-333\r\n'); }, want: 'pw-new-333', oldKept: true },
    { name: 'none', lang: 'en', setup: () => {}, want: null },
  ];
  try {
    for (const k of cases) {
      const c = path.join(ST, k.name); fs.mkdirSync(c, { recursive: true }); k.setup(c);
      const s = await startServer(ST, c, k.lang);
      try {
        const access = path.join(c, 'access'), pwFile = path.join(access, 'password.txt');
        const want = k.want || first(pwFile);
        check(`${k.name}: password.txt holds the password`, !!want && first(pwFile) === want, `${first(pwFile)} vs ${k.want}`);
        const meta = (await call('GET', '/api/meta')).json || {};
        check(`${k.name}: /api/meta shows that password and access\\password.txt`, meta.token === want && meta.tokenFile === pwFile, JSON.stringify({ token: meta.token, tokenFile: meta.tokenFile }));
        const files = ls(access) || [];
        check(`${k.name}: the folder holds the English names only`, files.includes('password.txt') && files.includes('README.txt') && !files.some(f => /[가-힣]/.test(f)), JSON.stringify(files));
        check(`${k.name}: README.txt is the English and Korean explanation`, /^ACC Studio: password for other devices/.test(fs.readFileSync(path.join(access, 'README.txt'), 'utf8')), '');
        if (k.oldGone) check(`${k.name}: the old folder was moved away`, !fs.existsSync(path.join(c, OLD_DIR)) && /접속 비밀번호 파일: renamed/.test(s.out.log), JSON.stringify(ls(path.join(c, OLD_DIR))));
        if (k.oldKept) check(`${k.name}: the old folder is left untouched`, first(path.join(c, OLD_DIR, OLD_FILE)) === 'pw-old-333', '');
        let r = await call('POST', '/api/login', { body: { token: want }, headers: AWAY });
        check(`${k.name}: another device signs in with that password`, r.status === 200 && r.json && r.json.ok === true, `${r.status} ${r.text.slice(0, 120)}`);
        if (k.name === 'both') {
          r = await call('POST', '/api/login', { body: { token: 'pw-old-333' }, headers: AWAY });
          check('both: the old password does not sign in', r.status !== 200 || !(r.json && r.json.ok), `${r.status}`);
        }
        const page = (await call('GET', '/login', { headers: AWAY })).text || '';
        const hint = (/<p id="hint">([\s\S]*?)<\/p>/.exec(page) || [])[1] || '';
        const shown = ['…', path.basename(c), 'access', 'password.txt'].join(path.sep);
        const lead = k.lang === 'en' ? 'Password: the first line of ' : '비밀번호: 서버 PC의 ';
        check(`${k.name}: the sign-in screen (${k.lang}) points at access\\password.txt`, hint.startsWith(lead) && hint.includes(`<code>${shown}</code>`) && !/비밀번호\.txt|MCP 폴더/.test(page), hint || page.slice(0, 200));
        if (k.name === 'new') { // a hand edit is read again without a restart
          await sleep(30); fs.writeFileSync(pwFile, 'pw-edited-444\r\n');
          r = await call('POST', '/api/login', { body: { token: 'pw-edited-444' }, headers: AWAY });
          check('new: a hand edit of password.txt is picked up', r.status === 200 && r.json && r.json.ok === true, `${r.status} ${r.text.slice(0, 120)}`);
        }
      } finally { await stopServer(s); }
    }
  } catch (e) { console.error(e.message); failed++; }
  try { fs.rmSync(ST, { recursive: true, force: true }); } catch (e) { /* a file may still be held for a moment */ }
  console.log(failed ? `${failed} check(s) failed` : 'all checks passed');
  process.exit(failed ? 1 : 0);
})();
