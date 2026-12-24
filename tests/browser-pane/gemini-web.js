'use strict';
// A disposable Chrome for Testing runs the shipping UI and MV3 extension.
// The Gemini fixture is fulfilled locally. No accounts, model calls or real user data.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { chromium } = require('playwright-core');
const { createWindowHttp } = require('../../src/server/window-http');
const { createPageAssets } = require('../../src/server/page-assets');
const { createGeminiWeb } = require('../../src/server/gemini-web');
const { extensionZip } = require('../../src/server/chrome-extension-zip');
const i18n = require('../../src/server/i18n');

const fixture = String.raw`<!doctype html><html><head><meta charset="utf-8">
<style>model-response,user-query,rich-textarea,input-area-v2,message-content{display:block} .ql-editor{border:1px solid;height:72px}</style></head>
<body><section id="thread"><user-query>Previous question</user-query>
<model-response><message-content>private old chat</message-content><button aria-label="Copy response">Copy</button></model-response></section>
<input-area-v2><rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"><p><br></p></div></rich-textarea>
<button class="send-button" aria-label="Send message" disabled>Send</button></input-area-v2>
<script>
const input = document.querySelector('.ql-editor'), send = document.querySelector('.send-button');
const sent = [];
input.addEventListener('input', () => {send.disabled = !input.innerText.trim()});
send.onclick = () => {
  const value = input.innerText.trim();
  sent.push(value); input.innerHTML = '<p><br></p>'; send.disabled = true;
  const q = document.createElement('user-query'), r = document.createElement('model-response');
  q.innerHTML = '<div class="query-text"></div>'; q.firstChild.textContent = value;
  r.innerHTML = '<model-thoughts><message-content><div class="markdown">Thinking panel</div></message-content></model-thoughts>' +
    '<message-content><div class="markdown">Partial</div></message-content><button aria-label="Copy response">Copy</button>';
  r.setAttribute('aria-busy','true'); document.getElementById('thread').append(q,r);
  if (location.pathname === '/app') history.replaceState({},'', '/app/first-chat');
  setTimeout(() => {
    r.removeAttribute('aria-busy');
    r.querySelector(':scope > message-content .markdown').textContent = 'Final ' + sent.length + ' <img src=x onerror="alert(1)">';
  }, 2450);
};
</script></body></html>`;

