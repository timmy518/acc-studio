'use strict';
// Loaded before every test file: package.json runs `node --require ./tests/setup-env.js --test ...`, and
// scripts/run-all-tests.js sets the same variable for the suites it starts.
// The tests compare the server's Korean messages. The server's language follows the computer's unless AGENTCHAT_LANG is
// set (src/server/i18n.js), so on an English system the same tests would fail for the wrong reason.
// A value that is already set is kept, so a test can still be run in English on purpose.
if (!process.env.AGENTCHAT_LANG) process.env.AGENTCHAT_LANG = 'ko';
process.env.AGENTCHAT_RELEASE_CHECK = '0';

// These integration clients act as browser windows. Node fetch/http have no cookie jar.
// Replay only the local cookie issued by their own loopback server, never a login.
const suite = require('node:path').basename(process.argv[1] || '');
if (['launch-defaults-test.js', 'system-completion-test.js', 'nas-coordinator-test.js'].includes(suite)) {
  process.env.AGENT_CHAT_SANDBOX_DISABLE = '1'; // fixture CLIs only, not the live sandbox tests
  const windows = new Map();
  const windowKeys = new Map();
  const loginKeys = new Map();
  const pendingKeys = new Map();
  function remember(port, cookies) {
    const local = cookies?.find(c => c.startsWith('agentchat_local='));
    if (local) {
      const val = local.split(';')[0];
      if (windows.get(port) !== val) windowKeys.delete(port);
      windows.set(port, val);
    }
  }
  const fetch = global.fetch;
  async function ensureWindowKey(port) {
    if (windowKeys.has(port)) return windowKeys.get(port);
    if (pendingKeys.has(port)) return pendingKeys.get(port);
    const p = (async () => {
      try {
        const headers = new Headers({ 'X-Agent-Chat': '1' });
        if (windows.has(port)) headers.set('cookie', windows.get(port));
        const res = await fetch(`http://127.0.0.1:${port}/api/window-key`, { method: 'POST', headers });
        remember(port, res.headers.getSetCookie());
        if (res.ok) {
          const j = await res.json().catch(() => null);
          if (j && j.ok && j.key) {
            windowKeys.set(port, j.key);
            return j.key;
          }
        }
      } catch { /* ignore */ }
      return null;
    })().finally(() => pendingKeys.delete(port));
    pendingKeys.set(port, p);
    return p;
  }
  function findLoginKey(cookieHeader) {
    if (!cookieHeader) return null;
    for (const part of String(cookieHeader).split(';')) {
      const trimmed = part.trim();
      if (trimmed.startsWith('agentchat=') && loginKeys.has(trimmed)) return loginKeys.get(trimmed);
    }
    return null;
  }
  global.fetch = async (url, init = {}) => {
    const { hostname, port, pathname } = new URL(url);
    if (hostname !== '127.0.0.1') return fetch(url, init);
    const method = String(init.method || 'GET').toUpperCase();
    const headers = new Headers(init.headers);
    const isRemoteProxy = headers.has('x-forwarded-for');
    const explicitCookie = headers.get('cookie');
    if (!isRemoteProxy && windows.has(port) && !explicitCookie) headers.set('cookie', windows.get(port));
    if (method !== 'GET' && method !== 'HEAD' && pathname !== '/api/window-key' && !headers.has('x-window-key')) {
      const lkey = findLoginKey(explicitCookie);
      if (lkey) headers.set('x-window-key', lkey);
      else if (!isRemoteProxy) {
        const k = windowKeys.get(port) || (windows.has(port) ? await ensureWindowKey(port) : null);
        if (k) headers.set('x-window-key', k);
      }
    }
    const response = await fetch(url, { ...init, headers });
    const setCookies = response.headers.getSetCookie();
    if (!isRemoteProxy) remember(port, setCookies);
    if (response.ok && (pathname === '/api/login' || pathname === '/api/auth/recover')) {
      const sess = setCookies?.find(c => c.startsWith('agentchat='));
      if (sess) {
        const j = await response.clone().json().catch(() => null);
        if (j?.windowKey) loginKeys.set(sess.split(';')[0], j.windowKey);
      }
    }
    if (!isRemoteProxy && response.ok && windows.has(port) && !windowKeys.has(port) && pathname !== '/api/window-key') {
      await ensureWindowKey(port);
    }
    return response;
  };
  const http = require('node:http');
  const request = http.request;
  http.request = function (opts, ...args) {
    const req = request.call(this, opts, ...args);
    if (opts && opts.host === '127.0.0.1') {
      const port = String(opts.port);
      const method = String(opts.method || 'GET').toUpperCase();
      const reqPath = String(opts.path || '');
      const isRemoteProxy = req.hasHeader('x-forwarded-for');
      if (!isRemoteProxy && windows.has(port) && !req.hasHeader('cookie')) req.setHeader('cookie', windows.get(port));
      const needsKey = method !== 'GET' && method !== 'HEAD' && reqPath !== '/api/window-key' && !req.hasHeader('x-window-key');
      if (needsKey) {
        const lkey = findLoginKey(req.getHeader('cookie'));
        if (lkey) req.setHeader('x-window-key', lkey);
        else if (!isRemoteProxy && windowKeys.has(port)) req.setHeader('x-window-key', windowKeys.get(port));
        else if (!isRemoteProxy && windows.has(port)) {
          const chunks = [];
          const origWrite = req.write.bind(req);
          const origEnd = req.end.bind(req);
          req.write = function (...writeArgs) { chunks.push(writeArgs); return true; };
          req.end = function (...endArgs) {
            ensureWindowKey(port).then(k => {
              if (k && !req.headersSent && !req.hasHeader('x-window-key')) req.setHeader('x-window-key', k);
              for (const w of chunks) origWrite(...w);
              origEnd(...endArgs);
            }, () => {
              for (const w of chunks) origWrite(...w);
              origEnd(...endArgs);
            });
            return req;
          };
        }
      }
      req.on('response', res => {
        if (!isRemoteProxy) {
          remember(port, res.headers['set-cookie']);
          if (res.statusCode >= 200 && res.statusCode < 300 && windows.has(port) && !windowKeys.has(port) && reqPath !== '/api/window-key') {
            ensureWindowKey(port);
          }
        }
      });
    }
    return req;
  };
}
