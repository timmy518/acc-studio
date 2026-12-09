'use strict';
const {execFile}=require('node:child_process'),{constants:C}=require('node:sqlite');
const {database,json}=require('../core/studio-merge');
const appRoot = require('node:path').resolve(__dirname, '..', '..', '..');
const {quietEnv}=require('../ops/studio-gate');
function execute(input) {
  if(typeof input.sql!=='string' || !input.sql.trim() || input.sql.length>65536)throw Error('SQL 한 문장을 입력하세요.');
  const db=database(input.data?Buffer.from(input.data,'base64'):null);
  try{
    db.exec('PRAGMA temp_store=MEMORY; PRAGMA max_page_count=8192');
    const read=new Set([C.SQLITE_SELECT,C.SQLITE_READ,C.SQLITE_RECURSIVE,C.SQLITE_FUNCTION]);
    const write=new Set([C.SQLITE_UPDATE,C.SQLITE_INSERT,C.SQLITE_DELETE,C.SQLITE_CREATE_TABLE,C.SQLITE_ALTER_TABLE,C.SQLITE_CREATE_INDEX,C.SQLITE_DROP_INDEX,C.SQLITE_DROP_TABLE,C.SQLITE_CREATE_VIEW,C.SQLITE_DROP_VIEW]);
    let changed=false;
    const sqlFuncs=new Set('abs avg char coalesce count date datetime glob group_concat hex ifnull instr json json_array json_extract json_object julianday length like lower ltrim max min nullif printf replace round rtrim strftime substr sum time total trim typeof unicode upper zeroblob'.split(' '));
    db.setAuthorizer((action,a,b,schema)=>{
      if(schema && schema!=='main')return C.SQLITE_DENY;
      if(action===C.SQLITE_FUNCTION && !sqlFuncs.has(String(b||a).toLowerCase()))return C.SQLITE_DENY;
      if(read.has(action))return C.SQLITE_OK;
      if(!input.readonly && write.has(action)){changed=true;return C.SQLITE_OK;}
      return C.SQLITE_DENY;
    });
    const stmt=db.prepare(input.sql);
    if(input.sql.slice(stmt.sourceSQL.length).trim())throw Error('한 번에 SQL 한 문장만 실행하세요.');
    stmt.setReadBigInts(true);const rows=[];let truncated=false;
    for(const row of stmt.iterate()){if(rows.length<200)rows.push(row);else{truncated=true;if(!changed)break;}}
    db.setAuthorizer(null);
    return {rows:JSON.parse(json(rows)),truncated,changed,data:changed?Buffer.from(db.serialize()).toString('base64'):undefined};
  }finally{db.close();}
}
function sql(data,statement,readonly=false){
  if(data && data.length>32*1024*1024)throw Error('대화형 SQL은 32 MiB 이하 파일을 지원합니다.');
  return new Promise((resolve,reject)=>{
    const child=execFile(process.execPath,['--permission','--allow-fs-read='+appRoot,__filename,'--worker'],{cwd:appRoot,windowsHide:true,encoding:'utf8',env:quietEnv(),timeout:5000,maxBuffer:64*1024*1024},(e,out)=>{
      if(e)return reject(Error('SQL 실행 프로세스가 중단됐습니다.'));
      try{const r=JSON.parse(out);if(r.error)throw Error(r.error);resolve(r);}catch(err){reject(err);}
    });
    child.stdin.on('error',()=>{});child.stdin.end(JSON.stringify({sql:statement,readonly,data:data?.toString('base64')}));
  });
}
if(require.main===module){
  try{const r=execute(JSON.parse(require('node:fs').readFileSync(0,'utf8')));process.stdout.write(JSON.stringify(r));}
  catch(e){process.stdout.write(JSON.stringify({error:e.message}));}
}
module.exports={sql};
