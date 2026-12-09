'use strict';
// Shared helpers for the bilingual documentation tools (embed.js, check.js).
// Paths handed around here are POSIX-style and relative to the repository root ("docs/ko/features.md").
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULT_ROOT = path.resolve(__dirname, '..', '..');
const CONTENT_WIDTH = 830;   // GitHub body width in px (approx.)
const SIDE_MAX_WIDTH = 520;  // light/dark side by side up to this image width; wider images stack
const SIDE_MAX_PCT = 49;     // each image of a side-by-side pair takes at most 49% of the body
const LANGS = ['ko', 'en'];
const THEMES = ['light', 'dark'];
// Screens are shown in the dark theme. Only the shots marked themes: ['light', 'dark'] in scripts/docs-shots/shots.js
// (the ones used where the docs explain the theme) are also taken in light and shown as a light/dark pair.
const SINGLE_THEME = 'dark';
const SHOTS_FILE = 'scripts/docs-shots/shots.js';
const THEME_LABEL = { ko: { light: '라이트', dark: '다크' }, en: { light: 'light', dark: 'dark' } };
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
// Width of the image of that theme in the document language (light by default); falls back to the other theme and to the
// older flat docs/images/<name>.png.
function imageWidth(root, lang, name, theme = 'light') {
  for (const rel of [imageRel(lang, theme, name), imageRel(lang, theme === 'light' ? 'dark' : 'light', name), `docs/images/${name}.png`]) {
    const s = pngSize(abs(root, rel));
    if (s) return s.width;
  }
  return null;
}
// Image path relative to the root → { lang, theme, name } (lang/theme null for the old flat layout).
function parseImagePath(rel) {
  const m = /^docs\/images\/(?:(ko|en)\/(light|dark)\/)?([^/]+)\.png$/.exec(rel || '');
  return m ? { lang: m[1] || null, theme: m[2] || null, name: m[3] } : null;
}
const autoLayout = width => (width && width <= SIDE_MAX_WIDTH ? 'side' : 'stack');
const sidePct = width => (width ? Math.max(1, Math.min(SIDE_MAX_PCT, Math.floor(width / CONTENT_WIDTH * 100))) : SIDE_MAX_PCT);
// A single (dark) picture: the shots are taken at device pixel ratio 1, so its natural width is its size on the screen.
// Narrower than the body → that many px (a menu or a phone view is not blown up); as wide or wider → 100% of the body.
const singleWidth = width => (width && width < CONTENT_WIDTH ? String(width) : '100%');

// The themes of a shot definition: ['light', 'dark'] when it is marked with themes including 'light', otherwise ['dark'].
const shotThemes = shot => (shot && Array.isArray(shot.themes) && shot.themes.includes('light') ? THEMES.slice() : [SINGLE_THEME]);
// Names of the shots shown as a light/dark pair, read from <root>/scripts/docs-shots/shots.js (none when that file is missing).
// shots.js is a function of the run's language; it is called with the Korean demo world (world.js, ui.js beside it) or,
// when those are missing (small test trees), with stand-ins.
const themeCache = new Map();
function themeShots(root) {
  const file = path.resolve(abs(root, SHOTS_FILE));
  if (themeCache.has(file)) return themeCache.get(file);
  const set = new Set();
  if (fs.existsSync(file)) {
    const mod = require(file);
    let list = mod;
    if (typeof mod === 'function') {
      const dir = path.dirname(file);
      let ctx = { lang: 'ko', D: {}, ui: k => k, uiRe: k => k };
      if (fs.existsSync(path.join(dir, 'world.js')) && fs.existsSync(path.join(dir, 'ui.js'))) {
        const W = require(path.join(dir, 'world.js')).world('ko');
        const U = require(path.join(dir, 'ui.js'))('ko');
        ctx = { lang: 'ko', D: { ...W.D, REQ: W.REQ }, ui: U.ui, uiRe: U.uiRe };
      }
      list = mod(ctx);
    }
    for (const s of list || []) if (s && s.name && shotThemes(s).length > 1) set.add(s.name);
  }
  themeCache.set(file, set);
  return set;
}

const escAttr = s => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const unescAttr = s => s.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
const withTheme = (alt, lang, theme) => (alt ? `${alt} (${THEME_LABEL[lang][theme]})` : `(${THEME_LABEL[lang][theme]})`);

