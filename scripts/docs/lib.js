'use strict';
// Shared helpers for the bilingual documentation tools (embed.js, check.js).
// Paths handed around here are POSIX-style and relative to the repository root ("docs/ko/features.md").
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULT_ROOT = path.resolve(__dirname, '..', '..');
const CONTENT_WIDTH = 830;   // GitHub body width in px (approx.)
const LANGS = ['ko', 'en'];
// The window has one theme (since 1.4.0). Every picture is docs/images/<lang>/dark/<name>.png: the folder keeps the name it had
// when there were two themes, because hundreds of links in the docs use it. There are no light pictures and no light/dark
// pairs any more: a light picture or a pair block left in a doc is an error, and embed.js turns a pair into the single picture.
const SINGLE_THEME = 'dark';
const OLD_THEME = 'light';
// the theme labels the old pair blocks put after their alt texts (read only to take them off again)
const OLD_THEME_LABELS = [' (라이트)', ' (다크)', ' (light)', ' (dark)'];
const SYNC_FILE = 'docs/i18n-sync.json';
// Pairs outside docs/<lang>/ (X.md is English, X.ko.md Korean). A pair is skipped when neither file exists.
// AGENTS.md, CLAUDE.md and GEMINI.md carry both languages in one file and are not pairs.
const TOP_PAIRS = [
  ['README.md', 'README.ko.md'],
  ['CHANGELOG.md', 'CHANGELOG.ko.md'],
  ['CONTRIBUTING.md', 'CONTRIBUTING.ko.md'],
  ['deploy/NAS-install-guide.md', 'deploy/NAS-install-guide.ko.md'],
  ['scripts/docs-shots/README.md', 'scripts/docs-shots/README.ko.md']
];

const abs = (root, rel) => path.join(root, ...rel.split('/'));
const exists = (root, rel) => fs.existsSync(abs(root, rel));
const sha256 = text => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

// Text with BOM removed and line ends folded to LF; eol/bom remember how to write it back.
function readDoc(root, rel) {
  let raw = fs.readFileSync(abs(root, rel), 'utf8');
  const bom = raw.charCodeAt(0) === 0xfeff;
  if (bom) raw = raw.slice(1);
  return { text: raw.replace(/\r\n/g, '\n'), eol: raw.includes('\r\n') ? '\r\n' : '\n', bom };
}
function writeDoc(root, rel, text, eol = '\n', bom = false) {
  const body = eol === '\r\n' ? text.replace(/\r?\n/g, '\r\n') : text;
  fs.writeFileSync(abs(root, rel), (bom ? '﻿' : '') + body, 'utf8');
}
// Line ends (CRLF/LF) and a BOM do not change the hash.
const hashDoc = (root, rel) => sha256(readDoc(root, rel).text);

function docLang(rel) {
  const m = /^docs\/(ko|en)\//.exec(rel);
  if (m) return m[1];
  return /\.ko\.md$/i.test(rel) ? 'ko' : 'en';
}
function counterpart(rel) {
  const m = /^docs\/(ko|en)\/(.+)$/.exec(rel);
  if (m) return `docs/${m[1] === 'ko' ? 'en' : 'ko'}/${m[2]}`;
  if (/\.ko\.md$/i.test(rel)) return rel.replace(/\.ko\.md$/i, '.md');
  if (/\.md$/i.test(rel)) return rel.replace(/\.md$/i, '.ko.md');
  return null;
}

function walkMd(root, relDir) {
  const out = [];
  const dir = abs(root, relDir);
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = `${relDir}/${ent.name}`;
    if (ent.isDirectory()) out.push(...walkMd(root, rel));
    else if (/\.md$/i.test(ent.name)) out.push(rel);
  }
  return out;
}

// [{ en, ko, enExists, koExists }]
function listPairs(root) {
  const pairs = [];
  for (const [en, ko] of TOP_PAIRS) {
    const enExists = exists(root, en), koExists = exists(root, ko);
    if (enExists || koExists) pairs.push({ en, ko, enExists, koExists });
  }
  const keys = new Set();
  for (const lang of LANGS) for (const rel of walkMd(root, `docs/${lang}`)) keys.add(rel.slice(`docs/${lang}/`.length));
  for (const key of [...keys].sort()) {
    const en = `docs/en/${key}`, ko = `docs/ko/${key}`;
    pairs.push({ en, ko, enExists: exists(root, en), koExists: exists(root, ko) });
  }
  return pairs;
}
function listDocs(root) {
  const docs = [];
  for (const p of listPairs(root)) {
    if (p.enExists) docs.push(p.en);
    if (p.koExists) docs.push(p.ko);
  }
  return docs;
}

