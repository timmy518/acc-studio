'use strict';
const test=require('node:test'), assert=require('node:assert/strict');
const fs=require('node:fs'), os=require('node:os'), path=require('node:path'), crypto=require('node:crypto');
const {execFileSync}=require('node:child_process');
const {DatabaseSync}=require('node:sqlite');
const {CatalogManager}=require('../src/studio/vcs/studio-catalog');
const {ContextIndex}=require('../src/studio/ops/studio-context-index');
const {createEncryptedBackup,verifyAndRestoreBackup}=require('../src/backup/backup-state');

test('recovered revision opens its decision, both published material editions, and its Git checkpoint ref', t=>{
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'ag-recover-link-'));
  t.after(()=>fs.rmSync(base,{recursive:true,force:true,maxRetries:4}));
  const state=path.join(base,'state'), materials=path.join(base,'library'), restored=path.join(base,'restored');
  for(const dir of [state,materials]) fs.mkdirSync(dir);
  const catalog=new CatalogManager(state);
  catalog.linkProject('demo',{materialsDir:materials});
  const opts={materialsDir:materials,assets:[{id:'spec',path:'spec.txt'}]};
  for(const version of ['first','second']){
    fs.writeFileSync(path.join(materials,'spec.txt'),version);
    catalog.publishCatalog('demo',opts);
  }
  const gitDir=path.join(state,'project-git','demo.git');
  fs.mkdirSync(path.dirname(gitDir),{recursive:true});
  const git=(cwd,...args)=>execFileSync('git',args,{cwd,encoding:'utf8',stdio:['pipe','pipe','pipe']}).trim();
  git(base,'init','--bare',gitDir);
  const empty=git(gitDir,'mktree');
  const gitHead=git(gitDir,'-c','user.name=fixture','-c','user.email=fixture@localhost','commit-tree',empty,'-m','test');
  git(gitDir,'update-ref','refs/heads/agent-checkpoints-v1',gitHead);
  const db=new DatabaseSync(path.join(state,'work-versions.sqlite'));
  const idx=new ContextIndex(db);
  const common={projectId:'demo',convRoot:'conversation',agent:'codex'};
  const decision=idx.recordTurn({...common,requestText:'engine.py는 B 방식으로 결정하자',answerText:'확인했습니다.'});
  idx.recordTurn({...common,runId:'run-1',revId:'rev-1',requestText:'engine.py 수정',changedFiles:['engine.py']});
  db.close();

  const passphrase=crypto.randomBytes(32).toString('hex'), file=path.join(base,'all.agbackup');
  const trigger={runId:'run-1',projectId:'demo',gitHead};
  createEncryptedBackup({stateDir:state,libraryDir:materials,outputFile:file,passphrase,trigger});
  fs.renameSync(state,state+'-offline');
  fs.renameSync(materials,materials+'-offline');
  const result=verifyAndRestoreBackup({backupFile:file,passphrase,dryRun:false,restoreDir:restored});
  assert.deepEqual(result.trigger,trigger);
  const connection=new DatabaseSync(path.join(restored,'work-versions.sqlite'));
  try{
    const trace=new ContextIndex(connection).traceFor({projectId:'demo',revId:'rev-1'});
    assert.ok(trace.pre_edit_decisions.some(r=>r.entry_uid===decision.entry_uid));
    assert.equal(trace.direct.length,1);
  }finally{connection.close();}
  const locations=new CatalogManager(restored).load().assetLocations;
  for(const [v,body] of [['v1','first'],['v2','second']]){
    assert.equal(fs.readFileSync(locations['demo:spec@'+v].location,'utf8'),body);
  }
  assert.equal(git(path.join(restored,'project-git','demo.git'),'rev-parse','refs/heads/agent-checkpoints-v1'),gitHead);
});
