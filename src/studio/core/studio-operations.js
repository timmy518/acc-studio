'use strict';
const fs=require('node:fs'),crypto=require('node:crypto');
const T=require('./studio-tree'),M=require('./studio-merge'),O=require('./studio-objects');
const {sql}=require('../db/studio-sql');
const uid=()=>crypto.randomUUID();
function start(s){
  s.db.exec('CREATE TABLE IF NOT EXISTS studio_native_exports(p TEXT,task TEXT,connection TEXT,name TEXT,revision TEXT,file TEXT,at TEXT,PRIMARY KEY(p,connection,name)); CREATE TABLE IF NOT EXISTS studio_native_reads(p TEXT,rev TEXT,file TEXT,connection TEXT,name TEXT,hash TEXT,PRIMARY KEY(p,rev,file,connection,name))');
  s.runtime=new (require('./studio-runtime').Runtime)(s);
  s.git=new (require('../vcs/studio-git').GitBridge)(s);
  s.jj=new (require('../vcs/studio-jj').JjBridge)(s);
  s.dolt=new (require('../db/studio-dolt').DoltBridge)(s);
  s.catalog=new (require('../vcs/studio-catalog').CatalogManager)(s.v.state);
  require('../ops/studio-ops-health').initHealthTables(s.db);
  s.db.exec('CREATE TABLE IF NOT EXISTS studio_stack(origin TEXT PRIMARY KEY,leaf TEXT NOT NULL);CREATE TABLE IF NOT EXISTS studio_points(id TEXT PRIMARY KEY,p TEXT,name TEXT,bundle TEXT,at TEXT);');
  function recover(){if(!s.db.isOpen)return;s.v.tx(()=>{s.db.prepare("UPDATE studio_queue SET status='pending' WHERE status='testing' AND NOT EXISTS (SELECT 1 FROM studio_leases WHERE q=studio_queue.id AND until>?)").run(Date.now());s.db.prepare('DELETE FROM studio_leases WHERE until<=?').run(Date.now());});}
  recover();
  const watcher=setInterval(()=>{if(!s.db.isOpen){clearInterval(watcher);return;}recover();for(const r of s.db.prepare("SELECT DISTINCT p FROM studio_queue WHERE status='pending'").all())s.drain(r.p).catch(console.error);},30000);watcher.unref();
  const pending=s.db.prepare("SELECT DISTINCT p FROM studio_queue WHERE status='pending'").all();
  if(pending.length)setImmediate(()=>{for(const r of pending)s.drain(r.p).catch(console.error);});
}
function graph(s,p){
  const channel=s.config.channel(p);
  const tasks=s.db.prepare('SELECT id,tip,base,parent,state FROM studio_tasks WHERE p=? ORDER BY id').all(p);
  const trials=s.db.prepare('SELECT v.task,v.draft FROM studio_trials v JOIN studio_tasks t ON t.id=v.task WHERE t.p=? ORDER BY v.task').all(p);
  const stack=s.db.prepare('SELECT k.origin,k.leaf FROM studio_stack k JOIN studio_tasks t ON t.id=k.origin WHERE t.p=? ORDER BY k.origin').all(p);
  return {main:s.project(p).main,tasks,trials,stack,claims:s.db.prepare('SELECT task,file,symbol FROM studio_claims WHERE p=? ORDER BY task,file,symbol').all(p),channel};
}
function point(s,p,name){
  if(typeof name!=='string' || !name.trim() || name.length>180)throw Error('저장 지점 이름을 입력하세요.');
  const id=uid();s.db.prepare('INSERT INTO studio_points VALUES(?,?,?,?,?)').run(id,p,name,JSON.stringify(graph(s,p)),new Date().toISOString());return {id};
}
function restore(s,p,a){
  const latest=graph(s,p);if(T.digest(Buffer.from(JSON.stringify(latest)))!==a.expectedGraph)throw Error('프로젝트 상태가 바뀌었습니다.');
  const saved=s.db.prepare('SELECT bundle FROM studio_points WHERE p=? AND id=?').get(p,a.point);
  if(!saved)throw Error('저장 지점을 찾지 못했습니다.');
  if(s.db.prepare("SELECT 1 FROM studio_queue WHERE p=? AND status IN ('pending','testing','conflict')").get(p))throw Error('진행 중인 제출을 먼저 마치세요.');
  for(const t of s.db.prepare("SELECT * FROM studio_tasks WHERE p=? AND state='open'").all(p)){s.idle(t);s.runtime.assertClean(t);}
  const target=JSON.parse(saved.bundle),safety=point(s,p,'복원 직전');
  s.db.prepare("UPDATE studio_tasks SET state='archived',folder=NULL WHERE p=?").run(p);
  const set=s.db.prepare('UPDATE studio_tasks SET base=?,tip=?,parent=?,state=? WHERE id=? AND p=?');
  for(const t of target.tasks)set.run(t.base,t.tip,t.parent,t.state,t.id,p);
  s.db.prepare('UPDATE studio_projects SET main=? WHERE p=?').run(target.main,p);
  s.db.prepare('DELETE FROM studio_claims WHERE p=?').run(p);
  for(const c of target.claims)s.db.prepare('INSERT INTO studio_claims(p,task,file,symbol) VALUES(?,?,?,?)').run(p,c.task,c.file,c.symbol);
  s.db.prepare('DELETE FROM studio_trials WHERE task IN (SELECT id FROM studio_tasks WHERE p=?)').run(p);
  for(const v of target.trials||[])s.db.prepare('INSERT INTO studio_trials VALUES(?,?)').run(v.task,v.draft);
  s.db.prepare('DELETE FROM studio_stack WHERE origin IN (SELECT id FROM studio_tasks WHERE p=?)').run(p);
  for(const k of target.stack||[])s.db.prepare('INSERT INTO studio_stack VALUES(?,?)').run(k.origin,k.leaf);
  if(JSON.stringify(target.channel)!==JSON.stringify(latest.channel))s.config.set(p,latest.channel,target.channel);
  s.db.prepare('DELETE FROM studio_mounts WHERE p=?').run(p);
  s.op(p,'main',latest.main,target.main,null,null,'프로젝트 복원');return {main:target.main,safety:safety.id};
}
// Dependency-aware stacked PR splitter: parses local JS/TS/Python imports to order base modules
// before dependent modules and tests last; falls back to directory/prefix grouping for independent files.
function extractLocalDeps(file, text, allSet) {
  const deps = new Set();
  const dir = file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '';
  const resolveRel = spec => {
    const joined = (dir ? dir + '/' : '') + spec;
    const parts = [];
    for (const seg of joined.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') parts.pop();
      else parts.push(seg);
    }
    const base = parts.join('/');
    for (const cand of [base, base + '.js', base + '.mjs', base + '.cjs', base + '.ts', base + '.py', base + '.json', base + '/index.js', base + '/__init__.py']) {
      if (allSet.has(cand) && cand !== file) deps.add(cand);
    }
  };
  for (const m of text.matchAll(/(?:require\(\s*['"](\.\.?\/[^'"]+)['"]\s*\)|from\s+['"](\.\.?\/[^'"]+)['"]|import\s+['"](\.\.?\/[^'"]+)['"])/g)) {
    resolveRel(m[1] || m[2] || m[3]);
  }
  for (const m of text.matchAll(/^(?:from\s+\.([a-zA-Z0-9_.]*)\s+import|import\s+([a-zA-Z0-9_]+))/gm)) {
    const mod = (m[1] || m[2] || '').replace(/\./g, '/');
    if (mod) resolveRel('./' + mod);
  }
  return [...deps];
}
function stack(s,r,t){
  const base=s.rev(t.p,t.base).tree,target=s.rev(t.p,t.tip).tree;
  const paths=[...new Set([...Object.keys(base.files),...Object.keys(target.files)])].filter(k=>T.own(base.files,k)!==T.own(target.files,k)).sort();
  const pathSet = new Set(paths);
  const depMap = new Map();
  let hasDeps = false;
  for (const file of paths) {
    const hash = T.own(target.files, file);
    let deps = [];
    if (hash && /\.(?:[cm]?js|tsx?|py)$/i.test(file)) {
      try {
        const txt = s.v.object(hash).toString('utf8');
        deps = extractLocalDeps(file, txt, pathSet);
      } catch { /* ignore */ }
    }
    if (deps.length) hasDeps = true;
    depMap.set(file, deps);
  }

  let orderedGroups = [];
  if (hasDeps) {
    // Topological layering: layer 0 = leaf dependencies (no internal deps), layer k = depends on layer < k, tests last
    const layers = new Map();
    const visiting = new Set();
    const depthOf = f => {
      if (layers.has(f)) return layers.get(f);
      if (visiting.has(f)) return 0;
      visiting.add(f);
      let d = 0;
      for (const dep of depMap.get(f) || []) d = Math.max(d, depthOf(dep) + 1);
      if (/(?:^|\/)(?:test|[^/]+\.(?:test|spec))\.[cm]?js$|(?:^|\/)test_[^/]+\.py$/i.test(f)) d = Math.max(d, 99);
      visiting.delete(f);
      layers.set(f, d);
      return d;
    };
    for (const f of paths) depthOf(f);
    const byLayer = new Map();
    for (const f of paths) {
      const d = layers.get(f);
      if (!byLayer.has(d)) byLayer.set(d, []);
      byLayer.get(d).push(f);
    }
    orderedGroups = [...byLayer.entries()].sort((a, b) => a[0] - b[0]).map(([d, list], idx) => [d >= 99 ? 'tests' : `layer-${idx + 1}`, list]);
  }
  if (orderedGroups.length < 2) {
    const groups=new Map();
    for(const file of paths){
      const bucket=file.includes('/')?file.split('/')[0]:file.replace(/\.(test|spec)(?=\.)/,'').replace(/\.[^.]+$/,'');
      const key=/^(package|package-lock)$/.test(bucket)?'package':bucket;
      if(!groups.has(key))groups.set(key,[]);groups.get(key).push(file);
    }
    orderedGroups = [...groups.entries()];
  }
  if(orderedGroups.length<2 || orderedGroups.length>100)throw Error('자동 스택은 변경 묶음이 2–100개인 작업에서 사용할 수 있습니다.');
  let tree={...base,files:Object.assign(Object.create(null),base.files)},prev=t.parent,tip=t.base;const ids=[];
  for(const [label,group] of orderedGroups){
    const n=s.makeTask(r,{owner:t.owner,title:t.title+' · '+label,parent:prev||null});
    for(const k of group){if(T.own(target.files,k))tree.files[k]=target.files[k];else delete tree.files[k];}
    if(ids.length===orderedGroups.length-1)tree.context=target.context;
    const newTip=s.revision(t.p,tip,tree,'검토 묶음 · '+label,null,null,{origin:t.id,files:group,dependencyOrdered:hasDeps});
    s.db.prepare('UPDATE studio_tasks SET base=?,tip=? WHERE id=?').run(tip,newTip,n.id);
    s.op(t.p,n.id,tip,newTip,tip,tip,'stack');s.review(s.task(t.p,n.id));ids.push(n.id);tip=newTip;prev=n.id;
  }
  s.db.prepare("UPDATE studio_tasks SET state='split',folder=NULL WHERE id=?").run(t.id);
  s.db.prepare('DELETE FROM studio_claims WHERE task=?').run(t.id);
  s.db.prepare('INSERT OR REPLACE INTO studio_stack VALUES(?,?)').run(t.id,prev);
  return {tasks:ids,dependencyOrdered:hasDeps,layers:orderedGroups.map(([l,g])=>({label:l,files:g}))};
}
async function dispatch(s,r,a,actor=null){
  const p=r.project,op=a.op||'status',t=a.task?s.task(p,a.task):null;
  if(actor && (!t || t.owner!==actor || !['status','read','context'].includes(op)))throw Error('허용되지 않은 에이전트 작업입니다.');
  if(op==='status'){
    const status=s.state(p,t?.id,actor,Number(a.offset||0));
    if(status.ready && !actor){
      const g=graph(s,p);status.expectedGraph=T.digest(Buffer.from(JSON.stringify(g)));
      status.points=s.db.prepare('SELECT id,name,at FROM studio_points WHERE p=? ORDER BY rowid DESC LIMIT 35').all(p);
      if(t)status.trialDraft=s.db.prepare('SELECT draft FROM studio_trials WHERE task=?').get(t.id)?.draft||null;
    }
    return status;
  }
  if(op==='init')return s.v.tx(()=>s.init(r,a.point));
  if(op==='fork')return s.v.tx(()=>{
    let n;
    if(a.revision){s.init(r);const rev=s.rev(p,a.revision);n=s.makeTask(r,{...a,from:'main'});s.db.prepare('UPDATE studio_tasks SET base=?,tip=? WHERE id=?').run(rev.id,rev.id,n.id);}
    else n=s.makeTask(r,a);
    n=s.task(p,n.id);let ancestor=s.rev(p,n.tip);
    while(ancestor){
      if(ancestor.meta.conflictsCleared||ancestor.meta.checks||ancestor.meta.point==='before')break;
      if(ancestor.meta.conflicts){
        const details={...ancestor.meta,revision:ancestor.id},q=uid();
        s.db.prepare('UPDATE studio_tasks SET base=? WHERE id=?').run(details.conflictBase,n.id);
        s.db.prepare('INSERT INTO studio_queue VALUES(?,?,?,?,?,?,?,?)').run(q,p,n.id,n.tip,'[]','conflict',JSON.stringify(details),new Date().toISOString());break;
      }
      ancestor=ancestor.parent?s.rev(p,ancestor.parent):null;
    }
    return s.task(p,n.id);
  });
  s.project(p);
  if(op==='capabilities')return require('../ops/studio-bins').capabilities();
  if(op==='git-export')return s.git.publish(p,a.transcripts===true);
  if(op==='jj-status')return s.jj.status(p);
  if(op==='jj-sync')return s.jj.syncRevision(p,a.revision||t?.tip||s.project(p).main,a.bookmark||(t?'task-'+t.id.slice(0,8):'main'),a.message||'',a.from||null);
  if(op==='jj-op-log')return {ops:s.jj.opLog(p,a.limit||30)};
  if(op==='jj-op-undo')return s.jj.opUndo(p,a.steps||1);
  if(op==='jj-op-restore')return s.jj.opRestore(p,a.operation||a.opId);
  if(op==='jj-workspace')return a.forget?s.jj.forgetWorkspace(p,a.name):s.jj.createWorkspace(p,a.name||(t?'ws-'+t.id.slice(0,8):'ws-main'),a.rev||'main');
  if(op==='jj-merge')return s.jj.mergeBookmarks(p,a.left||'main',a.right,a.message||'jj merge');
  if(op==='dolt-dbs')return {available:s.dolt.available(),dbs:await s.dolt.listDbs(p)};
  if(op==='dolt-branches')return s.dolt.branches(p,a.db||'maindb');
  if(op==='dolt-sql')return s.dolt.query(p,{db:a.db||'maindb',branch:a.branch||(t?s.dolt.branchForTask(t.id):'main'),baseBranch:a.baseBranch||'main',sql:a.sql,readonly:a.readonly===true,commitMessage:a.message||''});
  if(op==='dolt-diff')return s.dolt.diff(p,{db:a.db||'maindb',from:a.from||'main',to:a.to||(t?s.dolt.branchForTask(t.id):'main')});
  if(op==='dolt-merge')return s.dolt.merge(p,{db:a.db||'maindb',source:a.source||(t?s.dolt.branchForTask(t.id):''),target:a.target||'main',resolve:a.resolve||null,message:a.message||''});
  if(op==='dolt-rollback')return s.dolt.rollback(p,{db:a.db||'maindb',branch:a.branch||(t?s.dolt.branchForTask(t.id):'main'),toCommit:a.toCommit||null,dropBranch:a.dropBranch===true});
  if(op==='dolt-log')return s.dolt.log(p,{db:a.db||'maindb',branch:a.branch||(t?s.dolt.branchForTask(t.id):'main'),limit:a.limit||20});
  if(op==='catalog-get')return s.catalog.getCatalog(p,a.catalogVersion||null)||{project:null,catalog:null,assets:[]};
  if(op==='catalog-link')return s.catalog.linkProject(p,a);
  if(op==='catalog-publish')return s.catalog.publishCatalog(p,a);
  if(op==='github-sync')return s.catalog.syncGitRemote(p,{folder:a.folder||t?.folder||r.folder,remoteUrl:a.remoteUrl||null,githubRepo:a.githubRepo||null,createPrivate:a.createPrivate===true,branch:a.branch||'main',commitMessage:a.message||'',catalogVersion:a.catalogVersion||null});
  if(op==='github-list')return s.catalog.ensureGithubList({listName:a.listName,create:a.create!==false});
  if(op==='github-tag')return s.catalog.tagGithubRepo(a.githubRepo||a.repo,{listName:a.listName,topic:a.topic});
  if(op==='project-analyze')return s.catalog.analyzeProject(a.folder||t?.folder||r.folder);
  if(op==='git-secret-scan')return s.catalog.scanGitHistorySecrets(a.folder||t?.folder||r.folder,a.ref||'HEAD');
  if(op==='world-checkpoint')return await require('../ops/studio-ops-health').captureManifest(s,p,{taskId:t?.id||null,revId:a.revision||null,label:a.label||''});
  if(op==='world-manifests')return {manifests:require('../ops/studio-ops-health').listManifests(s,p,a.limit||25)};
  if(op==='doctor')return await require('../ops/studio-ops-health').doctor(s,p,{coordinator:s.coordinator});
  if(op==='repair')return require('../ops/studio-ops-health').repair(s,p,{coordinator:s.coordinator,releaseStaleClaims:a.releaseStaleClaims!==false,clearExpiredLeases:a.clearExpiredLeases!==false});
  if(op==='claim-reap')return s.reapClaims(p,s.coordinator);
  if(op==='gc')return require('../ops/studio-ops-health').gc(s,{projectId:p,dryRun:a.dryRun!==false,olderThanHours:a.olderThanHours??24,vacuumOrphanBlobs:a.vacuumOrphanBlobs===true});
  if(op==='context-search'){
    const tipRevId=a.tipRevId||t?.tip||s.project(p).main;
    const scope=a.scope||(t?'branch':'project');
    return {results:s.v.contextIndex.search({projectId:p,convRoot:a.convRoot||null,scope,taskId:t?.id||null,tipRevId,query:a.query||'',label:a.label||'',file:a.file||'',revId:a.revId||'',pinnedOnly:a.pinnedOnly===true,limit:a.limit||25})};
  }
  if(op==='context-get')return s.v.contextIndex.getEntry(String(a.entryUid||''),{window:a.window||0});
  if(op==='context-trace'){
    const tipRevId=a.tipRevId||t?.tip||s.project(p).main;
    const scope=a.scope||(t?'branch':'project');
    const revId=a.revId||(a.file?null:(t?.tip||null));
    return s.v.contextIndex.traceFor({projectId:p,revId,file:a.file||null,taskId:t?.id||null,tipRevId,scope});
  }
  if(op==='context-pin')return s.v.contextIndex.pinEntry(String(a.entryUid||''),{pinned:a.pinned!==false,label:a.label||null,reason:a.reason||'',source:'user'});
  if(op==='context-supersede')return s.v.contextIndex.supersede(String(a.oldUid||''),String(a.newUid||''),{projectId:p,taskId:t?.id,tipRevId:t?.tip});
  if(op==='context-stats')return s.v.contextIndex.stats(p);
  if(op==='context-mark-compaction')return s.v.contextIndex.markCompaction({projectId:p,convRoot:a.convRoot||(t?'studio-task:'+t.id:null),sessionId:a.sessionId||null,agent:a.agent||null,reason:a.reason||'manual'});
  if(op==='context-recovery-preview'){
    let activeFiles=Array.isArray(a.files)?a.files:[];
    if(!activeFiles.length && t){
      try{
        const bf=s.rev(p,t.base).tree.files,tf=s.rev(p,t.tip).tree.files;
        activeFiles=[...new Set([...Object.keys(bf),...Object.keys(tf)])].filter(k=>T.own(bf,k)!==T.own(tf,k));
      }catch{}
    }
    return s.v.contextIndex.buildRecoveryPrompt({projectId:p,convRoot:a.convRoot||(t?'studio-task:'+t.id:null),sessionId:a.sessionId||null,taskId:t?.id||null,tipRevId:a.tipRevId||t?.tip||s.project(p).main,files:activeFiles,maxChars:a.maxChars||4000,force:true,toolHint:'work_version'})||{text:'복구할 컨텍스트 기록이 아직 없습니다.'};
  }
  if(op==='draft')return s.v.tx(()=>s.config.save(p,a));
  if(op==='get-draft')return s.config.draft(p,a.draft);
  if(op==='evaluate')return s.v.tx(()=>s.config.evaluate(p,a.draft));
  if(op==='deploy')return s.v.tx(()=>s.config.deploy(p,a));
  if(op==='point'){
    const pt=s.v.tx(()=>point(s,p,a.name));
    try{await require('../ops/studio-ops-health').captureManifest(s,p,{label:'point · '+a.name});}
    catch(e){return {...pt,warning:'프로젝트 저장 지점은 생성됐지만 통합 체크포인트 기록에 실패했습니다: '+e.message};}
    return pt;
  }
  if(op==='restore')return s.v.tx(()=>restore(s,p,a));
  if(op==='history'){
    const id=a.revision||t?.tip||s.project(p).main,rev=s.rev(p,id);
    const trace=s.runtime.trace(rev,actor,40,{allActors:a.allActors===true});
    return {id,parent:rev.parent,mergeParent:rev.other,label:rev.label,meta:rev.meta,run:rev.run,trace};
  }
  if(!t)throw Error('작업공간을 선택하세요.');
  if(op==='rewind'){
    const revId = a.revision || t.tip;
    return s.v.tx(()=>s.runtime.rewindToRevision(t, revId));
  }
  if(['table-sources','table-capture','table-publish','table-row','table-diff'].includes(op))return require('../db/studio-tables').handle(s,t,a);
  if(op==='read')return s.read(t,a,actor);
  if(op==='context')return s.context(t,actor);
  if(op==='changes'){
    const left=s.rev(p,a.base==='main'?s.project(p).main:t.base).tree,right=s.rev(p,t.tip).tree;
    return require('../../versions/work-diff').workDiff(s.db,null,new URLSearchParams({view:a.view||'list',path:a.path||'',offset:String(a.offset||0)}),[left,right]);
  }
  if(op==='row-diff'){
    const n=T.rel(a.path),left=s.rev(p,a.base||t.base).tree.files,right=s.rev(p,t.tip).tree.files;
    const l=T.own(left,n),h=T.own(right,n);if(!l || !h)throw Error('양쪽에 있는 SQLite 파일을 선택하세요.');
    return M.rowDiff(s.v.object(l),s.v.object(h));
  }
  if(op==='sql'){
    const name=T.rel(a.path),tree=s.rev(p,t.tip).tree,hash=T.own(tree.files,name);
    if(!/\.(sqlite3?|db)$/i.test(name))throw Error('SQLite 작업 파일 경로를 지정하세요.');
    const result=await sql(hash?s.v.object(hash):null,a.sql,a.readonly===true);
    if(result.changed){const raw=Buffer.from(result.data,'base64');delete result.data;
      Object.assign(result,s.v.tx(()=>{const cur=s.task(p,t.id);s.runtime.assertClean(cur);return s.write(cur,{...a,path:name,space:'files'},actor,raw);}));}
    return result;
  }
  const out=s.v.tx(()=>{
    if(op==='cancel'){s.cancel(t);return {};}
    if(op==='resolve')return s.resolve(t,a);
    s.idle(t,['write','checkout','checkpoint'].includes(op));
    if(op==='checkpoint'){s.fresh(t,a.expected);return s.runtime.checkpoint(t);}
    if(op==='claim'){s.claim(t,a);return {};}
    if(op==='checkout')return s.checkout(t);
    if(op==='mount')return require('../vcs/studio-dav').mount(s,t);
    s.runtime.assertClean(t);s.fresh(t,a.expected);
    if(op==='review')return s.review(t);
    if(op==='decide'){
      if(!['approved','changes'].includes(a.decision)||typeof a.note!=='string'||a.note.length>8000)throw Error('검토 결정을 확인하세요.');
      const result=s.db.prepare("UPDATE studio_reviews SET status=?,note=?,decided=? WHERE id=? AND task=? AND tip=? AND status='open'").run(a.decision,a.note,new Date().toISOString(),a.review,t.id,t.tip);
      if(!result.changes)throw Error('현재 버전에 열린 검토 요청이 없습니다.');
      try{
        const approved=a.decision==='approved';
        s.v?.contextIndex?.recordStudioEvent({
          projectId:p,taskId:t.id,revId:t.tip,parentRevId:t.tip,actor:'user',
          title:`[검토 ${approved?'승인':'수정 요청'}] ${t.title} (review ${String(a.review).slice(0,8)})`,
          detail:a.note||(approved?'현재 분기 변경 승인됨':'현재 분기 변경 수정 요청됨'),
          changedFiles:[],extraLabels:approved?['review','decision']:['review','constraint']
        });
      }catch{}
      return {decision:a.decision};
    }
    if(op==='submit')return s.submission(t,a);
    if(op==='stack')return stack(s,r,t);
    if(op==='write')return s.write(t,a,actor);
    if(op==='undo')return s.restoreRef(t,a);
    if(op==='git-import')return s.git.inbox(t,a.name);
    if(op==='set-trial'){
      if(a.draft)s.config.draft(p,a.draft);s.db.prepare('INSERT OR REPLACE INTO studio_trials VALUES(?,?)').run(t.id,a.draft||null);return {};
    }
    if(op==='archive'){
      if(s.db.prepare("SELECT 1 FROM studio_tasks WHERE parent=? AND state IN ('open','split')").get(t.id) || s.db.prepare("SELECT 1 FROM studio_queue q, json_each(q.deps) d WHERE q.p=? AND q.status IN ('pending','testing','conflict') AND d.value=?").get(p,t.id))throw Error('의존하는 작업이 있습니다.');
      s.db.prepare("UPDATE studio_tasks SET state='archived',folder=NULL WHERE id=?").run(t.id);
      s.db.prepare('DELETE FROM studio_mounts WHERE task=?').run(t.id);s.db.prepare('DELETE FROM studio_claims WHERE task=?').run(t.id);
      s.op(p,t.id,t.tip,t.tip,t.base,t.base,'archive');return {};
    }
    throw Error('지원하지 않는 작업입니다.');
  });
  if(op==='submit')setImmediate(()=>s.drain(p).catch(console.error));return out;
}
module.exports={start,dispatch};
