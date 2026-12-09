'use strict';
// The sign-in password folder and its move from the old Korean names (src/server/token-files.js), in temporary folders.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const tf = require('../src/server/token-files');

const base = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-token-files-'));
const put = (f, text) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
const first = f => fs.readFileSync(f, 'utf8').split(/\r?\n/)[0];
const failing = (...names) => { const x = { ...fs }; for (const n of names) x[n] = () => { throw Object.assign(Error('refused in the test'), { code: 'EBUSY' }); }; return x; };

test('the names are English and the old ones are known', () => {
  assert.deepStrictEqual([tf.DIR, tf.FILE, tf.README], ['access', 'password.txt', 'README.txt']);
  assert.deepStrictEqual([tf.OLD_DIR, tf.OLD_FILE, tf.OLD_README], ['접속용 비밀번호', '비밀번호.txt', '읽어주세요.txt']);
  assert.match(tf.README_TEXT, /^ACC Studio: password for other devices/);
  assert.match(tf.README_TEXT, /password\.txt/);
  assert.doesNotMatch(tf.README_TEXT, /비밀번호\.txt|읽어주세요/);
});

test('nothing there: password.txt in the new folder, nothing created yet', () => {
  const b = base(), dir = path.join(b, 'access');
  const r = tf.settle(dir);
  assert.strictEqual(r.file, path.join(dir, 'password.txt'));
  assert.strictEqual(r.readme, path.join(dir, 'README.txt'));
  assert.deepStrictEqual(r.notes, []);
  assert.deepStrictEqual(fs.readdirSync(b), []);
});

test('only the old folder: it is renamed, the password kept, the old explanation removed', () => {
  const b = base(), dir = path.join(b, 'access'), old = path.join(b, '접속용 비밀번호');
  put(path.join(old, '비밀번호.txt'), 'pw-old\r\n'); put(path.join(old, '읽어주세요.txt'), '설명');
  const r = tf.settle(dir);
  assert.strictEqual(r.file, path.join(dir, 'password.txt'));
  assert.strictEqual(first(r.file), 'pw-old');
  assert.ok(!fs.existsSync(old), 'the old folder is gone');
  assert.deepStrictEqual(fs.readdirSync(dir), ['password.txt']);
});

test('only the new folder: left as it is', () => {
  const b = base(), dir = path.join(b, 'access');
  put(path.join(dir, 'password.txt'), 'pw-new\r\n'); put(path.join(dir, 'README.txt'), 'x');
  const r = tf.settle(dir);
  assert.strictEqual(first(r.file), 'pw-new');
  assert.deepStrictEqual(r.notes, []);
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['README.txt', 'password.txt']);
});

test('both folders with a password: password.txt wins, the old folder is not touched', () => {
  const b = base(), dir = path.join(b, 'access'), old = path.join(b, '접속용 비밀번호');
  put(path.join(dir, 'password.txt'), 'pw-new\r\n'); put(path.join(old, '비밀번호.txt'), 'pw-old\r\n');
  const r = tf.settle(dir);
  assert.strictEqual(r.file, path.join(dir, 'password.txt'));
  assert.strictEqual(first(r.file), 'pw-new');
  assert.strictEqual(first(path.join(old, '비밀번호.txt')), 'pw-old');
  assert.ok(r.notes.some(n => /wins/.test(n)), r.notes.join('\n'));
});

test('both folders, the new one without a password: the old password moves in and the old folder goes', () => {
  const b = base(), dir = path.join(b, 'access'), old = path.join(b, '접속용 비밀번호');
  fs.mkdirSync(dir); put(path.join(old, '비밀번호.txt'), 'pw-old\r\n'); put(path.join(old, '읽어주세요.txt'), '설명');
  const r = tf.settle(dir);
  assert.strictEqual(first(r.file), 'pw-old');
  assert.ok(!fs.existsSync(old));
});

test('an empty password.txt does not hide the old password', () => {
  const b = base(), dir = path.join(b, 'access');
  put(path.join(dir, 'password.txt'), '\r\n'); put(path.join(dir, '비밀번호.txt'), 'pw-old\r\n');
  const r = tf.settle(dir);
  assert.strictEqual(first(r.file), 'pw-old');
  assert.ok(!fs.existsSync(path.join(dir, '비밀번호.txt')));
});

test('an access folder with the old file names inside (start:pc, lab, NAS): renamed in place', () => {
  const b = base(), dir = path.join(b, 'access');
  put(path.join(dir, '비밀번호.txt'), 'pw-pc\r\n'); put(path.join(dir, '읽어주세요.txt'), '설명');
  const r = tf.settle(dir);
  assert.strictEqual(first(r.file), 'pw-pc');
  assert.deepStrictEqual(fs.readdirSync(dir), ['password.txt']);
});

test('renames refused (a locked file): the password is copied and the old file removed', () => {
  const b = base(), dir = path.join(b, 'access'), old = path.join(b, '접속용 비밀번호');
  put(path.join(old, '비밀번호.txt'), 'pw-old\r\n');
  const r = tf.settle(dir, { fs: failing('renameSync') });
  assert.strictEqual(r.file, path.join(dir, 'password.txt'));
  assert.strictEqual(first(r.file), 'pw-old');
  assert.ok(!fs.existsSync(old), 'the emptied old folder is removed');
  assert.ok(r.notes.some(n => /could not rename/.test(n)) && r.notes.some(n => /copied/.test(n)), r.notes.join('\n'));
});

test('renames refused and the old file cannot be removed: the copy is used, the old file stays', () => {
  const b = base(), dir = path.join(b, 'access'), old = path.join(b, '접속용 비밀번호');
  put(path.join(old, '비밀번호.txt'), 'pw-old\r\n');
  const r = tf.settle(dir, { fs: failing('renameSync', 'unlinkSync', 'rmdirSync') });
  assert.strictEqual(first(r.file), 'pw-old');
  assert.strictEqual(r.file, path.join(dir, 'password.txt'));
  assert.ok(fs.existsSync(path.join(old, '비밀번호.txt')));
  // the next start: password.txt has the password and wins
  const again = tf.settle(dir);
  assert.strictEqual(again.file, path.join(dir, 'password.txt'));
});

test('nothing can be written: the server keeps reading the old file, so the sign-in still works', () => {
  const b = base(), dir = path.join(b, 'access'), old = path.join(b, '접속용 비밀번호');
  put(path.join(old, '비밀번호.txt'), 'pw-old\r\n');
  const r = tf.settle(dir, { fs: failing('renameSync', 'writeFileSync', 'mkdirSync') });
  assert.strictEqual(r.file, path.join(old, '비밀번호.txt'));
  assert.strictEqual(r.legacy, true);
  assert.strictEqual(first(r.file), 'pw-old');
});

test('a folder not named "access" (LIVE_VIEW_TOKEN_DIR) has no old folder beside it', () => {
  const b = base(), dir = path.join(b, 'token'), old = path.join(b, '접속용 비밀번호');
  put(path.join(old, '비밀번호.txt'), 'pw-other\r\n');
  assert.strictEqual(tf.legacyDirFor(dir), '');
  const r = tf.settle(dir);
  assert.strictEqual(r.file, path.join(dir, 'password.txt'));
  assert.ok(!fs.existsSync(dir));
  assert.ok(fs.existsSync(path.join(old, '비밀번호.txt')));
});
