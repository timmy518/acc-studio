'use strict';
const {test,after} = require('node:test');
const assert = require('node:assert/strict');
const {DatabaseSync} = require('node:sqlite');
const {createHash} = require('node:crypto');
const {workDiff} = require('../src/versions/work-diff');
const db = new DatabaseSync(':memory:');
db.exec('CREATE TABLE runs(id TEXT PRIMARY KEY,project TEXT,parent TEXT,initial TEXT,final TEXT);CREATE TABLE objects(hash TEXT PRIMARY KEY,body BLOB NOT NULL)');
db.exec('CREATE TABLE events(run TEXT, type TEXT, body TEXT)');
after(()=>db.close());
function snap(entries,skipped=[]) {
  const files=Object.create(null);
  for(const [name,body] of Object.entries(entries)){
    const data=Buffer.from(body), hash=createHash('sha256').update(data).digest('hex');
    db.prepare('INSERT OR IGNORE INTO objects VALUES(?,?)').run(hash,data);
    files[name]=hash;
  }
  return {files,skipped};
}
function record(id,first,last,parent=null,project='project'){
  db.prepare('INSERT INTO runs VALUES(?,?,?,?,?)').run(id,project,parent,JSON.stringify({base:first}),last && JSON.stringify({after:last}));
}
const file='소스/[문제]+100%.js';
const prior=Array.from({length:24},(_,i)=>'line '+(i+1));
const next=[...prior];next[2]='<script>한글</script>';next[20]='+++'; 
record('edit',snap({[file]:prior.join('\n')+'\n','empty-removed':'','gone.js':'a','binary.bin':[0,1],unchanged:'x'}),
  snap({[file]:next.join('\n')+'\n','empty-added':'','new.js':'b','binary.bin':[0,2],unchanged:'x',toString:'prototype name'}));
