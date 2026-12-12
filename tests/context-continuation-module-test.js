'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createContextContinuation } = require('../src/server/context-continuation');
const { Tin } = require('../src/server/i18n');

function fixture(extra = {}, language = 'en') {
  const sessions = { settings: {}, tcSessions: {} };
  const cache = { entries: [] };
  const notes = [];
  const turnCtx = {
    lastCtxTokens: () => 200000, toc: () => ({ lines: ['one'] }),
    pack: () => ({ text: 'stored pack', tokens: 1800 }),
  };
  const deps = {
    turnCtx, sessions, cache, rootOf: id => 'root-' + id, membersOf: root => new Set([root]),
    findConversation: () => ({ members: ['linked'] }), preStartNote: (job, text) => notes.push({ job, text }),
    T: (...args) => Tin(language, ...args), transcriptOf: () => ({ dropped: 0 }),
    byLang: (ko, en) => language === 'ko' ? ko : en, NAME: { codex: 'Codex' }, hasAgentChatMcp: () => true,
    ...extra,
  };
  return { api: createContextContinuation(deps), sessions, cache, turnCtx, notes };
}

test('context tool visibility follows the job and the latest saved session flags', () => {
  const { api, sessions } = fixture();
  const job = { resumeId: 'saved' };
  assert.equal(api.tcToolOn(job), false);
  sessions.tcSessions.saved = true;
  assert.equal(api.tcToolOn(job), true);
  delete sessions.tcSessions;
  assert.equal(api.tcToolOn(job), false);
  for (const job of [{ contextPack: 'history' }, { crossTc: true }]) {
    assert.equal(api.tcToolOn(job), true);
    assert.equal(fixture({ turnCtx: null }).api.tcToolOn(job), false);
  }
});

test('reset limit reads current settings and switches at the exact threshold', () => {
  const { api, sessions, turnCtx, notes } = fixture();
  for (const [value, want] of [[undefined, 200000], [null, 200000], ['50000', 50000], [-1, 0], ['invalid', 0], [0, 0]]) {
    sessions.settings.contextResetTokens = value;
    assert.equal(api.contextResetLimit(), want);
  }
  sessions.settings.contextResetTokens = 50000;
  const job = { agent: 'codex', resumeId: 'old', interim: 'pending', crossFrom: 'other', cwd: '/work', text: 'Read src/app.js' };
  let tokens = 49999;
  turnCtx.lastCtxTokens = (agent, session) => {
    assert.deepEqual([agent, session], ['codex', 'old']);
    return tokens;
  };
  turnCtx.pack = input => {
    assert.deepEqual(input, { conv: 'root-old', cwd: '/work', project: null, request: job.text, mentions: ['src/app.js'] });
    return { text: 'new pack', tokens: 1800 };
  };
  const before = { ...job };
  api.maybeStartFresh(job);
  assert.deepEqual(job, before);
  tokens++;
  api.maybeStartFresh(job);
  assert.deepEqual(job, { ...before, resumeId: null, freshFrom: 'old', root: 'root-old', members: new Set(['root-old', 'linked']),
    fork: false, interim: null, crossFrom: null, contextPack: 'new pack' });
  assert.equal(notes.length, 1);
  assert.equal(notes[0].job, job);
  assert.match(notes[0].text, /50K/);
  assert.match(notes[0].text, /1\.8K/);
});

test('fresh-session preparation preserves supplied roots and member sets', () => {
  const unexpected = () => assert.fail('already supplied by the job');
  const { api } = fixture({ rootOf: unexpected, membersOf: unexpected, findConversation: unexpected });
  const members = new Set(['first']);
  const job = { resumeId: 'old', root: 'chosen', members };
  api.maybeStartFresh(job);
  assert.equal(job.members, members);
  assert.equal(job.root, 'chosen');
  assert.equal(job.contextPack, 'stored pack');
});

test('disabled, special, and unrecorded sessions keep their original continuation', () => {
  const { api, turnCtx, sessions, notes } = fixture();
  turnCtx.lastCtxTokens = () => assert.fail('ineligible job looked up usage');
  for (const fields of [{ resumeId: '' }, { fork: true }, { forkFrom: 'parent' }, { studio: {} }, { debateId: 'debate' }]) {
    const job = { resumeId: 'old', ...fields };
    const before = { ...job };
    api.maybeStartFresh(job);
    assert.deepEqual(job, before);
  }
  const job = { resumeId: 'old' };
  sessions.settings.contextResetTokens = 0;
  api.maybeStartFresh(job);
  delete sessions.settings.contextResetTokens;
  turnCtx.lastCtxTokens = () => 0;
  api.maybeStartFresh(job);
  turnCtx.lastCtxTokens = () => 200000;
  for (const pack of [() => null, () => ({ text: '' }), () => { throw Error('store unavailable'); }]) {
    turnCtx.pack = pack;
    api.maybeStartFresh(job);
    assert.deepEqual(job, { resumeId: 'old' });
  }
  assert.deepEqual(notes, []);
});

