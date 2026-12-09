'use strict';
// Where the plain sign-in password lives, and the move from the old Korean names.
//
//   <folder>\password.txt   the password (first line); the folder is LIVE_VIEW_TOKEN_DIR or <program folder>\access
//   <folder>\README.txt     a short explanation, in English and Korean
//
// Up to 1.3.0 the default folder was <program folder>\접속용 비밀번호 and the files were 비밀번호.txt and 읽어주세요.txt
// (`npm run start:pc`, `npm run lab` and the NAS already used an "access" folder, with the Korean file names inside).
// settle() runs once at server start and moves what it finds, so the password devices already know keeps working:
//   1. The new folder is missing and the old folder (next to it, same parent) exists: the old folder is renamed.
//   2. password.txt has no password yet: the first old file with one (<folder>\비밀번호.txt, then <old folder>\비밀번호.txt)
//      is renamed to password.txt; if that fails, its password is written to password.txt and the old file is removed
//      when it can be. If password.txt cannot be written either, the server keeps reading (and watching) the old file.
//   3. password.txt already has a password: it wins. Old password files are left as they are (and named in the notes).
//   4. The old explanation file 읽어주세요.txt is removed, and the old folder too once nothing else is in it.
// Every step stays inside one parent folder (a rename, never a copy to another drive), and no step can stop the sign-in:
// a failure only changes which file is read.
const fs = require('node:fs');
const path = require('node:path');

const DIR = 'access', FILE = 'password.txt', README = 'README.txt';
const OLD_DIR = '접속용 비밀번호';
const OLD_FILE = '비밀번호.txt';
const OLD_README = '읽어주세요.txt';

const isDir = p => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const exists = p => { try { fs.lstatSync(p); return true; } catch { return false; } };
const firstLine = f => { try { return fs.readFileSync(f, 'utf8').split(/\r?\n/)[0].trim(); } catch { return ''; } };

// The old folder that belongs to `dir`: only the default layout <parent>\access had one, next to it.
function legacyDirFor(dir) {
  return path.basename(path.resolve(dir)).toLowerCase() === DIR ? path.join(path.dirname(path.resolve(dir)), OLD_DIR) : '';
}

function settle(dir, opts = {}) {
  const fsx = opts.fs || fs; // tests pass a wrapper that makes chosen calls fail
  const tryDo = (what, fn) => { try { fn(); return true; } catch (e) { notes.push(`${what}: ${e.code || e.message}`); return false; } };
  dir = path.resolve(dir);
  const legacy = opts.legacyDir === undefined ? legacyDirFor(dir) : opts.legacyDir;
  const file = path.join(dir, FILE);
  const notes = [];
  const result = extra => ({ file, readme: path.join(dir, README), notes, ...extra });

  // 1. the whole old folder becomes the new one
  if (legacy && !exists(dir) && isDir(legacy)) {
    if (tryDo(`could not rename ${legacy}`, () => fsx.renameSync(legacy, dir))) notes.push(`renamed ${legacy} -> ${dir}`);
  }
  // 2. an old password file becomes password.txt
  let readFrom = null;
  if (!firstLine(file)) {
    for (const old of [path.join(dir, OLD_FILE), legacy && path.join(legacy, OLD_FILE)].filter(Boolean)) {
      const t = firstLine(old);
      if (!t) continue;
      try { fsx.mkdirSync(dir, { recursive: true }); } catch { /* the write below reports it */ }
      if (tryDo(`could not rename ${old}`, () => fsx.renameSync(old, file)) && firstLine(file) === t) { notes.push(`renamed ${old} -> ${file}`); break; }
      if (tryDo(`could not write ${file}`, () => fsx.writeFileSync(file, t + '\r\n')) && firstLine(file) === t) {
        notes.push(`copied the password from ${old} to ${file}`);
        if (tryDo(`could not remove ${old}`, () => fsx.unlinkSync(old))) notes.push(`removed ${old}`);
        break;
      }
      readFrom = old; // nothing could be written: keep using the old file
      notes.push(`reading the password from ${old}`);
      break;
    }
  } else {
    for (const old of [path.join(dir, OLD_FILE), legacy && path.join(legacy, OLD_FILE)].filter(Boolean)) {
      if (exists(old)) notes.push(`${file} wins; left ${old} unused`);
    }
  }
  if (readFrom) return result({ file: readFrom, readme: path.join(path.dirname(readFrom), README), legacy: true });
  // 4. leftovers of the old layout
  for (const d of [dir, legacy].filter(Boolean)) {
    const r = path.join(d, OLD_README);
    if (exists(r) && tryDo(`could not remove ${r}`, () => fsx.unlinkSync(r))) notes.push(`removed ${r}`);
  }
  if (legacy && isDir(legacy)) {
    let left = null; try { left = fs.readdirSync(legacy); } catch { /* unreadable: leave it */ }
    if (left && !left.length && tryDo(`could not remove ${legacy}`, () => fsx.rmdirSync(legacy))) notes.push(`removed the empty ${legacy}`);
  }
  return result({ legacy: false });
}

const README_TEXT = [
  'ACC Studio: password for other devices',
  '',
  'The first line of password.txt in this folder is the password another device types to open ACC Studio.',
  '- To change it, replace the first line of password.txt and save. The server reads it again by itself, and other devices sign in again.',
  '- You can also see and change it under "Access" in the window\'s menu.',
  '- The window opened on this PC needs no password.',
  '',
  '이 폴더의 password.txt 첫 줄이 다른 기기에서 ACC Studio에 들어올 때 넣는 비밀번호입니다.',
  '- 바꾸고 싶으면 password.txt의 첫 줄을 원하는 문자열로 고쳐 저장하면 됩니다. 서버가 자동으로 다시 읽고, 다른 기기는 다시 로그인하게 됩니다.',
  '- 대화창 메뉴의 「🔑 접속」에서도 보고 바꿀 수 있습니다.',
  '- 이 PC에서 여는 창은 비밀번호 없이 열립니다.',
  ''
].join('\r\n');

module.exports = { settle, legacyDirFor, README_TEXT, DIR, FILE, README, OLD_DIR, OLD_FILE, OLD_README };
