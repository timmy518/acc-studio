'use strict';
// Use local portable engines for a real MySQL/Postgres protocol test; each run creates its own servers and databases.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),net=require('node:net'),cp=require('node:child_process'),{once}=require('node:events'),{test}=require('node:test'),assert=require('node:assert/strict');
const {setTimeout:wait}=require('node:timers/promises'),{WorkVersions}=require('../src/versions/work-versions'),{dispatch}=require('../src/studio/core/studio-operations');
async function available(){const probe=net.createServer();probe.listen(0,'127.0.0.1');await once(probe,'listening');const port=probe.address().port;await new Promise(r=>probe.close(r));return port;}
const local=(...p)=>path.join(__dirname,'..','engine-fixtures',...p);
const tools={mysql:process.env.STUDIO_TEST_DOLT||local('mysql','dolt-windows-amd64','bin','dolt.exe'),postgres:process.env.STUDIO_TEST_DOLTGRES||local('postgres','doltgresql-windows-amd64','bin','doltgres.exe')};
for(const engine of ['mysql','postgres'])test(engine+' real server captures, forks, merges by primary key, exports an isolated table and detects source edits',{skip:!fs.existsSync(tools[engine])},async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'native-table-test-')),wd=path.join(root,'engine'),area=path.join(root,'projects'),project=path.join(area,'local'),port=await available();
  for(const p of [wd,project,path.join(wd,'root'),path.join(wd,'data')])fs.mkdirSync(p,{recursive:true});
  const pg=engine==='postgres',password=require('crypto').randomBytes(14).toString('hex'),passwordKey='WORK_DB_SECRET_NATIVE_FIXTURE';process.env[passwordKey]=password;
  const env={...process.env,DOLT_ROOT_PATH:path.join(wd,'root'),DOLT_ROOT_DIR:path.join(wd,'root'),DOLT_DISABLE_EVENT_FLUSH:'1',DOLTGRES_USER:'postgres',DOLTGRES_PASSWORD:password,DOLTGRES_DATA_DIR:path.join(wd,'data')};
  const yaml=path.join(wd,'config.yaml'),escaped=p=>JSON.stringify(p.replace(/\\/g,'/'));
  fs.writeFileSync(yaml,(pg?'user:\n  name: postgres\n  password: '+password+'\n':'')+'listener:\n  host: 127.0.0.1\n  port: '+port+'\ndata_dir: '+escaped(path.join(wd,'data'))+'\ncfg_dir: '+escaped(path.join(wd,'cfg'))+'\n');
  const child=cp.spawn(tools[engine],pg?['-config',yaml]:['sql-server','--config',yaml],{cwd:wd,env,windowsHide:true,stdio:['ignore','pipe','pipe']});
  const exited=once(child,'exit');let log='';child.stderr.on('data',b=>log=(log+b).slice(-1500));child.stdout.on('data',b=>log=(log+b).slice(-1500));let admin,v,lastConnectionError;
  try{
    const mysql=require('mysql2/promise'),{Client}=require('pg');
    const database=pg?'postgres':'sandbox',common={host:'127.0.0.1',port,user:pg?'postgres':'root',password:pg?password:''};
    for(let i=0;i<80;i++){if(child.exitCode!==null)throw Error('engine ended '+log);
      try{if(pg){admin=new Client({...common,database,connectionTimeoutMillis:700});await admin.connect();}else admin=await mysql.createConnection({...common,connectTimeout:700});break;}catch(err){lastConnectionError=err.message;admin=null;await wait(100);}}
    if(!admin)throw Error('engine not ready '+lastConnectionError+' '+log.slice(-180));
    if(!pg){await admin.query('CREATE DATABASE sandbox');await admin.query('USE sandbox');}
    await admin.query('CREATE TABLE items (id BIGINT PRIMARY KEY, value_text VARCHAR(60) NOT NULL)');
    await admin.query("INSERT INTO items VALUES(1,'one'),(2,'two'),(9007199254740993,'exact')");
    fs.writeFileSync(path.join(project,'test.js'),"require('node:assert').ok(true)");
    v=new WorkVersions(path.join(root,'state'),area);assert.equal(process.env[passwordKey],undefined);const job={id:'seed',agent:'codex',cwd:project,text:'native'},id=v.begin(job,{},{},'native');v.finish(id,job,{ok:true,answer:'ok'});
    const r=v.record(id),s=v.studio,file='tables/items.table.json';
    const config=path.join(root,'native.json');process.env.WORK_VERSION_CONNECTIONS=config;fs.writeFileSync(config,JSON.stringify({connections:[{...common,password:undefined,passwordEnv:pg?passwordKey:undefined,id:'example',project:r.project,engine,database,tables:['items'],allowPublish:true}]}));
    const api=(op,a={})=>dispatch(s,r,{op,...a}),task=()=>api('fork',{title:'fixture',owner:'codex'}),tip=t=>s.task(r.project,t.id).tip;
    const action=(t,op,args={})=>api(op,{task:t.id,path:file,expected:tip(t),connection:'example',...args});
    async function submit(t){const q=await action(t,'submit');for(let i=0;i<130;i++){const x=s.db.prepare('SELECT status,info FROM studio_queue WHERE id=?').get(q.id);if(!['pending','testing'].includes(x.status)){assert.equal(x.status,'merged',x.info);return;}await wait(40);}throw Error('merge timeout');}
    const initial=await task();assert.equal((await action(initial,'table-capture',{table:'items'})).rows,3);await submit(initial);
    const corrupted=await task(),valid=JSON.parse((await action(corrupted,'read')).text);valid.rows=true;
    await api('write',{task:corrupted.id,path:file,expected:tip(corrupted),text:JSON.stringify(valid)});const bad=await action(corrupted,'submit');
    for(let i=0;i<100 && s.db.prepare('SELECT status FROM studio_queue WHERE id=?').get(bad.id).status!=='failed';i++)await wait(15);
    assert.equal(s.db.prepare('SELECT status FROM studio_queue WHERE id=?').get(bad.id).status,'failed');
    const a=await task(),b=await task();await action(a,'table-row',{row:{id:'1',value_text:'A'}});await action(b,'table-row',{row:{id:'2',value_text:'B'}});
    assert.equal((await action(b,'table-diff')).total,1);await submit(a);await submit(b);
    const final=await task(),pub=await action(final,'table-publish');
    assert.match(pub.table,/^wv_[a-f0-9]{24}$/);const ident=pg?'"':'\x60',select=async name=>{const q=await admin.query('SELECT CAST(id AS '+(pg?'TEXT':'CHAR')+') AS id,value_text FROM '+ident+name+ident+' ORDER BY value_text');return pg?q.rows:q[0];};
    assert.deepEqual((await select(pub.table)).map(x=>x.value_text).sort(),['A','B','exact']);assert.deepEqual((await select('items')).map(x=>x.value_text).sort(),['exact','one','two']);
    assert.ok((await select(pub.table)).some(x=>x.id==='9007199254740993'));
    await action(final,'table-row',{row:{id:'1',value_text:'local edit'}});
    await admin.query('UPDATE '+ident+pub.table+ident+" SET value_text='external' WHERE id=2");
    assert.equal((await action(final,'table-capture',{table:pub.table})).rows,3);assert.equal((await action(final,'table-diff')).total,2);const merged=JSON.parse((await action(final,'read')).text);assert.equal(merged.rows['["1"]'].value_text,'local edit');
    await action(final,'table-row',{row:{id:'2',value_text:'local collision'}});await admin.query('UPDATE '+ident+pub.table+ident+" SET value_text='remote collision' WHERE id=2");
    await assert.rejects(action(final,'table-capture',{table:pub.table}),/충돌/);assert.equal(JSON.parse((await action(final,'read')).text).rows['["2"]'].value_text,'local collision');
  }finally{delete process.env.WORK_VERSION_CONNECTIONS;delete process.env[passwordKey];if(admin)await admin.end().catch(()=>{});if(v)v.db.close();if(child.exitCode===null)child.kill();await exited.catch(()=>{});fs.rmSync(root,{recursive:true,force:true,maxRetries:4});}
});
