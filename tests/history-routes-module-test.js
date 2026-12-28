'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createHistoryRoutes } = require('../src/server/history-routes');

const time = '2026-12-10T03:00:00.000Z';
function fixture() {
  const rootOf = id => id === 'member' ? 'root' : id;
  const membersOf = root => new Set(root === 'root' ? ['root', 'member'] : [root]);
  const events = [], log = (name, result) => (...args) => { events.push([name, ...args]); return result; };
  const row = { session_id: 'member', ts: time, jobId: 'saved', ok: false, steps: [{ id: 1 }, { parent: 1 }] };
  const store = new Map([['member', [row]], ['gone', [{ ...row, session_id: 'gone' }]]]);
  const cache = { cur: { size: 5 }, entries: ['member', 'other', 'root'].map((id, n) => ({
    ts: '2026-12-10T03:00:0' + n + '.000Z', session_id: id, role: 'user', agent: 'codex', summary: 'text-' + n,
  })) };
  const state = { usage: [], runs: [], snapshots: [], jobs: new Map() };
  const childPage = async (child, cursor) => { if (cursor < 0) throw new RangeError(); return { id: child.id, cursor }; };
  const deps = {
    json: (res, code, data) => { res.writeHead(code); res.end(data); }, readBody: r => r.body,
    pageBuild: () => 'build', NAME: { codex: 'Codex' }, norm: x => String(x || '').toLowerCase(), workRemoteOk: r => r.local,
    conversations: {
      sessions: { settings: {}, deleted: { gone: time } }, rootOf, membersOf,
      findConversation: root => ({ name: 'a/b', root, members: [...membersOf(root), 'extra'] }),
      conversationList: log('list', []), summarize: log('summary', { text: 'summary' }),
    },
    log: {
      cache, refresh: log('refresh'), isDeleted: id => id === 'gone', getUsageLog: () => state.usage,
      usageReport: log('report', {}), turnQuery: log('turns', {}), ctxView: log('context', {}),
    },
    children: {
      claudeSubFiles: { child: id => id === 'claude' ? { session: 'member', id } : null, page: childPage },
      claudeModelName: String, codexChildren: {
        children: new Map([['codex', { id: 'codex' }]]), lineage: () => ({ ancestor: 'member' }),
      }, readWorkPage: childPage,
    },
    steps: {
      turnStepStore: {
        read: id => store.get(id) || [],
        messageReader: () => state.liveReader || (r => r.messages || []),
        toolPage(row, offset, limit, whole) {
          if (state.toolFailure) throw new Error('offline');
          return log('toolPage', [{ position: offset }])(row, offset, limit, whole);
        },
      }, endedFields: r => ({ ok: r.ok }),
      claudeStepOf: () => ({}), turnStepsFor: ids => [...ids].flatMap(id => (store.get(id) || []).map(r => ({ ...r }))),
    },
    jobs: state.jobs, jobRoot: j => j.root,
    versions: {
      detachedVersions: () => state.detached, conversationRuns: () => state.runs.slice(), active: new Set(),
      record: () => ({ folder: process.cwd(), project: 'demo' }), getRegisteredProject: () => ({ name: 'Demo' }),
      compareFiles: log('diff', { patch: '-old\n+new' }),
    },
    fileJournal: { conversationEdits: ids => ids }, turnFilesFor: ids => [...ids], git: log('git', { code: 0 }),
    snapshotStore: { list: () => state.snapshots }, snapshotsOn: () => true,
  };
  const routes = createHistoryRoutes(deps);
  async function send(name, { local = true, method = 'GET', body } = {}) {
    const url = new URL('/api/' + name, 'http://test');
    const req = { local, method, body: JSON.stringify(body) };
    const handler = routes.match(req, url) || routes.matchRecords(url) || routes.matchExport(req, url);
    if (!handler) return null;
    const result = { count: 0 };
    await handler(req, {
      writeHead(code, headers) { Object.assign(result, { code, headers }); },
      end(data) { result.count++; result.data = data; },
    }, url);
    assert.equal(result.count, 1);
    return result;
  }
  return { ...routes, send, state, events, row, store, cache, versions:deps.versions, of: k => events.filter(e => e[0] === k) };
}

