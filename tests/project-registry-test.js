'use strict';
// Token-free tests of the project registry (src/projects/project-registry.js).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { ProjectRegistry, normKey, claudeDirOf } = require('../src/projects/project-registry');
process.env.AGENTCHAT_PROJECTS_SEED = path.join(os.tmpdir(), 'no-such-projects-seed.json'); // no projects.local.json of whoever runs the tests

// A seed shaped like projects.local.json (src/projects/local-seed.js). The paths need not exist; the secrets one is skipped.
const SEED = [
  { id: 'studio', name: 'Studio', parent: null, paths: [['C:\\work\\studio-dev', 'dev', 'studio-dev-id'], ['C:\\work\\studio-public', 'public', 'studio-public-id'], ['D:\\deploy\\studio', 'deploy', null], ['D:\\docker\\studio-vcs', 'deploy', null]] },
  { id: 'terminal', name: 'Terminal', parent: null, paths: [['D:\\docker\\terminal', 'main', 'terminal'], ['D:\\docker\\terminal-publish', 'variant', null], ['D:\\docker\\terminal-standalone', 'variant', null], ['C:\\work\\terminal', 'main', null]] },
  { id: 'navi', name: 'Navi', parent: 'terminal', paths: [['D:\\docker\\navi', 'main', 'navi']] },
  { id: 'archive', name: 'Archive', parent: null, paths: [['C:\\work\\archive', 'main', null], ['C:\\work\\archive-draft', 'prototype', null]] },
  { id: 'proof', name: 'Proof', parent: null, paths: [['C:\\work\\proof', 'main', null], ['C:\\work\\secrets-vault', 'main', null]] },
];

function fixture(t, opts) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preg-test-'));
  const reg = new ProjectRegistry(path.join(dir, 'projects.sqlite'), opts);
  t.after(() => { reg.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const mk = (...p) => { const f = path.join(dir, ...p); fs.mkdirSync(f, { recursive: true }); return f; };
  return { reg, dir, mk };
}
const dump = reg => ({
  g: reg.db.prepare('SELECT id, name, parent, meta FROM project_groups ORDER BY id').all().map(r => ({ ...r })),
  p: reg.db.prepare('SELECT key, path, group_id, role, registered_project FROM project_paths ORDER BY key').all().map(r => ({ ...r })),
});

test('tables are created idempotently on a shared DatabaseSync', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preg-test-'));
  const db = new DatabaseSync(path.join(dir, 'versions.sqlite'));
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  new ProjectRegistry(db);
  const r2 = new ProjectRegistry(db);
  r2.upsertGroup({ id: 'x', name: 'X' });
  r2.close(); // does not close a DB it does not own
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(r => r.name);
  for (const n of ['conv_projects', 'project_groups', 'project_paths']) assert.ok(names.includes(n));
  assert.equal(db.prepare('SELECT count(*) n FROM project_groups').get().n, 1);
});

test('seed is idempotent and follows the given list; without projects.local.json there is none', t => {
  const { reg } = fixture(t);
  assert.deepEqual(reg.seed(), { groups: 0, paths: 0 });
  const first = reg.seed(SEED);
  const a = dump(reg);
  const second = reg.seed(SEED);
  assert.deepEqual(dump(reg), a);
  assert.deepEqual(second, { groups: 0, paths: 0 });
  assert.equal(first.groups, 5);
  assert.equal(first.paths, 12);
  assert.deepEqual(a.g.map(g => g.id), ['archive', 'navi', 'proof', 'studio', 'terminal']);
  assert.equal(a.g.find(g => g.id === 'navi').parent, 'terminal');
  const dev = a.p.find(p => p.registered_project === 'studio-dev-id');
  assert.equal(dev.group_id, 'studio');
  assert.equal(dev.role, 'dev');
  assert.equal(a.p.find(p => p.registered_project === 'studio-public-id').role, 'public');
  assert.ok(a.p.every(p => !/secrets/i.test(p.path)));
  assert.ok(a.p.every(p => p.key === normKey(p.path)));
});

