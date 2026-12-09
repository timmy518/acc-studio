'use strict';
// Token-free tests of step ③ of docs/en/design/records-by-conversation.md in the per-turn context store (src/studio/ops/turn-context.js):
// the project column, links between conversations through the files they read and changed (with the exclusion list), the
// project scope over a parent/child family, conversation labels on lines, op refs, the pack's last section and the backfill
// helpers the records migration uses.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const objects = require('../src/studio/core/studio-objects');
const { TurnContext } = require('../src/studio/ops/turn-context');

const FAMILY = { 'alpha': ['alpha', 'beta'], beta: ['beta', 'alpha'], 'gamma': ['gamma'] };
const NAMES = { 'conv-a': '알파 대화', 'conv-b': '베타 대화' };
const resolver = { convName: r => NAMES[r] || null, familyOf: p => FAMILY[p] || [p] };

function fixture(t, { withResolver = true } = {}) {
  const db = new DatabaseSync(':memory:');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-links-'));
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const tc = new TurnContext({ db, objects });
  if (withResolver) tc.setResolver(resolver);
  return { tc, db, dir };
}
let n = 0, tool = 0;
// one finished turn: steps are [action, file, more] with action read | edit
function turn(tc, dir, conv, project, text, steps) {
  const j = { id: 'j' + (++n), agent: 'claude', text, cwd: dir, mode: 'auto', startedAt: new Date(Date.now() - 5000 + n).toISOString(), ...(project === undefined ? {} : { project }) };
  tc.begin(j, { prompt: text, convRoot: conv });
  for (const [action, file, more] of steps || []) {
    const id = 't' + (++tool), abs = path.join(dir, file);
    if (action === 'read') { tc.step(j, { kind: 'tool', tool: 'Read', label: '파일 읽기', id, input: { file_path: abs, ...(more || {}) } }); tc.toolResult(j, id, 'done', 'x'); }
    else {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      const body = (more && more.body) || 'line one\nline two ' + n + '\n';
      fs.writeFileSync(abs, body);
      const input = more && more.edits ? { file_path: abs, edits: more.edits } : { file_path: abs, old_string: 'x', new_string: body.split('\n')[1] };
      tc.step(j, { kind: 'tool', tool: 'Edit', label: '파일 수정', id, input }); tc.toolResult(j, id, 'done', 'The file has been updated');
    }
  }
  j.finishedAt = new Date().toISOString();
  const tid = tc.finish(j, { ok: true, finalText: '답: ' + text, convRoot: conv, labels: {} });
  return { id: tid, v: 'v' + tid.slice(0, 8) };
}
const links = db => db.prepare('SELECT * FROM tc_links ORDER BY rowid').all();

test('the project column: added in place to an older store, indexed, and filled from job.project', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE tc_turns(id TEXT PRIMARY KEY, vcs_id TEXT, job_id TEXT, conv_root TEXT, session_id TEXT, resume_id TEXT, fresh_from TEXT, agent TEXT, model TEXT, effort TEXT, mode TEXT, kind TEXT, cwd TEXT, started_at TEXT, finished_at TEXT, ok INTEGER, error TEXT, request TEXT, prompt_ref TEXT, prompt_bytes INTEGER, answer_ref TEXT, answer_bytes INTEGER, answer_head TEXT, usage_json TEXT, ctx_tokens INTEGER, labels_json TEXT, files_json TEXT, entry_count INTEGER, bytes INTEGER)');
  db.exec("INSERT INTO tc_turns(id, conv_root, started_at) VALUES('old1', 'conv-old', '2026-01-01T00:00:00Z')");
  const tc = new TurnContext({ db, objects });
  new TurnContext({ db, objects }); // a second open skips the ALTER
  assert.ok(db.prepare('PRAGMA table_info(tc_turns)').all().some(c => c.name === 'project'));
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='tc_turns_project'").get());
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tc_links'").get());
  assert.equal(db.prepare("SELECT project FROM tc_turns WHERE id='old1'").get().project, null);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-links-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const a = turn(tc, dir, 'conv-a', 'alpha', 'with a project');
  const b = turn(tc, dir, 'conv-b', undefined, 'without one');
  assert.equal(db.prepare('SELECT project FROM tc_turns WHERE id=?').get(a.id).project, 'alpha');
  assert.equal(db.prepare('SELECT project FROM tc_turns WHERE id=?').get(b.id).project, null);
});

