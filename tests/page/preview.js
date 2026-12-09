'use strict';
// Looks at page changes with real data and without restarting the window server.
// Serves the PAGE of a live-view.js on disk at http://127.0.0.1:47999/ and passes every other request to the running server on 47831.
//   node tests/page/preview.js                 the live-view.js of this project as it is on disk
//   node tests/page/preview.js <copy.js>       a working copy
// The page is read again on every load, so an edit shows after a browser refresh. The preview is for looking, not for acting:
// what is sent from it reaches the real server like any other request.
const http = require('http'), fs = require('fs'), path = require('path');
const FILE = process.argv[2] || path.join(__dirname, '..', '..', 'src', 'server', 'live-view.js');
const { readPage, webDirFor } = require('./read-page');
const assetDir = webDirFor(FILE);
const PORT = 47999, UP = { host: '127.0.0.1', port: 47831 };
function page() { return readPage(FILE); }
http.createServer((req, res) => {
  const u = req.url.split('?')[0];
  if (req.method === 'GET' && (u === '/' || u === '/index.html')) {
    try { const html = page(); res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(html); }
    catch (e) { res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('PAGE error: ' + e.message); }
    return;
  }
  if (req.method === 'GET' && (u === '/chat-ui.css' || u === '/chat-ui.js')) {
    try {
      const body = fs.readFileSync(path.join(assetDir, u.slice(1)));
      res.writeHead(200, {'Content-Type': u.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8', 'Cache-Control':'no-store'});
      res.end(body);
    } catch { res.writeHead(404); res.end(); }
    return;
  }
  const headers = { ...req.headers, host: UP.host + ':' + UP.port };
  const p = http.request({ ...UP, method: req.method, path: req.url, headers }, r => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
  p.on('error', e => { if (!res.headersSent) res.writeHead(502); res.end('upstream: ' + e.message); });
  req.pipe(p);
}).listen(PORT, '127.0.0.1', () => console.log('page preview of ' + FILE + ' on http://127.0.0.1:' + PORT));