// ---------- links ----------
function relFrom(docRel, targetRel) {
  return path.posix.relative(path.posix.dirname(docRel), targetRel) || path.posix.basename(targetRel);
}
// { path, anchor } relative to the root, or null for URLs and mail links.
function resolveLink(docRel, target) {
  let t = String(target || '').trim().replace(/^<|>$/g, '');
  if (!t || /^[a-z][a-z0-9+.-]*:/i.test(t) || t.startsWith('//')) return null;
  const hash = t.indexOf('#');
  let p = hash >= 0 ? t.slice(0, hash) : t;
  const anchor = hash >= 0 ? t.slice(hash + 1) : null;
  const q = p.indexOf('?');
  if (q >= 0) p = p.slice(0, q);
  try { p = decodeURI(p); } catch { /* keep as written */ }
  let rel;
  if (!p) rel = docRel;
  else if (p.startsWith('/')) rel = path.posix.normalize(p.slice(1));
  else rel = path.posix.normalize(path.posix.join(path.posix.dirname(docRel), p));
  return { path: rel.replace(/\/$/, ''), anchor };
}
function decodeAnchor(a) {
  try { return decodeURIComponent(a); } catch { return a; }
}

// ---------- headings / anchors (GitHub style) ----------
function headingText(raw) {
  return raw
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/`/g, '');
}
// Lower case, punctuation and symbols (emoji, 「」, ▾ …) removed, each space becomes "-", Hangul kept.
function slugify(raw) {
  return headingText(raw).trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
}
function headingSlugs(headings) {
  const seen = new Map();
  return headings.map(h => {
    const base = slugify(h.text);
    const n = seen.get(base);
    seen.set(base, n === undefined ? 1 : n + 1);
    return n === undefined ? base : `${base}-${n}`;
  });
}

// ---------- markdown scan ----------
const maskCode = line => line.replace(/`[^`]*`/g, m => ' '.repeat(m.length));
const MD_LINK = /(!?)\[((?:[^\[\]]|\[[^\[\]]*\])*)\]\(\s*(<[^>]*>|[^)\s]*)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g;
const HTML_LINK = /<(img|a)\b[^>]*?\b(src|href)="([^"]*)"/gi;
const REF_DEF = /^(\s{0,3}\[[^\]]+\]:\s*)(\S+)/;

function scanMarkdown(text) {
  const lines = text.split('\n');
  const out = { lines, inCode: [], headings: [], codeBlocks: 0, tables: [], links: [], quotes: [] };
  let fence = null, rows = 0;
  const endTable = () => { if (rows) out.tables.push(rows); rows = 0; };
  lines.forEach((line, i) => {
    const f = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      out.inCode[i] = true;
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length && line.trim() === f[1]) fence = null;
      return;
    }
    if (f) { fence = f[1]; out.codeBlocks++; out.inCode[i] = true; endTable(); return; }
    out.inCode[i] = false;
    if (/^\s*\|/.test(line)) rows++; else endTable();
    const h = /^(#{1,6})\s+(.+?)(?:\s+#+)?\s*$/.exec(line);
    if (h) out.headings.push({ level: h[1].length, text: h[2], line: i });
    const masked = maskCode(line);
    let m;
    MD_LINK.lastIndex = 0;
    while ((m = MD_LINK.exec(masked))) {
      let start = m.index + 1 + m[1].length + m[2].length + 2;
      while (masked[start] === ' ' || masked[start] === '\t') start++;
      out.links.push({ line: i, kind: m[1] ? 'mdimg' : 'md', text: line.slice(m.index + 1 + m[1].length, m.index + 1 + m[1].length + m[2].length), target: line.slice(start, start + m[3].length), start, end: start + m[3].length, matchStart: m.index, matchEnd: m.index + m[0].length });
    }
    HTML_LINK.lastIndex = 0;
    while ((m = HTML_LINK.exec(masked))) {
      const start = m.index + m[0].length - 1 - m[3].length;
      out.links.push({ line: i, kind: m[1].toLowerCase(), text: '', target: line.slice(start, start + m[3].length), start, end: start + m[3].length });
    }
    const r = REF_DEF.exec(masked);
    if (r) out.links.push({ line: i, kind: 'ref', text: '', target: line.slice(r[1].length, r[1].length + r[2].length), start: r[1].length, end: r[1].length + r[2].length });
    const qre = /「([^」]+)」/g;
    while ((m = qre.exec(masked))) out.quotes.push({ line: i, text: line.slice(m.index + 1, m.index + 1 + m[1].length) });
  });
  endTable();
  return out;
}

