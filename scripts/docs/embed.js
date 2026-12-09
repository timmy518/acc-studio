#!/usr/bin/env node
'use strict';
// Screenshots in the docs, in the language of each document: the dark picture alone, or a light/dark pair for the shots
// marked themes: ['light', 'dark'] in scripts/docs-shots/shots.js (the ones used where the docs explain the theme).
//
//   node scripts/docs/embed.js [files…]             convert old `![alt](…/images/<name>.png)` lines into blocks, turn blocks
//                                                  whose kind no longer fits the marking into the right kind (single ↔ pair),
//                                                  point catalog links at images/<lang>/catalog.md, add the language switch line
//   node scripts/docs/embed.js --relayout [files…]  also recompute widths and layouts of existing blocks (after image widths changed)
//   node scripts/docs/embed.js --check [files…]     report blocks of the wrong kind, a missing theme or not in the canonical form (exit 1)
//   options: --dry-run (show, do not write), --root <dir>
// Without files: every document of the bilingual pairs that exists (lib.js listPairs: docs/en/** ↔ docs/ko/**, and README,
// CHANGELOG, CONTRIBUTING, deploy/NAS-install-guide, scripts/docs-shots/README as X.md ↔ X.ko.md).
//
// Single picture (an unmarked shot; Korean document): the dark picture, alt text without a theme label. The shots are taken
// at device pixel ratio 1, so the natural width is the size on the screen: narrower than the body (CONTENT_WIDTH px) → that
// many px, otherwise 100%.
//   <p align="center">
//     <img src="../images/ko/dark/chat-panel-usage.png" alt="📊 사용량 패널" width="464">
//   </p>
// Pair (a marked shot), narrow image → side by side:
//   <p align="center">
//     <img src="../images/ko/light/chat-mobile.png" alt="휴대폰 폭 대화창 (라이트)" width="45%">
//     <img src="../images/ko/dark/chat-mobile.png" alt="휴대폰 폭 대화창 (다크)" width="45%">
//   </p>
// Wide pair (light width > SIDE_MAX_WIDTH px) → stacked: no width, "<br>" after the light image.
// Forcing the layout of a pair: write <p align="center" data-layout="side"> (or "stack"); --relayout keeps it.
const path = require('node:path');
const L = require('./lib');

// Pair blocks whose layout is forced when they are first converted (the marker then stays in the block).
const FORCED_LAYOUT = [];
const OLD_IMG = /^(\s*)!\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)\s*$/;
const SWITCH_RE = /^\s*(?:\[English\]\([^)]*\) \| \*\*한국어\*\*|\*\*English\*\* \| \[한국어\]\([^)]*\))\s*$/;