test('entries select linked sessions before limiting and support full history', async () => {
  const f = fixture();
  const r = await f.send('entries?session=member&limit=1');
  assert.deepEqual(r.data.entries.map(e => e.summary), ['text-2']);
  assert.equal(r.data.total, 3);
  const all = await f.send('entries?session=member&limit=1&history=1');
  assert.deepEqual(all.data.entries.map(e => e.summary), ['text-0', 'text-2']);
  assert.equal((await f.send('entries?since=' + time)).data.entries.length, 2);
  assert.deepEqual((await f.send('files?session=root')).data.records, ['root', 'member']);
  await f.send('sessions?history=1&imports=1');
  assert.deepEqual(f.of('list')[0], ['list', true, Infinity]);
  assert.equal((await f.send('deleted?session=gone')).data.deleted, time);
  assert.equal((await f.send('deleted?session=toString')).data.deleted, null);
});

test('Claude and Codex child logs are scoped to their parent conversation', async () => {
  const f = fixture();
  for (const id of ['claude', 'codex']) {
    const p = 'child-session-log?session=' + id;
    assert.equal((await f.send(p + '&root=other')).code, 404);
    assert.equal((await f.send(p + '&root=root&cursor=-1')).code, 400);
    assert.deepEqual((await f.send(p + '&root=root&cursor=2')).data, { id, cursor: 2 });
    assert.equal(await f.send(p, { method: 'POST' }), null);
  }
  assert.equal((await f.send('child-session-log?root=root&session=unknown')).code, 404);
});

test('ended summaries exclude deleted sessions and count only top-level steps', async () => {
  const f = fixture();
  const r = await f.send('steps?view=ended&sessions=member,gone,member&since=' + time);
  assert.equal(r.data.records.length, 1);
  assert.equal(r.data.records[0].stepCount, 1);
  assert.equal(r.data.records[0].ok, false);
  assert.equal((await f.send('steps?view=ended&sessions=member&since=2027')).data.records.length, 0);
});

test('single-turn step retrieval matches both the job and timestamp', async () => {
  const f = fixture(), q = 'steps?view=turn&session=member&ts=' + time;
  assert.equal((await f.send(q + '&job=other')).code, 404);
  assert.deepEqual((await f.send(q + '&job=saved')).data.steps, f.row.steps);
});

test('timeline keeps the step identity before merging projects and reads only the requested page', async () => {
  const f = fixture(), query = 'steps?session=root&history=1';
  f.row.steps = Array.from({ length: 503 }, (_, n) => ({ n, kind: 'tool', id: 'call' + n }));
  f.state.runs = [{ version: 'v2', project: 'p', jobId: 'saved', ts: '2026-12-10T03:00:01.000Z', session_id: 'root' }];
  const [summary] = (await f.send(query + '&view=timeline')).data.records;
  assert.equal(summary.steps, undefined);
  assert.equal(summary.stepTotal, 503);
  assert.deepEqual(summary.stepRef, { session: 'member', ts: time, job: 'saved' });
  assert.equal((await f.send(query)).data.records[0].steps.length, 503);
  const q = 'steps?view=turn&' + new URLSearchParams(summary.stepRef) + '&tools=1';
  assert.equal((await f.send(q)).data.steps.length, 503);
  assert.equal((await f.send(q + '&offset=400')).data.steps.length, 100);
  const res = await f.send(q + '&offset=500&limit=100');
  assert.deepEqual(res.data, { offset: 500, total: 503, steps: f.row.steps.slice(500), entries: [{ position: 500 }] });
  assert.deepEqual(f.of('toolPage').map(e => e.slice(2)), [[400, 100, false], [500, 100, false]]);
  assert.equal((await f.send(q + '&offset=500', { local: false })).data.entries, undefined);
  assert.equal(f.of('toolPage').length, 2);
  assert.equal((await f.send(q + '&offset=503')).data.steps.length, 0);
  for (const suffix of ['limit=0', 'limit=101', 'offset=-1', 'offset=2.1', 'offset=NaN', 'offset=1e20']) {
    assert.equal((await f.send(q + '&' + suffix)).code, 400, suffix);
  }
  assert.equal((await f.send('steps?view=turn&session=gone&ts=' + time + '&job=saved&offset=0')).code, 404);
  assert.equal((await f.send(q + '&offset=501&whole=1&limit=2')).code, 400);
  await f.send(q + '&offset=501&whole=1&limit=1');
  assert.deepEqual(f.of('toolPage').at(-1).slice(2), [501, 1, true]);
  f.state.toolFailure = true;
  const failed = await f.send(q + '&offset=502');
  assert.equal(failed.data.entries, null);
  assert.equal(failed.data.steps[0].n, 502);
});

