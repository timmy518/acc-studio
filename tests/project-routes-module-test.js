'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createProjectRoutes } = require('../src/server/project-routes');

function fixture(folder = __dirname) {
  const events = [];
  const record = (name, value) => (...args) => { events.push([name, ...args]); return value; };
  const groups = new Map([
    ['main', { id: 'main', name: 'current', paths: [], parent: 'p' }],
    ['virtual', { id: 'virtual', name: 'virtual', virtual: true, paths: [{ path: folder, role: 'dev', registered_project: 'r' }] }],
  ]);
  const registry = {
    group: id => groups.get(id), groups: () => [...groups.values()],
    convProject: id => id === 'parent' ? { group_id: 'main', set_by: 'user' } : null,
    convs: () => [], claudeDirCollisions: () => [],
    upsertGroup(g) { events.push(['upsert', g]); groups.set(g.id, { ...g, paths: [] }); return g; },
    addPath: record('add', 'added'), removePath: record('remove', 'removed'), removeGroup: record('drop', 'deleted'),
    setConvProject: record('assign', { ok: true }),
  };
  const deps = {
    registry, APP_ROOT: folder,
    json: (_, status, data) => ({ status, data }), readBody: r => r.body,
    turnCtx: { setProjectForConversation: record('history') }, scheduleHookMap: record('hooks'),
    rootOf: id => id === 'child' ? 'parent' : id,
    conversationList: () => [{ root: 'parent', cwd: folder }, { root: 'b', cwd: folder, hidden: true }],
    convProjectOf: record('fallback', 'virtual'), versions: { manifest: record('manifest') },
    shouldVersion: () => true, takeSnapshot: record('snapshot', { id: 's' }),
    restoreSnapshot: record('restore', { ok: true }), git: record('git', { code: 0 }),
  };
  async function call(name, body, method = body === undefined ? 'GET' : 'POST') {
    const req = { method, body: typeof body === 'string' ? body : JSON.stringify(body) };
    const url = { pathname: '/api/' + name };
    const handler = createProjectRoutes(deps).match(req, url);
    return handler ? handler(req, {}, url) : null;
  }
  return { call, deps, events, groups, seen: name => events.filter(e => e[0] === name) };
}

test('project endpoints recognize missing services, unsupported methods and malformed requests', async () => {
  const { call, deps, events } = fixture();
  assert.equal(await call('project'), null);
  assert.equal(await call('snapshot'), null);
  assert.equal((await call('conv-project')).status, 405);
  for (const name of ['snapshot', 'restore', 'gitinit', 'projects', 'conv-project', 'project-folder']) {
    assert.equal((await call(name, '{')).status, 400);
  }
  deps.registry = null;
  assert.equal((await call('projects')).status, 503);
  assert.equal((await call('project-folder', '{')).status, 503);
  assert.deepEqual(events, []);
});

test('the project list counts explicit and folder-based assignments including hidden conversations', async () => {
  const { call, deps, seen } = fixture();
  const list = (await call('projects')).data;
  assert.deepEqual(list.groups.map(g => g.convCount), [1, 1]);
  assert.equal(list.conversations[0].set_by, 'user');
  assert.equal(list.conversations[1].project, 'virtual');
  assert.equal(list.conversations[1].hidden, true);
  assert.equal(seen('fallback').length, 1);
  deps.registry.groups = () => { throw Error('unavailable'); };
  assert.equal((await call('projects')).status, 500);
});

test('assigning a conversation updates its root and hook map, clearing skips historical records', async () => {
  const { call, deps, events, seen } = fixture();
  assert.equal((await call('conv-project', { root: 'child', group: 'main' })).data.ok, true);
  assert.deepEqual(events, [
    ['assign', 'parent', 'main', 'user'], ['history', 'parent', 'main', { overwrite: true }], ['hooks'],
  ]);
  await call('conv-project', { root: 'child' });
  assert.deepEqual(seen('assign')[1], ['assign', 'parent', null, 'user']);
  assert.equal(seen('history').length, 1);
  deps.turnCtx.setProjectForConversation = () => { throw Error('no history'); };
  assert.equal((await call('conv-project', { root: 'child', group: 'main' })).status, 200);
  assert.equal(seen('hooks').length, 3);
});