// docs/<lang>/ always get the line; other pairs (READMEs) only once the counterpart exists.
function switchLine(docRel, root) {
  const other = L.counterpart(docRel);
  if (!other) return null;
  if (!/^docs\/(ko|en)\//.test(docRel) && root && !L.exists(root, other)) return null;
  const rel = L.relFrom(docRel, other);
  return L.docLang(docRel) === 'ko' ? `[English](${rel}) | **한국어**` : `**English** | [한국어](${rel})`;
}
const findSwitch = lines => lines.findIndex(l => SWITCH_RE.test(l));

// The kind a shot is shown as: 'pair' for a marked shot, otherwise 'single'.
const kindOf = (root, name) => (L.themeShots(root).has(name) ? 'pair' : 'single');
const KIND_LABEL = { single: '다크 한 장', pair: '라이트·다크 한 쌍' };

function blockFor(root, docRel, { indent, name, alt, forced, layout }) {
  const lang = L.docLang(docRel);
  if (kindOf(root, name) === 'single') {
    return L.renderBlock({ docRel, indent, lang, name, alt, kind: 'single', width: L.singleWidth(L.imageWidth(root, lang, name, L.SINGLE_THEME)) });
  }
  const width = L.imageWidth(root, lang, name, 'light');
  const lay = forced ? layout : L.autoLayout(width);
  return L.renderBlock({ docRel, indent, lang, name, alt, kind: 'pair', layout: lay, forced: !!forced, pct: L.sidePct(width) });
}

// → { text, changes: [string], notes: [string] }
function transform(root, docRel, text, { relayout = false } = {}) {
  const lang = L.docLang(docRel);
  const scan = L.scanMarkdown(text);
  const lines = scan.lines.slice();
  const changes = [], notes = [];
  const out = [];
  const blocks = new Map(L.findBlocks(lines, scan.inCode).map(b => [b.start, b]));
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (scan.inCode[i]) { out.push(line); continue; }
    const blk = blocks.get(i);
    if (blk) {
      const raw = lines.slice(blk.start, blk.end + 1);
      const { info, errors } = L.parseBlock(blk, docRel);
      const want = info.name ? kindOf(root, info.name) : null;
      // a block of the wrong kind is rewritten when its picture and alt text can be read (even if its form is off)
      const readable = info.name && !errors.some(e => /그림 경로|그림 이름이 여럿|두 언어/.test(e));
      const rekind = readable && info.kind !== want;
      if (rekind || (relayout && !errors.length && info.name)) {
        const forced = want === 'pair' && info.kind === 'pair' && info.forced;
        const next = blockFor(root, docRel, { indent: info.indent, name: info.name, alt: info.alt, forced, layout: info.layout });
        if (next.join('\n') !== raw.join('\n')) changes.push(`${i + 1}: ${rekind ? `${KIND_LABEL[want]}(으)로 바꿈` : '배치 다시 계산'} ${info.name}`);
        out.push(...next);
      } else {
        if ((relayout || (info.name && info.kind !== want)) && errors.length) notes.push(`${i + 1}: 형식이 맞지 않아 그대로 둠(${errors.join('; ')})`);
        out.push(...raw);
      }
      i = blk.end;
      continue;
    }
    const m = OLD_IMG.exec(line);
    const r = m && L.resolveLink(docRel, m[3]);
    const img = r && L.parseImagePath(r.path);
    if (img) {
      const f = kindOf(root, img.name) === 'pair' && FORCED_LAYOUT.find(x => x.doc === docRel && x.name === img.name);
      out.push(...blockFor(root, docRel, { indent: m[1], name: img.name, alt: m[2], forced: !!f, layout: f && f.layout }));
      changes.push(`${i + 1}: 그림 → ${KIND_LABEL[kindOf(root, img.name)]} 블록 ${img.name}${f ? ` (배치 강제: ${f.layout})` : ''}`);
      continue;
    }
    // catalog links → images/<lang>/catalog.md
    let fixed = line;
    const links = scan.links.filter(l => l.line === i && l.kind === 'md').sort((a, b) => b.start - a.start);
    for (const l of links) {
      const t = L.resolveLink(docRel, l.target);
      if (!t || t.path !== 'docs/images/catalog.md') continue;
      const target = L.relFrom(docRel, `docs/images/${lang}/catalog.md`) + (t.anchor !== null ? `#${t.anchor}` : '');
      let text2 = l.text;
      if (text2 === l.target) text2 = target;
      else if (text2.includes('docs/images/catalog.md')) text2 = text2.replace('docs/images/catalog.md', `docs/images/${lang}/catalog.md`);
      fixed = fixed.slice(0, l.matchStart) + `[${text2}](${target})` + fixed.slice(l.matchEnd);
    }
    if (fixed !== line) changes.push(`${i + 1}: 그림 목록 링크 → images/${lang}/catalog.md`);
    out.push(fixed);
  }
  // language switch line right under the first "# " heading
  const want = switchLine(docRel, root);
  if (want) {
    const at = findSwitch(out.slice(0, 40));
    if (at >= 0) {
      if (out[at].trim() !== want) { changes.push(`${at + 1}: 언어 전환 줄 고침`); out[at] = want; }
    } else {
      const h1 = out.findIndex((l, k) => /^#\s+\S/.test(l) && !scan.inCode[k]);
      if (h1 < 0) notes.push('맨 위 # 제목이 없어 언어 전환 줄을 넣지 못함');
      else {
        if (out[h1 + 1] === '') out.splice(h1 + 1, 0, '', want);
        else out.splice(h1 + 1, 0, '', want, '');
        changes.push(`${h1 + 2}: 언어 전환 줄 넣음`);
      }
    }
  }
  return { text: out.join('\n'), changes, notes };
}

// → [{ line, msg, level: 'error'|'warn' }]
function checkDoc(root, docRel, text) {
  const lang = L.docLang(docRel);
  const scan = L.scanMarkdown(text);
  const problems = [];
  for (const blk of L.findBlocks(scan.lines, scan.inCode)) {
    const { info, errors } = L.parseBlock(blk, docRel);
    const at = blk.start + 1;
    if (errors.length) { problems.push({ line: at, level: 'error', msg: `그림 블록 형식: ${errors.join('; ')}` }); continue; }
    if (info.lang !== lang) problems.push({ line: at, level: 'error', msg: `문서 언어(${lang})와 다른 언어(${info.lang})의 그림: ${info.name}` });
    const want = kindOf(root, info.name);
    if (info.kind !== want) {
      problems.push({ line: at, level: 'error', msg: `${info.name}은 ${want === 'pair' ? 'shots.js에서 themes 표시가 있어 라이트·다크 한 쌍' : 'shots.js에서 themes 표시가 없어 다크 한 장'}으로 넣어야 함(node scripts/docs/embed.js)` });
      continue;
    }
    const raw = scan.lines.slice(blk.start, blk.end + 1).join('\n');
    if (L.renderBlock({ docRel, ...info }).join('\n') !== raw) problems.push({ line: at, level: 'error', msg: `그림 블록이 정해진 형식과 다름(node scripts/docs/embed.js --relayout): ${info.name}` });
    else if (blockFor(root, docRel, info).join('\n') !== raw) problems.push({ line: at, level: 'warn', msg: `그림 폭이 바뀌어 배치를 다시 계산할 수 있음(--relayout): ${info.name}` });
  }
  scan.lines.forEach((line, i) => {
    if (scan.inCode[i]) return;
    const m = OLD_IMG.exec(line);
    const r = m && L.resolveLink(docRel, m[3]);
    if (r && L.parseImagePath(r.path)) problems.push({ line: i + 1, level: 'error', msg: `옛 형식 그림 줄(node scripts/docs/embed.js로 바꾸기): ${m[3]}` });
    else if (!m && /!\[[^\]]*\]\([^)]*images\/[^)]*\.png\)/.test(L.maskCode(line))) problems.push({ line: i + 1, level: 'error', msg: '문장 안에 든 옛 형식 그림(따로 한 줄로 빼야 블록으로 바뀜)' });
  });
  const want = switchLine(docRel, root);
  if (want) {
    const at = findSwitch(scan.lines.slice(0, 40));
    if (at < 0) problems.push({ line: 1, level: 'error', msg: `언어 전환 줄 없음: ${want}` });
    else if (scan.lines[at].trim() !== want) problems.push({ line: at + 1, level: 'error', msg: `언어 전환 줄이 다름: ${want}` });
  }
  return problems;
}

