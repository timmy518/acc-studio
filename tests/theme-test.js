'use strict';
// The window has one theme, kept in one place: the :root block of web/chat-ui.css. No page carries a colour, a rounded
// corner or a font of its own, there is no light/dark picker left, and the colours keep their contrast.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.join(__dirname, '..');
const WEB = path.join(ROOT, 'web');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
const pages = fs.readdirSync(WEB).filter(f => /\.(html|css|js)$/.test(f)).map(f => 'web/' + f);
const css = read('web/chat-ui.css');
const rootBlock = (/:root\{([^}]*)\}/.exec(css) || [])[1] || '';
const vars = Object.fromEntries([...rootBlock.matchAll(/--([\w-]+):(#[0-9a-f]{6})/gi)].map(m => [m[1], m[2]]));
const HEX = /(?<![&\w])#[0-9a-fA-F]{3}(?:[0-9a-fA-F]{3}(?:[0-9a-fA-F]{2})?)?(?![\w-])/g;
// the server's sign-in page is the one page built in code
const loginStyle = (() => { const t = read('src/server/window-access.js'); const i = t.indexOf('const loginPage'); return t.slice(i, t.indexOf('</html>', i) + 7 || undefined); })();

test('one colour block: chat-ui.css :root, dark only, no light or system-following variant', () => {
  assert.equal((css.match(/:root\s*\{/g) || []).length, 2, 'the :root block and the phone header height');
  assert.match(rootBlock, /color-scheme:dark/);
  for (const name of ['bg', 'panel', 'panel2', 'hover', 'line', 'line2', 'text', 'bright', 'muted', 'faint', 'accent', 'on-accent', 'sel', 'live', 'danger', 'warn', 'claude', 'codex', 'agy', 'claude-bg', 'codex-bg', 'agy-bg', 'user-bg', 'ins-bg', 'del-bg'])
    assert.ok(vars[name], '--' + name + ' is defined');
  assert.match(rootBlock, /--font:Consolas,/);
  for (const f of pages) {
    const t = read(f);
    assert.doesNotMatch(t, /prefers-color-scheme|data-theme|dataset\.theme|themeSel|agentchat\.theme/, f + ' still has the theme picker or a light/dark branch');
  }
});

test('no page carries its own colour, rounded corner or font', () => {
  for (const f of [...pages, 'src/server/window-access.js']) {
    let t = f === 'src/server/window-access.js' ? loginStyle : read(f);
    if (f === 'web/chat-ui.css') t = t.replace(/:root\{[^}]*\}/, '');
    t = t.replace(/<meta name="theme-color" content="#0b0d10">/g, '');
    const hex = t.match(HEX) || [];
    assert.deepEqual(hex, [], f + ' has a colour written out');
    assert.deepEqual((t.match(/rgba?\((?!0,0,0,)[^)]*\)/g) || []), [], f + ' has an rgb() colour (only black shadows and scrims are allowed)');
    for (const m of t.matchAll(/border-radius:\s*([^;}"']+)/g)) assert.ok(/^(0|50%)$/.test(m[1].trim()), f + ': border-radius ' + m[1]);
    assert.deepEqual(t.match(/font-family:\s*(?!inherit)[^;}"']+/g) || [], [], f + ' sets a font family');
    assert.deepEqual(t.match(/font:[^;}"']*(?:sans-serif|monospace|system-ui|Consolas)/g) || [], [], f + ' sets a font family in a font shorthand');
    assert.doesNotMatch(t, /font-style:\s*italic|font:\s*italic/, f + ' uses italics (they break in Korean monospace)');
  }
});

test('theme variables are used without a fallback (a fallback is a second, stale theme)', () => {
  const names = new Set([...rootBlock.matchAll(/--([\w-]+):/g)].map(m => m[1]));
  for (const f of pages) {
    const bad = [...read(f).matchAll(/var\(--([\w-]+)\s*,/g)].map(m => m[1]).filter(n => names.has(n));
    assert.deepEqual(bad, [], f + ' gives a theme variable a fallback');
  }
});

test('the sign-in page takes its colours from chat-ui.css', () => {
  assert.match(loginStyle, /\$\{themeVars\(\)\}/);
  const { themeVars } = require('../src/server/page-assets').createPageAssets({
    WEB_DIR: WEB, i18n: require('../src/server/i18n'),
  });
  assert.equal(themeVars(), ':root{' + rootBlock + '}');
});

const lum = hex => {
  const c = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(x => x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4);
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
};
const ratio = (a, b) => { const [x, y] = [lum(vars[a]), lum(vars[b])].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

test('contrast: body text 7:1, small and secondary text 4.5:1, dark text on coloured fills 7:1', () => {
  const rules = [
    ['text', ['bg', 'panel', 'panel2', 'user-bg', 'sel', 'hover', 'ins-bg', 'del-bg'], 7],
    ['bright', ['bg', 'panel', 'sel'], 7],
    ['muted', ['bg', 'panel', 'panel2', 'user-bg', 'sel', 'hover'], 4.5],
    ['accent', ['bg', 'panel', 'panel2', 'user-bg', 'sel'], 4.5],
    ['danger', ['bg', 'panel', 'panel2', 'user-bg'], 4.5],
    ['warn', ['bg', 'panel', 'panel2'], 4.5],
    ['claude', ['bg', 'panel', 'panel2', 'claude-bg', 'sel'], 4.5],
    ['codex', ['bg', 'panel', 'panel2', 'codex-bg', 'sel'], 4.5],
    ['agy', ['bg', 'panel', 'panel2', 'agy-bg', 'sel'], 4.5],
    ['on-accent', ['accent', 'claude', 'codex', 'agy', 'danger', 'warn'], 7],
  ];
  for (const [fg, bgs, min] of rules) for (const bg of bgs) {
    const r = ratio(fg, bg);
    assert.ok(r >= min, `--${fg} on --${bg}: ${r.toFixed(2)} < ${min}`);
  }
});