test('normKey: lowercase on win32, forward slashes, no trailing slash', () => {
  const k = normKey('C:\\Some\\Missing\\Folder\\');
  if (process.platform === 'win32') assert.equal(k, 'c:/some/missing/folder');
  assert.ok(!k.endsWith('/') && !k.includes('\\'));
});

test('longest prefix wins; sibling prefixes do not match', t => {
  const { reg, mk } = fixture(t);
  const ab = mk('a', 'b'), abc = mk('a', 'bc'), inner = mk('a', 'b', 'inner');
  reg.upsertGroup({ id: 'outer', name: 'Outer' });
  reg.upsertGroup({ id: 'in', name: 'Inner' });
  reg.addPath('outer', ab);
  reg.addPath('in', inner, 'module');
  assert.equal(reg.groupOfPath(path.join(ab, 'x.js')).id, 'outer');
  assert.equal(reg.groupOfPath(ab).id, 'outer');
  assert.equal(reg.groupOfPath(path.join(inner, 'deep', 'y.js')).id, 'in');
  assert.equal(reg.groupOfPath(abc), null);
  assert.equal(reg.groupOfPath(path.join(abc, 'z.js')), null);
  assert.equal(reg.groupOfPath(path.dirname(ab)), null);
  assert.deepEqual(reg.removePath(inner), { removed: true });
  assert.equal(reg.groupOfPath(inner).id, 'outer');
});

test('registered-project fallback: nested → containing group, standalone → virtual group', t => {
  let registered = [];
  const { reg, mk } = fixture(t, { listRegisteredProjects: () => registered });
  const term = mk('term'), nested = mk('term', 'model'), solo = mk('solo');
  registered = [
    { project_id: 'sub-model', folder: nested, name: '하위 모델' },
    { project_id: 'solo-proj', folder: solo, name: 'Solo' },
  ];
  reg.upsertGroup({ id: 'terminal', name: 'Terminal' });
  reg.addPath('terminal', term);
  assert.equal(reg.groupOfPath(path.join(nested, 'a.py')).id, 'terminal');
  const v = reg.groupOfPath(path.join(solo, 'src', 'b.js'));
  assert.equal(v.id, 'solo-proj');
  assert.equal(v.name, 'Solo');
  assert.equal(v.virtual, true);
  assert.deepEqual(reg.groups({ virtual: true }).map(g => g.id), ['terminal', 'solo-proj']);
  assert.deepEqual(reg.groups().map(g => g.id), ['terminal']);
  assert.deepEqual(reg.foldersOf('solo-proj'), [solo]);
  const job = reg.resolveJob({ convRoot: 'c1', cwd: solo });
  assert.deepEqual(job, { project: 'solo-proj', family: ['solo-proj'], folders: [solo], source: 'cwd' });
  // Assigning a conversation to a virtual group creates it lazily.
  reg.setConvProject('c1', 'solo-proj', 'user');
  assert.equal(reg.group('solo-proj').virtual, undefined);
  assert.equal(reg.groupOfPath(solo).id, 'solo-proj');
  assert.throws(() => reg.setConvProject('c2', 'nope', 'user'), /프로젝트가 없습니다/);
});

test('family: navi (parent terminal) and from terminal', t => {
  const { reg } = fixture(t);
  reg.seed(SEED);
  reg.upsertGroup({ id: 'navi-sub', name: 'Navi sub', parent: 'navi' });
  assert.deepEqual(reg.familyOf('navi').sort(), ['navi', 'navi-sub', 'terminal']);
  assert.deepEqual(reg.familyOf('terminal').sort(), ['navi', 'navi-sub', 'terminal']);
  assert.deepEqual(reg.familyOf('proof'), ['proof']);
  assert.deepEqual(reg.familyOf(null), []);
  const fam = reg.foldersOf('terminal', { family: true });
  assert.ok(fam.includes(path.resolve('D:\\docker\\navi')));
  assert.ok(!reg.foldersOf('terminal').includes(path.resolve('D:\\docker\\navi')));
});