test('editing a virtual group first registers its existing paths and roles', async () => {
  const { call, events } = fixture();
  const r = await call('projects', { op: 'addPath', group: 'virtual', folder: os.tmpdir() });
  assert.equal(r.data.result, 'added');
  assert.deepEqual(events, [
    ['upsert', { id: 'virtual', name: 'virtual', meta: { lazy: 1 } }],
    ['add', 'virtual', __dirname, 'dev', 'r'], ['add', 'virtual', os.tmpdir(), 'main', null], ['hooks'],
  ]);
});

test('project edits preserve the existing parent unless explicitly cleared', async () => {
  const { call, seen } = fixture();
  const update = data => call('projects', { op: 'upsertGroup', ...data });
  assert.equal((await update({ id: 'main', name: 'new' })).data.result.parent, 'p');
  assert.equal((await update({ id: 'main', parent: '' })).data.result.parent, null);
  assert.equal((await update({ name: '  Small app! ' })).data.result.id, 'small-app');
  assert.equal((await call('projects', { op: 'addPath', folder: 'relative' })).status, 400);
  assert.equal((await call('projects', { op: 'unknown' })).status, 400);
  assert.equal(seen('hooks').length, 3);
});

test('folder creation validates the name, preserves the Hangul suffix rule and refuses duplicates', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-route-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { call, seen } = fixture(dir);
  const create = (name, base = dir) => call('project-folder', { name, group: 'main', base });
  for (const name of ['..', 'a/b', 'a:b', 'NUL', 'COM¹.txt', '   ']) assert.equal((await create(name)).status, 400);
  assert.equal((await create('demo', 'relative')).status, 400);
  const r = await create('한글. ');
  assert.equal(r.data.folder, path.join(dir, '한글-main'));
  assert.ok(fs.statSync(r.data.folder).isDirectory());
  assert.equal((await create('한글')).status, 409);
  assert.deepEqual(seen('add'), [['add', 'main', r.data.folder, 'main']]);
  assert.equal(seen('hooks').length, 1);
});

test('a manifest error prevents both capture and initialization', async () => {
  const { call, deps, events } = fixture();
  deps.versions.manifest = () => { throw Error('registration failed'); };
  for (const op of ['snapshot', 'gitinit']) {
    const r = await call(op, { cwd: __dirname });
    assert.equal(r.status, 400);
    assert.equal(r.data.error, 'registration failed');
  }
  assert.deepEqual(events, []);
});

test('manual snapshots cap the label and preserve restore previews', async () => {
  const { call, seen } = fixture();
  const r = await call('snapshot', { cwd: __dirname, label: 'x'.repeat(150) });
  assert.equal(r.data.id, 's');
  assert.deepEqual(seen('snapshot')[0][2], { kind: 'manual', text: 'x'.repeat(120) });
  await call('restore', { id: 's', dry: true });
  await call('restore', { id: 's' });
  assert.deepEqual(seen('restore'), [['restore', 's', true], ['restore', 's', false]]);
});

test('Git initialization skips existing work trees and reports command errors', async () => {
  const { call, deps, seen } = fixture();
  assert.equal((await call('gitinit', { cwd: __filename })).status, 400);
  assert.equal((await call('gitinit', { cwd: __dirname })).data.already, true);
  assert.equal(seen('git').length, 1);
  const calls = [];
  deps.git = async args => { calls.push(args); return { code: 1, err: 'failure' }; };
  const r = await call('gitinit', { cwd: __dirname });
  assert.equal(r.status, 500);
  assert.match(r.data.error, /failure/);
  assert.deepEqual(calls, [['rev-parse', '--is-inside-work-tree'], ['init', '-q']]);
});
