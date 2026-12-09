'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const {DatabaseSync} = require('node:sqlite');
const {captureMaterials,restoreMaterials} = require('../src/backup/backup-materials');
const digest = data => crypto.createHash('sha256').update(data).digest('hex');

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(),'ag-bk-materials-'));
  t.after(()=>fs.rmSync(base,{recursive:true,force:true,maxRetries:8,retryDelay:80}));
  const dir = name=>{const p=path.join(base,name);fs.mkdirSync(p,{recursive:true});return p;};
  const file = (name,text)=>{const p=path.join(base,name);fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,text);return p;};
  const stateDir=dir('state'), sqliteFile=path.join(stateDir,'work-versions.sqlite');
  const db = new DatabaseSync(sqliteFile);
  db.exec('CREATE TABLE registered_projects(project_id TEXT PRIMARY KEY,folder TEXT,materials_dir TEXT,nas_catalog_dir TEXT); CREATE TABLE objects(hash TEXT PRIMARY KEY,body BLOB);');
  const libraryDir=dir('library'), stageDir=dir('stage'), catalogDir = dir('catalog'), project=dir('code');
  const dataDir=dir('input'), other=dir('project-catalog');
  db.prepare('INSERT INTO registered_projects VALUES(?,?,?,?)').run('model',project,dataDir,other);
  db.close();
  const archive=dir('archive'), out=path.join(base,'snapshot.agbackup');
  function addFile(relative, source) {
    const dest=path.join(archive,relative);fs.mkdirSync(path.dirname(dest),{recursive:true});
    fs.copyFileSync(source,dest,fs.constants.COPYFILE_EXCL);
  }
  const args={stateDir,sqliteFile,catalogDir,libraryDir,stageDir,outputFile:out,areaDir:dir('area'),addFile,
    addTree(relative,source){fs.cpSync(source,path.join(archive,relative),{recursive:true,force:false,errorOnExist:true});}};
  return {base,dir,file,stateDir,sqliteFile,stageDir,archive,out,args,dataDir,project,other,addFile};
}

test('registered, untracked library, project-relative and historical catalog assets survive relocation',t=>{
  const x = fixture(t);
  const now=x.file('input/원문.bin','current'), before='before', oldHash=digest(before), curHash=digest('current');
  x.file('library/misc/unindexed.bin','library');x.dir('input/empty');
  x.file('code/docs/spec','spec-contents');
  x.file('code/work-context.json',JSON.stringify({project_id:'model',materials:[{id:'spec',path:'docs/spec'},{id:'same',path:'docs/spec'}]}));
  const oldKey='model:id@v1',newKey='model:id@v2', missingKey='model:other@v1';
  const byHash = (key,hash)=>({project_id:'model',asset_id:key,version:'v1',relPath:'원문.bin',location:now,sha256:hash});
  const registry={version:1,projects:{model:{materials_paths:{[os.hostname()]:x.dataDir},catalogs:[{assets:[{asset_id:'other',version:'v1',sha256:curHash,path:'원문.bin'}]}]}},
    assetLocations:{[oldKey]:byHash('id',oldHash),[newKey]:byHash('id',curHash)}};
  const custom=x.file('project-catalog/catalog-registry.json',JSON.stringify(registry));
  const db = new DatabaseSync(x.sqliteFile);
  db.prepare('INSERT INTO objects VALUES(?,?)').run(oldHash,Buffer.from(before));db.close();
  const manifest=captureMaterials(x.args);
  x.addFile('work-versions.sqlite',x.sqliteFile);
  fs.rmSync(x.dataDir,{recursive:true}); fs.unlinkSync(custom); fs.unlinkSync(path.join(x.project,'docs/spec'));
  const destination=path.join(x.base,'restored');
  const result=restoreMaterials({targetDir:x.archive,destination,manifest});fs.renameSync(x.archive,destination);
  assert.equal(fs.readFileSync(path.join(result.library,'misc/unindexed.bin'),'utf8'),'library');
  assert.equal(fs.readFileSync(path.join(result.projectInputs[0].restoredFrom,'docs/spec'),'utf8'),'spec-contents');
  const restored = new DatabaseSync(path.join(destination,'work-versions.sqlite'),{readOnly:true});
  const row=restored.prepare('SELECT * FROM registered_projects').get();restored.close();
  assert.ok(fs.statSync(path.join(row.materials_dir,'empty')).isDirectory());
  const cat=JSON.parse(fs.readFileSync(path.join(row.nas_catalog_dir,'catalog-registry.json'),'utf8'));
  for(const [key,expected] of [[oldKey,before],[newKey,'current'],[missingKey,'current']]) {
    assert.ok(cat.assetLocations[key].location.startsWith(destination+path.sep));
    assert.equal(fs.readFileSync(cat.assetLocations[key].location,'utf8'),expected);
  }
});

test('unknown historical asset and unreachable project sources fail backup explicitly',t=>{
  const x=fixture(t), archived=x.file('gone.dat','latest');
  const cat=x.file('catalog/catalog-registry.json',JSON.stringify({assetLocations:{'p:f@v1':{sha256:digest('old'),location:archived}}}));
  assert.throws(()=>captureMaterials(x.args),/p:f@v1/);
  fs.unlinkSync(cat); fs.unlinkSync(archived);
  const y=fixture(t);fs.rmSync(y.dataDir,{recursive:true});
  assert.throws(()=>captureMaterials(y.args),/ENOENT/);
});

