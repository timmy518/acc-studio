'use strict';
const {DatabaseSync,constants:C}=require('node:sqlite');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {spawnSync}=require('node:child_process');
const {parse}=require('acorn');
const {utf8}=require('../../versions/version-inputs');
const {findBin}=require('../ops/studio-bins');
const same=(a,b)=>a===b || (a!=null && b!=null && Buffer.from(a).equals(b));
const quote=s=>'"'+s.replaceAll('"','""')+'"';
const tag=v=>typeof v==='number' && !Number.isFinite(v)?{$real:String(v)}:typeof v==='bigint'?{$integer:String(v)}:v instanceof Uint8Array?{$blob:Buffer.from(v).toString('base64')}:v;
const json=v=>JSON.stringify(v,(_,x)=>tag(x));
const stable=(a,b)=>json(a)===json(b);
const parseJS=code=>{try{return parse(code,{ecmaVersion:'latest',sourceType:'module',allowHashBang:true});}catch{return parse(code,{ecmaVersion:'latest',sourceType:'script',allowHashBang:true});}};

// Replace only a named top-level declaration. All other bytes, including comments,
// imports and declaration order, are compared independently as the surrounding text.
function declarations(text) {
  const ast=parseJS(text), symbols=new Map(),parts=[];
  let end=0;
  for(const n of ast.body) {
    const d=n.declaration||n;
    let name=d.id?.name;
    if(d.type==='VariableDeclaration' && d.declarations.length===1 && d.declarations[0].id.type==='Identifier')name=d.declarations[0].id.name;
    if(!name || !['FunctionDeclaration','ClassDeclaration','VariableDeclaration'].includes(d.type))continue;
    if(symbols.has(name))throw Error('같은 이름의 선언이 둘 이상입니다.');
    symbols.set(name,text.slice(n.start,n.end));parts.push(text.slice(end,n.start),{name});end=n.end;
  }
  parts.push(text.slice(end));return {symbols,parts};
}
function pick(b,m,t,equal) {
  if(equal(m,t))return m;
  if(equal(m,b))return t;
  if(equal(t,b))return m;
  throw Error('양쪽에서 같은 항목을 다르게 수정했습니다.');
}
function mergeJS(base,main,task) {
  const [b,m,t]=[base,main,task].map(x=>declarations(x));
  const parts=pick(b.parts,m.parts,t.parts,stable);
  const values=new Map();
  for(const name of new Set([...b.symbols.keys(),...m.symbols.keys(),...t.symbols.keys()]))
    values.set(name,pick(b.symbols.get(name),m.symbols.get(name),t.symbols.get(name),(x,y)=>x===y));
  const code=parts.map(p=>typeof p==='string'?p:values.get(p.name)).join('');
  parseJS(code);return Buffer.from(code);
}
function losslessJson(source){
  const value=JSON.parse(source,(_key,v,ctx)=>typeof v==='number'?JSON.rawJSON(ctx.source):v);
  const syntax=parse('('+source+'\n)',{ecmaVersion:'latest'}).body[0].expression;
  function unique(n){
    if(n.type==='ArrayExpression')n.elements.forEach(unique);
    if(n.type!=='ObjectExpression')return;
    const names=new Set();for(const item of n.properties){
      if(names.has(item.key.value))throw Error('중복된 JSON 키는 수동 검토가 필요합니다.');
      names.add(item.key.value);unique(item.value);
    }
  }
  unique(syntax);return value;
}
function jsonMerge(b,m,t) {
  try {return pick(b,m,t,stable);}catch{}
  if(![b,m,t].every(v=>v!==null && typeof v==='object' && !Array.isArray(v) && !JSON.isRawJSON(v)))throw Error('같은 JSON 값이 충돌합니다.');
  const out=Object.create(null),get=(v,k)=>Object.hasOwn(v,k)?v[k]:undefined;
  for(const k of new Set([...Object.keys(b),...Object.keys(m),...Object.keys(t)])){
    const v=jsonMerge(get(b,k),get(m,k),get(t,k));if(v!==undefined)out[k]=v;
  }
  return out;
}
function database(buf) {
  const db=new DatabaseSync(':memory:',{allowExtension:false,enableForeignKeyConstraints:true});
  try {
    if(buf) {
      if(!isDatabase(buf))throw Error('SQLite 파일 형식을 확인하세요.');
      const bytes=Buffer.from(buf);
      if(bytes[18]===2 || bytes[19]===2)throw Error('WAL 데이터베이스는 일관된 단일 파일 백업으로 가져오세요.');
      db.deserialize(bytes);
    }
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON');
    db.enableDefensive(true);return db;
  }catch(e){db.close();throw e;}
}
function isDatabase(b) {return b && b.length>=100 && b.subarray(0,16).toString('latin1')==='SQLite format 3\0';}
function descriptor(db) {
  const schema=db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY type,name").all();
  const header=[db.prepare('PRAGMA user_version').get().user_version,db.prepare('PRAGMA application_id').get().application_id];
  return {schema,header};
}
function tables(db,desc) {
  const result=new Map();
  for(const s of desc.schema.filter(x=>x.type==='table')){
    if(/^CREATE\s+VIRTUAL/i.test(s.sql))throw Error('가상 테이블은 자동 행 병합을 지원하지 않습니다.');
    const cols=db.prepare('SELECT * FROM pragma_table_xinfo(?) ORDER BY cid').all(s.name);
    const keys=cols.filter(c=>c.pk).sort((a,b)=>a.pk-b.pk).map(c=>c.name);
    if(!keys.length)throw Error('행 비교에 기본 키가 필요합니다 · '+s.name);
    if(cols.some(c=>c.hidden))throw Error('생성 열이 있는 테이블은 수동 병합이 필요합니다 · '+s.name);
    const fields=cols.map(c=>c.name),stmt=db.prepare('SELECT '+fields.map(quote).join(',')+' FROM '+quote(s.name));
    stmt.setReadBigInts(true);
    const rows=new Map();
    for(const row of stmt.iterate()){
      const key=keys.map(k=>row[k]);
      if(key.some(v=>v===null))throw Error('NULL 기본 키는 비교할 수 없습니다.');
      const id=json(key);if(rows.has(id))throw Error('중복된 행 식별자입니다.');rows.set(id,row);
    }
    result.set(s.name,{keys,fields,rows});
  }
  return result;
}
function inspect(db) {const info=descriptor(db);return {info,tables:tables(db,info)};}
function eachChange(b,t,fn) {
  if(!stable(b.info,t.info))throw Error('DB 스키마 또는 버전이 달라 행 자동 병합을 중단합니다.');
  for(const [name,bt] of b.tables) {
    const tt=t.tables.get(name);
    for(const key of new Set([...bt.rows.keys(),...tt.rows.keys()])){
      const old=bt.rows.get(key),next=tt.rows.get(key);
      if(!stable(old,next))fn(name,key,old,next,bt);
    }
  }
}
function rowDiff(left,right,{limit=200}={}) {
  const a=database(left);let b;
  try {b=database(right);const rows=[];let total=0;
    eachChange(inspect(a),inspect(b),(table,key,old,next)=>{
      total++;if(rows.length<Math.min(1000,Math.max(0,limit)))rows.push({table,key:JSON.parse(key),kind:!old?'insert':!next?'delete':'update',before:old||null,after:next||null});
    });
    return JSON.parse(json({total,rows,truncated:total>rows.length}));
  }finally{a.close();b?.close();}
}
function mergeDB(base,main,task) {
  const b=database(base);let m,t;
  try {
    m=database(main);t=database(task);const left=inspect(b),head=inspect(m),right=inspect(t);
    if(!stable(left.info,head.info))throw Error('현재 DB 스키마가 기준과 다릅니다.');
    if(left.info.schema.some(s=>s.type==='trigger'))throw Error('트리거의 이중 실행을 방지하려면 수동 병합하세요.');
    m.exec('BEGIN; PRAGMA defer_foreign_keys=ON');
    const expected=new Map([...head.tables].map(([n,t])=>[n,new Map(t.rows)]));
    eachChange(left,right,(name,key,old,next,tab)=>{
      const current=head.tables.get(name).rows.get(key);
      if(stable(current,next))return;
      if(!stable(current,old))throw Error('같은 기본 키의 행이 충돌합니다 · '+name+' '+key);
      if(next)expected.get(name).set(key,next);else expected.get(name).delete(key);
      const q=quote(name),where=tab.keys.map(k=>quote(k)+' IS ?').join(' AND ');
      if(!next)m.prepare('DELETE FROM '+q+' WHERE '+where).run(...tab.keys.map(k=>old[k]));
      else if(!old)m.prepare('INSERT INTO '+q+' ('+tab.fields.map(quote).join(',')+') VALUES ('+tab.fields.map(()=>'?').join(',')+')').run(...tab.fields.map(k=>next[k]));
      else m.prepare('UPDATE '+q+' SET '+tab.fields.map(k=>quote(k)+'=?').join(',')+' WHERE '+where).run(...tab.fields.map(k=>next[k]),...tab.keys.map(k=>old[k]));
    });
    if(m.prepare('PRAGMA foreign_key_check').get())throw Error('병합 결과의 외래 키가 맞지 않습니다.');
    const written=inspect(m).tables;
    for(const [name,rows] of expected){
      const saved=written.get(name).rows;
      if(saved.size!==rows.size || [...rows].some(([key,row])=>!stable(row,saved.get(key))))
        throw Error('제약 조건이 다른 행까지 변경해 자동 병합을 중지했습니다 · '+name);
    }
    if(m.prepare("SELECT 1 FROM sqlite_schema WHERE name='sqlite_sequence'").get()){
      function seq(db){const q=db.prepare('SELECT name,seq FROM sqlite_sequence');q.setReadBigInts(true);return new Map(q.all().map(r=>[r.name,r.seq]));}
      const origin=seq(b),current=seq(m),incoming=seq(t);
      for(const name of new Set([...origin.keys(),...current.keys(),...incoming.keys()])){
        const a=origin.get(name)??0n,h=current.get(name)??0n,x=incoming.get(name)??0n;
        if(h<a || x<a)throw Error('자동 증가 키 순번이 내려간 DB는 수동 병합이 필요합니다.');
        if(x>h){m.prepare('DELETE FROM sqlite_sequence WHERE name=?').run(name);m.prepare('INSERT INTO sqlite_sequence(name,seq) VALUES(?,?)').run(name,x);}
      }
    }
    m.exec('COMMIT');return Buffer.from(m.serialize());
  }finally{b.close();m?.close();t?.close();}
}
function gitMergeText(base,main,task) {
  const git = findBin('git') || 'git';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-m3-'));
  try {
    const fb = path.join(dir, 'base'), fm = path.join(dir, 'main'), ft = path.join(dir, 'task');
    fs.writeFileSync(fb, base, 'utf8');
    fs.writeFileSync(fm, main, 'utf8');
    fs.writeFileSync(ft, task, 'utf8');
    const r = spawnSync(git, ['merge-file', '-p', '-L', 'main', '-L', 'base', '-L', 'task', fm, fb, ft], {
      encoding: 'utf8', windowsHide: true, timeout: 10000, maxBuffer: 32 * 1024 * 1024
    });
    if (r.error && r.error.code === 'ENOENT') throw Error('이 PC에 git이 없어 일반 텍스트 파일의 3-way 자동 병합을 할 수 없습니다. Git을 설치하면 됩니다(Claude Code를 쓰는 Windows PC에는 보통 이미 있습니다).');
    if (r.error) throw r.error;
    if (r.status === 0) return { ok: true, data: Buffer.from(r.stdout, 'utf8') };
    if (r.status > 0 && r.status < 128) {
      return { ok: false, reason: '같은 줄 구간이 양쪽에서 다르게 수정되었습니다(인라인 충돌 해결 가능).', conflictText: r.stdout };
    }
    throw Error(r.stderr || '텍스트 3-way 병합 실패');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
function mergeFile(file,base,main,task) {
  try{
    if(same(main,task) || same(base,task))return {ok:true,data:main};
    if(same(base,main))return {ok:true,data:task};
    if(!base || !main || !task)throw Error('추가 또는 삭제가 다른 변경과 겹칩니다.');
    if([base,main,task].every(isDatabase))return {ok:true,data:mergeDB(base,main,task)};
    const vals=[base,main,task].map(utf8);
    if(vals.includes(null))throw Error('바이너리 양쪽이 달라 수동 선택이 필요합니다.');
    if(file.endsWith('.table.json'))return {ok:true,data:require('../db/studio-tables').merge(base,main,task)};
    if(/\.[cm]?js$/i.test(file)){
      try{return {ok:true,data:mergeJS(...vals)};}
      catch(astErr){
        const fallback = gitMergeText(...vals);
        if(fallback.ok){
          try{parseJS(fallback.data.toString('utf8'));return fallback;}catch{/* syntax invalid after line merge -> conflict */}
        }
        return {ok:false,reason:astErr.message,conflictText:fallback.conflictText||null};
      }
    }
    if(/\.json$/i.test(file))return {ok:true,data:Buffer.from(JSON.stringify(jsonMerge(...vals.map(losslessJson)),null,2)+'\n')};
    // Universal 3-way line merge for all other text files (.py, .ts, .rs, .go, .md, .css, .html, .txt, .sql, etc.)
    return gitMergeText(...vals);
  }catch(e){return {ok:false,reason:e.message};}
}
module.exports={mergeFile,gitMergeText,rowDiff,database,isDatabase,declarations,parseJS,json};