test('a time-bound live reference follows a completed job but never a reused id or another session', async () => {
  const f = fixture(), started = '2026-12-10T02:59:51.000Z';
  f.state.jobs.set('saved', { id: 'saved', agent: 'claude', sessionId: 'member', root: 'root',
    startedAt: started, status: 'running', steps: [{ n: 0, label: 'running' }] });
  const [row] = (await f.send('steps?session=root&view=timeline&history=1')).data.records;
  assert.deepEqual(row.stepRef, { session: 'member', ts: started, job: 'saved', live: 1 });
  const q = 'steps?view=turn&offset=0&' + new URLSearchParams(row.stepRef);
  assert.equal((await f.send(q)).data.steps[0].label, 'running');
  assert.equal((await f.send(q, { local: false })).code, 404);
  assert.equal((await f.send(q.replace('member', 'root'))).code, 404);
  f.state.jobs.get('saved').startedAt = time;
  assert.equal((await f.send(q)).code, 404);
  f.row.started = started;
  assert.deepEqual((await f.send(q)).data.steps, f.row.steps);
  f.state.jobs.clear();
  assert.deepEqual((await f.send(q)).data.steps, f.row.steps);
});

test('version links are deduplicated and a run without steps remains visible', async () => {
  const f = fixture();
  const v = { version: 'v1', jobId: 'saved', changedFiles: ['a'], project: 'p' };
  f.state.runs = [v, v, { ...v, version: 'v2', jobId: 'only' }];
  const r = (await f.send('steps?session=member&view=summary')).data.records;
  assert.equal(r.length, 2);
  assert.equal(r[0].stepCount, 1);
  assert.equal(r[0].versions.length, 1);
  assert.equal(r[1].jobId, 'only');
  assert.equal(r[1].stepCount, 0);
  assert.ok(!f.row.versions);
});

test('the timeline reads replaced usage records and separates equal paths across projects', async () => {
  const f = fixture(), p = 'steps?session=root&history=1';
  await f.send(p);
  f.state.usage = [{ jobId: 'meter', root: 'root', ts: time, ms: 1000 }, { jobId: 'outside', root: 'other' }];
  f.state.runs = ['p', 'q'].map(project => ({
    version: project, project, jobId: 'saved', session_id: 'member', ts: time, ok: false, changedFiles: ['file'], completeDiff: true,
  }));
  f.state.jobs.set('next', { id: 'next', status: 'queued', root: 'root', text: 'next question' });
  const data = (await f.send(p)).data;
  assert.deepEqual(data.records.map(r => r.jobId), ['meter', 'saved', 'next']);
  assert.equal(data.records[0].started, '2026-12-10T02:59:59.000Z');
  assert.deepEqual(data.records[1].changedFiles, ['p/file', 'q/file']);
  assert.equal(data.records[1].completeDiff, 1);
  assert.equal(data.records[2].request, 'next question');
  assert.deepEqual(data.fileEdits, ['root', 'member']);
  assert.equal((await f.send(p, { local: false })).data.records.some(r => r.jobId === 'meter'), false);
});

test('snapshot lookup includes discovered members with a strict three-hour boundary', async () => {
  const f = fixture();
  f.state.snapshots = [{ sessionId: 'extra', kind: 'turn', ts: time }];
  const q = 'snapshots?session=root&before=2026-12-10T';
  assert.equal((await f.send(q + '05:59:59.999Z')).data.match.ts, time);
  assert.equal((await f.send(q + '06:00:00.000Z')).data.match, null);
});

test('diff prefers the requested version or the latest matching run', async () => {
  const f = fixture();
  f.state.runs = ['old', 'new'].map(version => ({ version, folder: process.cwd(), changedFiles: ['example'] }));
  assert.equal((await f.send('diff?version=old&rel=example')).data.version, 'old');
  const q = 'diff?session=root&file=' + encodeURIComponent(path.resolve('example'));
  assert.equal((await f.send(q)).data.version, 'new');
  assert.equal(f.of('diff').length, 2);
  assert.equal((await f.send('diff')).code, 400);
});