test('a file reference links to the latest change of that file by another conversation, never to its own, never to excluded files', t => {
  const { tc, db, dir } = fixture(t);
  const b1 = turn(tc, dir, 'conv-b', 'beta', '베타가 lib을 고침', [['edit', 'src/lib.js'], ['edit', 'own.js']]);
  const a1 = turn(tc, dir, 'conv-a', 'alpha', '알파가 lib을 읽고 고침', [['read', 'src/lib.js', { offset: 3, limit: 5 }], ['edit', 'src/lib.js']]);
  let ls = links(db);
  assert.equal(ls.length, 2, JSON.stringify(ls));
  assert.deepEqual(ls.map(l => [l.from_turn, l.from_seq, l.to_turn, l.kind, l.line_start, l.line_end]), [[a1.id, 1, b1.id, 'read-ref', 3, 7], [a1.id, 2, b1.id, 'edit-ref', 2, 2]]);
  assert.equal(ls[0].file_key, path.join(dir, 'src/lib.js').replace(/\\/g, '/').toLowerCase());
  // b reads lib.js again: the latest change by another conversation is a1's; own.js was only changed by b itself
  const b2 = turn(tc, dir, 'conv-b', 'beta', '베타가 다시 읽음', [['read', 'src/lib.js'], ['read', 'own.js']]);
  ls = links(db).filter(l => l.from_turn === b2.id);
  assert.deepEqual(ls.map(l => [l.from_seq, l.to_turn, l.kind]), [[1, a1.id, 'read-ref']]);
  // one link per (from turn, seq, to turn, file) even when one entry changes the file in several places
  const a2 = turn(tc, dir, 'conv-a', 'alpha', '여러 곳 고침', [['edit', 'own.js', { body: 'aa\nbb\ncc\n', edits: [{ old_string: '1', new_string: 'aa' }, { old_string: '2', new_string: 'cc' }] }]]);
  assert.equal(links(db).filter(l => l.from_turn === a2.id).length, 1);
  // excluded files: notes, memory, handoff, uploads, session logs
  const excluded = ['README.md', 'docs/readme.txt', 'CLAUDE.md', 'AGENTS.md', 'MEMORY.md', '.agentchat-project.json', 'logs/s.jsonl', 'x/.claude/projects/p/a.md', 'x/memory/note.md', 'x/handoff/h.md', 'x/uploads/u.png'];
  turn(tc, dir, 'conv-b', 'beta', '메모 고침', excluded.map(f => ['edit', f]));
  const a3 = turn(tc, dir, 'conv-a', 'alpha', '메모 읽음', excluded.map(f => ['read', f]));
  assert.equal(links(db).filter(l => l.from_turn === a3.id).length, 0);
  assert.equal(tc.linkable('c:/w/src/readme-notes.js'), false);
  assert.equal(tc.linkable('c:/w/src/memoryx.js'), true);
  // a turn without a conversation makes no link
  const before = links(db).length;
  turn(tc, dir, null, null, '대화 없음', [['read', 'src/lib.js']]);
  assert.equal(links(db).length, before);
});

test('only a latest change by another conversation links: after my own later change nothing links, and backfill judges each reference at its time', t => {
  const { tc, db, dir } = fixture(t);
  const b1 = turn(tc, dir, 'conv-b', 'beta', '베타가 g를 고침', [['edit', 'g.js']]);
  const a1 = turn(tc, dir, 'conv-a', 'alpha', '알파가 g를 읽음', [['read', 'g.js']]);      // latest change is b1's: link
  const a2 = turn(tc, dir, 'conv-a', 'alpha', '알파가 g를 고침', [['edit', 'g.js']]);      // still b1's before this change: link
  const a3 = turn(tc, dir, 'conv-a', 'alpha', '알파가 g를 다시 읽음', [['read', 'g.js']]); // latest is a2's (own): none
  const a4 = turn(tc, dir, 'conv-a', 'alpha', '읽고 고치고 읽음', [['read', 'g.js'], ['edit', 'g.js'], ['read', 'g.js']]);
  const b2 = turn(tc, dir, 'conv-b', 'beta', '베타가 다시 읽음', [['read', 'g.js']]);              // latest is a4's: link to a4
  const want = [[a1.id, 1, b1.id, 'read-ref'], [a2.id, 1, b1.id, 'edit-ref'], [b2.id, 1, a4.id, 'read-ref']];
  const got = () => links(db).map(l => [l.from_turn, l.from_seq, l.to_turn, l.kind]);
  assert.deepEqual(got(), want);
  assert.equal(links(db).filter(l => l.from_turn === a3.id || l.from_turn === a4.id).length, 0);
  db.exec('DELETE FROM tc_links');
  assert.equal(tc.backfillLinks().created, 3);
  assert.deepEqual(got(), want);
  assert.equal(tc.backfillLinks().created, 0);
});

