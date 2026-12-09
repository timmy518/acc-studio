'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {DatabaseSync} = require('node:sqlite');
const {execFileSync} = require('node:child_process');
const {createEncryptedBackup,verifyAndRestoreBackup} = require('../src/backup/backup-state');
const {findBin} = require('../src/studio/ops/studio-bins');

function setup(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(),'ag-bk-test-'));

  const stateDir = path.join(base,'state');
  fs.mkdirSync(stateDir);
  const db = new DatabaseSync(path.join(stateDir,'work-versions.sqlite'));
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE runs(id TEXT); INSERT INTO runs VALUES ('saved');");
  t.after(()=>{ db.close(); fs.rmSync(base,{recursive:true,force:true,maxRetries:12,retryDelay:80}); });
  const catalogDir = path.join(base,'nas');
  fs.mkdirSync(catalogDir);
  fs.writeFileSync(path.join(catalogDir,'catalog-registry.json'),'{"version":1}');
  const args = {stateDir,catalogDir,outputFile:path.join(base,'snapshot.agbackup'),passphrase:'test phrase 123'};
  return {base,args,read:{backupFile:args.outputFile,passphrase:args.passphrase}};
}

test('backup rehearses WAL snapshot and external catalog, never overwrites, rejects tampering',t=>{
  const {base,args,read} = setup(t);
  const saved = createEncryptedBackup(args);
  assert.equal(saved.fileCount,2);
  assert.equal(verifyAndRestoreBackup(read).sqliteCheck.runs,1);
  const restoreDir = path.join(base,'restored');
  verifyAndRestoreBackup({...read,restoreDir,dryRun:false});
  assert.equal(fs.readFileSync(path.join(restoreDir,'nas-catalog/catalog-registry.json'),'utf8'),'{"version":1}');
  assert.throws(()=>verifyAndRestoreBackup({...read,restoreDir,dryRun:false}),/기존 경로/);
  const raw = fs.readFileSync(read.backupFile);
  assert.throws(()=>createEncryptedBackup(args),{code:'EEXIST'});
  assert.deepEqual(fs.readFileSync(read.backupFile),raw);
  assert.throws(()=>verifyAndRestoreBackup({...read,passphrase:'totally different'}),/복호화/);
  raw[raw.length-1] ^= 1;
  fs.writeFileSync(read.backupFile,raw);
  const other = path.join(base,'other');
  assert.throws(()=>verifyAndRestoreBackup({...read,restoreDir:other,dryRun:false}),/복호화/);
  assert.equal(fs.existsSync(other),false);
});

