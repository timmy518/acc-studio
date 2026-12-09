'use strict';
const roles=['codex','claude','antigravity'];
const name=s=>typeof s==='string'&&/^[a-zA-Z][a-zA-Z0-9_-]{0,60}$/.test(s);
function validate(graph){
  if(!graph||typeof graph!=='object'||!name(graph.entry)||!graph.nodes||Array.isArray(graph.nodes)||Object.keys(graph.nodes).length>48)throw Error('라우팅의 시작점과 노드를 확인하세요.');
  const seen=new Set(),active=new Set();
  function visit(id){
    if(!name(id)||!Object.hasOwn(graph.nodes,id))throw Error('없는 라우팅 단계입니다.');
    if(active.has(id))throw Error('라우팅에 순환이 있습니다.');if(seen.has(id))return;
    active.add(id);const n=graph.nodes[id];if(!n||typeof n!=='object')throw Error('라우팅 노드 형식이 잘못됐습니다.');
    if(Object.hasOwn(n,'agent')){
      if(!roles.includes(n.agent)||Object.keys(n).some(k=>!['agent','instruction','mode'].includes(k))||n.instruction!==undefined&&(typeof n.instruction!=='string'||n.instruction.length>6000)||n.mode&&!['safe','plan','readonly'].includes(n.mode))throw Error('모델 실행 단계를 확인하세요.');
    }else{
      if(Object.keys(n).some(k=>!['contains','yes','no'].includes(k))||typeof n.contains!=='string'||!n.contains.trim()||n.contains.length>300)throw Error('조건 노드를 확인하세요.');
      visit(n.yes);visit(n.no);
    }
    active.delete(id);seen.add(id);
  }
  visit(graph.entry);if(seen.size!==Object.keys(graph.nodes).length)throw Error('도달할 수 없는 라우팅 단계가 있습니다.');return graph;
}
function route(s,t,request,key){
  if(typeof request!=='string'||!request.trim()||request.length>32000)throw Error('라우팅할 요청을 입력하세요.');
  const pinned=s.db.prepare('SELECT draft FROM studio_trials WHERE task=?').get(t.id)?.draft;
  const assignment=s.config.assign(t.p,key,pinned),graph=assignment.spec.routing;
  if(!graph)throw Error('선택 분기에 라우팅 그래프가 있는 구성을 적용하세요.');
  validate(graph);const steps=[];let at=graph.entry;
  for(;;){steps.push(at);const n=graph.nodes[at];if(n.agent)return {assignment,steps,agent:n.agent,instruction:n.instruction||'',mode:n.mode||'safe'};
    at=request.toLowerCase().includes(n.contains.toLowerCase())?n.yes:n.no;
  }
}
module.exports={validate,route};