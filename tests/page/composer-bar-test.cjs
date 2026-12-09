'use strict';
// The composer's model row in headless Chrome: the real page and its styles, every API faked, no model turns.
// The page runs in iframes 1366, 1000 and 390 px wide (a headless window narrower than ~500 px is laid out wrongly).
//   - 울트라코드 is an on/off button beside the effort picker (not inside 「옵션 ▾」), shown only while Claude is picked;
//     it keeps agentchat.ultracode and puts ultracode on Claude's request.
// Usage: node tests/page/composer-bar-test.cjs [path to a live-view.js]
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), http = require('node:http');
const { execFile } = require('node:child_process'), { promisify } = require('node:util');
const file = process.argv[2] || path.resolve(__dirname, '..', '..', 'src', 'server', 'live-view.js');
const { readPage, webDirFor } = require('./read-page');
const web = webDirFor(file);
const page = readPage(file);
const WIDTHS = [1366, 1000, 390];

// model lists shaped like a real /api/meta (long Antigravity names, Codex levels per model)
const MODELS = {
  claude: [{ slug: '', name: '기본', resolved: 'Opus 5.5' }, { slug: 'fable', name: 'Fable 5.2' }, { slug: 'opus', name: 'Opus 5.5' }, { slug: 'sonnet', name: 'Sonnet 5.5' }],
  claudeEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  codex: [{ slug: 'gpt-6.2-sol', name: 'GPT-6.2-Sol', levels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] }, { slug: 'gpt-6-luna', name: 'GPT-6-Luna', levels: ['low', 'medium', 'high'] }],
  codexLevels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  antigravity: [
    { slug: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)' }, { slug: 'gemini-4-hydrogen-xhigh', name: 'Gemini 4 Hydrogen (XHigh)' },
    { slug: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' }, { slug: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
    { slug: 'claude-sonnet-5-5-medium', name: 'Claude Sonnet 5.5 (Medium)' }
  ]
};
const pre = `<script>
window.testErrors=[];window.addEventListener('error',e=>testErrors.push(e.message));
localStorage.clear();
localStorage.setItem('agentchat.model.claude','opus');localStorage.setItem('agentchat.effort.claude','high');
localStorage.setItem('agentchat.model.codex','gpt-6.2-sol');localStorage.setItem('agentchat.effort.codex','xhigh');
localStorage.setItem('agentchat.model.antigravity','gemini-4-hydrogen-xhigh');
window.testConvs=[{root:'bar-chat',members:['bar-chat'],agents:['claude'],latest:{claude:'bar-chat'},agent:'claude',name:'Bar Chat',cwd:'C:/work',project:'bar-chat',last_ts:'2026-12-07T10:00:00Z',webchat:true}];
window.sent=[];
window.EventSource=class {constructor(){this.handlers={}}addEventListener(name,fn){this.handlers[name]=fn}close(){}};
window.fetch=async(url,opts)=>{
 let data={};
 if(url==='/api/sessions')data={sessions:testConvs};
 else if(url==='/api/meta')data={folders:[],defaultCwd:'C:/work',settings:{},sessions:{},local:true,agy:true,models:${JSON.stringify(MODELS)}};
 else if(url==='/api/send'){sent.push(JSON.parse(opts.body));data={ok:true,jobId:'j'+sent.length}}
 else if(url.startsWith('/api/entries'))data={entries:[]};
 return {ok:true,status:200,json:async()=>data,text:async()=>JSON.stringify(data)};
};
</script>`;
const driver = `<script>
(async()=>{
const results=[];const W=innerWidth;const check=(name,ok,info)=>results.push({name:W+'px: '+name,ok:!!ok,info:ok?undefined:info});
const tick=()=>new Promise(r=>setTimeout(r,40));
const until=async fn=>{for(let i=0;i<100;i++){if(fn())return;await tick()}throw Error('timed out')};
const shown=el=>!!el&&getComputedStyle(el).display!=='none'&&el.getBoundingClientRect().width>0;
try{
 await until(()=>typeof state!=='undefined'&&state.meta&&state.meta.models&&state.convsReady);
 await selectConv(testConvs[0]);await tick();
 const ub=$('#ultraBtn');
 check('울트라코드 is a button outside every menu',ub&&ub.tagName==='BUTTON'&&!ub.closest('.menu')&&!document.getElementById('ultracode'));
 check('「옵션 ▾」 no longer holds 울트라코드',![...document.querySelectorAll('.cbar .menu')].some(m=>/울트라코드|ultracode/i.test(m.textContent)));
 const picks=[['claude',()=>setAgent('claude'),true],['codex',()=>setAgent('codex'),false],['antigravity',()=>setAgent('antigravity'),false],
   ['claude+codex',()=>{localStorage.setItem('agentchat.multi','["claude","codex"]');setAgent('both')},true],
   ['codex+antigravity',()=>{localStorage.setItem('agentchat.multi','["codex","antigravity"]');setAgent('both')},false],
   ['all three',()=>{localStorage.setItem('agentchat.multi','["claude","codex","antigravity"]');setAgent('both')},true]];
 for(const [name,pick,want] of picks){pick();await tick();check('울트라코드 '+(want?'shown':'hidden')+' for '+name,shown(ub)===want)}
 setAgent('claude');await tick();
 ub.click();await tick();
 check('turning it on lights the button and is remembered',ub.getAttribute('aria-pressed')==='true'&&ub.classList.contains('on')&&localStorage.getItem('agentchat.ultracode')==='1'&&getComputedStyle(ub).backgroundColor!==getComputedStyle($('#effort')).backgroundColor);
 $('#text').value='with ultra';await send(false);await tick();
 check('a Claude request carries ultracode while it is on',sent.length&&sent[sent.length-1].agent==='claude'&&sent[sent.length-1].ultracode===true,sent[sent.length-1]);
 ub.click();await tick();
 check('turning it off is remembered',ub.getAttribute('aria-pressed')==='false'&&localStorage.getItem('agentchat.ultracode')==='0');
 $('#text').value='without ultra';await send(false);await tick();
 check('a Claude request carries ultracode:false while it is off',sent[sent.length-1].ultracode===false);
 check('no browser errors',testErrors.length===0,testErrors);
}catch(e){results.push({name:W+'px: test exception',ok:false,info:String(e&&e.stack||e)})}
parent.postMessage({width:W,results},'*');
})();
</script>`;
// one frame at a time: the frames share one origin, so one localStorage
const harness = '<!doctype html><meta charset="utf-8"><pre id="bar-result">waiting</pre>' +
  `<script>const widths=${JSON.stringify(WIDTHS)},got=[];
  const next=()=>{const w=widths[got.length];if(w===undefined){document.getElementById('bar-result').textContent=JSON.stringify(got.flatMap(g=>g.results));return}
    const f=document.createElement('iframe');f.title='Fixture '+w;f.width=w;f.height=820;f.src='/chat?w='+w+'#c=bar-chat';document.body.appendChild(f)};
  addEventListener('message',e=>{got.push(e.data);next()});next()</script>`;

