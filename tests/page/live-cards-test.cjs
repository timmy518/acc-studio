'use strict';
// The running and finished turn cards in the real page, in headless Chrome; every API is fake, no server or model runs.
//   1. scrolling: a reader who scrolled up (the page or a running card's step list) stays there whatever comes in, and the view
//      follows again once they are back at the bottom or press ↓
// Usage: node tests/page/live-cards-test.cjs [path to a live-view.js]
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http');
const {execFile}=require('node:child_process'),{promisify}=require('node:util');
const file=process.argv[2]||path.resolve(__dirname,'..','..','src','server','live-view.js');
const web=fs.existsSync(path.join(path.dirname(file),'web','chat-ui.js'))?path.join(path.dirname(file),'web'):path.resolve(path.dirname(file),'..','..','web');
const page=require('./read-page').readPage(file);
const pre=`<script>
window.testErrors=[];window.addEventListener('error',e=>testErrors.push(e.message));
window.testConvs=[{root:'conv-a',members:['sess-a'],agents:['claude','codex'],latest:{claude:'sess-a'},agent:'claude',name:'Cards',cwd:'C:/work',project:'work',last_ts:'2026-12-10T01:00:00Z',webchat:true}];
window.fakeEntries=[];window.fakeSteps=[];window.fakeTurns={};
window.EventSource=class {constructor(){this.handlers={};window.lastTestStream=this}addEventListener(name,fn){this.handlers[name]=fn}close(){}};
window.fetch=async(url,opts)=>{
 let data={};const u=String(url);
 if(u==='/api/sessions')data={sessions:testConvs};
 else if(u==='/api/meta')data={folders:[],defaultCwd:'C:/work',settings:{},sessions:{},local:true,agy:false,models:{claude:[{slug:'claude',name:'Claude'}],codex:[{slug:'codex',name:'Codex'}],claudeEfforts:[],codexLevels:[]}};
 else if(u.startsWith('/api/entries'))data={entries:fakeEntries,total:fakeEntries.length,logSize:0,now:new Date().toISOString()};
 else if(u.startsWith('/api/steps?')){const q=new URL(u,location.href).searchParams;
   if(q.get('view')==='turn'){const t=fakeTurns[q.get('job')];data=t?{steps:t}:{error:'none'}}
   else data={records:fakeSteps}}
 return {ok:true,status:200,json:async()=>data,text:async()=>JSON.stringify(data)};
};
</script>`;
const driver=`<script>
(async()=>{
const results=[];const check=(name,ok,info)=>results.push({name,ok:!!ok,info:ok?undefined:info});
const tick=()=>new Promise(r=>setTimeout(r,30));
const frames=async(n)=>{for(let i=0;i<(n||3);i++)await new Promise(r=>setTimeout(r,20))}; /* scroll events come with the next frame; under a virtual time budget timers stand in for frames */
const until=async(fn,what)=>{for(let i=0;i<150;i++){if(fn())return;await tick()}throw Error('Timed out waiting for '+(what||'a browser event'))};
const long=n=>Array.from({length:n},(_,i)=>'line '+i).join('\\n\\n');
/* the reader's own scrolling, as the page sees it: an input event, then the box moves */
const userScroll=async(box,top)=>{box.dispatchEvent(new WheelEvent('wheel',{bubbles:true,deltaY:top<box.scrollTop?-100:100}));box.scrollTop=top;box.dispatchEvent(new Event('scroll'));await frames(3);await tick()};
/* headless Chrome without frames may not send the scroll event of a move: the tests send it themselves (a real one arriving too is harmless) */
const pageScroll=async(box,top)=>{box.scrollTop=top;box.dispatchEvent(new Event('scroll'));await frames(3)};
const endIntent=()=>{if(typeof scrollUser!=='undefined'){scrollUser.at=0;scrollUser.hold=false}}; /* the reader stops scrolling (no waiting out the page's grace time) */
const bottomGap=b=>b.scrollHeight-b.scrollTop-b.clientHeight;
try{
 await until(()=>state.sel&&state.sel.root==='conv-a','the conversation');
 const t0=Date.parse('2026-12-10T01:00:00Z');
 fakeEntries.length=0;
 for(let i=0;i<12;i++){fakeEntries.push({role:'user',agent:'claude',session_id:'sess-a',ts:new Date(t0+i*60000).toISOString(),summary:'question '+i});fakeEntries.push({role:'assistant',agent:'claude',session_id:'sess-a',ts:new Date(t0+i*60000+20000).toISOString(),summary:'answer '+i+'\\n\\n'+long(8)})}
 state.entries=[];state.lastTs='';state.polledOnce=false;await poll();await tick();
 const sc=$('#scroll');
 check('the seeded conversation scrolls',sc.scrollHeight>sc.clientHeight+600,[sc.scrollHeight,sc.clientHeight]);
 // ---- 1. scrolling ----
 const start=new Date(t0+13*60000).toISOString();
 onEvent('job.start',{jobId:'run1',agent:'claude',root:'conv-a',sessionId:'sess-a',startedAt:start,text:'running request'});
 for(let n=0;n<30;n++)onEvent('job.step',{jobId:'run1',step:{n,kind:'tool',tool:'Bash',label:'command '+n,detail:'echo '+n,state:'done'}});
 await frames(2);
 const rows=$('#live-run1 .steps .sl');
 check('a running card opens its step list',rows&&$('#live-run1 .steps').classList.contains('open'));
 check('the step list follows its newest step',rows.scrollHeight>rows.clientHeight&&bottomGap(rows)<=2,[rows.scrollHeight,rows.clientHeight,rows.scrollTop]);
 check('the page follows the running card',bottomGap(sc)<=2,[bottomGap(sc)]);
 await userScroll(rows,0);endIntent();
 onEvent('job.step',{jobId:'run1',step:{n:30,kind:'tool',tool:'Bash',label:'command 30',state:'run'}});
 onEvent('job.step',{jobId:'run1',step:{n:30,kind:'tool',tool:'Bash',label:'command 30',state:'done'}});
 await frames(2);
 check('a step list scrolled up stays where the reader is when steps come in',rows.scrollTop===0,[rows.scrollTop]);
 await userScroll(rows,rows.scrollHeight);endIntent();
 onEvent('job.step',{jobId:'run1',step:{n:31,kind:'tool',tool:'Read',label:'read 31',state:'done'}});
 await frames(2);
 check('back at its bottom, the step list follows again',bottomGap(rows)<=2,[bottomGap(rows)]);
 const up=Math.max(0,sc.scrollTop-700);
 await userScroll(sc,up);endIntent();
 check('scrolling the page up stops following',state.atBottom===false&&Math.abs(sc.scrollTop-up)<=1,[state.atBottom,sc.scrollTop,up]);
 for(let i=0;i<8;i++){onEvent('job.text',{jobId:'run1',text:'part '+i+'\\n\\n'+long(4),delta:true});onEvent('job.step',{jobId:'run1',step:{n:32+i,kind:'tool',tool:'Bash',label:'more '+i,state:'done'}});await frames(1)}
 onEvent('job.step',{jobId:'run1',step:{n:40,kind:'say',label:'said',detail:'said'}}); /* the answer text starts over: the list shrinks for a moment */
 onEvent('job.text',{jobId:'run1',text:'short'});
 await frames(3);
 check('text and steps coming in leave a reader who scrolled up where they are',Math.abs(sc.scrollTop-up)<=1&&state.atBottom===false,[sc.scrollTop,up]);
 await pageScroll(sc,sc.scrollHeight); /* a move the page makes itself (no wheel, touch, key or scroll bar), as when the list shrinks for a moment */
 check('a scroll the page makes itself does not turn following back on',state.atBottom===false,[state.atBottom]);
 await pageScroll(sc,up);
 onEvent('job.text',{jobId:'run1',text:'\\n\\n'+long(3),delta:true});await frames(2);
 check('and the next text leaves the reader in place',Math.abs(sc.scrollTop-up)<=1,[sc.scrollTop,up]);
 await userScroll(sc,sc.scrollHeight);endIntent();
 check('scrolling back to the bottom follows again',state.atBottom===true);
 onEvent('job.text',{jobId:'run1',text:'\\n\\n'+long(6),delta:true});await frames(2);
 check('and the newest text is in view',bottomGap(sc)<=2,[bottomGap(sc)]);
 await userScroll(sc,Math.max(0,sc.scrollTop-900));endIntent();
 const top2=sc.scrollTop;state.f.text='';render();await frames(2);
 check('a redrawn list keeps the place of a reader who scrolled up',Math.abs(sc.scrollTop-top2)<=1,[sc.scrollTop,top2]);
 $('#jump').onclick();onEvent('job.text',{jobId:'run1',text:'\\n\\n'+long(3),delta:true});await frames(2);
 check('the ↓ button follows again',state.atBottom===true&&bottomGap(sc)<=2,[state.atBottom,bottomGap(sc)]);
 check('No browser runtime errors',testErrors.length===0,testErrors);
}catch(e){results.push({name:'test exception',ok:false,info:e.stack})}
const out=document.createElement('pre');out.id='cards-result';out.textContent=JSON.stringify(results);document.body.appendChild(out);
})();
</script>`;
async function main(){
 const server=http.createServer((req,res)=>{const u=req.url.split('?')[0];if(u==='/i18n.js'||u==='/chat-ui.js'||u==='/chat-ui.css'){res.setHeader('Content-Type',(u.endsWith('.css')?'text/css':'application/javascript')+'; charset=utf-8');res.end(fs.readFileSync(path.join(web,u.slice(1)),'utf8'));return}res.setHeader('Content-Type','text/html; charset=utf-8');res.end(page.replace('<script>',pre+'<script>').replace('</body>',driver+'</body>'))});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const profile=fs.mkdtempSync(path.join(os.tmpdir(),'cards-test-'));
 try{
  const chrome=process.env.CHROME_BIN||path.join(process.env.ProgramFiles||'C:\\Program Files','Google','Chrome','Application','chrome.exe');
  const {stdout}=await promisify(execFile)(chrome,['--headless=new','--disable-background-networking','--disable-extensions','--no-first-run','--window-size=1000,800','--user-data-dir='+profile,'--virtual-time-budget=20000','--dump-dom','http://127.0.0.1:'+server.address().port+'/#c=conv-a'],{windowsHide:true,timeout:60000,maxBuffer:32*1024*1024});
  const m=stdout.match(/<pre id="cards-result">([\s\S]*?)<\/pre>/);if(!m)throw Error('Browser tests did not finish.');
  const results=JSON.parse(m[1].replace(/&quot;/g,'"').replace(/&gt;/g,'>').replace(/&lt;/g,'<').replace(/&amp;/g,'&'));
  for(const r of results)console.log((r.ok?'PASS ':'FAIL ')+r.name+(r.info!==undefined?' '+JSON.stringify(r.info):''));
  if(results.some(r=>!r.ok))process.exitCode=1;
  console.log(results.filter(r=>r.ok).length+'/'+results.length+' passed');
 }finally{server.close();if(path.dirname(profile)===os.tmpdir()&&path.basename(profile).startsWith('cards-test-'))fs.rmSync(profile,{recursive:true,force:true,maxRetries:5,retryDelay:150})}
}
main().catch(e=>{console.error(e);process.exitCode=1});
