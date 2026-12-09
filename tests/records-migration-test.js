'use strict';
// Token-free tests of step ⑤ of docs/en/design/records-by-conversation.md (src/projects/records-migration.js): conversation assignments
// (user list, existing assignment kept, majority of changed files), the project column and links of older turns, the check of
// auto-push commits against the turns that really changed each file, the report, idempotency and a failed run left unapplied.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const objects = require('../src/studio/core/studio-objects');
const { TurnContext } = require('../src/studio/ops/turn-context');
const { ProjectRegistry } = require('../src/projects/project-registry');
const { runRecordsMigration } = require('../src/projects/records-migration');

const STUDIO = '11111111-2222-4333-8444-555555555555';
const BREACH = '66666666-7777-4888-8999-000000000000';
// the seed and the user's assignments a projects.local.json would hold (src/projects/local-seed.js)
const SEED = [{ id: 'studio', name: 'Studio', parent: null, paths: [] }, { id: 'archive', name: 'Archive', parent: null, paths: [] }];
const USER_ASSIGN = { [STUDIO]: 'studio', [BREACH]: 'archive' };
process.env.AGENTCHAT_PROJECTS_SEED = path.join(os.tmpdir(), 'no-such-projects-seed.json');
const RUN_A1 = 'aaaa1111-0000-4000-8000-000000000001';
const RUN_B1 = 'bbbb2222-0000-4000-8000-000000000002';
const RUN_A2 = 'aaaa3333-0000-4000-8000-000000000003';

function gitIn(cwd, args, date) {
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
  if (date) { env.GIT_AUTHOR_DATE = date; env.GIT_COMMITTER_DATE = date; }
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', windowsHide: true });
}
const write = (f, s) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s); };

function fixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rec-mig-')));
  const db = new DatabaseSync(path.join(dir, 'wv.sqlite'));
  t.after(() => { try { db.close(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); });
  const repo = path.join(dir, 'repo'), other = path.join(dir, 'other');
  fs.mkdirSync(repo); fs.mkdirSync(other);
  db.exec(`CREATE TABLE runs (id TEXT PRIMARY KEY, folder TEXT NOT NULL, project TEXT NOT NULL, parent TEXT, started TEXT NOT NULL, initial TEXT NOT NULL, final TEXT);
    CREATE TABLE registered_projects (project_id TEXT PRIMARY KEY, folder TEXT NOT NULL UNIQUE, name TEXT NOT NULL, materials_dir TEXT, github_repo TEXT, auto_push INTEGER NOT NULL DEFAULT 0, nas_catalog_dir TEXT, created TEXT NOT NULL, meta TEXT NOT NULL DEFAULT '{}');`);
  const tc = new TurnContext({ db, objects });
  const registry = new ProjectRegistry(db);
  registry.upsertGroup({ id: 'alpha', name: '알파' }); registry.addPath('alpha', repo, 'main');
  registry.upsertGroup({ id: 'beta', name: '베타' }); registry.addPath('beta', other, 'main');
  // 'archive' is seeded by step A; the user's earlier choice (beta) must survive
  registry.setConvProject(BREACH, 'beta', 'user');

  const turn = (id, conv, { vcs = null, job = null, at }) => db.prepare('INSERT INTO tc_turns(id, vcs_id, job_id, conv_root, agent, cwd, started_at, request, entry_count, bytes) VALUES(?,?,?,?,?,?,?,?,0,0)')
    .run(id, vcs, job, conv, 'claude', repo, at, 'req ' + id);
  let seq = 0;
  const ref = (turnId, file, action, at) => db.prepare('INSERT INTO tc_file_refs(turn_id, seq, file, file_key, action, at) VALUES(?,?,?,?,?,?)')
    .run(turnId, ++seq, file.replace(/\\/g, '/'), file.replace(/\\/g, '/').toLowerCase(), action, at);
  const run = (id, started, initial) => db.prepare('INSERT INTO runs(id, folder, project, parent, started, initial) VALUES(?,?,?,?,?,?)').run(id, repo, 'p', null, started, JSON.stringify(initial));

  // conv-a: TA1 edits x, y (alpha) and z (beta) → alpha 2/3; TA2 (linked through its job) edits x again between the commits
  turn('ta1', 'conv-a', { vcs: RUN_A1, at: '2026-01-01T09:00:00.000Z' });
  ref('ta1', path.join(repo, 'x.js'), 'edit', '2026-01-01T09:30:00.000Z');
  ref('ta1', path.join(repo, 'y.js'), 'edit', '2026-01-01T09:31:00.000Z');
  ref('ta1', path.join(other, 'z.js'), 'edit', '2026-01-01T09:32:00.000Z');
  turn('ta2', 'conv-a', { job: 'job-a2', at: '2026-01-01T10:35:00.000Z' });
  ref('ta2', path.join(repo, 'x.js'), 'edit', '2026-01-01T10:40:00.000Z');
  // conv-b: TB1 edits w (alpha) and q, r (beta) → beta 2/3; reads x after conv-a changed it (a link)
  turn('tb1', 'conv-b', { vcs: RUN_B1, at: '2026-01-01T10:20:00.000Z' });
  ref('tb1', path.join(repo, 'w.js'), 'edit', '2026-01-01T10:30:00.000Z');
  ref('tb1', path.join(other, 'q.js'), 'edit', '2026-01-01T10:31:00.000Z');
  ref('tb1', path.join(other, 'r.js'), 'edit', '2026-01-01T10:32:00.000Z');
  ref('tb1', path.join(repo, 'x.js'), 'read', '2026-01-01T10:50:00.000Z');
  // conv-c: one edit only → stays unassigned; conv-d: 1 alpha + 1 beta → no 60% majority
  turn('tc1', 'conv-c', { at: '2026-01-01T08:00:00.000Z' });
  ref('tc1', path.join(repo, 'c.js'), 'edit', '2026-01-01T08:10:00.000Z');
  turn('td1', 'conv-d', { at: '2026-01-01T08:00:00.000Z' });
  ref('td1', path.join(repo, 'd.js'), 'edit', '2026-01-01T08:10:00.000Z');
  ref('td1', path.join(other, 'd.js'), 'edit', '2026-01-01T08:11:00.000Z');

  run(RUN_A1, '2026-01-01T09:00:00.000Z', { job: 'job-a1' });
  run(RUN_B1, '2026-01-01T10:20:00.000Z', { job: 'job-b1' });
  run(RUN_A2, '2026-01-01T10:35:00.000Z', { job: 'job-a2' });

  gitIn(repo, ['init', '-q']);
  write(path.join(repo, 'x.js'), '1'); write(path.join(repo, 'y.js'), '1'); write(path.join(repo, '.agentchat-project.json'), '{}');
  gitIn(repo, ['add', '-A']); gitIn(repo, ['commit', '-q', '-m', 'auto-push turn aaaa1111 · conv conv-a · claude'], '2026-01-01T10:00:00Z');
  write(path.join(repo, 'w.js'), '1'); write(path.join(repo, 'x.js'), '2'); write(path.join(repo, 'u.txt'), '?');
  gitIn(repo, ['add', '-A']); gitIn(repo, ['commit', '-q', '-m', 'auto-push turn bbbb2222'], '2026-01-01T11:00:00Z');
  const sha2 = gitIn(repo, ['rev-parse', 'HEAD']).trim();

  const conversations = [
    { root: 'conv-a', name: '대화 A', cwd: repo, sessions: ['conv-a'] },
    { root: 'conv-b', name: '대화 B', cwd: repo, sessions: ['conv-b'] },
    { root: STUDIO, name: '스튜디오 대화', cwd: repo, sessions: [STUDIO] },
    { root: BREACH, name: '유출 대화', cwd: other, sessions: [BREACH] },
  ];
  const logs = [];
  const opts = { db, tc, registry, conversations, repos: [{ projectId: 'repo', folder: repo }], stateDir: path.join(dir, 'state'), log: m => logs.push(m), seed: SEED, userAssign: USER_ASSIGN, nameAssign: {} };
  return { dir, db, tc, registry, repo, other, sha2, opts, logs };
}

