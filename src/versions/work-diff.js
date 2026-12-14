'use strict';
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');
const {utf8} = require('./version-inputs');
const objects = require('../studio/core/studio-objects');
const run = promisify(execFile);
// Files up to this size show their change history (line diff and both sides); larger ones are listed as 'large'.
// WORK_DIFF_MAX_BYTES overrides it.
const previewLimit = Number(process.env.WORK_DIFF_MAX_BYTES) || 16 * 1024 * 1024;
const pageSize = 24;

function changedFiles(beforeFiles, afterFiles) {
  const changes = [];
  for (const file of [...new Set([...Object.keys(beforeFiles), ...Object.keys(afterFiles)])].sort()) {
    const before = Object.hasOwn(beforeFiles,file) ? beforeFiles[file] : null;
    const after = Object.hasOwn(afterFiles,file) ? afterFiles[file] : null;
    if (before !== after) changes.push({file,change:!before?'added':!after?'deleted':'modified',before,after});
  }
  return changes;
}

function checkpoints(db, version, base, review) {
  if (base !== 'start' && base !== 'parent') throw Error('비교 기준을 확인하세요.');
  const row = db.prepare("SELECT project,parent,json_extract(initial,'$.base') initialSnap,json_extract(final,'$.after') finalSnap, CASE WHEN coalesce(json_extract(initial,'$.attribution'),json_extract(final,'$.attribution'))>=2 THEN json_extract(final,'$.changes') END owned FROM runs WHERE id=?").get(version);
  if (!row) throw Error('작업 버전을 찾을 수 없습니다.');
  if (!row.finalSnap) throw Error('이 작업의 종료 시점 파일을 저장하지 못했습니다.');
  let first = row.initialSnap;
  if (base === 'parent') {
    const parent = db.prepare("SELECT json_extract(final,'$.after') snap FROM runs WHERE id=? AND project=?").get(row.parent,row.project);
    if (!parent?.snap) throw Error('부모 작업의 종료 시점 파일을 저장하지 못했습니다.');
    first = parent.snap;
  }
  if (!first) throw Error('비교할 파일 기록이 없습니다.');
  // Whole snapshots remain available for restoration and explicit parent comparisons.
  const owned = base === 'start' && row.owned ? new Set((review?.changes || JSON.parse(row.owned)).map(c => c.file)) : null;
  return [JSON.parse(first),JSON.parse(row.finalSnap),owned];
}

function wasSkipped(paths, file) {
  for (let p=file; p; ) {
    if (paths.has(p)) return true;
    const slash=p.lastIndexOf('/');
    if (slash<0) break;
    p=p.slice(0,slash);
  }
  return false;
}

function readSide(query, key, skipped) {
  if (skipped) return {format:'skipped'};
  if (!key) return {format:'absent'};
  const row=query.get(previewLimit,key);
  if (!row) throw Error('체크포인트 파일 데이터를 찾지 못했습니다.');
  const meta={bytes:row.bytes,sha256:key};
  if (row.bytes>previewLimit) return {...meta,format:'large'};
  const data=row.body!=null?Buffer.from(row.body):query.read(key); // objects over 256 KB are stored in parts: read them whole
  if (utf8(data)===null) return {...meta,format:'binary'};
  const text=data.toString('utf8');
  const lf=text.split('\n').length-1, crlf=text.split('\r\n').length-1;
  const eol=lf?(crlf===lf?'CRLF':crlf?'혼합':'LF'):text.includes('\r')?'CR':null;
  return {...meta,format:'text',data,eol,bom:text.startsWith('\uFEFF')};
}

function publicSide(side, source) {
  const {data,...meta}=side;
  if (source && data) meta.text=data.toString('utf8');
  return meta;
}