test('usage, context and turn queries retain their default ranges and roots', async () => {
  const f = fixture();
  await f.send('usage'); await f.send('context-usage?root=member'); await f.send('turns?conv=member&project=');
  assert.deepEqual(f.of('report')[0], ['report', 7]);
  assert.deepEqual(f.of('context')[0], ['context', 'root']);
  assert.deepEqual(f.of('turns')[0][2], { conv: 'root', cwd: '', project: null });
});

test('export includes only the selected conversation and the summary handler requires POST', async () => {
  const f = fixture();
  const r = await f.send('export?session=member');
  assert.match(r.headers['Content-Disposition'], /a_b\.md/);
  assert.match(r.data, /text-0/);
  assert.doesNotMatch(r.data, /text-1/);
  assert.match(r.data, /text-2/);
  assert.equal(await f.send('summarize'), null);
  assert.equal((await f.send('summarize', { method: 'POST', body: { root: 'member' } })).code, 200);
  assert.deepEqual(f.of('summary')[0], ['summary', 'root']);
});

const highlights = 'steps?session=root&history=1&view=highlights';

test('collection lists public entries across pages and leaves tool results in their original positions', async () => {
  const f=fixture();
  f.row.started='2026-12-10T02:59:00.000Z'; f.row.agent='codex';
  f.row.steps=[...Array.from({length:502},()=>({kind:'tool',detail:'hidden tool'})),
    {kind:'sum',label:'Two checks',at:3998}, {kind:'think',detail:'Rounding',at:3999,parent:'child'},
    ...Array.from({length:115},(_,i)=>({kind:'say',at:4000+i,detail:'Progress '+i}))];
  f.row.messages=[{kind:'question',number:1007,at:f.row.started,text:'Tax?',answer:'Included.',meta:{token:'hidden tool'}}];
  f.cache.entries.push({role:'note',summary:'One note',session_id:'root',ts:time},
    {role:'note',summary:'outside',session_id:'other',ts:time});
  const [record]=(await f.send('steps?session=root&history=1&view=timeline&highlights=1')).data.records;
  assert.equal(record.stepTotal,619);
  assert.equal(record.highlightCount,118);
  assert.equal(record.messages,undefined);
  assert.equal(record.steps,undefined);
  const all=(await f.send(highlights)).data;
  assert.equal(all.total,119);
  assert.equal(all.items.length,40);
  assert.deepEqual(all.counts,{all:119,qa:1,think:1,say:115,sum:1,worker:0,note:1});
  assert.equal(all.items[0].text,'One note');
  assert.equal(all.items[1].step,619);
  const rest=(await f.send(highlights+'&offset=40&limit=100')).data;
  assert.equal(rest.items.length,79);
  assert.equal(rest.items.at(-1).answer,'Included.');
  assert.equal(rest.items.find(x=>x.kind==='think').child,true);
  assert.doesNotMatch(JSON.stringify([all,rest]),/hidden tool|outside/);
  assert.equal(f.of('toolPage').length,0);
  assert.equal((await f.send(highlights+'&kind=qa&q=%231007')).data.total,1);
  assert.equal((await f.send(highlights+'&q=INCLUDED')).data.total,1);
  assert.equal((await f.send(highlights+'&turn=saved&kind=say')).data.items[0].text,'Progress 0');
  assert.equal((await f.send(highlights+'&turn=saved&kind=note')).data.total,0);
  assert.equal((await f.send(highlights+'&agent=claude')).data.total,0);
  assert.equal((await f.send(highlights+'&offset=119')).data.items.length,0);
});

