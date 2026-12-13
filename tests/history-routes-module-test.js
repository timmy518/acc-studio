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
      turnStepStore: { read: id => store.get(id) || [] }, endedFields: r => ({ ok: r.ok }),
      claudeStepOf: () => ({}), turnStepsFor: ids => [...ids].flatMap(id => (store.get(id) || []).map(r => ({ ...r }))),
    },
    jobs: state.jobs, jobRoot: j => j.root,
    versions: {
      conversationRuns: () => state.runs.slice(), active: new Set(),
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
  return { ...routes, send, state, events, row, of: k => events.filter(e => e[0] === k) };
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
