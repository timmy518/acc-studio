#!/usr/bin/env node
'use strict';
// Checks that the English and Korean documents match each other (npm run docs:check).
//
//   node scripts/docs/check.js                 full check (exit 1 on errors)
//   node scripts/docs/check.js --lang ko       one language only: links, anchors, images, switch lines (no pairing checks)
//   node scripts/docs/check.js --stamp [--force]  record both files' sha256 per pair in docs/i18n-sync.json
//                                              (refuses a pair where only one side changed, unless --force)
//   node scripts/docs/check.js --fix-anchors [--dry-run]  in English docs, turn Korean #anchors into the English ones
//                                              (n-th Korean heading ↔ n-th English heading)
//   node scripts/docs/check.js --glossary [out.md]  「…」 screen words in Korean docs → the English UI dictionary,
//                                              printed, or written to out.md (an OUTPUT file: documents of a pair
//                                              and other existing .md files are refused)
// Dictionary format: keys may carry a note {#...} (never shown) and translations a count word {n|one|other};
// a Korean text with several English ones (two dictionaries, notes) is matched when any of them appears.
// Keys that are HTML fragments are also read piece by piece (text between tags), and a label with a note after it
// ('X (…)', 'X · …') also counts for a quote of the bare label X.
//   options: --root <dir>, --verbose (print every line; otherwise 40 per kind)
//
// Pairs: docs/en/<path> ↔ docs/ko/<path>, and X.md ↔ X.ko.md for README, CHANGELOG, CONTRIBUTING, deploy/NAS-install-guide
// and scripts/docs-shots/README (lib.js TOP_PAIRS; a pair with neither file is skipped).
// Errors: a one-sided file · b different structure · c broken link/anchor · d image problems · e sync record.
// Images (d): a shot is shown as one picture, docs/images/<lang>/dark/<name>.png (the window has one theme since 1.4.0; the
// folder keeps its old name). Every picture a doc or a catalog points at must exist, every PNG under docs/images must be used
// by a doc or a catalog, and nothing may be left of the old light theme: no light/dark pair block, no light picture. Every picture
// must have passed the screenshot tool's language check (no Hangul in an English picture, the window in the picture's language):
// docs/images/<lang>/lang-check.json, written by scripts/docs-shots/capture.js, holds the SHA-256 of each picture that did.
// Warnings: screen words missing from the English doc, English docs pointing at Korean ones.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const L = require('./lib');
const embed = require('./embed');

const LANG_RECORD = 'lang-check.json'; // docs/images/<lang>/lang-check.json (scripts/docs-shots/capture.js)
const CATS = {
  a: '한쪽 언어에만 있는 파일',
  b: '두 언어판의 구조가 다름',
  c: '깨진 링크·앵커',
  d: '그림',
  e: '동기화 기록과 다름',
  wq: '화면 글자가 영어판에 없음',
  wk: '영어 문서가 한국어 문서를 가리킴',
  wl: '그림 폭 다시 계산 가능',
  ws: '동기화 기록 정리 필요'
};

