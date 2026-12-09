'use strict';
// Smart HTTP Git server supporting BOTH read (git-upload-pack / partial clone) AND
// authenticated write (git-receive-pack / push from remote devices & Tailscale workers).
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

function serve(s, req, res, url, opts = {}) {
  const fail = code => { if (!res.headersSent) res.writeHead(code, { 'Cache-Control': 'no-store' }); res.end(); };
  const parts = /^\/work-git\/([0-9a-f]{64}\.git)\/(info\/refs|git-upload-pack|git-receive-pack)$/.exec(url.pathname);
  if (!parts) return fail(404);
  const endpoint = parts[2];
  const repo = path.join(s.v.state, 'project-git', parts[1]);
  if (!fs.existsSync(path.join(repo, 'HEAD'))) return fail(404);

  const allowPush = opts.allowPush === true;
  let service, adv = false;
  if (endpoint === 'info/refs') {
    if (req.method !== 'GET') return fail(405);
    service = url.searchParams.get('service');
    if (service !== 'git-upload-pack' && service !== 'git-receive-pack') return fail(405);
    if (service === 'git-receive-pack' && !allowPush) return fail(403);
    adv = true;
  } else if (endpoint === 'git-upload-pack') {
    if (req.method !== 'POST' || req.headers['content-type'] !== 'application/x-git-upload-pack-request') return fail(405);
    service = 'git-upload-pack';
  } else if (endpoint === 'git-receive-pack') {
    if (!allowPush) return fail(403);
    if (req.method !== 'POST' || req.headers['content-type'] !== 'application/x-git-receive-pack-request') return fail(405);
    service = 'git-receive-pack';
  } else {
    return fail(404);
  }

  const sub = service.slice(4); // 'upload-pack' or 'receive-pack'
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(SYSTEMROOT|WINDIR|PATH|PATHEXT|TMP|TEMP|COMSPEC)$/i.test(k)));
  if (req.headers['git-protocol'] === 'version=2') env.GIT_PROTOCOL = 'version=2';
  const args = ['-c', 'core.hooksPath=/dev/null', '-c', 'http.receivepack=true', sub, '--stateless-rpc', ...(adv ? ['--advertise-refs'] : []), repo];
  const child = spawn('git', args, { env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });

  let ended = false;
  const timer = setTimeout(() => { child.kill(); if (!ended) res.destroy(); }, 180000);
  timer.unref();
  res.on('close', () => { if (!ended) child.kill(); });
  child.stdin.on('error', () => {});
  child.on('error', () => { ended = true; clearTimeout(timer); fail(500); });
  child.on('spawn', () => {
    res.writeHead(200, {
      'Content-Type': `application/x-${service}-${adv ? 'advertisement' : 'result'}`,
      'Cache-Control': 'no-store'
    });
    if (adv) {
      const banner = `# service=${service}\n`;
      const pktLen = (banner.length + 4).toString(16).padStart(4, '0');
      res.write(pktLen + banner + '0000');
    }
    child.stdout.pipe(res, { end: false });
    if (adv) child.stdin.end();
    else req.pipe(child.stdin);
  });
  child.on('close', code => {
    ended = true;
    clearTimeout(timer);
    if (code === 0) {
      res.end();
      if (service === 'git-receive-pack' && typeof opts.onPush === 'function') {
        try { opts.onPush(repo); } catch { /* ignore */ }
      }
    } else if (!res.headersSent) {
      fail(500);
    } else {
      res.destroy();
    }
  });
}

module.exports = { serve };