function splitLines(side) {
  if (side.format !== 'text' || !side.data || side.data.length === 0) return [];
  const text = side.data.toString('utf8');
  const hasEndNl = text.endsWith('\n');
  const parts = text.split('\n');
  if (hasEndNl) parts.pop();
  return parts.map((raw, i) => ({ raw, nl: i < parts.length - 1 ? true : hasEndNl }));
}

function myersOps(a, b) {
  const n = a.length, m = b.length;
  if (!n && !m) return [];
  if (!n) return b.map(item => ({ op: '+', item }));
  if (!m) return a.map(item => ({ op: '-', item }));
  const eq = (i, j) => a[i].raw === b[j].raw && a[i].nl === b[j].nl;
  const maxD = Math.min(n + m, 4096);
  const offset = maxD;
  let v = new Int32Array(2 * maxD + 1);
  const trace = [];
  for (let d = 0; d <= maxD; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = (k === -d || (k !== d && v[k - 1 + offset] < v[k + 1 + offset]))
        ? v[k + 1 + offset]
        : v[k - 1 + offset] + 1;
      let y = x - k;
      while (x < n && y < m && eq(x, y)) { x++; y++; }
      v[k + offset] = x;
      if (x >= n && y >= m) {
        const ops = [];
        let cx = n, cy = m;
        for (let step = d; step > 0; step--) {
          const prev = trace[step];
          const ck = cx - cy;
          const prevK = (ck === -step || (ck !== step && prev[ck - 1 + offset] < prev[ck + 1 + offset])) ? ck + 1 : ck - 1;
          const prevX = prev[prevK + offset], prevY = prevX - prevK;
          while (cx > prevX && cy > prevY) { cx--; cy--; ops.push({ op: ' ', item: a[cx] }); }
          if (cx === prevX) { cy--; ops.push({ op: '+', item: b[cy] }); }
          else { cx--; ops.push({ op: '-', item: a[cx] }); }
        }
        while (cx > 0 && cy > 0) { cx--; cy--; ops.push({ op: ' ', item: a[cx] }); }
        ops.reverse();
        return ops;
      }
    }
  }
  return [...a.map(item => ({ op: '-', item })), ...b.map(item => ({ op: '+', item }))];
}

function formatRange(start, count) {
  if (count === 0) return `${start},0`;
  if (count === 1) return `${start}`;
  return `${start},${count}`;
}

function jsDiffFile(file) {
  const ops = myersOps(splitLines(file.before), splitLines(file.after));
  let added = 0, removed = 0;
  for (const o of ops) { if (o.op === '+') added++; else if (o.op === '-') removed++; }
  const ctx = 3;
  const hunks = [];
  let i = 0;
  while (i < ops.length) {
    if (ops[i].op === ' ') { i++; continue; }
    let start = Math.max(0, i - ctx);
    let end = i;
    let tail = 0;
    while (end < ops.length) {
      if (ops[end].op !== ' ') { tail = 0; end++; }
      else {
        tail++;
        end++;
        if (tail > ctx * 2) { end -= tail - ctx; break; }
      }
    }
    if (end === ops.length && tail > ctx) end -= tail - ctx;
    hunks.push([start, end]);
    i = end;
  }
  if (!hunks.length) return { added, removed, patch: '' };
  // Compute 1-based line offsets for each op index
  const aPos = new Int32Array(ops.length + 1);
  const bPos = new Int32Array(ops.length + 1);
  for (let idx = 0; idx < ops.length; idx++) {
    aPos[idx + 1] = aPos[idx] + (ops[idx].op !== '+' ? 1 : 0);
    bPos[idx + 1] = bPos[idx] + (ops[idx].op !== '-' ? 1 : 0);
  }
  let out = '';
  for (const [s, e] of hunks) {
    const aCount = aPos[e] - aPos[s], bCount = bPos[e] - bPos[s];
    const aStart = aCount === 0 ? aPos[s] : aPos[s] + 1;
    const bStart = bCount === 0 ? bPos[s] : bPos[s] + 1;
    out += `@@ -${formatRange(aStart, aCount)} +${formatRange(bStart, bCount)} @@\n`;
    for (let k = s; k < e; k++) {
      const { op, item } = ops[k];
      out += op + item.raw + '\n';
      if (!item.nl) out += '\\ No newline at end of file\n';
    }
  }
  return { added, removed, patch: out };
}