test('project scope covers the family, labels other conversations, and falls back to the conversation without a project', t => {
  const { tc, dir } = fixture(t);
  const b1 = turn(tc, dir, 'conv-b', 'beta', '베타 작업 shared marker', [['edit', 'src/lib.js']]);
  const a1 = turn(tc, dir, 'conv-a', 'alpha', '알파 작업 shared marker', [['read', 'src/lib.js']]);
  const c1 = turn(tc, dir, 'conv-c-0123456789', 'gamma', '감마 작업 shared marker', [['read', 'src/lib.js']]);
  const d1 = turn(tc, dir, 'conv-d', undefined, '미지정 대화 shared marker');

  const conv = tc.toc({ conv: 'conv-a' });
  assert.equal(conv.lines.length, 1);
  assert.equal(conv.lines[0], tc.turnLine(tc.resolveTurn(a1.v))); // the conversation scope is as before: no label

  const proj = tc.toc({ conv: 'conv-a', project: 'alpha', scope: 'project' });
  assert.equal(proj.lines.length, 2, JSON.stringify(proj));
  assert.ok(proj.lines.some(l => l.startsWith(b1.v) && l.endsWith(' [베타 대화]')));
  assert.ok(proj.lines.some(l => l.startsWith(a1.v) && !/\[알파 대화\]|\[베타 대화\]/.test(l)));
  assert.ok(!proj.lines.some(l => l.startsWith(c1.v)));
  // the child sees its parent too; without a project argument the conversation's last recorded project is used
  assert.equal(tc.toc({ conv: 'conv-b', project: 'beta', scope: 'project' }).lines.length, 2);
  assert.equal(tc.toc({ conv: 'conv-a', scope: 'project' }).lines.length, 2);
  assert.equal(tc.toc({ conv: 'conv-c-0123456789', scope: 'project' }).lines.length, 1);
  // no project: the same as the conversation scope
  assert.deepEqual(tc.toc({ conv: 'conv-d', scope: 'project' }).lines, tc.toc({ conv: 'conv-d' }).lines);
  assert.deepEqual(tc.toc({ conv: 'conv-a', project: null, scope: 'project' }).lines, conv.lines);
  // all: an unnamed conversation shows its first 8 characters
  const all = tc.toc({ conv: 'conv-a', scope: 'all' });
  assert.equal(all.lines.length, 4);
  assert.ok(all.lines.some(l => l.startsWith(c1.v) && l.endsWith(' [conv-c-0]')));
  assert.ok(all.lines.some(l => l.startsWith(d1.v) && l.endsWith(' [conv-d]')));

  // file (scope all by default) and search label lines of other conversations
  const f = tc.file({ file: 'src/lib.js', conv: 'conv-a' });
  assert.ok(f.lines.some(l => l.startsWith(b1.v + '#1') && l.endsWith(' [베타 대화]')), JSON.stringify(f));
  assert.ok(f.lines.some(l => l.startsWith(a1.v + '#1') && !l.endsWith(']')));
  assert.equal(tc.file({ file: 'src/lib.js', conv: 'conv-a', project: 'alpha', scope: 'project' }).lines.length, 2);
  assert.equal(tc.file({ file: 'src/lib.js', conv: 'conv-a', scope: 'conversation' }).lines.every(l => !l.endsWith(']')), true);
  const s = tc.search({ query: 'shared marker', conv: 'conv-a', project: 'alpha', scope: 'project' });
  assert.equal(s.lines.length, 2, JSON.stringify(s));
  assert.ok(s.lines.some(l => l.startsWith(b1.v) && l.endsWith(' [베타 대화]')));
  assert.ok(tc.search({ query: 'shared marker', conv: 'conv-a' }).lines.every(l => !l.endsWith(' [베타 대화]')));

  // the default resolver knows only ids: the family is the project itself, names are root8
  const bare = new TurnContext({ db: tc.db, objects });
  assert.equal(bare.toc({ conv: 'conv-a', project: 'alpha', scope: 'project' }).lines.length, 1);
  assert.ok(bare.toc({ conv: 'conv-a', scope: 'all' }).lines.some(l => l.endsWith(' [conv-b]')));
  // a resolver that throws does not break reading
  bare.setResolver({ convName: () => { throw Error('x'); }, familyOf: () => { throw Error('y'); } });
  assert.equal(bare.toc({ conv: 'conv-a', project: 'alpha', scope: 'project' }).lines.length, 1);
});

