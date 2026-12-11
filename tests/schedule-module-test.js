'use strict';
// Isolated clocks, temporary files and fake model callbacks: no server or real model calls.
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSchedules } = require('../src/server/schedules');

const NOW = '2024-01-01T00:00:00.000Z'; // Monday, 09:00 in Korea.
const kstDay = value => new Date(new Date(value).getTime() + 9 * 3600000).toISOString().slice(0, 10);
function fixture(t, now = NOW) {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(now) });
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-schedule-test-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const state = {
    sessions: { settings: {}, names: {}, schedules: [] }, cache: { entries: [] }, restarting: false,
    language: 'en', seq: 0, events: [], jobs: [], saves: 0, calls: [], attaches: [], refreshes: 0,
    held: 0, released: 0, convs: [], answer: '# Summary', onRefresh: null, attachError: null, askError: null
  };
  const deps = {
    LOG: path.join(base, 'shared.jsonl'), getSessions: () => state.sessions, getCache: () => state.cache,
    isRestarting: () => state.restarting, nextJobId: () => 'schedule-job-' + ++state.seq,
    T: text => text, byLang: (ko, en) => state.language === 'ko' ? ko : en,
    asAgent: agent => ['claude', 'codex', 'antigravity'].includes(agent) ? agent : 'claude',
    asMode: mode => ['safe', 'read-only', 'bypass'].includes(mode) ? mode : 'safe',
    attachToConversation: (job, root, direct) => {
      state.attaches.push({ root, direct });
      if (state.attachError) throw state.attachError;
      job.root = root; job.resumeId = 'previous-session';
    },
    saveSessions: () => { state.saves++; state.events.push(['save']); },
    broadcast: (type, data) => state.events.push([type, data]),
    enqueue: job => { state.jobs.push(job); state.events.push(['enqueue', job.id]); },
    kstDay, refresh: () => { state.refreshes++; if (state.onRefresh) state.onRefresh(); },
    conversationList: all => { assert.equal(all, true); return state.convs; },
    holdWork: reason => {
      state.held++; assert.ok(reason);
      return () => { state.released++; };
    },
    askHaiku: async (...args) => { state.calls.push(args); if (state.askError) throw state.askError; return state.answer; },
    AGENTS: ['claude', 'codex', 'antigravity'], NAME: { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity' }
  };
  const schedule = extra => ({ id: 'daily', name: 'Daily task', text: 'Check this project', cwd: base, agent: 'codex', time: '09:00', enabled: true, ...extra });
  const record = extra => ({ ts: '2023-12-31T23:00:00.000Z', session_id: 'session-a', role: 'user', agent: 'codex', project: 'demo', summary: 'A request', ...extra });
  return { api: createSchedules(deps), state, base, schedule, record };
}

test('Korean calendar crosses UTC midnight and the year, with inclusive last and exclusive next due', t => {
  const { api } = fixture(t);
  const now = new Date('2023-12-31T15:00:00.000Z');
  assert.deepEqual(api.kstParts(now), { y: 2024, m: 1, d: 1, hh: 0, mm: 0, wd: 1 });
  assert.equal(api.lastDue({ time: '00:00' }, now), now.getTime());
  assert.equal(api.nextDue({ time: '00:00' }, now), Date.parse('2024-01-01T15:00:00.000Z'));
  assert.equal(api.lastDue({ time: '00:01' }, now), Date.parse('2023-12-30T15:01:00.000Z'));
});

test('due times honor weekdays, a weekly recurrence, default time and no matching day', t => {
  const { api } = fixture(t);
  const saturday = new Date('2024-01-06T00:00:00.000Z');
  const weekdays = { days: [1, 2, 3, 4, 5] };
  assert.equal(api.lastDue(weekdays, saturday), Date.parse('2024-01-05T00:00:00.000Z'));
  assert.equal(api.nextDue(weekdays, saturday), Date.parse('2024-01-08T00:00:00.000Z'));
  assert.equal(api.lastDue({ days: [1] }, new Date(NOW)), Date.parse(NOW));
  assert.equal(api.nextDue({ days: [1] }, new Date(NOW)), Date.parse('2024-01-08T00:00:00.000Z'));
  assert.equal(api.lastDue({ days: [] }, new Date(NOW)), Date.parse(NOW));
  assert.equal(api.lastDue({ days: [8] }, saturday), null);
  assert.equal(api.nextDue({ time: 'bad' }, saturday), null);
});

