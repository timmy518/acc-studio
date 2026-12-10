'use strict';
// Bilingual documentation tools (scripts/docs/embed.js, check.js) on small sample trees in a temp folder.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const L = require('../scripts/docs/lib');
const embed = require('../scripts/docs/embed');
const check = require('../scripts/docs/check');

function png(width, height = 100) {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'ascii');
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}
// the language record the screenshot tool writes (docs/images/<lang>/lang-check.json): the SHA-256 of every picture in dark/
function langRecord(root, lang) {
  const dir = path.join(root, 'docs', 'images', lang, 'dark'), shots = {};
  if (fs.existsSync(dir)) for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.png')).sort()) shots[f.slice(0, -4)] = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, f))).digest('hex');
  return JSON.stringify({ lang, shots });
}
// files: relative path → body. Unless the files name one (or set it to null), every language with pictures gets the record of
// pictures that all passed the tool's language check, as a full screenshot run leaves it.
function tree(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-check-'));
  for (const [rel, body] of Object.entries(files)) {
    if (body === null) continue;
    const p = path.join(root, ...rel.split('/'));
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
  }
  for (const lang of ['ko', 'en']) {
    const rel = `docs/images/${lang}/lang-check.json`;
    if (rel in files || !fs.existsSync(path.join(root, 'docs', 'images', lang, 'dark'))) continue;
    fs.writeFileSync(path.join(root, ...rel.split('/')), langRecord(root, lang));
  }
  return root;
}
const read = (root, rel) => fs.readFileSync(path.join(root, ...rel.split('/')), 'utf8');
const write = (root, rel, body) => fs.writeFileSync(path.join(root, ...rel.split('/')), body);
// the pictures of the names in both languages (docs/images/<lang>/dark/)
const images = (names, widths = {}) => {
  const out = {};
  for (const n of names) for (const lang of ['ko', 'en']) out[`docs/images/${lang}/dark/${n}.png`] = png(widths[n] || 400);
  return out;
};
const block = (doc, lang, name, alt, width = '400') => L.renderBlock({ docRel: doc, indent: '', lang, name, alt, width }).join('\n');
// a light/dark pair block as the docs had them up to 1.3.0 (two themes)
const oldPair = (src, alt, extra = '') => `<p align="center"${extra}>\n  <img src="${src.replace('@', 'light')}" alt="${alt} (라이트)" width="45%">\n  <img src="${src.replace('@', 'dark')}" alt="${alt} (다크)" width="45%">\n</p>`;

// A consistent pair: same headings, one image, one code block, one table.
function goodPair() {
  return {
    'README.md': '# Tool\n\n**English** | [한국어](README.ko.md)\n\nSee [guide](docs/en/guide.md#setup).\n',
    'README.ko.md': '# 도구\n\n[English](README.md) | **한국어**\n\n[안내](docs/ko/guide.md#설치)를 보세요.\n',
    'docs/en/guide.md': [
      '# Guide', '', '**English** | [한국어](../ko/guide.md)', '', '## Setup', '', 'Press "Send".', '',
      block('docs/en/guide.md', 'en', 'panel', 'Panel'), '', '```sh', 'npm start', '```', '',
      '| a | b |', '|---|---|', '| 1 | 2 |', '', '## Setup', '', 'Again, see [above](#setup-1).', ''
    ].join('\n'),
    'docs/ko/guide.md': [
      '# 안내', '', '[English](../en/guide.md) | **한국어**', '', '## 설치', '', '「보내기」를 누릅니다.', '',
      block('docs/ko/guide.md', 'ko', 'panel', '패널'), '', '```sh', 'npm start', '```', '',
      '| 가 | 나 |', '|---|---|', '| 1 | 2 |', '', '## 설치', '', '다시 [위](#설치-1)를 보세요.', ''
    ].join('\n'),
    'web/i18n/en.json': JSON.stringify({ '보내기': 'Send', '💬 알림': '💬 Notes', '알림 {0}개': '{0} notes' }),
    ...images(['panel'])
  };
}
const cats = r => r.errors.map(e => e.cat).sort().join('');

test('slugs follow GitHub: punctuation and emoji dropped, Hangul kept, duplicates numbered', () => {
  assert.equal(L.slugify('고른 대화의 줄과 「대화 메뉴 ▾」'), '고른-대화의-줄과-대화-메뉴-');
  assert.equal(L.slugify('🗣 Debate mode'), '-debate-mode');
  assert.equal(L.slugify('Using `npm run check`'), 'using-npm-run-check');
  assert.deepEqual(L.headingSlugs([{ text: 'A' }, { text: 'A' }, { text: 'A' }]), ['a', 'a-1', 'a-2']);
});

