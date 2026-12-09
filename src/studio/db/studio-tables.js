'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const T=require('../core/studio-tree');
const ident=v=>{if(typeof v!=='string'||!/^[A-Za-z_][A-Za-z0-9_]{0,59}$/.test(v))throw Error('지원하는 표·열 이름을 확인하세요.');return v;};
const prop=(o,k)=>Object.hasOwn(o,k)?o[k]:undefined;
const rowKey=(cols,row)=>JSON.stringify(cols.map(c=>row[c]));
const maxRows=20000,maxBytes=12*1024*1024;
function connections(s,p){
  const file=process.env.WORK_VERSION_CONNECTIONS||path.join(s.v.state,'..','..','native-connections.json');
  if(!fs.existsSync(file))return {};
  const parsed=JSON.parse(fs.readFileSync(file,'utf8')),pool=Object.create(null);
  for(const c of parsed.connections||[]){
    if(c.project!==p)continue;ident(c.id);ident(c.database);if(!['mysql','postgres'].includes(c.engine)||!Array.isArray(c.tables))throw Error('DB 연결 설정을 확인하세요.');
    c.tables.forEach(ident);if(c.schema)ident(c.schema);if(Object.hasOwn(pool,c.id))throw Error('DB 연결 이름이 중복됩니다.');pool[c.id]=c;
  }return pool;
}
function logicalType(data){
  const t=String(data).toLowerCase();
  if(['smallint','integer','int','bigint','tinyint','mediumint'].includes(t))return 'integer';
  if(['decimal','numeric'].includes(t))return 'decimal';
  if(['text','varchar','char','character','character varying','longtext','mediumtext','tinytext'].includes(t))return 'text';
  if(t==='boolean')return 'boolean';
  throw Error('가져오기를 지원하지 않는 열 형식 · '+data);
}
function scalar(kind,v){
  if(v===null)return null;
  if(typeof v==='boolean')v=v?'true':'false';if(typeof v!=='string')throw Error('셀 값을 문자열이나 null로 입력하세요.');
  if(kind==='integer'&&!/^-?(?:0|[1-9]\d*)$/.test(v))throw Error('정수를 확인하세요.');
  if(kind==='decimal'&&!/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(v))throw Error('고정소수 값을 확인하세요.');
  if(kind==='boolean'&&!['true','false'].includes(v))throw Error('논리값을 확인하세요.');return v;
}
const record=value=>value!==null && typeof value==='object' && (Object.getPrototypeOf(value)===null||Object.getPrototypeOf(value)===Object.prototype);
function validate(t){
  if(!record(t)||!record(t.source)||!['mysql','postgres'].includes(t.source.engine))throw Error('표 원본 정보를 확인하세요.');
  ident(t.source.connection);ident(t.source.table);
  if(t.format!=='work-table-v1'||!Array.isArray(t.columns)||!t.columns.length||t.columns.length>256||!Array.isArray(t.key)||!t.key.length||!record(t.rows))throw Error('표 스냅샷 형식을 확인하세요.');
  const types=new Map();
  for(const c of t.columns){if(!record(c)||typeof c.nullable!=='boolean')throw Error('열 형식을 확인하세요.');ident(c.name);if(types.has(c.name)||!['integer','decimal','text','boolean'].includes(c.kind))throw Error('잘못된 열 정의입니다.');types.set(c.name,c);}
  if(new Set(t.key).size!==t.key.length||t.key.some(k=>!types.has(k)))throw Error('기본 키를 확인하세요.');
  if(Object.keys(t.rows).length>maxRows)throw Error('표 스냅샷 행 한도 초과');
  for(const [key,row] of Object.entries(t.rows)){
    if(!record(row)||Object.keys(row).length!==types.size)throw Error('열 개수가 다릅니다.');
    for(const c of types.values()){const v=prop(row,c.name);if(v===undefined || v===null&&(!c.nullable||t.key.includes(c.name)))throw Error('필수 열 값이 없습니다 · '+c.name);if(v!==null&&typeof v!=='string')throw Error('셀 값은 문자열이나 null이어야 합니다.');scalar(c.kind,v);}
    if(rowKey(t.key,row)!==key)throw Error('행 키가 실제 기본 키와 다릅니다.');
  }
  const bytes=Buffer.from(JSON.stringify(t));if(bytes.length>maxBytes)throw Error('표 스냅샷 크기 한도 초과');return bytes;
}
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const structure=t=>({format:t.format,source:t.source,columns:t.columns,key:t.key});
function merge(b,m,t){
  const input=[b,m,t].map(buf=>JSON.parse(buf));for(const entry of input)validate(entry);
  const [base,main,task]=input;if(!equal(structure(base),structure(main))||!equal(structure(base),structure(task)))throw Error('표 정의가 달라 수동 선택이 필요합니다.');
  const rows=Object.create(null);
  for(const k of new Set([...Object.keys(base.rows),...Object.keys(main.rows),...Object.keys(task.rows)])){
    const a=prop(base.rows,k),h=prop(main.rows,k),x=prop(task.rows,k);
    if(!equal(h,x)&&!equal(a,x)&&!equal(a,h))throw Error('같은 기본 키의 행이 충돌합니다 · '+k);
    const picked=equal(h,x)||equal(a,x)?h:x;if(picked!==undefined)rows[k]=picked;
  }return validate({...structure(base),rows});
}
async function driver(c){
  const kind=c.engine,pg=kind==='postgres',local=['127.0.0.1','::1','localhost'].includes(c.host);
  if(!local&&!c.caFile)throw Error('원격 DB에는 신뢰할 CA 파일을 지정하세요.');
  const ssl=c.caFile?{ca:fs.readFileSync(c.caFile,'utf8'),rejectUnauthorized:true}:undefined;
  const password=c.passwordEnv?require('../ops/studio-secrets').get(c.passwordEnv):'';
  const common={host:c.host,port:c.port,database:c.database,user:c.user,password,ssl};
  const conn=pg?new (require('pg').Client)({...common,connectionTimeoutMillis:6000,query_timeout:20000}):await require('mysql2/promise').createConnection({...common,connectTimeout:6000,supportBigNumbers:true,bigNumberStrings:true,multipleStatements:false});
  if(pg)await conn.connect();
  const qid=v=>(pg?'"':'\x60')+ident(v)+(pg?'"':'\x60');
  const query=async(sql,params=[])=>{let i=0;if(pg)return(await conn.query(sql.replace(/\?/g,()=>'$'+(++i)),params)).rows;return(await conn.query({sql,timeout:20000},params))[0];};
  const schema=pg?(c.schema||'public'):c.database;
  return {pg,qid,schema,table:n=>qid(schema)+'.'+qid(n),query,end:()=>conn.end()};
}
async function capture(d,c,table){
  const columns=await d.query('SELECT column_name AS n,data_type AS t,is_nullable AS z FROM information_schema.columns WHERE table_schema=? AND table_name=? ORDER BY ordinal_position',[d.schema,table]);
  if(!columns.length)throw Error('등록된 원본 표를 찾지 못했습니다.');
  const pk=await d.query("SELECT k.column_name AS n FROM information_schema.table_constraints t JOIN information_schema.key_column_usage k ON k.constraint_name=t.constraint_name AND k.table_schema=t.table_schema AND k.table_name=t.table_name WHERE t.constraint_type='PRIMARY KEY' AND t.table_schema=? AND t.table_name=? ORDER BY k.ordinal_position",[d.schema,table]);
  if(!pk.length)throw Error('기본 키가 있는 표를 선택하세요.');
  const cols=columns.map(x=>({name:ident(x.n),kind:logicalType(x.t),nullable:x.z==='YES'})),key=pk.map(c=>c.n);
  const expr=cols.map(x=>'CAST('+d.qid(x.name)+' AS '+(d.pg?'TEXT':'CHAR')+') AS '+d.qid(x.name)).join(',');
  const values=await d.query('SELECT '+expr+' FROM '+d.table(table)+' LIMIT '+(maxRows+1));
  if(values.length>maxRows)throw Error('표 스냅샷 행 한도 초과');
  const rows=Object.create(null);let size=0;
  for(const input of values){const row=Object.create(null);for(const c of cols)row[c.name]=scalar(c.kind,input[c.name]);const k=rowKey(key,row);if(Object.hasOwn(rows,k))throw Error('중복된 기본 키');rows[k]=row;size+=Buffer.byteLength(JSON.stringify(row));if(size>maxBytes)throw Error('표 스냅샷 크기 한도 초과');}
  const sorted=Object.create(null);for(const k of Object.keys(rows).sort())sorted[k]=rows[k];
  return {format:'work-table-v1',source:{engine:c.engine,connection:c.id,table},columns:cols,key,rows:sorted};
}
function diff(a,b){const out=[];let total=0;
  for(const k of new Set([...Object.keys(a.rows),...Object.keys(b.rows)])){const x=prop(a.rows,k),y=prop(b.rows,k);if(!equal(x,y)){total++;if(out.length<200)out.push({key:JSON.parse(k),before:x??null,after:y??null});}}
  return {total,rows:out,definitionChanged:!equal(structure(a),structure(b))};
}
async function handle(s,t,a,writer=null,guard=null){
  const pool=connections(s,t.p);
  if(a.op==='table-sources')return Object.values(pool).map(c=>({id:c.id,engine:c.engine,tables:c.tables,canPublish:c.allowPublish===true}));
  const file=T.rel(a.path);if(!file.endsWith('.table.json'))throw Error('표 스냅샷 파일명은 .table.json으로 끝나야 합니다.');
  const tag=T.own(s.rev(t.p,t.tip).tree.files,file),snap=tag?JSON.parse(s.v.object(tag).toString('utf8')):null;
  if(snap)validate(snap);
  function save(snapshot,onSave){
    const bytes=validate(snapshot);
    if(writer)return writer(bytes,onSave);
    return s.v.tx(()=>{const cur=s.task(t.p,t.id);s.runtime.assertClean(cur);const result=s.write(cur,{expected:a.expected,path:file},null,bytes);if(onSave)onSave(result.tip);return result;});
  }
  if(a.op==='table-diff'){const old=T.own(s.rev(t.p,t.base).tree.files,file);if(!snap)throw Error('표가 없습니다.');
    return diff(old?JSON.parse(s.v.object(old).toString('utf8')):{...snap,rows:{}},snap);}
  if(a.op==='table-row'){
    if(!snap)throw Error('먼저 표를 가져오세요.');
    const row=a.row;if(!row||Array.isArray(row)||typeof row!=='object')throw Error('행을 JSON 객체로 입력하세요.');
    for(const n of snap.key)if(!Object.hasOwn(row,n)||row[n]===null)throw Error('기본 키를 입력하세요.');
    const key=rowKey(snap.key,row);
    if(a.remove){if(!Object.hasOwn(snap.rows,key))throw Error('삭제할 행이 없습니다.');delete snap.rows[key];}
    else snap.rows[key]=row;return save(snap);
  }
  const c=prop(pool,a.connection||snap?.source?.connection);
  if(!c)throw Error('프로젝트에 등록한 DB 연결을 선택하세요.');
  if(a.op==='table-capture'){
    const table=ident(a.table);
    const owned=s.db.prepare('SELECT file,revision FROM studio_native_exports WHERE p=? AND task=? AND connection=? AND name=?').get(t.p,t.id,c.id,table);
    if(owned&&owned.file!==file)throw Error('내보낸 표는 원래 분기 파일에만 다시 가져올 수 있습니다.');
    if(!c.tables.includes(table)&&!owned)throw Error('등록되지 않은 원본 표입니다.');
    const d=await driver(c);try{
      await d.query(d.pg?'BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY':'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      if(!d.pg)await d.query('START TRANSACTION');
      const source=await capture(d,c,table);await d.query('COMMIT');
      if(owned){const origin=T.own(s.rev(t.p,owned.revision).tree.files,file);if(!origin)throw Error('원본 표 기록이 없습니다.');source.source=JSON.parse(s.v.object(origin).toString('utf8')).source;}
      const observed=validate(source);let updated=source;
      if(snap){
        if(!equal(snap.source,source.source))throw Error('이 파일은 다른 원본 표에 연결되어 있습니다. 새 파일 경로를 선택하세요.');
        let baseline=null;
        const todo=[t.tip],seen=new Set();
        const find=s.db.prepare('SELECT hash FROM studio_native_reads WHERE p=? AND rev=? AND file=? AND connection=? AND name=?');
        while(todo.length&&!baseline){const id=todo.pop();if(!id||seen.has(id))continue;seen.add(id);baseline=find.get(t.p,id,file,c.id,table)?.hash;if(!baseline){const r=s.rev(t.p,id);todo.push(r.other,r.parent);}}
        if(!baseline && owned)baseline=T.own(s.rev(t.p,owned.revision).tree.files,file);
        if(baseline)updated=JSON.parse(merge(s.v.object(baseline),validate(snap),observed));
        else if(!equal(snap,source))throw Error('이 버전에는 원본 대조 기록이 없습니다. 별도 파일로 가져와 비교하세요.');
      }
      const result=save(updated,rev=>s.db.prepare('INSERT OR REPLACE INTO studio_native_reads VALUES(?,?,?,?,?,?)').run(t.p,rev,file,c.id,table,s.v.put(observed)));
      return {...result,rows:Object.keys(updated.rows).length};
    }finally{await d.end();}
  }
  if(a.op!=='table-publish'||!snap||c.allowPublish!==true)throw Error('별도 표 생성이 허용되지 않은 연결입니다.');
  function publishable(){const current=s.task(t.p,t.id);if(current.state!=='open')throw Error('종료된 작업입니다.');s.fresh(current,a.expected);if(guard)guard();}
  publishable();
  const name='wv_'+crypto.randomUUID().replaceAll('-','').slice(0,24),d=await driver(c);
  // Use a new name on every publish. No command rewrites an existing source table.
  let created=false;try{
    const type=c=>c.kind==='integer'?'BIGINT':c.kind==='decimal'?(d.pg?'NUMERIC':'DECIMAL(65,30)'):c.kind==='boolean'?'BOOLEAN':snap.key.includes(c.name)?'VARCHAR(191)':'TEXT';
    const defs=snap.columns.map(c=>d.qid(c.name)+' '+type(c)+(c.nullable?'':' NOT NULL'));
    defs.push('PRIMARY KEY ('+snap.key.map(d.qid).join(',')+')');
    publishable();if(d.pg)await d.query('BEGIN');
    await d.query('CREATE TABLE '+d.table(name)+' ('+defs.join(',')+')');created=true;
    if(!d.pg)await d.query('START TRANSACTION');
    const cols=snap.columns.map(c=>c.name),items=Object.values(snap.rows);
    for(let i=0;i<items.length;i+=80){const batch=items.slice(i,i+80);const sql='INSERT INTO '+d.table(name)+' ('+cols.map(d.qid).join(',')+') VALUES '+batch.map(()=>'('+cols.map(()=>'?').join(',')+')').join(',');
      await d.query(sql,batch.flatMap(r=>cols.map(k=>r[k])));}
    const readback=await capture(d,c,name);
    if(!sameValues(snap,readback))throw Error('대상 DB가 값 또는 기본 키를 달리 표현하여 게시를 취소합니다.');
    publishable();await d.query('COMMIT');publishable();
    s.db.prepare('INSERT INTO studio_native_exports VALUES(?,?,?,?,?,?,?)').run(t.p,t.id,c.id,name,t.tip,file,new Date().toISOString());
    return {table:name,connection:c.id,revision:t.tip,rows:items.length};
  }catch(e){try{await d.query('ROLLBACK');if(created)await d.query('DROP TABLE '+d.table(name));}catch{}throw e;}finally{await d.end();}
}
function sameValues(left,right){
  const fields=left.columns;const normalize=(value,kind)=>{if(kind!=='decimal'||value==null)return value;const n=String(value).split('.');const fraction=(n[1]||'').replace(/0+$/,'');return n[0]+(fraction?'.'+fraction:'');};
  const digest=t=>Object.values(t.rows).map(row=>JSON.stringify(fields.map(f=>normalize(row[f.name],f.kind)))).sort();
  return equal(digest(left),digest(right))&&equal(left.key,right.key);
}
module.exports={handle,merge,validate,sameValues};