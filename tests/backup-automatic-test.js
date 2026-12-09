'use strict';
// Automatic backups (src/backup/backup-automatic.js): the local folder is the default location, an added location
// (NAS, another disk) is optional and catches up after being away, runs are queued durably and share one point.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const {DatabaseSync} = require('node:sqlite');
const vault = require('../src/auth/secret-vault');
const {captureBackupConfig,automaticBackups} = require('../src/backup/backup-automatic');

function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'agent-auto-'));
  const state=path.join(root,'state');
  fs.mkdirSync(state);
  const db=new DatabaseSync(path.join(state,'work-versions.sqlite'));
  db.exec('CREATE TABLE runs(id TEXT PRIMARY KEY,project TEXT,final TEXT);');
  t.after(()=>{db.close();fs.rmSync(root,{recursive:true,force:true,maxRetries:8,retryDelay:100});});
  return {root,versions:{db,state,area:null,library:null},db};
}
function finish(db,id,ok,gitHead=null) {
  db.prepare("INSERT INTO runs VALUES(?,'demo',NULL)").run(id);
  db.prepare('UPDATE runs SET final=? WHERE id=?').run(JSON.stringify({ok,gitHead}),id);
}
const pointsIn = dir => { try { return fs.readdirSync(path.join(dir,'agentchat-backup','points')).filter(n=>n.endsWith('.agbackup')); } catch { return []; } };

test('startup consumes private configuration before any model or command runs',()=>{
  const env={NAS_BACKUP_DIR:'d',BACKUP_PASSPHRASE:'secret',OTHER:'unchanged'};
  assert.deepEqual(captureBackupConfig(env),{directory:'d',passphrase:'secret'});
  assert.deepEqual(env,{OTHER:'unchanged'});
});

test('with nothing configured the local folder is the backup location; only committed successful runs are queued',async t=>{
  const {root,versions,db}=fixture(t);
  const service=automaticBackups(versions,{},{start:false,now:()=>100000});
  const st=service.status();
  assert.equal(st.configured,true);
  assert.equal(st.ready,true);
  assert.equal(st.directory,path.join(root,'backups'));
  assert.deepEqual(st.destinations.map(d=>[d.key,d.enabled,!!d.isDefault]),[['local',true,true],['extra',false,false]]);
  db.exec('BEGIN');
  finish(db,'rollback',true);
  db.exec('ROLLBACK');
  finish(db,'fail',false);
  finish(db,'success',true,'0123456789abcdef0123456789abcdef01234567');
  assert.deepEqual(service.status().recent.map(r=>r.run_id),['success']);
  await service.tick();
  const row=service.status().recent[0];
  assert.equal(row.local_status,'done');
  assert.equal(row.extra_status,'skip');
  assert.match(row.local_point,/^point-\d{8}T\d{6}Z-success-[a-f0-9]{8}\.agbackup$/);
  assert.ok(row.done_at);
  assert.equal(pointsIn(path.join(root,'backups')).length,1);
  await service.tick();
  assert.equal(pointsIn(path.join(root,'backups')).length,1,'nothing new, no new point');
});

test('an added location that is away is retried and catches up without holding up the local one',async t=>{
  const {root,versions,db}=fixture(t);
  let time=100000;
  const nas=path.join(root,'nas');
  const service=automaticBackups(versions,{},{start:false,now:()=>time});
  service.reconfigure({extra:{enabled:true,directory:nas}});
  finish(db,'run-1',true);
  await service.tick();
  const row=service.status().recent[0];
  assert.equal(row.local_status,'done');
  assert.equal(row.extra_status,'pending');
  assert.match(row.last_error,/추가 위치: 백업 폴더가 열리지 않습니다/);
  assert.equal(fs.existsSync(nas),false,'the share is never created');
  fs.mkdirSync(nas);
  finish(db,'run-2',true);
  time+=31000;
  await service.tick();
  const rows=service.status().recent;
  assert.ok(rows.every(r=>r.local_status==='done'&&r.extra_status==='done'&&r.done_at&&!r.last_error),JSON.stringify(rows));
  assert.equal(pointsIn(nas).length,1,'one point covers both runs');
  assert.equal(pointsIn(path.join(root,'backups')).length,2);
});

