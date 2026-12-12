'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createTurnFiles } = require('../src/server/turn-files');

function fixture(overrides = {}) {
  const calls = [];
  const excludes = ['state', 'backups'];
  const api = createTurnFiles({
    AUTO_EXCLUDES: excludes,
    versions: {
      captureBeforeEdit: (job, file, excluded) => calls.push(['before', job.id, file, excluded]),
      watchClaim: (job, file) => calls.push(['claim', job.id, file]),
    },
    fileJournal: { capture: (journal, file, phase) => calls.push(['journal', journal, file, phase]) },
    versionEvent: (job, type, body) => calls.push(['event', job.id, type, body.path]),
    ...overrides,
  });
  return { api, calls, excludes };
}

test('before-edit capture checks the current setting and forwards the exclusions', t => {
  const previous = process.env.WORK_DISABLE_TOUCHED;
  t.after(() => {
    if (previous === undefined) delete process.env.WORK_DISABLE_TOUCHED;
    else process.env.WORK_DISABLE_TOUCHED = previous;
  });
  const { api, calls, excludes } = fixture();
  const job = { id: 'job-one' };
  process.env.WORK_DISABLE_TOUCHED = '1';
  api.captureTouchedBefore(job, 'disabled');
  delete process.env.WORK_DISABLE_TOUCHED;
  api.captureTouchedBefore(null, 'missing-job');
  api.captureTouchedBefore(job, '');
  api.captureTouchedBefore(job, 'file.txt');
  assert.deepEqual(calls, [['before', job.id, 'file.txt', excludes]]);
});

test('duplicate starts capture one journal baseline and completion claims the final path once', () => {
  const { api, calls } = fixture();
  const job = { id: 'one', fileJournal: 'journal' };
  api.rememberToolFile(job, 'tool', 'old.txt');
  api.rememberToolFile(job, 'tool', 'new.txt');
  api.finishToolFile(job, 'different-tool', true);
  api.finishToolFile(job, 'tool', true);
  api.finishToolFile(job, 'tool', true);
  assert.deepEqual(calls.filter(([op]) => op !== 'before'), [
    ['journal', 'journal', 'old.txt', 'before'],
    ['journal', 'journal', 'new.txt', 'tool'],
    ['event', 'one', 'file.edited', 'new.txt'],
    ['claim', 'one', 'new.txt'],
  ]);
  assert.deepEqual(job.editedPaths, ['new.txt']);
  assert.equal(job.pendingFileEdits.size, 0);
});

test('pending edits require tracking and stay separate for each job even with the same tool ID', () => {
  const { api, calls } = fixture({ versions: null });
  const untracked = { watchedBaselines: [], touchedBefore: new Map() };
  api.rememberToolFile(untracked, 'same', 'untracked.txt');
  const first = { id: 'one', touchedBefore: new Map([['old.txt', {}]]) };
  const second = { id: 'two', watchedBaselines: [{}] };
  const versioned = { id: 'three', version: 'v1' };
  api.rememberToolFile(versioned, '', 'no-id');
  api.rememberToolFile(versioned, 'same', '');
  assert.equal(versioned.pendingFileEdits, undefined);
  api.rememberToolFile(first, 'same', 'first.txt');
  api.rememberToolFile(second, 'same', 'second.txt');
  api.rememberToolFile(versioned, 'same', 'third.txt');
  api.finishToolFile(first, 'same', false);
  api.finishToolFile(first, 'same', true);
  api.finishToolFile(second, 'same', true);
  assert.equal(untracked.pendingFileEdits, undefined);
  assert.equal(first.editedPaths, undefined);
  assert.deepEqual(second.editedPaths, ['second.txt']);
  assert.equal(versioned.pendingFileEdits.get('same'), 'third.txt');
  assert.deepEqual(calls.slice(3), [
    ['journal', undefined, 'first.txt', 'finish'],
    ['journal', undefined, 'second.txt', 'tool'],
    ['event', 'two', 'file.edited', 'second.txt'],
  ]);
});

