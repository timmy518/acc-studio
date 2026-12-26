'use strict';
// Step collection and persistence with isolated clocks and fake callbacks; no server or model calls.
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const i18n = require('../src/server/i18n');
const { createTurnSteps } = require('../src/server/turn-steps');

const NOW = '2024-01-01T00:00:01.000Z';
function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(NOW) });
  const tempRoot = fs.realpathSync(os.tmpdir());
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(tempRoot, 'turn-steps-module-')));
  t.after(() => { assert.ok(dir.startsWith(tempRoot + path.sep)); fs.rmSync(dir, { recursive: true, force: true }); });
  const language = i18n.chosen(); i18n.setLang('ko'); t.after(() => i18n.setLang(language));
  const state = { events: [], context: [], toolStates: [], results: [], forgotten: [], ended: [], trace: [], versions: null };
  state.turnCtx = {
    step: (job, step) => { state.context.push(step); state.trace.push('context'); },
    toolState: (job, id, status) => { state.toolStates.push([id, status]); state.trace.push('toolState'); }
  };
  const api = createTurnSteps({
    messenger: { list: (filter = () => true) => (state.messages || []).filter(filter) },
    STATE_DIR: dir, getTurnCtx: () => state.turnCtx, getVersions: () => state.versions,
    broadcast: (type, data) => { state.events.push([type, structuredClone(data)]); state.trace.push('broadcast'); },
    claudeSubs: {
      subView: (sub, modelName) => ({ state: sub.st, model: modelName(sub.model) }),
      subsEnd: (job, ok) => {
        state.ended.push(ok);
        for (const sub of job.subs.values()) if (sub.st === 'run') sub.st = ok ? 'done' : 'stop';
      }
    },
    claudeModelName: model => 'Model ' + model,
    claudeSubFiles: { forget: session => state.forgotten.push(session) },
    jobRoot: job => job.root || null,
    toolSummary: (agent, item) => { assert.equal(agent, 'codex'); return { name: item.name || 'command', detail: item.command || '' }; },
    versionToolResult: (job, ...args) => { state.results.push(args); state.trace.push('versionResult'); },
    T: i18n.T
  });
  const job = extra => ({ id: 'job-one', agent: 'codex', tc: {}, status: 'running', startedAt: '2024-01-01T00:00:00.000Z', finishedAt: NOW, sessionId: 'session-one', ok: true, ...extra });
  return { api, state, dir, job };
}

test('questions survive completion without moving a tool or adding the private routing envelope', t => {
  const f = fixture(t), job = f.job();
  f.state.versions = {};
  const m = { id:1007, kind:'question', createdAt:job.startedAt, deliveredAt:job.startedAt,
    from:{jobId:'other',label:'Reviewer',root:'private'}, to:{jobId:job.id,label:'Lead'},
    text:'Quantity?\n' + 'x'.repeat(200), answer:'Include all lines.', answeredAt:NOW, state:'answered', meta:{auth:'private'} };
  f.state.messages = [m, {...m, id:1008, kind:'instruction', answer:undefined, state:'delivered'},
    {...m, id:1009, kind:'notice', meta:{noted:true}}, {...m, id:1010, kind:'answer'},
    {...m, id:1011, state:'pickup'}, {...m, id:1012, state:'undeliverable'},
    {...m, id:1013, createdAt:'2020-01-01T00:00:00Z'}, {...m,id:1014,to:{jobId:'foreign'}},
    {...m, id:1015, deliveredAt:undefined, meta:{guidance:true}}, {...m, id:1016, deliveredAt:undefined, state:'delivering'}];
  const live = f.api.turnStepStore.messageReader()({ jobId:job.id, started:job.startedAt, live:true });
  assert.deepEqual(live.map(x => x.number),[1007,1008,1015]);
  assert.equal(live[2].kind,'guidance');
  assert.equal(live[0].text,m.text);
  assert.equal(live[0].answer,m.answer);
  assert.equal(live[0].incoming,true);
  assert.doesNotMatch(JSON.stringify(live),/private/);
  f.api.stepTool(job,{tool:'Read',id:'file'});
  f.api.recordTurnSteps(job);
  f.state.messages = [];
  const [saved] = f.api.turnStepsFor([job.sessionId],true);
  assert.equal(saved.steps.length,1); assert.equal(saved.steps[0].id,'file');
  assert.deepEqual(f.api.turnStepStore.messageReader()(saved),live);
  assert.equal(f.api.turnStepsFor([job.sessionId])[0].messages,undefined);
});