// ---------- images ----------
function pngSize(file) {
  try {
    const fd = fs.openSync(file, 'r');
    const b = Buffer.alloc(24);
    try { fs.readSync(fd, b, 0, 24, 0); } finally { fs.closeSync(fd); }
    if (b.readUInt32BE(12) !== 0x49484452) return null; // "IHDR"
    return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  } catch { return null; }
}
const imageRel = (lang, theme, name) => `docs/images/${lang}/${theme}/${name}.png`;
// Width of a picture in the document language; falls back to the older flat docs/images/<name>.png.
function imageWidth(root, lang, name) {
  for (const rel of [imageRel(lang, SINGLE_THEME, name), `docs/images/${name}.png`]) {
    const s = pngSize(abs(root, rel));
    if (s) return s.width;
  }
  return null;
}
// Image path relative to the root → { lang, theme, name } (lang/theme null for the old flat layout; theme 'light' only for a
// picture of the old light theme, which is reported).
function parseImagePath(rel) {
  const m = /^docs\/images\/(?:(ko|en)\/(light|dark)\/)?([^/]+)\.png$/.exec(rel || '');
  return m ? { lang: m[1] || null, theme: m[2] || null, name: m[3] } : null;
}
// The shots are taken at device pixel ratio 1, so a picture's natural width is its size on the screen.
// Narrower than the body → that many px (a menu or a phone view is not blown up); as wide or wider → 100% of the body.
const singleWidth = width => (width && width < CONTENT_WIDTH ? String(width) : '100%');

const escAttr = s => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const unescAttr = s => s.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
// an alt text without the theme label an old pair block put after it
const stripThemeLabel = alt => { for (const s of OLD_THEME_LABELS) { if (alt === s.trim()) return ''; if (alt.endsWith(s)) return alt.slice(0, -s.length); } return alt; };

// b: { docRel, indent, lang, name, alt, width ('<px>' or '100%') } → the lines of the picture's block
function renderBlock(b) {
  const src = relFrom(b.docRel, imageRel(b.lang, SINGLE_THEME, b.name));
  return [`${b.indent}<p align="center">`, `${b.indent}  <img src="${src}" alt="${escAttr(b.alt || '')}" width="${b.width}">`, `${b.indent}</p>`];
}

const BLOCK_OPEN = /^(\s*)<p align="center"(?: data-layout="(side|stack)")?>\s*$/;
const BLOCK_OPEN_LOOSE = /^\s*<p\b[^>]*>\s*$/i;
const BLOCK_CLOSE = /^\s*<\/p>\s*$/i;
const attrsOf = s => { const a = {}; let m; const re = /([\w-]+)="([^"]*)"/g; while ((m = re.exec(s))) a[m[1].toLowerCase()] = m[2]; return a; };

// Image blocks: a <p ...> line, <img> lines, </p>. Returns raw blocks; parseBlock() validates them.
function findBlocks(lines, inCode = []) {
  const blocks = [];
  for (let i = 0; i < lines.length; i++) {
    if (inCode[i] || !BLOCK_OPEN_LOOSE.test(lines[i])) continue;
    let j = i + 1;
    while (j < lines.length && j - i <= 12 && !BLOCK_CLOSE.test(lines[j]) && lines[j].trim() !== '') j++;
    const closed = j < lines.length && BLOCK_CLOSE.test(lines[j]);
    const end = closed ? j : j - 1;
    const imgs = [];
    for (let k = i; k <= end; k++) {
      let m; const re = /<img\b([^>]*?)\/?>/gi;
      while ((m = re.exec(lines[k]))) imgs.push(attrsOf(m[1]));
    }
    if (!imgs.length) continue;
    const open = BLOCK_OPEN.exec(lines[i]);
    blocks.push({ start: i, end, closed, strictOpen: !!open, indent: open ? open[1] : (/^\s*/.exec(lines[i])[0]), forcedLayout: open ? open[2] || null : null, imgs });
    i = end;
  }
  return blocks;
}

