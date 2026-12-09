'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { randomUUID } = require('node:crypto');
const { ChildSessions, readWorkPage } = require('../src/server/codex-child-sessions');

test('native children keep their hierarchy, skip inherited turns, and page through complete work events', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'child-session-test-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const root = randomUUID(), parent = randomUUID(), child = randomUUID(), nested = randomUUID(), fork = randomUUID();
  const meta = (id, from, source) => ({type:'session_meta',payload:{id,parent_thread_id:from,source}});
  const spawn = id => ({subagent:{thread_spawn:{parent_thread_id:id,agent_path:'/root/check'}}});
  const event = (type, data) => ({type:'event_msg',payload:{type,...data}});
  const answer = text => ({type:'response_item',payload:{type:'message',phase:'final_answer',role:'assistant',content:[{type:'output_text',text}]}});
  const write = (id, records) => {
    const file = path.join(dir,'rollout-' + id + '.jsonl');
    fs.writeFileSync(file,records.map(r=>JSON.stringify(r)).join('\r\n')+'\r\n');
    return file;
  };
  const f = write(child,[
    meta(child,parent,spawn(parent)),meta(parent,null,'cli'),event('task_started'),answer('copied parent history'),
    event('thread_settings_applied',{thread_id:child}),event('task_started'),
    {type:'response_item',payload:{type:'reasoning',content:'private internal record'}},
    {type:'response_item',payload:{type:'message',role:'developer',content:[{type:'output_text',text:'private instructions'}]}},
    event('item_completed',{thread_id:parent,item:{type:'FileChange',changes:{'other-thread':{}}}}),
    event('item_completed',{thread_id:child,item:{type:'FileChange',changes:{'module.js':{}},stdout:'raw-output-sentinel'}}),
    ...Array.from({length:82},(_,i)=>answer('작업 ' + i)),
    answer('PASSWORD=sample-secret')
  ]);
  write(nested,[meta(nested,child,spawn(child)),event('task_started')]);
  write(fork,[meta(fork,parent,'cli'),event('task_started')]);
  const files = fs.readdirSync(dir).map(name=>{const f=path.join(dir,name),s=fs.statSync(f);return {f,mtime:s.mtimeMs,size:s.size};});
  const ix = new ChildSessions(); ix.refresh(files);
  assert.equal(ix.children.has(fork),false);
  const group = ix.byConversation(id=>id===parent?root:id).get(root);
  assert.deepEqual(new Set(group.map(x=>x.id)),new Set([child,nested]));
  assert.equal(group.find(x=>x.id===nested).depth,2);
  assert.ok(group.every(x=>!('file' in x)));
  const c = ix.children.get(child);
  const p1 = await readWorkPage(c,0), p2 = await readWorkPage(c,p1.cursor);
  assert.equal(p1.events.length,80);assert.equal(p1.more,true);assert.equal(p2.more,false);
  const entries = [...p1.events,...p2.events];
  assert.equal(entries.length,85);
  assert.equal(entries[0].title,'작업 시작');assert.equal(entries[1].detail,'module.js');
  assert.deepEqual(entries.slice(2,-1).map(x=>x.detail),Array.from({length:82},(_,i)=>'작업 '+i));
  assert.doesNotMatch(JSON.stringify(entries),/copied parent history|other-thread|sample-secret|raw-output-sentinel|private internal|private instructions/);
  assert.match(entries.at(-1).detail,/REDACTED/);
  await assert.rejects(readWorkPage(c,p1.cursor+1),RangeError);
  const end=JSON.stringify(event('task_complete'));
  fs.appendFileSync(f,end.slice(0,5));
  assert.equal((await readWorkPage(c,p2.cursor)).cursor,p2.cursor);
  fs.appendFileSync(f,end.slice(5)+'\n');
  assert.equal((await readWorkPage(c,p2.cursor)).events[0].title,'작업 완료');
});