test('records migration: assignments, backfill, commit corrections, report, idempotency', async t => {
  const f = fixture(t);
  const rep = await runRecordsMigration(f.opts);
  assert.ok(rep, 'report returned: ' + f.logs.join('\n'));
  const cp = root => f.registry.convProject(root);
  // user list (group seeded in step A)
  assert.equal(cp(STUDIO).group_id, 'studio');
  assert.equal(cp(STUDIO).set_by, 'user');
  // existing assignment kept
  assert.equal(cp(BREACH).group_id, 'beta');
  // auto by majority
  assert.equal(cp('conv-a').group_id, 'alpha'); assert.equal(cp('conv-a').set_by, 'auto');
  assert.equal(cp('conv-b').group_id, 'beta');
  assert.equal(cp('conv-c'), null);
  assert.equal(cp('conv-d'), null);
  // project column filled
  const proj = id => f.db.prepare('SELECT project FROM tc_turns WHERE id=?').get(id).project;
  assert.equal(proj('ta1'), 'alpha'); assert.equal(proj('ta2'), 'alpha'); assert.equal(proj('tb1'), 'beta'); assert.equal(proj('tc1'), null);
  // links backfilled: conv-b's read of x → conv-a's ta2
  const links = f.db.prepare('SELECT from_turn, to_turn, kind FROM tc_links').all();
  assert.deepEqual(links.map(l => ({ ...l })), [{ from_turn: 'tb1', to_turn: 'ta2', kind: 'read-ref' }]);
  // exactly one correction: the second commit; x.js came from ta2 (conv-a), u.txt unknown, w.js ok
  const rows = f.db.prepare('SELECT * FROM record_corrections').all();
  assert.equal(rows.length, 1);
  const r = rows[0];
  assert.equal(r.kind, 'auto-push-commit'); assert.equal(r.target, f.sha2); assert.equal(r.named_turn, RUN_B1);
  assert.deepEqual(JSON.parse(r.actual_json), { 'x.js': [{ turn: 'ta2', conv: 'conv-a', convName: '대화 A' }] });
  assert.deepEqual(JSON.parse(r.unknown_json), ['u.txt']);
  assert.match(r.note, /이름: 대화 B\(conv-b\) · 실제: 대화 A\(conv-a\) · 출처 불명 1개/);
  assert.equal(rep.counts.commits, 2); assert.equal(rep.counts.projectFileSkipped, 1);
  assert.equal(rep.counts.ok, 3); assert.equal(rep.counts.actual, 1); assert.equal(rep.counts.unknown, 1);
  // report
  const text = fs.readFileSync(path.join(f.opts.stateDir, 'records-migration-report.md'), 'utf8');
  assert.equal(text, rep.text);
  assert.match(text, /git 기록은 고치지 않았습니다/);
  assert.match(text, /대화 A \(conv-a\) → alpha · auto · 고친 파일 기록 4건 중 3건\(75%\)/);
  assert.match(text, /스튜디오 대화 \(11111111\) → studio · user · 사용자 확인/);
  assert.match(text, /유출 대화 \(66666666\) → beta · user · 이미 지정됨/);
  assert.match(text, new RegExp(f.sha2.slice(0, 8) + ' \\(repo\\) "auto-push turn bbbb2222" · 이름의 턴 vbbbb2222 · 대화 대화 B\\(conv-b\\)'));
  assert.match(text, /x\.js → vta2 대화 A\(conv-a\)/);
  assert.match(text, /u\.txt → 출처 불명/);
  const mig = f.db.prepare('SELECT id, report FROM migrations ORDER BY id').all();
  assert.deepEqual(mig.map(m => m.id), ['projects-seed-v1', 'records-v1']);
  assert.equal(mig[1].report, rep.text);
  // second run changes nothing
  const snap = () => JSON.stringify(['conv_projects', 'tc_links', 'record_corrections', 'migrations', 'project_groups', 'project_paths']
    .map(tb => f.db.prepare(`SELECT * FROM ${tb} ORDER BY 1`).all()).concat([f.db.prepare('SELECT id, project FROM tc_turns ORDER BY id').all()]));
  const before = snap();
  assert.equal(await runRecordsMigration(f.opts), null);
  assert.equal(snap(), before);
  // git history untouched
  assert.equal(gitIn(f.repo, ['rev-parse', 'HEAD']).trim(), f.sha2);
});