const PAIR_GONE = '라이트·다크 한 쌍 블록은 없어졌음(화면 테마가 하나): node scripts/docs/embed.js가 다크 그림 한 장짜리 블록으로 바꿈';

// → { info, errors } ; info = { indent, lang, name, alt, kind: 'single'|'pair', width }
// kind 'pair' is an old light/dark pair block (always an error); its name and alt text (without the theme labels) are read so
// that embed.js can turn it into the single picture.
function parseBlock(block, docRel) {
  const errors = [];
  if (!block.closed) errors.push('</p>로 닫히지 않음');
  if (!block.strictOpen) errors.push('여는 줄이 <p align="center">가 아님');
  if (block.imgs.length === 1) return parseSingle(block, docRel, errors);
  if (block.imgs.length !== 2) errors.push(`<img>가 ${block.imgs.length}개(다크 그림 1개여야 함)`);
  else errors.push(PAIR_GONE);
  const parsed = block.imgs.map(a => {
    const r = resolveLink(docRel, a.src || '');
    return { a, img: r && parseImagePath(r.path) };
  });
  const names = [...new Set(parsed.map(p => p.img && p.img.name).filter(Boolean))];
  if (parsed.some(p => !p.img || !p.img.lang)) errors.push('그림 경로가 images/<ko|en>/dark/<이름>.png 꼴이 아님');
  if (names.length > 1) errors.push(`한 블록에 그림 이름이 여럿: ${names.join(', ')}`);
  const langs = [...new Set(parsed.map(p => p.img && p.img.lang).filter(Boolean))];
  if (langs.length > 1) errors.push('한 블록에 두 언어의 그림이 섞임');
  const lang = langs[0] || docLang(docRel);
  // the alt text of the dark picture (else the first), without its theme label
  const pick = parsed.find(p => p.img && p.img.theme === SINGLE_THEME) || parsed[0];
  const alt = pick ? stripThemeLabel(unescAttr(pick.a.alt || '')) : '';
  const info = { indent: block.indent, lang, name: names[0] || null, alt, kind: 'pair', width: null };
  return { info, errors };
}
// One <img>: the dark picture, an alt text without a theme label, width '<px>' or '100%'.
function parseSingle(block, docRel, errors) {
  const a = block.imgs[0];
  const r = resolveLink(docRel, a.src || '');
  const img = r && parseImagePath(r.path);
  if (!img || !img.lang) errors.push('그림 경로가 images/<ko|en>/dark/<이름>.png 꼴이 아님');
  else if (img.theme !== SINGLE_THEME) errors.push(`그림이 dark 폴더에 있지 않음(${img.theme}). 라이트 그림은 없어졌음: images/${img.lang}/dark/${img.name}.png를 가리키기`);
  if (block.forcedLayout) errors.push('data-layout은 더 쓰지 않음(라이트·다크 한 쌍 블록에만 쓰던 것)');
  const lang = (img && img.lang) || docLang(docRel);
  const alt = unescAttr(a.alt || '');
  if (stripThemeLabel(alt) !== alt) errors.push(`그림의 대체 글에 테마 표시가 붙음: ${alt}`);
  const width = a.width || '';
  if (!/^(\d+|100%)$/.test(width)) errors.push(`그림의 width가 픽셀 수나 100%가 아님: ${width || '(없음)'}`);
  const info = { indent: block.indent, lang, name: (img && img.name) || null, alt, kind: 'single', width };
  return { info, errors };
}

module.exports = {
  DEFAULT_ROOT, CONTENT_WIDTH, LANGS, SINGLE_THEME, OLD_THEME, SYNC_FILE, TOP_PAIRS,
  abs, exists, sha256, readDoc, writeDoc, hashDoc, docLang, counterpart, walkMd, listPairs, listDocs,
  relFrom, resolveLink, decodeAnchor, headingText, slugify, headingSlugs, maskCode, scanMarkdown,
  pngSize, imageRel, imageWidth, parseImagePath, singleWidth, escAttr, unescAttr, stripThemeLabel, renderBlock,
  findBlocks, parseBlock, PAIR_GONE
};
