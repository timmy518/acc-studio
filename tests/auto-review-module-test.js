'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createAutoReview } = require('../src/server/auto-review');
const { byLang, CONTEXT_END } = require('../src/server/prompts');
const i18n = require('../src/server/i18n');

const AGENTS = ['claude', 'codex', 'antigravity'];
const NAME = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity' };
const job = { id: 'source-job', root: 'linked', sessionId: 'session', cwd: 'project', agent: 'claude', ok: true, text_out: ' Answer ' };

function fixture(overrides = {}) {
  const sessions = { review: { root: { mode: 'both' } }, settings: {} };
  const pending = [], notes = [], enqueued = [], trace = [];
  let serial = 0;
  const api = createAutoReview({
    AGENTS, NAME, sessions, byLang, T: i18n.T, CONTEXT_END,
    rootOf(id) { assert.ok(['linked', 'session'].includes(id)); return 'root'; },
    nextJobId() { return 'review-' + ++serial; },
    lastChoiceFor(root, agent) { assert.equal(root, 'root'); return { model: agent + '-latest', effort: 'medium' }; },
    broadcast(type, data) { notes.push({ type, data }); trace.push('note'); },
    later(ms, reason, callback, root) { pending.push({ ms, reason, callback, root }); trace.push('later'); },
    refresh() { trace.push('refresh'); },
    attachToConversation(review, root, direct) { trace.push('attach'); assert.equal(root, 'root'); assert.equal(direct, false); },
    enqueue(review) { trace.push('enqueue'); enqueued.push(review); },
    ...overrides,
  });
  return { ...api, sessions, pending, notes, enqueued, trace };
}

test('only successful original nonempty answers with a session can start a review', () => {
  const f = fixture();
  for (const patch of [{ ok: false }, { review: true }, { debateId: 'debate' }, { kind: 'team' }, { sessionId: '' }, { text_out: null }, { text_out: '  \n' }]) {
    f.maybeAutoReview({ ...job, ...patch });
  }
  for (const cfg of [null, {}, { mode: 'off' }, { mode: 'other' }]) {
    f.sessions.review.root = cfg;
    f.maybeAutoReview(job);
  }
  assert.deepEqual(f.trace, []);
});

test('the configured reviewer skips its own answers and both mode pairs Claude and Codex', () => {
  for (const mode of [...AGENTS, 'both']) {
    for (const author of AGENTS) {
      const f = fixture();
      f.sessions.review.root = { mode };
      f.maybeAutoReview({ ...job, root: '', agent: author });
      const both = { claude: 'codex', codex: 'claude' };
      const reviewer = mode === 'both' ? both[author] : mode === author ? undefined : mode;
      if (reviewer) {
        assert.equal(f.pending.length, 1);
        f.pending[0].callback();
        assert.equal(f.enqueued[0].agent, reviewer);
      } else {
        assert.deepEqual(f.trace, []);
      }
    }
  }
});

test('each completed turn independently schedules one review for its resolved conversation', () => {
  const f = fixture();
  f.maybeAutoReview(job);
  f.maybeAutoReview({ ...job, id: 'second' });
  assert.deepEqual(f.trace, ['note', 'later', 'note', 'later']);
  assert.deepEqual(f.notes.map(note => [note.type, note.data.jobId]), [['job.note', 'source-job'], ['job.note', 'second']]);
  for (const wait of f.pending) {
    assert.equal(wait.ms, 5000);
    assert.equal(wait.root, 'root');
    assert.equal(wait.reason, i18n.T('자동 검토가 곧 시작됩니다. 끝난 뒤 다시 시작하세요'));
    wait.callback();
  }
  assert.deepEqual(f.trace.slice(4), ['refresh', 'attach', 'enqueue', 'refresh', 'attach', 'enqueue']);
  assert.deepEqual(f.enqueued.map(review => [review.id, review.reviewOf]), [['review-1', 'source-job'], ['review-2', 'second']]);
});

test('safe and readonly jobs capture per-reviewer overrides and last choices before the delay', () => {
  const f = fixture();
  f.sessions.review.root = { mode: 'both', perm: 'safe', models: { codex: 'chosen' }, efforts: { claude: 'low' } };
  f.maybeAutoReview(job);
  f.sessions.review.root = { mode: 'codex', perm: 'write', efforts: { codex: 'high' } };
  f.maybeAutoReview(job);
  for (const wait of f.pending) wait.callback();
  const [first, second] = f.enqueued;
  assert.deepEqual([first.mode, first.model, first.effort], ['safe', 'chosen', 'medium']);
  assert.deepEqual([second.mode, second.model, second.effort], ['readonly', 'codex-latest', 'high']);
  for (const review of f.enqueued) {
    assert.equal(review.cwd, job.cwd);
    assert.deepEqual(review.attachments, []);
    assert.equal(review.resumeId, null);
    assert.equal(review.fork, false);
    assert.equal(review.status, 'new');
    assert.equal(review.kind, 'review');
    assert.equal(review.review, true);
    assert.equal(new Date(review.createdAt).toISOString(), review.createdAt);
  }
});

for (const lang of ['ko', 'en']) {
  test('review prompts and notices use the current language and clip only the answer (' + lang + ')', t => {
    const before = i18n.chosen();
    t.after(() => i18n.setLang(before));
    i18n.setLang(lang);
    const f = fixture();
    const prompt = f.reviewDefault();
    assert.ok(prompt.includes('{who}'));
    assert.ok(prompt.includes(lang === 'en' ? 'Answer in English' : '한국어로 답하라'));
    f.maybeAutoReview(job);
    f.sessions.settings.reviewPrompt = '{who} / {who}';
    const prefix = 'a'.repeat(8000);
    f.maybeAutoReview({ ...job, text_out: '   ' + prefix + 'cut' });
    for (const wait of f.pending) wait.callback();
    const header = lang === 'en' ? "--- Claude's answer ---" : '--- Claude의 답변 ---';
    const end = lang === 'en' ? '--- End ---' : '--- 끝 ---';
    const tag = lang === 'en' ? '[Auto review]' : '[자동 검토]';
    const expected = (answer, instruction) => [header, answer, end, CONTEXT_END, tag + ' ' + instruction].join('\n');
    assert.equal(f.enqueued[0].text, expected('Answer', prompt.replaceAll('{who}', 'Claude')));
    assert.equal(f.enqueued[1].text, expected(prefix, 'Claude / Claude'));
    assert.equal(f.notes[0].data.note, i18n.T`${NAME.codex}의 자동 검토가 잠시 뒤 시작됩니다`);
  });
}

test('a failing delayed refresh, attach, or enqueue ends only that callback', () => {
  for (const failing of ['refresh', 'attachToConversation', 'enqueue']) {
    const order = ['refresh', 'attachToConversation', 'enqueue'];
    const calls = [];
    const callbacks = Object.fromEntries(order.map(name => [name, () => {
      calls.push(name);
      if (name === failing) throw new Error(name);
    }]));
    const f = fixture(callbacks);
    f.maybeAutoReview(job);
    assert.doesNotThrow(f.pending[0].callback);
    assert.deepEqual(calls, order.slice(0, order.indexOf(failing) + 1));
  }
});