test('an answer that arrives after the sender finishes must match the original question and timestamp', t => {
  const f = fixture(t), job = f.job();
  f.state.versions = {};
  const q = { id: 8, kind: 'question', from: { jobId:job.id }, to: { jobId:'reviewer' },
    text: 'Ready?', createdAt: job.startedAt, state:'delivered' };
  f.state.messages = [q];
  f.api.recordTurnSteps(job);
  const [saved] = f.api.turnStepsFor([job.sessionId],true);
  const read = () => f.api.turnStepStore.messageReader()(saved)[0]?.answer;
  assert.equal(read(),undefined);
  f.state.messages = [{...q, state:'answered', answer:'Yes', answeredAt: NOW}];
  assert.equal(read(),'Yes');
  assert.equal(saved.messages[0].answer,undefined);
  f.state.messages[0].createdAt = NOW;
  assert.equal(read(),undefined);
  f.state.messages[0].createdAt = q.createdAt;
  f.state.messages[0].text = 'Another question';
  assert.equal(read(),undefined);
});

test('an exchange survives a seven-hour turn, message pruning and a cold journal read', async t => {
  const f = fixture(t), job = f.job(), requester = { id:'reviewer' }, other = { id:'another' };
  const jobs = new Map([job, requester, other].map(j => [j.id,j]));
  let now = Date.parse(NOW);
  const messenger = require('../src/server/agent-messages').createMessenger({
    now: () => now, jobById: key => jobs.get(key), isRunning: j => !!j, deliver: () => ({ok:true}),
  });
  const party = j => ({jobId:j.id,label:j.id});
  const q = messenger.post({kind:'question',from:party(requester),to:party(job),text:'Which total?'});
  await messenger.pump(job.id);
  const wait = messenger.wait(q.id,1000,requester.id);
  assert.equal(messenger.reply(job,q.id,'Subtotal.').ok,true);
  assert.equal((await wait).answer,'Subtotal.');
  jobs.delete(requester.id);
  now += 7 * 3600 * 1000;
  async function prune() {
    for (let i=0;i<50;i++) messenger.post({kind:'notice',from:party(other),to:party(other),text:'Unrelated'});
    await messenger.pump(other.id);
  }
  await prune();
  assert.equal(messenger.get(q.id)?.answer,'Subtotal.');
  const options = {STATE_DIR:f.dir,getVersions:()=>({})};
  createTurnSteps({...options,messenger}).recordTurnSteps({...job,finishedAt:new Date(now).toISOString()});
  jobs.delete(job.id);
  await prune();
  assert.ok(!messenger.get(q.id));
  const reopened = createTurnSteps(options);
  const [record] = reopened.turnStepsFor([job.sessionId],true);
  const exchanges = reopened.turnStepStore.messageReader()(record);
  assert.deepEqual(exchanges.map(r=>[r.number,r.text,r.answer]),[[q.id,'Which total?','Subtotal.']]);
  assert.equal(reopened.turnStepsFor([job.sessionId])[0].messages,undefined);
});

