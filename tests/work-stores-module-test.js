'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { openWorkStores, checkStudioProjects } = require('../src/server/work-stores');
const tokenFiles = require('../src/server/token-files');

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'work-stores-')));
  const file = (...parts) => path.join(root, ...parts);
  const APP_ROOT = file('app'), STATE_DIR = file('state'), LOG = file('Handoff', 'records.jsonl');
  const keys = [
    'WORK_VERSIONS_DISABLE', 'WORK_ALLOW_ANY_FOLDER', 'WORK_ALLOW_REMOTE', 'WORK_TRACK_ONLY',
    'WORK_VERSION_STATE_DIR', 'WORK_VERSION_AREA', 'WORK_VERSION_LIBRARY', 'WORK_ENABLE_FILE_JOURNAL',
    'AGENTCHAT_MASTER_KEY_FILE', 'AGENTCHAT_VAULT_FILE', 'LIVE_VIEW_TOKEN_DIR', 'NAS_CATALOG_DIR', 'NAS_BACKUP_DIR', 'WORK_ALLOW_TEMP_AUTO',
  ];
  const saved = new Map(keys.map(k => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  const tracked = [];
  let stores, db;
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    stores?.registry?.close();
    if (stores?.turnCtx && stores.turnCtx.db !== db) stores.turnCtx.db.close();
    db?.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  // Real context, registry and journal tables, without starting Studio's background work.
  t.mock.method(require('../src/versions/work-versions'), 'WorkVersions', function (state, area) {
    db = new DatabaseSync(':memory:');
    return {
      state, area, db, listRegisteredProjects: () => [],
      isTrackedFolder: folder => { tracked.push(folder); return folder === file('tracked'); },
    };
  });
  const open = (env = {}, options = {}) => {
    Object.assign(process.env, env);
    stores = openWorkStores({ APP_ROOT, STATE_DIR, LOG, getSessions: () => ({ names: {} }), ...options });
    return stores;
  };
  return { file, open, tracked, APP_ROOT, STATE_DIR, LOG };
}

test('default work area shares the database and only tracks registered folders', t => {
  const { open, file, tracked, STATE_DIR } = fixture(t);
  const { versions, fileJournal, turnCtx, registry, shouldVersion } = open();
  assert.equal(versions.state, STATE_DIR);
  assert.equal(versions.area, file('state', 'projects'));
  assert.ok(fs.statSync(versions.area).isDirectory());
  assert.equal(process.env.WORK_ALLOW_ANY_FOLDER, '1');
  assert.equal(process.env.WORK_ALLOW_REMOTE, '1');
  assert.equal(versions.fileJournal, null);
  assert.equal(fileJournal, null);
  assert.equal(turnCtx.db, versions.db);
  assert.equal(registry.db, versions.db);
  assert.equal(shouldVersion(''), false);
  assert.equal(shouldVersion(file('other')), false);
  assert.equal(shouldVersion(file('tracked')), true);
  assert.deepEqual(tracked, [file('other'), file('tracked')]);
});

test('a separate work area leaves explicit settings intact and tracking reads the current switch', t => {
  const { open, file, tracked } = fixture(t);
  const { WORK_STATE_DIR, versions, shouldVersion } = open({
    WORK_VERSION_STATE_DIR: file('records'), WORK_VERSION_AREA: file('space'), WORK_VERSION_LIBRARY: file('library'),
    WORK_ALLOW_REMOTE: '0', WORK_ALLOW_ANY_FOLDER: '0',
  });
  assert.equal(process.env.WORK_ALLOW_ANY_FOLDER, '0');
  assert.equal(process.env.WORK_ALLOW_REMOTE, '0');
  assert.equal(process.env.WORK_TRACK_ONLY, undefined);
  assert.equal(WORK_STATE_DIR, file('records'));
  assert.equal(versions.area, file('space'));
  for (const name of ['records', 'space', 'library']) assert.ok(fs.statSync(file(name)).isDirectory());
  assert.ok(shouldVersion(file('other')));
  assert.deepEqual(tracked, []);
  process.env.WORK_TRACK_ONLY = '1';
  assert.equal(shouldVersion(file('other')), false);
});

test('disabling versions leaves two independent stores under the main state folder', t => {
  const { open, file } = fixture(t);
  const { versions, WORK_STATE_DIR, turnCtx, registry, fileJournal, shouldVersion } = open({
    WORK_VERSIONS_DISABLE: '1', WORK_VERSION_STATE_DIR: file('records'), WORK_VERSION_AREA: file('space'),
    WORK_VERSION_LIBRARY: file('library'), WORK_ENABLE_FILE_JOURNAL: '1',
  });
  assert.equal(versions, null);
  assert.equal(fileJournal, null);
  assert.equal(shouldVersion(file('tracked')), false);
  assert.equal(process.env.WORK_TRACK_ONLY, undefined);
  assert.equal(process.env.WORK_ALLOW_REMOTE, undefined);
  assert.equal(WORK_STATE_DIR, file('records'));
  for (const name of ['records', 'space', 'library']) assert.equal(fs.existsSync(file(name)), false);
  assert.notEqual(turnCtx.db, registry.db);
  for (const name of ['turn-context.sqlite', 'projects.sqlite']) assert.ok(fs.existsSync(file('state', name)));
  assert.equal(turnCtx.db.prepare('SELECT count(*) AS n FROM tc_turns').get().n, 0);
  assert.equal(registry.db.prepare('SELECT count(*) AS n FROM project_groups').get().n, 0);
});

test('conversation labels and project families are looked up after startup', t => {
  const { open } = fixture(t);
  let sessions, reads = 0;
  const { turnCtx, registry, convNameCache } = open({}, { getSessions: () => { reads++; return sessions; } });
  assert.equal(reads, 0);
  sessions = { names: {} };
  const id = 'abcdefgh123';
  assert.equal(turnCtx.convLabel(id), 'abcdefgh');
  convNameCache.set(id, 'cached');
  assert.equal(turnCtx.convLabel(id), 'cached');
  sessions = { names: { [id]: 'chosen' } };
  assert.equal(turnCtx.convLabel(id), 'chosen');
  t.mock.method(registry, 'familyOf', p => [p, 'more']);
  assert.deepEqual(turnCtx.family('group'), ['group', 'more']);
});

test('journal paths cover both state folders, the handoff folder, library and access locations', t => {
  const { open, file, LOG, STATE_DIR } = fixture(t);
  const { fileJournal, versions } = open({
    WORK_VERSION_STATE_DIR: file('records'), WORK_VERSION_LIBRARY: file('library'), WORK_ENABLE_FILE_JOURNAL: '1',
    LIVE_VIEW_TOKEN_DIR: file('sign-in'), NAS_CATALOG_DIR: file('catalog'),
    AGENTCHAT_MASTER_KEY_FILE: file('key'), AGENTCHAT_VAULT_FILE: file('vault'),
  });
  assert.equal(versions.fileJournal, fileJournal);
  assert.deepEqual(fileJournal.excluded, [
    file('records'), path.dirname(LOG), STATE_DIR, file('key'), file('vault'), file('catalog'),
    file('library'), file('sign-in'), file('app', '접속용 비밀번호'),
  ]);
});

test('automatic records use the actual password location and only exclude the log outside handoff', t => {
  const { open, file, APP_ROOT, STATE_DIR } = fixture(t);
  const LOG = file('logs', 'log.jsonl'), TOKEN_DIR = file('access'), TOKEN_FILE = file('moved', 'token');
  const { autoExcludes, fileJournal } = open({ WORK_ENABLE_FILE_JOURNAL: '1' }, { LOG });
  assert.ok(fileJournal.excluded.includes(LOG));
  assert.ok(fileJournal.excluded.includes(file('app', 'access')));
  const paths = () => autoExcludes({ TOKEN_DIR, TOKEN_FILE, tokenFiles });
  const base = [LOG, STATE_DIR, TOKEN_DIR, file('moved'), file('접속용 비밀번호')];
  assert.deepEqual(paths(), base);
  fs.mkdirSync(APP_ROOT);
  fs.writeFileSync(file('app', 'option-a.local.json'), '{}');
  process.env.AGENTCHAT_MASTER_KEY_FILE = file('keys', 'key');
  assert.deepEqual(paths(), [LOG, STATE_DIR, file('keys'), ...base.slice(2), APP_ROOT]);
});

test('a context initialization failure leaves registry and work tracking available', t => {
  const { open, file } = fixture(t);
  const errors = [];
  t.mock.method(console, 'error', (...args) => errors.push(args));
  t.mock.method(require('../src/studio/ops/turn-context'), 'TurnContext', function () { throw Error('context failed'); });
  const { turnCtx, registry, shouldVersion } = open();
  assert.equal(turnCtx, null);
  assert.ok(registry);
  assert.ok(shouldVersion(file('tracked')));
  assert.equal(errors.length, 1);
  assert.equal(errors[0][1], 'context failed');
});

test('startup checks visit each project in order and continue after a project fails', async t => {
  const { open } = fixture(t);
  const { versions } = open();
  const cluster = {}, calls = [], warnings = [];
  versions.studio = {};
  versions.db.exec("CREATE TABLE studio_projects(p TEXT); INSERT INTO studio_projects VALUES ('one'),('two'),('three')");
  t.mock.method(console, 'warn', (...args) => warnings.push(args.slice(1)));
  t.mock.method(require('../src/studio/ops/studio-ops-health'), 'doctor', async (studio, p, { coordinator }) => {
    calls.push([p, studio === versions.studio, coordinator === cluster]);
    await Promise.resolve();
    calls.push(p);
    if (p === 'two') throw Error('busy');
    return { status: p === 'one' ? 'healthy' : 'warning', drifts: [1], warnings: [1, 2] };
  });
  await checkStudioProjects(versions, cluster);
  assert.deepEqual(calls, [['one', true, true], 'one', ['two', true, true], 'two', ['three', true, true], 'three']);
  assert.deepEqual(warnings, [['two', 'busy'], ['three', 'warning', 1, 2]]);
});

test('an unavailable project list emits one warning without failing startup', async t => {
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => warnings.push(args[1]));
  const db = { prepare() { throw Error('no list'); } };
  await checkStudioProjects({ db }, {});
  assert.deepEqual(warnings, ['no list']);
});

