'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createFileScope } = require('../src/server/file-scope');
const { createFileView } = require('../src/server/file-view');
const tokenFiles = require('../src/server/token-files');

function fixture(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'file-scope-')));
  const env = ['AGENTCHAT_MASTER_KEY_FILE', 'AGENTCHAT_VAULT_FILE'].map(key => [key, process.env[key]]);
  for (const [key] of env) delete process.env[key];
  t.after(() => {
    for (const [key, value] of env) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  });
  const file = (...parts) => path.join(base, ...parts);
  const paths = {
    APP_ROOT: file('app'), STATE_DIR: file('chat', 'state'), WORK_STATE_DIR: file('work', 'state'),
    TOKEN_DIR: file('app', 'access'), TOKEN_FILE: file('moved', 'password.txt'), tokenFiles,
  };
  const events = [], entries = [], jobs = new Map(), records = [], runs = [], groups = [];
  const deps = {
    paths, cache: { entries }, jobs,
    rootOf: id => id === 'linked' ? 'main' : id,
    membersOf: id => new Set(id === 'main' ? ['main', 'earlier'] : [id]),
    refresh: () => events.push('refresh'),
    jobRoot: job => job.root,
    turnFilesFor(ids) { events.push(['records', ...ids]); return records; },
    versions: { conversationRuns(ids) { events.push(['runs', ...ids]); return runs; } },
    registry: { groups(opts) { events.push(['registry', opts]); return groups; } },
  };
  const write = f => {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, 'fixture');
    return f;
  };
  return { file, write, paths, events, entries, jobs, records, runs, groups, deps };
}

test('a linked conversation includes the requested id, earlier sessions and its active jobs in order', t => {
  const { file, deps, entries, jobs, events } = fixture(t);
  entries.push({ session_id: 'other', cwd: file('outside') }, { session_id: 'earlier', cwd: file('past') },
    { session_id: 'main', cwd: file('past') }, { session_id: 'linked', cwd: file('current') });
  jobs.set(1, { sessionId: 'earlier', cwd: file('job') });
  jobs.set(2, { root: 'main', cwd: file('new') });
  jobs.set(3, { root: 'other', cwd: file('outside') });
  const { scope } = createFileScope(deps);
  assert.deepEqual(scope('linked'), { folders: ['past', 'current', 'job', 'new'].map(x => file(x)), files: [] });
  assert.deepEqual(events, [
    'refresh', ['records', 'main', 'earlier', 'linked'], ['runs', 'main', 'earlier', 'linked'],
    ['registry', { virtual: true }],
  ]);
});

test('without a conversation only the registry contributes folders, including virtual groups', t => {
  const { file, deps, entries, groups, events } = fixture(t);
  entries.push({ session_id: 'main', cwd: file('unrelated') });
  groups.push({}, { paths: [{}, { path: file('one') }, { path: file('two') }, { path: file('one') }] });
  const { scope } = createFileScope(deps);
  assert.deepEqual(scope(''), { folders: [file('one'), file('two')], files: [] });
  assert.deepEqual(events, [['registry', { virtual: true }]]);
});

test('turn records resolve relative names from their own cwd and keep absolute paths', t => {
  const { file, deps, records, runs } = fixture(t);
  records.push({ cwd: file('one'), files: [null, {}, { path: 'a.txt' }, { path: file('two', 'b.txt') }] },
    { cwd: file('one') }, { files: [{ path: file('three', 'c.txt') }] });
  runs.push({ folder: file('two'), changedFiles: ['b.txt', 'd.txt'] }, { changedFiles: ['no-folder'] },
    { folder: file('four'), changedFiles: 'invalid' });
  assert.deepEqual(createFileScope(deps).scope('main'), {
    folders: [file('one')], files: [file('one', 'a.txt'), file('two', 'b.txt'), file('three', 'c.txt'), file('two', 'd.txt')],
  });
});