test('missed-run policy uses the current settings, with per-schedule precedence and fallback', t => {
  const f = fixture(t);
  assert.deepEqual(f.api.MISSED_CHOICES, ['skip', '1h', '3h', '6h', '12h', '24h', 'always']);
  assert.equal(f.api.missedGraceMs({}), 180000);
  f.state.sessions = { settings: { missedRuns: '6h' }, names: {}, schedules: [] };
  assert.equal(f.api.missedGraceMs({ missed: '' }), 6 * 3600000);
  assert.equal(f.api.missedGraceMs({ missed: '1h' }), 3600000);
  assert.equal(f.api.missedGraceMs({ missed: 'always' }), Infinity);
  assert.equal(f.api.missedGraceMs({ missed: 'skip' }), 180000);
  for (const hours of [3, 12, 24]) assert.equal(f.api.missedGraceMs({ missed: hours + 'h' }), hours * 3600000);
  f.state.sessions.settings.missedRuns = 'invalid';
  assert.equal(f.api.missedGraceMs({ missed: 'invalid' }), 180000);
});

test('missing instructions or folders record an error without creating a job', t => {
  const f = fixture(t);
  for (const extra of [{ text: '' }, { cwd: '' }, { cwd: path.join(f.base, 'missing') }]) {
    const sch = f.schedule(extra);
    assert.equal(f.api.runSchedule(sch, 'manual'), null);
    assert.equal(sch.lastRun, NOW);
    assert.deepEqual(sch.lastResult, { ok: false, error: '폴더나 지시가 비어 있습니다', at: NOW });
  }
  assert.equal(f.state.saves, 3); assert.equal(f.state.jobs.length, 0); assert.equal(f.state.seq, 0);
});

test('scheduled jobs retain options and are marked and announced before being queued', t => {
  const f = fixture(t);
  const sch = f.schedule({ mode: 'read-only', model: 'test-model', effort: 'high' });
  assert.deepEqual(f.api.runSchedule(sch, 'manual'), { jobId: 'schedule-job-1' });
  const { onDone, ...job } = f.state.jobs[0];
  assert.equal(typeof onDone, 'function');
  assert.deepEqual(job, {
    id: 'schedule-job-1', agent: 'codex', text: sch.text, cwd: f.base, mode: 'read-only', model: 'test-model', effort: 'high',
    attachments: [], resumeId: null, fork: false, status: 'new', createdAt: NOW, kind: 'schedule', scheduleId: sch.id, scheduleName: sch.name
  });
  assert.equal(sch.lastRun, NOW);
  assert.deepEqual(f.state.events, [['save'], ['schedule.start', { id: sch.id, name: sch.name, jobId: job.id, why: 'manual' }], ['enqueue', job.id]]);
  f.api.runSchedule(f.schedule({ agent: 'invalid', mode: 'invalid' }), 'manual');
  assert.equal(f.state.jobs[1].id, 'schedule-job-2');
  assert.equal(f.state.jobs[1].agent, 'claude'); assert.equal(f.state.jobs[1].mode, 'safe');
});

