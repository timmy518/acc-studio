'use strict';
// The coordinator reads DB credentials once. Child CLIs only receive the remaining environment.
const secrets=new Map(),prefix=/^WORK_DB_SECRET_[A-Z0-9_]+$/;
function capture(){
  for(const name of Object.keys(process.env)){
    const key=name.toUpperCase();if(!prefix.test(key))continue;
    secrets.set(key,process.env[name]);delete process.env[name];
  }
}
function get(name){
  if(!prefix.test(name)||!secrets.has(name))throw Error('서버 시작 환경에 WORK_DB_SECRET_ 접두사의 DB 암호를 설정하세요.');
  return secrets.get(name);
}
module.exports={capture,get};