const dolt = findBin('dolt');
test('Dolt history and branch data survive encrypted backup and native restore',{skip:!dolt},t=>{
  const {base,args,read} = setup(t);
  const relative = path.join('dolt','123abc123abc','maindb');
  const dir = path.join(args.stateDir,relative);
  fs.mkdirSync(dir,{recursive:true});
  const env={...process.env,HOME:base,USERPROFILE:base,DOLT_DISABLE_EVENT_FLUSH:'1',DOLT_ROOT_PATH:base};
  const run=(cwd, ...args)=>execFileSync(dolt,args,{cwd,env,encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','pipe']});
  run(dir,'config','--global','--add','user.name','fixture');
  run(dir,'config','--global','--add','user.email','fixture@localhost');
  run(dir,'init');
  run(dir,'sql','-q','CREATE TABLE things (id INT PRIMARY KEY)');
  run(dir,'add','-A');
  run(dir,'commit','-m','table');
  run(dir,'checkout','-b','feature');
  run(dir,'sql','-q','INSERT INTO things VALUES (17)');
  run(dir,'add','-A');
  run(dir,'commit','-m','feature');
  const branches = cwd=>JSON.parse(run(cwd,'sql','-r','json','-q','SELECT name, hash FROM dolt_branches ORDER BY name')).rows;
  const before=branches(dir);
  createEncryptedBackup(args);
  const restoreDir=path.join(base,'from-backup');
  assert.deepEqual(verifyAndRestoreBackup({...read,restoreDir,dryRun:false}).doltRepos,[{project:'123abc123abc',db:'maindb'}]);
  const restored=path.join(restoreDir,relative);
  assert.deepEqual(branches(restored),before);
  run(restored,'checkout','feature');
  assert.equal(JSON.parse(run(restored,'sql','-r','json','-q','SELECT id FROM things')).rows[0].id,17);
});

test('large SQLite archive uses streaming v2 and restores the complete page range',t=>{
  const {base,args,read} = setup(t);
  const original = new DatabaseSync(path.join(args.stateDir,'work-versions.sqlite'));
  const size = 100*1024*1024 + 37;
  try {
    original.exec('CREATE TABLE large_data(payload BLOB)');
    original.prepare('INSERT INTO large_data VALUES(zeroblob(?))').run(size);
  } finally { original.close(); }
  const result = createEncryptedBackup(args);
  assert.equal(result.format,2);
  assert.ok(result.files.find(f=>f.path==='work-versions.sqlite').size > 96*1024*1024);
  const restoreDir = path.join(base,'recovered');
  verifyAndRestoreBackup({...read,restoreDir,dryRun:false});
  const db = new DatabaseSync(path.join(restoreDir,'work-versions.sqlite'),{readOnly:true});
  try { assert.equal(db.prepare('SELECT length(payload) AS n FROM large_data').get().n,size); }
  finally { db.close(); }
});

test('retains authenticated v1 SQLite backup reader',t=>{
  const crypto = require('node:crypto'), zlib = require('node:zlib');
  const {base,args,read} = setup(t);
  const clean = path.join(base,'old.sqlite');
  const db = new DatabaseSync(clean);
  db.exec('CREATE TABLE runs(id); INSERT INTO runs VALUES(1),(2)');
  db.close();
  const body = fs.readFileSync(clean);
  const sha256 = crypto.createHash('sha256').update(body).digest('hex');
  const file = {path:'work-versions.sqlite',size:body.length,b64:body.toString('base64'),sha256};
  const old = {format:'agentchat-vcs-backup-v1',files:[file],fileCount:1,createdAt:'2026-01-01',hostname:'fixture'};
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm',crypto.scryptSync(args.passphrase,salt,32),iv);
  const enc = Buffer.concat([c.update(zlib.gzipSync(Buffer.from(JSON.stringify(old)))),c.final()]);
  fs.writeFileSync(read.backupFile,Buffer.concat([Buffer.from('AGBK01\0\0'),salt,iv,c.getAuthTag(),enc]));
  assert.equal(verifyAndRestoreBackup(read).sqliteCheck.runs,2);
});


test('IPC dispatch keeps the server responsive, serializes jobs, reports errors and restores',async t=>{
  const {base,args,read} = setup(t);
  const {runBackupJob} = require('../src/backup/backup-state');
  let ticks = 0;
  const pulse = setInterval(()=>{ ticks++; },5);
  try {
    const pending = runBackupJob('create',args);
    await assert.rejects(runBackupJob('create',args),/진행 중/);
    assert.equal((await pending).format,2);
    assert.ok(ticks > 0,'parent event loop continued while the worker created the archive');
    await assert.rejects(runBackupJob('verify',{...read,passphrase:'invalid phrase'}),/복호화/);
    const restoreDir = path.join(base,'ipc-restored');
    assert.equal((await runBackupJob('verify',{...read,restoreDir,dryRun:false})).rehearsal,true);
    assert.equal(fs.existsSync(restoreDir),false);
    const restored = await runBackupJob('restore',{...read,restoreDir,dryRun:true});
    assert.equal(restored.restoredTo,restoreDir);
    assert.equal(restored.sqliteCheck.runs,1);
  } finally { clearInterval(pulse); }
});
