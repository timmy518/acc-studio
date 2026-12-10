'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto');
const O=require('./studio-objects'),T=require('./studio-tree'),M=require('./studio-merge'),S=require('./studio-symbols');
const uuid=()=>crypto.randomUUID(),now=()=>new Date().toISOString();
// files a checkpoint could not keep, leaving out the ones kept out on purpose (.env, keys: the secret-name rule), which never block
const {sensitive}=require('../../versions/version-inputs');
const gaps=s=>(s.skipped||[]).filter(r=>!String(r).split('/').some(p=>sensitive(p)));
const names=['claude','codex','antigravity'];
const j=JSON.stringify;
function label(val){if(typeof val!=='string' || !val.trim() || val.length>180)throw Error('이름은 1–180자로 입력하세요.');return val.trim();}
const copyMap=o=>Object.assign(Object.create(null),o);
function parseTree(s){const o=JSON.parse(s);return {files:copyMap(o.files),context:copyMap(o.context)};}
class Studio{
  constructor(v){
    this.v=v;this.db=v.db;this.worker=uuid();this.running=new Set();this.config=new (require('../ops/studio-release').Releases)(v.db);
    this.db.exec('PRAGMA busy_timeout=8000;'+
      'CREATE TABLE IF NOT EXISTS studio_projects(p TEXT PRIMARY KEY, main TEXT NOT NULL, source TEXT NOT NULL);'+
      'CREATE TABLE IF NOT EXISTS studio_revs(id TEXT PRIMARY KEY,p TEXT NOT NULL,parent TEXT,other TEXT,at TEXT NOT NULL,label TEXT NOT NULL,tree TEXT NOT NULL,run TEXT,meta TEXT NOT NULL);'+
      'CREATE INDEX IF NOT EXISTS studio_history ON studio_revs(p,at);'+
      "CREATE TABLE IF NOT EXISTS studio_tasks(id TEXT PRIMARY KEY,p TEXT NOT NULL,title TEXT,owner TEXT NOT NULL,base TEXT NOT NULL,tip TEXT NOT NULL,parent TEXT,folder TEXT,source TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'open');"+
      'CREATE TABLE IF NOT EXISTS studio_checkouts(folder TEXT PRIMARY KEY,task TEXT NOT NULL,tip TEXT NOT NULL);'+
      'CREATE INDEX IF NOT EXISTS studio_folders ON studio_tasks(folder);'+
      'CREATE TABLE IF NOT EXISTS studio_ops(id INTEGER PRIMARY KEY,p TEXT NOT NULL,ref TEXT NOT NULL,before TEXT,after TEXT,oldBase TEXT,newBase TEXT,kind TEXT,at TEXT);'+
      'CREATE TABLE IF NOT EXISTS studio_claims(p TEXT,task TEXT,file TEXT,symbol TEXT,PRIMARY KEY(p,task,file,symbol));'+
      'CREATE TABLE IF NOT EXISTS studio_reviews(id TEXT PRIMARY KEY,p TEXT,task TEXT,tip TEXT,status TEXT,note TEXT,at TEXT,decided TEXT); CREATE INDEX IF NOT EXISTS studio_reviews_tip ON studio_reviews(task,tip);'+
      'CREATE TABLE IF NOT EXISTS studio_queue(id TEXT PRIMARY KEY,p TEXT,task TEXT,tip TEXT,deps TEXT,status TEXT,info TEXT,at TEXT);'+
      'CREATE UNIQUE INDEX IF NOT EXISTS studio_open_queue ON studio_queue(task) WHERE status IN (\'pending\',\'testing\',\'conflict\');'+
      'CREATE TABLE IF NOT EXISTS studio_drafts(id TEXT PRIMARY KEY,p TEXT,parent TEXT,name TEXT,spec TEXT,at TEXT);'+
      'CREATE TABLE IF NOT EXISTS studio_channels(p TEXT PRIMARY KEY,stable TEXT,canary TEXT,percent INTEGER NOT NULL);'+
      'CREATE TABLE IF NOT EXISTS studio_evals(id TEXT PRIMARY KEY,p TEXT,draft TEXT,run TEXT,ok INTEGER,detail TEXT,at TEXT);'+
      'CREATE TABLE IF NOT EXISTS studio_deploys(id INTEGER PRIMARY KEY,p TEXT,before TEXT,after TEXT,at TEXT);'+
      'CREATE TABLE IF NOT EXISTS studio_mounts(token TEXT PRIMARY KEY,p TEXT,task TEXT,expires INTEGER);'+
      'CREATE TABLE IF NOT EXISTS studio_assignments(run TEXT PRIMARY KEY,task TEXT,tip TEXT,draft TEXT,policy TEXT);'+
      'CREATE TABLE IF NOT EXISTS studio_leases(q TEXT PRIMARY KEY,worker TEXT NOT NULL,until INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS studio_runner_leases(task TEXT PRIMARY KEY,run TEXT,worker TEXT,until INTEGER);');
    // Backward-compatible claim lease columns (claimed_at, expires_at, worker_id)
    const claimCols = this.db.prepare('PRAGMA table_info(studio_claims)').all().map(c => c.name);
    if (!claimCols.includes('claimed_at')) this.db.exec('ALTER TABLE studio_claims ADD COLUMN claimed_at TEXT');
    if (!claimCols.includes('expires_at')) this.db.exec('ALTER TABLE studio_claims ADD COLUMN expires_at INTEGER');
    if (!claimCols.includes('worker_id')) this.db.exec('ALTER TABLE studio_claims ADD COLUMN worker_id TEXT');
  }
  project(p){const r=this.db.prepare('SELECT * FROM studio_projects WHERE p=?').get(p);if(!r)throw Error('먼저 작업공간을 생성하세요.');return r;}
  task(p,id){const r=this.db.prepare('SELECT * FROM studio_tasks WHERE p=? AND id=?').get(p,id);if(!r)throw Error('프로젝트 작업공간을 찾을 수 없습니다.');return r;}
  rev(p,id){const r=this.db.prepare('SELECT * FROM studio_revs WHERE p=? AND id=?').get(p,id);if(!r)throw Error('등록되지 않은 리비전입니다.');return {...r,tree:parseTree(r.tree),meta:JSON.parse(r.meta)};}
  revision(p,parent,tree,title,run=null,other=null,meta={}){
    T.valid(tree.files);T.valid(tree.context);
    const id=uuid();this.db.prepare('INSERT INTO studio_revs VALUES(?,?,?,?,?,?,?,?,?)').run(id,p,parent,other,now(),title,j(tree),run,j(meta));return id;
  }
  op(p,ref,prev,next,oldBase,newBase,kind){this.db.prepare('INSERT INTO studio_ops(p,ref,before,after,oldBase,newBase,kind,at) VALUES(?,?,?,?,?,?,?,?)').run(p,ref,prev,next,oldBase,newBase,kind,now());}
  init(r,point='after'){
    const cached=this.db.prepare('SELECT * FROM studio_projects WHERE p=?').get(r.project);if(cached)return cached;
    const s=point==='before'?r.initial.base:r.final?.after;
    if(!s || gaps(s).length)throw Error('완전한 체크포인트를 선택하세요.');
    const id=this.revision(r.project,null,{files:s.files,context:{}},'프로젝트 기준',r.id,null,{point});
    this.db.prepare('INSERT INTO studio_projects VALUES(?,?,?)').run(r.project,id,r.id);
    this.op(r.project,'main',null,id,null,null,'initialize');return this.project(r.project);
  }
  makeTask(r,a){
    const p=r.project,project=this.init(r,a.point),parent=a.parent?this.task(p,a.parent):null;
    const owner=a.owner||r.initial.agent;if(!names.includes(owner))throw Error('담당 모델을 확인하세요.');
    let tip=parent?parent.tip:project.main;
    if(a.from==='record'){
      if(!['before','after'].includes(a.point))throw Error('시점을 선택하세요.');
      const s=a.point==='before'?r.initial.base:r.final?.after;if(!s || gaps(s).length)throw Error('불완전한 시점입니다.');
      tip=this.revision(p,project.main,{files:s.files,context:this.rev(p,tip).tree.context},'작업 기록에서 분기',r.id,null,{point:a.point});
    }
    const id=uuid(),title=label(a.title||'새 작업');
    this.db.prepare('INSERT INTO studio_tasks(id,p,title,owner,base,tip,parent,source) VALUES(?,?,?,?,?,?,?,?)').run(id,p,title,owner,tip,tip,parent?.id||null,r.id);
    this.op(p,id,null,tip,null,tip,'fork');return this.task(p,id);
  }
  idle(t,allowConflict=false){
    if(t.state!=='open')throw Error('열린 작업공간에서 처리하세요.');
    if(this.db.prepare("SELECT 1 FROM studio_queue WHERE task=? AND (status IN ('testing','pending') OR (status='conflict' AND ?=0))").get(t.id,Number(allowConflict)))throw Error('대기열 처리 중입니다.');
    if(this.db.prepare('SELECT 1 FROM studio_runner_leases WHERE task=? AND until>?').get(t.id,Date.now()))throw Error('실행 중인 작업이 있습니다.');
    if(t.folder && this.db.prepare('SELECT 1 FROM studio_assignments a JOIN runs r ON r.id=a.run WHERE a.task=? AND r.final IS NULL').all(t.id).length && [...this.v.active].some(id=>this.db.prepare('SELECT 1 FROM studio_assignments WHERE task=? AND run=?').get(t.id,id)))throw Error('실행 중인 작업이 있습니다.');
  }
  fresh(t,expected){if(!expected || t.tip!==expected)throw Error('작업 버전이 바뀌었습니다. 새로고침하세요.');}
  move(t,tree,title,run=null,meta={},base=t.base){
    const next=this.revision(t.p,t.tip,tree,title,run,null,meta);
    const u=this.db.prepare('UPDATE studio_tasks SET tip=?,base=?,folder=NULL WHERE id=? AND tip=?').run(next,base,t.id,t.tip);
    if(u.changes!==1)throw Error('작업 버전이 바뀌었습니다.');
    this.op(t.p,t.id,t.tip,next,t.base,base,title);return next;
  }
  assertClaims(t,old,tree,resolving=false){
    if(!resolving){const active=this.db.prepare("SELECT info FROM studio_queue WHERE task=? AND status='conflict'").get(t.id);for(const c of active?JSON.parse(active.info).conflicts:[]){if(T.own(old[c.kind],c.name)!==T.own(tree[c.kind],c.name))throw Error('이 경로는 병합 검토에서 충돌을 해결하세요 · '+c.name);}}

    for(const c of this.db.prepare('SELECT * FROM studio_claims WHERE p=? AND task<>?').all(t.p,t.id)){
      const lookup=files=>{const key=Object.keys(files).find(k=>k.toLowerCase()===c.file.toLowerCase());return key?files[key]:null;};
      const a=lookup(old.files),b=lookup(tree.files);
      if(a!==b && (!c.symbol || T.touchesSymbol(this.v,a,b,c.symbol,c.file)))throw Error('다른 작업이 선점한 코드입니다 · '+c.file+(c.symbol?'#'+c.symbol:''));
    }
  }
  staleClaims(p,coordinator=null){
    const nowMs=Date.now();
    const rows=this.db.prepare('SELECT c.*, t.state AS task_state, t.title AS task_title FROM studio_claims c LEFT JOIN studio_tasks t ON t.id=c.task WHERE c.p=?').all(p);
    const out=[];
    for(const c of rows){
      let reason=null;
      if(!c.task_state || c.task_state!=='open')reason='task_'+String(c.task_state||'missing');
      else if(c.expires_at && c.expires_at<=nowMs)reason='ttl_expired';
      else if(c.worker_id && coordinator){
        const w=coordinator.workers?.get(c.worker_id);
        if(w && (w.status==='offline' || nowMs - w.lastSeenMs > require('../../cluster/cluster-coordinator').STALE_MS))reason='worker_offline';
      }
      if(reason)out.push({task:c.task,taskTitle:c.task_title||null,file:c.file,symbol:c.symbol,workerId:c.worker_id||null,expiresAt:c.expires_at||null,reason});
    }
    return out;
  }
  reapClaims(p,coordinator=null){
    const stale=this.staleClaims(p,coordinator);
    const del=this.db.prepare('DELETE FROM studio_claims WHERE p=? AND task=? AND file=? AND symbol=?');
    for(const c of stale)del.run(p,c.task,c.file,c.symbol);
    return {removed:stale.length,claims:stale};
  }
  claim(t,a,activeRunner=false){
    if(!activeRunner)this.idle(t);const file=T.rel(a.path),symbol=a.symbol?label(a.symbol):'';
    if(a.release){this.db.prepare('DELETE FROM studio_claims WHERE task=? AND file=? COLLATE NOCASE AND symbol=?').run(t.id,file,symbol);return;}
    if(symbol){const key=T.own(this.rev(t.p,t.tip).tree.files,file);
      const syms = key && S.supportsSymbols(file) ? S.extractSymbols(file, this.v.object(key).toString('utf8')) : null;
      if(!syms || !syms.has(symbol))throw Error('해당 언어의 최상위 선언(함수·클래스·심볼)을 찾지 못했습니다 · '+file+'#'+symbol);}
    // Auto-clean claims owned by closed/merged/archived tasks first
    this.db.prepare("DELETE FROM studio_claims WHERE p=? AND task IN (SELECT id FROM studio_tasks WHERE p=? AND state<>'open')").run(t.p,t.p);
    const rivals=this.db.prepare('SELECT * FROM studio_claims WHERE p=? AND task<>? AND file=? COLLATE NOCASE').all(t.p,t.id,file);
    const blocking=rivals.filter(c=>!symbol || !c.symbol || c.symbol===symbol);
    if(blocking.length){
      const nowMs=Date.now();
      const allStale=blocking.every(c=>c.expires_at && c.expires_at<=nowMs);
      if(allStale && a.steal===true){
        const del=this.db.prepare('DELETE FROM studio_claims WHERE p=? AND task=? AND file=? AND symbol=?');
        for(const c of blocking)del.run(t.p,c.task,c.file,c.symbol);
        this.op(t.p,t.id,t.tip,t.tip,t.base,t.base,'claim-steal · '+file+(symbol?'#'+symbol:''));
      }else if(allStale){
        throw Error('만료된 다른 작업의 선점이 남아 있습니다. steal=true 또는 claim-reap으로 회수하세요 · '+file+(symbol?'#'+symbol:''));
      }else{
        throw Error('다른 작업이 선점한 경로 또는 심볼입니다.');
      }
    }
    const ttlMs=a.ttlMs!==undefined?Math.min(Math.max(Number(a.ttlMs)||60000,100),30*24*3600*1000):24*3600*1000;
    const expiresAt=Date.now()+ttlMs;
    this.db.prepare('INSERT OR REPLACE INTO studio_claims(p,task,file,symbol,claimed_at,expires_at,worker_id) VALUES(?,?,?,?,?,?,?)')
      .run(t.p,t.id,file,symbol,now(),expiresAt,a.workerId||null);
  }
  write(t,a,actor,data,rolePolicy=null){
    this.idle(t,true);this.fresh(t,a.expected);
    const name=T.rel(a.path),kind=a.space==='context'?'context':'files';
    if(kind==='context')T.contextAccess(actor,name,true,rolePolicy);
    const old=this.rev(t.p,t.tip).tree,tree={...old,[kind]:copyMap(old[kind])};
    if(a.remove)delete tree[kind][name];
    else {if(data===undefined && typeof a.text!=='string')throw Error('저장할 내용을 입력하세요.');tree[kind][name]=this.v.put(data??Buffer.from(a.text));}
    this.assertClaims(t,old,tree);
    if(T.own(old[kind],name)===T.own(tree[kind],name))return {tip:t.tip};
    if(kind==='files')this.v.fileJournal?.managed(null,t,actor,name,T.own(old.files,name),T.own(tree.files,name));
    const next=this.move(t,tree,'편집 · '+name,null,{actor:actor||'user',path:name,kind});
    try{
      const action=a.remove?'삭제':(T.own(old[kind],name)?'수정':'생성');
      const preview=a.remove?`${kind==='context'?'맥락':'파일'} 삭제: ${name}`:(typeof a.text==='string'?a.text.slice(0,800):`바이너리/데이터 ${action} (${Buffer.isBuffer(data)?data.length:0} bytes)`);
      const notePart=(a.note||a.reason)?`\n[사유] ${String(a.note||a.reason).slice(0,500)}`:'';
      this.v?.contextIndex?.recordStudioEvent({
        projectId:t.p,taskId:t.id,revId:next,parentRevId:t.tip,actor:actor||'user',
        title:`[수동 ${action}] ${name} (${kind==='context'?'에이전트 맥락':'프로젝트 파일'})`,
        detail:preview+notePart,changedFiles:[name],
        extraLabels:['manual_edit',kind==='context'?'context_edit':'code_change']
      });
    }catch{}
    return {tip:next};
  }
  read(t,a,actor,rolePolicy=null){
    const name=T.rel(a.path),kind=a.space==='context'?'context':'files';if(kind==='context')T.contextAccess(actor,name,false,rolePolicy);
    const key=T.own(this.rev(t.p,t.tip).tree[kind],name);if(!key)return {exists:false};
    const bytes=O.sizeOf(this.db,key),text=bytes<=512*1024?require('../../versions/version-inputs').utf8(this.v.object(key)):null;
    let last=this.rev(t.p,t.tip),verified=null;
    for(;;){
      if(last.meta.checks?.ok)verified??=last.id;
      const previous=[last.parent,last.other].filter(Boolean).map(id=>this.rev(t.p,id)).find(r=>T.own(r.tree[kind],name)===key);
      if(!previous)break;last=previous;
    }
    const input=last.run?this.db.prepare("SELECT json_extract(initial,'$.agent') agent,json_extract(initial,'$.promptSha256') prompt FROM runs WHERE id=?").get(last.run):null;
    return {exists:true,sha256:key,bytes,text,provenance:{revision:last.id,run:last.run,actor:last.meta.actor||input?.agent||null,promptSha256:input?.prompt||null,verifiedAt:verified}};
  }
  restoreRef(t,a){
    this.idle(t);this.fresh(t,a.expected);
    // Support: (1) single exact operation undo, (2) multi-step undo (`steps: N`), (3) arbitrary past op restore (`toOperation: id` or `toRevision: revId`)
    let targetTip = null, targetBase = t.base, kindLabel = 'undo';
    if (a.toRevision) {
      const rev = this.rev(t.p, a.toRevision);
      targetTip = rev.id;
      kindLabel = 'op-restore';
    } else if (a.toOperation) {
      const op = this.db.prepare('SELECT * FROM studio_ops WHERE p=? AND ref=? AND id=?').get(t.p, t.id, a.toOperation);
      if (!op || !op.after) throw Error('지정한 작업 이력(operation)을 찾지 못했습니다.');
      targetTip = op.after;
      targetBase = op.newBase || t.base;
      kindLabel = 'op-restore';
    } else if (Number.isInteger(a.steps) && a.steps > 1) {
      const ops = this.db.prepare('SELECT * FROM studio_ops WHERE p=? AND ref=? ORDER BY id DESC LIMIT ?').all(t.p, t.id, a.steps);
      if (ops.length < a.steps || !ops[a.steps - 1].before) throw Error('요청한 단계만큼 되돌릴 작업 이력이 없습니다.');
      targetTip = ops[a.steps - 1].before;
      targetBase = ops[a.steps - 1].oldBase || t.base;
      kindLabel = `undo-${a.steps}`;
    } else {
      const last=this.db.prepare('SELECT * FROM studio_ops WHERE p=? AND ref=? AND id=?').get(t.p,t.id,a.operation);
      if(!last?.before || last.after!==t.tip)throw Error('이 작업의 현재 버전과 일치하는 조작을 선택하세요.');
      targetTip = last.before;
      targetBase = last.oldBase || t.base;
    }
    this.assertClaims(t,this.rev(t.p,t.tip).tree,this.rev(t.p,targetTip).tree);
    this.db.prepare('UPDATE studio_tasks SET tip=?,base=?,folder=NULL WHERE id=?').run(targetTip,targetBase,t.id);
    this.op(t.p,t.id,t.tip,targetTip,t.base,targetBase,kindLabel);return {tip:targetTip};
  }
  context(t,actor,rolePolicy=null){
    const tree=this.rev(t.p,t.tip).tree;return Object.keys(tree.context).filter(k=>{try{T.contextAccess(actor,k,false,rolePolicy);return true;}catch{return false;}}).sort();
  }
  checkout(t){
    this.idle(t,true);
    if(t.folder && fs.existsSync(t.folder))return {folder:t.folder};
    const folder=fs.mkdtempSync(path.join(this.v.area,'agent-'));
    try{
      T.materialize(this.v,this.rev(t.p,t.tip).tree.files,folder);
      this.db.prepare('INSERT INTO spaces(folder,project,head) VALUES(?,?,?)').run(folder,t.p,t.source);
      const src=this.v.record(t.source);
      this.db.prepare('INSERT INTO pins(folder,materials) VALUES(?,?)').run(folder,j(src.initial.materials||[]));
      this.db.prepare('UPDATE studio_tasks SET folder=? WHERE id=?').run(folder,t.id);
      this.db.prepare('INSERT INTO studio_checkouts(folder,task,tip) VALUES(?,?,?)').run(folder,t.id,t.tip);
      return {folder};
    }catch(e){fs.rmSync(folder,{recursive:true,force:true});throw e;}
  }
  state(p,id,actor=null,offset=0){
    if(!Number.isSafeInteger(offset)||offset<0)throw Error('분기 목록 위치를 확인하세요.');
    const project=this.db.prepare('SELECT * FROM studio_projects WHERE p=?').get(p);
    if(!project)return {ready:false};
    const tasks=this.db.prepare('SELECT * FROM studio_tasks WHERE p=? ORDER BY rowid DESC LIMIT 100 OFFSET ?').all(p,offset);
    const t=id?this.task(p,id):null,tree=t?this.rev(p,t.tip).tree:null;
    const queue=this.db.prepare('SELECT id,task,tip,deps,status,info,at FROM studio_queue WHERE p=? ORDER BY rowid DESC LIMIT 80').all(p)
      .map(q=>({...q,deps:JSON.parse(q.deps),info:q.info?JSON.parse(q.info):null}));
    return {ready:true,main:project.main,offset,totalTasks:this.db.prepare('SELECT count(*) n FROM studio_tasks WHERE p=?').get(p).n,tasks:t&&actor?[t]:tasks,selected:t,
      files:tree?Object.keys(tree.files).sort():[],context:t?this.context(t,actor):[],
      ops:this.db.prepare('SELECT * FROM studio_ops WHERE p=? AND ref=? ORDER BY id DESC LIMIT 100').all(p,t?.id||'main'),
      claims:this.db.prepare('SELECT task,file,symbol FROM studio_claims WHERE p=?').all(p),
      queue:actor?queue.filter(q=>q.task===t?.id).map(({info,...q})=>q):queue,
      ...(actor?{}:{releases:this.config.list(p),reviews:t?this.db.prepare('SELECT * FROM studio_reviews WHERE task=? ORDER BY rowid DESC LIMIT 25').all(t.id):[]})};
  }
  review(t){
    this.idle(t);const last=this.db.prepare("SELECT * FROM studio_reviews WHERE task=? AND tip=? AND status='open'").get(t.id,t.tip);if(last)return last;
    const id=uuid();this.db.prepare("UPDATE studio_reviews SET status='superseded' WHERE task=? AND status='open'").run(t.id);
    this.db.prepare("INSERT INTO studio_reviews VALUES(?,?,?,?,'open','',?,NULL)").run(id,t.p,t.id,t.tip,now());return {id,tip:t.tip};
  }
  requireReview(t,spec,baseFiles=null,targetFiles=null){
    const approved=()=>!!this.db.prepare("SELECT 1 FROM studio_reviews WHERE task=? AND tip=? AND status='approved'").get(t.id,t.tip);
    if(spec.gates?.requireReview && !approved())throw Error('현재 변경 버전에 대한 승인된 검토가 필요합니다.');
    if(baseFiles && targetFiles){
      const protectedHits=require('../ops/studio-gate').findProtectedChanges(baseFiles,targetFiles,spec);
      if(protectedHits.length && !approved())throw Error('보호된 테스트·보안·설정 파일이 변경되어 사람 검토 승인이 필요합니다 · '+protectedHits.slice(0,6).join(', '));
    }
  }
  submission(t,a){
    this.idle(t);this.fresh(t,a.expected);
    const stable=this.config.channel(t.p).stable;
    const spec=stable?this.config.draft(t.p,stable).spec:{};
    this.requireReview(t,spec,this.rev(t.p,t.base).tree.files,this.rev(t.p,t.tip).tree.files);
    const deps=[...new Set([...(a.dependencies||[]),...(t.parent?[t.parent]:[])])];
    if(deps.length>50 || deps.includes(t.id))throw Error('작업 의존성을 확인하세요.');
    const visit=(id,seen)=>{if(id===t.id || seen.has(id))throw Error('순환 작업 의존성입니다.');
      const b=this.task(t.p,id);if(b.state==='merged')return;if(b.state==='archived')throw Error('보관한 작업을 의존성으로 선택할 수 없습니다.');
      const q=this.db.prepare("SELECT deps FROM studio_queue WHERE task=? AND status IN ('pending','testing','conflict')").get(id);
      for(const d of q?JSON.parse(q.deps):(b.parent?[b.parent]:[]))visit(d,new Set([...seen,id]));
    };for(const id of deps)visit(id,new Set());
    const id=uuid();this.db.prepare('INSERT INTO studio_queue VALUES(?,?,?,?,?,?,?,?)').run(id,t.p,t.id,t.tip,j(deps),'pending',null,now());return {id};
  }
  cancel(t){
    const q=this.db.prepare("UPDATE studio_queue SET status='cancelled' WHERE task=? AND status IN ('pending','testing','conflict')").run(t.id);
    if(!q.changes)throw Error('취소할 대기 항목이 없습니다.');
  }
  async drain(p){
    if(!this.db.isOpen || this.running.has(p))return;this.running.add(p);
    try{
      for(;;){
        const q=this.db.prepare("SELECT * FROM studio_queue WHERE p=? AND status='pending' ORDER BY rowid").all(p).find(q=>JSON.parse(q.deps).every(id=>this.task(p,id).state==='merged'));
        if(!q)break;
        const locked=this.v.tx(()=>{
          const got=this.db.prepare("UPDATE studio_queue SET status='testing' WHERE id=? AND status='pending'").run(q.id);
          if(!got.changes)return false;
          this.db.prepare('INSERT OR REPLACE INTO studio_leases VALUES(?,?,?)').run(q.id,this.worker,Date.now()+120000);return true;
        });if(!locked)continue;
        const owns=()=>this.db.prepare("SELECT 1 FROM studio_leases k JOIN studio_queue q ON q.id=k.q WHERE k.q=? AND k.worker=? AND q.status='testing'").get(q.id,this.worker);
        const pulse=setInterval(()=>{if(this.db.isOpen)this.db.prepare('UPDATE studio_leases SET until=? WHERE q=? AND worker=?').run(Date.now()+120000,q.id,this.worker);},15000);pulse.unref();
        try{
          const t=this.task(p,q.task),head=this.project(p).main,channel=this.config.channel(p);
          if(t.tip!==q.tip)throw Error('제출 뒤 작업이 변경되었습니다.');
          const base=this.rev(p,t.base).tree,main=this.rev(p,head).tree,task=this.rev(p,t.tip).tree;
          const merge=this.v.tx(()=>T.threeWay(this.v,base,main,task));
          this.assertClaims(t,main,merge.tree);
          if(merge.conflicts.length){
            this.v.tx(()=>{
              if(!owns())return;
              if(this.project(p).main!==head){this.db.prepare("UPDATE studio_queue SET status='pending' WHERE id=?").run(q.id);return;}
              const details={head,conflicts:merge.conflicts,conflictBase:t.base,queue:q.id};
              const revision=this.move(t,merge.tree,'충돌 체크포인트',null,details);
              this.db.prepare("UPDATE studio_queue SET tip=?,status='conflict',info=? WHERE id=?").run(revision,j({...details,revision}),q.id);
            });continue;
          }

          const spec=channel.stable?this.config.draft(p,channel.stable).spec:{};
          this.requireReview(t,spec,main.files,merge.tree.files);
          const evidence=await require('../ops/studio-gate').check(this.v,main,merge.tree,spec);
          let mergedTip=null;
          this.v.tx(()=>{
            if(!owns())return;
            if(this.project(p).main!==head || this.config.channel(p).stable!==channel.stable){this.db.prepare("UPDATE studio_queue SET status='pending' WHERE id=?").run(q.id);return;}
            this.assertClaims(t,main,merge.tree);
            this.requireReview(t,spec,main.files,merge.tree.files);
            if(!evidence.ok){this.db.prepare("UPDATE studio_queue SET status='failed',info=? WHERE id=?").run(j(evidence),q.id);return;}
            const tip=this.revision(p,head,merge.tree,'병합 · '+t.title,null,t.tip,{queue:q.id,checks:evidence});
            mergedTip=tip;
            this.db.prepare('UPDATE studio_projects SET main=? WHERE p=?').run(tip,p);
            this.db.prepare("UPDATE studio_tasks SET state='merged' WHERE id=?").run(t.id);
            this.db.prepare("UPDATE studio_reviews SET status='merged' WHERE task=? AND tip=? AND status IN ('open','approved')").run(t.id,t.tip);
            this.db.prepare('DELETE FROM studio_claims WHERE task=?').run(t.id);
            this.db.prepare("UPDATE studio_queue SET status='merged',info=? WHERE id=?").run(j({...evidence,revision:tip}),q.id);
            for(let leaf=t.id;leaf;){
              const row=this.db.prepare("SELECT k.origin FROM studio_stack k JOIN studio_tasks t ON t.id=k.origin WHERE k.leaf=? AND t.state='split'").get(leaf);
              if(!row)break;
              this.db.prepare("UPDATE studio_tasks SET state='merged' WHERE id=?").run(row.origin);leaf=row.origin;
            }
            this.op(p,'main',head,tip,null,null,'merge');
            try{
              const changedFiles=[...new Set([...Object.keys(main.files),...Object.keys(merge.tree.files)])].filter(k=>T.own(main.files,k)!==T.own(merge.tree.files,k));
              const changedCtx=[...new Set([...Object.keys(main.context),...Object.keys(merge.tree.context)])].filter(k=>T.own(main.context,k)!==T.own(merge.tree.context,k));
              const allChanged=[...changedFiles,...changedCtx];
              const checksText=Array.isArray(evidence.checks)?evidence.checks.map(c=>`${c.name||c.kind||'check'}:${c.ok?'ok':'fail'}`).join(', '):(evidence.ok?'gates:ok':'gates:fail');
              this.v?.contextIndex?.recordStudioEvent({
                projectId:p,taskId:null,revId:tip,parentRevId:head,actor:'merge-queue',
                title:`[병합 완료] ${t.title} → main (분기 ${t.id.slice(0,8)}, 담당 ${t.owner})`,
                detail:`병합 리비전 ${tip.slice(0,8)} (기준 ${head.slice(0,8)}, 분기 팁 ${t.tip.slice(0,8)})\n검사 결과: ${checksText}\n변경 파일(${allChanged.length}): ${allChanged.slice(0,20).join(', ')}`,
                changedFiles:allChanged,extraLabels:['merge','decision','code_change']
              });
            }catch{}
          });
          if(mergedTip){
            try{await require('../ops/studio-ops-health').captureManifest(this,p,{revId:mergedTip,label:'merge · '+t.title});}
            catch(e){console.error('병합 체크포인트 기록 실패',mergedTip,e.message);}
            try{this.catalog?.runAutoPush(this.v,{projectId:p,revId:mergedTip,treeFiles:merge.tree.files,agents:[t.owner],reason:'auto-push merge · '+t.title});}
            catch(e){console.error('병합 자동 푸시 실패',mergedTip,e.message);}
          }
        }catch(e){this.v.tx(()=>{if(owns())this.db.prepare("UPDATE studio_queue SET status='failed',info=? WHERE id=?").run(j({error:e.message}),q.id);});}
        finally{clearInterval(pulse);this.db.prepare('DELETE FROM studio_leases WHERE q=? AND worker=?').run(q.id,this.worker);}
      }
    }finally{this.running.delete(p);}
  }
  resolve(t,a){
    this.idle(t,true);this.runtime.assertClean(t);this.fresh(t,a.expected);
    const q=this.db.prepare("SELECT * FROM studio_queue WHERE task=? AND status='conflict'").get(t.id);if(!q)throw Error('해결할 충돌이 없습니다.');
    const saved=JSON.parse(q.info);if(this.project(t.p).main!==saved.head)throw Error('main이 바뀌었습니다. 제출을 취소하고 다시 비교하세요.');
    const main=this.rev(t.p,saved.head).tree,mer={tree:this.rev(t.p,t.tip).tree};
    for(const c of saved.conflicts){
      const v=a.choices?.find(x=>x.kind===c.kind && x.path===c.name);
      if(!v || !['main','task','base','text'].includes(v.use))throw Error('각 충돌의 해결 내용을 지정하세요 · '+c.name);
      const key=v.use==='text'?this.v.put(Buffer.from(String(v.text??''))):c[v.use];
      if(key)mer.tree[c.kind][c.name]=key;else delete mer.tree[c.kind][c.name];
    }
    this.assertClaims(t,main,mer.tree,true);
    const next=this.move(t,mer.tree,'충돌 해결',null,{queue:q.id,conflictsCleared:true},saved.head);
    this.db.prepare("UPDATE studio_queue SET status='resolved' WHERE id=?").run(q.id);
    try{
      const resolvedFiles=saved.conflicts.map(c=>c.name);
      const choiceLines=saved.conflicts.map(c=>{
        const v=a.choices.find(x=>x.kind===c.kind && x.path===c.name);
        const extra=v.use==='text'?` (직접 편집: ${String(v.text??'').slice(0,240)})`:'';
        return `- ${c.name} (${c.kind}): ${v.use} 채택${extra}`;
      }).join('\n');
      this.v?.contextIndex?.recordStudioEvent({
        projectId:t.p,taskId:t.id,revId:next,parentRevId:t.tip,actor:'user',
        title:`[충돌 해결] ${t.title} (${resolvedFiles.length}개 경로)`,
        detail:choiceLines,changedFiles:resolvedFiles,
        extraLabels:['conflict_resolve','decision','code_change']
      });
    }catch{}
    return {tip:next};
  }
}
module.exports={Studio,names,uuid,label,now};