const get=(v,params={})=>workDiff(db,v,new URLSearchParams(params));
test('Git counts and exact hunk coordinates with Unicode, markup and unusual names',async()=>{
  const list=await get('edit'), entry=list.files.find(f=>f.file===file);
  assert.equal(list.warning,null);
  assert.deepEqual([entry.added,entry.removed],[2,2]);
  assert.ok(!list.files.some(f=>f.file==='unchanged'));
  const {patch}=await get('edit',{view:'patch',path:file});
  assert.deepEqual([...patch.matchAll(/^@@ -(\d+,\d+) \+(\d+,\d+) @@/gm)].map(m=>m.slice(1,3)),[['1,6','1,6'],['18,7','18,7']]);
  assert.match(patch,/-line 3\n\+<script>한글<\/script>/);
  assert.match(patch,/^\+{4}$/m);
  const source=await get('edit',{view:'source',path:file});
  assert.equal(source.after.text,next.join('\n')+'\n');
});
test('empty, added, deleted, binary and Object.prototype names',async()=>{
  const {files}=await get('edit');
  for(const [name,change,ins,del] of [['empty-added','added',0,0],['empty-removed','deleted',0,0],['new.js','added',1,0],['gone.js','deleted',0,1],['toString','added',1,0],['binary.bin','modified',null,null]]){
    const f=files.find(x=>x.file===name);
    assert.deepEqual([f.change,f.added,f.removed],[change,ins,del]);
  }
  const added=await get('edit',{view:'patch',path:'new.js'});
  assert.match(added.patch,/^@@ -0,0 \+1 @@\n\+b\n\\ No newline at end of file\n$/);
  assert.equal(added.before.format,'absent');
  const removed=await get('edit',{view:'patch',path:'gone.js'});
  assert.match(removed.patch,/^@@ -1 \+0,0 @@\n-a\n/);
  const empty=await get('edit',{view:'source',path:'empty-added'});
  assert.equal(empty.after.text,'');assert.equal(empty.before.format,'absent');
  const bin=await get('edit',{view:'patch',path:'binary.bin'});
  assert.equal(bin.reason,'binary');assert.equal(bin.after.bytes,2);assert.ok(!('patch' in bin));
  await assert.rejects(get('edit',{view:'patch',path:'../somewhere'}),/목록에 없는/);
});
test('keeps CRLF, final newlines, UTF-8 BOM and non-UTF-8 distinct',async()=>{
  record('enc',snap({'cr':'a\r\nb\r\n','end':'x','bom':'x','encoding':[0xfe,0xff]}),
    snap({'cr':'a\nb\n','end':'x\n','bom':'\uFEFFx','encoding':[0xfe,0xaa]}));
  const {files,warning}=await get('enc');assert.equal(warning,null);
  const cr=files.find(x=>x.file==='cr');assert.deepEqual([cr.added,cr.removed],[2,2]);
  const pair=await get('enc',{view:'patch',path:'cr'});
  assert.deepEqual([pair.before.eol,pair.after.eol],['CRLF','LF']);assert.match(pair.patch,/-a\r\n/);
  const bom=await get('enc',{view:'source',path:'bom'});assert.equal(bom.after.bom,true);assert.equal(bom.after.text,'\uFEFFx');
  const nl=await get('enc',{view:'patch',path:'end'});assert.match(nl.patch,/-x\n\\ No newline at end of file\n\+x\n/);
  assert.equal(files.find(x=>x.file==='encoding').reason,'binary');
});
test('exclusions and large data do not masquerade as deletes or zero-line edits',async()=>{
  record('partial',snap({'dir/x':'old','big':'small','huge':'tiny'},['other/missing']),
    snap({'other/missing/file.txt':'yes','big':Buffer.alloc(128*1024+1,65),'huge':Buffer.alloc(16*1024*1024+1,66)},['dir']));
  const list=await get('partial');assert.ok(list.partial);
  for(const file of ['dir/x','other/missing/file.txt']){
    const f=list.files.find(x=>x.file===file);assert.deepEqual([f.change,f.reason,f.added],['unknown','skipped',null]);
    const raw=await get('partial',{path:file,view:'source'});assert.ok([raw.before.format,raw.after.format].includes('skipped'));
  }
  const big=await get('partial',{path:'big',view:'source'});assert.equal(big.reason,null);
  assert.equal(big.before.text,'small');assert.equal(big.after.text.length,128*1024+1);
  const large=await get('partial',{path:'huge',view:'source'});assert.equal(large.reason,'large');
  assert.equal(large.before.text,'tiny');assert.equal(large.after.bytes,16*1024*1024+1);assert.equal(large.after.text,undefined);
});
test('files over 256 KB, which are stored in parts, still show their change history',async()=>{
  const objects=require('../src/studio/core/studio-objects');objects.initObjects(db);
  const before=Array.from({length:8000},(_,i)=>'row '+i+' '+'x'.repeat(40)).join('\n')+'\n';
  const afterText=before.replace('row 4000 ','row 4000 changed ');
  const put=t=>objects.put(db,Buffer.from(t));
  record('parts',{files:{'big.js':put(before)},skipped:[]},{files:{'big.js':put(afterText)},skipped:[]});
  assert.ok(db.prepare('SELECT 1 FROM object_parts').get(),'the test file must be stored in parts');
  const f=(await get('parts')).files.find(x=>x.file==='big.js');
  assert.equal(f.reason,null);assert.deepEqual([f.added,f.removed],[1,1]);
  const {patch}=await get('parts',{view:'patch',path:'big.js'});assert.match(patch,/^\+row 4000 changed /m);
});
test('separates parent-end comparisons from this job, also after restart or a missing folder',async()=>{
  const a=snap({'x':'1'}),b=snap({'x':'2'}),c=snap({'x':'3'});
  record('parent',a,b);record('child',c,c,'parent');
  assert.equal((await get('child')).total,0);
  const d=await get('child',{view:'source',base:'parent',path:'x'});assert.deepEqual([d.before.text,d.after.text],['2','3']);
  record('other',a,b,'parent','different-project');await assert.rejects(get('other',{base:'parent'}),/부모/);
  record('missing',a,null);await assert.rejects(get('missing'),/종료 시점/);
  record('missing-parent',a,b,'missing');await assert.rejects(get('missing-parent',{base:'parent'}),/부모/);
});
test('paginates change lists and rejects invalid inputs',async()=>{
  record('many',snap({}),snap(Object.fromEntries(Array.from({length:30},(_,i)=>['f'+String(i).padStart(2,'0'),'x']))));
  const a=await get('many'),b=await get('many',{offset:a.pageSize});assert.equal(a.total,30);
  assert.equal(new Set([...a.files,...b.files].map(f=>f.file)).size,30);
  assert.ok([...a.files,...b.files].every(f=>f.added===1 && f.removed===0));
  await assert.rejects(get('many',{offset:-1}),/위치/);
  await assert.rejects(get('many',{base:'unknown'}),/기준/);
});