test('one exchange for both participants, one worker start/end and no grouping across restarts', async () => {
  const f=fixture(), q={kind:'question',number:12,at:time,text:'Can I proceed?'};
  f.row.agent='claude'; f.row.command={mode:'auto'}; f.row.messages=[{...q,incoming:true,answer:'Yes.'}];
  f.store.set('root',[{session_id:'root',jobId:'worker',agent:'codex',ts:time,started:'2026-12-10T02:59:30.000Z',
    worker:{lead:'saved',number:44,model:'demo',role:'Tax check',reason:'private assignment'},ok:true,steps:[],messages:[
      {...q,incoming:false},{...q,at:'2026-12-10T02:59:32.000Z',text:'Earlier'}]}]);
  const all=(await f.send(highlights)).data;
  assert.equal(all.counts.qa,2);
  assert.equal(all.counts.worker,2);
  assert.deepEqual(all.items.filter(x=>x.kind==='worker').map(x=>x.state),['done','start']);
  const pair=all.items.find(x=>x.text===q.text);
  assert.equal(pair.turn,'saved'); assert.equal(pair.answer,'Yes.');
  assert.deepEqual(pair.sender,{agent:'codex',worker:44,model:'demo',role:'Tax check'});
  assert.deepEqual(pair.recipient,{agent:'claude',lead:true});
  assert.doesNotMatch(JSON.stringify(pair),/private assignment/);
  const byRole=(await f.send(highlights+'&turn=saved&kind=qa&q=TAX%20check')).data;
  assert.equal(byRole.total,1);
  assert.deepEqual(byRole.items[0].sender,pair.sender);
  assert.deepEqual((await f.send(highlights+'&turn=worker&kind=qa&q=Yes')).data.items[0].recipient,pair.recipient);
  assert.equal((await f.send(highlights+'&turn=worker&kind=qa')).data.total,2);
  assert.equal((await f.send(highlights+'&agent=claude&kind=qa')).data.total,1);
  f.row.messages.push({...q,kind:'guidance',number:120,text:'Check #12 next.'});
  assert.equal((await f.send(highlights+'&q=%2312')).data.total,2);
  assert.equal((await f.send(highlights+'&q=%23120&kind=qa')).data.items[0].kind,'guidance');
  assert.equal((await f.send(highlights+'&q=%2344&kind=worker')).data.total,2);
});

test('paging an active conversation does not repeat a row when another message arrives', async () => {
  const f=fixture(), job={id:'active',root:'root',status:'running',agent:'codex',startedAt:time,steps:[
    {kind:'say',detail:'Earlier',at:0},{kind:'say',detail:'Later',at:100},
  ]};
  f.state.jobs.set(job.id,job);
  const first=(await f.send(highlights+'&limit=1')).data;
  assert.equal(first.items[0].text,'Later');
  job.steps.push({kind:'say',detail:'Just arrived',at:200});
  const next=(await f.send(highlights+'&limit=1&offset=1&through='+encodeURIComponent(first.through))).data;
  assert.equal(next.items[0].text,'Earlier');
  assert.equal(next.total,2);
  assert.equal((await f.send(highlights+'&limit=1')).data.items[0].text,'Just arrived');
});

test('cancelled workers never started, and a preemption is a stop, not a failed command', async () => {
  const f=fixture();
  f.store.set('root',['preempted','cancelled','timeout'].map((end,i)=>({
    jobId:'w'+i,agent:'codex',session_id:'root',ts:time,started:'2026-12-10T02:58:00.000Z',
    worker:{lead:'saved',number:i+1},steps:[],ok:false,end,
  })));
  const rows=(await f.send(highlights+'&kind=worker')).data.items;
  assert.deepEqual(rows.filter(x=>x.number===1).map(x=>x.state),['stop','start']);
  assert.deepEqual(rows.filter(x=>x.number===2).map(x=>x.state),['stop']);
  assert.deepEqual(rows.filter(x=>x.number===3).map(x=>x.state),['fail','start']);
});