test('restore detects mismatched catalog data and unsafe manifest paths',t=>{
  const x=fixture(t);const raw=x.file('input/value','current');
  x.file('project-catalog/catalog-registry.json',JSON.stringify({assetLocations:{'p:f@v1':{sha256:digest('current'),location:raw}}}));
  const manifest=captureMaterials(x.args);
  const cat=manifest.catalogs.find(c=>c.assets.length);
  fs.writeFileSync(path.join(x.archive,cat.assets[0].relative),'broken');
  assert.throws(()=>restoreMaterials({targetDir:x.archive,manifest}),/해시 불일치/);
  cat.assets[0].relative='backup-materials/../../escape';
  assert.throws(()=>restoreMaterials({targetDir:x.archive,manifest}),/경로/);
});

test('rejects backups under their own source folder',t=>{
  const x=fixture(t);
  assert.throws(()=>captureMaterials({...x.args,outputFile:path.join(x.args.libraryDir,'recursive.agbackup')}),/바깥/);
});
test('encrypted end-to-end backup recovers two published versions with no live source tree',t=>{
  const x=fixture(t), old='original bytes', current='replacement bytes';
  const location=x.file('input/spec.txt',current), v1=digest(old),v2=digest(current);
  x.file('project-catalog/material-objects/'+v1,old);
  const registry={projects:{p:{catalogs:[]}},assetLocations:{}};
  for(const [index,hash] of [v1,v2].entries()){
    registry.assetLocations['p:f@v'+(index+1)]={project_id:'p',asset_id:'f',version:'v'+(index+1),location,sha256:hash};
  }
  x.file('project-catalog/catalog-registry.json',JSON.stringify(registry));
  x.file('code/docs/AI.txt','context');
  x.file('code/work-context.json',JSON.stringify({project_id:'model',materials:[{id:'ai',source:'project',path:'docs/AI.txt'}]}));
  const {createEncryptedBackup,verifyAndRestoreBackup}=require('../src/backup/backup-state');
  const passphrase='round-trip materials secret', outputFile=x.out;
  createEncryptedBackup({...x.args,passphrase,outputFile});
  fs.rmSync(x.dataDir,{recursive:true});fs.rmSync(x.other,{recursive:true});fs.rmSync(x.project,{recursive:true});
  const restoreDir=path.join(x.base,'portable');
  verifyAndRestoreBackup({backupFile:outputFile,restoreDir,passphrase,dryRun:false});
  const db=new DatabaseSync(path.join(restoreDir,'work-versions.sqlite'),{readOnly:true});
  const row=db.prepare('SELECT * FROM registered_projects').get();db.close();
  const restored=JSON.parse(fs.readFileSync(path.join(row.nas_catalog_dir,'catalog-registry.json'),'utf8'));
  assert.deepEqual(Object.values(restored.assetLocations).map(a=>fs.readFileSync(a.location,'utf8')),[old,current]);
  const overlay=JSON.parse(fs.readFileSync(path.join(restoreDir,'backup-materials','project-inputs.json'),'utf8'));
  assert.equal(fs.readFileSync(path.join(overlay[0].restoredFrom,'docs','AI.txt'),'utf8'),'context');

  const second=path.join(x.base,'again.agbackup');
  createEncryptedBackup({stateDir:restoreDir,libraryDir:path.join(restoreDir,'backup-materials/library'),passphrase,outputFile:second});
  assert.equal(verifyAndRestoreBackup({backupFile:second,passphrase}).sqliteCheck.integrity,'ok');
});

test('an offline restored project with no declared references remains recoverable, and conflicting libraries fail explicitly',t=>{
  const x=fixture(t), marker=x.file('library/common/manual.txt','portable');
  const {createEncryptedBackup, verifyAndRestoreBackup} = require('../src/backup/backup-state');
  const passphrase='offline project phrase';
  createEncryptedBackup({...x.args,passphrase});
  const one=path.join(x.base,'empty-refs');
  verifyAndRestoreBackup({backupFile:x.out,passphrase,restoreDir:one,dryRun:false});
  fs.rmSync(x.project,{recursive:true});fs.unlinkSync(marker);
  const two=path.join(x.base,'empty-refs-2'), second=path.join(x.base,'again.agbackup');
  assert.throws(()=>createEncryptedBackup({stateDir:one,libraryDir:x.args.libraryDir,passphrase,outputFile:second}),/경로가 다릅니다/);
  assert.equal(fs.existsSync(second),false);
  createEncryptedBackup({stateDir:one,passphrase,outputFile:second});
  verifyAndRestoreBackup({backupFile:second,passphrase,restoreDir:two,dryRun:false});
  assert.equal(fs.readFileSync(path.join(two,'backup-materials','library/common/manual.txt'),'utf8'),'portable');
  const index=JSON.parse(fs.readFileSync(path.join(two,'backup-materials/project-inputs.json'),'utf8'));
  assert.deepEqual(index[0].files,[]);
});