test('editor filters precede pagination, keep shared files in each view and leave unreported edits unassigned',async()=>{
  const names=Array.from({length:30},(_,i)=>'src/f'+String(i).padStart(2,'0')+'.js');
  record('writers',snap({}),snap(Object.fromEntries(names.map(name=>[name,'code']))),'edit');
  const insert=db.prepare("INSERT INTO events VALUES('writers','file.edited',?)");
  for(const [agent,file] of [['claude',names[28]],['claude',names[29]],['codex',names[29]],['codex',names[29]],['antigravity','unchanged.js']])
    insert.run(JSON.stringify({agent,file}));
  const view=await get('writers',{editor:'claude'});
  assert.deepEqual(view.files.map(row=>row.file),names.slice(28));
  assert.deepEqual(view.files[1].editors,['claude','codex']);
  assert.deepEqual({...view.editorCounts},{unreported:28,claude:2,codex:1});
  assert.equal((await get('writers',{editor:'unreported',offset:24})).files.length,4);
  assert.equal((await get('writers',{editor:'antigravity'})).total,0);
  const parent=await get('writers',{base:'parent'});
  assert.ok(!('editorCounts' in parent) && !('editors' in parent.files[0]));
  await assert.rejects(get('writers',{base:'parent',editor:'claude'}),/시작·종료/);
  assert.deepEqual((await get('edit')).files[0].editors,[]);
});

test('pure-JS self-VCS diff engine matches hunk coordinates, counts, CRLF and trailing newlines without Git',async()=>{
  const getJs=(v,params={})=>workDiff(db,v,new URLSearchParams(params),null,{engine:'js'});
  const list=await getJs('edit'), entry=list.files.find(f=>f.file===file);
  assert.equal(list.warning,null);
  assert.deepEqual([entry.added,entry.removed],[2,2]);
  const {patch}=await getJs('edit',{view:'patch',path:file});
  assert.deepEqual([...patch.matchAll(/^@@ -(\d+,\d+) \+(\d+,\d+) @@/gm)].map(m=>m.slice(1,3)),[['1,6','1,6'],['18,7','18,7']]);
  assert.match(patch,/-line 3\n\+<script>한글<\/script>/);
  assert.match(patch,/^\+{4}$/m);
  for(const [name,change,ins,del] of [['empty-added','added',0,0],['empty-removed','deleted',0,0],['new.js','added',1,0],['gone.js','deleted',0,1],['toString','added',1,0],['binary.bin','modified',null,null]]){
    const f=list.files.find(x=>x.file===name);
    assert.deepEqual([f.change,f.added,f.removed],[change,ins,del]);
  }
  assert.match((await getJs('edit',{view:'patch',path:'new.js'})).patch,/^@@ -0,0 \+1 @@\n\+b\n\\ No newline at end of file\n$/);
  assert.match((await getJs('edit',{view:'patch',path:'gone.js'})).patch,/^@@ -1 \+0,0 @@\n-a\n/);
  const enc=await getJs('enc');
  const cr=enc.files.find(x=>x.file==='cr');assert.deepEqual([cr.added,cr.removed],[2,2]);
  assert.match((await getJs('enc',{view:'patch',path:'cr'})).patch,/-a\r\n/);
  assert.match((await getJs('enc',{view:'patch',path:'end'})).patch,/-x\n\\ No newline at end of file\n\+x\n/);
});

test('turn diffs honour attribution in watched and primary versions without narrowing parent comparisons', async () => {
  const old = snap({ mine: 'v1', sibling: 'old' }), updated = snap({ mine: 'v2', sibling: 'new' });
  record('prior-scope', old, old);
  for (const id of ['primary-scope','watched-scope']) {
    const initial = { base: old }, final = { after: updated, changes: [{ file: 'mine' }] };
    (id === 'primary-scope' ? final : initial).attribution = 2;
    db.prepare('INSERT INTO runs VALUES(?,?,?,?,?)').run(id,'project','prior-scope',JSON.stringify(initial),JSON.stringify(final));
    assert.deepEqual((await get(id)).files.map(f => f.file), ['mine']);
    await assert.rejects(get(id,{ view: 'source', path: 'sibling' }));
    assert.deepEqual((await get(id,{ base: 'parent' })).files.map(f => f.file), ['mine', 'sibling']);
  }
});
