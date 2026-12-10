'use strict';
// The side pane (web/side-pane.js) in headless Chrome: the real page and its styles, every API faked, no model turns.
// The page runs in iframes 1366, 1000 and 390 px wide (a headless window narrower than ~500 px is laid out wrongly).
//   - a file link of an answer ([text](path:3), #L2000-L2002) opens the file as a tab of the pane and goes to that line;
//     a web address stays a plain link; the request names the card's conversation and the conversation's folder;
//   - the text has line numbers and the four kinds of highlighting; a Markdown file opens as a preview that switches to the text,
//     and a link inside the preview opens the file next to it (the tab already open, at the new line);
//   - a changed file of an answer (a[data-diff]) opens the turn's change in the pane (code-diff.js) and switches to the text;
//   - a picture is shown as a picture; a cut big file says so; a secret name asks once before it is opened with reveal=1;
//   - closing a tab and opening it again from the pane's menu, the files the conversation worked on on the empty screen;
//   - the pane keeps its tabs when it is closed or another panel opens, and opens again from 「도구 ▾」;
//   - dragging the border changes the width and keeps it (1366), the kept width is used (1000), 넓게 보기 covers the conversation;
//   - 390 px: the pane takes the whole screen with a close button big enough to press.
//   - the tabs are kept per conversation in localStorage (path, view, picked tab, whether the pane was shown, and a kind's own
//     state through persist); the next frame (a reload of the same browser) opens them again, a kind registered late included.
//   - (1366) each conversation has its own tabs: another conversation hides them and shows its own (none: the empty screen, the
//     pane stays open), the same file in two conversations is two tabs, 「탭 모두 닫기」 closes this conversation's only; a tab of
//     a conversation not on screen that waits for the user marks that row of the list (「❯ 입력 대기」) and says so in a toast
//     without moving the pane, picking that conversation opens the pane on the tab, settle() takes the mark away; the whole view
//     has a set of its own, kept as *.
// Usage: node tests/page/side-pane-test.cjs [path to a live-view.js]
// The fixture (startFixture) is also used by a screenshot script: require this file and call it.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), http = require('node:http');
const { execFile } = require('node:child_process'), { promisify } = require('node:util');
const { readPage, webDirFor } = require('./read-page');
const WIDTHS = [1366, 1000, 390];