// ---------- UI dictionary ----------
const stripDecor = s => String(s).replace(/[\p{Extended_Pictographic}️‍▾]/gu, '').replace(/\s+/g, ' ').trim();
const escRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Dictionary format (web/i18n.js, src/server/i18n.js): a key may carry a note {#...} that is never shown
// ('고정{#묶음}' is the Korean 「고정」), and a translation may pick a word by count with {n|one|other}.
const bareKey = s => String(s).replace(/\{#[^{}]*\}/g, '');
const PLURAL_RE = /\{(\d+)\|([^|{}]*)\|([^|{}]*)\}/g;

function loadDict(root) {
  const entries = [];
  for (const rel of ['web/i18n/en.json', 'src/i18n/en.json']) {
    try {
      const j = JSON.parse(fs.readFileSync(L.abs(root, rel), 'utf8'));
      for (const [k, v] of Object.entries(j)) if (typeof v === 'string') entries.push({ ko: bareKey(k), en: v, src: rel });
    } catch { /* missing dictionary: nothing to look up */ }
  }
  const size = entries.length;
  // keys that are HTML fragments: the text between tags, paired by position when both sides have as many pieces
  // (a key may start or end inside a tag: '{0}">이름</button>…' → '이름')
  const pieces = s => s.split(/<[^>]*>/).map(x => x.replace(/^[^<>]*["']>/, '').replace(/<[^>]*$/, '').trim()).filter(Boolean);
  for (const e of entries.slice()) {
    if (!e.ko.includes('<')) continue;
    const k = pieces(e.ko), v = pieces(e.en);
    if (k.length < 2 || k.length !== v.length) continue;
    k.forEach((t, i) => { if (/[가-힣]/.test(t) && t !== e.ko) entries.push({ ko: t, en: v[i], src: `${e.src} (HTML)` }); });
  }
  // one Korean text can have several English ones (two dictionaries, or notes {#...}): keep them all
  const add = (map, key, e) => {
    const cur = map.get(key);
    if (!cur) map.set(key, { ...e, ens: [e.en], srcs: [e.src] });
    else if (!cur.ens.includes(e.en)) { cur.ens.push(e.en); cur.srcs.push(e.src); }
  };
  const exact = new Map(), norm = new Map(), pat = new Map();
  for (const e of entries) {
    add(exact, e.ko, e);
    const n = stripDecor(e.ko);
    if (n) add(norm, n, e);
    if (/\{\d+\}/.test(n) && n.replace(/\{\d+\}/g, '').trim().length >= 2) add(pat, n, e);
  }
  const patterns = [...pat.entries()].map(([n, e]) => ({ re: new RegExp('^' + n.split(/\{\d+\}/).map(escRe).join('.+?') + '$'), fixed: n.replace(/\{\d+\}/g, '').length, e }));
  // a label with a note after it ('… 붙이기 (대화당 Haiku 호출 1번)', '화면 언어 · Language') also stands for the
  // bare label: its English with the same kind of tail removed is one more candidate
  const tailed = [...norm.entries()].filter(([n]) => / (\(|·)/.test(n));
  const tailCands = n => {
    const out = [];
    for (const [key, e] of tailed) {
      if (!key.startsWith(n + ' (') && !key.startsWith(n + ' ·')) continue;
      for (const en of e.ens) out.push(en, en.replace(/\s*(\([^()]*\)|·[^·]*)$/, ''));
    }
    return out;
  };
  const withTails = (e, n, how) => {
    const ens = [...e.ens];
    for (const c of tailCands(n)) if (c && !ens.includes(c)) ens.push(c);
    return { ...e, ens, how };
  };
  return {
    size,
    // → { en (first candidate), ens (every candidate), how: 'exact'|'norm'|'tail'|'pattern', src } or null
    lookup(q) {
      const k = bareKey(q);
      const n = stripDecor(k);
      if (exact.has(k)) return withTails(exact.get(k), n, 'exact');
      if (!n) return null;
      if (norm.has(n)) return withTails(norm.get(n), n, 'norm');
      const t = tailCands(n);
      if (t.length) return { en: t[0], ens: [...new Set(t)], how: 'tail', src: '' };
      // the pattern with the most fixed text wins; it must cover at least 40% of the quote
      let best = null;
      for (const x of patterns) if (x.re.test(n) && (!best || x.fixed > best.fixed)) best = x;
      return best && best.fixed / n.length >= 0.4 ? { ...best.e, how: 'pattern' } : null;
    }
  };
}
// The ways an English UI string can appear: with every {n|one|other} as "one", and as "other".
function englishForms(en) {
  const s = String(en);
  if (!/\{\d+\|/.test(s)) return [s];
  const one = s.replace(PLURAL_RE, '$2'), other = s.replace(PLURAL_RE, '$3');
  return one === other ? [one] : [one, other];
}
// Does the English document show this English UI string (or one of several candidates)?
// Placeholders ({0}) match anything; a count word {n|one|other} matches either form.
function englishShown(enText, en) {
  const hay = stripDecor(enText); // decorations (emoji, ↔, ▾) are dropped on both sides
  const cands = Array.isArray(en) ? en : [en];
  return cands.some(c => englishForms(c).some(form => {
    const pieces = stripDecor(form).split(/\{\d+\}/).map(s => s.trim()).filter(s => s.length >= 2);
    return pieces.every(p => hay.includes(p));
  }));
}

// ---------- document model ----------
function loadDocs(root, rels) {
  const docs = new Map();
  for (const rel of rels) {
    const { text } = L.readDoc(root, rel);
    const scan = L.scanMarkdown(text);
    const blocks = L.findBlocks(scan.lines, scan.inCode).map(b => ({ ...b, parsed: L.parseBlock(b, rel) }));
    const imageNames = [];
    const blockLines = new Set();
    for (const b of blocks) { for (let k = b.start; k <= b.end; k++) blockLines.add(k); if (b.parsed.info.name) imageNames.push({ name: b.parsed.info.name, line: b.start }); }
    for (const l of scan.links) {
      if (l.kind !== 'mdimg') continue;
      const r = L.resolveLink(rel, l.target);
      const img = r && L.parseImagePath(r.path);
      if (img) imageNames.push({ name: img.name, line: l.line });
    }
    imageNames.sort((x, y) => x.line - y.line);
    docs.set(rel, { rel, text, scan, blocks, blockLines, imageNames, slugs: L.headingSlugs(scan.headings) });
  }
  return docs;
}
const slugsCache = new Map();
function slugsOf(root, rel, docs) {
  if (docs.has(rel)) return docs.get(rel).slugs;
  const key = root + '|' + rel;
  if (!slugsCache.has(key)) slugsCache.set(key, L.headingSlugs(L.scanMarkdown(L.readDoc(root, rel).text).headings));
  return slugsCache.get(key);
}

function loadSync(root) {
  try { const j = JSON.parse(fs.readFileSync(L.abs(root, L.SYNC_FILE), 'utf8')); return { ...j, pairs: j.pairs || {} }; }
  catch { return { pairs: {} }; }
}
function saveSync(root, sync) {
  const pairs = {};
  for (const k of Object.keys(sync.pairs).sort()) pairs[k] = sync.pairs[k];
  const out = {
    note: '두 언어판 문서 쌍마다 두 파일의 sha256(BOM을 빼고 줄 끝을 LF로 맞춰 계산). 두 언어판을 함께 고친 뒤 npm run docs:stamp로 갱신한다.',
    pairs
  };
  fs.mkdirSync(path.dirname(L.abs(root, L.SYNC_FILE)), { recursive: true });
  fs.writeFileSync(L.abs(root, L.SYNC_FILE), JSON.stringify(out, null, 2) + '\n', 'utf8');
}
function syncState(root, pair, rec) {
  const enSha = L.hashDoc(root, pair.en), koSha = L.hashDoc(root, pair.ko);
  if (!rec) return { enSha, koSha, state: 'new', changed: ['en', 'ko'] };
  const changed = [];
  if (rec.enSha256 !== enSha) changed.push('en');
  if (rec.koSha256 !== koSha) changed.push('ko');
  return { enSha, koSha, state: changed.length ? 'changed' : 'same', changed };
}

// ---------- check ----------
function runCheck(root, opts = {}) {
  const only = opts.lang || null; // 'ko' | 'en' | null
  const errors = [], warnings = [];
  const err = (cat, file, line, msg) => errors.push({ cat, file, line, msg });
  const warn = (cat, file, line, msg) => warnings.push({ cat, file, line, msg });
  const pairs = L.listPairs(root);
  const rels = [];
  for (const p of pairs) {
    if (p.enExists && only !== 'ko') rels.push(p.en);
    if (p.koExists && only !== 'en') rels.push(p.ko);
  }
  const docs = loadDocs(root, rels);
  const langs = only ? [only] : L.LANGS;
  const pairDocs = new Set(pairs.flatMap(p => [p.en, p.ko]));

  // a, b, e — pairing
  if (!only) {
    const enDir = L.exists(root, 'docs/en');
    const missing = pairs.filter(p => !p.enExists || !p.koExists);
    if (!enDir && missing.length) {
      const n = missing.filter(p => p.en.startsWith('docs/en/')).length;
      if (n) err('a', 'docs/en', 0, `영어판 폴더가 아직 없음: 영어 상세 문서 ${n}개가 없음(한쪽만 보려면 --lang ko)`);
      for (const p of missing.filter(x => !x.en.startsWith('docs/en/'))) err('a', p.enExists ? p.en : p.ko, 0, `짝 파일 없음: ${p.enExists ? p.ko : p.en}`);
    } else {
      for (const p of missing) err('a', p.enExists ? p.en : p.ko, 0, `짝 파일 없음: ${p.enExists ? p.ko : p.en}`);
    }
    const sync = loadSync(root);
    for (const p of pairs.filter(x => x.enExists && x.koExists)) {
      const en = docs.get(p.en), ko = docs.get(p.ko);
      compareStructure(en, ko, err);
      const s = syncState(root, p, sync.pairs[p.en]);
      if (s.state === 'new') err('e', p.en, 0, `동기화 기록 없음(${p.en} ↔ ${p.ko}): 두 언어판을 맞춘 뒤 npm run docs:stamp`);
      else if (s.state === 'changed') {
        if (s.changed.length === 2) err('e', p.en, 0, `두 언어판 모두 기록 뒤에 바뀜: 서로 맞는지 확인하고 npm run docs:stamp`);
        else {
          const side = s.changed[0] === 'en' ? p.en : p.ko, other = s.changed[0] === 'en' ? p.ko : p.en;
          err('e', side, 0, `이쪽만 기록 뒤에 바뀜. 짝 문서 ${other}도 함께 고친 뒤 npm run docs:stamp (짝을 고칠 필요가 없으면 npm run docs:stamp -- --force)`);
        }
      }
      quoteWarnings(root, en, ko, opts.dict || loadDict(root), warn);
    }
    for (const k of Object.keys(sync.pairs)) {
      const p = pairs.find(x => x.en === k);
      if (!p || !p.enExists || !p.koExists) warn('ws', L.SYNC_FILE, 0, `짝이 다 있지 않은 기록: ${k} (npm run docs:stamp가 정리)`);
    }
  }

  // c, d — per document
  const usedFiles = new Set(); // docs/images/… files a doc or a catalog points at
  const variantChecked = new Map(); // name → first referencing doc
  for (const doc of docs.values()) {
    const lang = L.docLang(doc.rel);
    // switch line / block format
    for (const p of embed.checkDoc(root, doc.rel, doc.text)) {
      if (/^그림 폭이 바뀌어/.test(p.msg)) warn('wl', doc.rel, p.line, p.msg);
      else if (/언어 전환 줄/.test(p.msg)) (p.level === 'error' ? err : warn)('b', doc.rel, p.line, p.msg);
      else (p.level === 'error' ? err : warn)('d', doc.rel, p.line, p.msg);
    }
    for (const b of doc.blocks) {
      const { info } = b.parsed;
      for (const a of b.imgs) { const r = L.resolveLink(doc.rel, a.src || ''); if (r && L.parseImagePath(r.path)) usedFiles.add(r.path); }
      if (!info.name) continue;
      if (!variantChecked.has(info.name)) variantChecked.set(info.name, { file: doc.rel, line: b.start + 1 });
    }
    for (const l of doc.scan.links) {
      if (l.kind !== 'mdimg') continue;
      const r = L.resolveLink(doc.rel, l.target);
      if (r && L.parseImagePath(r.path)) usedFiles.add(r.path);
    }
    // links
    for (const l of doc.scan.links) {
      if (doc.blockLines.has(l.line) && l.kind === 'img') continue; // block images: checked as images
      const r = L.resolveLink(doc.rel, l.target);
      if (!r) continue;
      const shownLine = l.line + 1;
      if (r.path !== doc.rel && !L.exists(root, r.path)) {
        // a missing document of a known pair is reported once under "a" (or ignored with --lang)
        if (!pairDocs.has(r.path)) err('c', doc.rel, shownLine, `링크 대상 없음: ${l.target}`);
        continue;
      }
      if (r.anchor !== null && r.anchor !== '' && /\.md$/i.test(r.path)) {
        const slugs = slugsOf(root, r.path, docs);
        const a = L.decodeAnchor(r.anchor).toLowerCase();
        if (!slugs.includes(a)) err('c', doc.rel, shownLine, `앵커 없음: ${l.target}`);
      }
      if (lang === 'en' && L.docLang(r.path) === 'ko' && /\.md$/i.test(r.path) && !embed.SWITCH_RE.test(doc.scan.lines[l.line])) {
        warn('wk', doc.rel, shownLine, `한국어 문서를 가리킴: ${l.target}`);
      }
    }
  }
  // d — every shot a doc uses needs its picture in each language
  for (const [name, at] of [...variantChecked.entries()].sort()) {
    const missing = [];
    for (const lang of langs) if (!L.exists(root, L.imageRel(lang, L.SINGLE_THEME, name))) missing.push(`${lang}/${L.SINGLE_THEME}`);
    if (missing.length) err('d', at.file, at.line, `그림 파일 없음: ${name}.png의 ${missing.join(', ')} (docs/images/<언어>/dark/)`);
  }
  // d — the catalogs' links must point at existing pictures
  const catalogs = (only ? [only] : L.LANGS).map(l => `docs/images/${l}/catalog.md`).concat(only ? [] : ['docs/images/catalog.md']);
  for (const cat of catalogs) {
    if (!L.exists(root, cat)) continue;
    const scan = L.scanMarkdown(L.readDoc(root, cat).text);
    for (const l of scan.links) {
      const r = L.resolveLink(cat, l.target);
      if (!r || !/\.png$/i.test(r.path)) continue;
      usedFiles.add(r.path);
      if (!L.exists(root, r.path)) err('d', cat, l.line + 1, `그림 목록이 가리키는 그림 없음: ${l.target}`);
    }
  }
  // d — the old light theme's pictures go (used or not), and a PNG no doc and no catalog uses
  for (const rel of listImageFiles(root, only)) {
    const img = L.parseImagePath(rel);
    if (img && img.theme === L.OLD_THEME) err('d', rel, 0, `라이트 테마 그림이 남아 있음(화면 테마가 하나라 라이트 그림은 없어졌음. 지우고, 문서는 dark 그림을 가리키기): ${rel}`);
    else if (!usedFiles.has(rel)) err('d', rel, 0, `문서와 그림 목록 어디에서도 쓰지 않는 그림 파일(지우거나 문서·그림 목록에 넣기): ${rel}`);
  }
  // d — every picture passed the screenshot tool's language check (scripts/docs-shots/lang-scan.js): an English picture shows no
  // Hangul and every picture shows the window in its language. The tool records the SHA-256 of each picture that passed in
  // docs/images/<lang>/lang-check.json; a picture with no record, or one that differs from it, was not taken by the tool with the
  // check passing (Korean in an English picture, a picture made or edited by hand).
  for (const lang of langs) {
    const recRel = `docs/images/${lang}/${LANG_RECORD}`;
    const pics = listImageFiles(root, lang).filter(rel => { const img = L.parseImagePath(rel); return img && img.lang === lang && img.theme === L.SINGLE_THEME; });
    if (!pics.length) continue;
    let rec = null;
    try { rec = JSON.parse(fs.readFileSync(L.abs(root, recRel), 'utf8')); } catch { rec = null; }
    if (!rec || !rec.shots || typeof rec.shots !== 'object') {
      err('d', recRel, 0, `그림 언어 검사 기록이 없음: 이 언어의 그림을 스크린샷 도구로 다시 찍기 (node scripts/docs-shots/capture.js --lang ${lang})`);
      continue;
    }
    const names = new Set();
    for (const rel of pics) {
      const name = L.parseImagePath(rel).name; names.add(name);
      const want = rec.shots[name];
      const retake = `node scripts/docs-shots/capture.js --lang ${lang} --only ${name}`;
      if (!want) err('d', rel, 0, `언어 검사를 거치지 않은 그림(스크린샷 도구로 찍기: ${retake}): ${rel}`);
      else if (want !== crypto.createHash('sha256').update(fs.readFileSync(L.abs(root, rel))).digest('hex')) err('d', rel, 0, `그림이 언어 검사 기록과 다름: 손으로 바꿨거나 검사에 떨어진 그림(다시 찍기: ${retake}): ${rel}`);
    }
    for (const name of Object.keys(rec.shots)) if (!names.has(name)) warn('ws', recRel, 0, `그림 파일이 없는 기록: ${name} (전체 촬영이 정리)`);
  }
  return { errors, warnings, docs: docs.size, pairs: pairs.length };
}

// Every PNG under docs/images (one language's folders with --lang), as paths relative to the root.
function listImageFiles(root, only = null) {
  const out = [];
  const walk = rel => {
    const dir = L.abs(root, rel);
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const child = `${rel}/${ent.name}`;
      if (ent.isDirectory()) walk(child);
      else if (/\.png$/i.test(ent.name)) out.push(child);
    }
  };
  if (only) walk(`docs/images/${only}`); else walk('docs/images');
  return out;
}

function compareStructure(en, ko, err) {
  const levels = d => d.scan.headings.map(h => h.level);
  const le = levels(en), lk = levels(ko);
  if (le.join() !== lk.join()) {
    let i = 0;
    while (i < Math.max(le.length, lk.length) && le[i] === lk[i]) i++;
    const he = en.scan.headings[i], hk = ko.scan.headings[i];
    err('b', en.rel, he ? he.line + 1 : 0, `제목 수준 순서가 다름(${le.length}개 ↔ ${lk.length}개). ${i + 1}번째 제목: ${he ? '#'.repeat(he.level) + ' ' + he.text : '(없음)'} ↔ ${hk ? '#'.repeat(hk.level) + ' ' + hk.text : '(없음)'} (${ko.rel})`);
  }
  const ie = en.imageNames.map(x => x.name), ik = ko.imageNames.map(x => x.name);
  if (ie.join() !== ik.join()) {
    let i = 0;
    while (i < Math.max(ie.length, ik.length) && ie[i] === ik[i]) i++;
    err('b', en.rel, en.imageNames[i] ? en.imageNames[i].line + 1 : 0, `그림 순서가 다름(${ie.length}개 ↔ ${ik.length}개). ${i + 1}번째: ${ie[i] || '(없음)'} ↔ ${ik[i] || '(없음)'} (${ko.rel})`);
  }
  if (en.scan.codeBlocks !== ko.scan.codeBlocks) err('b', en.rel, 0, `코드 블록 수가 다름: ${en.scan.codeBlocks} ↔ ${ko.scan.codeBlocks} (${ko.rel})`);
  if (en.scan.tables.join() !== ko.scan.tables.join()) err('b', en.rel, 0, `표의 줄 수가 다름: [${en.scan.tables.join(', ')}] ↔ [${ko.scan.tables.join(', ')}] (${ko.rel})`);
}

function quoteWarnings(root, en, ko, dict, warn) {
  const seen = new Set();
  for (const q of ko.scan.quotes) {
    if (seen.has(q.text)) continue;
    seen.add(q.text);
    const hit = dict.lookup(q.text);
    if (hit && !englishShown(en.text, hit.ens)) warn('wq', en.rel, 0, `「${q.text}」(${ko.rel}:${q.line + 1}) → 영어 화면 글자 ${hit.ens.map(s => `"${s}"`).join(' 또는 ')}가 영어판에 없음`);
  }
}

// ---------- stamp ----------
function stamp(root, { force = false } = {}) {
  const sync = loadSync(root);
  const pairs = L.listPairs(root);
  const res = { written: [], refused: [], skipped: [], removed: [] };
  for (const p of pairs) {
    if (!p.enExists || !p.koExists) { res.skipped.push(p); continue; }
    const s = syncState(root, p, sync.pairs[p.en]);
    if (s.state === 'same') continue;
    if (s.state === 'changed' && s.changed.length === 1 && !force) { res.refused.push({ ...p, changed: s.changed[0] }); continue; }
    sync.pairs[p.en] = { ko: p.ko, enSha256: s.enSha, koSha256: s.koSha };
    res.written.push(p);
  }
  for (const k of Object.keys(sync.pairs)) {
    const p = pairs.find(x => x.en === k);
    if (!p || (!p.enExists && !p.koExists)) { delete sync.pairs[k]; res.removed.push(k); }
  }
  if (res.written.length || res.removed.length || !L.exists(root, L.SYNC_FILE)) saveSync(root, sync);
  return res;
}

// ---------- fix anchors ----------
function fixAnchors(root, { dryRun = false } = {}) {
  const res = { fixed: [], unresolved: [], files: [] };
  const enDocs = L.listPairs(root).filter(p => p.enExists).map(p => p.en);
  const headCache = new Map();
  const heads = rel => {
    if (!headCache.has(rel)) {
      const h = L.scanMarkdown(L.readDoc(root, rel).text).headings;
      headCache.set(rel, { h, slugs: L.headingSlugs(h) });
    }
    return headCache.get(rel);
  };
  for (const rel of enDocs) {
    const doc = L.readDoc(root, rel);
    const scan = L.scanMarkdown(doc.text);
    const lines = scan.lines.slice();
    let n = 0;
    const byLine = new Map();
    for (const l of scan.links) if (l.kind === 'md' || l.kind === 'ref' || l.kind === 'a') (byLine.get(l.line) || byLine.set(l.line, []).get(l.line)).push(l);
    for (const [i, links] of byLine) {
      for (const l of links.sort((a, b) => b.start - a.start)) {
        const r = L.resolveLink(rel, l.target);
        if (!r || !r.anchor || !/\.md$/i.test(r.path) || L.docLang(r.path) !== 'en' || !L.exists(root, r.path)) continue;
        const target = heads(r.path);
        const a = L.decodeAnchor(r.anchor).toLowerCase();
        if (target.slugs.includes(a)) continue;
        const koRel = L.counterpart(r.path);
        const where = `${rel}:${i + 1} ${l.target}`;
        if (!koRel || !L.exists(root, koRel)) { res.unresolved.push(`${where} (한국어 짝 문서 없음)`); continue; }
        const ko = heads(koRel);
        const idx = ko.slugs.indexOf(a);
        if (idx < 0) { res.unresolved.push(`${where} (한국어 문서 ${koRel}에도 이 제목이 없음)`); continue; }
        const enH = target.h[idx];
        if (!enH || enH.level !== ko.h[idx].level) { res.unresolved.push(`${where} (${idx + 1}번째 제목의 수준·개수가 두 언어판에서 다름)`); continue; }
        const hashAt = l.target.indexOf('#');
        const next = l.target.slice(0, hashAt + 1) + target.slugs[idx];
        lines[i] = lines[i].slice(0, l.start) + next + lines[i].slice(l.end);
        res.fixed.push(`${where} → #${target.slugs[idx]}`);
        n++;
      }
    }
    if (n) {
      res.files.push(rel);
      if (!dryRun) L.writeDoc(root, rel, lines.join('\n'), doc.eol, doc.bom);
    }
  }
  return res;
}

// ---------- glossary ----------
const GLOSSARY_TITLE = '# 화면 글자 대응표';
// The --glossary file argument is where the table is WRITTEN. Refuse a document of a pair and any other existing
// .md file that is not an earlier glossary, so a mistaken "input" argument cannot overwrite a README.
function glossaryTargetProblem(root, file) {
  const absFile = path.resolve(file);
  const rel = path.relative(root, absFile).split(path.sep).join('/');
  const pairDocs = new Set(L.listPairs(root).flatMap(p => [p.en, p.ko]));
  if (pairDocs.has(rel)) return `문서 쌍의 파일이라 쓰지 않음: ${rel} (--glossary 뒤의 파일은 입력이 아니라 출력 파일)`;
  if (/\.md$/i.test(absFile) && fs.existsSync(absFile)) {
    const first = fs.readFileSync(absFile, 'utf8').replace(/^﻿/, '').split(/\r?\n/, 1)[0];
    if (first !== GLOSSARY_TITLE) return `이미 있는 문서라 쓰지 않음: ${absFile} (--glossary 뒤의 파일은 출력 파일. 새 이름이나 예전 대응표 파일을 주세요)`;
  }
  return null;
}
function glossary(root, dict = loadDict(root)) {
  const kos = L.listPairs(root).filter(p => p.koExists).map(p => p.ko);
  const cell = s => String(s).replace(/\|/g, '\\|').replace(/\n/g, ' ');
  const HOW = { exact: '그대로', norm: '이모지·▾·공백 뺀 꼴', tail: '뒤에 덧붙은 설명(… (…), … · …)을 뺀 꼴', pattern: '자리표시({0}) 꼴, 확인 필요' };
  const out = [GLOSSARY_TITLE, '',
    `> \`node scripts/docs/check.js --glossary\`로 만든 표. 한국어 문서에서 「…」로 인용한 화면 글자를 영어 사전(web/i18n/en.json, src/i18n/en.json, 항목 ${dict.size}개)에서 찾은 결과입니다.`,
    '> 영어 문서에는 이 표의 영어 글자를 그대로 씁니다. 「사전에 없음」은 화면 글자가 아니거나 화면에서 조합되는 글자이니 문맥에 맞게 옮깁니다. `{0|file|files}`는 수가 1이면 앞, 아니면 뒤의 낱말이고, 후보가 여럿(「또는」)이면 문맥에 맞는 하나를 씁니다.', ''];
  let total = 0, found = 0;
  for (const rel of kos) {
    const scan = L.scanMarkdown(L.readDoc(root, rel).text);
    const seen = new Set(); const rows = [];
    for (const q of scan.quotes) {
      if (seen.has(q.text)) continue;
      seen.add(q.text); total++;
      const hit = dict.lookup(q.text);
      if (hit) found++;
      rows.push(`| ${cell(q.text)} | ${hit ? hit.ens.map(cell).join(' 또는 ') : '(사전에 없음)'} | ${hit ? HOW[hit.how] : ''} |`);
    }
    if (!rows.length) continue;
    out.push(`## ${rel}`, '', '| 한국어 문서의 「…」 | 영어 화면 글자 | 찾은 방법 |', '|---|---|---|', ...rows, '');
  }
  out.splice(4, 0, `> 인용 ${total}개 중 사전에서 찾은 것 ${found}개.`);
  return { text: out.join('\n'), total, found };
}

// ---------- CLI ----------
function parseArgs(argv) {
  const o = { root: L.DEFAULT_ROOT, lang: null, stamp: false, force: false, fixAnchors: false, dryRun: false, glossary: false, glossaryFile: null, verbose: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root') o.root = path.resolve(argv[++i]);
    else if (a === '--lang') { o.lang = argv[++i]; if (!L.LANGS.includes(o.lang)) throw new Error('--lang은 ko 또는 en'); }
    else if (a === '--stamp') o.stamp = true;
    else if (a === '--force') o.force = true;
    else if (a === '--fix-anchors') o.fixAnchors = true;
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--verbose') o.verbose = true;
    else if (a === '--glossary') { o.glossary = true; if (argv[i + 1] && !argv[i + 1].startsWith('--')) o.glossaryFile = argv[++i]; }
    else if (a === '-h' || a === '--help') o.help = true;
    else throw new Error(`알 수 없는 선택지: ${a}`);
  }
  return o;
}

function printList(items, label, verbose) {
  const groups = new Map();
  for (const it of items) (groups.get(it.cat) || groups.set(it.cat, []).get(it.cat)).push(it);
  for (const [cat, list] of [...groups.entries()].sort()) {
    console.log(`\n[${label} ${cat}] ${CATS[cat]} — ${list.length}건`);
    const shown = verbose ? list : list.slice(0, 40);
    for (const it of shown) console.log(`  ${it.file}${it.line ? ':' + it.line : ''}  ${it.msg}`);
    if (shown.length < list.length) console.log(`  … 외 ${list.length - shown.length}건 (--verbose로 모두 보기)`);
  }
}

function main(argv = process.argv.slice(2)) {
  const o = parseArgs(argv);
  if (o.help) {
    const lines = fs.readFileSync(__filename, 'utf8').split(/\r?\n/).slice(2);
    const n = lines.findIndex(l => !l.startsWith('//'));
    console.log(lines.slice(0, n < 0 ? lines.length : n).map(l => l.replace(/^\/\/ ?/, '')).join('\n'));
    return 0;
  }
  if (o.glossary) {
    if (o.glossaryFile) {
      const why = glossaryTargetProblem(o.root, o.glossaryFile);
      if (why) { console.error(`거절: ${why}`); return 2; }
    }
    const g = glossary(o.root);
    if (o.glossaryFile) { fs.writeFileSync(path.resolve(o.glossaryFile), g.text, 'utf8'); console.log(`대응표: ${path.resolve(o.glossaryFile)} (인용 ${g.total}개, 사전에서 찾음 ${g.found}개)`); }
    else console.log(g.text);
    return 0;
  }
  if (o.stamp) {
    const r = stamp(o.root, { force: o.force });
    for (const p of r.written) console.log(`기록함: ${p.en} ↔ ${p.ko}`);
    for (const k of r.removed) console.log(`기록 지움(파일 없음): ${k}`);
    for (const p of r.skipped) console.log(`건너뜀(짝 없음): ${p.enExists ? p.en : p.ko}`);
    for (const p of r.refused) console.log(`거절: ${p.changed === 'en' ? p.en : p.ko}만 바뀜. 짝 문서 ${p.changed === 'en' ? p.ko : p.en}도 함께 고친 뒤 다시 하거나, 짝을 고칠 필요가 없으면 --force`);
    console.log(`동기화 기록: 갱신 ${r.written.length}, 거절 ${r.refused.length}, 건너뜀 ${r.skipped.length}`);
    return r.refused.length ? 1 : 0;
  }
  if (o.fixAnchors) {
    const r = fixAnchors(o.root, { dryRun: o.dryRun });
    for (const f of r.fixed) console.log(`${o.dryRun ? '바꿀 것' : '고침'}: ${f}`);
    for (const u of r.unresolved) console.log(`못 고침: ${u}`);
    console.log(`앵커: 고침 ${r.fixed.length}, 못 고침 ${r.unresolved.length}, 파일 ${r.files.length}개`);
    return r.unresolved.length ? 1 : 0;
  }
  const r = runCheck(o.root, { lang: o.lang });
  printList(r.errors, '오류', o.verbose);
  printList(r.warnings, '경고', o.verbose);
  const count = cat => r.errors.filter(e => e.cat === cat).length;
  console.log(`\n문서 검사${o.lang ? ` (${o.lang}만)` : ''}: 문서 ${r.docs}개, 오류 ${r.errors.length} (a ${count('a')} · b ${count('b')} · c ${count('c')} · d ${count('d')} · e ${count('e')}), 경고 ${r.warnings.length}`);
  if (r.errors.some(e => e.cat === 'e')) console.log('두 언어판을 함께 고친 뒤 `npm run docs:stamp`로 동기화 기록을 갱신하세요.');
  return r.errors.length ? 1 : 0;
}

module.exports = { runCheck, stamp, fixAnchors, glossary, glossaryTargetProblem, loadDict, englishShown, englishForms, stripDecor, main };
if (require.main === module) {
  try { process.exitCode = main(); } catch (e) { console.error(e.message); process.exitCode = 2; }
}