test('legacy tool recovery requires the exact turn, server, tool and message field', t => {
  const f = fixture(t), db = new (require('node:sqlite').DatabaseSync)(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE tc_turns(id,job_id,agent,started_at,finished_at,session_id,conv_root);' +
    'CREATE TABLE tc_entries(turn_id,seq,kind,status,tool,at_ms,input_ref,input_bytes,output_ref,output_bytes)');
  const r = {jobId:'old',agent:'codex',started:f.job().startedAt,ts:NOW,session_id:'demo',
    worker:{lead:'lead'},steps:[{kind:'tool',tool:'call_mcp_tool'}]};
  f.state.turnCtx = {db,getText:ref=>ref};
  const add = db.prepare("INSERT INTO tc_turns VALUES(?,?,?,?,?,?,NULL)");
  add.run('turn','old','codex',r.started,r.ts,'demo');
  let seq=0;
  const entry=(tool,input,status='done')=>db.prepare("INSERT INTO tc_entries VALUES('turn',?,'tool',?,?,30,?,512,?,32)")
    .run(++seq,status,tool,JSON.stringify(input),JSON.stringify({ messageId:7,private:'redacted' }));
  entry('call_mcp_tool',{ServerName:'agentchat',ToolName:'reply',Arguments:{id:7,message:'Yes',token:'redacted'}});
  entry('mcp:agentchat/send_to_conversation',{arguments:{message:'Ready?'}});
  entry('mcp__agentchat__command_workers',{op:'ask',message:'Include tax?'});
  entry('call_mcp_tool',{ServerName:'other',ToolName:'reply',Arguments:{id:8,message:'redacted'}});
  entry('command',{message:'redacted'});
  entry('mcp__agentchat__settings',{message:'redacted'});
  entry('mcp_agentchat_reply',{id:9,message:'redacted'},'fail');
  const read=f.api.turnStepStore.messageReader();
  assert.deepEqual(read({...r,ts:'2026-01-01',steps:[...r.steps]}),[]);
  const messages=read(r);
  assert.deepEqual(messages.map(x=>x.text),['Yes','Ready?','Include tax?']);
  assert.deepEqual(messages.map(x=>x.number),[7,7,7]);
  assert.deepEqual(messages.map(x=>x.peer),[undefined,undefined,'lead']);
  assert.doesNotMatch(JSON.stringify(messages),/redacted/);
  add.run('ambiguous','old','codex',r.started,r.ts,'demo');
  assert.deepEqual(read({...r,steps:[...r.steps]}),[]);
});

test('step events normalize display fields while the context keeps the original input', t => {
  const f = fixture(t), job = f.job();
  const raw = { kind: 'tool', tool: 'Read', label: '  one\n two  ', detail: 'x'.repeat(900), id: 7, input: { file: 'demo.txt' } };
  const step = f.api.stepAdd(job, raw);
  assert.deepEqual(step, { n: 0, at: 1000, kind: 'tool', tool: 'Read', label: 'one two', detail: 'x'.repeat(800) + ' …', id: '7', state: 'run' });
  assert.strictEqual(f.state.context[0], raw); assert.equal(raw.detail.length, 900);
  assert.deepEqual(f.state.trace, ['context', 'broadcast']);
  assert.deepEqual(f.state.events[0], ['job.step', { jobId: job.id, step }]);
  assert.equal(f.api.stepAdd(job, { kind: 'say', label: 'a'.repeat(301), detail: 'b'.repeat(6001) }).label.length, 302);
  assert.equal(job.steps[1].detail.length, 6002);
  assert.equal(f.api.stepAdd(f.job({ startedAt: '2024-01-02T00:00:00Z' }), { kind: 'say' }).at, 0);
});

test('finished turns reject ordinary steps, force permits final steps, and context comes from the current getter', t => {
  const f = fixture(t), job = f.job({ status: 'done' });
  assert.equal(f.api.stepAdd(job, { kind: 'say' }), null); assert.equal(f.state.context.length, 0);
  f.api.stepThinkNow(job, 'Final summary', true); assert.equal(job.steps[0].label, 'Final summary');
  const replacement = [];
  f.state.turnCtx = { step: (j, s) => replacement.push(s), toolState: (j, id, status) => replacement.push([id, status]) };
  job.status = 'running'; f.api.stepTool(job, { id: 'later', tool: 'Read' }); f.api.stepEnd(job, 'later', 'done');
  assert.equal(replacement.length, 2); assert.equal(f.state.context.length, 1);
  f.state.turnCtx = null; assert.doesNotThrow(() => f.api.stepAdd(job, { kind: 'say' }));
  job.tc = null; f.state.turnCtx = { step: () => assert.fail('turn without context must not be recorded') };
  f.api.stepAdd(job, { kind: 'say' });
});