test('same-conversation jobs attach and completion uses replaced server state without renaming existing titles', t => {
  const f = fixture(t); const sch = f.schedule({ conv: 'same', root: 'conversation-a' });
  f.api.runSchedule(sch, 'scheduled');
  const job = f.state.jobs[0];
  assert.deepEqual(f.state.attaches, [{ root: 'conversation-a', direct: false }]);
  assert.equal(job.resumeId, 'previous-session');
  const previousSessions = f.state.sessions;
  f.state.sessions = { settings: {}, names: { 'conversation-a': 'Keep my title' }, schedules: [] };
  job.onDone({ ...job, finishedAt: '2024-01-01T00:05:00.000Z', ok: false, error: 'fake failure', sessionId: 'session-new' });
  assert.deepEqual(sch.lastResult, { ok: false, error: 'fake failure', sessionId: 'session-new', at: '2024-01-01T00:05:00.000Z', why: 'scheduled' });
  assert.equal(sch.lastRun, '2024-01-01T00:05:00.000Z');
  assert.equal(f.state.sessions.names['conversation-a'], 'Keep my title');
  assert.deepEqual(previousSessions.names, {});
  assert.deepEqual(f.state.events.at(-1), ['schedule.ran', { id: 'daily', name: 'Daily task', ok: false, error: 'fake failure', root: 'conversation-a' }]);
});

test('new same-conversation runs keep their first root, while fresh runs use a dated name in the current language', t => {
  const f = fixture(t); const same = f.schedule({ conv: 'same', name: '' });
  f.api.runSchedule(same, 'manual');
  const first = f.state.jobs[0];
  f.state.sessions = { settings: {}, names: {}, schedules: [] };
  first.onDone({ ...first, finishedAt: NOW, ok: true, sessionId: 'new-root' });
  assert.equal(same.root, 'new-root'); assert.equal(f.state.sessions.names['new-root'], '◷ Schedule');
  f.state.language = 'ko';
  const fresh = f.schedule({ conv: 'new', name: '' }); f.api.runSchedule(fresh, 'manual');
  const second = f.state.jobs[1]; second.onDone({ ...second, finishedAt: NOW, ok: true, sessionId: 'fresh-root' });
  assert.equal(fresh.root, undefined); assert.equal(f.state.sessions.names['fresh-root'], '◷ 예약 01-01');
  assert.equal(f.state.attaches.length, 0);
});

test('failed conversation attachment starts a fresh job, and completion without a session does not invent a root', t => {
  const f = fixture(t); f.state.attachError = new Error('missing conversation');
  const sch = f.schedule({ conv: 'same', root: 'gone' }); f.api.runSchedule(sch, 'manual');
  const job = f.state.jobs[0]; assert.equal(job.resumeId, null); assert.equal(job.root, undefined);
  job.onDone({ ...job, finishedAt: NOW, ok: false });
  assert.equal(sch.lastResult.sessionId, null); assert.equal(sch.lastResult.error, null);
  assert.deepEqual(f.state.sessions.names, {}); assert.equal(f.state.events.at(-1)[1].root, null);
});

test('ticks honor restart, disabled and already-run schedules, and read a replacement schedule list', t => {
  const f = fixture(t); const sch = f.schedule();
  f.state.sessions.schedules = [sch]; f.state.restarting = true; f.api.tickSchedules();
  assert.equal(f.state.jobs.length, 0); assert.equal(f.state.saves, 0);
  f.state.restarting = false;
  f.state.sessions = { settings: {}, names: {}, schedules: [f.schedule({ enabled: false }), f.schedule({ lastRun: NOW }), f.schedule({ days: [8] })] };
  f.api.tickSchedules(); assert.equal(f.state.jobs.length, 0);
  f.state.sessions.schedules = [f.schedule({ id: 'replacement' })];
  f.api.tickSchedules(); f.api.tickSchedules();
  assert.equal(f.state.jobs.length, 1); assert.equal(f.state.jobs[0].scheduleId, 'replacement');
  assert.equal(f.state.events.find(e => e[0] === 'schedule.start')[1].why, '예정 시각');
});