test('the file list normalizes display paths and preserves deletes while claims use confirmed original paths', () => {
  const { api, calls } = fixture();
  const job = { id: 'one', fileJournal: 'journal' };
  api.addFile(job, '', 'edit', true);
  api.addFile(job, 'Dir\\File.txt', undefined);
  api.addFile(job, 'dir/File.txt', 'write');
  assert.deepEqual(calls, []);
  assert.deepEqual(job.files, [{ path: 'Dir/File.txt', kind: 'edit' }]);
  api.addFile(job, 'DIR\\FILE.txt', 'delete', true);
  api.addFile(job, 'dir/file.txt', 'edit', true);
  assert.deepEqual(job.files, [{ path: 'Dir/File.txt', kind: 'delete' }]);
  assert.deepEqual(job.editedPaths, ['DIR\\FILE.txt', 'dir/file.txt']);
  assert.deepEqual(calls, [
    ['journal', 'journal', 'DIR\\FILE.txt', 'tool'],
    ['event', 'one', 'file.edited', 'DIR\\FILE.txt'],
    ['claim', 'one', 'DIR\\FILE.txt'],
    ['journal', 'journal', 'dir/file.txt', 'tool'],
    ['event', 'one', 'file.edited', 'dir/file.txt'],
    ['claim', 'one', 'dir/file.txt'],
  ]);
});

test('absent journal and failing version capture or claim still allow edit recording', () => {
  const { api, calls } = fixture({
    versions: {
      captureBeforeEdit() { throw Error('baseline unavailable'); },
      watchClaim() { throw Error('watch unavailable'); },
    },
    fileJournal: null,
  });
  const job = { id: 'one', version: 'v1' };
  api.rememberToolFile(job, 'edit', 'a.txt');
  api.finishToolFile(job, 'edit', true);
  api.addFile(job, 'b.txt', undefined, true);
  assert.deepEqual(job.editedPaths, ['a.txt', 'b.txt']);
  assert.deepEqual(calls, [['event', 'one', 'file.edited', 'a.txt'], ['event', 'one', 'file.edited', 'b.txt']]);
  assert.deepEqual(job.files, [{ path: 'b.txt', kind: 'edit' }]);
});

test('finished turns append JSON lines and are retrieved in order by session, across reader instances', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-turn-files-'));
  const file = path.join(dir, 'turn-files.jsonl');
  t.after(() => { fs.rmSync(file, { force: true }); fs.rmdirSync(dir); });
  const { api } = fixture({ TURN_FILES: file });
  api.recordTurnFiles({});
  api.recordTurnFiles({ files: [] });
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(api.turnFilesFor(new Set(['s1'])), []);
  const base = { id: 'first', finishedAt: '2024-01-01', cwd: 'work', agent: 'codex', files: [{ path: '문서.txt', kind: 'edit' }] };
  api.recordTurnFiles({ ...base, sessionId: 's1', root: 'root' });
  fs.appendFileSync(file, 'invalid JSON\nnull\n\n');
  api.recordTurnFiles({ ...base, id: 'other', sessionId: 's2', root: 's1' });
  api.recordTurnFiles({ ...base, id: 'second', sessionId: 's1' });
  api.recordTurnFiles({ ...base, id: 'unknown' });
  const reader = fixture({ TURN_FILES: file }).api;
  const records = reader.turnFilesFor(new Set(['s1']));
  assert.deepEqual(records, [
    { ts: base.finishedAt, jobId: 'first', agent: 'codex', session_id: 's1', root: 'root', cwd: 'work', files: base.files },
    { ts: base.finishedAt, jobId: 'second', agent: 'codex', session_id: 's1', root: null, cwd: 'work', files: base.files },
  ]);
  assert.deepEqual(reader.turnFilesFor(new Set([null])).map(r => r.jobId), ['unknown']);
  const unreachable = fixture({ TURN_FILES: path.join(dir, 'missing', 'turn-files.jsonl') }).api;
  assert.doesNotThrow(() => unreachable.recordTurnFiles(base));
  assert.deepEqual(unreachable.turnFilesFor(new Set(['s1'])), []);
});