// b: { docRel, indent, lang, name, alt, kind: 'single'|'pair' (default pair), and
//      for a single picture: width ('<px>' or '100%'); for a pair: layout: 'side'|'stack', forced, pct }
// A single picture is the dark one, with the alt text as it is; a pair is light then dark, each alt text with its theme.
function renderBlock(b) {
  if (b.kind === 'single') {
    const src = relFrom(b.docRel, imageRel(b.lang, SINGLE_THEME, b.name));
    return [`${b.indent}<p align="center">`, `${b.indent}  <img src="${src}" alt="${escAttr(b.alt || '')}" width="${b.width}">`, `${b.indent}</p>`];
  }
  const open = `${b.indent}<p align="center"${b.forced ? ` data-layout="${b.layout}"` : ''}>`;
  const imgs = THEMES.map((theme, i) => {
    const src = relFrom(b.docRel, imageRel(b.lang, theme, b.name));
    const alt = escAttr(withTheme(b.alt, b.lang, theme));
    if (b.layout === 'side') return `${b.indent}  <img src="${src}" alt="${alt}" width="${b.pct}%">`;
    return `${b.indent}  <img src="${src}" alt="${alt}">${i === 0 ? '<br>' : ''}`;
  });
  return [open, ...imgs, `${b.indent}</p>`];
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

// → { info, errors } ; info = { indent, lang, name, alt, kind: 'single'|'pair', layout, forced, pct, width }
function parseBlock(block, docRel) {
  const errors = [];
  if (!block.closed) errors.push('</p>로 닫히지 않음');
  if (!block.strictOpen) errors.push('여는 줄이 <p align="center"> 또는 <p align="center" data-layout="side|stack">가 아님');
  if (block.imgs.length === 1) return parseSingle(block, docRel, errors);
  if (block.imgs.length !== 2) errors.push(`<img>가 ${block.imgs.length}개(다크 1개 또는 라이트·다크 2개여야 함)`);
  const parsed = block.imgs.map(a => {
    const r = resolveLink(docRel, a.src || '');
    return { a, img: r && parseImagePath(r.path) };
  });
  const names = [...new Set(parsed.map(p => p.img && p.img.name).filter(Boolean))];
  if (parsed.some(p => !p.img || !p.img.lang)) errors.push('그림 경로가 images/<ko|en>/<light|dark>/<이름>.png 꼴이 아님');
  if (names.length > 1) errors.push(`한 블록에 그림 이름이 여럿: ${names.join(', ')}`);
  const themes = parsed.map(p => p.img && p.img.theme);
  if (block.imgs.length === 2 && (themes[0] !== 'light' || themes[1] !== 'dark')) errors.push(`테마 순서가 light, dark가 아님(${themes.join(', ')})`);
  const langs = [...new Set(parsed.map(p => p.img && p.img.lang).filter(Boolean))];
  if (langs.length > 1) errors.push('한 블록에 두 언어의 그림이 섞임');
  const lang = langs[0] || docLang(docRel);
  let alt = null;
  parsed.forEach((p, i) => {
    const theme = (p.img && p.img.theme) || THEMES[i] || 'light';
    const label = THEME_LABEL[lang] && THEME_LABEL[lang][theme];
    const raw = unescAttr(p.a.alt || '');
    const suffix = ` (${label})`;
    let base = null;
    if (raw === `(${label})`) base = '';
    else if (raw.endsWith(suffix)) base = raw.slice(0, -suffix.length);
    if (base === null) errors.push(`대체 글이 「(${label})」로 끝나지 않음: ${raw}`);
    else if (alt === null) alt = base;
    else if (alt !== base) errors.push('라이트·다크의 대체 글이 서로 다름');
  });
  const width = block.imgs[0] && block.imgs[0].width;
  const layout = block.forcedLayout || (width ? 'side' : 'stack');
  const pctMatch = /^(\d+)%$/.exec(width || '');
  const info = { indent: block.indent, lang, name: names[0] || null, alt: alt || '', kind: 'pair', layout, forced: !!block.forcedLayout, pct: pctMatch ? Number(pctMatch[1]) : SIDE_MAX_PCT };
  return { info, errors };
}
// One <img>: the dark picture, an alt text without a theme label, width '<px>' or '100%'.
function parseSingle(block, docRel, errors) {
  const a = block.imgs[0];
  const r = resolveLink(docRel, a.src || '');
  const img = r && parseImagePath(r.path);
  if (!img || !img.lang) errors.push('그림 경로가 images/<ko|en>/<light|dark>/<이름>.png 꼴이 아님');
  else if (img.theme !== SINGLE_THEME) errors.push(`한 장짜리 블록의 그림이 다크가 아님(${img.theme})`);
  if (block.forcedLayout) errors.push('data-layout은 라이트·다크 한 쌍 블록에만 씀');
  const lang = (img && img.lang) || docLang(docRel);
  const alt = unescAttr(a.alt || '');
  const labels = LANGS.flatMap(l => THEMES.map(t => ` (${THEME_LABEL[l][t]})`));
  if (labels.some(s => alt.endsWith(s) || alt === s.trim())) errors.push(`한 장짜리 그림의 대체 글에 테마 표시가 붙음: ${alt}`);
  const width = a.width || '';
  if (!/^(\d+|100%)$/.test(width)) errors.push(`한 장짜리 그림의 width가 픽셀 수나 100%가 아님: ${width || '(없음)'}`);
  const info = { indent: block.indent, lang, name: (img && img.name) || null, alt, kind: 'single', layout: null, forced: false, pct: null, width };
  return { info, errors };
}

module.exports = {
  DEFAULT_ROOT, CONTENT_WIDTH, SIDE_MAX_WIDTH, SIDE_MAX_PCT, LANGS, THEMES, SINGLE_THEME, SHOTS_FILE, THEME_LABEL, SYNC_FILE, TOP_PAIRS,
  abs, exists, sha256, readDoc, writeDoc, hashDoc, docLang, counterpart, walkMd, listPairs, listDocs,
  relFrom, resolveLink, decodeAnchor, headingText, slugify, headingSlugs, maskCode, scanMarkdown,
  pngSize, imageRel, imageWidth, parseImagePath, autoLayout, sidePct, singleWidth, shotThemes, themeShots, escAttr, unescAttr, renderBlock,
  findBlocks, parseBlock
};
