'use strict';

// Chromium layout regression. Reads Studio's real markup and styles, using an isolated static fixture.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const test = require('node:test');

function checkFrames() {
  const failures = [];
  for (const frame of document.querySelectorAll('iframe')) {
    const win = frame.contentWindow, doc = frame.contentDocument;
    const get = id => doc.getElementById(id);
    const check = (ok, message) => { if (!ok) failures.push(frame.width + 'px: ' + message); };
    get('ready').hidden = get('taskPanel').hidden = false;
    get('name').textContent = '계산기 · 변경 검토';
    const width = doc.documentElement.clientWidth;
    const layout = get('layout').getBoundingClientRect(), field = get('editor').getBoundingClientRect();
    const panel = get('taskPanel').getBoundingClientRect(), list = get('fileList').getBoundingClientRect();
    check(Math.abs(layout.width - Math.min(1440, width)) <= 2, 'workspace does not use the available width');
    check(field.left >= panel.left && field.right <= panel.right + 1 && field.width >= 230, 'editor is squeezed or outside its panel');
    if (width >= 1000) check(field.left >= list.right, 'wide editor must sit beside the file list');
    if (width <= 768) check(field.top >= list.bottom, 'narrow editor must sit below the file list');

    get('reviews').hidden = false;
    const patch = get('patch');
    win.WorkCodeDiff.paintPatch(patch, '@@ -1 +1 @@\n-old\n+new', true);
    for (const theme of ['light', 'dark']) {
      doc.documentElement.dataset.theme = theme;
      const color = selector => win.getComputedStyle(patch.querySelector(selector)).backgroundColor;
      const added = color('td.insert.code'), removed = color('td.delete.code');
      check(added !== 'rgba(0, 0, 0, 0)' && removed !== 'rgba(0, 0, 0, 0)' && added !== removed, theme + ' edit colors are missing');
    }
  }
  document.getElementById('outcome').textContent = JSON.stringify(failures);
}

test('Studio editor and diff fit narrow and wide viewports', async t => {
  const root = process.env.STUDIO_ASSET_DIR || path.join(__dirname, '..', '..', 'web');
  const routes = new Map([
    ['/studio', 'studio.html'], ['/i18n.js', 'i18n.js'], ['/chat-ui.css', 'chat-ui.css'], ['/chat-ui.js', 'chat-ui.js'],
    ['/versions/studio.css', 'studio.css'], ['/versions/studio.js', 'studio-ui.js'],
    ['/versions/code-diff.css', 'code-diff.css'], ['/versions/code-diff.js', 'code-diff.js']
  ]);
  const frames = [320, 390, 768, 1280, 1920].map(width =>
    '<iframe title="Fixture" width="' + width + '" height="800" src="/studio"></iframe>');
  const html = '<!doctype html><meta charset="utf-8"><output id="outcome">waiting</output>' +
    frames.join('') + '<script>window.onload = ' + checkFrames.toString() + '</script>';
  const server = http.createServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(html); return;
    }
    const name = routes.get(req.url);
    if (!name) { res.writeHead(404); res.end(); return; }
    const type = { '.css': 'text/css', '.js': 'text/javascript', '.html': 'text/html' }[path.extname(name)];
    res.writeHead(200, { 'Content-Type': type + '; charset=utf-8' }); res.end(fs.readFileSync(path.join(root, name)));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-layout-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 }));
  const chrome = process.env.CHROME_BIN || (process.platform === 'win32'
    ? path.join(process.env.ProgramFiles, 'Google', 'Chrome', 'Application', 'chrome.exe')
    : process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'chromium');
  const { stdout } = await promisify(execFile)(chrome, [
    '--headless=new', '--no-first-run', '--disable-background-networking', '--disable-extensions',
    '--user-data-dir=' + profile, '--dump-dom', 'http://127.0.0.1:' + server.address().port + '/'
  ], { windowsHide: true, timeout: 30000 });
  const result = stdout.match(/<output id="outcome">([^<]*)<\/output>/);
  assert.ok(result && result[1] !== 'waiting', 'browser did not finish the layout checks');
  assert.deepEqual(JSON.parse(result[1]), []);
});