test('late ticks include the grace boundary, skip a missed due only once and can follow changed settings', t => {
  const f = fixture(t, '2024-01-01T00:03:00.000Z');
  const atBoundary = f.schedule(); f.state.sessions.schedules = [atBoundary]; f.api.tickSchedules();
  assert.equal(f.state.jobs.length, 1); assert.equal(f.state.events.find(e => e[0] === 'schedule.start')[1].why, '놓친 실행 보충');
  t.mock.timers.setTime(Date.parse('2024-01-01T00:03:00.001Z'));
  const late = f.schedule({ id: 'late' }); f.state.sessions.schedules = [late]; f.api.tickSchedules();
  const saves = f.state.saves; f.api.tickSchedules();
  assert.equal(late.skippedDue, Date.parse(NOW)); assert.equal(late.lastResult.ok, false);
  assert.equal(f.state.saves, saves); assert.equal(f.state.jobs.length, 1);
  f.state.sessions.settings.missedRuns = '1h'; f.api.tickSchedules();
  assert.equal(f.state.jobs.length, 2); assert.equal(f.state.jobs[1].scheduleId, 'late');
  f.api.tickSchedules(); assert.equal(f.state.jobs.length, 2);
});

test('an empty digest refreshes records before checking and neither calls a model nor writes a file', async t => {
  const f = fixture(t); f.state.cache.entries = [f.record()];
  f.state.onRefresh = () => { f.state.cache = { entries: [f.record({ ts: '2023-12-31T00:00:00.000Z' })] }; };
  const sch = f.schedule({ kind: 'digest', text: '', cwd: '' });
  assert.deepEqual(await f.api.runSchedule(sch, 'manual'), { error: '지난 24시간 기록이 없습니다' });
  assert.equal(f.state.refreshes, 1); assert.equal(f.state.calls.length, 0); assert.equal(f.state.jobs.length, 0);
  assert.equal(sch.lastRun, NOW); assert.equal(sch.lastResult.ok, false);
  assert.deepEqual(f.state.events.at(-1), ['digest.ready', { date: '2024-01-01', empty: true }]);
  assert.equal(fs.existsSync(f.api.DIGEST_DIR), false); assert.deepEqual(f.api.digestList(), []);
});

test('digests use refreshed records, group conversations, preserve the selected language and save their result', async t => {
  const f = fixture(t);
  f.state.convs = [{ name: 'Project task', members: ['session-a', 'session-b'] }];
  f.state.onRefresh = () => { f.state.cache = { entries: [
    f.record({ ts: '2023-12-31T00:00:00.000Z', summary: 'Excluded boundary' }),
    f.record({ summary: 'Request\n   with spaces' }),
    f.record({ session_id: 'session-b', role: 'assistant', agent: 'claude', summary: 'Finished' }),
    f.record({ session_id: 'fallback-session', role: 'assistant', agent: 'other', summary: 'Fallback' })
  ] }; };
  for (const language of ['en', 'ko']) {
    f.state.language = language;
    const sch = f.schedule({ kind: 'digest' }); const result = await f.api.runDigest(sch, '수동 실행');
    assert.equal(result.ok, true); assert.equal(result.date, '2024-01-01');
    const [prompt, timeout, kind] = f.state.calls.at(-1);
    assert.equal(timeout, 180000); assert.equal(kind, 'digest');
    assert.ok(prompt.includes(language === 'en' ? 'Write "Today\'s work digest" in English Markdown.' : '오늘의 작업 다이제스트'));
    assert.ok(prompt.includes(language === 'en' ? '- User 23:00Z: Request with spaces' : '- 사용자 23:00Z: Request with spaces'));
    assert.equal(prompt.includes('Excluded boundary'), false);
    assert.equal(prompt.split('## Project task (demo)').length, 2);
    assert.ok(prompt.includes('- Claude 23:00Z: Finished')); assert.ok(prompt.includes('## fallback (demo)'));
    assert.ok(result.text.includes(language === 'en' ? '3 records of the last 24 hours, 2 conversations' : '기록 3건, 대화 2개'));
    assert.ok(result.text.includes(language === 'en' ? '(run by hand)' : '(수동 실행)'));
    const written = fs.readFileSync(path.join(f.api.DIGEST_DIR, '2024-01-01.md'), 'utf8');
    assert.equal(written, result.text + '\n');
    assert.deepEqual(sch.lastResult, { ok: true, at: NOW, file: '2024-01-01' });
    assert.deepEqual(f.state.events.at(-1), ['digest.ready', { date: '2024-01-01' }]);
  }
  assert.equal(f.state.held, 2); assert.equal(f.state.released, 2);
});

