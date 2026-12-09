'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {WorkVersions} = require('../src/versions/work-versions');
const health = require('../src/studio/ops/studio-ops-health');

async function fixture(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'vcs-health-'));
  const area = path.join(root,'projects');
  fs.mkdirSync(area);
  const v = new WorkVersions(path.join(root,'state'),area);
  function project(name) {
    const folder = path.join(area,name);
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder,'entry.txt'),'original');
    const job = {id:name,cwd:folder,text:name,agent:'codex'};
    const run = v.begin(job,{}, {},name);
    v.finish(run,job,{ok:true,answer:'ok'});
    const rec = v.record(run);
    v.studio.init(rec);
    return {id:rec.project,task:() => v.studio.makeTask(rec,{owner:'codex'})};
  }
  try { await fn(v,project('one'),project('two')); }
  finally { v.db.close(); fs.rmSync(root,{recursive:true,force:true}); }
}

test('a project only releases its own expired leases and claims', () => fixture(async(v,a,b) => {
  const s=v.studio, tasks=[a.task(),b.task()];
  for (const t of tasks) {
    s.claim(t,{path:'entry.txt'});
    v.db.prepare('UPDATE studio_claims SET expires_at=1 WHERE task=?').run(t.id);
    v.db.prepare("INSERT INTO studio_queue(id,p,task,tip,status) VALUES(?,?,?,?,'testing')").run(t.id,t.p,t.id,t.tip);
    v.db.prepare('INSERT INTO studio_leases VALUES(?,?,1)').run(t.id,'worker');
    v.db.prepare('INSERT INTO studio_runner_leases VALUES(?,?,?,1)').run(t.id,'run','worker');
  }
  const d = await health.doctor(s,a.id);
  const warning = d.warnings.find(w=>w.code==='expired_leases');
  assert.equal(warning.runner,1);
  assert.equal(warning.queue,1);
  assert.equal(d.staleClaims.length,1);
  const res=health.repair(s,a.id);
  assert.equal(res.releasedClaims,1);
  assert.equal(res.clearedLeases,2);
  assert.equal(v.db.prepare('SELECT task FROM studio_claims').get().task,tasks[1].id);
  assert.equal(v.db.prepare('SELECT q FROM studio_leases').get().q,tasks[1].id);
  assert.equal(v.db.prepare('SELECT task FROM studio_runner_leases').get().task,tasks[1].id);
  assert.equal(v.db.prepare('SELECT status FROM studio_queue WHERE p=?').get(a.id).status,'pending');
}));

test('GC requires ownership, final task state, the full file tree and matching content', () => fixture(async(v,a,b) => {
  const s = v.studio;
  function checkout(proj, closed) {
    const task=proj.task(), folder=s.checkout(task).folder;
    if (closed) v.db.prepare("UPDATE studio_tasks SET state='merged' WHERE id=?").run(task.id);
    return folder;
  }
  const clean=checkout(a,true), dirty=checkout(a,true), ignored=checkout(a,true), sibling=checkout(b,true), open=checkout(a,false);
  const foreign=path.join(v.area,'agent-keepme'); fs.mkdirSync(foreign);
  fs.writeFileSync(path.join(dirty,'entry.txt'),'user changes');
  fs.writeFileSync(path.join(ignored,'.gitignore'),'untracked');
  const object = v.put(Buffer.from('reference held by a worker'));
  const opts={projectId:a.id,olderThanHours:0,vacuumOrphanBlobs:true};
  assert.equal(health.gc(s,opts).abandonedCheckouts.length,1);
  assert.ok(fs.existsSync(clean));
  const result=health.gc(s,{...opts,dryRun:false});
  assert.equal(result.ok,true);
  assert.deepEqual(result.abandonedCheckouts.map(c=>c.folder),[clean]);
  assert.equal(fs.existsSync(clean),false);
  for (const f of [dirty,ignored,sibling,open,foreign]) assert.ok(fs.existsSync(f));
  assert.equal(v.object(object).toString(),'reference held by a worker');
  assert.equal(health.gc(s,opts).abandonedCheckouts.length,0);
}));