test('long live turns keep every step, late state changes and the final record past 500', t => {
  const f = fixture(t), job = f.job();
  for (let n = 0; n < 3001; n++) f.api.stepTool(job, { id: 't' + n, tool: 'command', label: String(n) });
  assert.equal(f.state.context.length, 3001);
  assert.equal(f.state.events.length, 3001);
  assert.equal(f.api.stepEnd(job, 't500', 'fail', 'error'), true);
  assert.equal(f.state.events.at(-1)[1].step.n, 500);
  assert.equal(f.api.stepEnd(job, 't3000', 'done'), true);
  assert.equal(f.api.stepEnd(job, 't0', 'done'), true);
  f.api.recordTurnSteps(job);
  const record = f.api.turnStepsFor([job.sessionId])[0];
  assert.equal(record.stepsComplete, true);
  assert.equal(record.steps.length, 3001);
  assert.ok(record.steps.every((s, i) => s.n === i && s.label === String(i)));
  assert.equal(record.steps[500].state, 'fail');
  assert.equal(record.steps[3000].state, 'done');
  assert.ok(!record.steps.some(s => s.state === 'run'));
});

test('child steps continue beyond both former limits and stay attached to their parent', t => {
  const f = fixture(t), job = f.job();
  f.api.stepTool(job, { id: 'first', tool: 'Agent' });
  for (let n = 0; n < 2101; n++) f.api.subStep(job, 'first', { kind: 'say', detail: 'child ' + n });
  assert.equal(f.api.stepAdd(job, { kind: 'say', label: 'main' }).n, 2102);
  f.api.recordTurnSteps(job);
  const record = f.api.turnStepsFor([job.sessionId])[0];
  assert.equal(record.steps.filter(s => s.parent === 'first').length, 2101);
  assert.equal(record.steps.at(-2).detail, 'child 2100');
  assert.equal(record.steps.at(-1).label, 'main');
});

test('only legacy records are extended, without mutating or rewriting the journal', t => {
  const f = fixture(t), job = f.job();
  for (let n = 0; n < 500; n++) f.api.stepAdd(job, { kind: 'say', label: String(n) });
  f.api.recordTurnSteps(job);
  const fresh = f.api.turnStepsFor([job.sessionId])[0];
  const old = { ...fresh, jobId: 'old' };
  delete old.stepsComplete;
  f.api.turnStepStore.append(job.sessionId, old);
  const file = f.api.stepsFile(job.sessionId), original = fs.readFileSync(file);
  f.state.turnCtx.displayTail = () => { throw Error('unavailable'); };
  assert.equal(f.api.turnStepStore.read(job.sessionId)[1].steps.length, 500);
  const calls = [];
  f.state.turnCtx.displayTail = row => { calls.push(row.jobId); return [{ kind: 'say', n: 500 }]; };
  for (let i = 0; i < 2; i++) assert.deepEqual(f.api.turnStepsFor([job.sessionId]).map(r => r.steps.length), [500, 501]);
  assert.deepEqual(calls, ['old']);
  assert.equal(fresh.steps.length, 500);
  assert.deepEqual(fs.readFileSync(file), original);
});

test('text and thought chunks flush in order before a tool, with the last answer omitted from steps', t => {
  const f = fixture(t), job = f.job();
  f.api.stepText(job, 'One'); f.api.stepText(job, 'Two'); f.api.stepText(job, '!', true);
  f.api.stepThinkChunk(job, '# Summary'); f.api.stepThinkChunk(job, ' continued');
  f.api.stepText(job, 'Before tool');
  f.api.stepTool(job, { id: 'call', tool: 'Read' });
  assert.deepEqual(job.steps.map(s => [s.kind, s.detail]), [['say', 'One\n\nTwo!'], ['think', '# Summary continued'], ['say', 'Before tool'], ['tool', '']]);
  f.api.stepText(job, 'Final answer'); job.status = 'done'; f.api.recordTurnSteps(job);
  assert.equal(job.sayBuf, ''); assert.equal(job.steps.length, 4);
  assert.equal(f.api.turnStepsFor([job.sessionId])[0].steps.some(s => s.detail === 'Final answer'), false);
});

test('whole thoughts flush earlier buffers and pick the first nonempty Markdown line', t => {
  const f = fixture(t), job = f.job();
  f.api.stepThinkChunk(job, 'Earlier'); f.api.stepText(job, 'Notice');
  f.api.stepThink(job, '\n## **Next summary**\nDetails');
  f.api.stepThinkNow(job, '   '); f.api.stepThinkChunk(job, ''); f.api.stepText(job, '');
  assert.deepEqual(job.steps.map(s => s.kind), ['think', 'say', 'think']);
  assert.equal(job.steps[2].label, 'Next summary');
  assert.equal(f.api.stepFirst('\n> **Heading**\nBody'), 'Heading');
});