test('embed: old image lines become a block of the dark picture, the switch line goes in, idempotent, relayout follows widths', () => {
  const root = tree({
    'docs/ko/a.md': '# 제목\n\n본문 [그림 목록](../images/catalog.md)\n\n![좁은 패널](../images/narrow.png)\n\n- 항목\n  ![넓은 화면](../images/wide.png)\n- 다음\n',
    'docs/images/narrow.png': png(464),
    'docs/images/wide.png': png(1366),
    'README.md': '# T\n\n**English** | [한국어](README.ko.md)\n\n![Overview "all"](docs/images/chat-overview.png)\n\nList: [docs/images/catalog.md](docs/images/catalog.md)\n',
    'README.ko.md': '# T\n\n[English](README.md) | **한국어**\n',
    'docs/images/chat-overview.png': png(1366)
  });
  const r = embed.main(['--root', root]);
  assert.equal(r, 0);
  const ko = read(root, 'docs/ko/a.md');
  assert.match(ko, /^# 제목\n\n\[English\]\(\.\.\/en\/a\.md\) \| \*\*한국어\*\*\n\n본문/);
  assert.match(ko, /\[그림 목록\]\(\.\.\/images\/ko\/catalog\.md\)/);
  // the picture in dark/, the alt text as written, natural px below the body width, 100% above
  assert.match(ko, /<p align="center">\n  <img src="\.\.\/images\/ko\/dark\/narrow\.png" alt="좁은 패널" width="464">\n<\/p>/);
  assert.match(ko, /- 항목\n  <p align="center">\n    <img src="\.\.\/images\/ko\/dark\/wide\.png" alt="넓은 화면" width="100%">\n  <\/p>\n- 다음/);
  const en = read(root, 'README.md');
  assert.match(en, /<p align="center">\n  <img src="docs\/images\/en\/dark\/chat-overview\.png" alt="Overview &quot;all&quot;" width="100%">\n<\/p>/);
  assert.match(en, /\[docs\/images\/en\/catalog\.md\]\(docs\/images\/en\/catalog\.md\)/);
  assert.ok(!/light/.test(ko + en));
  // second run and relayout change nothing; check is clean
  const before = [read(root, 'docs/ko/a.md'), read(root, 'README.md')];
  embed.main(['--root', root]);
  embed.main(['--root', root, '--relayout']);
  assert.deepEqual([read(root, 'docs/ko/a.md'), read(root, 'README.md')], before);
  assert.equal(embed.main(['--root', root, '--check']), 0);
  // a new width → a warning, and relayout follows it
  fs.mkdirSync(path.join(root, 'docs/images/ko/dark'), { recursive: true });
  write(root, 'docs/images/ko/dark/wide.png', png(300));
  assert.ok(embed.checkDoc(root, 'docs/ko/a.md', read(root, 'docs/ko/a.md')).some(p => p.level === 'warn'));
  embed.main(['--root', root, '--relayout']);
  assert.match(read(root, 'docs/ko/a.md'), /dark\/wide\.png" alt="넓은 화면" width="300">/);
});

test('embed: an old light/dark pair block is an error, and a plain run turns it into the dark picture alone', () => {
  const doc = 'docs/ko/a.md', edoc = 'docs/en/a.md';
  const root = tree({
    [doc]: ['# 가', '', '[English](../en/a.md) | **한국어**', '', oldPair('../images/ko/@/p.png', '피 &quot;둘&quot;'), '', oldPair('../images/ko/@/m.png', '엠', ' data-layout="stack"'), ''].join('\n'),
    [edoc]: ['# A', '', '**English** | [한국어](../ko/a.md)', '', '- item', '  ' + oldPair('../images/en/@/p.png', 'Pea').replace(/\n/g, '\n  ').replace(/\(라이트\)/, '(light)').replace(/\(다크\)/, '(dark)'), ''].join('\n'),
    ...images(['p', 'm'], { p: 1366, m: 375 })
  });
  const probs = embed.checkDoc(root, doc, read(root, doc)).filter(p => p.level === 'error');
  assert.equal(probs.length, 2);
  for (const p of probs) assert.match(p.msg, /한 쌍 블록은 없어졌음/);
  assert.equal(embed.main(['--root', root, '--dry-run']), 0);
  assert.match(read(root, doc), /light/); // --dry-run writes nothing
  embed.main(['--root', root]);
  const t = read(root, doc), e = read(root, edoc);
  // the dark picture with the alt text of the pair without its theme label; the forced layout goes; widths from the pictures
  assert.match(t, /<p align="center">\n  <img src="\.\.\/images\/ko\/dark\/p\.png" alt="피 &quot;둘&quot;" width="100%">\n<\/p>/);
  assert.match(t, /<p align="center">\n  <img src="\.\.\/images\/ko\/dark\/m\.png" alt="엠" width="375">\n<\/p>/);
  assert.match(e, /- item\n  <p align="center">\n    <img src="\.\.\/images\/en\/dark\/p\.png" alt="Pea" width="100%">\n  <\/p>/);
  assert.ok(!/light|data-layout|라이트|다크/.test(t + e));
  assert.deepEqual(embed.checkDoc(root, doc, t).filter(p => p.level === 'error'), []);
  assert.deepEqual(embed.checkDoc(root, edoc, e).filter(p => p.level === 'error'), []);
});

test('embed --check reports a light picture, a theme label, a forced layout, a bad width, a pair block and old lines; embed fixes what it can read', () => {
  const doc = 'docs/ko/a.md';
  const root = tree({
    [doc]: '# 가\n\n[English](../en/a.md) | **한국어**\n\n<p align="center">\n  <img src="../images/ko/light/x.png" alt="엑스" width="400">\n</p>\n\n<p align="center">\n  <img src="../images/ko/dark/w.png" alt="더블유 (다크)" width="400">\n</p>\n\n<p align="center" data-layout="side">\n  <img src="../images/ko/dark/u.png" alt="유" width="400">\n</p>\n\n' + oldPair('../images/ko/@/y.png', '와이') + '\n\n<p align="center">\n  <img src="../images/ko/dark/v.png" alt="브이" width="49%">\n</p>\n\n![옛](../images/z.png)\n',
    ...images(['x', 'w', 'u', 'y', 'v'])
  });
  const probs = embed.checkDoc(root, doc, read(root, doc)).filter(p => p.level === 'error');
  assert.equal(probs.length, 6);
  assert.match(probs[0].msg, /dark 폴더에 있지 않음\(light\)/);
  assert.match(probs[1].msg, /테마 표시가 붙음/);
  assert.match(probs[2].msg, /data-layout은 더 쓰지 않음/);
  assert.match(probs[3].msg, /한 쌍 블록은 없어졌음/);
  assert.match(probs[4].msg, /width가 픽셀 수나 100%가 아님/);
  assert.match(probs[5].msg, /옛 형식/);
  embed.main(['--root', root]);
  const left = embed.checkDoc(root, doc, read(root, doc)).filter(p => p.level === 'error');
  assert.equal(left.length, 1); // only the bad width is left for a person (--relayout does not touch a block with errors)
  assert.match(left[0].msg, /width/);
  assert.ok(!/light|라이트|다크|data-layout/.test(read(root, doc)));
});

test('a consistent, stamped pair passes; CRLF line ends do not change the hash', () => {
  const root = tree(goodPair());
  let r = check.runCheck(root);
  assert.equal(cats(r), 'ee');
  assert.equal(check.stamp(root).written.length, 2);
  r = check.runCheck(root);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.warnings, []);
  write(root, 'docs/ko/guide.md', read(root, 'docs/ko/guide.md').replace(/\n/g, '\r\n'));
  assert.deepEqual(check.runCheck(root).errors, []);
});

test('one-sided files and structure differences are errors', () => {
  const files = goodPair();
  files['docs/ko/only.md'] = '# 하나\n\n[English](../en/only.md) | **한국어**\n';
  files['docs/en/guide.md'] = files['docs/en/guide.md'].replace('## Setup\n\nAgain', '### Setup\n\nAgain').replace('```sh\nnpm start\n```', 'npm start').replace('| 1 | 2 |', '| 1 | 2 |\n| 3 | 4 |');
  const root = tree(files);
  check.stamp(root);
  const r = check.runCheck(root);
  assert.equal(r.errors.filter(e => e.cat === 'a').length, 1);
  const b = r.errors.filter(e => e.cat === 'b').map(e => e.msg).join('\n');
  assert.match(b, /제목 수준 순서/);
  assert.match(b, /코드 블록 수가 다름: 0 ↔ 1/);
  assert.match(b, /표의 줄 수가 다름: \[4\] ↔ \[3\]/);
  // image order
  const files2 = goodPair();
  Object.assign(files2, images(['other']));
  files2['docs/en/guide.md'] = files2['docs/en/guide.md'].replace(/panel/g, 'other');
  const root2 = tree(files2);
  check.stamp(root2);
  assert.match(check.runCheck(root2).errors.find(e => e.cat === 'b').msg, /그림 순서가 다름.*other ↔ panel/);
});

test('missing link targets and anchors are errors; links inside code are skipped', () => {
  const files = goodPair();
  files['docs/ko/guide.md'] += '\n[없음](missing.md) [앵커](#없는-제목) [다른 문서 앵커](../../README.ko.md#nope)\n\n```\n[코드 안](nowhere.md)\n```\n';
  files['docs/en/guide.md'] += '\n[none](missing.md) [anchor](#no-heading) [other](../../README.md#nope)\n\n```\n[in code](nowhere.md)\n```\n';
  const root = tree(files);
  check.stamp(root);
  const c = check.runCheck(root).errors.filter(e => e.cat === 'c');
  assert.equal(c.length, 6);
  assert.ok(!c.some(e => /nowhere/.test(e.msg)));
});

test('images: missing picture and wrong language are errors; a PNG no doc or catalog uses is an error', () => {
  const files = goodPair();
  delete files['docs/images/en/dark/panel.png'];
  files['docs/images/ko/dark/stray.png'] = png(100);
  files['docs/ko/guide.md'] = files['docs/ko/guide.md'].replace(/images\/ko\//g, 'images/en/');
  const root = tree(files);
  check.stamp(root);
  const r = check.runCheck(root);
  const d = r.errors.filter(e => e.cat === 'd').map(e => e.msg).join('\n');
  assert.match(d, /다른 언어\(en\)의 그림: panel/);
  assert.match(d, /panel\.png의 en\/dark/);
  assert.match(d, /쓰지 않는 그림 파일.*docs\/images\/ko\/dark\/stray\.png/);
  assert.match(d, /쓰지 않는 그림 파일.*docs\/images\/ko\/dark\/panel\.png/); // the Korean block points at the English picture
});

test('images: whatever is left of the light theme is an error (light pictures, used or not; pair blocks); catalog links count as uses and must exist', () => {
  const files = goodPair();
  // a light picture next to the dark one, a stray light picture, and a pair block in the English edition that uses the light one
  files['docs/images/ko/light/panel.png'] = png(400);
  files['docs/images/en/light/panel.png'] = png(400);
  files['docs/images/ko/light/stray.png'] = png(100);
  files['docs/en/guide.md'] = files['docs/en/guide.md'].replace(block('docs/en/guide.md', 'en', 'panel', 'Panel'), oldPair('../images/en/@/panel.png', 'Panel').replace('(라이트)', '(light)').replace('(다크)', '(dark)'));
  files['docs/images/ko/dark/extra.png'] = png(200);
  files['docs/images/ko/catalog.md'] = '# 그림 목록\n\n| 파일 |\n|---|\n| [그림](dark/extra.png) · [그림](dark/gone.png) |\n';
  const root = tree(files);
  check.stamp(root);
  const d = check.runCheck(root).errors.filter(e => e.cat === 'd');
  const msgs = d.map(e => `${e.file} ${e.msg}`).join('\n');
  for (const f of ['docs/images/ko/light/panel.png', 'docs/images/en/light/panel.png', 'docs/images/ko/light/stray.png']) {
    assert.ok(d.some(e => e.file === f && /라이트 테마 그림이 남아 있음/.test(e.msg)), f);
  }
  assert.match(msgs, /docs\/en\/guide\.md 그림 블록 형식: .*한 쌍 블록은 없어졌음/);
  assert.match(msgs, /그림 목록이 가리키는 그림 없음: dark\/gone\.png/);
  assert.ok(!/extra/.test(msgs)); // used by the catalog
  // embed turns the pair into the dark picture; with the light files gone the check is clean again
  embed.main(['--root', root]);
  for (const f of ['ko/light/panel.png', 'en/light/panel.png', 'ko/light/stray.png']) fs.unlinkSync(path.join(root, 'docs', 'images', ...f.split('/')));
  write(root, 'docs/images/ko/catalog.md', '# 그림 목록\n\n| 파일 |\n|---|\n| [그림](dark/extra.png) |\n');
  check.stamp(root, { force: true });
  assert.deepEqual(check.runCheck(root).errors, []);
});

test('images: every picture needs the screenshot tool\'s language record, and must match it', () => {
  const files = goodPair();
  const root = tree(files);
  check.stamp(root);
  assert.deepEqual(check.runCheck(root).errors, []);
  // an English picture changed after the check (Korean put in by hand, a picture from somewhere else)
  write(root, 'docs/images/en/dark/panel.png', png(401));
  let d = check.runCheck(root).errors.filter(e => e.cat === 'd');
  assert.equal(d.length, 1);
  assert.match(d[0].msg, /그림이 언어 검사 기록과 다름.*--lang en --only panel/);
  // a picture the tool never checked (no entry), and an entry with no picture (a warning)
  const rec = JSON.parse(read(root, 'docs/images/en/lang-check.json'));
  delete rec.shots.panel; rec.shots.gone = 'x';
  write(root, 'docs/images/en/lang-check.json', JSON.stringify(rec));
  const r = check.runCheck(root);
  d = r.errors.filter(e => e.cat === 'd');
  assert.equal(d.length, 1);
  assert.match(d[0].msg, /언어 검사를 거치지 않은 그림.*docs\/images\/en\/dark\/panel\.png/);
  assert.ok(r.warnings.some(w => /그림 파일이 없는 기록: gone/.test(w.msg)));
  // no record at all: one error for the language (the Korean pictures, still recorded, pass)
  fs.unlinkSync(path.join(root, 'docs', 'images', 'en', 'lang-check.json'));
  d = check.runCheck(root).errors.filter(e => e.cat === 'd');
  assert.equal(d.length, 1);
  assert.equal(d[0].file, 'docs/images/en/lang-check.json');
  assert.match(d[0].msg, /그림 언어 검사 기록이 없음/);
  // a record written for the pictures as they are now: clean again
  write(root, 'docs/images/en/lang-check.json', langRecord(root, 'en'));
  assert.deepEqual(check.runCheck(root).errors, []);
  // the record a tree gets can be left out (null), like a repository whose pictures were never checked
  const root2 = tree({ ...goodPair(), 'docs/images/ko/lang-check.json': null });
  check.stamp(root2);
  assert.match(check.runCheck(root2).errors.map(e => e.msg).join('\n'), /그림 언어 검사 기록이 없음.*--lang ko/);
});

test('the demo shots: unique names, no themes or marks, English words for every shot, the shots the docs name', () => {
  const { world } = require('../scripts/docs-shots/world');
  const shotList = require('../scripts/docs-shots/shots');
  const en = require('../scripts/docs-shots/shots.en.js');
  const lists = {};
  for (const lang of ['ko', 'en']) {
    const W = world(lang), U = require('../scripts/docs-shots/ui')(lang);
    lists[lang] = shotList({ lang, D: { ...W.D, REQ: W.REQ }, ui: U.ui, uiRe: U.uiRe });
  }
  const names = lists.ko.map(s => s.name);
  assert.deepEqual(lists.en.map(s => s.name), names); // the same shots in both languages
  assert.equal(new Set(names).size, names.length);
  for (const s of lists.ko) {
    assert.ok(/^[a-z][a-z0-9-]*$/.test(s.name), s.name);
    assert.ok(!('themes' in s), `${s.name}: the window has one theme`);
    assert.ok(!('marks' in s), `${s.name}: nothing is drawn on pictures`);
    assert.ok(s.title && s.desc, `${s.name}: title and desc`);
    assert.ok(en[s.name] && en[s.name].title && en[s.name].desc, `${s.name}: English words in shots.en.js`);
    if (s.how) assert.ok(en[s.name].how, `${s.name}: English "how" in shots.en.js`);
  }
  for (const k of Object.keys(en)) assert.ok(names.includes(k), `shots.en.js has words for a shot that is gone: ${k}`);
  for (const n of ['chat-card-stopped', 'chat-card-failed', 'chat-context-usage', 'chat-composer-multi-menu', 'side-pane-file', 'side-pane-preview', 'side-pane-diff', 'side-pane-mobile',
    'side-pane-terminal', 'side-pane-terminal-ask', 'side-pane-terminal-output', 'side-pane-browser', 'chat-panel-settings-side-pane']) assert.ok(names.includes(n), n);
  // what the scripted terminal prints and the demo site's page name nothing of a real PC (the demo drive W: only)
  for (const lang of ['ko', 'en']) {
    const W = world(lang), text = JSON.stringify(W.PTY) + W.sitePage();
    assert.ok(!/[A-VX-Z]:\\|\\Users\\|USERPROFILE|COMPUTERNAME/i.test(text), `${lang}: the terminal script and the demo site stay neutral`);
  }
  // no step of a shot looks for the old composer layout (the options menu has its own id since 1.4.0)
  assert.ok(!JSON.stringify(lists.ko).includes('.cbar .menuwrap'));
});

test('sync record: one-sided edit is an error, stamp refuses it unless forced', () => {
  const root = tree(goodPair());
  check.stamp(root);
  write(root, 'docs/ko/guide.md', read(root, 'docs/ko/guide.md') + '\n추가 문장.\n');
  const e = check.runCheck(root).errors.filter(x => x.cat === 'e');
  assert.equal(e.length, 1);
  assert.equal(e[0].file, 'docs/ko/guide.md');
  assert.match(e[0].msg, /docs:stamp/);
  let s = check.stamp(root);
  assert.equal(s.refused.length, 1);
  assert.equal(check.runCheck(root).errors.filter(x => x.cat === 'e').length, 1);
  // both sides edited → accepted
  write(root, 'docs/en/guide.md', read(root, 'docs/en/guide.md') + '\nOne more sentence.\n');
  s = check.stamp(root);
  assert.equal(s.refused.length, 0);
  assert.deepEqual(check.runCheck(root).errors, []);
  // one side again, forced
  write(root, 'README.md', read(root, 'README.md') + '\nTypo fix.\n');
  assert.equal(check.stamp(root).refused.length, 1);
  assert.equal(check.stamp(root, { force: true }).written.length, 1);
  assert.deepEqual(check.runCheck(root).errors, []);
});

test('--lang ko checks one language without pairing errors', () => {
  const files = goodPair();
  for (const k of Object.keys(files)) if (k.startsWith('docs/en/') || k === 'README.md' || k.startsWith('docs/images/en/')) delete files[k];
  const root = tree(files);
  assert.equal(cats(check.runCheck(root, { lang: 'ko' })), '');
  const full = check.runCheck(root);
  assert.ok(full.errors.some(e => e.cat === 'a'));
});

test('--fix-anchors maps Korean anchors in English docs to English headings by position', () => {
  const files = goodPair();
  files['README.md'] = files['README.md'].replace('#setup', '#설치') + '\n[missing](docs/en/guide.md#없는-제목)\n';
  files['docs/en/guide.md'] = files['docs/en/guide.md'].replace('(#setup-1)', '(#설치-1)');
  const root = tree(files);
  const r = check.fixAnchors(root);
  assert.equal(r.fixed.length, 2);
  assert.equal(r.unresolved.length, 1);
  assert.match(read(root, 'README.md'), /\(docs\/en\/guide\.md#setup\)/);
  assert.match(read(root, 'docs/en/guide.md'), /\(#setup-1\)/);
  assert.equal(check.fixAnchors(root).fixed.length, 0);
});

test('screen words: dictionary lookup (exact, without emoji/▾, placeholder) and the English-doc warning', () => {
  const root = tree(goodPair());
  const dict = check.loadDict(root);
  assert.equal(dict.lookup('보내기').en, 'Send');
  assert.equal(dict.lookup('알림 ▾').en, '💬 Notes'); // emoji and ▾ removed on both sides
  assert.equal(dict.lookup('💬 알림 ▾').en, '💬 Notes');
  assert.equal(dict.lookup('💬 알림 ▾').how, 'norm');
  assert.equal(dict.lookup('알림 3개').how, 'pattern');
  assert.equal(dict.lookup('없는 글자'), null);
  assert.ok(check.englishShown('There are 3 notes here', '{0} notes'));
  check.stamp(root);
  write(root, 'docs/en/guide.md', read(root, 'docs/en/guide.md').replace('Press "Send".', 'Press the button.'));
  check.stamp(root, { force: true });
  const w = check.runCheck(root).warnings.filter(x => x.cat === 'wq');
  assert.equal(w.length, 1);
  assert.match(w[0].msg, /"Send"/);
  const g = check.glossary(root);
  assert.match(g.text, /\| 보내기 \| Send \| 그대로 \|/);
});

test('screen words: count words {n|one|other}, key notes {#...} and several English candidates', () => {
  const files = goodPair();
  files['web/i18n/en.json'] = JSON.stringify({ '보내기': 'Send', '변경 {0}턴': '{0} {0|turn|turns} with changes', '고정': 'Pin', '고정{#묶음}': 'Pinned', '실패': 'Failed' });
  files['src/i18n/en.json'] = JSON.stringify({ '실패': 'failed', '보내기': 'Send' });
  const root = tree(files);
  const dict = check.loadDict(root);
  assert.deepEqual(dict.lookup('고정').ens, ['Pin', 'Pinned']);
  assert.deepEqual(dict.lookup('실패').ens, ['Failed', 'failed']);
  assert.deepEqual(dict.lookup('보내기').ens, ['Send']); // the same English in both dictionaries counts once
  assert.equal(dict.lookup('변경 n턴').how, 'pattern');
  assert.deepEqual(check.englishForms('{0} {0|turn|turns} with changes'), ['{0} turn with changes', '{0} turns with changes']);
  assert.ok(check.englishShown('shows **3 turns with changes**', dict.lookup('변경 n턴').ens));
  assert.ok(check.englishShown('shows **1 turn with changes**', dict.lookup('변경 n턴').ens));
  assert.ok(!check.englishShown('shows changes', dict.lookup('변경 n턴').ens));
  assert.ok(check.englishShown('the **Pinned** group', dict.lookup('고정').ens));
  assert.ok(!check.englishShown('the group', ['Pin', 'Pinned']));
  // in the check: the English doc names one candidate → no warning; none → one warning listing all
  write(root, 'docs/ko/guide.md', read(root, 'docs/ko/guide.md') + '\n「고정」 묶음과 「변경 n턴」.\n');
  write(root, 'docs/en/guide.md', read(root, 'docs/en/guide.md') + '\nThe **Pinned** group and **2 turns with changes**.\n');
  check.stamp(root);
  assert.deepEqual(check.runCheck(root).warnings.filter(x => x.cat === 'wq'), []);
  write(root, 'docs/en/guide.md', read(root, 'docs/en/guide.md').replace('The **Pinned** group', 'The group'));
  const w = check.runCheck(root).warnings.filter(x => x.cat === 'wq');
  assert.equal(w.length, 1);
  assert.match(w[0].msg, /"Pin" 또는 "Pinned"/);
  assert.match(check.glossary(root).text, /\| 고정 \| Pin 또는 Pinned \| 그대로 \|/);
});

test('screen words inside HTML-fragment keys and labels with a note after them', () => {
  const files = goodPair();
  files['web/i18n/en.json'] = JSON.stringify({
    '<b>🛡 승인</b><button id="x">닫기</button><option value="a">이 창의 카드로 받기</option>{0}': '<b>🛡 Approvals</b><button id="x">Close</button><option value="a">Show a card in this window</option>{0}',
    '제목 붙이기 (대화당 1번)': 'Give a title (once per conversation)',
    '🌐 화면 언어 · Language': '🌐 Language'
  });
  files['src/i18n/en.json'] = JSON.stringify({ '이 창의 카드로 받기': 'Show approval cards in this window', '제목 붙이기': 'Title conversations' });
  const dict = check.loadDict(tree(files));
  assert.deepEqual(dict.lookup('이 창의 카드로 받기').ens, ['Show approval cards in this window', 'Show a card in this window']);
  assert.ok(dict.lookup('제목 붙이기').ens.includes('Give a title'));
  assert.equal(dict.lookup('🌐 화면 언어').how, 'tail');
  assert.ok(check.englishShown('pick **🌐 Language**', dict.lookup('🌐 화면 언어').ens));
  assert.equal(dict.size, 5); // pieces of HTML keys are not counted as entries
});

test('--glossary refuses to write over a document of a pair or another existing .md file', () => {
  const files = goodPair();
  files['notes.md'] = '# My notes\n';
  files['old-glossary.md'] = '# 화면 글자 대응표\n\nold\n';
  const root = tree(files);
  assert.match(check.glossaryTargetProblem(root, path.join(root, 'README.md')), /문서 쌍/);
  assert.match(check.glossaryTargetProblem(root, path.join(root, 'docs/ko/guide.md')), /문서 쌍/);
  assert.match(check.glossaryTargetProblem(root, path.join(root, 'notes.md')), /이미 있는 문서/);
  assert.equal(check.glossaryTargetProblem(root, path.join(root, 'old-glossary.md')), null);
  assert.equal(check.glossaryTargetProblem(root, path.join(root, 'new-glossary.md')), null);
  const before = read(root, 'README.md');
  const err = console.error; console.error = () => {};
  try { assert.equal(check.main(['--root', root, '--glossary', path.join(root, 'README.md')]), 2); } finally { console.error = err; }
  assert.equal(read(root, 'README.md'), before);
  const log = console.log; console.log = () => {};
  try { assert.equal(check.main(['--root', root, '--glossary', path.join(root, 'new-glossary.md')]), 0); } finally { console.log = log; }
  assert.match(read(root, 'new-glossary.md'), /^# 화면 글자 대응표/);
});

test('X.md ↔ X.ko.md pairs at the top and in subfolders: listed, switch lines, structure, links; none = skipped', () => {
  const pairs = L.listPairs(tree(goodPair())).map(p => p.en);
  assert.ok(!pairs.includes('CHANGELOG.md') && !pairs.includes('deploy/NAS-install-guide.md')); // neither side: skipped
  for (const en of ['CHANGELOG.md', 'CONTRIBUTING.md', 'deploy/NAS-install-guide.md', 'scripts/docs-shots/README.md']) {
    assert.ok(L.TOP_PAIRS.some(p => p[0] === en && p[1] === en.replace(/\.md$/, '.ko.md')), en);
  }
  assert.ok(!L.TOP_PAIRS.some(p => /^(AGENTS|CLAUDE|GEMINI)\.md$/.test(p[0]))); // one file, both languages
  const files = goodPair();
  files['CHANGELOG.md'] = '# Changelog\n\n**English** | [한국어](CHANGELOG.ko.md)\n\n## 1.0.0 — 2026-12-09\n\n- First release. See [Contributing](CONTRIBUTING.md#reporting).\n';
  files['CHANGELOG.ko.md'] = '# 변경 기록\n\n[English](CHANGELOG.md) | **한국어**\n\n## 1.0.0 — 2026-12-09\n\n- 첫 공개판. [기여](CONTRIBUTING.ko.md#이슈)를 보세요.\n';
  files['CONTRIBUTING.md'] = '# Contributing\n\n**English** | [한국어](CONTRIBUTING.ko.md)\n\n## Reporting\n\n```sh\nnpm test\n```\n';
  files['CONTRIBUTING.ko.md'] = '# 기여 안내\n\n[English](CONTRIBUTING.md) | **한국어**\n\n## 이슈\n\n```sh\nnpm test\n```\n';
  files['deploy/NAS-install-guide.md'] = '# NAS install guide\n\n**English** | [한국어](NAS-install-guide.ko.md)\n\nBack to the [README](../README.md).\n';
  files['deploy/NAS-install-guide.ko.md'] = '# NAS 설치 안내\n\n[English](NAS-install-guide.md) | **한국어**\n\n[README](../README.ko.md)로 돌아가기.\n';
  const root = tree(files);
  check.stamp(root);
  let r = check.runCheck(root);
  assert.deepEqual(r.errors, []);
  assert.equal(r.pairs, 5);
  // a wrong switch line, a different structure, a broken anchor, a missing counterpart
  write(root, 'deploy/NAS-install-guide.ko.md', read(root, 'deploy/NAS-install-guide.ko.md').replace('[English](NAS-install-guide.md)', '[English](../README.md)'));
  write(root, 'CONTRIBUTING.ko.md', read(root, 'CONTRIBUTING.ko.md') + '\n## 더 있음\n');
  write(root, 'CHANGELOG.md', read(root, 'CHANGELOG.md').replace('#reporting', '#nope'));
  fs.unlinkSync(path.join(root, 'CHANGELOG.ko.md'));
  check.stamp(root, { force: true });
  r = check.runCheck(root);
  const at = (cat, file) => r.errors.filter(e => e.cat === cat && e.file === file);
  assert.match(at('b', 'deploy/NAS-install-guide.ko.md')[0].msg, /언어 전환 줄이 다름: \[English\]\(NAS-install-guide\.md\) \| \*\*한국어\*\*/);
  assert.match(at('b', 'CONTRIBUTING.md')[0].msg, /제목 수준 순서/);
  assert.match(at('c', 'CHANGELOG.md')[0].msg, /앵커 없음: CONTRIBUTING\.md#nope/);
  assert.match(at('a', 'CHANGELOG.md')[0].msg, /짝 파일 없음: CHANGELOG\.ko\.md/);
  // with its counterpart gone, CHANGELOG.md no longer needs a switch line
  assert.ok(!r.errors.some(e => e.file === 'CHANGELOG.md' && /언어 전환 줄/.test(e.msg)));
});

test('an English doc linking to a Korean doc outside the switch line warns', () => {
  const files = goodPair();
  files['docs/en/guide.md'] += '\nKorean version: [here](../ko/guide.md)\n';
  files['docs/ko/guide.md'] += '\n한국어판: [여기](guide.md)\n';
  const root = tree(files);
  check.stamp(root);
  const w = check.runCheck(root).warnings.filter(x => x.cat === 'wk');
  assert.equal(w.length, 1);
});