test('a listed version file does not make its siblings readable', t => {
  const { file, write, deps, runs } = fixture(t);
  runs.push({ folder: file('project'), changedFiles: ['one.txt'] });
  const view = createFileView(createFileScope(deps));
  const one = write(file('project', 'one.txt')), two = write(file('project', 'two.txt'));
  assert.equal(view.locate({ conv: 'main', file: one }).status, 200);
  assert.equal(view.locate({ conv: 'main', file: two, cwd: file('project') }).body.code, 'outside');
  assert.equal(view.locate({ conv: '', file: one }).body.code, 'outside');
});

test('each read picks up changes to history, running jobs and project membership', t => {
  const { file, deps, jobs, entries, groups } = fixture(t);
  const { scope } = createFileScope(deps);
  assert.deepEqual(scope('main'), { folders: [], files: [] });
  entries.push({ session_id: 'main', cwd: file('past') });
  jobs.set(1, { root: 'main', cwd: file('job') });
  groups.push({ paths: [{ path: file('group') }] });
  assert.deepEqual(scope('main').folders, [file('past'), file('job'), file('group')]);
  jobs.clear();
  groups.pop();
  assert.deepEqual(scope('main').folders, [file('past')]);
});

test('unavailable optional stores keep the last log and the files already collected', t => {
  const { file, deps, entries, records } = fixture(t);
  const unavailable = () => { throw Error('offline'); };
  entries.push({ session_id: 'main', cwd: file('past') });
  records.push({ files: [{ path: file('listed') }] });
  for (const failed of [false, true]) {
    const { scope } = createFileScope({
      ...deps, refresh: unavailable, versions: failed ? { conversationRuns: unavailable } : null,
      registry: failed ? { groups: unavailable } : null,
    });
    assert.deepEqual(scope('main'), { folders: [file('past')], files: [file('listed')] });
  }
});

test('both default vault directories and the current and legacy sign-in folders remain blocked', t => {
  const { file, paths, write, deps, groups } = fixture(t);
  groups.push({ paths: [{ path: file() }] });
  const view = createFileView(createFileScope(deps));
  const blocked = [
    file('chat', 'state', 'other'), file('app', 'access', 'other'), file('moved', 'other'),
    file('app', '접속용 비밀번호', 'other'), file('app', 'option-a.local.json'),
    file('chat', 'agentchat-secrets', 'other'), file('work', 'agentchat-secrets', 'other'),
    path.join(paths.WORK_STATE_DIR, 'secrets.enc.json'), path.join(paths.WORK_STATE_DIR, 'backup-settings.json'),
  ];
  for (const f of blocked) {
    const result = view.locate({ conv: 'main', file: write(f), reveal: true, local: true });
    assert.equal(result.status, 403);
    assert.equal(result.body.code, 'blocked');
  }
});

test('custom vault files stay blocked without hiding an unrelated sibling in a project folder', t => {
  const { file, write, deps, groups } = fixture(t);
  const { scope, never } = createFileScope(deps);
  groups.push({ paths: [{ path: file('custom') }] });
  const view = createFileView({ scope, never });
  process.env.AGENTCHAT_MASTER_KEY_FILE = write(file('custom', 'first.dat'));
  process.env.AGENTCHAT_VAULT_FILE = write(file('custom', 'second.dat'));
  for (const name of ['first.dat', 'second.dat']) {
    assert.equal(view.locate({ file: file('custom', name), local: true, reveal: true }).body.code, 'blocked');
  }
  assert.equal(view.locate({ file: write(file('custom', 'guide.txt')) }).status, 200);
});

test('a shared state directory is visited once and whitespace uses the default key folder', t => {
  const { file, paths, deps } = fixture(t);
  paths.WORK_STATE_DIR = paths.STATE_DIR;
  paths.TOKEN_DIR = file('custom', 'access');
  process.env.AGENTCHAT_MASTER_KEY_FILE = '   ';
  const denied = createFileScope(deps).never();
  assert.equal(denied.filter(p => p === file('chat', 'agentchat-secrets')).length, 1);
  assert.ok(denied.includes(file('custom', '접속용 비밀번호')));
  assert.ok(denied.includes(file('app', '접속용 비밀번호')));
});