test('the first settings layout (one NAS folder) reads as the added location with the local folder on',t=>{
  const {root,versions}=fixture(t);
  const share=path.join(root,'share');
  fs.writeFileSync(vault.backupSettingsPath(versions.state),JSON.stringify({directory:share,encryptArchive:false,nasUsername:'admin',enabled:true}));
  const s=vault.loadBackupSettings(versions.state);
  assert.deepEqual(s.local,{enabled:true,directory:''});
  assert.deepEqual(s.extra,{enabled:true,directory:share});
  assert.equal(s.nasUsername,'admin');
  const service=automaticBackups(versions,{},{start:false});
  assert.deepEqual(service.status().destinations.map(d=>[d.key,d.enabled,d.directory]),[['local',true,path.join(root,'backups')],['extra',true,share]]);
  service.reconfigure({retention:{recent:5}});
  const doc=JSON.parse(fs.readFileSync(vault.backupSettingsPath(versions.state),'utf8'));
  assert.equal(doc.version,2);
  assert.deepEqual(doc.extra,{enabled:true,directory:share});
  assert.deepEqual(doc.retention,{recent:5,dailyDays:30,fullEveryDays:7,fullKeep:4});
  assert.equal(doc.encryptArchive,false);
  assert.throws(()=>service.reconfigure({retention:{recent:0}}),/1~1000/);
  assert.throws(()=>service.reconfigure({local:{directory:'relative/path'}}),/절대 경로/);
  // The old page's "끄기" ({enabled:false}) turns everything off.
  assert.equal(service.reconfigure({enabled:false}).configured,false);
});

test('nothing is queued while every location is off; a location turned off is not owed its queued runs',async t=>{
  const {root,versions,db}=fixture(t);
  vault.saveBackupSettings(versions.state,{local:{enabled:false}});
  const off=automaticBackups(versions,{},{start:false});
  assert.equal(off.status().configured,false);
  finish(db,'while-off',true);
  assert.deepEqual(off.status().recent,[]);
  off.stop();
  const nas=path.join(root,'nas'); fs.mkdirSync(nas);
  vault.saveBackupSettings(versions.state,{local:{enabled:true},extra:{enabled:true,directory:nas}});
  const conn=new DatabaseSync(path.join(versions.state,'work-versions.sqlite'));
  try {
    const service=automaticBackups({...versions,db:conn},{},{start:false,now:()=>100000});
    finish(conn,'run-1',true);
    service.reconfigure({extra:{enabled:false}});
    await service.tick();
    const row=service.status().recent[0];
    assert.equal(row.local_status,'done');
    assert.equal(row.extra_status,'skip');
    assert.ok(row.done_at);
    assert.equal(fs.existsSync(path.join(nas,'agentchat-backup')),false);
  } finally { conn.close(); }
});

test('two server processes never write at once: a held lease waits until it expires',async t=>{
  const {root,versions,db}=fixture(t);
  let time=100000;
  const service=automaticBackups(versions,{},{start:false,now:()=>time});
  db.prepare("INSERT OR REPLACE INTO backup_lease(id,owner,until) VALUES(1,'other-process',?)").run(time+60000);
  finish(db,'run-1',true);
  await service.tick();
  assert.equal(service.status().recent[0].local_status,'pending');
  time+=61000;
  await service.tick();
  assert.equal(service.status().recent[0].local_status,'done');
  assert.equal(db.prepare('SELECT owner FROM backup_lease').get().owner,null,'released after the work');
  assert.equal(pointsIn(path.join(root,'backups')).length,1);
});

test('run-now writes a point, rehearses its restore, and a restored state carries on backing up on a new PC',async t=>{
  const {versions,db}=fixture(t);
  const base=path.dirname(versions.state);
  versions.library=path.join(base,'library');
  fs.mkdirSync(versions.library);
  fs.writeFileSync(path.join(versions.library,'not-in-catalog.txt'),'original');
  const service=automaticBackups(versions,{},{start:false});
  finish(db,'real-1',true);
  const res=await service.runNow('manual');
  assert.equal(res.ok,true,JSON.stringify(res));
  assert.equal(res.verified.ok,true);
  assert.equal(res.created.format,3);
  assert.equal(service.status().recent[0].local_status,'done');
  assert.equal(service.status().destinations[0].summary.fulls,1,'a first complete archive follows the first point');
  const run=require('../src/backup/backup-state').runBackupJob;
  const restored=path.join(base,'new-state');
  assert.equal((await run('restore',{backupFile:res.backupFile,passphrase:'',restoreDir:restored})).trigger.runId,'real-1');
  assert.equal(fs.readFileSync(path.join(restored,'backup-materials','library','not-in-catalog.txt'),'utf8'),'original');
  fs.renameSync(versions.library,path.join(base,'offline-original'));
  const conn=new DatabaseSync(path.join(restored,'work-versions.sqlite'));
  try {
    const next=automaticBackups({db:conn,state:restored,area:null,library:null},{},{start:false,defaultLocalDir:path.join(base,'new-pc-backups')});
    finish(conn,'real-2',true);
    const again=await next.runNow('new-pc');
    assert.equal(again.ok,true,JSON.stringify(again));
    const target=path.join(base,'again');
    const result=await run('restore',{backupFile:again.backupFile,passphrase:'',restoreDir:target});
    assert.equal(result.trigger.runId,'real-2');
    assert.equal(fs.readFileSync(path.join(target,'backup-materials','library','not-in-catalog.txt'),'utf8'),'original');
  } finally { conn.close(); }
});