const MODELS = { claude: [{ slug: '', name: '기본', resolved: 'Opus 5.5' }, { slug: 'opus', name: 'Opus 5.5' }], claudeEfforts: ['low', 'medium', 'high'],
  codex: [{ slug: 'gpt-6-luna', name: 'GPT-6-Luna', levels: ['low', 'medium', 'high'] }], codexLevels: ['low', 'medium', 'high'], antigravity: [{ slug: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' }] };
const APP = ['// The side pane opens files beside the conversation', "'use strict';", "const name = 'side pane'; /* a block comment */", 'function add(a, b) {', '  return a + b + 42;', '}',
  'class Pane extends Base {', '  constructor() { super(); this.width = 0x1f0; }', '  async open(file) {', '    if (!file) return null;', '    const text = `file: ${file}`;', '    return await this.read(text, 3.5e2);', '  }', '}',
  ...Array.from({ length: 26 }, (_, i) => `let value${i + 15} = ${(i + 15) * 7}; // line ${i + 15}`)].join('\n') + '\n';
const GUIDE = '# Side pane guide\n\nThe pane shows **files** next to the answer.\n\n- Line numbers and light highlighting\n- Markdown preview\n- A turn\'s change\n\n| View | What |\n|---|---|\n| 원문 | the text |\n| 미리보기 | this page |\n\nSee [app.js](../src/app.js#L5) and `code`.\n';
const LOGO = 'data:image/svg+xml;utf8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="320" height="160" viewBox="0 0 320 160"><rect width="320" height="160" fill="#171b21"/><rect x="16" y="16" width="288" height="128" fill="none" stroke="#9bd35a" stroke-width="2"/><text x="160" y="92" font-family="Consolas,monospace" font-size="28" fill="#9bd35a" text-anchor="middle">ACC Studio</text></svg>');
const ANSWER = '파일 두 개를 고쳤습니다.\n\n- [app.js](src/app.js:3) 의 `add`\n- [안내서](docs/guide.md)\n- [로고](img/logo.png)\n- [큰 기록](big.txt#L2000-L2002)\n- [설정](.env)\n- [웹 문서](https://example.com/page)';

function pre(lang, dict) {
  return `<script>
window.testErrors=[];window.addEventListener('error',e=>testErrors.push(e.message));
if(!sessionStorage.getItem('sp-keep'))localStorage.clear();
window.testConvs=[{root:'pane-chat',members:['pane-chat'],agents:['claude'],latest:{claude:'pane-chat'},agent:'claude',name:'Side pane',cwd:'C:/work',project:'work',last_ts:'2026-12-10T10:00:00Z',webchat:true},
  {root:'pane-two',members:['pane-two'],agents:['codex'],latest:{codex:'pane-two'},agent:'codex',name:'Second chat',cwd:'C:/work',project:'work',last_ts:'2026-12-10T09:00:00Z',webchat:true}];
window.testEntries=[{ts:'2026-12-10T09:59:00.000Z',agent:'claude',role:'user',session_id:'pane-chat',cwd:'C:/work',project:'work',summary:'옆 패널을 만들어 줘'},
  {ts:'2026-12-10T10:00:00.000Z',agent:'claude',role:'assistant',session_id:'pane-chat',cwd:'C:/work',project:'work',summary:${JSON.stringify(ANSWER)}}];
window.fileReqs=[];window.diffReqs=[];
const APP=${JSON.stringify(APP)},GUIDE=${JSON.stringify(GUIDE)},LOGO=${JSON.stringify(LOGO)};
const BIG=Array.from({length:3000},(_, i)=>'record '+(i+1)+' · '+'x'.repeat(i%60)).join('\\n');
const FILES={'src/app.js':{kind:'text',text:APP},'docs/guide.md':{kind:'text',text:GUIDE},'img/logo.png':{kind:'image',mime:'image/svg+xml',src:LOGO,size:2048},
  'big.txt':{kind:'text',text:BIG,truncated:true,shown:2097152,size:5242880},'.env':{kind:'text',text:'TOKEN=abc\\n',secret:true}};
function norm(p){const out=[];for(const x of p.replace(/\\\\/g,'/').split('/')){if(x==='.'||x==='')continue;if(x==='..')out.pop();else out.push(x)}return out.join('/')}
function fakeFile(u){const p=new URL(u,location.href).searchParams;fileReqs.push(Object.fromEntries(p));
  const raw=p.get('path')||'',full=norm(/^[a-zA-Z]:/.test(raw)?raw:(p.get('cwd')||'C:/work')+'/'+raw);
  const k=Object.keys(FILES).find(k=>full.toLowerCase().endsWith('/'+k));
  if(!k)return [404,{ok:false,code:'missing',error:'파일을 찾을 수 없습니다.'}];
  const f=FILES[k],abs='C:\\\\work\\\\'+k.replace(/\\//g,'\\\\'),name=k.split('/').pop();
  if(f.secret&&p.get('reveal')!=='1')return [403,{ok:false,code:'secret',secret:true,canReveal:true,path:abs,name,error:'비밀값이 들어 있을 수 있는 파일입니다. 확인한 뒤에 엽니다.'}];
  const base={ok:true,path:abs,name,size:f.size||f.text.length,mtime:'2026-12-10T10:00:00.000Z'};
  if(f.kind==='image')return [200,{...base,kind:'image',mime:f.mime,src:f.src}];
  return [200,{...base,kind:'text',text:f.text,truncated:!!f.truncated,shown:f.shown||f.text.length,encoding:'UTF-8',bom:false,eol:'LF'}]}
window.EventSource=class {constructor(){this.handlers={}}addEventListener(name,fn){this.handlers[name]=fn}close(){}};
window.fetch=async(url,opts)=>{
 let data={},status=200;
 if(url==='/api/sessions')data={sessions:testConvs};
 else if(url==='/api/meta')data={folders:[],defaultCwd:'C:/work',settings:{},sessions:{},local:true,agy:true,models:${JSON.stringify(MODELS)}};
 else if(url.startsWith('/api/entries'))data={entries:testEntries};
 else if(url.startsWith('/api/file?'))[status,data]=fakeFile(url);
 else if(url.startsWith('/api/files'))data={records:[{ts:'2026-12-10T10:00:00.000Z',jobId:'j1',agent:'claude',session_id:'pane-chat',cwd:'C:/work',files:[{path:'src/app.js',kind:'edit'},{path:'docs/guide.md',kind:'write'}]}]};
 else if(url.startsWith('/api/diff')){diffReqs.push(url);data={diff:'diff --git a/src/app.js b/src/app.js\\n--- a/src/app.js\\n+++ b/src/app.js\\n@@ -2,4 +2,4 @@\\n '+"'use strict';"+'\\n-const name = 1;\\n+'+"const name = 'side pane'; /* a block comment */"+'\\n function add(a, b) {\\n-  return a + b;\\n+  return a + b + 42;',note:'자체 작업 버전 · work',version:'4c2a8f1e-0000-4000-8000-000000000001',file:'src/app.js'}}
 return {ok:status<400,status,json:async()=>data,text:async()=>JSON.stringify(data)};
};
</script>`;
}

const driver = `<script>
(async()=>{
const results=[];const W=innerWidth;const check=(name,ok,info)=>results.push({name:W+'px: '+name,ok:!!ok,info:ok?undefined:info});
const tick=(ms)=>new Promise(r=>setTimeout(r,ms||40));
const until=async(fn,what)=>{for(let i=0;i<150;i++){try{if(fn())return true}catch(e){}await tick()}throw Error('timed out: '+(what||fn))};
const P=()=>document.getElementById('sidePanel');
const host=()=>document.querySelector('#sidePanel .sp-host:not([hidden]):not(.sp-empty)');
const tabsN=()=>document.querySelectorAll('#sidePanel .sp-tab').length;
const activeTab=()=>document.querySelector('#sidePanel .sp-tab[aria-selected="true"]');
const link=t=>[...document.querySelectorAll('#list .card .body .lk')].find(x=>x.textContent===t);
const seg=t=>[...host().querySelectorAll('.sp-seg button')].find(b=>!b.hidden&&b.textContent===t);
const shownEl=el=>!!el&&getComputedStyle(el).display!=='none'&&el.getBoundingClientRect().width>0;
const hl=()=>[...host().querySelectorAll('.sp-l.hl')];
const inView=(el,box)=>{const r=el.getBoundingClientRect(),b=box.getBoundingClientRect();return r.top>=b.top-1&&r.bottom<=b.bottom+1};
try{
 await until(()=>typeof state!=='undefined'&&state.meta&&state.convsReady&&window.SidePane,'page ready'); /* side-pane.js is a deferred script: it runs after the page's own script */
 SidePane.register({type:'probe',icon:'P',title:a=>'probe '+a.id,persist:t=>({args:t.args,state:{n:t.data.n}}),mount(h,t){t.data.n=t.restored?t.restored.n:7;h.append(document.createTextNode('probe '+t.data.n))}});
 await selectConv(testConvs[0]);
 await until(()=>link('app.js'),'answer card');
 if(W===1000){ /* the 1366 frame left one file tab (its change picked, the pane shown) and a probe tab: a reload brings them back */
   await until(()=>tabsN()===2&&host()&&host().querySelector('.sp-diff'),'tabs kept from the last frame');
   const pr=SidePane.tabs().find(t=>t.type==='probe');
   check('after a reload the conversation\\'s tabs come back: the file with its view (변경) picked, the pane shown',activeTab().textContent.includes('app.js')&&seg('변경')&&seg('변경').getAttribute('aria-pressed')==='true'&&P().style.display!=='none',{tabs:tabsN(),act:activeTab()&&activeTab().textContent});
   check('a kind\\'s own kept state comes back as tab.restored (set before mount)',!!pr&&pr.restored&&pr.restored.n===9&&pr.data.n===9,pr&&{restored:pr.restored,n:pr.data.n});
   check('the content is read again',fileReqs.some(r=>/app\\.js$/.test(r.path)),fileReqs);
 }
 if(tabsN()){for(const t of SidePane.tabs())t.close();SidePane.hide();await tick(250);
   check('closing every tab forgets the conversation\\'s kept tabs',!(JSON.parse(localStorage.getItem('agentchat.sidePane.tabs')||'{}')['pane-chat']),localStorage.getItem('agentchat.sidePane.tabs'));}
 if(W===390){ /* after a reload the server's terminal and browser tabs may come back before the conversation is picked */
   SidePane.register({type:'live',icon:'L',title:a=>'live '+a.id,mount(h){h.append(document.createTextNode('live'))}});
   localStorage.setItem('agentchat.sidePane.tabs',JSON.stringify({'pane-chat':{tabs:[{type:'file',args:{path:'src/app.js',conv:'pane-chat',cwd:'C:/work'},state:{view:'source'}}],active:0,shown:false,at:Date.now()}}));
   localStorage.setItem('agentchat.sidePane.tabs',JSON.stringify({...JSON.parse(localStorage.getItem('agentchat.sidePane.tabs')),'pane-other':{tabs:[{type:'file',args:{path:'docs/guide.md',conv:'pane-other',cwd:'C:/work'},state:null}],active:0,shown:false,at:Date.now()}}));
   SidePane.open('live',{id:'x'},{show:false});
   SidePane.open('live',{id:'y'},{show:false,conv:'pane-other'}); /* a terminal of another conversation that came back after the reload */
   await selectConv(testConvs[0]);await tick(300);
   check('a tab of a kind that comes back by itself (no persist: terminal, browser) does not stop the kept tabs from coming back',SidePane.tabs().some(t=>t.type==='file')&&SidePane.tabs().some(t=>t.type==='live'),SidePane.tabs().map(t=>t.type));
   check('nor does one of another conversation make the page forget that conversation\\'s kept tabs',!!(JSON.parse(localStorage.getItem('agentchat.sidePane.tabs')||'{}')['pane-other']),localStorage.getItem('agentchat.sidePane.tabs'));
   SidePane.tabs().find(t=>t.args.id==='y').close();
   for(const t of SidePane.tabs())t.close();SidePane.hide();await tick(250);
 }
 check('the side pane script is loaded and the panel sits in the right-hand column',window.SidePane&&P()&&P().parentElement.id==='drawer'&&P().classList.contains('panel'));
 check('the tools menu has one entry for it and no new button is in sight',!!document.querySelector('#toolsBtn + .menu #sidePaneBtn')&&!document.querySelector('header > #sidePaneBtn'));
 const web=[...document.querySelectorAll('#list .card .body a')].find(a=>a.textContent==='웹 문서'||a.textContent==='web');
 check('a web address stays a link that opens a new window',web&&web.target==='_blank'&&/^https:/.test(web.href));
 const pr=x=>JSON.stringify(SidePane.parseRef(x));
 check('a bare file name with a line is a file, not a scheme (app.js:3, notes.md:2-4); other schemes are not files',pr('app.js:3')==='{"path":"app.js","line":3,"end":0}'&&pr('notes.md:2-4')==='{"path":"notes.md","line":2,"end":4}'&&pr('vscode:extension/x')==='null'&&pr('mailto:a')==='null',[pr('app.js:3'),pr('notes.md:2-4'),pr('vscode:extension/x')]);
 // a file link with a line number
 link('app.js').click();
 await until(()=>host()&&host().querySelector('.sp-src'),'app.js text');
 check('a file link opens the pane with the file as a tab',P().style.display!=='none'&&document.body.classList.contains('sp-on')&&tabsN()===1&&activeTab().textContent.includes('app.js'));
 const req=fileReqs[fileReqs.length-1]||{};
 check('the request names the file, the card\\'s conversation and its folder',req.path==='src/app.js'&&req.conv==='pane-chat'&&req.cwd==='C:/work',req);
 check('it goes to line 3 and marks it',hl().length===1&&hl()[0].querySelector('.sp-n').textContent==='3',hl().map(x=>x.textContent));
 check('the text has line numbers',host().querySelectorAll('.sp-l').length===40&&host().querySelector('.sp-l .sp-n').textContent==='1',host().querySelectorAll('.sp-l').length);
 const cl=n=>Math.round(host().querySelectorAll('.sp-l')[n-1].querySelector('.sp-c').getBoundingClientRect().left);
 check('the gutter fits the longest number: lines 9 and 10 start at the same place',cl(9)===cl(10)&&cl(1)===cl(40),[cl(1),cl(9),cl(10),cl(40)]);
 const H=c=>host().querySelectorAll('.sp-src .t-'+c).length;
 check('comments, strings, numbers and keywords are told apart',H('c')>=3&&H('s')>=3&&H('n')>=3&&H('k')>=5,{c:H('c'),s:H('s'),n:H('n'),k:H('k')});
 const cs=getComputedStyle(host().querySelector('.sp-src .t-c')).color,ks=getComputedStyle(host().querySelector('.sp-src .t-k')).fontWeight;
 check('the highlight colours come from the theme (comment = --muted, keyword bold)',cs===getComputedStyle(document.querySelector('.hint')).color&&Number(ks)>=600,{cs,ks});
 const wrapB=[...host().querySelectorAll('.sp-ftools button')].find(b=>b.textContent==='줄 바꿈'||b.textContent==='Wrap');
 wrapB.click();await tick();
 check('줄 바꿈 folds long lines and is remembered',host().querySelector('.sp-src').classList.contains('wrap')&&localStorage.getItem('agentchat.sidePane.wrap')==='1');
 wrapB.click();await tick();
 // a big file: cut, and a jump far down
 link('큰 기록').click();
 await until(()=>host()&&host().querySelector('.sp-src')&&activeTab().textContent.includes('big.txt'),'big.txt');
 await tick(120);
 check('a cut big file says so',/2\\.0 MB|5\\.0 MB/.test(host().querySelector('.sp-notes').textContent)&&host().querySelectorAll('.sp-notes .hint').length>=1,host().querySelector('.sp-notes').textContent);
 check('#L2000-L2002 marks three lines from 2000',hl().length===3&&hl()[0].querySelector('.sp-n').textContent==='2000',hl().length);
 check('and scrolls them into sight',hl().length&&inView(hl()[0],host().querySelector('.sp-view')),[hl()[0]&&hl()[0].getBoundingClientRect().top,host().querySelector('.sp-view').getBoundingClientRect().top]);
 // Markdown
 link('안내서').click();
 await until(()=>host()&&activeTab().textContent.includes('guide.md')&&host().querySelector('.sp-md .h'),'guide preview');
 check('a Markdown file opens as a preview drawn by the page',!!host().querySelector('.sp-md .h1')&&!!host().querySelector('.sp-md table')&&seg('미리보기')&&seg('미리보기').getAttribute('aria-pressed')==='true');
 seg('원문').click();await tick();
 check('원문 shows its text with line numbers',!!host().querySelector('.sp-src .sp-l')&&!host().querySelector('.sp-md'));
 seg('미리보기').click();await tick();
 check('and 미리보기 brings the preview back',!!host().querySelector('.sp-md .h1'));
 const n0=tabsN();
 [...host().querySelectorAll('.sp-md .lk')].find(x=>x.textContent==='app.js').click();
 await until(()=>activeTab().textContent.includes('app.js')&&host().querySelector('.sp-l.hl'),'link from preview');
 check('a link in the preview opens the file next to it: the open tab, at line 5',tabsN()===n0&&hl()[0].querySelector('.sp-n').textContent==='5',{tabs:tabsN(),line:hl()[0]&&hl()[0].textContent});
 // a changed file of the answer
 const card=link('app.js').closest('.card'),a=document.createElement('a');
 a.href='#';a.dataset.diff='src/app.js';a.dataset.rel='src/app.js';a.dataset.ver='4c2a8f1e-0000-4000-8000-000000000001';a.dataset.cwd='C:/work';a.dataset.sid='pane-chat';a.textContent='app.js';
 const bar=document.createElement('div');bar.className='tools turn-files-bar';bar.append(a);card.append(bar);
 a.click();
 await until(()=>host()&&host().querySelector('.sp-diff .patch-table'),'diff view');
 check('a changed file opens the turn\\'s change in the pane, not under the card',!card.querySelector('.diffbox')&&host().querySelectorAll('.sp-diff .patch-table .insert').length>=2&&host().querySelectorAll('.sp-diff .patch-table .delete').length>=2&&tabsN()===n0);
 check('the change was asked for that version and file',/version=4c2a8f1e/.test(diffReqs[diffReqs.length-1]||'')&&/rel=src%2Fapp\\.js/.test(diffReqs[diffReqs.length-1]||''),diffReqs);
 check('on the change, 줄 바꿈 and 복사 (text only) are not shown, nor an empty "more" button',[...host().querySelectorAll('.sp-ftools button')].filter(b=>b.textContent==='줄 바꿈'||b.textContent==='복사').every(b=>!shownEl(b))&&[...host().querySelectorAll('.sp-diff .patch-more')].every(b=>!shownEl(b)));
 check('the header lines of the patch are not drawn as changes',![...host().querySelectorAll('.sp-diff .line-text')].some(x=>/^(\\+\\+|--) [ab]\\//.test(x.textContent)));
 seg('원문').click();
 await until(()=>host().querySelector('.sp-src'),'back to text');
 check('원문 switches from the change to the file as it is now',!!host().querySelector('.sp-src .sp-l')&&seg('변경').getAttribute('aria-pressed')==='false');
 // a picture
 link('로고').click();
 await until(()=>host()&&host().querySelector('.sp-img img')&&host().querySelector('.sp-img img').naturalWidth>0,'picture');
 check('a picture is shown as a picture',host().querySelector('.sp-img img').naturalWidth===320&&!host().querySelector('.sp-src'));
 // a secret name
 link('설정').click();
 await until(()=>host()&&activeTab().textContent.includes('.env')&&[...host().querySelectorAll('button')].some(b=>b.textContent==='확인하고 열기'),'secret');
 check('a secret name is not shown before asking',!host().querySelector('.sp-src')&&fileReqs[fileReqs.length-1].reveal===undefined);
 [...host().querySelectorAll('button')].find(b=>b.textContent==='확인하고 열기').click();
 await until(()=>document.querySelector('.ask [data-a="yes"]'),'ask box');
 document.querySelector('.ask [data-a="yes"]').click();
 await until(()=>host().querySelector('.sp-src'),'revealed');
 check('after one confirmation it is asked for with reveal=1 and shown',fileReqs[fileReqs.length-1].reveal==='1'&&host().querySelector('.sp-src').textContent.includes('TOKEN=abc'));
 // closing a tab and opening it again
 const before=tabsN();
 activeTab().querySelector('.sp-x').click();await tick();
 check('× closes the tab',tabsN()===before-1&&!document.querySelector('#sidePanel .sp-tab .sp-tt[title*=".env"]'));
 document.getElementById('sidePaneMenuBtn').click();await tick(80);
 const menu=document.getElementById('sidePaneMenu');
 const again=[...menu.querySelectorAll('.mi')].find(b=>b.textContent==='.env');
 check('the pane\\'s menu offers the closed tab again and the files of the conversation',!!again&&menu.closest('.menuwrap').classList.contains('open')&&[...menu.querySelectorAll('.mi')].some(b=>b.textContent.startsWith('guide.md')));
 again.click();
 await until(()=>tabsN()===before&&activeTab().textContent.includes('.env'),'reopened');
 check('and opens it again',tabsN()===before);
 await tick(250);
 {const k=(JSON.parse(localStorage.getItem('agentchat.sidePane.tabs')||'{}'))['pane-chat']||{},ts=k.tabs||[],nm=s=>(s.args.path||'').split('/').pop(),g=ts.find(s=>nm(s)==='guide.md'),a=ts.find(s=>nm(s)==='app.js');
  check('the open tabs are kept for the conversation: paths, views and the picked tab, no reveal',ts.length===before&&ts.every(s=>s.type==='file')&&nm(ts[k.active])==='.env'&&g&&g.state.view==='preview'&&a&&a.state.view==='source'&&!JSON.stringify(ts).includes('reveal')&&k.shown===true,k);}
 // the pane keeps its tabs when it is closed or another panel opens
 document.getElementById('sidePaneClose').click();await tick();
 check('닫기 hides the pane',P().style.display==='none'&&!document.body.classList.contains('sp-on'));
 document.getElementById('sidePaneBtn').click();await tick();
 check('「도구 ▾ → 옆 패널」 opens it again with its tabs',P().style.display!=='none'&&tabsN()===before);
 document.getElementById('settingsBtn').click();await tick(80);
 check('another panel takes the column (one panel at a time)',P().style.display==='none'&&document.getElementById('settingsPanel').style.display!=='none');
 link('app.js').click();await tick(80);
 check('a file link brings the pane back with all its tabs, the file picked',P().style.display!=='none'&&document.getElementById('settingsPanel').style.display==='none'&&tabsN()===before&&activeTab().textContent.includes('app.js'));
 // the empty screen
 document.getElementById('sidePaneMenuBtn').click();await tick(80);
 [...document.querySelectorAll('#sidePaneMenu .mi')].find(b=>b.textContent==='탭 모두 닫기').click();
 await until(()=>tabsN()===0&&document.querySelectorAll('#sidePanel .sp-empty .sp-frow').length===2,'empty screen');
 check('with no tab, the empty screen lists the files the conversation worked on',shownEl(document.querySelector('#sidePanel .sp-empty')));
 document.querySelector('#sidePanel .sp-empty .sp-frow').click();
 await until(()=>tabsN()===1&&host()&&host().querySelector('.sp-diff, .sp-src'),'from the list');
 check('a file of that list opens with its change',activeTab().textContent.includes('app.js')&&!!host().querySelector('.sp-diff'));
 // width
 const D=()=>document.getElementById('drawer').getBoundingClientRect();
 if(W>1180){
   const grip=document.querySelector('#sidePanel .sp-grip'),r0=D();
   const ev=(t,x)=>grip.dispatchEvent(new PointerEvent(t,{bubbles:true,clientX:x,clientY:300,button:0,pointerId:1,pointerType:'mouse'}));
   ev('pointerdown',r0.left+2);ev('pointermove',r0.left-120);ev('pointerup',r0.left-120);await tick(80);
   const saved=Number(localStorage.getItem('agentchat.sidePane.width'));
   check('dragging the border widens the pane and keeps the width',Math.abs(D().width-(r0.width+122))<=3&&Math.abs(saved-D().width)<=2,{before:r0.width,after:D().width,saved});
   sessionStorage.setItem('sp-keep','1');
 } else if(W>640){
   const saved=Number(localStorage.getItem('agentchat.sidePane.width'));
   check('the kept width is used here too',saved>0&&Math.abs(D().width-Math.min(saved,innerWidth))<=2,{saved,w:D().width});
 }
 if(W>640){
   document.getElementById('sidePaneWide').click();await tick(80);
   check('넓게 보기 covers the conversation and leaves the conversation list',document.body.classList.contains('sp-wide')&&Math.abs(D().left-(W>900?300:0))<=1&&Math.abs(D().right-innerWidth)<=1&&localStorage.getItem('agentchat.sidePane.wide')==='1',{l:D().left,r:D().right});
   document.getElementById('sidePaneWide').click();await tick(80);
   check('and goes back',!document.body.classList.contains('sp-wide')&&D().width<innerWidth-200);
 } else {
   const c=document.getElementById('sidePaneClose').getBoundingClientRect();
   check('on a phone the pane takes the whole screen',Math.abs(D().left)<=1&&Math.abs(D().width-innerWidth)<=1&&Math.abs(D().top)<=1&&Math.abs(D().height-innerHeight)<=1,D());
   check('its close button is in sight and big enough to press',shownEl(document.getElementById('sidePaneClose'))&&c.height>=34&&c.right<=innerWidth&&c.top>=0,{h:c.height,r:c.right});
   check('넓게 보기 and the border are not offered there',!shownEl(document.getElementById('sidePaneWide'))&&!shownEl(document.querySelector('#sidePanel .sp-grip')));
   check('nothing in the pane is wider than the screen',document.querySelector('#sidePanel').scrollWidth<=innerWidth+1,document.querySelector('#sidePanel').scrollWidth);
 }
 if(W===1366){const p=SidePane.open('probe',{id:'p1'},{focus:false,show:false});p.data.n=9;SidePane.persist();await tick(250);
   const k=(JSON.parse(localStorage.getItem('agentchat.sidePane.tabs')||'{}'))['pane-chat']||{};
   check('a kind with persist keeps what it returns',(k.tabs||[]).length===2&&k.tabs[1].type==='probe'&&k.tabs[1].state.n===9&&k.active===0,k);}
 if(W===1366){ /* tabs per conversation; the 1000 frame expects pane-chat as this frame leaves it (its file picked, the probe, shown) */
   const vis=()=>[...document.querySelectorAll('#sidePanel .sp-tab')].filter(t=>shownEl(t));
   const row=nm=>[...document.querySelectorAll('#convs .conv')].find(r=>r.textContent.includes(nm));
   const mine=c=>SidePane.tabs().filter(t=>t.conv===c);
   const appTab=SidePane.active();
   await selectConv(testConvs[1]);await tick(80);
   check('another conversation hides this one\\'s tabs: no tab row, the empty screen, the pane still open',vis().length===0&&!shownEl(document.querySelector('#sidePanel .sp-tabs'))&&shownEl(document.querySelector('#sidePanel .sp-empty'))&&P().style.display!=='none'&&SidePane.active()===null&&mine('pane-chat').length===2,{vis:vis().length,act:SidePane.active()&&SidePane.active().conv});
   SidePane.openFile('docs/guide.md',{cwd:'C:/work'});
   await until(()=>host()&&host().querySelector('.sp-md'),'guide in pane-two');
   SidePane.openFile('src/app.js',{cwd:'C:/work'});
   await until(()=>host()&&host().querySelector('.sp-src')&&activeTab().textContent.includes('app.js'),'app.js in pane-two');
   check('its own tabs open there, and the same file as in the other conversation is a tab of its own',vis().length===2&&mine('pane-two').length===2&&SidePane.tabs().filter(t=>t.type==='file'&&/app\\.js$/.test(t.args.path)).length===2,{vis:vis().map(t=>t.textContent),all:SidePane.tabs().map(t=>t.conv+':'+t.type)});
   SidePane.register({type:'waiter',icon:'❯',oneTab:true,key:a=>a.id,title:a=>'waiter '+a.id,mount(h){h.append(document.createTextNode('waiting for input'))}});
   const w1=SidePane.open('waiter',{id:'w1'},{show:false,focus:false,conv:'pane-chat'}); /* like a model's terminal of the other conversation */
   const before=activeTab().textContent;
   w1.attention('입력이 필요합니다: 비밀번호를 넣어 주세요',{open:true});await tick(120);
   check('a waiting tab of a conversation not on screen leaves the pane where it is',activeTab().textContent===before&&SidePane.active().conv==='pane-two'&&!w1.inView(),{act:activeTab().textContent});
   check('its row in the list says 「❯ 입력 대기」, the other rows do not',!!(row('Side pane')&&row('Side pane').querySelector('.spwait'))&&shownEl(row('Side pane').querySelector('.spwait'))&&!row('Second chat').querySelector('.spwait')&&SidePane.waiting('pane-chat'),row('Side pane')&&row('Side pane').innerHTML.slice(0,300));
   check('a toast names that conversation',/「Side pane」/.test(document.getElementById('toasts').innerText)&&/비밀번호를 넣어 주세요/.test(document.getElementById('toasts').innerText),document.getElementById('toasts').innerText);
   SidePane.hide();await tick(40);
   await selectConv(testConvs[0]);await tick(120);
   check('picking that conversation opens the pane on the waiting tab, and the mark goes',P().style.display!=='none'&&SidePane.active()===w1&&!document.querySelector('#convs .spwait')&&!SidePane.waiting('pane-chat'),{act:SidePane.active()&&SidePane.active().args,mark:!!document.querySelector('#convs .spwait')});
   check('its own tabs are back, the other conversation\\'s hidden',vis().length===3&&vis().every(t=>!/guide\\.md/.test(t.textContent)),vis().map(t=>t.textContent));
   const w2=SidePane.open('waiter',{id:'w2'},{show:false,focus:false,conv:'pane-two'});
   w2.attention('입력이 필요합니다: 한 번 더',{open:true});await tick(80);
   const marked=!!(row('Second chat')&&row('Second chat').querySelector('.spwait'));
   w2.settle();await tick(80);
   check('settle() (the wait is over elsewhere) takes the mark away',marked&&!document.querySelector('#convs .spwait')&&!SidePane.waiting('pane-two'),{marked});
   w1.close();w2.close();
   await selectConv(null);await tick(80);
   check('the whole view shows none of the conversations\\' tabs',vis().length===0,vis().map(t=>t.textContent));
   SidePane.openFile('src/app.js',{cwd:'C:/work'});
   await until(()=>host()&&host().querySelector('.sp-src'),'app.js in the whole view');
   await tick(250);
   check('a tab opened there belongs to the whole view\\'s own set, kept as *',vis().length===1&&mine('').length===1&&((JSON.parse(localStorage.getItem('agentchat.sidePane.tabs')||'{}'))['*']||{tabs:[]}).tabs.length===1,localStorage.getItem('agentchat.sidePane.tabs'));
   await selectConv(testConvs[0]);await tick(80);
   const hiddenThere=vis().length===2&&mine('').length===1&&!mine('')[0].inView();
   await selectConv(null);await tick(80);
   check('it is hidden in a conversation and comes back in the whole view',hiddenThere&&vis().length===1&&SidePane.active()&&SidePane.active().conv==='',{hiddenThere,vis:vis().length});
   SidePane.active().close();
   await selectConv(testConvs[1]);await tick(80);
   document.getElementById('sidePaneMenuBtn').click();await tick(80);
   [...document.querySelectorAll('#sidePaneMenu .mi')].find(b=>b.textContent==='탭 모두 닫기').click();await tick(80);
   check('「탭 모두 닫기」 closes this conversation\\'s tabs only',mine('pane-two').length===0&&mine('pane-chat').length===2,SidePane.tabs().map(t=>t.conv+':'+t.type));
   await selectConv(testConvs[0]);appTab.activate();await tick(250);
   const k2=JSON.parse(localStorage.getItem('agentchat.sidePane.tabs')||'{}');
   check('nothing is left kept for the other conversation or the whole view; this one is as it was',!k2['pane-two']&&!k2['*']&&(k2['pane-chat']||{tabs:[]}).tabs.length===2&&k2['pane-chat'].active===0&&k2['pane-chat'].shown===true,k2);
 }
 check('no browser errors',testErrors.length===0,testErrors);
}catch(e){results.push({name:W+'px: test exception',ok:false,info:String(e&&e.stack||e)})}
parent.postMessage({width:W,results},'*');
})();
</script>`;

// one frame at a time: the frames share one origin, so one localStorage
const harness = '<!doctype html><meta charset="utf-8"><pre id="sp-result">waiting</pre>' +
  `<script>const widths=${JSON.stringify(WIDTHS)},got=[];
  const next=()=>{const w=widths[got.length];if(w===undefined){document.getElementById('sp-result').textContent=JSON.stringify(got.flatMap(g=>g.results));return}
    const f=document.createElement('iframe');f.title='Fixture '+w;f.width=w;f.height=820;f.src='/chat?w='+w+'#c=pane-chat';document.body.appendChild(f)};
  addEventListener('message',e=>{got.push(e.data);next()});next()</script>`;

// the fake server: the page with the fixture in front; extra (a string of HTML) goes before </body>; lang 'en' boots English
function startFixture({ file, lang = 'ko', extra = driver } = {}) {
  file = file || path.resolve(__dirname, '..', '..', 'src', 'server', 'live-view.js');
  const web = webDirFor(file), page = readPage(file);
  const dict = lang === 'en' ? JSON.parse(fs.readFileSync(path.join(web, 'i18n', 'en.json'), 'utf8')) : null;
  const assets = { '/chat-ui.css': 'text/css', '/chat-ui.js': 'application/javascript', '/i18n.js': 'application/javascript', '/side-pane.css': 'text/css', '/side-pane.js': 'application/javascript', '/code-diff.css': 'text/css', '/code-diff.js': 'application/javascript' };
  const server = http.createServer((req, res) => {
    const u = req.url.split('?')[0];
    const send = (type, body) => { res.setHeader('Content-Type', type + '; charset=utf-8'); res.end(body); };
    if (u === '/') return send('text/html', harness);
    if (u === '/chat') { // English: the boot goes before /i18n.js, which reads it once when it loads
      const boot = lang === 'en' ? `<script>window.__I18N_BOOT=${JSON.stringify({ lang: 'en', dict })};</script>` : '';
      return send('text/html', page.replace('<script src="/i18n.js">', boot + '<script src="/i18n.js">').replace('<script>', pre(lang, dict) + '<script>').replace('</body>', extra + '</body>'));
    }
    if (assets[u]) return send(assets[u], fs.readFileSync(path.join(web, u.slice(1)), 'utf8'));
    res.statusCode = 404; res.end();
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({ server, url: 'http://127.0.0.1:' + server.address().port })));
}

async function main() {
  const { server, url } = await startFixture({ file: process.argv[2] });
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'side-pane-test-'));
  try {
    const chrome = process.env.CHROME_BIN || path.join(process.env.ProgramFiles || '', 'Google', 'Chrome', 'Application', 'chrome.exe');
    const { stdout } = await promisify(execFile)(chrome, ['--headless=new', '--disable-background-networking', '--disable-extensions', '--no-first-run', '--hide-scrollbars',
      '--user-data-dir=' + profile, '--window-size=1400,900', '--virtual-time-budget=30000', '--dump-dom', url + '/'],
      { windowsHide: true, timeout: 90000, maxBuffer: 16 * 1024 * 1024 });
    const m = stdout.match(/<pre id="sp-result">([\s\S]*?)<\/pre>/);
    if (!m || m[1] === 'waiting') throw Error('the browser checks did not finish');
    const results = JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&'));
    for (const r of results) console.log((r.ok ? 'ok   ' : 'FAIL ') + r.name + (r.info !== undefined ? ' ' + JSON.stringify(r.info).slice(0, 400) : ''));
    const bad = results.filter(r => !r.ok).length;
    console.log(bad ? bad + ' check(s) failed' : 'all ' + results.length + ' checks passed');
    if (bad) process.exitCode = 1;
  } finally {
    server.close();
    if (path.dirname(profile) === os.tmpdir() && path.basename(profile).startsWith('side-pane-test-')) fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
}
if (require.main === module) main().catch(e => { console.error(e); process.exitCode = 1; });
module.exports = { startFixture, WIDTHS };
