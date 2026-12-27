'use strict';

// Only the server chooses the publisher. The browser can confirm an offer,
// never supply a URL, a ref to fetch, a path or an installation command.
const { T } = require('./i18n');
const { prepareRelease, UpdateError } = require('./release-files');
const repo = 'timmy518/acc-studio';
const api = 'https://api.github.com/repos/' + repo;
const versionPattern = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
const interval = 60 * 60 * 1000;

function newer(next, current) {
  if (!versionPattern.test(next) || !versionPattern.test(current)) return false;
  const a = next.split('.').map(Number), b = current.split('.').map(Number);
  return (a[0] - b[0] || a[1] - b[1] || a[2] - b[2]) > 0;
}

async function bounded(response, max) {
  if (Number(response.headers.get('content-length')) > max) {
    await response.body?.cancel();
    throw Error('Response too large');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    if ((size += chunk.length) > max) throw Error('Response too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

function createReleaseUpdate({
  root, live, request = fetch, clock = Date.now, prepare = prepareRelease,
  desktop = process.env.ACC_DESKTOP_UPDATES === '1' && !!process.env.ACC_DESKTOP_LANG,
  enabled = process.env.AGENTCHAT_RELEASE_CHECK !== '0',
}) {
  if (desktop) enabled = false; // The native host owns its versioned server files.
  let checkedAt = 0, nextCheck = 0, offer = null, etag, pending, failed = false, blockedUntil = 0;
  const headers = { 'User-Agent': 'ACC-Studio', Accept: 'application/vnd.github+json' };

  async function get(url, extra = {}) {
    const response = await request(url, {
      headers: { ...headers, ...extra }, redirect: 'error', signal: AbortSignal.timeout(15000),
    });
    if (response.status === 429 || response.status === 403) {
      const seconds = Number(response.headers.get('retry-after'));
      const reset = Number(response.headers.get('x-ratelimit-reset')) * 1000;
      blockedUntil = Math.max(clock() + (seconds || 60) * 1000, reset || 0);
    }
    return response;
  }

  async function data(url, limit, extra) {
    const response = await get(url, extra);
    if (!response.ok) {
      await response.body?.cancel();
      throw Error('GitHub ' + response.status);
    }
    return bounded(response, limit);
  }
  async function resolve(tag) {
    const bytes = await data(api + '/commits/' + tag, 128, { Accept: 'application/vnd.github.sha' });
    const sha = bytes.toString().trim();
    if (!/^[0-9a-f]{40}$/.test(sha)) throw Error('Invalid commit');
    return sha;
  }
  const source = {
    async tree(sha) {
      return JSON.parse(await data(api + '/git/trees/' + sha + '?recursive=1', 4 * 1024 * 1024));
    },
    file(sha, name, size) {
      return data('https://raw.githubusercontent.com/' + repo + '/' + sha + '/' + name, size,
        { Accept: 'application/octet-stream' });
    },
    resolve,
  };

  async function latest(force) {
    const res = await get(api + '/releases/latest', !force && etag ? { 'If-None-Match': etag } : {});
    if (res.status === 304 && !force && etag) return;
    if (res.status === 404) {
      await res.body?.cancel();
      offer = etag = null; // a public project with no published release yet
      return;
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw Error('GitHub ' + res.status);
    }
    const release = JSON.parse(await bounded(res, 512 * 1024));
    const tag = release.tag_name;
    const version = typeof tag === 'string' && tag.startsWith('v') ? tag.slice(1) : '';
    let next = null;
    if (release.draft === false && release.prerelease === false && Number.isSafeInteger(release.id) &&
        release.id > 0 && newer(version, live.status().version)) {
      const sha = await resolve(tag);
      next = {
        version, tag, sha, id: release.id,
        notes: typeof release.body === 'string' ? release.body.trim().slice(0, 6000) : '',
        url: 'https://github.com/' + repo + '/releases/tag/' + tag,
      };
    }
    offer = next;
    etag = res.headers.get('etag');
  }

  function result() {
    const { version, applying } = live.status();
    const release = !failed && offer && newer(offer.version, version) ? offer : null;
    return { ok: !failed, enabled, version, applying, checkedAt, release, ...(desktop && { desktop: true }) };
  }

  async function check(manual = false) {
    if (!enabled || !versionPattern.test(live.status().version)) return { ...result(), enabled: false };
    if (pending) return pending;
    if (live.status().applying || clock() < blockedUntil ||
        (manual ? nextCheck && clock() - checkedAt < 60000 : clock() < nextCheck)) return result();
    pending = (async () => {
      try {
        await latest(false);
        failed = false;
      } catch {
        failed = true;
      } finally {
        checkedAt = clock();
        nextCheck = checkedAt + (failed ? 10 * 60000 : interval);
        pending = null;
      }
      return result();
    })();
    return pending;
  }

  function install(confirmation) {
    const chosen = result().release;
    if (!enabled || !chosen || pending || !confirmation ||
        confirmation.id !== chosen.id || confirmation.sha !== chosen.sha || confirmation.version !== chosen.version) {
      return { status: 409, body: { ok: false, code: 'stale', error: T('배포 정보가 변경되었습니다. 업데이트를 다시 확인하세요.') } };
    }
    return live.installRelease(async () => {
      try {
        if (clock() < blockedUntil) throw Error('Rate limit');
        // Bypass the cache on confirmation. Even moving a tag without editing
        // the release must invalidate the earlier confirmation.
        await latest(true);
        checkedAt = clock();
        nextCheck = checkedAt + interval;
        if (offer?.id !== chosen.id || offer.sha !== chosen.sha || offer.version !== chosen.version ||
            offer.notes !== chosen.notes) {
          throw new UpdateError('stale', T('배포 정보가 변경되었습니다. 업데이트를 다시 확인하세요.'));
        }
        return await prepare({ root, source, current: live.status().version, release: chosen });
      } catch (err) {
        if (err instanceof UpdateError) throw err;
        throw new UpdateError('download', T('GitHub에서 업데이트를 받지 못했습니다. 연결과 설치 폴더를 확인하고 다시 시도하세요.'));
      }
    });
  }
  return { check, install };
}

module.exports = { createReleaseUpdate, newer };