test('resolveJob precedence: conversation > cwd group > null', t => {
  const { reg, mk } = fixture(t);
  const p1 = mk('p1'), p2 = mk('p2'), none = mk('none');
  reg.upsertGroup({ id: 'g1', name: 'G1' });
  reg.upsertGroup({ id: 'g2', name: 'G2', parent: 'g1' });
  reg.addPath('g1', p1);
  reg.addPath('g2', p2);
  assert.deepEqual(reg.resolveJob({ convRoot: 'r', cwd: none }), { project: null, family: [], folders: null, source: null });
  const byCwd = reg.resolveJob({ convRoot: 'r', cwd: p2 });
  assert.equal(byCwd.project, 'g2');
  assert.equal(byCwd.source, 'cwd');
  assert.deepEqual(byCwd.family.sort(), ['g1', 'g2']);
  assert.deepEqual(byCwd.folders.sort(), [p1, p2].sort());
  reg.setConvProject('r', 'g1', 'user');
  assert.equal(reg.convProject('r').set_by, 'user');
  const byConv = reg.resolveJob({ convRoot: 'r', cwd: p2 });
  assert.equal(byConv.project, 'g1');
  assert.equal(byConv.source, 'conversation');
  assert.equal(reg.setConvProject('r', null, 'user'), null);
  assert.equal(reg.convProject('r'), null);
  assert.equal(reg.resolveJob({ convRoot: 'r', cwd: p2 }).source, 'cwd');
  assert.throws(() => reg.setConvProject('r', 'g1', 'robot'), /지정 출처/);
});

test('upsertGroup rejects cycles and unknown parents', t => {
  const { reg } = fixture(t);
  reg.upsertGroup({ id: 'a', name: 'A' });
  reg.upsertGroup({ id: 'b', name: 'B', parent: 'a' });
  reg.upsertGroup({ id: 'c', name: 'C', parent: 'b' });
  assert.throws(() => reg.upsertGroup({ id: 'a', name: 'A', parent: 'c' }), /순환/);
  assert.throws(() => reg.upsertGroup({ id: 'a', parent: 'a' }), /자기 자신/);
  assert.throws(() => reg.upsertGroup({ id: 'd', name: 'D', parent: 'zzz' }), /부모 프로젝트가 없습니다/);
  assert.throws(() => reg.upsertGroup({ id: 'e' }), /이름/);
  assert.equal(reg.group('a').parent, null);
  const renamed = reg.upsertGroup({ id: 'c', name: 'C2', parent: 'a', meta: { note: 1 } });
  assert.deepEqual([renamed.name, renamed.parent, renamed.meta.note], ['C2', 'a', 1]);
});

test('removeGroup refuses while paths, conversations or children remain', t => {
  const { reg, mk } = fixture(t);
  const f = mk('f');
  reg.upsertGroup({ id: 'g', name: 'G' });
  reg.upsertGroup({ id: 'kid', name: 'Kid', parent: 'g' });
  reg.addPath('g', f);
  assert.throws(() => reg.removeGroup('g'), /폴더가 남아/);
  reg.removePath(f);
  reg.setConvProject('conv', 'g', 'auto');
  assert.throws(() => reg.removeGroup('g'), /대화가 있어/);
  reg.setConvProject('conv', null, 'user');
  assert.throws(() => reg.removeGroup('g'), /하위 프로젝트/);
  assert.deepEqual(reg.removeGroup('kid'), { removed: true });
  assert.deepEqual(reg.removeGroup('g'), { removed: true });
  assert.deepEqual(reg.removeGroup('g'), { removed: false });
});