test('historical worker replies need one exact peer, number, direction and overlapping time span', async () => {
  const f=fixture(), started='2026-12-10T02:59:00.000Z';
  const question={kind:'question',number:15,at:'2026-12-10T02:59:10.000Z',legacy:true,peer:'saved',text:'Check tax?'};
  const response={kind:'answer',number:15,at:'2026-12-10T02:59:30.000Z',legacy:true,text:'Yes, please.'};
  Object.assign(f.row,{started,agent:'claude',messages:[response]});
  const w={jobId:'worker',agent:'codex',session_id:'root',ts:time,started,worker:{lead:'saved',number:4},
    steps:[],ok:true,messages:[question]};
  f.store.set('root',[w]);
  const qa=async (params='')=>(await f.send(highlights+'&kind=qa'+params)).data.items;
  for (const query of ['', '&turn=saved', '&turn=worker', '&agent=codex', '&q=please']) {
    const rows=await qa(query);
    assert.equal(rows.length,1);
    assert.equal(rows[0].answer,response.text);
    assert.equal(rows[0].text,question.text);
    assert.equal(rows[0].peer,undefined);
    assert.deepEqual(rows[0].sender,{agent:'codex',worker:4});
    assert.equal(rows[0].recipient.agent,'claude');
  }
  assert.equal((await qa())[0].turn,'saved');
  for (const override of [{peer:'wrong'},{peer:undefined},{at:time},{at:'2026-12-09T10:00:00.000Z'},{number:16}]) {
    w.messages=[{...question,...override}];
    assert.equal((await qa()).length,2);
  }
  w.messages=[question];
  f.row.messages=[response,{...response}];
  assert.equal((await qa()).length,3);
  w.messages=[response]; f.row.messages=[{...question,kind:'guidance',peer:'worker'}];
  assert.equal((await qa())[0].kind,'guidance');
  assert.equal((await qa())[0].answer,response.text);
  assert.equal((await qa())[0].sender.agent,'claude');
  assert.equal((await qa())[0].recipient.worker,4);
  w.worker.lead='other';
  assert.equal((await qa()).length,2);
});

test('a worker can finish before its lead answers, and a solitary reply never names the lead as asker', async () => {
  const f=fixture(), started='2026-12-10T02:59:00.000Z';
  const ask={kind:'question',number:17,at:'2026-12-10T02:59:01.000Z',legacy:true,peer:'saved',text:'Review?'};
  const reply={kind:'answer',number:17,at:'2026-12-10T02:59:12.000Z',legacy:true,text:'Approved.'};
  Object.assign(f.row,{agent:'antigravity',started,command:{mode:'auto'},model:'lead-model',messages:[reply]});
  const child={jobId:'child',agent:'codex',session_id:'root',started,ts:'2026-12-10T02:59:06.000Z',
    worker:{lead:'saved',number:9,role:'Pipeline review',model:'worker-model'},ok:true,steps:[],messages:[ask]};
  f.store.set('root',[child]);
  const qa=async (params='')=>(await f.send(highlights+'&kind=qa'+params)).data.items;
  for (const params of ['', '&agent=antigravity', '&turn=child', '&q=PIPELINE', '&q=worker-model', '&q=codex']) {
    const rows=await qa(params);
    assert.equal(rows.length,1);
    assert.deepEqual(rows[0].sender,{agent:'codex',worker:9,role:'Pipeline review',model:'worker-model'});
    assert.deepEqual(rows[0].recipient,{agent:'antigravity',lead:true,model:'lead-model'});
    assert.equal(rows[0].answer,reply.text);
    assert.equal(rows[0].answeredAt,reply.at);
  }
  for (const bad of [{at:'2026-12-10T02:59:07.000Z'},{peer:'someone-else'},{kind:'guidance'}]) {
    child.messages=[{...ask,...bad}];
    assert.equal((await qa()).length,2);
  }
  child.messages=[ask]; f.row.messages=[{...reply,at:'2026-12-10T03:00:01.000Z'}];
  assert.equal((await qa()).length,2);
  f.row.messages=[reply]; child.session_id='gone';
  const [alone]=await qa();
  assert.equal(alone.kind,'answer');
  assert.equal(alone.sender,undefined);
  assert.equal(alone.recipient.agent,'antigravity');
  assert.equal((await qa('&q=pipeline')).length,0);
});

test('a journaled worker and legacy lead must agree about the exact answer', async () => {
  const f=fixture(), started='2026-12-10T02:59:00.000Z';
  const message={kind:'question',number:18,at:started,text:'Rate?',incoming:false,
    answer:'Five',answeredAt:'2026-12-10T02:59:12.066Z'};
  const reply={kind:'answer',number:18,legacy:true,text:'Five',at:'2026-12-10T02:59:12.000Z'};
  Object.assign(f.row,{agent:'claude',started,messages:[reply]});
  const child={jobId:'child',agent:'codex',session_id:'root',started,ts:time,worker:{lead:'saved',number:9},
    ok:true,steps:[],messages:[message]};
  f.store.set('root',[child]);
  const qa=async ()=>(await f.send(highlights+'&kind=qa')).data.items;
  const rows=await qa();
  assert.equal(rows.length,1);
  assert.equal(rows[0].sender.worker,9);
  assert.equal(rows[0].recipient.agent,'claude');
  assert.equal(rows[0].answeredAt,message.answeredAt);
  for (const bad of [{text:'Four'},{at:'2026-12-10T02:59:13.000Z'},{number:19}]) {
    f.row.messages=[{...reply,...bad}];
    assert.equal((await qa()).length,2);
  }
  f.row.messages=[reply]; child.worker.lead='other';
  assert.equal((await qa()).length,2);
});

