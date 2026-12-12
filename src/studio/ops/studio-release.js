'use strict';
const {randomUUID,createHash}=require('node:crypto');
const {rel}=require('../core/studio-tree');
const owners=['claude','codex','antigravity'];
const tools=['status','files','read','write','claim','context','sql','dolt','dolt-diff','dolt-merge','dolt-branches','checkpoint','history','op-log','op-undo','op-restore','jj-status','table-sources','table-capture','table-row','table-diff','table-publish','catalog-status','github-sync','search-context','get-context','pin-context','supersede-context','context-trace'];
const bounded=(s,max)=>typeof s==='string' && s.length<=max;
function allowKeys(obj,keys){
  if(!obj || typeof obj!=='object' || Array.isArray(obj) || Object.keys(obj).some(k=>!keys.includes(k)))throw Error('지원하지 않는 설정 항목이 있습니다 · '+keys.join(', '));
}
function validate(s){
  allowKeys(s,['agents','workflow','workflowGraph','roles','knowledge','ragSources','gates','budget','evaluation','rollback','routing']);
  if(s.routing!==undefined)require('../core/studio-routing').validate(s.routing);
  if(s.workflowGraph!==undefined)require('./studio-workflow').validateWorkflowGraph(s.workflowGraph);
  if(s.workflow!==undefined && !bounded(s.workflow,8000))throw Error('워크플로 형식을 확인하세요.');
  if(s.roles!==undefined){
    if(!s.roles||typeof s.roles!=='object'||Array.isArray(s.roles))throw Error('roles 형식을 확인하세요.');
    for(const [rk,rv] of Object.entries(s.roles)){
      if(!/^[a-zA-Z0-9_-]{1,40}$/.test(rk))throw Error('역할 이름을 확인하세요 · '+rk);
      allowKeys(rv,['read','write','description']);
      for(const k of ['read','write'])if(rv[k]!==undefined&&(!Array.isArray(rv[k])||rv[k].some(p=>typeof p!=='string'||!p.trim())))throw Error('역할 경로 목록을 확인하세요.');
    }
  }
  if(s.agents){allowKeys(s.agents,owners);for(const [agent,a] of Object.entries(s.agents)){
    allowKeys(a,['instruction','persona','role','model','effort','mode','tools','params']);
    if(a.instruction!==undefined && !bounded(a.instruction,8000))throw Error('에이전트 지침 한도 초과');
    if(a.persona!==undefined && !bounded(a.persona,4000))throw Error('페르소나 한도 초과');
    if(a.role!==undefined && !/^[a-zA-Z0-9_-]{1,40}$/.test(a.role))throw Error('에이전트 역할 이름을 확인하세요.');
    if(a.model!=null && !/^[a-zA-Z0-9._/-]{1,100}$/.test(a.model))throw Error('모델 이름을 확인하세요.');
    const persistent = agent === 'codex' && a.effort === 'persistent';
    if(a.effort!=null && !persistent && !/^(none|minimal|low|medium|high|xhigh|max|ultra)$/.test(a.effort))throw Error('지원하지 않는 추론 설정입니다.');
    if(a.mode!=null && !['readonly','plan','safe','auto','bypass'].includes(a.mode))throw Error('권한 설정을 확인하세요.');
    if(a.tools!==undefined && (!Array.isArray(a.tools) || a.tools.some(t=>!tools.includes(t))))throw Error('작업공간 도구 목록을 확인하세요.');
    if(a.params!==undefined && (!a.params || typeof a.params!=='object' || Array.isArray(a.params)))throw Error('params는 객체여야 합니다.');
  }}
  if(s.knowledge!==undefined && (!Array.isArray(s.knowledge) || s.knowledge.length>32 || s.knowledge.some(p=>!rel(p))))throw Error('자료 경로를 확인하세요.');
  if(s.ragSources!==undefined && (!Array.isArray(s.ragSources) || s.ragSources.length>32))throw Error('ragSources 형식을 확인하세요.');
  if(s.gates){allowKeys(s.gates,['tests','commands','commandTimeoutMs','securityScan','deny','protectedPaths','allowAutoMergeProtected','trailingWhitespace','allowNoTests','requireReview']);for(const k of ['tests','deny','protectedPaths']){
    if(s.gates[k]!==undefined && (!Array.isArray(s.gates[k]) || s.gates[k].length>200 || s.gates[k].some(p=>!rel(p))))throw Error('검증 경로를 확인하세요.');
  }if(s.gates.commands!==undefined && (!Array.isArray(s.gates.commands) || s.gates.commands.length>20))throw Error('게이트 명령 목록을 확인하세요.');
  if(s.gates.commandTimeoutMs!==undefined && (!Number.isInteger(s.gates.commandTimeoutMs)||s.gates.commandTimeoutMs<1000||s.gates.commandTimeoutMs>300000))throw Error('게이트 시간 제한을 확인하세요.');
  for(const k of ['trailingWhitespace','allowNoTests','requireReview','securityScan','allowAutoMergeProtected'])if(s.gates[k]!==undefined && typeof s.gates[k]!=='boolean')throw Error('검증 옵션은 참 또는 거짓이어야 합니다.');}
  if(s.budget!==undefined){
    allowKeys(s.budget,['maxSteps','maxAgentTurns','maxChangedFiles','maxConsecutiveSameError','maxMutationsPerTurn']);
    for(const [k,v] of Object.entries(s.budget))if(!Number.isInteger(v)||v<1||v>10000)throw Error('예산(budget) 한도 값을 확인하세요 · '+k);
  }
  if(s.evaluation!==undefined){
    if(!Array.isArray(s.evaluation) || s.evaluation.length>100)throw Error('평가 사례를 확인하세요.');
    for(const c of s.evaluation){allowKeys(c,['name','request','requestIncludes','agent','answerIncludes','answerRegex','forbiddenIncludes','pathChanged','requireGatePass']);
      const reqStr = c.request || c.requestIncludes;
      if(!reqStr || !bounded(reqStr,2000) || !(c.answerIncludes || c.answerRegex || c.forbiddenIncludes || c.pathChanged || c.requireGatePass))throw Error('요청과 기대 결과를 지정하세요.');
      if(c.answerIncludes!=null && !bounded(c.answerIncludes,1000))throw Error('기대 응답 길이 초과');
      if(c.pathChanged)rel(c.pathChanged);}
  }
  if(s.rollback){
    allowKeys(s.rollback,['minRuns','errorPercent']);
    if(!Number.isInteger(s.rollback.minRuns)||s.rollback.minRuns<1||s.rollback.minRuns>10000||!Number.isFinite(s.rollback.errorPercent)||s.rollback.errorPercent<=0||s.rollback.errorPercent>100)throw Error('카나리 복귀 기준을 확인하세요.');
  }
  return s;
}
class Releases{
  constructor(db){this.db=db;}
  channel(p){return this.db.prepare('SELECT stable,canary,percent FROM studio_channels WHERE p=?').get(p)||{stable:null,canary:null,percent:0};}
  draft(p,id){const d=this.db.prepare('SELECT * FROM studio_drafts WHERE p=? AND id=?').get(p,id);if(!d)throw Error('이 프로젝트에 없는 구성입니다.');return {...d,spec:JSON.parse(d.spec)};}
  save(p,a){
    const v=validate(a.spec);if(!bounded(a.name,120)||!a.name.trim())throw Error('구성 이름을 확인하세요.');
    if(a.parent)this.draft(p,a.parent);
    const id=randomUUID();this.db.prepare('INSERT INTO studio_drafts VALUES(?,?,?,?,?,?)').run(id,p,a.parent||null,a.name,JSON.stringify(v),new Date().toISOString());return {id};
  }
  assign(p,key,override){
    const ch=this.channel(p),bucket=createHash('sha256').update(p+'\0'+key).digest().readUInt32BE(0)/0x100000000*100;
    const id=override || (ch.canary && bucket<ch.percent?ch.canary:ch.stable);
    return {id:id||null,spec:id?this.draft(p,id).spec:{},channel:override?'draft':id && id===ch.canary?'canary':'stable',
      epoch:this.db.prepare('SELECT max(id) id FROM studio_deploys WHERE p=?').get(p).id||0};
  }
  evaluate(p,id){
    const spec=this.draft(p,id).spec;
    const runs=this.db.prepare("SELECT r.id,json_extract(r.initial,'$.request') request,r.final FROM studio_assignments a JOIN runs r ON r.id=a.run WHERE r.project=? AND a.draft=? AND r.final IS NOT NULL ORDER BY r.rowid DESC").all(p,id).map(r=>({...r,final:JSON.parse(r.final)}));
    const cases=(spec.evaluation||[]).map(c=>{
      const run=runs.find(r=>r.request.includes(c.requestIncludes)),f=run?.final;
      return {case:c,run:run?.id||null,ok:!!(f?.ok && (!c.answerIncludes || (f.answer||'').includes(c.answerIncludes)) && (!c.pathChanged || f.changes.some(x=>x.file===c.pathChanged)))};
    });
    const ok=cases.length?cases.every(c=>c.ok):!!runs[0]?.final.ok;
    const detail={ok,cases,runs:runs.length,latest:runs[0]?.id||null};
    this.db.prepare('INSERT INTO studio_evals VALUES(?,?,?,?,?,?,?)').run(randomUUID(),p,id,runs[0]?.id||null,+ok,JSON.stringify(detail),new Date().toISOString());return detail;
  }
  set(p,before,after){
    this.db.prepare('INSERT INTO studio_channels VALUES(?,?,?,?) ON CONFLICT(p) DO UPDATE SET stable=excluded.stable,canary=excluded.canary,percent=excluded.percent').run(p,after.stable,after.canary,after.percent);
    this.db.prepare('INSERT INTO studio_deploys(p,before,after,at) VALUES(?,?,?,?)').run(p,JSON.stringify(before),JSON.stringify(after),new Date().toISOString());return after;
  }
  deploy(p,a){
    const before=this.channel(p),latest=this.db.prepare('SELECT * FROM studio_deploys WHERE p=? ORDER BY id DESC LIMIT 1').get(p);
    if(a.epoch!==(latest?.id||0))throw Error('배포 상태가 변경됐습니다. 새로고침하세요.');
    if(a.rollback){if(!latest)throw Error('이전 배포가 없습니다.');return this.set(p,before,JSON.parse(latest.before));}
    const d=this.draft(p,a.draft),pct=a.percent??100;
    if(pct<100 && d.id===before.stable)throw Error('안정 버전과 다른 구성으로 카나리를 시작하세요.');
    if(!Number.isInteger(pct)||pct<1||pct>100)throw Error('배포 비율을 확인하세요.');
    const check=this.db.prepare('SELECT ok, detail FROM studio_evals WHERE p=? AND draft=? ORDER BY rowid DESC LIMIT 1').get(p,d.id);
    let parsedDetail=null;
    try{parsedDetail=check?.detail?JSON.parse(check.detail):null;}catch{}
    if(!check?.ok || parsedDetail?.dryRun===true || parsedDetail?.mode==='sandbox-dry-run' || parsedDetail?.deployEligible===false){
      throw Error('이 구성으로 실제 실행해 통과한 평가 결과가 필요합니다(드라이런 모의 평가는 배포 승인 불가).');
    }
    return this.set(p,before,pct===100?{stable:d.id,canary:null,percent:0}:{stable:before.stable,canary:d.id,percent:pct});
  }
  observe(p,assignment){
    const channel=this.channel(p);
    if(!assignment.draft || channel.canary!==assignment.draft)return;
    const meta=JSON.parse(assignment.policy);if(meta.channel!=='canary')return;
    const last=this.db.prepare('SELECT max(id) id FROM studio_deploys WHERE p=?').get(p).id;
    if(last!==meta.epoch)return;
    const rule=this.draft(p,assignment.draft).spec.rollback;if(!rule)return;
    const evaluations=this.draft(p,assignment.draft).spec.evaluation||[];
    const recent=this.db.prepare("SELECT r.id,json_extract(r.initial,'$.request') request,r.final FROM studio_assignments a JOIN runs r ON r.id=a.run WHERE r.project=? AND a.draft=? AND json_extract(a.policy,'$.epoch')=? AND json_extract(a.policy,'$.channel')='canary' AND r.final IS NOT NULL").all(p,assignment.draft,last);
    const failedTool=this.db.prepare("SELECT 1 FROM events WHERE run=? AND type='tool.result' AND (lower(json_extract(body,'$.state')) IN ('fail','error','failed') OR coalesce(json_extract(body,'$.exitCode'),0)<>0) LIMIT 1");
    const r={n:recent.length,bad:recent.filter(row=>{
      const f=JSON.parse(row.final);
      return !f.ok || failedTool.get(row.id) || evaluations.some(c=>row.request.includes(c.requestIncludes) &&
        ((c.answerIncludes&&!(f.answer||'').includes(c.answerIncludes)) || (c.pathChanged&&!f.changes.some(x=>x.file===c.pathChanged))));
    }).length};
    if(r.n>=rule.minRuns && r.bad*100>=rule.errorPercent*r.n)this.set(p,channel,{stable:channel.stable,canary:null,percent:0});
  }
  list(p){return {channel:this.channel(p),drafts:this.db.prepare('SELECT id,parent,name,at FROM studio_drafts WHERE p=? ORDER BY rowid DESC LIMIT 200').all(p),deployments:this.db.prepare('SELECT * FROM studio_deploys WHERE p=? ORDER BY id DESC LIMIT 50').all(p),evaluations:this.db.prepare('SELECT * FROM studio_evals WHERE p=? ORDER BY rowid DESC LIMIT 30').all(p)};}
}
module.exports={Releases,validate,tools};
