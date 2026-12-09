'use strict';
const $=k=>document.getElementById(k),out=(id,v)=>{$(id).textContent=typeof v==='string'?v:JSON.stringify(v,null,2);};
const record=location.hash.slice(1).split('/')[0],route='/api/work-versions/'+encodeURIComponent(record)+'/studio';
const names={codex:'Codex',claude:'Claude',antigravity:'Antigravity'},states={open:'작업 중',split:'스택',merged:'병합됨',archived:'보관',pending:'대기',testing:'검사 중',failed:'검사 실패',conflict:'충돌',resolved:'해결',cancelled:'취소'};
let branchOffset=0,diffFile='';
let data={},chosen=location.hash.slice(1).split('/')[1]||'',page='files',editVersion='',dirty=false,busy=false,selectionEpoch=0;
function msg(v,failed=false){out('status',v);$('status').className=failed?'error':'';}
const short=id=>String(id||'').slice(0,8);
function el(tag,text){const e=document.createElement(tag);if(text!==undefined)e.textContent=text;return e;}
function button(label,action){const b=el('button',label);b.type='button';b.onclick=()=>execute(action);return b;}
function options(id,items,placeholder){const s=$(id),old=s.value;s.replaceChildren();if(placeholder)s.add(new Option(placeholder,''));for(const [key,name] of items)s.add(new Option(name,key));if([...s.options].some(o=>o.value===old))s.value=old;}
async function call(op,body={}){
  const res=await fetch(route,{method:'POST',headers:{'Content-Type':'application/json','X-Agent-Chat':'1'},body:JSON.stringify({op,...body})});
  const result=await res.json();if(!res.ok||result.error && !['evaluate'].includes(op))throw Error(result.error||'요청 실패');return result;
}
const task=(op,args={})=>{if(!chosen||!data.selected)throw Error('작업 분기를 선택하세요.');return call(op,{task:chosen,expected:data.selected.tip,...args});};
async function execute(action){if(busy)return;busy=true;try{msg('처리 중…');await action();if($('status').textContent==='처리 중…')msg('완료');}catch(e){msg(e.message,true);}finally{busy=false;}}
function event(id,action){$(id).onclick=()=>execute(action);}
function clearFile(){selectionEpoch++;$('file').value='';$('editor').value='';$('editor').disabled=false;out('fileMeta','');dirty=false;editVersion=data.selected?.tip||'';}
function discard(){return !dirty||confirm('저장하지 않은 편집을 닫을까요?');}
async function select(id){if(!discard())return;chosen=id;clearFile();location.replace('#'+record+(id?'/'+id:''));await refresh();}
async function loadFile(path){
  if(!discard())return;const token=++selectionEpoch,version=data.selected.tip,branch=chosen;
  const v=await task('read',{space:$('space').value,path});
  if(token!==selectionEpoch||branch!==chosen)return;
  $('file').value=path;$('editor').value=v.text??'';$('editor').disabled=v.exists&&v.text===null;
  out('fileMeta',v.exists?v.bytes+' B · SHA-256 '+v.sha256+(v.provenance?' · '+(v.provenance.actor||'작성 기록')+' '+short(v.provenance.revision)+(v.provenance.verifiedAt?' · 검사 통과':''):''):'새 파일');editVersion=version;dirty=false;
}
function renderFiles(){
  const list=$('fileList');list.replaceChildren();for(const name of data[$('space').value]||[])list.append(button(name,()=>loadFile(name)));
  if(!list.children.length)list.append(el('span','저장된 항목 없음'));
}
function renderQueue(){
  const panel=$('queue');panel.replaceChildren();
  for(const q of (data.queue||[]).filter(v=>v.task===chosen)){
    const a=el('article');a.append(el('strong',states[q.status]||q.status),el('div',q.at+' · '+short(q.tip)));
    for(const step of q.info?.steps||[])a.append(el('div',(step.ok?'✓ ':'× ')+step.name));
    if(q.info?.error)a.append(el('pre',q.info.error));
    if(q.status==='failed'&&q.info?.steps?.length)a.append(el('pre',q.info.steps.filter(s=>!s.ok).map(s=>s.output).join('\n')));
    if(q.status==='conflict'){
      const choices=[];
      for(const c of q.info.conflicts){
        const row=el('label',c.name+' · '+c.reason+' '),s=el('select');
        for(const [v,n] of [['','선택'],...(c.conflictText?[['text','인라인 충돌 편집 해결']]:[]),['task','이 분기 전체'],['main','main 전체'],['base','공통 기준 전체']])s.add(new Option(n,v));
        row.append(s);a.append(row);
        let ta=null;
        if(c.conflictText){
          ta=el('textarea');ta.rows=10;ta.spellcheck=false;ta.value=c.conflictText;s.value='text';
          s.onchange=()=>{ta.hidden=s.value!=='text';};
          a.append(ta);
        }
        choices.push({c,s,ta});
      }
      a.append(button('해결 버전 저장',async()=>{await task('resolve',{choices:choices.map(({c,s,ta})=>({kind:c.kind,path:c.name,use:s.value,...(s.value==='text'&&ta?{text:ta.value}:{})}))});await refresh();}));
    }
    panel.append(a);
  }
  if(!panel.children.length)panel.append(el('p','이 분기의 제출 기록이 없습니다.'));
}
function showPage(id){page=id;for(const b of document.querySelectorAll('[data-page]')){const on=b.dataset.page===page;b.classList.toggle('active',on);b.setAttribute('aria-pressed',String(on));$(b.dataset.page).hidden=!on;}}
async function refresh(){
  const branch=chosen,suffix='?'+new URLSearchParams({task:chosen,offset:branchOffset});
  const res=await fetch(route+suffix);const next=await res.json();if(!res.ok)throw Error(next.error||'작업 기록을 열 수 없습니다.');
  if(branch!==chosen)return;data=next;
  $('newProject').hidden=data.ready;$('branches').hidden=!data.ready;$('ready').hidden=!data.ready;
  if(!data.ready){msg('이 시점의 파일과 대화로 작업공간을 시작할 수 있습니다.');return;}
  $('paging').hidden=data.totalTasks<=100;$('prevBranches').disabled=branchOffset===0;$('nextBranches').disabled=branchOffset+100>=data.totalTasks;
  out('mainRev','main · '+short(data.main));const tasks=data.tasks||[];
  if(!chosen && tasks.length){chosen=tasks.find(t=>t.state==='open')?.id||tasks[0].id;return refresh();}
  $('branchList').replaceChildren();for(const t of tasks){const b=button(t.title+' · '+(states[t.state]||t.state),()=>select(t.id));b.classList.toggle('active',t.id===chosen);$('branchList').append(b);}
  const t=data.selected;$('taskPanel').hidden=!t;if(t){
    out('name',t.title);out('branchMeta',(names[t.owner]||t.owner)+' · '+short(t.tip)+' · '+states[t.state]+(data.trialDraft?' · 시험 구성 '+short(data.trialDraft):''));
    options('depends',tasks.filter(x=>x.id!==t.id&&x.state!=='archived').map(x=>[x.id,x.title]),'없음');
    renderFiles();renderQueue();$('reviewList').replaceChildren();
    for(const review of data.reviews||[]){
      const row=el('p',({open:'검토 대기',approved:'승인',changes:'수정 요청',merged:'병합',superseded:'새 검토로 대체'}[review.status]||review.status)+' · '+short(review.tip)+' '+(review.note||'')+' ');
      if(review.status==='open'&&review.tip===t.tip)for(const [decision,label] of [['approved','승인'],['changes','수정 요청']])row.append(button(label,async()=>{await task('decide',{review:review.id,decision,note:$('reviewNote').value});await refresh();}));
      $('reviewList').append(row);
    }
    $('claims').replaceChildren(...data.claims.map(c=>el('li',c.file+(c.symbol?' #'+c.symbol:'')+' · '+short(c.task))));
    $('ops').replaceChildren();for(const o of data.ops||[]){const row=el('article');row.append(el('span',o.kind+' · '+short(o.after)+' · '+o.at+' '));
      if(o.after)row.append(button('기록',async()=>out('trace',await task('history',{revision:o.after,allActors:$('allActors').checked}))),button('여기서 분기',async()=>{
        if(!discard())return;const n=await call('fork',{revision:o.after,title:t.title+' · '+short(o.after),owner:t.owner});chosen=n.id;clearFile();await refresh();}),button('세션 되감기 분기',async()=>{
        if(!discard())return;const n=await call('fork',{revision:o.after,title:t.title+' · rewind '+short(o.after),owner:t.owner});const rw=await call('rewind',{task:n.id,revision:o.after});out('trace',rw);chosen=n.id;clearFile();await refresh();}));
      if(o.after&&o.after!==t.tip&&t.state==='open')row.append(button('이 시점으로 복원',async()=>{await task('undo',{toOperation:o.id});await refresh();}));
      if(o.after===t.tip&&o.before&&t.state==='open')row.append(button('이 조작 되돌리기',async()=>{await task('undo',{operation:o.id});await refresh();}));$('ops').append(row);}
    if(!dirty&&!$('file').value)editVersion=t.tip;
    showPage(page);
  }
  options('points',(data.points||[]).map(x=>[x.id,x.name+' · '+x.at]));
  const rel=data.releases;options('drafts',rel.drafts.map(x=>[x.id,x.name+' · '+short(x.id)]));
  out('channel','안정 '+(short(rel.channel.stable)||'기본')+' · 카나리 '+(short(rel.channel.canary)||'없음')+' '+rel.channel.percent+'%');
}
document.querySelectorAll('[data-page]').forEach(b=>b.onclick=()=>showPage(b.dataset.page));
const spec={agents:{codex:{instruction:'테스트 결과를 기록하세요.'}},workflow:'변경과 검증 결과를 함께 기록하세요.',routing:{entry:'choose',nodes:{choose:{contains:'검토',yes:'review',no:'build'},review:{agent:'claude',mode:'readonly'},build:{agent:'codex',mode:'safe'}}},gates:{tests:[],allowNoTests:false},evaluation:[],rollback:{minRuns:5,errorPercent:20}};
$('spec').value=JSON.stringify(spec,null,2);
event('init',async()=>{await call('init');await refresh();});
event('fork',async()=>{if(!discard())return;const from=$('origin').value,params={title:$('title').value,owner:$('owner').value};
  if(from==='selected'){if(!chosen)throw Error('기준 분기를 선택하세요.');params.parent=chosen;}
  if(['before','after'].includes(from)){params.from='record';params.point=from;}
  const n=await call('fork',params);chosen=n.id;clearFile();$('title').value='';await refresh();});