function jsDiffStats(files) {
  for (const f of files) {
    const r = jsDiffFile(f);
    f.added = r.added;
    f.removed = r.removed;
  }
}

// Git sees only generated names and saved bytes. It never opens a project working tree.
// When the git binary is not installed, pure-JS Myers unified diff computes exact stats and hunks from SQLite snapshots.
async function gitDiff(files, stats) {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'agentchat-diff-'));
  try {
    await fs.mkdir(path.join(dir,'before'));
    await fs.mkdir(path.join(dir,'after'));
    for (const [i,file] of files.entries()) {
      for (const side of ['before','after']) {
        if (file[side].format==='text') await fs.writeFile(path.join(dir,side,String(i)),file[side].data);
      }
    }
    const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^GIT_/i.test(k)));
    Object.assign(env,{GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',GIT_ATTR_NOSYSTEM:'1',GIT_CEILING_DIRECTORIES:os.tmpdir(),LC_ALL:'C'});
    const args=['--no-pager','-c','core.autocrlf=false','-c','core.attributesFile=/dev/null','diff','--no-index','--no-renames','--no-color','--no-ext-diff','--no-textconv','--text',
      ...(stats?['--numstat','-z']:['--unified=3']),'--','before','after'];
    try {
      return (await run('git',args,{cwd:dir,env,encoding:'utf8',windowsHide:true,timeout:60000,maxBuffer:Math.max(4*1024*1024,previewLimit*4)})).stdout;
    } catch (e) {
      if (e.code===1 && !e.killed) return e.stdout;
      const err = Error(e.code==='ENOENT'?'Git 실행 파일을 찾을 수 없습니다.':'Git에서 줄 차이를 계산하지 못했습니다.');
      err.code = e.code;
      throw err;
    }
  } finally {
    await fs.rm(dir,{recursive:true,force:true});
  }
}

function lineCounts(output, files) {
  const fields=output.split('\0');
  for (let i=0;i<fields.length-1;) {
    const match=/^(\d+)\t(\d+)\t$/.exec(fields[i++]);
    const before=fields[i++], after=fields[i++];
    const name=/^(?:before|after)\/(\d+)$/.exec(before==='/dev/null'?after:before);
    if (!match || !name || !files[Number(name[1])]) throw Error('Git 줄 통계를 읽지 못했습니다.');
    const f=files[Number(name[1])];
    f.added=Number(match[1]);f.removed=Number(match[2]);
  }
  if (files.some(f=>f.added==null)) throw Error('일부 파일의 줄 통계를 확인하지 못했습니다.');
}

function reportedEditors(db, version, changes) {
  const editors=new Map(changes.map(({file})=>[file,[]]));
  const reports=db.prepare(`SELECT DISTINCT json_extract(body,'$.file') file,json_extract(body,'$.agent') agent,
    json_extract(body,'$.windows') windows FROM events WHERE run=? AND type='file.edited' ORDER BY agent`).all(version);
  const folded=new Map();
  if(reports.some(r=>r.windows)){
    for(const name of editors.keys()){
      const key=name.toLowerCase();
      folded.set(key,folded.has(key)?null:name);
    }
  }
  for(const {file,agent,windows} of reports){
    if(typeof file!=='string' || !agent)continue;
    const list=editors.get(file) || (windows && editors.get(folded.get(file.toLowerCase())));
    if(list && !list.includes(agent))list.push(agent);
  }
  return editors;
}