async function run() {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'acc-gemini-test-'));
  const LOG = path.join(dir, 'log.jsonl'), ext = path.join(dir, 'extension');
  fs.cpSync(path.resolve(__dirname, '../../chrome-extension'), ext, { recursive: true });
  const manifest = require(path.join(ext, 'manifest.json'));
  // Only the isolated, synthetic ACC site is pre-granted in this test copy.
  manifest.host_permissions = ['http://127.0.0.1/*'];
  fs.writeFileSync(path.join(ext, 'manifest.json'), JSON.stringify(manifest));
  const owner = { key: {}, valid: () => true }, other = { key: {}, valid: () => true };
  const convo = { root: 'demo', name: 'Web test', project: 'Demo', members: ['demo'], agents: ['codex'],
    latest: { codex: 'demo' }, agent: 'codex', webchat: true, last_ts: new Date().toISOString() };
  const { json, readBody } = createWindowHttp();
  const cache = { entries: [] }, errors = [], jobs = [], attempts = [];
  const gemini = createGeminiWeb({
    json, readBody, isLoopback: () => true, chromeLogin: req => req.headers['x-other'] ? other : owner,
    browserPane: { meta: () => ({ control: true }) }, remoteAllowed: () => true,
    findConversation: root => root === 'demo' ? convo : null, cache, LOG, extensionZip,
    refresh() { if (fs.existsSync(LOG)) cache.entries = fs.readFileSync(LOG, 'utf8').trim().split('\n').map(s => JSON.parse(s)); },
    broadcast() {}
  });
  i18n.setLang('en');
  const assets = createPageAssets({ WEB_DIR: path.resolve(__dirname, '../../web'), i18n });
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    const serve = (type, body) => { res.writeHead(200, { 'Content-Type': type }); res.end(body); };
    const asset = assets.pageAssets.get(u.pathname);
    if (asset) return serve(asset.type, asset.body);
    if (u.pathname === '/') return serve('text/html; charset=utf-8', assets.PAGE.replace('{{ACC_BUILD}}', assets.pageBuild())
      .replace('<head>','<head><script>window.EventSource=class{addEventListener(){} close(){}}</script>'));
    if (u.pathname === '/i18n.js') return serve('text/javascript; charset=utf-8', assets.i18nScript().body);
    if (u.pathname === '/api/gemini-web') return gemini(req, res);
    if (u.pathname === '/api/send') jobs.push(req.method);
    if (u.pathname === '/api/meta') return json(res, 200, { folders:[], settings:{}, sessions:{}, local:true, agy:true, models:{} });
    if (u.pathname === '/api/sessions') return json(res, 200, { sessions: [convo] });
    if (u.pathname === '/api/browser/tabs') return json(res, 200, { control:true, chrome:true, available:true, tabs:[] });
    if (u.pathname === '/api/entries') return json(res, 200, { now:new Date().toISOString(), build: assets.pageBuild(),
      entries: cache.entries.filter(r => r.ts > (u.searchParams.get('since') || '')), total: cache.entries.length, logSize:1 });
    return json(res, 200, {});
  });
  let context;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    const call = async (op, data = {}) => {
      const r = await fetch(origin + '/api/gemini-web', { method:'POST', headers:{'X-Agent-Chat':'1','X-Other':'1'},
        body:JSON.stringify({ op,conv:'demo',...data }) });
      return r.json();
    };
    context = await chromium.launchPersistentContext('', {
      channel: 'chromium', headless:true, chromiumSandbox:true, locale:'en-US', serviceWorkers:'allow',
      args:['--disable-extensions-except=' + ext, '--load-extension=' + ext, '--enable-unsafe-extension-debugging']
    });
    context.setDefaultTimeout(13000);
    context.on('weberror', e => errors.push(e.error().message));
    await context.route('**/*', route => {
      const url = route.request().url();
      if (url.startsWith('chrome-extension://') || url.startsWith(origin + '/')) return route.continue();
      if (url === 'https://gemini.google.com/app') return route.fulfill({ contentType:'text/html', body:fixture });
      if (!url.endsWith('/favicon.ico')) attempts.push(new URL(url).origin);
      return route.abort();
    });
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    const id = new URL(worker.url()).host;
    async function icon(page) {
      await page.bringToFront();
      const session = await context.browser().newBrowserCDPSession();
      const { targetInfos } = await session.send('Target.getTargets', { filter:[{ type:'tab' }] });
      const { targetId } = targetInfos.find(t => t.url === page.url());
      const [popup] = await Promise.all([context.waitForEvent('page'), session.send('Extensions.triggerAction', { id, targetId })]);
      await session.detach();
      await popup.waitForLoadState();
      return popup;
    }
    const acc = context.pages()[0];
    await acc.goto(origin + '/#c=demo');
    await acc.waitForSelector('html[data-acc-gemini="demo"]');
    await acc.locator('#text').fill('Private unsent CLI draft');
    await acc.click('#agGeminiWeb');
    await acc.waitForSelector('#gwDialog[data-link="offline"]');
    assert.equal(await acc.inputValue('#gwQuestion'), '');
    assert.match(await acc.getAttribute('#gwQuestion', 'placeholder'), /^Only the question/);
    assert.ok(await acc.isDisabled('#gwSend'));
    await acc.click('#gwDraft');
    assert.equal(await acc.inputValue('#gwQuestion'), 'Private unsent CLI draft');
    await acc.fill('#gwQuestion', 'First question\n둘째 줄');
    assert.doesNotMatch(await acc.innerText('#gwDialog'), /[가-힣]/);
    const p = await icon(acc);
    await p.click('#enable');
    await p.waitForSelector('#forget');
    await p.close();
    const site = await context.newPage();
    await site.goto('https://gemini.google.com/app');
    async function connect() {
      const w = await icon(site);
      assert.ok(w.url().includes('/gemini.html'));
      await w.waitForSelector('#choices button');
      assert.match(await w.innerText('#choices'), /Web test/);
      assert.deepEqual(await call('status').then(d => d.state), 'offline');
      await w.click('#choices button');
      await w.waitForSelector('body[data-state=ready]');
      await acc.waitForSelector('#gwDialog[data-link="ready"]');
      return w;
    }
    const popup = await connect();
    assert.doesNotMatch(await popup.innerText('body'), /[가-힣]/);
    await acc.click('#gwSend');
    await popup.waitForSelector('body[data-state=saved]');
    await acc.waitForSelector('.gw-card');
    assert.deepEqual(await site.evaluate(() => sent.map(s => s.replace(/\s+/g,' '))), ['First question 둘째 줄']);
    assert.equal(await acc.inputValue('#text'), 'Private unsent CLI draft');
    assert.match(await acc.innerText('.gw-answer'), /Final 1 <img/);
    assert.equal(await acc.locator('.gw-answer img').count(), 0);
    assert.doesNotMatch(fs.readFileSync(LOG, 'utf8'), /private old chat|Previous question|Private unsent CLI draft|Partial|Thinking panel/);
    assert.equal(cache.entries.length, 1);
    console.log('PASS real ACC composer, Chrome toolbar, document-bound Gemini connection, first route change and stable new reply');
    await acc.click('#agGeminiWeb');
    await acc.fill('#gwQuestion', 'Keep the draft');
    await site.locator('.ql-editor').fill('do not replace this');
    await acc.click('#gwSend');
    await popup.waitForSelector('body[data-state=error]');
    await acc.waitForSelector('#gwNotice:not([hidden])');
    assert.equal(await site.innerText('.ql-editor'), 'do not replace this');
    assert.equal(await acc.inputValue('#gwQuestion'), 'Keep the draft');
    assert.equal(await site.evaluate(() => sent.length), 1);
    await site.locator('.ql-editor').fill('');
    await site.evaluate(() => {
      const chip = document.createElement('div'); chip.className = 'attachment-chip'; chip.textContent = 'Private file';
      document.querySelector('input-area-v2').append(chip);
    });
    await acc.click('#gwSend');
    await acc.waitForFunction(() => document.getElementById('gwNotice').textContent.includes('attachments'));
    assert.equal(await site.evaluate(() => sent.length), 1);
    assert.equal((await site.innerText('.ql-editor')).trim(), '');
    await site.evaluate(() => document.querySelector('.attachment-chip').remove());
    const { link } = await call('status');
    for (const approve of [false,true]) {
      const question = approve ? 'Approved second turn' : 'Not approved';
      assert.equal((await call('ask',{ link, id:randomUUID(), question })).ok, true);
      await popup.waitForSelector('#check:not([hidden])');
      assert.equal(await popup.innerText('#question'), question);
      assert.equal((await site.innerText('.ql-editor')).trim(), '');
      assert.equal(await site.evaluate(() => sent.length), 1);
      await popup.click(approve ? '#approve' : '#deny');
      await popup.waitForSelector(approve ? 'body[data-state=saved]' : 'body[data-state=error]');
    }
    assert.equal(cache.entries.length, 2);
    assert.equal(await site.evaluate(() => sent[1]), 'Approved second turn');
    assert.ok(!fs.readFileSync(LOG, 'utf8').includes('Not approved'));
    console.log('PASS preserved existing draft, separate sign-in approval before typing, denial and follow-up in the same Gemini chat');
    await acc.click('#gwManual summary');
    await acc.fill('#gwReply', 'Manually pasted reply');
    await acc.click('#gwSave');
    await acc.locator('.gw-answer').filter({ hasText:'Manually pasted reply' }).waitFor();
    assert.ok(cache.entries[2].geminiWeb.manual);
    assert.equal(await site.evaluate(() => sent.length), 2);
    await site.evaluate(() => history.pushState({},'', '/app/another-chat'));
    await popup.waitForSelector('body[data-state=error]');
    await delay(350);
    assert.equal((await call('status')).state, 'offline');
    await popup.close();
    await acc.click('#agGeminiWeb');
    const again = await connect();
    await acc.evaluate(() => { document.documentElement.dataset.accGemini = 'another-chat'; });
    await again.waitForSelector('body[data-state=error]');
    await delay(350);
    assert.equal((await call('status')).state, 'offline');
    await again.close();
    await acc.evaluate(() => { document.documentElement.dataset.accGemini = 'demo'; });
    await site.evaluate(() => {
      const b = document.createElement('button'); b.setAttribute('aria-label', 'Sign in'); b.textContent = 'Sign in'; document.body.prepend(b);
    });
    const loggedOut = await icon(site);
    await loggedOut.click('#choices button');
    await loggedOut.waitForSelector('body[data-state=error]');
    assert.match(await loggedOut.innerText('#description'), /Sign in to Gemini/);
    assert.equal((await call('status')).state, 'offline');
    await loggedOut.close();
    await site.evaluate(() => document.querySelector('[aria-label="Sign in"]').remove());
    await site.evaluate(() => document.querySelector('.ql-editor').setAttribute('contenteditable','false'));
    const missing = await icon(site);
    await missing.click('#choices button');
    await missing.waitForSelector('body[data-state=error]');
    assert.match(await missing.innerText('#description'), /input box/);
    assert.equal((await call('status')).state, 'offline');
    await missing.close();
    await site.evaluate(() => document.querySelector('.ql-editor').setAttribute('contenteditable','true'));
    const regular = await icon(site);
    await regular.click('#ordinary');
    await regular.waitForURL('**/panel.html*');
    await regular.close();
    await acc.reload();
    await acc.waitForFunction(() => document.querySelectorAll('.gw-answer').length >= 3);
    assert.equal(await acc.locator('.gw-card img,.gw-card script,.gw-card a').count(), 0);
    assert.match(await acc.locator('.gw-source').last().innerText(), /Saved manually/);
    assert.deepEqual(jobs, []);
    assert.deepEqual(attempts, []);
    assert.deepEqual(errors, []);
    console.log('PASS manual record without another send, ACC and Gemini navigation disconnect, no CLI job or network calls');
  } catch (e) {
    console.error('Browser errors', errors);
    for (const p of context?.pages() || []) {
      console.error(new URL(p.url()).pathname, await p.evaluate(() => [
        document.body?.dataset?.state, document.getElementById('gwDialog')?.dataset?.link,
        document.getElementById('gwNotice')?.textContent, document.getElementById('description')?.textContent
      ]).catch(() => []));
    }
    throw e;
  } finally {
    await context?.close();
    server.close();
    server.closeAllConnections();
    fs.rmSync(dir, { recursive:true, force:true, maxRetries:4 });
  }
}
run().catch(e => { console.error(e); process.exitCode = 1; });