test('tool completion is idempotent, accepts a later failure and records outcomes even without display steps', t => {
  const f = fixture(t), job = f.job();
  f.api.stepTool(job, { id: 42, tool: 'Bash', detail: 'command' });
  t.mock.timers.setTime(Date.parse(NOW) + 250);
  assert.equal(f.api.stepEnd(job, 42, 'done', 'ok'), true);
  assert.equal(job.steps[0].ms, 250); assert.equal(job.steps[0].detail, 'command ok');
  const events = f.state.events.length;
  f.api.stepEnd(job, 42, 'done', 'duplicate'); assert.equal(f.state.events.length, events);
  f.api.stepEnd(job, 42, 'fail', 'late failure'); assert.equal(job.steps[0].state, 'fail');
  assert.equal(job.steps[0].detail, 'command ok late failure');
  f.api.stepEnd(job, 42, 'done'); assert.equal(job.steps[0].state, 'fail');
  assert.equal(f.api.stepEnd(job, 'missing', 'done'), false);
  assert.deepEqual(f.state.toolStates.at(-1), ['missing', 'done']);
  assert.equal(f.api.stepEnd(job, '', 'done'), false);
});

test('subagent updates target the latest main Agent row and leave held main text untouched', t => {
  const f = fixture(t), job = f.job({ sayBuf: 'Held', thinkBuf: 'Also held', subs: new Map([['agent', { st: 'run', model: 'demo' }]]) });
  f.api.stepAdd(job, { kind: 'tool', id: 'agent', tool: 'Agent' });
  f.api.subStep(job, 'agent', { kind: 'tool', id: 'agent', tool: 'Read' });
  f.api.subStepSync(job, 'agent');
  assert.deepEqual(job.steps[0].sub, { state: 'run', model: 'Model demo' });
  assert.equal(job.steps[1].sub, undefined); assert.equal(job.steps[1].parent, 'agent');
  assert.equal(job.sayBuf, 'Held'); assert.equal(job.thinkBuf, 'Also held');
  const events = f.state.events.length; f.api.subStepSync(job, 'missing'); assert.equal(f.state.events.length, events);
});

test('Claude and generic tool labels follow a language change through the live translator', t => {
  const f = fixture(t);
  assert.deepEqual(f.api.claudeStepOf({ name: 'Read', input: { file_path: 'C:\\demo\\file.txt' } }), { label: '파일 읽기 · file.txt', detail: 'C:\\demo\\file.txt' });
  assert.equal(f.api.genericStepOf('command', 'echo hi').label, '명령 실행');
  i18n.setLang('en');
  const examples = [
    ['Read', { file_path: '/demo/file.txt' }], ['Write', { file_path: '/demo/file.txt' }], ['NotebookEdit', { notebook_path: '/demo/demo.ipynb' }],
    ['Glob', { pattern: '*.js' }], ['Grep', { pattern: 'needle', path: '/demo', glob: '*.js' }], ['WebSearch', { query: 'test' }],
    ['WebFetch', { url: 'https://example.com/page' }], ['Skill', { skill: 'demo', args: 'args' }], ['Agent', { description: 'task', prompt: 'request' }],
    ['ToolSearch', { query: 'tool' }], ['TodoWrite', {}], ['TaskUpdate', {}], ['mcp__agentchat__read_conversation', { conversation: 'demo' }]
  ];
  for (const [name, input] of examples) assert.doesNotMatch(f.api.claudeStepOf({ name, input }).label, /[가-힣]/);
  for (const name of ['command', 'file_change', 'web_search', 'view_image', 'image_gen', 'mcp:agentchat/list_conversations', 'mcp_agentchat_list_conversations']) assert.doesNotMatch(f.api.genericStepOf(name, 'detail').label, /[가-힣]/);
  assert.match(f.api.claudeStepOf({ name: 'Read', input: { file_path: '/demo/file.txt' } }).label, /file\.txt$/);
  i18n.setLang('ko'); assert.equal(f.api.genericStepOf('command', '').label, '명령 실행');
});

