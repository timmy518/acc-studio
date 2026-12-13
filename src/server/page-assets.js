'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { loadChatPage } = require('./chat-page');

function createPageAssets({ WEB_DIR, i18n }) {
  // Load the exact bytes served by this instance. Their order is part of the page build ID.
  const pageAssets = new Map([
    ['/chat-ui.css', 'text/css; charset=utf-8'],
    ['/chat-ui.js', 'text/javascript; charset=utf-8'],
    ['/context-usage.js', 'text/javascript; charset=utf-8'],
    ['/side-pane.css', 'text/css; charset=utf-8'], // the side pane beside the conversation (tabs: files, later terminal and browser)
    ['/side-pane.js', 'text/javascript; charset=utf-8'],
    ['/side-browser.css', 'text/css; charset=utf-8'], // the side pane's 「브라우저」 tabs (src/server/browser-pane.js)
    ['/side-browser.js', 'text/javascript; charset=utf-8'],
    ['/code-diff.css', 'text/css; charset=utf-8'], // the side pane draws a turn's change with the work record's diff view
    ['/code-diff.js', 'text/javascript; charset=utf-8'],
    // terminal tabs of the side pane (web/side-terminal.js) and xterm.js, which they load the first time a tab opens (web/vendor/xterm/README.md)
    ['/side-terminal.css', 'text/css; charset=utf-8'],
    ['/side-terminal.js', 'text/javascript; charset=utf-8'],
    ['/vendor/xterm/xterm.css', 'text/css; charset=utf-8'],
    ['/vendor/xterm/xterm.js', 'text/javascript; charset=utf-8'],
    ['/vendor/xterm/addon-fit.js', 'text/javascript; charset=utf-8']
  ].map(([url, type]) => [url, { type, body: fs.readFileSync(path.join(WEB_DIR, url.slice(1))) }]));
  const PAGE = loadChatPage(WEB_DIR);
  const themeVars = () => (/:root\{[^}]*\}/.exec(pageAssets.get('/chat-ui.css').body.toString('utf8')) || [''])[0];

  // Refresh only the language script when the selected language or a source file changes.
  let i18nCache = null;
  function i18nScript() {
    const lang = i18n.current();
    const file = path.join(WEB_DIR, 'i18n.js');
    const dictFile = path.join(WEB_DIR, 'i18n', lang + '.json');
    let stamp = `${lang}|${i18n.chosen()}`;
    try {
      stamp += '|' + fs.statSync(file).mtimeMs + (lang === 'ko' ? '' : '|' + fs.statSync(dictFile).mtimeMs);
    } catch { /* A missing file is handled below. */ }
    if (i18nCache && i18nCache.stamp === stamp) return i18nCache;
    let dict = null, runtime;
    if (lang !== 'ko') {
      try { dict = JSON.parse(fs.readFileSync(dictFile, 'utf8')); } catch { dict = {}; }
    }
    try {
      runtime = fs.readFileSync(file, 'utf8');
    } catch {
      runtime = "window.I18N={lang:'ko',locale:'ko-KR'};window.T=function(s){if(s&&s.raw){var o=s[0];for(var i=1;i<arguments.length;i++)o+=arguments[i]+s[i];return o}return s};";
    }
    const body = `window.__I18N_BOOT=${JSON.stringify({ lang, chosen: i18n.chosen(), dict })};\n${runtime}`;
    i18nCache = { stamp, body, etag: '"' + crypto.createHash('sha1').update(body).digest('hex').slice(0, 16) + '"' };
    return i18nCache;
  }

  let pageBuildId = '';
  function pageBuild() {
    if (!pageBuildId) {
      const digest = crypto.createHash('sha1').update(PAGE).update(i18nScript().etag); // a language change is a new page for the pages that are open
      for (const asset of pageAssets.values()) digest.update(asset.body);
      pageBuildId = digest.digest('hex').slice(0, 10);
    }
    return pageBuildId;
  }

  function invalidatePageBuild() { pageBuildId = ''; }

  return { PAGE, pageAssets, themeVars, i18nScript, pageBuild, invalidatePageBuild };
}

module.exports = { createPageAssets };
