'use strict';
const fs=require('node:fs'),crypto=require('node:crypto'),zlib=require('node:zlib');
const hash=b=>crypto.createHash('sha256').update(b).digest('hex');
const chunkMin=64*1024,chunkMax=512*1024,small=256*1024;
// Deterministic gear hash: content boundaries resynchronize after an insertion.
const gear=Uint32Array.from({length:256},(_,i)=>crypto.createHash('sha256').update('work-v1:'+i).digest().readUInt32LE(0));
function initObjects(db){
  db.exec('CREATE TABLE IF NOT EXISTS object_parts(hash TEXT PRIMARY KEY, size INTEGER NOT NULL, parts TEXT NOT NULL); CREATE TABLE IF NOT EXISTS content_chunks(hash TEXT PRIMARY KEY, size INTEGER NOT NULL, body BLOB NOT NULL);');
}
function saveParts(db, blocks){
  const sum=crypto.createHash('sha256'),chunk=Buffer.allocUnsafe(chunkMax),ids=[];
  const write=db.prepare('INSERT OR IGNORE INTO content_chunks VALUES (?,?,?)');
  const known=db.prepare('SELECT 1 FROM content_chunks WHERE hash=?');
  let roll=0,used=0,size=0;
  function flush(){
    const bytes=chunk.subarray(0,used),id=hash(bytes);
    if(!known.get(id))write.run(id,used,zlib.deflateRawSync(bytes,{level:1}));
    ids.push(id);used=0;roll=0;
  }
  for(const b of blocks){
    sum.update(b);size+=b.length;
    for(let i=0;i<b.length;i++){
      const byte=b[i];chunk[used++]=byte;roll=((roll<<1)+gear[byte])>>>0;
      if(used>=chunkMax || (used>=chunkMin && (roll & 0x1ffff)===0))flush();
    }
  }
  if(used)flush();
  const id=sum.digest('hex');
  db.prepare('INSERT OR IGNORE INTO object_parts VALUES (?,?,?)').run(id,size,JSON.stringify(ids));
  return id;
}
function put(db,buffer){
  if(buffer.length>small)return saveParts(db,[buffer]);
  const key=hash(buffer);db.prepare('INSERT OR IGNORE INTO objects VALUES (?,?)').run(key,buffer);return key;
}
function* fileBlocks(fd){
  const buf=Buffer.allocUnsafe(chunkMax);let n;
  while((n=fs.readSync(fd,buf,0,buf.length,null))>0)yield buf.subarray(0,n);
}
function putFile(db,file,size){
  if(size<=small)return put(db,fs.readFileSync(file));
  const fd=fs.openSync(file,'r');
  try{return saveParts(db,fileBlocks(fd));}finally{fs.closeSync(fd);}
}
function sizeOf(db,key){
  const r=db.prepare('SELECT size FROM object_parts WHERE hash=? UNION ALL SELECT length(body) FROM objects WHERE hash=? LIMIT 1').get(key,key);
  if(!r)throw Error('저장 객체를 찾을 수 없습니다.');return r.size;
}
function* blocks(db,key){
  const rec=db.prepare('SELECT size,parts FROM object_parts WHERE hash=?').get(key);
  if(!rec){
    const row=db.prepare('SELECT body FROM objects WHERE hash=?').get(key);
    if(!row || hash(row.body)!==key)throw Error('파일 무결성 검사 실패');
    yield Buffer.from(row.body);return;
  }
  const q=db.prepare('SELECT size,body FROM content_chunks WHERE hash=?');
  const sum=crypto.createHash('sha256');let size=0;
  for(const id of JSON.parse(rec.parts)){
    const row=q.get(id);if(!row)throw Error('누락된 파일 조각');
    const bytes=zlib.inflateRawSync(row.body,{maxOutputLength:chunkMax});
    if(bytes.length!==row.size || hash(bytes)!==id)throw Error('파일 조각 무결성 검사 실패');
    sum.update(bytes);size+=bytes.length;yield bytes;
  }
  if(size!==rec.size || sum.digest('hex')!==key)throw Error('파일 무결성 검사 실패');
}
function read(db,key){return Buffer.concat([...blocks(db,key)]);}
function restore(db,key,dest){const fd=fs.openSync(dest,'wx');try{for(const bytes of blocks(db,key)){let n=0;while(n<bytes.length)n+=fs.writeSync(fd,bytes,n,bytes.length-n,null);}}finally{fs.closeSync(fd);}}
module.exports={initObjects,put,putFile,sizeOf,blocks,read,restore};
