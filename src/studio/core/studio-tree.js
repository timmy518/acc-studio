'use strict';
const path=require('node:path'),fs=require('node:fs'),crypto=require('node:crypto');
const objects=require('./studio-objects');
const {sensitive}=require('../../versions/version-inputs');
const {mergeFile,declarations}=require('./studio-merge');
const {extractSymbols}=require('./studio-symbols');
const digest=b=>crypto.createHash('sha256').update(b).digest('hex');
const deny=new Set(['.git','.ssh','.aws','.gnupg','node_modules','__pycache__','.venv']);
function rel(value){
  if(typeof value!=='string' || value.length>1600 || !value || value.split('/').some(p=>
    !p || p==='.' || p==='..' || deny.has(p.toLowerCase()) || sensitive(p) || /[\x00-\x1f\\:<>|?*"]|[ .]$/.test(p) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p)))throw Error('허용하지 않는 프로젝트 상대 경로입니다.');
  return value;
}
const own=(o,k)=>Object.hasOwn(o,k)?o[k]:null;
function valid(tree){
  const seen=new Map();
  for(const name of Object.keys(tree)){
    rel(name);const parts=name.split('/');let prefix='';
    for(let j=0;j<parts.length;j++){
      prefix+=(j?'/':'')+parts[j];
      const k=prefix.toLowerCase(),type=j===parts.length-1?'file':'dir',v=seen.get(k);
      if(v && (v.path!==prefix || type!==v.type))throw Error('경로 이름 또는 파일·폴더가 충돌합니다 · '+name);
      seen.set(k,{path:prefix,type});
    }
  }
}
function matchGlobPrefix(pattern, name) {
  const p = String(pattern || '').replace(/\*+$/, '');
  if (!p) return false;
  return name === p || name.startsWith(p.endsWith('/') ? p : p + '/');
}
function contextAccess(actor,name,write,rolePolicy=null){
  rel(name);
  if(!actor)return;
  if(rolePolicy && typeof rolePolicy === 'object'){
    const allowList = write ? (rolePolicy.write || []) : [...(rolePolicy.read || []), ...(rolePolicy.write || [])];
    if(allowList.some(p => matchGlobPrefix(p, name))) return;
    const role = rolePolicy.role;
    if(role){
      if(name.startsWith('private/'+role+'/'))return;
      if(name.startsWith('shared/') && (!write || name.startsWith('shared/'+role+'/')))return;
    }
  }
  if(name.startsWith('private/'+actor+'/'))return;
  if(name.startsWith('shared/') && (!write || name.startsWith('shared/'+actor+'/')))return;
  throw Error('이 역할에 허용되지 않은 맥락 경로입니다.');
}
function materialize(v,tree,folder){
  valid(tree);for(const [name,hash] of Object.entries(tree)){
    const dest=path.join(folder,...name.split('/'));fs.mkdirSync(path.dirname(dest),{recursive:true});objects.restore(v.db,hash,dest);
  }
}
// Incremental zero-copy sync for an existing checkout directory: only rewrites files whose hash changed
// and removes deleted files, avoiding full-repo disk copies on branch/revision switches.
function syncMaterialize(v,prevTree,nextTree,folder){
  valid(nextTree);
  for(const name of Object.keys(prevTree||{})){
    if(!own(nextTree,name)){
      const dest=path.join(folder,...name.split('/'));
      try{if(fs.existsSync(dest))fs.unlinkSync(dest);}catch{/* ignore */}
    }
  }
  let written=0,skipped=0;
  for(const [name,hash] of Object.entries(nextTree)){
    const dest=path.join(folder,...name.split('/'));
    if(prevTree && own(prevTree,name)===hash && fs.existsSync(dest)){skipped++;continue;}
    fs.mkdirSync(path.dirname(dest),{recursive:true});
    if(fs.existsSync(dest))fs.unlinkSync(dest);
    objects.restore(v.db,hash,dest);
    written++;
  }
  return {written,skipped};
}
function threeWay(v,base,main,task){
  const result={files:Object.create(null),context:Object.create(null)},conflicts=[];
  for(const kind of ['files','context']){
    const b=base[kind],m=main[kind],t=task[kind];
    for(const name of new Set([...Object.keys(b),...Object.keys(m),...Object.keys(t)])){
      const a=own(b,name),h=own(m,name),x=own(t,name);
      let chosen;
      if(x===h || x===a)chosen=h;
      else if(a===h)chosen=x;
      else{
        if([a,h,x].some(k=>k && objects.sizeOf(v.db,k)>32*1024*1024)){
          conflicts.push({kind,name,base:a,main:h,task:x,reason:'대형 파일 양쪽이 바뀌었습니다.'});chosen=x;
        }else{
          const mer=mergeFile(name,...[a,h,x].map(k=>k?v.object(k):null));
          if(mer.ok)chosen=mer.data!=null?v.put(mer.data):null;
          else {conflicts.push({kind,name,base:a,main:h,task:x,reason:mer.reason,...(mer.conflictText?{conflictText:mer.conflictText}:{})});chosen=x;}
        }
      }
      if(chosen)result[kind][name]=chosen;
    }
  }
  valid(result.files);valid(result.context);return {tree:result,conflicts};
}
function touchesSymbol(v,a,b,name,filePath='a.js'){
  if(a===b)return false;
  if(!a || !b)return true;
  try{
    const sa=extractSymbols(filePath, v.object(a).toString('utf8'));
    const sb=extractSymbols(filePath, v.object(b).toString('utf8'));
    if(!sa || !sb)return true;
    return sa.get(name)!==sb.get(name);
  }catch{return true;}
}
module.exports={rel,own,valid,contextAccess,materialize,syncMaterialize,threeWay,touchesSymbol,digest};