test('tool label fallbacks preserve descriptions, truncation, MCP names and invalid URLs', t => {
  const f = fixture(t);
  assert.deepEqual(f.api.claudeStepOf({ name: 'Bash', input: { description: 'named command', command: 'echo hi' } }), { label: 'named command', detail: 'echo hi' });
  assert.equal(f.api.claudeStepOf({ name: 'PowerShell', input: { command: 'x'.repeat(81) } }).label, 'x'.repeat(80) + ' …');
  assert.equal(f.api.claudeStepOf({ name: 'Task', input: { prompt: 'x'.repeat(401) } }).detail.length, 402);
  assert.deepEqual(f.api.claudeStepOf({ name: 'mcp__demo__search', input: { query: 'q' } }), { label: 'demo · search', detail: 'q' });
  assert.equal(f.api.claudeStepOf({ name: 'WebFetch', input: { url: 'not a URL' } }).label, '웹 페이지 읽기 · not a URL');
  assert.deepEqual(f.api.claudeStepOf({ name: 'Custom', input: { description: 'value' } }), { label: 'Custom', detail: 'value' });
  assert.deepEqual(f.api.genericStepOf('mcp:/call', 'd'), { label: 'mcp · call', detail: 'd' });
  assert.deepEqual(f.api.genericStepOf(null, 0), { label: 'tool', detail: '' });
});

test('Codex item completion updates an existing step or creates a failed fallback and records the result first', t => {
  const f = fixture(t), job = f.job();
  f.api.stepTool(job, { id: 'command', tool: 'command' }); f.state.trace.length = 0;
  f.api.codexStepDone(job, { id: 'command', status: 'completed', command: 'echo hi', aggregated_output: 'out', exit_code: 0 });
  assert.deepEqual(f.state.results[0], ['command', 'completed', 'out', 0]);
  assert.deepEqual(f.state.trace, ['versionResult', 'toolState', 'broadcast']);
  assert.equal(job.steps.length, 1); assert.equal(job.steps[0].state, 'done');
  f.api.codexStepDone(job, { id: 'command', status: 'completed', exit_code: 2 });
  assert.equal(job.steps[0].state, 'fail'); assert.equal(job.steps[0].detail, '(exit 2)');
  f.api.codexStepDone(job, { id: 'new', status: 'declined', result: { content: 'denied' } });
  assert.equal(job.steps[1].state, 'fail'); assert.deepEqual(f.state.results.at(-1), ['new', 'declined', 'denied', undefined]);
});

test('successful records store steps, timing and previews only when version tracking is available', t => {
  const f = fixture(t), job = f.job({ root: 'root-one', text: 'r'.repeat(1300), text_out: ' Final\n answer ', version: 'version-one', fileJournal: { id: 'journal-one' } });
  f.state.versions = {};
  f.api.stepAdd(job, { kind: 'say', label: 'progress' }); f.api.recordTurnSteps(job);
  const record = f.api.turnStepsFor([null, job.sessionId])[0];
  assert.equal(record.ts, NOW); assert.equal(record.started, job.startedAt); assert.equal(record.ms, 1000);
  assert.equal(record.root, 'root-one'); assert.equal(record.tail, 'Final answer');
  assert.equal(record.request.length, 1200); assert.equal(record.version, 'version-one'); assert.equal(record.journal, 'journal-one');
  assert.equal(record.steps[0].label, 'progress'); assert.equal(record.end, undefined);
  f.state.versions = null; job.sessionId = 'without-versions'; f.api.recordTurnSteps(job);
  assert.equal(f.api.turnStepsFor([job.sessionId])[0].request, undefined);
});

test('empty successful turns are skipped without version tracking but failed turns survive for reload', t => {
  const f = fixture(t), job = f.job();
  f.api.recordTurnSteps(job); assert.equal(fs.existsSync(f.api.stepsFile(job.sessionId)), false);
  f.state.versions = {}; f.api.recordTurnSteps(job); assert.equal(f.api.turnStepsFor([job.sessionId]).length, 1);
  f.state.versions = null;
  const stopped = f.job({ sessionId: null, root: 'root-only', ok: false, end: 'stopped', text: 'request', error: 'stop', text_out: 'partial' });
  f.api.recordTurnSteps(stopped);
  assert.deepEqual(f.api.endedFields(f.api.turnStepsFor(['root-only'])[0]), { ok: false, end: 'stopped', error: 'stop', request: 'request', text: 'partial', started: stopped.startedAt, agent: 'codex' });
  assert.doesNotThrow(() => f.api.recordTurnSteps(f.job({ sessionId: null, root: null, ok: false })));
});