function startupPaths(t, configured = true, journal = true) {
  const { open, file } = fixture(t);
  const folder = file('work', 'custom-copy'), neighbor = file('work', 'custom-copy-next');
  const env = { NAS_BACKUP_DIR: configured === true ? folder : configured, BACKUP_PASSPHRASE: 'fixture-only' };
  const backup = require('../src/backup/backup-automatic').captureBackupConfig(env);
  assert.equal(Object.hasOwn(env, 'NAS_BACKUP_DIR'), false);
  assert.equal(Object.hasOwn(env, 'BACKUP_PASSPHRASE'), false);
  const { versions, fileJournal, autoExcludes } = open({
    WORK_ENABLE_FILE_JOURNAL: journal ? '1' : '0', WORK_ALLOW_TEMP_AUTO: '1',
  }, { backupDir: backup.directory });
  const excluded = autoExcludes({ TOKEN_DIR: file('access'), TOKEN_FILE: file('access', 'password.txt'), tokenFiles });
  assert.ok(!excluded.includes(backup.passphrase));
  const note = dir => path.join(dir, 'nested', 'note.txt');
  for (const dir of [folder, neighbor]) {
    fs.mkdirSync(path.dirname(note(dir)), { recursive: true });
    fs.writeFileSync(note(dir), path.basename(dir));
  }
  return { versions, fileJournal, excluded, folder, neighbor, note, cwd: file('work') };
}

