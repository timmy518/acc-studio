'use strict';
require('../src/server/launch-guard').checkNode();
const fs=require('node:fs'), path=require('node:path');
const APP_ROOT=path.resolve(__dirname,'..');
const root=path.join(APP_ROOT,'lab-data'), area=path.join(root,'projects'), demo=path.join(area,'demo');
const history=path.join(root,'handoff'), state=path.join(history,'state');
const library=path.join(root,'materials');
const projectId='33ab3475-e3bc-4cd5-a0ad-55af5ef04eaa';
const firstDemo=!fs.existsSync(demo);
for(const p of [demo,state,path.join(library,projectId)])fs.mkdirSync(p,{recursive:true});
const seed=(p,body)=>{try{fs.writeFileSync(p,body,{flag:'wx'});}catch(e){if(e.code!=='EEXIST')throw e;}};
if(firstDemo)seed(path.join(demo,'example.txt'),'작업 버전 시험 프로젝트\n');
if(firstDemo)seed(path.join(library,projectId,'guide.txt'),'샘플 계산기의 add(a,b)는 두 정수의 합을 반환합니다.\n');
if(firstDemo)seed(path.join(demo,'sum.js'),"module.exports.add = (a, b) => a - b;\n");
if(firstDemo)seed(path.join(demo,'test.js'),"const assert = require('node:assert/strict');\nassert.equal(require('./sum').add(2,3),5);\nconsole.log('PASS add(2,3) = 5');\n");
if(firstDemo)seed(path.join(demo,'work-context.json'),JSON.stringify({project_id:projectId,catalog_version:'demo-1',materials:[{id:'요구사항',source:'library',path:'guide.txt',version:'1'}],agents:{},workflow:'변경 후 결과를 확인하고 요약합니다.'},null,2));
seed(path.join(history,'handoff.jsonl'),'');
seed(path.join(state,'webchat-sessions.json'),JSON.stringify({byFolder:{},settings:{autoName:false,snapshots:false}}));
Object.assign(process.env,{WORK_VERSION_AREA:area,WORK_VERSION_LIBRARY:library,WORK_ISOLATE_IMPORTS:'1',AGENTS_HANDOFF_DIR:history,AGENTS_HANDOFF_PENDING:path.join(root,'pending'),
  AGENTS_HANDOFF_LOG:path.join(history,'handoff.jsonl'),AGENTS_STATE_DIR:state,AGENTS_DEFAULT_CWD:demo,
  LIVE_VIEW_HOST:'127.0.0.1',LIVE_VIEW_TOKEN_DIR:path.join(root,'access'),PORT:'47862'});
for(const k of ['AGENT_CHAT_LOOP_PID','AGENT_CHAT_JOB','AGENT_CHAT_PORT','LIVE_VIEW_TOKEN','LIVE_VIEW_PROXY','AGENTS_HANDOFF_SKIP'])delete process.env[k]; // API keys: live-view.js removes them (src/server/launch-guard.js)
process.argv=[process.execPath,path.join(APP_ROOT,'src','server','live-view.js'),'47862'];
require('../src/server/live-view.js');