test('refs shows what a version took from other conversations and what they took from it', t => {
  const { tc, dir } = fixture(t);
  const b1 = turn(tc, dir, 'conv-b', 'beta', '베타가 고침', [['edit', 'src/lib.js']]);
  const a1 = turn(tc, dir, 'conv-a', 'alpha', '알파가 읽음', [['read', 'src/lib.js', { offset: 10, limit: 11 }]]);
  const out = tc.refs({ ref: a1.v });
  assert.equal(out.outgoing, 1);
  assert.equal(out.lines[0], `${a1.v}#1  참조: 대화 베타 대화의 ${b1.v} · src/lib.js 10~20줄 (읽음)`);
  const inc = tc.refs({ ref: b1.v });
  assert.equal(inc.incoming, 1);
  assert.equal(inc.lines[0], `${b1.v}  참조됨: 대화 알파 대화의 ${a1.v}#1 · src/lib.js 10~20줄 (읽음)`);
  const none = tc.refs({ ref: turn(tc, dir, 'conv-a', 'alpha', '아무것도 안 봄').v });
  assert.equal(none.lines.length, 0);
  assert.match(none.note, /참조가 없습니다/);
});

test('the pack ends with the other conversations of the project family, the first part the budget drops', t => {
  const { tc, dir } = fixture(t);
  for (let i = 0; i < 8; i++) turn(tc, dir, 'conv-b', 'beta', '베타 작업 ' + i);
  turn(tc, dir, 'conv-c', 'gamma', '감마 작업');
  turn(tc, dir, 'conv-a', 'alpha', '알파 작업', [['read', 'a.js']]);
  const p = tc.pack({ conv: 'conv-a', cwd: dir, project: 'alpha' });
  const at = p.text.lastIndexOf('[같은 프로젝트의 다른 대화]');
  assert.ok(at > 0 && p.text.indexOf('\n\n', at) < 0, p.text); // the last section
  const sec = p.text.slice(at).split('\n').slice(1);
  assert.equal(sec.length, 6);
  assert.ok(sec.every(l => l.endsWith(' [베타 대화]')), sec.join('\n'));
  assert.ok(/베타 작업 7/.test(sec[5]) && /베타 작업 2/.test(sec[0]));
  assert.ok(!/감마/.test(p.text));
  // a budget one token short drops this section first and keeps the rest
  const cut = tc.pack({ conv: 'conv-a', cwd: dir, project: 'alpha', budget: p.tokens - 1 });
  assert.ok(!cut.text.includes('[같은 프로젝트의 다른 대화]') && cut.text.includes('[버전 목차'), cut.text);
  // no project, no section
  assert.ok(!tc.pack({ conv: 'conv-a', cwd: dir, project: null }).text.includes('[같은 프로젝트의 다른 대화]'));
  assert.ok(!tc.pack({ conv: 'conv-d', cwd: dir }).text.includes('[같은 프로젝트의 다른 대화]'));
});