async function main() {
  const server = http.createServer((req, res) => {
    const u = req.url.split('?')[0];
    const send = (type, body) => { res.setHeader('Content-Type', type + '; charset=utf-8'); res.end(body); };
    if (u === '/') return send('text/html', harness);
    if (u === '/chat') return send('text/html', page.replace('<script>', pre + '<script>').replace('</body>', driver + '</body>'));
    if (u === '/chat-ui.css') return send('text/css', fs.readFileSync(path.join(web, 'chat-ui.css'), 'utf8'));
    if (u === '/chat-ui.js') return send('application/javascript', fs.readFileSync(path.join(web, 'chat-ui.js'), 'utf8'));
    if (u === '/i18n.js') return send('application/javascript', fs.readFileSync(path.join(web, 'i18n.js'), 'utf8'));
    res.statusCode = 404; res.end();
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'composer-bar-test-'));
  try {
    const chrome = process.env.CHROME_BIN || path.join(process.env.ProgramFiles || '', 'Google', 'Chrome', 'Application', 'chrome.exe');
    const { stdout } = await promisify(execFile)(chrome, ['--headless=new', '--disable-background-networking', '--disable-extensions', '--no-first-run', '--hide-scrollbars',
      '--user-data-dir=' + profile, '--window-size=1400,900', '--virtual-time-budget=15000', '--dump-dom', 'http://127.0.0.1:' + server.address().port + '/'],
      { windowsHide: true, timeout: 60000, maxBuffer: 16 * 1024 * 1024 });
    const m = stdout.match(/<pre id="bar-result">([\s\S]*?)<\/pre>/);
    if (!m || m[1] === 'waiting') throw Error('the browser checks did not finish');
    const results = JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&'));
    for (const r of results) console.log((r.ok ? 'ok   ' : 'FAIL ') + r.name + (r.info !== undefined ? ' ' + JSON.stringify(r.info).slice(0, 400) : ''));
    const bad = results.filter(r => !r.ok).length;
    console.log(bad ? bad + ' check(s) failed' : 'all ' + results.length + ' checks passed');
    if (bad) process.exitCode = 1;
  } finally {
    server.close();
    if (path.dirname(profile) === os.tmpdir() && path.basename(profile).startsWith('composer-bar-test-')) fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
