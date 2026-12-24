'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createGeminiWeb } = require('../src/server/gemini-web');
const { extensionZip } = require('../src/server/chrome-extension-zip');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-gw-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const LOG = path.join(dir, 'log.jsonl');
  const cache = { entries: [] }, events = [];
  const f = { enabled: true, here: true, time: Date.now(), cache, LOG, events };
  const owner = { key: {}, valid: () => f.owner !== false };
  const other = { key: {}, valid: () => f.other !== false };
  const refresh = () => {
    cache.entries = fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [];
  };
  const opts = {
    json: (_, status, data) => ({ status, ...data }), readBody: req => req.body,
    isLoopback: req => req.local, chromeLogin: req => req.login,
    browserPane: { meta: req => ({ control: req.local || f.enabled }) }, remoteAllowed: () => f.enabled,
    findConversation: conv => f.here && conv === 'demo' && { root: conv, agents: ['codex'], project: 'demo', cwd: dir },
    cache, refresh, broadcast: (event, data) => events.push([event, data]), LOG, extensionZip, now: () => f.time
  };
  let handler = createGeminiWeb(opts);
  f.restart = () => { handler = createGeminiWeb(opts); };
  f.call = (op, data = {}, who = owner, patch = {}, res = {}) => handler({
    method: 'POST', headers: { origin: 'https://acc.example.com', 'x-agent-chat': '1', 'sec-fetch-site': 'same-origin' },
    login: who, body: JSON.stringify({ op, conv: 'demo', ...data }), ...patch
  }, res);
  f.open = async () => { const { link, key } = await f.call('open'); assert.ok(link && key); return { link, key }; };
  f.otherLogin = other;
  return f;
}

test('Gemini Web rejects missing authentication, cross-site requests and invalid destinations', async t => {
  const f = fixture(t);
  assert.equal((await f.call('open', {}, null)).status, 403);
  for (const patch of [{ method: 'GET' }, { headers: {} },
    { headers: { 'x-agent-chat':'1', origin: 'http://acc.example.com' } },
    { headers: { 'x-agent-chat':'1', origin: 'https://acc.example.com', 'sec-fetch-site':'cross-site' } }]) {
    assert.equal((await f.call('open', {}, undefined, patch)).status, 403);
  }
  for (const conv of ['', '*', 'missing', {}, null]) assert.equal((await f.call('open', { conv })).ok, false);
  f.enabled = false;
  assert.equal((await f.call('open')).status, 403);
  assert.equal((await f.call('download')).status, 403);
  assert.equal((await f.call('open', {}, undefined, { local: true })).ok, true);
});

test('Gemini Web delivers and verifies once, saves a single text pair and blocks replay across reloads', async t => {
  const f = fixture(t), pair = await f.open();
  const id = randomUUID(), q = { link: pair.link, id, question: 'A\n⏵ 한글  😺' };
  const answer = '<script>window.leak = true</script>\n=HYPERLINK("example")';
  assert.equal((await f.call('open')).code, 'occupied');
  assert.equal((await f.call('ask', q)).state, 'waiting');
  const state = await f.call('status');
  assert.equal(state.mine, true);
  for (const k of ['question','answer','key']) assert.ok(!(k in state));
  assert.equal((await f.call('ask', { ...q, id: randomUUID() })).code, 'duplicate');
  assert.equal((await f.call('poll', { link: pair.link })).status, 403);
  assert.equal((await f.call('poll', pair, f.otherLogin)).status, 403);
  assert.equal((await f.call('verify', { ...pair, id })).ok, false);
  assert.equal((await f.call('poll', pair)).question, q.question);
  assert.ok(!('question' in await f.call('poll', pair)));
  assert.equal((await f.call('answer', { ...pair, id, answer })).ok, false);
  assert.equal((await f.call('verify', { ...pair, id })).verified, true);
  assert.equal((await f.call('verify', { ...pair, id })).ok, false);
  assert.equal((await f.call('answer', { ...pair, id, answer })).ok, true);
  assert.equal((await f.call('answer', { ...pair, id, answer })).ok, false);
  assert.deepEqual((await f.call('status')).last, { id, code: 'saved' });
  assert.equal(f.events.length, 1);
  assert.equal(f.events[0][0], 'conv.note');
  assert.equal(f.cache.entries.length, 1);
  const [entry] = f.cache.entries, g = entry.geminiWeb;
  assert.equal(entry.role, 'note');
  assert.equal(entry.session_id, 'demo');
  assert.equal(entry.summary.slice(g.start, g.start + g.length), q.question);
  assert.equal(entry.summary.slice(g.answer), answer);
  assert.equal(g.manual, false);
  assert.ok(!fs.readFileSync(f.LOG, 'utf8').includes(pair.key));
  await f.call('close', pair);
  f.restart();
  assert.equal((await f.call('ask', { ...q, link: (await f.open()).link })).code, 'duplicate');
});

