'use strict';
// Same-host writer contention and logical fork measurements. No network service or real agent is needed.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const {fork}=require('node:child_process'),{performance}=require('node:perf_hooks');
const {WorkVersions}=require('../src/versions/work-versions'),{dispatch}=require('../src/studio/core/studio-operations');
const count=Number(process.env.STUDIO_FORKS_PER_WORKER||256),children=Number(process.env.STUDIO_WRITERS||4);
assert.ok(Number.isSafeInteger(count)&&count>=1&&count<=20000 && Number.isSafeInteger(children)&&children>=1&&children<=32);
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function worker(root,record,index){
  const v=new WorkVersions(path.join(root,'state'),path.join(root,'projects')),s=v.studio,r=v.record(record);
  const operation=(op,params)=>dispatch(s,r,{op,...params});
  let durations=[],placed=0;
  try{
    for(let i=0;i<count;i++){
      const begin=performance.now(),t=await operation('fork',{title:'load-'+index+'-'+i,owner:'codex'});durations.push(performance.now()-begin);
      if(i%Math.max(1,Math.floor(count/4))===0){
        const changed=await operation('write',{task:t.id,path:'parallel/'+index+'-'+i+'.txt',text:String(i),expected:t.tip});
        await operation('submit',{task:t.id,expected:changed.tip});placed++;
      }
      if(i%8===0)await delay(1);
    }
    await new Promise(resolve=>setImmediate(resolve));while(s.running.size)await delay(25);
    process.send({durations,placed});
  }finally{v.db.close();}
}
async function main(){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'studio-scale-')),area=path.join(root,'projects'),base=path.join(area,'base');
  fs.mkdirSync(base,{recursive:true});fs.writeFileSync(path.join(base,'asset.bin'),require('node:crypto').randomBytes(4*1024*1024));fs.writeFileSync(path.join(base,'test.js'),"require('node:assert').ok(true)");
  const v=new WorkVersions(path.join(root,'state'),area),s=v.studio,j={id:'baseline',agent:'codex',cwd:base,text:'baseline'};
  const record=v.begin(j,{},{},'baseline');v.finish(record,j,{ok:true,answer:'ok'});const r=v.record(record);await dispatch(s,r,{op:'init'});
  const chunks=()=>s.db.prepare('SELECT count(*) n FROM content_chunks').get().n,before=chunks(),start=performance.now();
  try{
    const results=await Promise.allSettled(Array.from({length:children},(_,i)=>new Promise((ok,bad)=>{
      const child=fork(__filename,['worker',root,record,String(i)],{windowsHide:true,silent:true});let data,err='';
      child.on('message',m=>data=m);child.stderr.on('data',b=>err+=b);child.stdout.resume();
      child.on('error',bad);child.on('exit',code=>code===0&&data?ok(data):bad(Error(err||'worker failed '+code)));
    })));
    const error=results.find(x=>x.status==='rejected');if(error)throw error.reason;
    const all=results.map(x=>x.value);await s.drain(r.project);
    const times=all.flatMap(x=>x.durations).sort((a,b)=>a-b),requested=all.reduce((a,b)=>a+b.placed,0);
    const q=s.db.prepare('SELECT status,count(*) n FROM studio_queue GROUP BY status').all();
    assert.deepEqual(q.map(x=>[x.status,x.n]),[['merged',requested]]);const files=s.rev(r.project,s.project(r.project).main).tree.files;
    assert.equal(Object.keys(files).filter(k=>k.startsWith('parallel/')).length,requested);
    assert.equal(s.db.prepare('SELECT count(*) n FROM studio_tasks').get().n,children*count);assert.equal(chunks(),before);
    assert.equal(fs.readdirSync(area).length,1);assert.equal(s.db.prepare('SELECT count(*) n FROM studio_leases').get().n,0);
    console.log(JSON.stringify({workers:children,logicalForks:times.length,merged:requested,seconds:+((performance.now()-start)/1000).toFixed(2),forkMsP50:+times[Math.floor(times.length*.5)].toFixed(2),forkMsP95:+times[Math.floor(times.length*.95)].toFixed(2),extraBinaryChunks:chunks()-before,createdCheckouts:0}));
  }finally{v.db.close();fs.rmSync(root,{recursive:true,force:true,maxRetries:3});}
}
if(process.argv[2]==='worker')worker(...process.argv.slice(3)).catch(e=>{console.error(e);process.exitCode=1;});
else main().catch(e=>{console.error(e);process.exitCode=1;});