async function workDiff(db, version, params, pair=null, options=null) {
  const view=params.get('view')||'list';
  if (!['list','patch','source'].includes(view)) throw Error('비교 형식을 확인하세요.');
  const [left,right,owned]=pair||checkpoints(db,version,params.get('base')||'start',options?.review);
  const skippedBefore=new Set(left.skipped||[]), skippedAfter=new Set(right.skipped||[]);
  const changes=changedFiles(left.files,right.files).filter(c => !owned || owned.has(c.file));
  const legacy=db.prepare('SELECT length(body) bytes, CASE WHEN length(body)<=? THEN body END body FROM objects WHERE hash=?');
  const parts=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='object_parts'").get()?db.prepare('SELECT size bytes,NULL body FROM object_parts WHERE hash=?'):null;
  const query={get:(limit,key)=>legacy.get(limit,key)||parts?.get(key),read:key=>objects.read(db,key)};
  function load(change) {
    const before=readSide(query,change.before,!change.before && wasSkipped(skippedBefore,change.file));
    const after=readSide(query,change.after,!change.after && wasSkipped(skippedAfter,change.file));
    const reason=['skipped','large','binary'].find(k=>before.format===k || after.format===k) || null;
    return {file:change.file,change:reason==='skipped'?'unknown':change.change,before,after,reason};
  }
  if (view==='list') {
    const offset=Number(params.get('offset')||0);
    if (!Number.isSafeInteger(offset) || offset<0) throw Error('파일 목록 위치를 확인하세요.');
    const editor=params.get('editor')||'';
    const byFile=version && !pair && (params.get('base')||'start')==='start' ? reportedEditors(db,version,changes) : null;
    if(editor && !byFile)throw Error('편집 모델은 이 작업의 시작·종료 비교에서 선택하세요.');
    const editorCounts=Object.create(null);
    if(byFile)for(const names of byFile.values()){
      for(const name of names.length?names:['unreported'])editorCounts[name]=(editorCounts[name]||0)+1;
    }
    const matching=editor ? changes.filter(({file})=>{
      const names=byFile.get(file);
      return editor==='unreported' ? names.length===0 : names.includes(editor);
    }) : changes;
    const files=matching.slice(offset,offset+pageSize).map(load);
    const textFiles=files.filter(f=>!f.reason);
    let warning=null;
    if (textFiles.length) {
      if (options?.engine === 'js') {
        jsDiffStats(textFiles);
      } else {
        try { lineCounts(await gitDiff(textFiles,true),textFiles); }
        catch(e) {
          if (e.code === 'ENOENT') jsDiffStats(textFiles);
          else warning=e.message;
        }
      }
    }
    return {total:matching.length,offset,pageSize,partial:!!(skippedBefore.size || skippedAfter.size),warning,
      ...(byFile?{editorCounts}:{}),
      files:files.map(({file,change,reason,added,removed})=>({file,change,reason,added:added??null,removed:removed??null,
        ...(byFile?{editors:byFile.get(file)}:{})}))};
  }
  const selected=changes.find(c=>c.file===params.get('path'));
  if (!selected) throw Error('두 시점 사이 변경 목록에 없는 파일입니다.');
  const file=load(selected);
  const source=view==='source';
  const result={file:file.file,change:file.change,reason:file.reason,before:publicSide(file.before,source),after:publicSide(file.after,source)};
  if (!source && !file.reason) {
    if (options?.engine === 'js') {
      result.patch = jsDiffFile(file).patch;
    } else {
      try {
        const output=await gitDiff([file],false);
        const first=output.search(/^@@ /m);
        if(first<0 && (file.before.bytes || file.after.bytes)) throw Error('저장된 텍스트의 변경 줄을 읽지 못했습니다.');
        result.patch=first<0?'':output.slice(first);
      } catch (e) {
        if (e.code === 'ENOENT') result.patch = jsDiffFile(file).patch;
        else throw e;
      }
    }
  }
  return result;
}
module.exports={changedFiles,workDiff,jsDiffFile};
