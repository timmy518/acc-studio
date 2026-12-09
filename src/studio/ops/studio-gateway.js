'use strict';
// Optional mTLS entrance for external sandbox workers. It never starts with the chat UI.
const https=require('node:https'),fs=require('node:fs'),path=require('node:path');
const {WorkVersions}=require('../../versions/work-versions'),T=require('../core/studio-tree'),O=require('../core/studio-objects');
const {dir}=require('../vcs/studio-git'),{pipeline}=require('node:stream/promises'),{Readable}=require('node:stream');
function gateway(v,config){
  const s=v.studio,db=v.db,grants=new Map();
  for(const g of config.workers||[]){
    const key=String(g.fingerprint||'').replaceAll(':','').toLowerCase();
    if(!/^[a-f0-9]{64}$/.test(key)||grants.has(key)||!['codex','claude','antigravity'].includes(g.role))throw Error('작업자 인증서·모델 구성을 확인하세요.');
    const r=v.record(g.seed);if(r.project!==g.project)throw Error('등록한 기록의 프로젝트가 다릅니다.');
    grants.set(key,{...g,seed:r.id});
  }
  db.exec('CREATE TABLE IF NOT EXISTS studio_remote(task TEXT PRIMARY KEY,cert TEXT NOT NULL,expires INTEGER NOT NULL,closed INTEGER NOT NULL); CREATE INDEX IF NOT EXISTS studio_remote_deadline ON studio_remote(closed,expires)');
  async function body(req){
    let size=0,parts=[];for await(const b of req){size+=b.length;if(size>2*1024*1024)throw Error('요청 크기 한도 초과');parts.push(b);}
    return parts.length?JSON.parse(Buffer.concat(parts).toString('utf8')):{};
  }
  function sweep(){
    if(!db.isOpen)return;
    for(const row of db.prepare('SELECT r.task,t.p,t.state,t.folder FROM studio_remote r JOIN studio_tasks t ON t.id=r.task WHERE r.closed=0 AND r.expires<=?').all(Date.now())){
      try{v.tx(()=>{
        if(['archived','merged'].includes(row.state)){db.prepare('UPDATE studio_remote SET closed=1 WHERE task=?').run(row.task);return;}
        const t=s.task(row.p,row.task);if(t.folder)return;
        s.idle(t,true);
        if(db.prepare("SELECT 1 FROM studio_queue WHERE task=? AND status='conflict'").get(t.id))s.cancel(t);
        db.prepare("UPDATE studio_tasks SET state='archived' WHERE id=? AND state='open'").run(t.id);
        db.prepare('DELETE FROM studio_claims WHERE task=?').run(t.id);db.prepare('DELETE FROM studio_mounts WHERE task=?').run(t.id);
        db.prepare('UPDATE studio_remote SET closed=1 WHERE task=?').run(t.id);s.op(t.p,t.id,t.tip,t.tip,t.base,t.base,'원격 세션 만료');
      });}catch(e){if(!/대기열|실행 중/.test(e.message))console.error('세션 만료 처리',e.message);}
    }
  }
  const server=https.createServer({requestCert:true,rejectUnauthorized:true,minVersion:'TLSv1.2',key:fs.readFileSync(config.key),cert:fs.readFileSync(config.cert),ca:fs.readFileSync(config.ca)},async(req,res)=>{
    const json=(status,value)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(value));};
    const cert=String(req.socket.getPeerCertificate().fingerprint256||'').replaceAll(':','').toLowerCase(),g=grants.get(cert);
    if(!req.socket.authorized||!g)return json(403,{error:'등록된 작업자 인증서가 필요합니다.'});
    try{
      const url=new URL(req.url,'https://worker.invalid'),seed=v.record(g.seed);
      if(url.pathname.startsWith('/work-git/')){
        const prefix='/work-git/'+path.basename(dir(s,g.project))+'/';
        if(g.gitReadAll!==true || !url.pathname.startsWith(prefix))return json(403,{error:'이 저장소의 Git 읽기 권한이 없습니다.'});
        return require('../vcs/studio-git-http').serve(s,req,res,url);
      }
      if(req.method==='POST'&&url.pathname==='/sessions'){
        const args=await body(req),ttl=args.ttlMinutes??60;
        if(!Number.isInteger(ttl)||ttl<1||ttl>1440)throw Error('세션 시간은 1–1440분입니다.');
        const t=v.tx(()=>{const n=s.makeTask(seed,{title:args.title,owner:g.role});db.prepare('INSERT INTO studio_remote VALUES(?,?,?,0)').run(n.id,cert,Date.now()+ttl*60000);return n;});
        return json(201,{session:t.id,revision:t.tip,role:t.owner});
      }
      const m=/^\/sessions\/([a-f0-9-]{36})(?:\/(files)\/(.+))?$/.exec(url.pathname);if(!m)return json(404,{error:'없는 경로'});
      const a=db.prepare('SELECT * FROM studio_remote WHERE task=? AND cert=?').get(m[1],cert);if(!a)return json(404,{error:'세션을 찾지 못했습니다.'});
      if(a.closed||a.expires<=Date.now())return json(410,{error:'종료된 세션입니다.'});
      let t=s.task(g.project,a.task);const tree=s.rev(t.p,t.tip).tree;
      if(req.method==='GET'&&m[2]){
        const file=T.rel(decodeURIComponent(m[3])),key=T.own(tree.files,file);if(!key)return json(404,{error:'파일을 찾지 못했습니다.'});
        res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Length':O.sizeOf(db,key),ETag:'"'+key+'"','Cache-Control':'no-store'});await pipeline(Readable.from(O.blocks(db,key)),res);return;
      }
      if(m[2])return json(405,{error:'조회 전용 경로'});
      if(req.method==='GET')return json(200,{session:t.id,revision:t.tip,state:t.state,files:Object.keys(tree.files),context:s.context(t,g.role),queue:db.prepare('SELECT status,at FROM studio_queue WHERE task=? ORDER BY rowid DESC LIMIT 5').all(t.id)});
      if(req.method!=='POST')return json(405,{error:'지원하지 않는 메서드'});
      const b=await body(req);
      const refreshTask=()=>{const record=db.prepare('SELECT closed,expires FROM studio_remote WHERE task=? AND cert=?').get(t.id,cert);if(!record||record.closed||record.expires<=Date.now())throw Error('종료된 세션입니다.');return s.task(g.project,a.task);};t=refreshTask();
      if(b.op==='read')return json(200,s.read(t,{space:b.space,path:b.path},g.role));
      if(b.op==='edit'){
        if(!Array.isArray(b.changes)||!b.changes.length||b.changes.length>100)throw Error('변경 항목은 1–100개입니다.');
        const revision=v.tx(()=>{t=refreshTask();s.runtime.assertClean(t);s.fresh(t,b.expected);let expected=t.tip;
          for(const c of b.changes)expected=s.write(s.task(t.p,t.id),{expected,space:c.space,path:c.path,text:c.text,remove:c.remove===true},g.role).tip;
          return expected;});return json(200,{revision});
      }
      if(b.op==='claim'){v.tx(()=>s.claim(refreshTask(),{path:b.path,symbol:b.symbol,release:b.release===true}));return json(200,{revision:t.tip});}
      if(b.op==='submit'){const q=v.tx(()=>{t=refreshTask();s.runtime.assertClean(t);return s.submission(t,{expected:b.expected});});setImmediate(()=>s.drain(t.p).catch(console.error));return json(202,q);}
      if(b.op==='close'){v.tx(()=>{t=refreshTask();
        if(t.state==='open'){s.idle(t);s.runtime.assertClean(t);s.fresh(t,b.expected);db.prepare("UPDATE studio_tasks SET state='archived',folder=NULL WHERE id=?").run(t.id);db.prepare('DELETE FROM studio_claims WHERE task=?').run(t.id);db.prepare('DELETE FROM studio_mounts WHERE task=?').run(t.id);s.op(t.p,t.id,t.tip,t.tip,t.base,t.base,'원격 세션 종료');}
        db.prepare('UPDATE studio_remote SET closed=1 WHERE task=?').run(t.id);});return json(200,{closed:true});}
      return json(400,{error:'지원하지 않는 작업'});
    }catch(e){if(res.headersSent)res.destroy();else json(400,{error:e.message});}
  });
  const timer=setInterval(sweep,30000);timer.unref();server.on('close',()=>clearInterval(timer));
  return {server,sweep};
}
function runCli(){
  const APP_ROOT=path.resolve(__dirname,'..','..','..');
  const spec=JSON.parse(fs.readFileSync(process.argv[2],'utf8')),lab=path.join(APP_ROOT,'lab-data');
  const v=new WorkVersions(path.join(lab,'handoff','state'),path.join(lab,'projects'));
  const {server}=gateway(v,spec);server.on('close',()=>v.db.close());
  server.listen(spec.port||47863,spec.host||'127.0.0.1');
}
if(require.main===module)runCli();
module.exports={gateway,runCli};