test('a different sign-in needs a one-question decision before preparation and again passes pre-click validation', async t => {
  const f = fixture(t), pair = await f.open();
  for (const approve of [false, true]) {
    const id = randomUUID(), fields = { ...pair, id };
    await f.call('ask', { link: pair.link, id, question: 'Remote' }, f.otherLogin);
    assert.equal((await f.call('poll', pair)).review, true);
    assert.equal((await f.call('verify', { ...fields, confirm: true })).ok, false);
    assert.equal((await f.call('confirm', fields)).ok, false);
    assert.equal((await f.call('confirm', { ...fields, confirm: true }, f.otherLogin)).status, 403);
    if (approve) {
      assert.equal((await f.call('confirm', { ...fields, confirm: true })).ok, true);
      assert.equal((await f.call('confirm', { ...fields, confirm: true })).ok, false);
      f.other = false;
      assert.equal((await f.call('verify', fields)).ok, false);
      assert.equal((await f.call('status')).last.code, 'expired');
    } else {
      await f.call('fail', { ...fields, code: 'denied' });
      assert.equal((await f.call('status')).last.code, 'denied');
      assert.equal((await f.call('verify', fields)).ok, false);
    }
  }
  assert.equal(f.cache.entries.length, 0);
});

test('cancellation, revocation, disabling control, timeouts and a deleted chat fence off late responses', async t => {
  for (const action of ['cancel','revoke','disable','idle','hard limit','deleted','deadline']) {
    const f = fixture(t), pair = await f.open(), id = randomUUID(), fields = { ...pair, id };
    await f.call('ask', { link: pair.link, id, question: 'Test' });
    await f.call('poll', pair);
    assert.equal((await f.call('verify', fields)).ok, true);
    if (action === 'revoke') f.owner = false;
    if (action === 'disable') f.enabled = false;
    if (action === 'deleted') f.here = false;
    if (action === 'cancel') {
      assert.equal((await f.call('cancel', fields, f.otherLogin)).status, 403);
      assert.equal((await f.call('cancel', fields)).ok, true);
    }
    if (action === 'idle') f.time += 46000;
    if (action === 'deadline' || action === 'hard limit') {
      for (let i = 0; i < (action === 'deadline' ? 11 : 121); i++) {
        f.time += 30000;
        await f.call('poll', pair);
      }
      assert.equal((await f.call('status')).state, action === 'deadline' ? 'ready' : 'offline');
    }
    assert.equal((await f.call('answer', { ...fields, answer: 'Late' })).ok, false, action);
    assert.equal(f.cache.entries.length, 0, action);
  }
});

test('manual paste works with control off, is idempotent and refuses invalid or oversized text', async t => {
  const f = fixture(t), data = { id: randomUUID(), question: 'Question', answer: 'Reply' };
  f.enabled = false;
  for (const field of [{ question: '' }, { question: 'a'.repeat(32001) }, { answer: 'a'.repeat(160001) },
    { question: 'a\0b' }, { id: 123 }, { conv: '*' }, { answer: ['a'] }]) {
    assert.equal((await f.call('save', { ...data, ...field })).ok, false);
  }
  assert.equal((await f.call('save', data)).ok, true);
  assert.equal((await f.call('save', data)).ok, true);
  assert.equal((await f.call('save', { ...data, answer: 'different' })).ok, false);
  assert.equal(f.cache.entries.length, 1);
  assert.equal(f.cache.entries[0].geminiWeb.manual, true);
  f.cache.error = 'read failure';
  assert.equal((await f.call('save', { ...data, id: randomUUID() })).code, 'write');
});

test('extension download includes every shipped Gemini file and no account or browser data', async t => {
  const f = fixture(t);
  let zip;
  await f.call('download', {}, undefined, {}, {
    writeHead(code, headers) { assert.equal(code, 200); assert.equal(headers['Content-Type'], 'application/zip'); },
    end(value) { zip = value; }
  });
  const names = [];
  let offset = 0;
  while (zip.readUInt32LE(offset) === 0x04034b50) {
    const length = zip.readUInt16LE(offset + 26), size = zip.readUInt32LE(offset + 18);
    const name = zip.subarray(offset + 30, offset + 30 + length).toString();
    names.push(name);
    const body = zip.subarray(offset + 30 + length, offset + 30 + length + size);
    assert.ok(body.equals(fs.readFileSync(path.join(__dirname, '../chrome-extension', name))));
    offset += 30 + length + size;
  }
  assert.equal(names.length, 16);
  for (const name of ['gemini-tab.js', 'gemini.html', 'gemini.css', 'gemini.js', 'profile.js']) assert.ok(names.includes(name));
  assert.ok(!names.some(n => /[\\:]|\.\.|account|login|\.env/.test(n)));
  const m = require('../chrome-extension/manifest.json');
  assert.deepEqual(m.permissions, ['activeTab','scripting','storage']);
  assert.equal(m.host_permissions, undefined);
  assert.equal(m.content_scripts, undefined);
});