test('legacy version notes are read only for selected visible runs, in either language', async t => {
  const f=fixture(), db = new (require('node:sqlite').DatabaseSync)(':memory:');
  t.after(()=>db.close());
  f.versions.db=db;
  db.exec('CREATE TABLE events(seq INTEGER PRIMARY KEY,run,at,type,body)');
  const add=(run,note,jobId='saved',type='job.note')=>db.prepare('INSERT INTO events(run,at,type,body) VALUES(?,?,?,?)')
    .run(run,time,type,JSON.stringify({jobId,note}));
  f.state.runs=[{version:'v',session_id:'member',jobId:'saved',ts:time,ok:true},
    {version:'d',session_id:'gone',jobId:'deleted',ts:time,ok:true}];
  add('v','질문 #1005 받음 · Codex: 준비됐나요?');
  add('v','↩ 질문 #1005에 답함: 네.');
  add('v','Answer #1006 received · Claude: Done.');
  add('v','Worker #44 · demo · Done');
  add('v','Question #93 received · private','different');
  add('d','Question #94 received · private','deleted');
  add('v','Question #95 received · private','saved','tool.result');
  add('detached','Question #96 received · private');
  const rows=(await f.send(highlights)).data;
  assert.equal(rows.counts.qa,3);assert.equal(rows.counts.worker,1);
  assert.doesNotMatch(JSON.stringify(rows),/private/);
  f.row.messages=[{kind:'question',number:1005,text:'Full message',at:time,answer:'Yes'}];
  const filtered=(await f.send(highlights+'&kind=qa&q=%231005')).data;
  assert.equal(filtered.total,1);assert.equal(filtered.items[0].text,'Full message');
  assert.equal((await f.send(highlights+'&kind=qa&q=%23100')).data.total,0);
  db.exec('DROP TABLE events');
  assert.equal((await f.send(highlights+'&kind=qa')).data.total,1);
});

test('highlight pages require work history access and reject invalid selectors', async () => {
  const f=fixture();
  assert.equal((await f.send(highlights,{local:false})).code,404);
  assert.equal((await f.send(highlights,{method:'POST'})).code,404);
  assert.equal((await f.send('steps?view=highlights&history=1')).code,404);
  assert.equal((await f.send('steps?view=highlights&session=root')).code,404);
  assert.equal((await f.send('steps?view=highlights&history=1&session=gone')).data.total,0);
  for(const arg of ['kind=tool','kind=__proto__','q='+'x'.repeat(201),'limit=0','offset=-1','limit=101','offset=0.5','through=bad']){
    assert.equal((await f.send(highlights+'&'+arg)).code,400,arg);
  }
});

test('corrected step pointers cannot restore a detached version in the timeline', async () => {
  const f = fixture();
  f.row.version = 'detached';
  f.state.detached = new Map([['detached', 'right']]);
  f.state.runs = [{ version: 'right', jobId: 'saved', session_id: 'member', project: 'p', changedFiles: ['a'], ok: true }];
  const read = async () => (await f.send('steps?session=root&history=1&view=timeline')).data.records[0];
  assert.deepEqual((await read()).versions.map(v => v.version), ['right']);
  f.state.runs = [];
  f.state.detached.set('detached', null);
  assert.equal((await read()).version, null);
  assert.equal((await f.send('steps?session=root')).data.records[0].version, null);
  assert.equal(f.row.version, 'detached');
});