test('addPath validates role, group and secrets', t => {
  const { reg, mk } = fixture(t);
  reg.upsertGroup({ id: 'g', name: 'G' });
  assert.throws(() => reg.addPath('g', mk('x'), 'boss'), /역할/);
  assert.throws(() => reg.addPath('nope', mk('x')), /프로젝트가 없습니다/);
  assert.throws(() => reg.addPath('g', mk('my-secrets')), /secrets/);
});

test('claudeDirOf turns every non-alphanumeric character into "-" (Claude folder naming)', () => {
  assert.equal(claudeDirOf('C:\\Users\\USER\\Desktop\\개인프로젝트\\my-app'), 'C--Users-USER-Desktop--------my-app');
});

test('claudeDirCollisions finds same-length Korean folders of different groups', t => {
  const devRepo = 'C:\\Users\\USER\\Desktop\\개인프로젝트\\통합대화창-작업버전-시험';
  const report = 'C:\\Users\\USER\\Desktop\\개인프로젝트\\주간 보고서 자동화 도구';
  let registered = [];
  const { reg, mk } = fixture(t, { listRegisteredProjects: () => registered });
  reg.upsertGroup({ id: 'studio', name: 'Studio' });
  reg.upsertGroup({ id: 'report', name: 'Report' });
  reg.addPath('studio', devRepo, 'dev');
  reg.addPath('report', report);
  assert.equal(claudeDirOf(devRepo), claudeDirOf(report));
  let col = reg.claudeDirCollisions();
  assert.equal(col.length, 1);
  assert.equal(col[0].dir, 'C--Users-USER-Desktop---------------------');
  assert.deepEqual(col[0].folders.map(f => f.group).sort(), ['report', 'studio']);
  // Same group: no collision. A registered folder elsewhere with the same encoding: collision again.
  reg.addPath('studio', report);
  assert.equal(reg.claudeDirCollisions().length, 0);
  const a = mk('가나'), b = mk('다라');
  registered = [{ project_id: 'ra', folder: a, name: 'A' }, { project_id: 'rb', folder: b, name: 'B' }];
  col = reg.claudeDirCollisions();
  assert.equal(col.length, 1);
  assert.deepEqual(col[0].folders.map(f => f.group).sort(), ['ra', 'rb']);
});

test('writeHookMap writes the doc format atomically', t => {
  let registered = [];
  const { reg, dir, mk } = fixture(t, { listRegisteredProjects: () => registered });
  const p = mk('p'), solo = mk('solo');
  registered = [{ project_id: 'solo', folder: solo, name: 'Solo' }];
  reg.upsertGroup({ id: 'g', name: 'G' });
  reg.upsertGroup({ id: 'h', name: 'H', parent: 'g' });
  reg.addPath('g', p);
  reg.setConvProject('root1', 'h', 'user');
  const file = path.join(dir, 'state', 'project-map.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{"old":true}');
  const sessions = { s1: { conv: 'root1', project: 'h' } };
  reg.writeHookMap(file, sessions);
  const m = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(m), ['version', 'groups', 'paths', 'convs', 'sessions']);
  assert.equal(m.version, 1);
  assert.deepEqual(m.groups, { g: { name: 'G', parent: null }, h: { name: 'H', parent: 'g' }, solo: { name: 'Solo', parent: null } });
  assert.deepEqual(m.paths, [{ key: normKey(p), path: p, group: 'g' }, { key: normKey(solo), path: solo, group: 'solo' }]);
  assert.deepEqual(m.convs, { root1: 'h' });
  assert.deepEqual(m.sessions, sessions);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['project-map.json']);
  // Many rewrites while reading: every read sees a complete JSON document.
  for (let i = 0; i < 30; i++) {
    reg.writeHookMap(file, { ['s' + i]: { conv: 'root1', project: 'h' } });
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).version, 1);
  }
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['project-map.json']);
});
