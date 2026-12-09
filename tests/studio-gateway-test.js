'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),{execFileSync}=require('node:child_process'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),https=require('node:https'),{once}=require('node:events'),{X509Certificate}=require('node:crypto');
const {WorkVersions}=require('../src/versions/work-versions'),{gateway}=require('../src/studio/ops/studio-gateway'),{setTimeout:wait}=require('node:timers/promises');
test('two authenticated remote sandbox workers, isolated context, conditional updates, gated submit, expiry and client-authenticated Git',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'studio-tls-test-')),p=n=>path.join(root,n);
  const bundled=path.join(process.env.ProgramFiles||'', 'Git','usr','bin','openssl.exe'),binary=fs.existsSync(bundled)?bundled:'openssl';
  const ssl=args=>execFileSync(binary,args,{cwd:root,stdio:'pipe',windowsHide:true});
  let server,v;
  try{
    ssl(['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=Studio test CA','-keyout','ca.key','-out','ca.crt']);
    for(const who of ['server','a','b']){
      ssl(['req','-new','-newkey','rsa:2048','-nodes','-subj','/CN='+who,'-keyout',who+'.key','-out',who+'.csr']);
      fs.writeFileSync(p('cert.ext'),who==='server'?'subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth':'extendedKeyUsage=clientAuth');
      ssl(['x509','-req','-in',who+'.csr','-CA','ca.crt','-CAkey','ca.key','-CAcreateserial','-days','1','-out',who+'.crt','-extfile','cert.ext']);
    }
    const area=p('projects'),base=path.join(area,'base');fs.mkdirSync(base,{recursive:true});fs.writeFileSync(path.join(base,'source.txt'),'base');fs.writeFileSync(path.join(base,'test.js'),"require('node:assert').ok(true)");
    v=new WorkVersions(p('state'),area);const job={id:'seed',cwd:base,agent:'codex',text:'tls fixture'},seed=v.begin(job,{},{},job.text);v.finish(seed,job,{ok:true,answer:'ok'});const rec=v.record(seed);
    const workers=['a','b'].map((name,i)=>({fingerprint:new X509Certificate(fs.readFileSync(p(name+'.crt'))).fingerprint256,project:rec.project,seed,role:i?'claude':'codex',gitReadAll:i===0}));
    const instance=gateway(v,{key:p('server.key'),cert:p('server.crt'),ca:p('ca.crt'),workers});server=instance.server;server.listen(0,'127.0.0.1');await once(server,'listening');const port=server.address().port;
    function request(who,url,body){
      return new Promise((ok,bad)=>{const c={ca:fs.readFileSync(p('ca.crt')),agent:false,method:body?'POST':'GET',port,host:'127.0.0.1',path:url};
        if(who)Object.assign(c,{key:fs.readFileSync(p(who+'.key')),cert:fs.readFileSync(p(who+'.crt'))});
        const req=https.request(c,res=>{const chunks=[];res.on('data',x=>chunks.push(x));res.on('end',()=>{const raw=Buffer.concat(chunks);const json=res.headers['content-type']?.includes('application/json');ok({status:res.statusCode,value:json?JSON.parse(raw):raw.toString()});});});req.on('error',bad);req.end(body?JSON.stringify(body):undefined);});
    }
    await assert.rejects(request(null,'/sessions',{title:'no cert'}));
    const a=(await request('a','/sessions',{title:'worker A'})).value,b=(await request('b','/sessions',{title:'worker B'})).value;
    const ar='/sessions/'+a.session,br='/sessions/'+b.session;assert.notEqual(a.session,b.session);assert.equal((await request('a',br)).status,404);
    const edit=(expected,changes)=>request('a',ar,{op:'edit',expected,changes});
    assert.equal((await edit(a.revision,[{path:'code.txt',text:'first'},{space:'context',path:'private/claude/x',text:'denied'}])).status,400);
    assert.equal((await request('a',ar+'/files/code.txt')).status,404);
    const result=await edit(a.revision,[{path:'code.txt',text:'ok'},{space:'context',path:'private/codex/x',text:'private fixture'}]);assert.equal(result.status,200);
    assert.equal((await edit(a.revision,[{path:'code.txt',text:'stale'}])).status,400);assert.equal((await request('a',ar+'/files/code.txt')).value,'ok');
    assert.equal((await request('a',ar,{op:'submit',expected:result.value.revision})).status,202);
    for(let i=0;i<100 && v.studio.task(rec.project,a.session).state!=='merged';i++)await wait(30);
    assert.equal(v.studio.task(rec.project,a.session).state,'merged');
    const published=await v.studio.git.publish(rec.project,false);const gitPath='/work-git/'+path.basename(require('../src/studio/vcs/studio-git').dir(v.studio,rec.project))+'/info/refs?service=git-upload-pack';
    assert.equal((await request('a',gitPath)).status,200);assert.equal((await request('b',gitPath)).status,403);
    assert.equal((await request('a',ar,{op:'close',expected:result.value.revision})).status,200);
    v.db.prepare('UPDATE studio_remote SET expires=? WHERE task=?').run(Date.now()-1,b.session);instance.sweep();
    assert.equal((await request('b',br)).status,410);assert.equal(v.studio.task(rec.project,b.session).state,'archived');
  }finally{if(server){const end=once(server,'close');server.close();await end;}if(v)v.db.close();fs.rmSync(root,{recursive:true,force:true,maxRetries:3});}
});