for (const lang of ['ko', 'en']) {
  test('cross-model index keeps the last 60 omitted member entries (' + lang + ')', () => {
    const job = { members: new Set(['m']), crossFrom: 'root', cwd: '/work', project: 'project', text: 'Read src/app.js' };
    const { api, turnCtx, cache } = fixture({ transcriptOf: (...args) => {
      assert.deepEqual(args, [job.members, null, null]);
      return { dropped: 62 };
    } }, lang);
    const row = { session_id: 'm', role: 'user', agent: 'codex', ts: '2025-01-01T12:34:56Z' };
    cache.entries = Array.from({ length: 63 }, (_, index) => ({ ...row, summary: 'entry-' + index }));
    cache.entries[3].role = 'note';
    cache.entries[4].role = 'assistant';
    cache.entries[4].summary = '  first\nsecond    ' + 'x'.repeat(100);
    cache.entries.unshift({ ...row, session_id: 'other', summary: 'unrelated' });
    turnCtx.toc = input => {
      assert.deepEqual(input, { conv: 'root', scope: 'conversation', limit: 1 });
      return { lines: ['version'] };
    };
    turnCtx.pack = input => {
      assert.deepEqual(input, { conv: 'root', cwd: '/work', project: 'project', request: job.text,
        mentions: ['src/app.js'], budget: 2500, intro: false, withRecent: false });
      return { text: 'context pack' };
    };
    api.prepareCross(job);
    const lines = job.crossIndex.split('\n');
    assert.equal(lines.length, 63);
    assert.equal(lines[0], lang === 'ko' ? '[앞부분 목차 · 62개, 가장 오래된 2개는 목차에서도 생략]' : '[Table of contents of the earlier part · 62, the oldest 2 left out of it too]');
    assert.equal(lines[1], '2025-01-01T12:34 ' + (lang === 'ko' ? '사용자' : 'User') + ' → Codex: entry-2');
    assert.equal(lines[2], '2025-01-01T12:34 ' + (lang === 'ko' ? '알림' : 'Note') + ': entry-3');
    assert.equal(lines[3], '2025-01-01T12:34 Codex: first second ' + 'x'.repeat(77));
    assert.match(lines[60], /entry-61$/);
    assert.deepEqual(lines.slice(61), ['', 'context pack']);
    assert.equal(job.crossTc, true);
  });
}

test('a short transcript is left alone and a missing version pack still yields a transcript index', () => {
  const job = { crossFrom: 'root', members: new Set(['m']) };
  fixture().api.prepareCross(job);
  assert.equal(job.crossIndex, undefined);
  for (const extra of [{ turnCtx: null }, { hasAgentChatMcp: () => false }, { turnCtx: { toc: () => ({ lines: [] }) } },
    { turnCtx: { toc: () => { throw Error('unavailable'); } } }]) {
    const { api, cache } = fixture({ transcriptOf: () => ({ dropped: 1 }), ...extra });
    cache.entries.push({ session_id: 'm', ts: '10:00', agent: 'assistant', summary: 'older' });
    const other = { ...job };
    api.prepareCross(other);
    assert.equal(other.crossIndex, '[Table of contents of the earlier part · 1]\n10:00 assistant: older');
    assert.equal(other.crossTc, undefined);
  }
});

test('turn queries forward options, context and defaults to the correct store method', () => {
  const base = { conv: 'root', cwd: '/work', project: undefined };
  for (const [query, method, args] of [
    [{}, 'toc', [{ ...base, scope: 'conversation', limit: undefined, before: null }]],
    [{ op: 'toc', scope: 'project', limit: 4, before: 'earlier' }, 'toc', [{ ...base, scope: 'project', limit: 4, before: 'earlier' }]],
    [{ op: 'version', ref: 12 }, 'version', ['12']],
    [{ op: 'file', file: 'app.js', scope: 'unknown' }, 'file', [{ ...base, scope: 'all', file: 'app.js', symbol: '', limit: undefined }]],
    [{ op: 'search', query: 'term', kind: 'note', scope: 'folder', limit: 2 }, 'search', [{ ...base, scope: 'folder', query: 'term', kind: 'note', limit: 2 }]],
    [{ op: 'open', ref: 'v1', lines: '4-6', head: 4, tail: 6, context: 1, max_tokens: 250 }, 'open',
      [{ ref: 'v1', lines: '4-6', head: 4, tail: 6, context: 1, max_tokens: 250, part: '', grep: '' }]],
    [{ op: 'pack', request: 'Read src/app.js' }, 'pack', [{ ...base, request: 'Read src/app.js', mentions: ['src/app.js'] }]],
    [{ op: 'refs', ref: 123, limit: 3 }, 'refs', [{ ref: '123', limit: 3 }]],
    [{ op: 'stats' }, 'stats', []],
    [{ op: 'steps', job: 'j', seq: 4, clip: 99 }, 'jobSteps', [{ job: 'j', seq: 4, clip: 99 }]],
  ]) {
    const result = { method };
    const turnCtx = { [method]: (...actual) => { assert.deepEqual(actual, args); return result; } };
    assert.equal(fixture({ turnCtx }).api.turnQuery(query, base), result);
  }
  assert.throws(() => fixture({ turnCtx: null }).api.turnQuery({}, base), /store/i);
  assert.throws(() => fixture().api.turnQuery({ op: 'unknown' }, base), /unknown/);
});
