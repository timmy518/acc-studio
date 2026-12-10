'use strict';
const AK = require('../shared-conversation/agent-key'); // the turn keys the fake CLI records, for the model tool routes
// The terminal tabs of the side pane (web/side-terminal.js) in headless Chrome against a real server: live-view.js on port 47925 with
// the fake CLIs and the fake pseudo-terminal (tests/terminal/fake-pty.js). No model is called.
//   - 1366 px: 「파일 ▾ → 새 터미널」 opens a terminal tab (xterm.js, the theme's colours); typed keys reach the shell and its output is
//     drawn; the tab is marked 「PC」; ⚙ shows 「옆 패널 → 다른 기기에서 터미널 입력 허용」;
//   - a model's command (terminal tool, auto turn) and its ask_user: the pane opens on that tab with 「입력이 필요합니다」 and the message;
//     what the user types there reaches the command, and the tool call returns;
//   - after a reload the running shell comes back as a tab with its output;
//   - 1000 px; 390 px: the pane takes the whole screen and the terminal fits in it;
//   - another device (X-Forwarded-For, signed in): the tab says it is view only and typing there reaches nothing;
//   - English: the tab's words are English.
// With TERM_SHOTS=<folder> it also saves pictures there (side-pane-terminal-*.png).
// Usage: node tests/page/side-terminal-test.cjs [path to a live-view.js]      Exit code 0 = all checks passed.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), http = require('node:http');
const { spawn } = require('node:child_process');
const ROOT = path.join(__dirname, '..', '..');
const FILE = path.resolve(process.argv[2] || path.join(ROOT, 'src', 'server', 'live-view.js'));
const WRAP = path.join(ROOT, 'tests', 'shared-conversation', 'instance.js');
const PORT = 47925, PASS = 'test-pass-8812', BASE = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.TERM_SHOTS || '';
process.env.EDGE_BIN = process.env.CHROME_BIN || path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe');
const { launch } = require(path.join(ROOT, 'scripts', 'docs-shots', 'cdp.js'));
let failed = 0, passed = 0;
const check = (name, ok, detail) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : '  <- ' + detail}`); if (ok) passed++; else failed++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const call = (method, pth, body, timeout = 30000) => new Promise(resolve => {
  const d = body === undefined ? null : JSON.stringify(body);
  const r = http.request({ host: '127.0.0.1', port: PORT, path: pth, method, headers: { 'Content-Type': 'application/json', 'X-Agent-Chat': '1', ...AK.agentHeadersSync(pth, body), ...(d ? { 'Content-Length': Buffer.byteLength(d) } : {}) }, timeout }, x => { let s = ''; x.setEncoding('utf8'); x.on('data', c => s += c); x.on('end', () => { let j = null; try { j = JSON.parse(s); } catch (e) { /* not json */ } resolve({ status: x.statusCode, json: j, text: s }); }); });
  r.on('error', e => resolve({ status: 0, error: e.code })); r.on('timeout', () => { r.destroy(); resolve({ status: 0, error: 'timeout' }); });
  if (d) r.write(d); r.end();
});
const until = async (pred, ms) => { const t0 = Date.now(); while (Date.now() - t0 < (ms || 15000)) { let hit = null; try { hit = await pred(); } catch (e) { /* not yet */ } if (hit) return hit; await sleep(100); } return null; };

(async () => {
  if (!fs.existsSync(process.env.EDGE_BIN)) { console.log('SKIP: Chrome not found (CHROME_BIN)'); process.exit(0); }
  if ((await call('GET', '/api/meta')).status !== 0) { console.error(`port ${PORT} is already in use on this PC; stop whatever uses it and run again`); process.exit(2); }
  const ST = AK.useDir(fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-termpage-')));
  const WORK = path.join(ST, 'work'); fs.mkdirSync(WORK, { recursive: true });
  const fake = cfg => fs.writeFileSync(path.join(ST, 'fake.json'), JSON.stringify(cfg));
  fake({ delay: { claude: 100 } });
  const env = { ...process.env, SHARED_TEST_DIR: ST, AGENTCHAT_LANG: 'ko', LIVE_VIEW_TOKEN: PASS, AGENT_CHAT_TERMINAL_PROVIDER: path.join(ROOT, 'tests', 'terminal', 'fake-pty.js') };
  for (const k of ['AGENTCHAT_TRUSTED_PROXIES', 'AGENTCHAT_CLIENT_IP_HEADER', 'LIVE_VIEW_AUTH_MODE', 'LIVE_VIEW_PROXY', 'AGENTCHAT_TUNNEL_PORT']) delete env[k];
  const server = spawn(process.execPath, [WRAP, FILE, String(PORT)], { cwd: os.homedir(), env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let log = ''; server.stdout.on('data', c => { log += c; }); server.stderr.on('data', c => { log += c; });
  if (!await until(async () => (await call('GET', '/api/meta')).status === 200, 20000)) { console.error('the test instance did not start:\n' + log.slice(-800)); server.kill(); process.exit(2); }
  let b = null;
  try {
    // a conversation in WORK
    const t0 = await call('POST', '/api/send', { agent: 'claude', cwd: WORK, mode: 'safe', text: '터미널 화면 시험', resume: false });
    await until(async () => { const j = await call('GET', '/api/job?id=' + encodeURIComponent(t0.json && t0.json.jobId)); return j.json && j.json.status === 'done'; }, 20000);
    const conv = await until(async () => ((await call('GET', '/api/sessions')).json.sessions || []).map(s => ({ ...s, id: s.root })).find(x => String(x.cwd || '').toLowerCase() === WORK.toLowerCase()), 20000);
    const root = conv.id;
    await call('POST', '/api/name', { root, name: '터미널 시험' });

    b = await launch('ko');
    const ev = s => b.evaluate(s);
    const shot = async name => { if (SHOTS) await b.shot(path.join(SHOTS, name + '.png')); };
    const keys = async text => { await b.send('Input.insertText', { text }); };
    const enter = async () => { await b.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' }); await b.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }); };
    const screenText = `(()=>{const h=document.querySelector('#sidePanel .sp-host:not([hidden]):not(.sp-empty)');const r=h&&h.querySelector('.xterm-rows');return r?r.innerText:''})()`;
    const activeHost = `document.querySelector('#sidePanel .sp-host:not([hidden]):not(.sp-empty)')`;
    async function page(width, height) {
      await b.view(width, height, 'dark');
      await b.go(`${BASE}/#c=${encodeURIComponent(root)}`);
      return until(() => ev(`!!(window.SideTerminal&&SideTerminal.info()&&SideTerminal.info().on&&state.sel&&state.sel.root===${JSON.stringify(root)})`), 15000);
    }

    // ---- 1366: a new terminal ----
    check('1366: the page knows the terminal is on and this window may type', await page(1366, 860) && await ev('SideTerminal.info().canInput===true'), await ev('JSON.stringify(SideTerminal.info())'));
    await ev(`document.getElementById('sidePaneBtn')?document.getElementById('sidePaneBtn').click():SidePane.show()`);
    await until(() => ev(`SidePane.isShown()`));
    await ev(`document.getElementById('sidePaneMenuBtn').click()`);
    const item = await until(() => ev(`(()=>{const b=[...document.querySelectorAll('#sidePaneMenu .mi')].find(x=>/새 터미널/.test(x.textContent));return b?(b.click(),true):false})()`));
    check('「파일 ▾」 offers 「새 터미널」', !!item, await ev(`document.getElementById('sidePaneMenu').innerText`));
    const prompt = await until(async () => /fake\$/.test(await ev(screenText)), 15000);
    check('a terminal tab opens and draws the shell\'s prompt (xterm.js)', !!prompt, await ev(screenText));
    check('the tab is marked PC and says it is running in the conversation\'s folder', await ev(`(()=>{const t=document.querySelector('#sidePanel .sp-tab[aria-selected="true"]');const h=${activeHost};return !!t&&!t.querySelector('.sp-lo').hidden&&/실행 중/.test(h.querySelector('.st-stat').textContent)&&h.querySelector('.st-where').textContent===${JSON.stringify(WORK)}})()`), await ev(`${activeHost}.innerText.slice(0,200)`));
    await ev(`${activeHost}.querySelector('.xterm-helper-textarea').focus()`);
    await keys('echo hello-from-the-page'); await enter();
    const drawn = await until(async () => /hello-from-the-page\s*\n?\s*fake\$/.test(await ev(screenText)) || (await ev(screenText)).split('hello-from-the-page').length > 2, 10000);
    check('typed keys reach the shell and its answer is drawn', !!drawn, await ev(screenText));
    const tid = await ev(`(()=>{const l=[...SidePane.tabs()].find(t=>t.type==='terminal');return l&&l.args.id})()`);
    const kept = await call('GET', '/api/term?id=' + tid);
    check('the server got the keys', kept.status === 200 && /echo hello-from-the-page\r\nhello-from-the-page/.test(kept.json.text), JSON.stringify(kept.json && kept.json.text));
    check('the screen uses the theme: background --bg, the accent cursor', await ev(`(()=>{const v=getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();const t=SidePane.tabs().find(x=>x.type==='terminal');return t.data.term.options.theme.background===v&&t.data.term.options.theme.cursor===getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()})()`), '');
    check('⚙ has 「옆 패널 → 다른 기기에서 터미널 입력 허용」, off, changeable here', await ev(`(()=>{const r=document.getElementById('spTermRow'),c=document.getElementById('spRemoteTerm');return !!r&&r.style.display!=='none'&&!c.checked&&!c.disabled})()`), '');
    // this server also has a browser (EDGE_BIN is Chrome here): one 「옆 패널」 heading over the two rows, both built the same way
    await ev(`document.getElementById('settingsBtn').click()`);
    const group = await until(() => ev(`(()=>{const hs=[...document.querySelectorAll('#settingsPanel h3')].filter(h=>h.textContent==='옆 패널'&&h.offsetParent);const rows=['spTermRow','spBrowserRow'].map(id=>document.getElementById(id));if(hs.length!==1||rows.some(r=>!r.offsetParent))return '';const same=rows.every(r=>r.children.length===2&&r.querySelector('label.f input[type=checkbox]')&&r.querySelector('.is').textContent.length>40&&/이 PC에서 연 창에서만 바꿀 수 있습니다\\.$/.test(r.querySelector('.is').textContent));return same?'ok':''})()`), 8000);
    check('⚙ 「옆 패널」: one heading over the terminal and browser rows, same build and wording', !!group, await ev(`[...document.querySelectorAll('#settingsPanel h3,.sp-set')].map(e=>e.outerHTML.slice(0,160)).join(' | ')`));
    await ev(`document.getElementById('settingsClose').click()`);
    await sleep(300); await shot('side-pane-terminal-1366');

    // ---- a model's command asks the user ----
    fake({ args: true, delay: { claude: 60000 } });
    const tj = (await call('POST', '/api/send', { agent: 'claude', cwd: WORK, mode: 'bypass', text: '로그인해 줘', resume: true, sessionId: root })).json.jobId; // 권한 무시: the command runs without a card
    await until(async () => !(await call('POST', '/api/agent/terminal', { jobId: tj, op: 'list' })).json.error, 15000);
    const run = (await call('POST', '/api/agent/terminal', { jobId: tj, op: 'run', command: 'echo Logging in to github.com && ask Password:', timeout_sec: 1 })).json;
    check('the model\'s command appears as a tab of its own, quietly', !!(await until(() => ev(`SidePane.tabs().some(t=>t.type==='terminal'&&t.args.id===${JSON.stringify(run.id)})`), 8000)), JSON.stringify(run));
    await ev(`SidePane.hide()`);
    const asking = call('POST', '/api/agent/terminal', { jobId: tj, op: 'ask_user', id: run.id, message: 'GitHub 비밀번호를 입력해 주세요' }, 60000);
    const opened = await until(() => ev(`SidePane.isShown()&&SidePane.active()&&SidePane.active().args.id===${JSON.stringify(run.id)}&&!${activeHost}.querySelector('.st-ask').hidden`), 10000);
    check('ask_user opens the pane on that tab with 「입력이 필요합니다」 and the message', !!opened && await ev(`/입력이 필요합니다/.test(${activeHost}.querySelector('.st-ask').innerText)&&/GitHub 비밀번호를 입력해 주세요/.test(${activeHost}.querySelector('.st-ask').innerText)`), await ev(`${activeHost}?${activeHost}.innerText.slice(0,300):'no host'`));
    check('a toast says so too', await ev(`/입력이 필요합니다/.test(document.getElementById('toasts').innerText)`), await ev(`document.getElementById('toasts').innerText`));
    await until(async () => /Password:/.test(await ev(screenText)), 8000);
    await sleep(300); await shot('side-pane-terminal-ask-1366');
    await ev(`${activeHost}.querySelector('.xterm-helper-textarea').focus()`);
    await keys('hunter2'); await enter();
    const answered = (await asking).json || {};
    check('what the user types reaches the command and ask_user returns', /got hunter2/.test(answered.output || '') && !!answered.user, JSON.stringify(answered).slice(0, 200));
    check('the request leaves the tab once answered', !!(await until(() => ev(`${activeHost}.querySelector('.st-ask').hidden`), 8000)), '');
    await call('POST', '/api/stop', { jobId: tj });

    // ---- reload: the running shell comes back ----
    await page(1366, 860);
    const back = await until(() => ev(`SidePane.tabs().some(t=>t.type==='terminal'&&t.args.id===${JSON.stringify(tid)})`), 10000);
    check('after a reload the running shell is a tab again', !!back, await ev(`JSON.stringify(SidePane.tabs().map(t=>[t.type,t.args.id]))`));
    await ev(`(()=>{SidePane.show();const t=SidePane.tabs().find(x=>x.args.id===${JSON.stringify(tid)});t.activate()})()`);
    check('with the output the server kept', !!(await until(async () => /hello-from-the-page/.test(await ev(screenText)), 10000)), await ev(screenText));

    // ---- 1000 and 390 ----
    await b.view(1000, 760, 'dark'); await sleep(500);
    check('1000: the terminal fits the pane (no sideways overflow)', await ev(`(()=>{const h=${activeHost};const s=h.querySelector('.st-screen');return s.scrollWidth<=s.clientWidth+2&&h.querySelector('.xterm-screen').getBoundingClientRect().right<=document.getElementById('sidePanel').getBoundingClientRect().right+1})()`), '');
    await shot('side-pane-terminal-1000');
    await b.view(390, 800, 'dark'); await sleep(600);
    check('390: the pane takes the whole screen and the terminal fits it', await ev(`(()=>{const p=document.getElementById('sidePanel').getBoundingClientRect();const x=${activeHost}.querySelector('.xterm-screen').getBoundingClientRect();return p.left<=1&&p.width>=385&&x.right<=391&&document.documentElement.scrollWidth<=392})()`), await ev(`JSON.stringify([document.getElementById('sidePanel').getBoundingClientRect(),document.documentElement.scrollWidth])`));
    await shot('side-pane-terminal-390');
    // a menu of the composer on a real phone-sized page (the layout viewport grows with whatever sticks out): context usage stays on the screen
    await ev(`(SidePane.hide(),closeMenus(),document.getElementById('ctxBtn').click())`); await sleep(400);
    check('390: the context usage menu stays inside the screen', await ev(`(()=>{const r=document.getElementById('ctxMenu').getBoundingClientRect();return document.getElementById('ctxWrap').classList.contains('open')&&r.left>=0&&r.right<=document.documentElement.clientWidth+1})()`), await ev(`JSON.stringify([document.getElementById('ctxMenu').getBoundingClientRect(),document.documentElement.clientWidth,innerWidth])`));
    await ev(`closeMenus()`);

    // ---- another device: view only ----
    await b.headers({ 'X-Forwarded-For': '198.51.100.30' });
    await b.view(1366, 860, 'dark');
    await b.go(`${BASE}/login`);
    await ev(`fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json','X-Agent-Chat':'1'},body:JSON.stringify({token:${JSON.stringify(PASS)}})}).then(r=>r.status)`);
    await b.go(`${BASE}/#c=${encodeURIComponent(root)}`);
    await until(() => ev(`!!(window.SideTerminal&&SideTerminal.info()&&state.sel)`), 15000);
    check('another device: the page knows it may not type', await ev(`SideTerminal.info().canInput===false&&SidePane.isLocal()===false`), await ev(`JSON.stringify(SideTerminal.info())`));
    await ev(`(()=>{SidePane.show();const t=SidePane.tabs().find(x=>x.args.id===${JSON.stringify(tid)});if(t)t.activate()})()`);
    const ro = await until(() => ev(`(()=>{const h=${activeHost};return h&&!h.querySelector('.sp-bar').hidden&&/보기 전용/.test(h.querySelector('.sp-bar').textContent)})()`), 10000);
    check('the tab says it is view only', !!ro, await ev(`${activeHost}?${activeHost}.innerText.slice(0,200):''`));
    check('there is no 「새 터미널」 and no 「■ 끝내기」 there', await ev(`${activeHost}.querySelector('.st-head button:last-child').hidden`) && !(await ev(`(document.getElementById('sidePaneMenuBtn').click(),[...document.querySelectorAll('#sidePaneMenu .mi')].some(x=>/새 터미널/.test(x.textContent)))`)), '');
    await ev(`document.body.click()`);
    await until(async () => /hello-from-the-page/.test(await ev(screenText)), 8000);
    await ev(`${activeHost}.querySelector('.xterm-helper-textarea').focus()`);
    await keys('echo typed-from-phone'); await enter(); await sleep(800);
    check('typing there reaches nothing', !/typed-from-phone/.test((await call('GET', '/api/term?id=' + tid)).json.text), '');
    check('⚙ shows the switch but only this PC may change it', await ev(`document.getElementById('spRemoteTerm').disabled===true`), '');
    await shot('side-pane-terminal-remote-1366');
    await b.headers({});

    // ---- English ----
    await call('POST', '/api/setting', { lang: 'en' });
    await page(1366, 860);
    await ev(`(()=>{SidePane.show();const t=SidePane.tabs().find(x=>x.args.id===${JSON.stringify(tid)});if(t)t.activate()})()`);
    await until(async () => /hello-from-the-page/.test(await ev(screenText)), 8000);
    check('English: the tab\'s words are English', await ev(`(()=>{const h=${activeHost};return /Running/.test(h.querySelector('.st-stat').textContent)&&/End/.test(h.querySelector('.st-head').innerText)&&!/[가-힣]/.test(h.querySelector('.st-head').innerText.replace(${JSON.stringify(WORK)},''))})()`), await ev(`${activeHost}.querySelector('.st-head').innerText`));
    await ev(`document.getElementById('sidePaneMenuBtn').click()`);
    check('English: 「New terminal」 in the menu', await ev(`[...document.querySelectorAll('#sidePaneMenu .mi')].some(x=>/New terminal/.test(x.textContent))`), await ev(`document.getElementById('sidePaneMenu').innerText`));
    await ev(`document.body.click()`);
    await shot('side-pane-terminal-en-1366');
    await call('POST', '/api/setting', { lang: 'ko' });

    // ---- a command Codex runs in its turn: 「실행 출력」 ----
    await call('POST', '/api/setting', { codexRunner: 'appserver' });
    fake({ delay: { codex: 200 }, codexCommand: { command: 'npm test', chunks: ['> test\r\n', 'ok 1 - works\r\n'], exitCode: 0, holdMs: 2500 } });
    await page(1366, 860);
    await ev(`SidePane.show()`);
    const cj = (await call('POST', '/api/send', { agent: 'codex', cwd: WORK, mode: 'safe', text: '시험을 돌려 줘', resume: true, sessionId: root })).json.jobId;
    const quiet = await until(() => ev(`SidePane.tabs().some(t=>t.type==='termout')`), 10000);
    check('Codex\'s command appears quietly as 「실행 출력」 in a pane that is open (the active tab stays)', !!quiet && await ev(`SidePane.active().type==='terminal'`), await ev(`JSON.stringify(SidePane.tabs().map(t=>t.type))`));
    await until(async () => (await call('GET', '/api/job?id=' + encodeURIComponent(cj))).json.status === 'done', 20000);
    await ev(`(()=>{const t=SidePane.tabs().find(x=>x.type==='termout');if(t)t.close()})()`);
    await ev(`SidePane.hide()`);
    const btn = await until(() => ev(`(()=>{const st=[...document.querySelectorAll('.steps')].pop();if(st&&!st.classList.contains('open'))st.querySelector('.sh').click();const b=document.querySelector('.step .st-open');return !!b})()`), 10000);
    check('the command\'s row in the turn\'s steps has a button for its output', !!btn, await ev(`[...document.querySelectorAll('.step')].map(s=>s.textContent).join(' | ').slice(0,300)`));
    if (btn) await ev(`document.querySelector('.step .st-open').click()`);
    const shown = await until(async () => await ev(`SidePane.isShown()&&SidePane.active()&&SidePane.active().type==='termout'`) && /ok 1 - works/.test(await ev(screenText)), 10000);
    check('the button opens the pane on 「실행 출력」 with the command\'s output, read only and ended', !!shown && await ev(`(()=>{const h=${activeHost};return /실행 출력: npm test/.test(document.querySelector('#sidePanel .sp-tab[aria-selected="true"]').textContent)&&/읽기 전용/.test(h.querySelector('.st-stat').textContent)&&/끝남/.test(h.querySelector('.st-stat').textContent)&&h.querySelector('.st-head button:last-child').hidden})()`), await ev(`${activeHost}?${activeHost}.innerText.slice(0,200):''`));
    await shot('side-pane-terminal-output-1366');
    check('no page errors', (await ev(`(window.__errs||[]).length`)) === 0, '');
  } catch (e) {
    check('the run finished', false, e.stack || e.message);
  } finally {
    if (b) await b.close();
    try { server.kill(); } catch (e) { /* gone */ }
    await sleep(400);
    try { fs.rmSync(ST, { recursive: true, force: true }); } catch (e) { /* in use */ }
  }
  console.log(failed ? `${failed} check(s) failed` : `all ${passed} checks passed`);
  process.exit(failed ? 1 : 0);
})();
