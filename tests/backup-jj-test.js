'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { randomBytes } = require('node:crypto');
const { captureJj, restoreJj } = require('../src/backup/backup-jj');
const { createEncryptedBackup, verifyAndRestoreBackup } = require('../src/backup/backup-state');
const { findBin } = require('../src/studio/ops/studio-bins');

test('jj backup with no native repositories remains usable without a binary', t => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const manifest = captureJj({ stateDir, addTree: assert.fail });
  assert.deepEqual(manifest, { repositories: [] });
  restoreJj({ targetDir: stateDir, manifest });
});

test('native jj op log, Git backend and an uncommitted secondary workspace survive a move without the original', { skip: !findBin('jj') }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jb-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  const stateDir = path.join(dir, 'old'), final = path.join(dir, 'restored');
  const repoRel = path.join('jj', 'aabbccddeeff'), wsRel = path.join('jj-workspaces', 'aabbccddeeff', 'review');
  const repo = path.join(stateDir, repoRel), ws = path.join(stateDir, wsRel);
  const run = (cwd, args) => execFileSync(findBin('jj'), ['--no-pager', '--color=never', '--config', 'user.name=Backup Test',
    '--config', 'user.email=test@localhost', ...args], { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, JJ_CONFIG: '' } }).trim();
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(path.dirname(ws), { recursive: true });
  const db = new DatabaseSync(path.join(stateDir, 'work-versions.sqlite'));
  db.exec('CREATE TABLE runs(id PRIMARY KEY); INSERT INTO runs VALUES (1)');
  db.close();
  run(repo, ['git', 'init', '--colocate']);
  fs.writeFileSync(path.join(repo, 'saved.txt'), 'before');
  run(repo, ['commit', '-m', 'retained commit']);
  run(repo, ['bookmark', 'set', 'main', '-r', '@-']);
  run(repo, ['workspace', 'add', '--name', 'review', '-r', 'main', ws]);
  fs.writeFileSync(path.join(ws, 'dirty.txt'), 'not yet snapshotted');
  const log = ['--ignore-working-copy', 'op', 'log', '--no-graph', '-T', 'id ++ "\\n"'];
  const ops = run(repo, log);
  const savedOp = fs.readdirSync(path.join(repo, '.jj', 'repo', 'op_heads', 'heads'))[0];
  const backupFile = path.join(dir, 'native.agbackup'), passphrase = randomBytes(16).toString('hex');
  const created = createEncryptedBackup({ stateDir, outputFile: backupFile, passphrase, catalogDir:null, libraryDir:null, areaDir:null });
  assert.ok(created.files.some(file => file.path.endsWith('review/dirty.txt')));
  fs.renameSync(stateDir, path.join(dir, 'disconnected'));
  assert.ok(verifyAndRestoreBackup({ backupFile, passphrase, dryRun:true }).ok);
  const result = verifyAndRestoreBackup({ backupFile, passphrase, restoreDir: final, dryRun:false });
  assert.equal(result.sqliteCheck.runs, 1);
  const movedRepo = path.join(final, repoRel), movedWs = path.join(final, wsRel);
  assert.equal(run(movedRepo, log), ops);
  assert.equal(run(movedWs, ['--ignore-working-copy', 'file', 'show', '-r', 'main', 'saved.txt']), 'before');
  assert.equal(fs.readFileSync(path.join(movedWs, 'dirty.txt'), 'utf8'), 'not yet snapshotted');
  run(movedWs, ['commit', '-m', 'after restore']);
  assert.equal(run(movedWs, ['log', '--no-graph', '-r', '@-', '-T', 'description.first_line()']), 'after restore');
  run(movedRepo, ['op', 'restore', savedOp]);
  assert.equal(run(movedRepo, ['--ignore-working-copy', 'file', 'show', '-r', 'main', 'saved.txt']), 'before');
  assert.equal(run(movedRepo, ['--ignore-working-copy', 'log', '--no-graph', '-r', 'review@-', '-T', 'description.first_line()']), 'retained commit');
  fs.writeFileSync(path.join(movedRepo, '.git', 'objects', 'info', 'alternates'), '../outside\n');
  assert.throws(() => captureJj({ stateDir: final, addTree: assert.fail }), /외부 Git 객체/);
});