test('manifest retains branch DB commits, flags missing/moved refs and reports probe failure', () => fixture(async(v,a,b) => {
  const s=v.studio,t=a.task(),other=b.task();
  let current={main:'base',work:'work-1'};
  s.dolt={available:()=>true,listDbs:async()=>['research'],branches:async()=>({branches:Object.entries(current).map(([name,hash])=>({name,hash}))})};
  const m=await health.captureManifest(s,a.id,{taskId:t.id});
  assert.deepEqual(m.dolt_commits.research,{main:'base',work:'work-1'});
  assert.equal(m.rev_id,t.tip);
  await assert.rejects(health.captureManifest(s,a.id,{taskId:other.id,revId:t.tip}));
  assert.equal((await health.doctor(s,a.id)).drifts.length,0);
  current={main:'base'};
  const report=await health.doctor(s,a.id);
  assert.ok(report.drifts.some(d=>d.branch==='work'&&d.actual===null));
  s.dolt.branches=async()=>{throw Error('test probe failure');};
  await assert.rejects(health.captureManifest(s,a.id),/test probe failure/);
  assert.ok((await health.doctor(s,a.id)).warnings.some(w=>w.code==='dolt_probe_error'));
}));

test('native jj doctor reads the same operation without snapshotting pending file edits',
  {skip:!require('../src/studio/ops/studio-bins').findBin('jj')}, () => fixture(async(v,a) => {
    const s=v.studio, dir=s.jj.ensure(a.id);
    const snap=await health.captureManifest(s,a.id);
    assert.ok(snap.jj_op_id);
    fs.writeFileSync(path.join(dir,'uncommitted.txt'),'unsaved');
    const report=await health.doctor(s,a.id);
    assert.deepEqual(report.warnings,[]);
    assert.deepEqual(report.drifts,[]);
    assert.equal(health.listManifests(s,a.id)[0].jj_op_id,snap.jj_op_id);
}));

test('global offline GC preserves other projects, nested references and live chunks; blocks unknown schema and open databases', () => {
  const {DatabaseSync}=require('node:sqlite');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'vcs-cold-gc-'));
  const file=path.join(root,'work-versions.sqlite');
  let db;
  try {
    const v=new WorkVersions(root,root);
    db=v.db;
    const small=v.put(Buffer.from('nested attachment'));
    const largeBytes=Buffer.alloc(360000, 41);
    const large=v.put(largeBytes);
    const nested=v.put(Buffer.from(JSON.stringify({attachments:[small,large]})));
    db.prepare('INSERT INTO events(run,at,type,body) VALUES(?,?,?,?)').run('foreign-run','now','test',JSON.stringify({frame:nested}));
    const orphanSmall=v.put(Buffer.from('unreferenced'));
    const orphanLarge=v.put(Buffer.alloc(360000, 52));
    assert.throws(()=>health.collectOfflineObjects(root,{dryRun:false}),/locked|busy/i);
    db.close();
    db=null;
    const dry=health.collectOfflineObjects(root);
    assert.equal(dry.objects,1);
    assert.equal(dry.manifests,1);
    assert.ok(dry.chunks>=1);
    assert.ok(dry.reusableBytes>0);
    db=new DatabaseSync(file);
    db.exec('CREATE TABLE feature_cache(ref BLOB)');
    db.close();db=null;
    assert.throws(()=>health.collectOfflineObjects(root,{dryRun:false}),/스키마/);
    db=new DatabaseSync(file);
    assert.ok(db.prepare('SELECT 1 FROM objects WHERE hash=?').get(orphanSmall));
    db.exec('DROP TABLE feature_cache');
    db.close(); db=null;
    assert.deepEqual(health.collectOfflineObjects(root,{dryRun:false}),{...dry,dryRun:false});
    db=new DatabaseSync(file);
    assert.equal(db.prepare('SELECT 1 FROM object_parts WHERE hash=?').get(orphanLarge),undefined);
    const {read}=require('../src/studio/core/studio-objects');
    assert.equal(read(db,small).toString(),'nested attachment');
    assert.deepEqual(read(db,large),largeBytes);
    assert.deepEqual(JSON.parse(read(db,nested).toString()),{attachments:[small,large]});
  } finally {
    if (db?.isOpen) db.close();
    fs.rmSync(root,{recursive:true,force:true});
  }
});
