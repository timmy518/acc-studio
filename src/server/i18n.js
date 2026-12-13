'use strict';
/* The language of text the server writes for people: error answers, notes, approval-card text, labels.
   Korean is the source and the key, exactly as on the pages (web/i18n.js):
     T('저장했습니다')                -> 'Saved' when the language is English
     T('파일 {0}개를 지웠습니다', n)  -> 'Deleted {0} files' with {0} filled in
     T`세션 ${id} 없음`               -> key '세션 {0} 없음'
   As on the pages, a translation picks the word for a count with {n|one|other} ('{0} {0|file|files}') and a key may
   carry a note {#...} that is never shown ('고정{#묶음}' is shown as '고정' in Korean).
   A key with no translation is returned as written, so nothing breaks while a translation is missing.
   Text for the models is not translated here: what the window writes for them (notices, delegated tasks, notes, reviews …)
   is written in both languages side by side and picked with current() (prompts.js byLang, agent-messages.js L), while tool
   descriptions, most tool results and the console logs stay as they are.

   The language is one setting for the whole server (settings.lang: '' = automatic, 'ko', 'en'). Automatic follows
   AGENTCHAT_LANG, then the language of this computer (Intl locale), and is English for anything that is not Korean. */
const fs = require('node:fs');
const path = require('node:path');

const SUPPORTED = ['ko', 'en'];
const DICT_FILES = l => [
  path.join(__dirname, '..', '..', 'web', 'i18n', `${l}.json`), // the page dictionary (shared words)
  path.join(__dirname, '..', 'i18n', `${l}.json`)               // server-only text
];
let setting = '';
let lang = '';
const dicts = new Map();

function systemLang() {
  const loc = process.env.AGENTCHAT_LANG || (() => { try { return Intl.DateTimeFormat().resolvedOptions().locale; } catch { return ''; } })() || process.env.LANG || '';
  return /^ko/i.test(loc) ? 'ko' : 'en';
}
const resolve = s => SUPPORTED.includes(s) ? s : systemLang();
function setLang(s) { setting = SUPPORTED.includes(s) ? s : ''; lang = resolve(setting); return lang; }
function current() { if (!lang) lang = resolve(setting); return lang; }
function chosen() { return setting; }
function dict(l) {
  if (l === 'ko') return null;
  if (!dicts.has(l)) {
    const d = {};
    for (const f of DICT_FILES(l)) { try { Object.assign(d, JSON.parse(fs.readFileSync(f, 'utf8'))); } catch { /* missing or broken file: Korean stays */ } }
    dicts.set(l, d);
  }
  return dicts.get(l);
}
const fill = (s, vals) => !vals.length ? s : s
  .replace(/\{(\d+)\|([^|{}]*)\|([^|{}]*)\}/g, (m, i, one, other) => (i < vals.length ? (Number(String(vals[i]).replace(/,/g, '')) === 1 ? one : other) : m))
  .replace(/\{(\d+)\}/g, (m, i) => (i < vals.length ? String(vals[i]) : m));
const bare = s => (s.includes('{#') ? s.replace(/\{#[^{}]*\}/g, '') : s);

function T(first, ...vals) {
  if (first == null) return first;
  const d = dict(current());
  if (Array.isArray(first) && first.raw) { // tagged template
    let key = first[0];
    for (let i = 0; i < vals.length; i++) key += `{${i}}` + first[i + 1];
    if (d && d[key] != null) return fill(d[key], vals);
    let out = bare(first[0]);
    for (let i = 0; i < vals.length; i++) out += String(vals[i]) + bare(first[i + 1]);
    return out;
  }
  const s = String(first);
  return fill(d && d[s] != null ? d[s] : bare(s), vals);
}
// the same text in a given language, whatever the server's language is (for a page that asked for another one)
function Tin(l, first, ...vals) { const keep = lang; lang = resolve(l); try { return T(first, ...vals); } finally { lang = keep; } }
function reload(english) {
  dicts.clear();
  if (english) dicts.set('en', english);
}

module.exports = { T, Tin, setLang, current, chosen, systemLang, reload, fill, bare, SUPPORTED, DICT_FILES };