test('the journal excludes the configured backup tree after startup clears backup settings', t => {
  const { fileJournal, folder, neighbor, note, cwd } = startupPaths(t);
  assert.equal(fileJournal.file({ dir: cwd }, note(folder)), null);
  assert.equal(fileJournal.file({ dir: cwd }, note(neighbor)).full, note(neighbor));
});

test('individual edits skip the backup tree even with the journal off and still store sibling files', t => {
  const { WorkVersions } = require('../src/versions/work-versions');
  const { versions, excluded, folder, neighbor, note, cwd } = startupPaths(t, true, false);
  const job = { cwd };
  WorkVersions.prototype.captureBeforeEdit.call(versions, job, note(folder), excluded);
  assert.equal(job.touchedBefore, undefined);
  WorkVersions.prototype.captureBeforeEdit.call(versions, job, note(neighbor), excluded);
  assert.equal(job.touchedBefore.size, 1);
  const saved = [...job.touchedBefore.values()][0];
  assert.equal(saved.absPath, note(neighbor));
  assert.ok(saved.beforeKey);
});

test('the backup folder itself cannot become an automatic working directory baseline', t => {
  const { WorkVersions } = require('../src/versions/work-versions');
  const { excluded, folder, neighbor } = startupPaths(t);
  const visited = [];
  const tracker = Object.assign(Object.create(WorkVersions.prototype), {
    listRegisteredProjects: () => [],
    assessFolderScale(dir) { visited.push(dir); return { trackMode: 'touched' }; },
  });
  for (const dir of [folder, path.join(folder, 'nested'), neighbor]) {
    tracker.captureAutoCwdBaseline(dir, [], excluded);
  }
  assert.deepEqual(visited, [neighbor]);
});

for (const value of ['', 'custom-copy']) {
  test('an empty or relative backup setting leaves normal paths alone (' + (value || 'empty') + ')', t => {
    const { fileJournal, folder, note, excluded, cwd } = startupPaths(t, value);
    assert.ok(!excluded.includes(value));
    assert.ok(!fileJournal.excluded.includes(path.resolve(value)));
    assert.equal(fileJournal.file({ dir: cwd }, note(folder)).full, note(folder));
  });
}