test('records migration: one group lookup per folder, run lookup by primary-key range', async t => {
  const f = fixture(t);
  const calls = [];
  const spy = Object.create(f.registry);
  spy.groupOfPath = p => { calls.push(p); return f.registry.groupOfPath(p); };
  // decoys around the prefix: neither may be taken for run aaaa1111
  f.db.prepare('INSERT INTO runs(id, folder, project, parent, started, initial) VALUES(?,?,?,?,?,?)').run('aaaa1110-ffff-4000-8000-000000000009', f.repo, 'p', null, '2026-01-01T09:59:00.000Z', '{}');
  f.db.prepare('INSERT INTO runs(id, folder, project, parent, started, initial) VALUES(?,?,?,?,?,?)').run('aaaa1112-0000-4000-8000-000000000009', f.repo, 'p', null, '2026-01-01T09:59:00.000Z', '{}');
  const rep = await runRecordsMigration({ ...f.opts, registry: spy });
  assert.ok(rep, f.logs.join('\n'));
  // conv-a, conv-b and conv-d touch files in two folders only (conv-c has a single edit and is never looked up)
  assert.equal(calls.length, 2, JSON.stringify(calls));
  assert.equal(f.registry.convProject('conv-a').group_id, 'alpha');
  assert.equal(f.registry.convProject('conv-b').group_id, 'beta');
  assert.equal(rep.counts.runMissing, 0);
  assert.equal(rep.counts.corrected, 1);
  const plan = f.db.prepare('EXPLAIN QUERY PLAN SELECT id, started, initial FROM runs WHERE id >= ? AND id < ? ORDER BY started DESC')
    .all('aaaa1111', 'aaaa1111' + String.fromCharCode(0xffff)).map(r => r.detail).join(' | ');
  assert.match(plan, /SEARCH runs USING INDEX sqlite_autoindex_runs_1 \(id>\? AND id<\?\)/);
});