test('failed record limits preserve recovery text even when version previews would be shorter', t => {
  const f = fixture(t), job = f.job({ ok: false, text: 'r'.repeat(9000), error: 'e'.repeat(3000), text_out: 't'.repeat(21000) });
  f.state.versions = {}; f.api.recordTurnSteps(job);
  const record = f.api.turnStepsFor([job.sessionId])[0];
  assert.equal(record.end, 'error'); assert.equal(record.request.length, 8000);
  assert.equal(record.error.length, 2000); assert.equal(record.text.length, 20000); assert.equal(record.tail.length, 80);
});

test('recording a finished turn flushes its last thought, ends tools and refreshes subagent state', t => {
  const f = fixture(t), job = f.job({ ok: false, status: 'done', thinkBuf: 'Last summary', sayBuf: 'Answer', subs: new Map([['agent', { st: 'run', model: 'demo' }]]), steps: [{ n: 0, kind: 'tool', id: 'agent', state: 'run' }] });
  f.api.recordTurnSteps(job);
  assert.equal(job.steps[0].state, 'stop'); assert.equal(job.steps[0].sub.state, 'stop');
  assert.equal(job.steps[1].kind, 'think'); assert.equal(job.thinkBuf, ''); assert.equal(job.sayBuf, '');
  assert.deepEqual(f.state.ended, [false]); assert.deepEqual(f.state.forgotten, [job.sessionId]);
  const done = f.job({ sessionId: 'success', steps: [{ n: 0, kind: 'tool', id: 'call', state: 'run' }] });
  f.api.recordTurnSteps(done); assert.equal(done.steps[0].state, 'done');
});

test('step persistence errors remain nonfatal to the turn', t => {
  const f = fixture(t), job = f.job({ ok: false });
  fs.writeFileSync(path.join(f.dir, 'steps'), 'directory is unavailable');
  assert.doesNotThrow(() => f.api.recordTurnSteps(job));
  assert.deepEqual(f.api.turnStepsFor([job.sessionId]), []);
});

test('step reads see external append, replacement and deletion without sharing top-level records', t => {
  const f = fixture(t), job = f.job({ ok: false }); f.api.recordTurnSteps(job);
  const file = f.api.stepsFile(job.sessionId);
  const first = f.api.turnStepsFor([job.sessionId]); first[0].tail = 'changed by caller';
  assert.notEqual(f.api.turnStepsFor([job.sessionId])[0].tail, 'changed by caller');
  fs.appendFileSync(file, JSON.stringify({ jobId: 'external', steps: [] }) + '\n');
  assert.deepEqual(f.api.turnStepsFor([job.sessionId]).map(r => r.jobId), [job.id, 'external']);
  fs.writeFileSync(file, '{bad line}\n' + JSON.stringify({ jobId: 'replaced', steps: [] }) + '\n');
  assert.deepEqual(f.api.turnStepsFor([job.sessionId]).map(r => r.jobId), ['replaced']);
  fs.unlinkSync(file); assert.deepEqual(f.api.turnStepsFor([job.sessionId]), []);
});

test('step filenames stay within the steps directory and old ended records keep their fallback fields', t => {
  const f = fixture(t), file = f.api.stepsFile('../../unsafe\\name:one');
  assert.equal(path.dirname(file), path.join(f.dir, 'steps')); assert.equal(path.basename(file), '.._.._unsafe_name_one.jsonl');
  assert.equal(path.basename(f.api.stepsFile('a'.repeat(200))).length, 126);
  assert.deepEqual(f.api.endedFields({ ok: true }), {}); assert.deepEqual(f.api.endedFields({}), {});
  assert.deepEqual(f.api.endedFields({ ok: false }), { ok: false, end: null, error: '', request: '', text: '', started: null, agent: '' });
});