event('chat',async()=>{const r=await task('checkout');location.assign('/?'+new URLSearchParams({workFolder:r.folder,workAgent:data.selected.owner}));});
$('space').onchange=()=>{if(!discard()){$('space').value=$('space').value==='files'?'context':'files';return;}clearFile();renderFiles();};
$('editor').oninput=()=>dirty=true;$('file').oninput=()=>dirty=true;
event('empty',()=>{if(discard())clearFile();});
async function save(remove){const path=$('file').value.trim();if(!path)throw Error('경로를 입력하세요.');
  if(remove&&!confirm(path+' 파일을 이 분기에서 삭제할까요?'))return;
  if(!remove&&$('editor').disabled)throw Error('바이너리는 WebDAV 또는 작업 폴더에서 수정하세요.');
  await task('write',{space:$('space').value,path,text:$('editor').value,expected:editVersion||data.selected.tip,remove});
  dirty=false;clearFile();await refresh();if(!remove)await loadFile(path);}
event('save',()=>save(false));event('delete',()=>save(true));
for(const id of ['claim','unclaim'])event(id,async()=>{await task('claim',{path:$('file').value,symbol:$('symbol').value.trim(),release:id==='unclaim'});await refresh();});
for(const id of ['query','mutate','rows'])event(id,async()=>{const body={path:$('dbPath').value.trim(),sql:$('sql').value,readonly:id==='query'};out('dbResult',await task(id==='rows'?'row-diff':'sql',body));await refresh();});
event('askReview',async()=>{await task('review');await refresh();});
event('submit',async()=>{await task('submit',{dependencies:$('depends').value?[$('depends').value]:[]});await refresh();});
event('split',async()=>{await task('stack');await refresh();});event('cancel',async()=>{await task('cancel');await refresh();});
event('checkpoint',async()=>{await task('checkpoint');await refresh();});event('showTrace',async()=>out('trace',await task('history',{allActors:$('allActors').checked})));
event('undoMulti',async()=>{const n=Number(prompt('몇 단계 되돌릴까요? (1–20)','2'));if(!Number.isInteger(n)||n<1)return;await task('undo',{steps:n});await refresh();});
for(const [id,op] of [['doltQuery','dolt-sql'],['doltMutate','dolt-sql'],['doltDiff','dolt-diff'],['doltMerge','dolt-merge'],['doltBranches','dolt-branches'],['doltRollback','dolt-rollback']]){
  event(id,async()=>{const body={db:$('doltDb').value.trim()||'maindb',sql:$('doltSql').value,readonly:id==='doltQuery'};out('doltResult',await task(op,body));});
}
event('jjStatus',async()=>out('gitResult',await call('jj-status')));
event('jjSync',async()=>out('gitResult',await task('jj-sync')));
event('jjOpLog',async()=>out('gitResult',await call('jj-op-log')));
event('jjOpUndo',async()=>out('gitResult',await call('jj-op-undo',{steps:1})));
event('ghSync',async()=>out('gitResult',await task('github-sync',{githubRepo:$('ghRepo').value.trim()||undefined,createPrivate:true})));
event('catStatus',async()=>out('gitResult',await call('catalog-get')));
event('evalSandbox',async()=>{out('releaseResult',await call('evaluate-sandbox',{draft:draft(),dryRun:true}));await refresh();});
event('evalSandboxLive',async()=>{if(!confirm('격리 분기에서 후보 구성으로 실제 모델을 실행해 평가할까요?'))return;out('releaseResult',await call('evaluate-sandbox',{draft:draft(),live:true,dryRun:false}));await refresh();});
for(const [id,dry] of [['dagDryRun',true],['dagLiveRun',false]]){
  event(id,async()=>{out('routeResult',await task('workflow-run',{draft:draft()||undefined,request:$('routingRequest').value,dryRun:dry}));await refresh();});
}
async function renderCtxResults(items){
  const box=$('ctxList');box.replaceChildren();
  if(!items||!items.length){box.append(el('p','검색된 컨텍스트 기록이 없습니다.'));return;}
  const latestUid=items[0]?.entry_uid||'';
  for(const it of items){
    const art=el('article');
    const lbls=(it.labels||[]).map(x=>typeof x==='string'?x:x.label).join(', ');
    const supTag=it.superseded_by?` [대체됨→${short(it.superseded_by)}]`:'';
    art.append(
      el('strong',`${it.pinned?'📌 ':''}#${it.seq} · ${short(it.entry_uid)} · ${it.agent} [${lbls||'일반'}]${supTag}`),
      el('div',`${it.created_at}${it.rev_id?' · rev '+short(it.rev_id):''}${it.files?.length?' · 파일: '+it.files.slice(0,5).join(', '):''}`),
      el('div',it.snippet||it.summary)
    );
    const act=el('div');act.className='actions';
    act.append(
      button('원문+앞뒤턴 보기',async()=>out('ctxDetail',await call('context-get',{entryUid:it.entry_uid,window:2}))),
      button(it.pinned?'고정 해제':'📌 핵심 고정',async()=>{await call('context-pin',{entryUid:it.entry_uid,pinned:!it.pinned});await searchContext();})
    );
    if(!it.superseded_by){
      act.append(button('폐기(대체)',async()=>{
        const defNew=latestUid && latestUid!==it.entry_uid?latestUid:'';
        const newUid=prompt('이 결정을 대체할 새 컨텍스트 entry_uid를 입력하세요:',defNew);
        if(!newUid||!newUid.trim())return;
        out('ctxDetail',await call('context-supersede',{oldUid:it.entry_uid,newUid:newUid.trim(),task:$('ctxScope').value==='branch' ? chosen||undefined : undefined}));
        await searchContext();
      }));
    }
    art.append(act);box.append(art);
  }
}
async function searchContext(){
  const lbl=$('ctxLabel').value,scope=$('ctxScope').value;
  const r=await call('context-search',{task:chosen||undefined,scope,query:$('ctxQuery').value.trim(),label:lbl==='pinned'?'':lbl,pinnedOnly:lbl==='pinned',file:$('ctxFile').value.trim()});
  await renderCtxResults(r.results);
}
event('ctxSearch',searchContext);
event('ctxTraceBtn',async()=>{
  const r=await task('context-trace',{scope:$('ctxScope').value,file:$('ctxFile').value.trim()||undefined});
  out('ctxDetail',r);
  await renderCtxResults([...(r.pre_edit_decisions||[]),...(r.direct||[]),...(r.earlier_discussions||[])]);
});
event('ctxRecoveryBtn',async()=>out('ctxDetail',(await call('context-recovery-preview',{task:chosen||undefined})).text));
event('point',async()=>{const result=await call('point',{name:$('pointName').value});await refresh();if(result.warning)out('healthResult',result.warning);});
async function loadBackupStatus(){
  const res=await fetch('/api/work-versions/backup/status',{cache:'no-store'});
  const st=await res.json();
  if(!res.ok) throw Error(st.error || '백업 상태 조회 실패');
  if($('nasDir') && st.directory)$('nasDir').value=st.directory;
  if($('nasEncrypt'))$('nasEncrypt').checked=!!st.encryptArchive;
  if($('nasUser'))$('nasUser').value=st.nasUsername||'';
  if($('nasPass'))$('nasPass').placeholder=st.hasPassphrase?'암호 금고에 AES-256-GCM 암호화 보관됨 (변경 시만 입력)':'8자 이상 (백업 파일 암호화 시 입력)';
  if($('nasLoginPass'))$('nasLoginPass').placeholder=st.hasNasPassword?'암호 금고에 AES-256-GCM 암호화 보관됨 (변경 시만 입력)':'직접 로그인 필요 시만 입력';
  const labels={verified:'복원 검증 완료',pending:'대기',writing:'백업·검증 중',retry:'재시도 대기'};
  const mode=st.encryptArchive?'암호화 아카이브(AGBK02)':'경로 전용 무결성 아카이브(AGBK03)';
  const lines=[st.configured ? `${st.directory || ''} · ${mode} · 금고키 ${st.vaultKeyId||'미생성'}` : 'NAS 자동 백업이 설정되어 있지 않습니다.'];
  if(st.error) lines.push(st.error);
  for(const row of st.recent) lines.push([row.run_id, row.git_head?.slice(0,12), labels[row.status] || row.status, row.last_error || row.verified_at].filter(Boolean).join(' · '));
  if(st.configured && !st.recent.length) lines.push('아직 백업한 작업이 없습니다.');
  out('healthResult',lines.join('\n'));
}
event('backupStatus',loadBackupStatus);
event('vaultStatusBtn',async()=>{const r=await fetch('/api/work-versions/vault/status',{cache:'no-store'});out('healthResult',await r.json());});
event('backupSaveCfg',async()=>{
  const body={
    directory:$('nasDir').value.trim(),
    encryptArchive:$('nasEncrypt').checked,
    nasUsername:$('nasUser').value.trim(),
    enabled:true
  };
  if($('nasPass').value)body.backupPassphrase=$('nasPass').value;
  if($('nasLoginPass').value)body.nasPassword=$('nasLoginPass').value;
  const r=await fetch('/api/work-versions/backup/config',{method:'POST',headers:{'Content-Type':'application/json','X-Agent-Chat':'1'},body:JSON.stringify(body)});
  const j=await r.json();if(!r.ok)throw Error(j.error||'설정 저장 실패');
  $('nasPass').value='';$('nasLoginPass').value='';
  await loadBackupStatus();
});
event('backupDisable',async()=>{
  const r=await fetch('/api/work-versions/backup/config',{method:'POST',headers:{'Content-Type':'application/json','X-Agent-Chat':'1'},body:JSON.stringify({enabled:false})});
  const j=await r.json();if(!r.ok)throw Error(j.error||'설정 변경 실패');
  await loadBackupStatus();
});
event('backupRunNow',async()=>{
  const r=await fetch('/api/work-versions/backup/run-now',{method:'POST',headers:{'Content-Type':'application/json','X-Agent-Chat':'1'},body:'{}'});
  const j=await r.json();if(!r.ok)throw Error(j.error||'즉시 백업 실패');
  out('healthResult',j);
});
event('autoPushStatus',async()=>{const r=await fetch('/api/work-versions/autopush/status',{cache:'no-store'});out('healthResult',await r.json());});
event('healthDoctor',async()=>out('healthResult',await call('doctor')));
event('healthManifest',async()=>out('healthResult',await call('world-checkpoint',{task:chosen||undefined,label:'manual-checkpoint'})));
event('healthReap',async()=>{out('healthResult',await call('claim-reap'));await refresh();});
event('healthGcDry',async()=>out('healthResult',await call('gc',{dryRun:true})));
event('healthGcRun',async()=>{if(!confirm('현재 프로젝트에서 정리 가능한 임시 작업 폴더를 정리할까요? 미리보기에서 대상을 확인할 수 있습니다.'))return;out('healthResult',await call('gc',{dryRun:false}));});
event('restore',async()=>{if(!confirm('선택한 저장 지점으로 프로젝트 분기와 배포 구성을 복원할까요?'))return;await call('restore',{point:$('points').value,expectedGraph:data.expectedGraph});chosen='';clearFile();await refresh();});
event('publish',async()=>{const r=await call('git-export',{transcripts:$('transcripts').checked});out('gitResult','git clone --filter=blob:none --no-checkout "'+(r.httpRepository||r.repository)+'"\n\n'+r.repository+'\n'+r.checkpointRef);});
event('mount',async()=>{const r=await task('mount');out('gitResult',new URL(r.url,location.origin).href+'\n만료 '+new Date(r.expires).toLocaleString());});
event('importGit',async()=>{await task('git-import',{name:$('inbox').value});await refresh();});
event('prevBranches',async()=>{branchOffset=Math.max(0,branchOffset-100);await refresh();});
event('nextBranches',async()=>{branchOffset+=100;await refresh();});
async function loadPatch(file){
  const r=await task('changes',{view:'patch',base:$('diffBase').value,path:file});diffFile=file;
  $('patch').replaceChildren();
  if(r.reason)out('patch',file+' · '+r.reason+' · '+(r.before.bytes||0)+' → '+(r.after.bytes||0)+' B');
  else window.WorkCodeDiff.paintPatch($('patch'),r.patch,$('diffMode').value==='split');
}
async function listChanges(offset=0){
  const r=await task('changes',{offset,base:$('diffBase').value});
  if(!offset){$('changeList').replaceChildren();$('patch').replaceChildren();diffFile='';}
  $('changeList').querySelector('[data-more]')?.remove();
  for(const f of r.files)$('changeList').append(button(f.file+' · +'+(f.added??'–')+' −'+(f.removed??'–'),()=>loadPatch(f.file)));
  if(offset+r.pageSize<r.total){const more=button('다음 파일',()=>listChanges(offset+r.pageSize));more.dataset.more='1';$('changeList').append(more);}
  if(!r.total)out('changeList','변경 파일이 없습니다.');
}
event('diffLoad',()=>listChanges());$('diffMode').onchange=()=>{if(diffFile)execute(()=>loadPatch(diffFile));};$('diffBase').onchange=()=>execute(()=>listChanges());
event('nativeSources',async()=>{const sources=await task('table-sources');options('nativeConn',sources.map(c=>[c.id,c.id+' · '+c.engine]));out('nativeResult',sources.length?sources:'등록된 연결이 없습니다. 시험판 사용법의 외부 DB 연결 항목을 참조하세요.');});
for(const [id,op] of [['nativeRead','table-capture'],['nativeSave','table-row'],['nativeDelete','table-row'],['nativeDiff','table-diff'],['nativePublish','table-publish']])event(id,async()=>{
  if(op==='table-publish'&&!confirm('선택한 연결에 새 표를 만들까요?'))return;
  const body={path:$('nativePath').value,table:$('nativeTable').value,connection:$('nativeConn').value};
  if(op==='table-row'){body.row=JSON.parse($('nativeRow').value);body.remove=id==='nativeDelete';}
  const result=await task(op,body);out('nativeResult',result);await refresh();
});
let routePreview;
$('routingRequest').oninput=()=>{routePreview=null;};
event('routePreview',async()=>{routePreview=await task('route-preview',{request:$('routingRequest').value});out('routeResult',routePreview);});
event('routeRun',async()=>{const result=await task('route-turn',{request:$('routingRequest').value,expectedDefinition:routePreview?.definition});out('routeResult',result);chosen=result.task;clearFile();await refresh();});
const draft=()=>$('drafts').value;
event('newDraft',async()=>{const r=await call('draft',{parent:draft()||null,name:$('draftName').value,spec:JSON.parse($('spec').value)});await refresh();$('drafts').value=r.id;});
event('loadSpec',async()=>{$('spec').value=JSON.stringify((await call('get-draft',{draft:draft()})).spec,null,2);});
for(const id of ['setTrial','clearTrial'])event(id,async()=>{await task('set-trial',{draft:id==='setTrial'?draft():null});await refresh();});
event('evaluate',async()=>{out('releaseResult',await call('evaluate',{draft:draft()}));await refresh();});
for(const id of ['deploy','rollback'])event(id,async()=>{if(!confirm(id==='deploy'?'새 구성으로 배포할까요?':'이전 배포로 복귀할까요?'))return;out('releaseResult',await call('deploy',{draft:draft(),rollback:id==='rollback',percent:Number($('percent').value),epoch:data.releases.deployments[0]?.id||0}));await refresh();});
$('back').href='/versions#'+encodeURIComponent(record);
if(!/^[0-9a-f-]{36}$/i.test(record))msg('작업 기록에서 시점을 선택하고 작업공간을 여세요.',true);
else execute(async()=>{const r=await fetch('/api/work-versions/'+encodeURIComponent(record));const v=await r.json();if(!r.ok)throw Error(v.error);out('project',v.folder?.split(/[\\/]/).pop()||short(v.project));await refresh();});
setInterval(()=>{if(!busy&&!dirty&&!document.hidden&&data.queue?.some(q=>['pending','testing'].includes(q.status)))execute(refresh);},1500);
window.addEventListener('beforeunload',e=>{if(dirty){e.preventDefault();e.returnValue='';}});