test('records migration: run records listing another conversation\'s file get a run-changes correction', async t => {
  const f = fixture(t);
  const setFinal = (id, final) => f.db.prepare('UPDATE runs SET final=? WHERE id=?').run(JSON.stringify(final), id);
  const addRun = (id, started, initial, final) => f.db.prepare('INSERT INTO runs(id, folder, project, parent, started, initial, final) VALUES(?,?,?,?,?,?,?)')
    .run(id, f.repo, 'p', null, started, JSON.stringify(initial), JSON.stringify(final));
  // conv-b's run (open 10:20–10:55) recorded the whole folder diff: its own w.js, conv-a's x.js (ta2 at 10:40), y.js (conv-a's ta1
  // at 09:31, before the run opened → unknown), an unknown v.txt and the project file
  setFinal(RUN_B1, { at: '2026-01-01T10:55:00.000Z', ok: true, changes: [
    { file: 'w.js', change: 'added' }, { file: 'x.js', change: 'modified' }, { file: 'y.js', change: 'modified' },
    { file: 'v.txt', change: 'added' }, { file: '.agentchat-project.json', change: 'modified' }] });
  // conv-a's first run: only its own files → no row
  setFinal(RUN_A1, { at: '2026-01-01T09:59:00.000Z', ok: true, changes: [{ file: 'x.js', change: 'modified' }, { file: 'y.js', change: 'modified' }] });
  // made by the attribution code → not checked; no turn record → counted and skipped
  addRun('cccc0000-0000-4000-8000-00000000000c', '2026-01-01T10:21:00.000Z', { job: 'job-c', attribution: 2 }, { at: '2026-01-01T10:56:00.000Z', changes: [{ file: 'x.js' }], attribution: 2 });
  addRun('dddd0000-0000-4000-8000-00000000000d', '2026-01-01T10:22:00.000Z', { job: 'job-none' }, { at: '2026-01-01T10:57:00.000Z', changes: [{ file: 'x.js' }] });

  const rep = await runRecordsMigration(f.opts);
  assert.ok(rep, f.logs.join('\n'));
  const rows = f.db.prepare("SELECT * FROM record_corrections WHERE kind='run-changes'").all();
  assert.equal(rows.length, 1);
  const r = rows[0];
  assert.equal(r.id, 'run-changes:' + RUN_B1); assert.equal(r.target, RUN_B1); assert.equal(r.named_turn, RUN_B1);
  assert.deepEqual(JSON.parse(r.actual_json), { 'x.js': [{ turn: 'ta2', conv: 'conv-a', convName: '대화 A' }] });
  assert.deepEqual(JSON.parse(r.unknown_json), ['y.js', 'v.txt']);
  assert.match(r.note, /이름: 대화 B\(conv-b\) · 실제: 대화 A\(conv-a\) · 출처 불명 2개/);
  assert.deepEqual({ ...rep.runCounts }, { checked: 3, noTurn: 1, noChanges: 0, files: 6, ok: 3, actual: 1, unknown: 2, projectFileSkipped: 1, corrected: 1, newRows: 1 });
  // the commit correction is unchanged
  assert.equal(f.db.prepare("SELECT COUNT(*) n FROM record_corrections WHERE kind='auto-push-commit'").get().n, 1);
  assert.match(rep.text, /## 작업 버전 정정/);
  assert.match(rep.text, /bbbb2222 · 이름의 턴 vbbbb2222 · 대화 대화 B\(conv-b\) · 맞는 파일 1개/);
  assert.match(rep.text, /x\.js → vta2 대화 A\(conv-a\)/);
  assert.match(rep.text, /턴 기록 없어 건너뜀 1개/);
  // idempotent: no second run, rows unchanged
  const before = JSON.stringify(f.db.prepare('SELECT * FROM record_corrections ORDER BY id').all());
  assert.equal(await runRecordsMigration(f.opts), null);
  assert.equal(JSON.stringify(f.db.prepare('SELECT * FROM record_corrections ORDER BY id').all()), before);
});

test('records migration: a failure in step B leaves records-v1 unapplied and is retried', async t => {
  const f = fixture(t);
  const broken = Object.create(f.tc);
  broken.backfillLinks = () => { throw new Error('boom'); };
  const rep = await runRecordsMigration({ ...f.opts, tc: broken });
  assert.equal(rep, null);
  assert.ok(f.logs.some(l => /기록 정정 실패/.test(l) && /boom/.test(l)));
  const ids = f.db.prepare('SELECT id FROM migrations').all().map(r => r.id);
  assert.deepEqual(ids, ['projects-seed-v1']);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM record_corrections').get().n, 0);
  assert.ok(!fs.existsSync(path.join(f.opts.stateDir, 'records-migration-report.md')));
  // the next start runs it again and completes
  const again = await runRecordsMigration(f.opts);
  assert.ok(again);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM record_corrections').get().n, 1);
});
