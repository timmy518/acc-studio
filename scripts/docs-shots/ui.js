'use strict';
// The window's own words in the language of a run, for the steps that look for a piece of UI text (a section title, a card's
// state). Korean is the key, as in the product (web/i18n.js, src/server/i18n.js): ui('작업 버전') is 'Work version' in English.
// The page dictionary (web/i18n/en.json) comes first, the server's (src/i18n/en.json) fills the rest. A key with no translation
// stays Korean, exactly as the window then shows it. The two marks of the dictionaries work as in the product: a translation
// picks the word for a count with {n|one|other}, and a key may carry a note {#...} that is never shown.
//   const { ui, uiRe } = require('./ui')('en');
//   ui('{0} 파일로 분기', ui('종료 후'))   -> 'Branch from files: After finish'
//   ui('바뀌는 파일 {0}개: {1}', 2, 'a, b') -> '2 files change: a, b' (the product's own fill, so {0|one|other} is chosen)
//   ui('고정{#묶음}')                       -> 'Pinned' (Korean: '고정')
//   uiRe('수행 단계 {0}개', '^')          -> a RegExp source that matches '12 steps' and '1 step' (each {n} matches anything,
//                                            each {n|one|other} matches either word)
const fs = require('node:fs'), path = require('node:path');
const REPO = path.resolve(__dirname, '..', '..');
const { fill, bare } = require(path.join(REPO, 'src', 'server', 'i18n.js'));
const cache = new Map();
function dict(lang) {
  if (lang === 'ko') return {};
  if (!cache.has(lang)) {
    const d = {};
    for (const f of [path.join(REPO, 'src', 'i18n', `${lang}.json`), path.join(REPO, 'web', 'i18n', `${lang}.json`)]) {
      try { Object.assign(d, JSON.parse(fs.readFileSync(f, 'utf8'))); } catch (e) { /* missing: Korean stays */ }
    }
    cache.set(lang, d);
  }
  return cache.get(lang);
}
const missing = new Set();
module.exports = function forLang(lang) {
  const d = dict(lang);
  const raw = key => { if (lang !== 'ko' && d[key] == null) missing.add(key); return d[key] != null ? d[key] : bare(key); };
  const ui = (key, ...vals) => fill(raw(key), vals);
  const esc = s => s.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
  // split on both marks; the plural mark becomes (?:one|other), a plain {n} matches anything (lazily)
  const uiRe = (key, anchor = '') => anchor + raw(key).split(/(\{\d+(?:\|[^|{}]*\|[^|{}]*)?\})/).map(part => {
    const m = /^\{\d+(?:\|([^|{}]*)\|([^|{}]*))?\}$/.exec(part);
    if (!m) return esc(part);
    return m[1] != null ? `(?:${esc(m[1])}|${esc(m[2])})` : '[\\s\\S]*?';
  }).join('');
  return { lang, ui, uiRe, missing };
};