test('digest prompt bounds each summary and omits whole conversation groups beyond the budget', async t => {
  const f = fixture(t);
  f.state.convs = [{ name: 'First', members: ['first'] }, { name: 'Second', members: ['second'] }, { name: 'Third', members: ['third'] }];
  f.state.cache.entries = [
    ...Array.from({ length: 60 }, () => f.record({ session_id: 'first', summary: 'x'.repeat(500) + 'UNSHOWN' })),
    ...Array.from({ length: 30 }, () => f.record({ session_id: 'second', summary: 'y'.repeat(500) })),
    f.record({ session_id: 'third', summary: 'Third group' })
  ];
  await f.api.runDigest(f.schedule({ kind: 'digest' }), 'manual');
  const prompt = f.state.calls[0][0];
  assert.ok(prompt.includes('## First (demo)')); assert.equal(prompt.includes('UNSHOWN'), false);
  assert.equal(prompt.includes('## Second'), false); assert.equal(prompt.includes('Third group'), false);
  assert.ok(prompt.includes('(2 more conversations left out: too many records)'));
});

test('digest failures release the restart hold on an empty answer and on a rejected model call', async t => {
  const f = fixture(t); f.state.cache.entries = [f.record()]; f.state.answer = null;
  const sch = f.schedule({ kind: 'digest' });
  assert.deepEqual(await f.api.runDigest(sch, 'manual'), { error: '요약 생성 실패(Claude 호출 실패)' });
  assert.equal(sch.lastResult.ok, false); assert.equal(f.state.released, 1);
  assert.equal(fs.existsSync(f.api.DIGEST_DIR), false);
  const failure = new Error('fake model rejection'); f.state.askError = failure;
  await assert.rejects(f.api.runDigest(f.schedule({ kind: 'digest' }), 'manual'), error => error === failure);
  assert.equal(f.state.held, 2); assert.equal(f.state.released, 2);
  assert.equal(f.state.events.some(e => e[0] === 'digest.ready'), false);
});

test('a digest remains protected while awaiting its model and repeated ticks do not start it twice', async t => {
  const f = fixture(t); f.state.cache.entries = [f.record()];
  let finish;
  f.state.answer = new Promise(resolve => { finish = resolve; });
  const sch = f.schedule({ kind: 'digest' }); f.state.sessions.schedules = [sch];
  f.api.tickSchedules(); f.api.tickSchedules();
  assert.equal(sch.lastRun, NOW); assert.equal(f.state.calls.length, 1);
  assert.equal(f.state.held, 1); assert.equal(f.state.released, 0);
  assert.equal(fs.existsSync(f.api.DIGEST_DIR), false);
  finish('# Finished after waiting');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.state.released, 1); assert.equal(sch.lastResult.ok, true);
  f.api.tickSchedules(); assert.equal(f.state.calls.length, 1);
  assert.ok(fs.readFileSync(path.join(f.api.DIGEST_DIR, '2024-01-01.md'), 'utf8').includes('# Finished after waiting'));
});

test('digest listing returns only dated Markdown files newest first with byte sizes', t => {
  const f = fixture(t); assert.deepEqual(f.api.digestList(), []);
  assert.equal(f.api.DIGEST_DIR, path.join(f.base, 'digests'));
  fs.mkdirSync(f.api.DIGEST_DIR);
  for (const [name, body] of [['2024-01-01.md', '한글'], ['2023-12-31.md', 'older'], ['notes.md', 'ignore'], ['2024-01-02.txt', 'ignore']]) fs.writeFileSync(path.join(f.api.DIGEST_DIR, name), body);
  assert.deepEqual(f.api.digestList(), [{ date: '2024-01-01', size: Buffer.byteLength('한글') }, { date: '2023-12-31', size: 5 }]);
});