test('backfill helpers fill projects and links of older records and can run again', t => {
  const { tc, db, dir } = fixture(t);
  const b1 = turn(tc, dir, 'conv-b', undefined, '베타가 고침', [['edit', 'src/lib.js'], ['edit', 'README.md']]);
  const a1 = turn(tc, dir, 'conv-a', undefined, '알파가 읽음', [['read', 'src/lib.js'], ['read', 'README.md']]);
  const b2 = turn(tc, dir, 'conv-b', 'beta', '베타가 다시 읽음', [['read', 'src/lib.js']]);
  const made = links(db).map(l => [l.from_turn, l.to_turn, l.kind]);
  assert.deepEqual(made, [[a1.id, b1.id, 'read-ref']]); // b2 has no link: a1 never changed lib.js
  db.exec('DELETE FROM tc_links');
  const r1 = tc.backfillLinks();
  assert.equal(r1.created, 1); assert.equal(r1.done, true); assert.ok(r1.scanned >= 5);
  assert.deepEqual(links(db).map(l => [l.from_turn, l.to_turn, l.kind]), made);
  assert.equal(tc.backfillLinks().created, 0);
  // in chunks
  db.exec('DELETE FROM tc_links');
  let after = 0, created = 0, rounds = 0, r;
  do { r = tc.backfillLinks({ limit: 2, after }); after = r.last; created += r.created; rounds++; } while (!r.done && rounds < 20);
  assert.equal(created, 1); assert.ok(rounds >= 3);

  assert.equal(tc.setProjectForConversation('conv-b', 'beta'), 1); // b2 already had one
  assert.equal(tc.setProjectForConversation('conv-b', 'other'), 0);
  assert.equal(db.prepare('SELECT project FROM tc_turns WHERE id=?').get(b1.id).project, 'beta');
  assert.equal(tc.setProjectForConversation('conv-a', 'alpha'), 1);
  assert.equal(tc.setProjectForConversation('', 'x'), 0);
  assert.equal(tc.toc({ conv: 'conv-a', scope: 'project' }).lines.length, 3);
  assert.ok(b2);
});

test('setProjectForConversation fills only empty projects by default and moves every turn with overwrite', t => {
  const { tc, db, dir } = fixture(t);
  const a1 = turn(tc, dir, 'conv-a', 'alpha', '옛 프로젝트');
  const a2 = turn(tc, dir, 'conv-a', undefined, '미지정');
  const b1 = turn(tc, dir, 'conv-b', 'beta', '다른 대화');
  const proj = id => db.prepare('SELECT project FROM tc_turns WHERE id=?').get(id).project;
  assert.equal(tc.setProjectForConversation('conv-a', 'gamma'), 1);
  assert.deepEqual([proj(a1.id), proj(a2.id)], ['alpha', 'gamma']);
  assert.equal(tc.setProjectForConversation('conv-a', 'beta', { overwrite: true }), 2);
  assert.deepEqual([proj(a1.id), proj(a2.id), proj(b1.id)], ['beta', 'beta', 'beta']);
  assert.equal(tc.setProjectForConversation('conv-a', 'beta', { overwrite: true }), 0); // nothing left to move
  assert.equal(tc.setProjectForConversation('conv-b', 'alpha', {}), 0);
  assert.equal(proj(b1.id), 'beta');
  assert.equal(tc.setProjectForConversation('conv-a', null, { overwrite: true }), 0);
});

test('the link lookup uses the (file_key, at) index as a range and backfill scales linearly', t => {
  const { tc, db } = fixture(t);
  const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT r.turn_id, t.conv_root FROM tc_file_refs r JOIN tc_turns t ON t.id=r.turn_id
    WHERE r.file_key=? AND r.at<=? AND r.action='edit' AND (r.at<? OR (r.at=? AND r.rowid<?)) ORDER BY r.at DESC, r.rowid DESC LIMIT 1`)
    .all('k', 'x', 'x', 'x', 1).map(r => r.detail);
  console.log('plan: ' + plan.join(' | '));
  assert.ok(plan.some(d => /SEARCH r USING INDEX tc_refs_file \(file_key=\? AND at<\?\)/.test(d)), plan.join(' | '));
  assert.ok(!plan.some(d => /TEMP B-TREE/.test(d)), plan.join(' | '));
  // 20k edits of one file alternating between two conversations: every reference links to the one before it
  const N = 20000, key = 'c:/w/src/big.js';
  db.prepare("INSERT INTO tc_turns(id, conv_root, started_at) VALUES('ta','conv-a','2026-01-01T00:00:00Z'),('tb','conv-b','2026-01-01T00:00:00Z')").run();
  const ins = db.prepare("INSERT INTO tc_file_refs(turn_id, seq, file, file_key, action, at) VALUES(?,?,?,?,'edit',?)");
  const base = Date.parse('2026-01-01T00:00:00Z');
  tc.tx(() => { for (let i = 0; i < N; i++) ins.run(i % 2 ? 'tb' : 'ta', i, key, key, new Date(base + Math.floor(i / 2) * 1000).toISOString()); }); // pairs share a time
  const t0 = process.hrtime.bigint();
  const r = tc.backfillLinks();
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  console.log(`backfill of ${N} references on one file: ${ms.toFixed(0)} ms`);
  assert.equal(r.scanned, N);
  assert.equal(r.created, N - 1);
  assert.ok(ms < 5000, `backfill took ${ms} ms`);
});
