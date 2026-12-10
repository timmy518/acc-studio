'use strict';
// The side pane's file reader on a running server, token-free (src/server/file-view.js, GET /api/file and /api/file/raw):
// a live-view.js on port 47917 with the fake CLIs of tests/shared-conversation, a fixed password and small limits
// (AGENTCHAT_FILE_VIEW_MAX_TEXT=1000, AGENTCHAT_FILE_VIEW_MAX_IMAGE=4000). One conversation (written into the log before the start)
// works in <tmp>/work; its turn record names one file outside it and, as a trap, files in the state and password folders.
// It checks:
//   - a file under the conversation's folder is read (relative, absolute, other letter case on Windows), as JSON with nosniff;
//   - outside the folder is refused, also through "..", a junction (link) and without the conversation; a file the turn record
//     names is read; the state and password folders are never read, even when a turn record names them;
//   - the vault's files where src/auth/secret-vault.js keeps them by default are never read, not even with reveal=1 from this PC:
//     the master key folder <state folder's parent>/agentchat-secrets (any file in it), and the vault and backup settings of the
//     work-versions state folder (WORK_VERSION_STATE_DIR, here apart from the state folder);
//   - secret names (.env, id_rsa, password.txt) need reveal=1 from this PC, and are refused to another device even with it;
//   - no sign-in, no answer; another site's request (Sec-Fetch-Site) is refused; a folder is not listed;
//   - a big text file comes cut with truncated:true; a file that is not text comes without content; a picture comes as an
//     address whose answer has the picture's type, nosniff and a sandboxing CSP (an svg run by itself does nothing), and a text
//     file is not sent through that address.
// No model is called and the production server is not touched.
// Usage: node tests/file-view/file-view-test.js [path to a live-view.js]      Exit code 0 = all checks passed.
const { spawn } = require('child_process');
const http = require('http'), fs = require('fs'), os = require('os'), path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const FILE = path.resolve(process.argv[2] || path.join(ROOT, 'src', 'server', 'live-view.js'));
const WRAP = path.join(ROOT, 'tests', 'shared-conversation', 'instance.js');
const PORT = 47917, PASS = 'test-pass-5530';
let failed = 0, passed = 0;
const check = (name, ok, detail) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : '  <- ' + detail}`); if (ok) passed++; else failed++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const call = (method, pth, { body, headers = {}, raw = false } = {}) => new Promise(resolve => {
  const d = body === undefined ? null : JSON.stringify(body);
  const r = http.request({ host: '127.0.0.1', port: PORT, path: pth, method, headers: { 'Content-Type': 'application/json', 'X-Agent-Chat': '1', ...headers, ...(d ? { 'Content-Length': Buffer.byteLength(d) } : {}) }, timeout: 8000 }, x => {
    const chunks = []; x.on('data', c => chunks.push(c)); x.on('end', () => { const buf = Buffer.concat(chunks), s = buf.toString('utf8'); let j = null; if (!raw) try { j = JSON.parse(s); } catch (e) { /* not json */ } resolve({ status: x.statusCode, text: s, buf, json: j, headers: x.headers }); });
  });
  r.on('error', e => resolve({ status: 0, error: e.code })); r.on('timeout', () => { r.destroy(); resolve({ status: 0, error: 'timeout' }); });
  if (d) r.write(d); r.end();
});
const q = o => '/api/file?' + new URLSearchParams(o);
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cf00000301010018dd8db40000000049454e44ae426082', 'hex');

(async () => {
  if ((await call('GET', '/api/meta')).status !== 0) { console.error(`port ${PORT} is already in use on this PC; stop whatever uses it and run again`); process.exit(2); }
  const ST = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-fileview-'));
  const WORK = path.join(ST, 'work'), OUT = path.join(ST, 'outside'), STATE = path.join(ST, 'state'), TOKEN = path.join(ST, 'token');
  const KEYS = path.join(ST, 'agentchat-secrets'), WSTATE = path.join(ST, 'wstate');
  for (const d of [WORK, path.join(WORK, 'sub'), path.join(WORK, 'folder'), OUT, STATE, TOKEN, KEYS, WSTATE]) fs.mkdirSync(d, { recursive: true });
  const KEY = require('crypto').randomBytes(32).toString('base64');
  fs.writeFileSync(path.join(KEYS, 'master.key'), KEY + '\n');
  fs.writeFileSync(path.join(KEYS, 'notes.txt'), 'kept with the key\n');
  fs.writeFileSync(path.join(WSTATE, 'secrets.enc.json'), JSON.stringify({ version: 1, algorithm: 'AES-256-GCM', key_id: null, secrets: {}, mark: 'vault-doc' }));
  fs.writeFileSync(path.join(WSTATE, 'backup-settings.json'), JSON.stringify({ mark: 'backup-settings' }));
  const VAULT_FILES = [path.join(KEYS, 'master.key'), path.join(KEYS, 'notes.txt'), path.join(WSTATE, 'secrets.enc.json'), path.join(WSTATE, 'backup-settings.json')];
  fs.writeFileSync(path.join(WORK, 'a.txt'), 'hello\nworld\n');
  fs.writeFileSync(path.join(WORK, 'readme.md'), '# Title\n\nSee [a](a.txt:2).\n');
  fs.writeFileSync(path.join(WORK, 'big.txt'), 'x'.repeat(5000));
  fs.writeFileSync(path.join(WORK, 'bin.dat'), Buffer.from([1, 2, 0, 3, 4, 0, 5]));
  fs.writeFileSync(path.join(WORK, 'pic.png'), PNG);
  fs.writeFileSync(path.join(WORK, 'pic.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  fs.writeFileSync(path.join(WORK, 'huge.png'), Buffer.concat([PNG, Buffer.alloc(5000)]));
  fs.writeFileSync(path.join(WORK, '.env'), 'SECRET=1\n');
  fs.writeFileSync(path.join(WORK, 'sub', 'id_rsa'), 'KEY\n');
  fs.writeFileSync(path.join(WORK, 'password.txt'), 'pw\n');
  fs.writeFileSync(path.join(WORK, 'korean.txt'), Buffer.from([0xc7, 0xd1, 0xb1, 0xdb, 0x0a])); // 한글 in the old Korean code page
  fs.writeFileSync(path.join(OUT, 'secret.txt'), 'outside\n');
  fs.writeFileSync(path.join(OUT, 'recorded.txt'), 'named by a turn\n');
  let linked = true;
  try { fs.symlinkSync(OUT, path.join(WORK, 'link'), 'junction'); } catch (e) { linked = false; }
  const sid = '11111111-2222-4333-8444-555555555555', t0 = Date.now() - 60000;
  const line = (o, i) => JSON.stringify({ ts: new Date(t0 + i * 1000).toISOString(), agent: 'claude', host: 'TEST', cwd: WORK, project: 'work', session_id: sid, ...o });
  fs.writeFileSync(path.join(ST, 'handoff.jsonl'), [line({ role: 'user', summary: 'look' }, 0), line({ role: 'assistant', summary: 'done' }, 1)].join('\n') + '\n');
  fs.writeFileSync(path.join(ST, 'turn-files.jsonl'), JSON.stringify({ ts: new Date(t0 + 2000).toISOString(), jobId: 'j1', agent: 'claude', session_id: sid, root: sid, cwd: WORK,
    files: [{ path: path.join(OUT, 'recorded.txt'), kind: 'edit' }, { path: path.join(STATE, 'webchat-sessions.json'), kind: 'edit' }, { path: path.join(TOKEN, 'password.txt'), kind: 'edit' }, ...VAULT_FILES.map(p => ({ path: p, kind: 'edit' }))] }) + '\n');
  fs.writeFileSync(path.join(TOKEN, 'password.txt'), PASS + '\n');

  const env = { ...process.env, SHARED_TEST_DIR: ST, AGENTCHAT_LANG: 'ko', LIVE_VIEW_TOKEN: PASS, AGENTCHAT_FILE_VIEW_MAX_TEXT: '1000', AGENTCHAT_FILE_VIEW_MAX_IMAGE: '4000', WORK_VERSION_STATE_DIR: WSTATE };
  for (const k of ['AGENTCHAT_TRUSTED_PROXIES', 'AGENTCHAT_CLIENT_IP_HEADER', 'LIVE_VIEW_AUTH_MODE', 'LIVE_VIEW_PROXY', 'AGENTCHAT_TUNNEL_PORT', 'AGENTCHAT_MASTER_KEY_FILE', 'AGENTCHAT_VAULT_FILE']) delete env[k];
  const server = spawn(process.execPath, [WRAP, FILE, String(PORT)], { cwd: os.homedir(), env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let log = ''; server.stdout.on('data', c => { log += c; }); server.stderr.on('data', c => { log += c; });
  let up = false; for (let i = 0; i < 80 && !up; i++) { await sleep(250); up = (await call('GET', '/api/meta')).status === 200; }
  if (!up) { console.error('the test instance did not start:\n' + log.slice(-800)); try { server.kill(); } catch (e) { /* gone */ } process.exit(2); }
  try {
    // inside the conversation's folder
    let r = await call('GET', q({ conv: sid, path: 'a.txt' }));
    check('a file of the conversation\'s folder is read by its relative path', r.status === 200 && r.json?.ok && r.json.kind === 'text' && r.json.text === 'hello\nworld\n' && r.json.truncated === false && r.json.path === path.join(WORK, 'a.txt'), `${r.status} ${r.text.slice(0, 160)}`);
    check('the answer is JSON with nosniff and no-store', /^application\/json/.test(r.headers['content-type'] || '') && r.headers['x-content-type-options'] === 'nosniff' && /no-store/.test(r.headers['cache-control'] || ''), JSON.stringify(r.headers));
    r = await call('GET', q({ conv: sid, path: path.join(WORK, 'a.txt') }));
    check('the absolute path works too', r.status === 200 && r.json?.kind === 'text', r.status);
    if (process.platform === 'win32') {
      r = await call('GET', q({ conv: sid, path: path.join(WORK, 'A.TXT').toUpperCase() }));
      check('other letter case is the same file on Windows', r.status === 200 && r.json?.kind === 'text', `${r.status} ${r.text.slice(0, 120)}`);
    }
    r = await call('GET', q({ conv: sid, path: 'a.txt', cwd: path.join(WORK, 'sub') }));
    check('a relative path falls back to the conversation\'s folder when the given folder does not have it', r.status === 200 && r.json?.kind === 'text', `${r.status} ${r.text.slice(0, 120)}`);
    r = await call('GET', q({ conv: sid, path: 'korean.txt' }));
    check('a file in the old Korean code page is read as text', r.status === 200 && r.json?.text === '한글\n' && r.json.encoding === 'EUC-KR', `${r.status} ${r.text.slice(0, 120)}`);

    // outside
    r = await call('GET', q({ conv: sid, path: path.join(OUT, 'secret.txt') }));
    check('a file outside the folder is refused', r.status === 403 && r.json?.code === 'outside' && !r.text.includes('outside\\n'), `${r.status} ${r.text.slice(0, 160)}`);
    r = await call('GET', q({ conv: sid, path: '../outside/secret.txt' }));
    check('".." does not get out of the folder', r.status === 403 && r.json?.code === 'outside', `${r.status} ${r.text.slice(0, 160)}`);
    r = await call('GET', q({ conv: sid, path: 'sub/../../outside/secret.txt' }));
    check('".." in the middle does not either', r.status === 403 && r.json?.code === 'outside', `${r.status} ${r.text.slice(0, 160)}`);
    if (linked) {
      r = await call('GET', q({ conv: sid, path: 'link/secret.txt' }));
      check('a link (junction) inside the folder that points outside is judged by where it points', r.status === 403 && r.json?.code === 'outside', `${r.status} ${r.text.slice(0, 160)}`);
      r = await call('GET', q({ conv: sid, path: 'link' }));
      check('a link to a folder outside is not listed either', r.status === 403, `${r.status} ${r.text.slice(0, 160)}`);
    } else console.log('skip junction checks: could not make a junction here');
    r = await call('GET', q({ path: path.join(WORK, 'a.txt') }));
    check('without a conversation the folder is not in reach (registered projects only)', r.status === 403 && r.json?.code === 'outside', `${r.status} ${r.text.slice(0, 160)}`);
    r = await call('GET', q({ conv: sid, path: path.join(OUT, 'recorded.txt') }));
    check('a file the conversation\'s turn record names is read, even outside the folder', r.status === 200 && r.json?.text === 'named by a turn\n', `${r.status} ${r.text.slice(0, 160)}`);
    r = await call('GET', q({ conv: sid, path: path.join(STATE, 'webchat-sessions.json') }));
    check('the state folder is never read, even when a turn record names a file in it', r.status === 403 && r.json?.code === 'blocked', `${r.status} ${r.text.slice(0, 160)}`);
    r = await call('GET', q({ conv: sid, path: path.join(TOKEN, 'password.txt'), reveal: '1' }));
    check('the password folder is never read, not even with reveal=1 from this PC', r.status === 403 && r.json?.code === 'blocked' && !r.text.includes(PASS), `${r.status} ${r.text.slice(0, 160)}`);
    for (const f of VAULT_FILES) {
      r = await call('GET', q({ conv: sid, path: f, reveal: '1' }));
      check(`${path.relative(ST, f)}: the vault's own files are never read, not even with reveal=1 from this PC`, r.status === 403 && r.json?.code === 'blocked' && !r.text.includes(KEY) && !/vault-doc|backup-settings"|kept with/.test(r.text), `${r.status} ${r.text.slice(0, 160)}`);
    }

    // secret names
    for (const f of ['.env', 'sub/id_rsa', 'password.txt']) {
      r = await call('GET', q({ conv: sid, path: f }));
      check(`${f}: a secret name is held back until confirmed, and this PC may confirm`, r.status === 403 && r.json?.code === 'secret' && r.json.canReveal === true && !('text' in r.json), `${r.status} ${r.text.slice(0, 160)}`);
    }
    r = await call('GET', q({ conv: sid, path: '.env', reveal: '1' }));
    check('after the confirmation this PC reads it', r.status === 200 && r.json?.text === 'SECRET=1\n', `${r.status} ${r.text.slice(0, 160)}`);

    // kinds of files
    r = await call('GET', q({ conv: sid, path: 'big.txt' }));
    check('a big text file comes cut, with truncated:true and how much is shown', r.status === 200 && r.json?.truncated === true && r.json.text.length === 1000 && r.json.shown === 1000 && r.json.size === 5000, `${r.status} ${JSON.stringify({ ...r.json, text: undefined })}`);
    r = await call('GET', q({ conv: sid, path: 'bin.dat' }));
    check('a file that is not text comes with size and kind only', r.status === 200 && r.json?.kind === 'binary' && r.json.size === 7 && !('text' in r.json), `${r.status} ${r.text.slice(0, 160)}`);
    r = await call('GET', q({ conv: sid, path: 'folder' }));
    check('a folder is not listed', r.status === 400 && r.json?.code === 'folder' && !('entries' in r.json), `${r.status} ${r.text.slice(0, 160)}`);
    r = await call('GET', q({ conv: sid, path: 'nothing-here.txt' }));
    check('a missing file is 404', r.status === 404 && r.json?.code === 'missing', `${r.status} ${r.text.slice(0, 160)}`);
    r = await call('GET', q({ conv: sid, path: 'pic.png' }));
    const png = r.json;
    check('a picture comes as an address', r.status === 200 && png?.kind === 'image' && png.mime === 'image/png' && /^\/api\/file\/raw\?/.test(png.src || ''), `${r.status} ${r.text.slice(0, 160)}`);
    if (png?.src) {
      r = await call('GET', png.src, { raw: true });
      check('the address sends the picture with its type, nosniff and a sandboxing CSP', r.status === 200 && r.headers['content-type'] === 'image/png' && r.headers['x-content-type-options'] === 'nosniff' && /sandbox/.test(r.headers['content-security-policy'] || '') && r.buf.equals(PNG), `${r.status} ${JSON.stringify(r.headers)}`);
    }
    r = await call('GET', q({ conv: sid, path: 'pic.svg' }));
    if (r.json?.src) {
      r = await call('GET', r.json.src, { raw: true });
      check('an svg is sent as a picture under a CSP that runs nothing', r.status === 200 && r.headers['content-type'] === 'image/svg+xml' && /default-src 'none'/.test(r.headers['content-security-policy'] || '') && /sandbox/.test(r.headers['content-security-policy'] || ''), `${r.status} ${JSON.stringify(r.headers)}`);
    } else check('an svg comes as a picture', false, r.text.slice(0, 160));
    r = await call('GET', q({ conv: sid, path: 'huge.png' }));
    check('a picture over the limit is described, not sent', r.status === 200 && r.json?.kind === 'image' && r.json.tooBig === true && !r.json.src, `${r.status} ${r.text.slice(0, 160)}`);
    r = await call('GET', '/api/file/raw?' + new URLSearchParams({ conv: sid, path: 'a.txt' }), { raw: true });
    check('a text file is not sent through the picture address', r.status === 415 && !r.text.includes('hello'), `${r.status} ${r.text.slice(0, 120)}`);
    r = await call('GET', '/api/file/raw?' + new URLSearchParams({ conv: sid, path: '.env' }), { raw: true });
    check('the picture address checks secrets and scope as well', r.status === 403 && !r.text.includes('SECRET'), `${r.status} ${r.text.slice(0, 120)}`);

    // who asks
    r = await call('GET', q({ conv: sid, path: 'a.txt' }), { headers: { 'Sec-Fetch-Site': 'cross-site' } });
    check('a request another site made the browser send is refused', r.status === 403 && r.json?.code === 'cross-site', `${r.status} ${r.text.slice(0, 120)}`);
    r = await call('GET', q({ conv: sid, path: 'a.txt' }), { headers: { 'X-Forwarded-For': '203.0.113.5' } });
    check('another device without signing in gets nothing', r.status === 401 && !r.text.includes('hello'), `${r.status} ${r.text.slice(0, 120)}`);
    r = await call('POST', '/api/login', { body: { token: PASS }, headers: { 'X-Forwarded-For': '198.51.100.20' } });
    const cookie = String((r.headers['set-cookie'] || [])[0] || '').split(';')[0];
    check('another device signs in', r.status === 200 && /^agentchat=/.test(cookie), `${r.status} ${cookie}`);
    const remote = { 'X-Forwarded-For': '198.51.100.20', Cookie: cookie };
    r = await call('GET', q({ conv: sid, path: 'a.txt' }), { headers: remote });
    check('a signed-in device reads a file of the conversation', r.status === 200 && r.json?.text === 'hello\nworld\n', `${r.status} ${r.text.slice(0, 120)}`);
    r = await call('GET', q({ conv: sid, path: '.env' }), { headers: remote });
    check('another device is told a secret name can be seen only from this PC', r.status === 403 && r.json?.code === 'secret' && r.json.canReveal === false, `${r.status} ${r.text.slice(0, 160)}`);
    r = await call('GET', q({ conv: sid, path: '.env', reveal: '1' }), { headers: remote });
    check('and reveal=1 does not open it there', r.status === 403 && !r.text.includes('SECRET'), `${r.status} ${r.text.slice(0, 160)}`);
    r = await call('GET', q({ conv: sid, path: path.join(OUT, 'secret.txt') }), { headers: remote });
    check('another device is kept inside the same bounds', r.status === 403 && r.json?.code === 'outside', `${r.status} ${r.text.slice(0, 160)}`);
  } finally {
    try { server.kill(); } catch (e) { /* gone */ }
    await sleep(300);
    try { fs.rmSync(ST, { recursive: true, force: true }); } catch (e) { /* in use */ }
  }
  console.log(failed ? `${failed} check(s) failed` : `all ${passed} checks passed`);
  process.exit(failed ? 1 : 0);
})();
