'use strict';
const {once}=require('node:events'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const O=require('../core/studio-objects'),T=require('../core/studio-tree');
const xml=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'})[c]);
function mount(s,t){
  s.idle(t);
  const token=crypto.randomBytes(32).toString('hex'),expires=Date.now()+8*3600000;
  s.db.prepare('DELETE FROM studio_mounts WHERE expires<?').run(Date.now());
  s.db.prepare('INSERT INTO studio_mounts VALUES(?,?,?,?)').run(T.digest(Buffer.from(token)),t.p,t.id,expires);
  return {url:'/work-mount/'+token+'/',expires};
}
async function serve(s,req,res,url){
  const end=(code,body='',headers={})=>{res.writeHead(code,{'Cache-Control':'private, no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff',...headers});res.end(body);};
  const m=/^\/work-mount\/([0-9a-f]{64})\/(.*)$/.exec(url.pathname);if(!m)return end(404);
  const pub='/work-mount/'+m[1]+'/';
  try{
    const at=()=>{const rec=s.db.prepare('SELECT * FROM studio_mounts WHERE token=? AND expires>?').get(T.digest(Buffer.from(m[1])),Date.now());
      if(!rec)return null;const t=s.task(rec.p,rec.task);return t.state==='open'?t:null;};
    const t=at();if(!t)return end(404);
    const file=decodeURIComponent(m[2]).replace(/\/$/,'');if(file)T.rel(file);
    const tree=s.rev(t.p,t.tip).tree,files=tree.files,key=T.own(files,file),prefix=file?file+'/':'';
    const isDir=!key && (!file || Object.keys(files).some(n=>n.startsWith(prefix)));
    if(req.method==='OPTIONS')return end(200,'',{DAV:'1',Allow:'OPTIONS, PROPFIND, HEAD, GET, PUT, DELETE'});
    if(req.method==='PROPFIND'){
      if(!key && !isDir)return end(404);
      if(!['0','1'].includes(req.headers.depth||'1'))return end(403);
      const items=new Map([[file,key]]);
      if(isDir && req.headers.depth!=='0')for(const n of Object.keys(files)){if(!n.startsWith(prefix))continue;const part=n.slice(prefix.length).split('/')[0];items.set(prefix+part,T.own(files,prefix+part));}
      let body='<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">';
      for(const [n,k] of items){
        const href=pub+n.split('/').map(encodeURIComponent).join('/')+(!k && n?'/':'');
        body+='<D:response><D:href>'+xml(href)+'</D:href><D:propstat><D:prop><D:displayname>'+xml(n.split('/').at(-1)||t.title)+'</D:displayname><D:resourcetype>'+(!k?'<D:collection/>':'')+'</D:resourcetype>'+(k?'<D:getcontentlength>'+O.sizeOf(s.db,k)+'</D:getcontentlength><D:getetag>"'+k+'"</D:getetag>':'')+'</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>';
      }
      return end(207,body+'</D:multistatus>',{'Content-Type':'application/xml; charset=utf-8'});
    }
    if(['GET','HEAD'].includes(req.method)){
      if(!key)return end(404);
      if(req.headers['if-none-match']==='"'+key+'"')return end(304);
      const size=O.sizeOf(s.db,key);
      const headers={'Content-Type':'application/octet-stream','Content-Disposition':'attachment',ETag:'"'+key+'"','Content-Length':size,'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff','Accept-Ranges':'bytes'};
      const range=req.headers.range;let start=0,last=size-1;
      if(range){
        const rr=/^bytes=(\d*)-(\d*)$/.exec(range);
        if(!rr||!size||!rr[1]&&!rr[2])return end(416,'',{'Content-Range':'bytes */'+size});
        start=rr[1]?Number(rr[1]):Math.max(0,size-Number(rr[2]));last=rr[1]&&rr[2]?Math.min(Number(rr[2]),size-1):size-1;
        if(!Number.isSafeInteger(start)||!Number.isSafeInteger(last)||start<0||start>last)return end(416,'',{'Content-Range':'bytes */'+size});
        headers['Content-Range']='bytes '+start+'-'+last+'/'+size;headers['Content-Length']=last-start+1;
      }
      res.writeHead(range?206:200,headers);if(req.method==='HEAD')return res.end();
      let pos=0;for(const block of O.blocks(s.db,key)){
        if(res.destroyed)return;
        if(pos+block.length>start && pos<=last){
          if(!res.write(block.subarray(Math.max(0,start-pos),Math.min(block.length,last-pos+1))))await new Promise(resolve=>{const done=()=>{res.off('drain',done);res.off('close',done);resolve();};res.once('drain',done);res.once('close',done);});
        }
        pos+=block.length;if(pos>last)break;
      }return res.end();
    }
    if(!['PUT','DELETE'].includes(req.method))return end(405);
    if(!file || isDir)return end(409);
    const check=(currentKey)=>currentKey?req.headers['if-match']==='"'+currentKey+'"':req.headers['if-none-match']==='*';
    if(!check(key))return end(req.headers['if-match']||req.headers['if-none-match']?412:428);
    let temp,fd;
    try{
      if(req.method==='PUT'){
        temp=fs.mkdtempSync(path.join(os.tmpdir(),'studio-upload-'));fd=fs.openSync(path.join(temp,'data'),'wx');let n=0;
        for await(const buf of req){n+=buf.length;if(n>512*1024*1024)throw Error('파일 한도 초과');let o=0;while(o<buf.length)o+=fs.writeSync(fd,buf,o,buf.length-o,null);}
        fs.closeSync(fd);fd=null;
      }
      const result=s.v.tx(()=>{const current=at();if(!current)throw Error('마운트가 만료됐습니다.');
        s.idle(current);s.runtime.assertClean(current);
        const old=s.rev(current.p,current.tip).tree;if(!check(T.own(old.files,file)))return null;
        const next={...old,files:Object.assign(Object.create(null),old.files)};
        if(req.method==='PUT')next.files[file]=O.putFile(s.db,path.join(temp,'data'),fs.statSync(path.join(temp,'data')).size);else delete next.files[file];
        s.assertClaims(current,old,next);const revId=s.move(current,next,'가상 작업공간 · '+file);
        try{
          s.v?.contextIndex?.recordStudioEvent({
            projectId:current.p,taskId:current.id,revId,parentRevId:current.tip,actor:'webdav',
            title:`[WebDAV ${req.method==='PUT'?'저장':'삭제'}] ${file}`,
            detail:`가상 작업공간(WebDAV)을 통한 파일 ${req.method==='PUT'?'수정·저장':'삭제'}: ${file}`,
            changedFiles:[file],extraLabels:['manual_edit','code_change']
          });
        }catch{}
        return {etag:next.files[file]};
      });
      if(!result)return end(412);return end(key?204:201,'',result.etag?{ETag:'"'+result.etag+'"'}:{});
    }finally{if(fd!=null)fs.closeSync(fd);if(temp)fs.rmSync(temp,{recursive:true,force:true});}
  }catch(e){if(res.headersSent){res.destroy();return;}return end(409,e.message,{'Content-Type':'text/plain; charset=utf-8'});}
}
module.exports={mount,serve};