function parseArgs(argv) {
  const o = { root: L.DEFAULT_ROOT, files: [], relayout: false, check: false, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--relayout') o.relayout = true;
    else if (a === '--check') o.check = true;
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--root') o.root = path.resolve(argv[++i]);
    else if (a === '-h' || a === '--help') o.help = true;
    else if (a.startsWith('--')) throw new Error(`알 수 없는 선택지: ${a}`);
    else o.files.push(a);
  }
  return o;
}

function main(argv = process.argv.slice(2)) {
  const o = parseArgs(argv);
  if (o.help) {
    const lines = require('node:fs').readFileSync(__filename, 'utf8').split(/\r?\n/).slice(2);
    const n = lines.findIndex(l => !l.startsWith('//'));
    console.log(lines.slice(0, n < 0 ? lines.length : n).map(l => l.replace(/^\/\/ ?/, '')).join('\n'));
    return 0;
  }
  const files = (o.files.length ? o.files.map(f => path.relative(o.root, path.resolve(f)).split(path.sep).join('/')) : L.listDocs(o.root));
  let errors = 0, warns = 0, changed = 0;
  for (const rel of files) {
    const doc = L.readDoc(o.root, rel);
    if (o.check) {
      for (const p of checkDoc(o.root, rel, doc.text)) {
        if (p.level === 'error') errors++; else warns++;
        console.log(`${p.level === 'error' ? '오류' : '경고'} ${rel}:${p.line} ${p.msg}`);
      }
      continue;
    }
    const r = transform(o.root, rel, doc.text, { relayout: o.relayout });
    for (const n of r.notes) console.log(`참고 ${rel}: ${n}`);
    if (r.text === doc.text) continue;
    changed++;
    console.log(`${o.dryRun ? '바뀔 것' : '고침'} ${rel} (${r.changes.length}곳)`);
    for (const c of r.changes) console.log(`  ${c}`);
    if (!o.dryRun) L.writeDoc(o.root, rel, r.text, doc.eol, doc.bom);
  }
  if (o.check) {
    console.log(`그림 블록 검사: 문서 ${files.length}개, 오류 ${errors}, 경고 ${warns}`);
    return errors ? 1 : 0;
  }
  console.log(`문서 ${files.length}개 중 ${changed}개 ${o.dryRun ? '바뀔 예정' : '고침'}`);
  return 0;
}

module.exports = { transform, checkDoc, switchLine, kindOf, SWITCH_RE, FORCED_LAYOUT, main };
if (require.main === module) {
  try { process.exitCode = main(); } catch (e) { console.error(e.message); process.exitCode = 2; }
}