test('Send links join opposite deliveries, including a single side of a paged conversation', async () => {
  const f = fixture();
  const ask = { ts:time, role:'user', host:'one', agent:'codex', session_id:'root', inboxJob:'receiver', inboxPeer:'sender',
    promptSource:{kind:'peer', agent:'codex', channel:'guidance', number:42, recipientWorker:1}, summary:'limit scope' };
  const answer = { ...ask, ts:'2026-12-10T03:00:03.000Z', session_id:'other', inboxJob:'sender', inboxPeer:'receiver',
    promptSource:{kind:'peer', agent:'codex', channel:'answer', number:42, senderWorker:1}, summary:'confirmed', cwd:'private' };
  const get = async (suffix='') => (await f.send('entries?sendPairs=1'+suffix)).data;
  f.cache.entries = [ask];
  assert.deepEqual((await get()).sendPairs, []);
  f.cache.entries.push(answer);
  assert.equal((await f.send('entries')).data.sendPairs, undefined);
  assert.deepEqual((await get()).sendPairs, [[0,1]]);
  const reply = await get('&session=other');
  assert.deepEqual(reply.entries,[answer]);
  assert.equal(reply.sendPairs[0][0].summary,'limit scope');
  assert.equal(reply.sendPairs[0][1],0);
  const received = await get('&session=root');
  assert.deepEqual(received.entries,[ask]);
  assert.equal(received.sendPairs[0][0],0);
  assert.equal(received.sendPairs[0][1].summary,'confirmed');
  assert.equal(received.sendPairs[0][1].cwd,undefined);
  assert.deepEqual((await get('&limit=1')).sendPairs, reply.sendPairs);
  f.cache.entries = [answer];
  assert.deepEqual((await get()).sendPairs, []);
  for (const e of [{...answer,inboxPeer:'earlier'}, {...answer,host:'two'}, {...answer,agent:'claude'},
    {...answer,promptSource:{...answer.promptSource,senderWorker:2}}, {...answer,promptSource:{kind:'user'}},
    {...answer,promptSource:{...answer.promptSource,channel:'note'}}]) {
    f.cache.entries = [ask,e];
    assert.deepEqual((await get()).sendPairs, []);
  }
  f.cache.entries = [ask,{...answer,role:'note'}];
  assert.deepEqual((await get()).sendPairs, [[0,1]]);
  f.cache.entries = [answer,ask];
  assert.deepEqual((await get()).sendPairs, [[1,0]]);
  f.cache.entries.push({...answer,summary:'a different message'});
  assert.deepEqual((await get()).sendPairs, []);
});

test('older Send links use the exact exchange, never just the model and a reused number', async () => {
  const f = fixture();
  const q = {ts:time, role:'user', agent:'codex', session_id:'member', inboxJob:'saved',
    promptSource:{kind:'peer',agent:'claude',channel:'question',number:87},summary:'line one\nline two'};
  const a = {ts:'2026-12-10T03:00:04.100Z', role:'user', agent:'claude', session_id:'other', inboxJob:'ask',
    promptSource:{kind:'peer',agent:'codex',channel:'answer',number:87},summary:'yes'};
  const get = async () => (await f.send('entries?sendPairs=1')).data.sendPairs;
  f.cache.entries = [q,a];
  assert.deepEqual(await get(),[]);
  f.state.jobs.set('saved',{id:'saved',status:'running',sessionId:'member',startedAt:time});
  f.state.liveReader = r => r.live && r.jobId==='saved' && r.started===time
    ? [{kind:'question',incoming:true,number:87,text:q.summary,answer:a.summary,at:time,answeredAt:a.ts}] : [];
  assert.deepEqual(await get(),[[0,1]]);
  f.state.jobs.clear();
  f.cache.entries = [q,a];
  f.row.messages = [{kind:'question',incoming:true,number:87,text:'line one\n│ line two',answer:'yes',
    at:time,answeredAt:'2026-12-10T03:00:04.000Z'}];
  assert.deepEqual(await get(),[[0,1]]);
  for (const other of [{...q,inboxJob:'earlier'},{...q,summary:'quoted'},{...q,promptSource:{...q.promptSource,channel:'instruction'}}]) {
    f.cache.entries = [other,a];
    assert.deepEqual(await get(),[]);
  }
  f.cache.entries = [q,{...a,summary:'no'}];
  assert.deepEqual(await get(),[]);
  f.cache.entries = [q,{...a,ts:time}];
  assert.deepEqual(await get(),[]);
});
