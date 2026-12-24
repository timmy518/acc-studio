'use strict';

// This function is serialized into an isolated world in a Google tab. The
// visible account label is compared there. It never goes to the ACC server.
async function identifyGemini(salt, nonce, original, expected) {
  const current = new URL(location.href);
  const route = /^\/(u\/\d+\/)?app(?:\/([\w-]+))?\/?$/.exec(current.pathname);
  if (window !== top || current.origin !== 'https://gemini.google.com' || !route || current.username ||
      current.password || original && (globalThis.accGeminiSelection?.nonce !== nonce ||
      globalThis.accGeminiSelection?.href !== current.href)) return {error:'changed'};
  const identity = () => {
    const emails = new Set();
    for (const a of document.querySelectorAll('a[href*="accounts.google.com/SignOutOptions"],' +
        '[aria-label*="Google Account" i],[aria-label*="Google 계정"],[data-ogsr-up] [data-email]')) {
      if (!a.getClientRects().length || a.closest('model-response,user-query,message-content,rich-textarea,[aria-hidden=true]')) continue;
      const label = [a.getAttribute('aria-label'),a.title,a.getAttribute('data-email')].filter(Boolean).join(' ');
      for (const m of label.matchAll(/[\w.+%-]+@[\w.-]+\.[a-zA-Z]{2,}/g)) emails.add(m[0].toLowerCase());
    }
    return emails.size === 1 ? [...emails][0] : '';
  };
  const email = identity();
  if (!email) return {error:'identity'};
  const data = new TextEncoder().encode(salt + '\n' + email);
  const fingerprint = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',data)),b=>b.toString(16).padStart(2,'0')).join('');
  if (current.href !== location.href || email !== identity() || expected && expected !== fingerprint) return {error:'identity'};
  const slot = current.searchParams.get('authuser');
  if (slot && !/^\d{1,3}$/.test(slot)) return {error:'identity'};
  const base = '/' + (route[1] || '') + 'app';
  const suffix = slot ? '?authuser=' + slot : '';
  const ready = !!document.querySelector('rich-textarea [contenteditable=true],input-area-v2 textarea,.input-area textarea,textarea[data-test-id=prompt-input]');
  const blank = !route[2] && !document.querySelector('user-query,model-response,[data-test-id=user-query],[data-test-id=model-response]');
  if (!original && !globalThis.accStudioTab) {
    globalThis.accGeminiSelection = {nonce,href:location.href,sameUser:()=>identity() === email};
  }
  return {fingerprint,base,suffix,chat:route[2] || '',blank,ready};
}

const rememberKey = 'acc.gemini.restore.v1', openedKey = 'acc.gemini.opened.v1';
const geminiGrant = { origins:['https://gemini.google.com/*'] };
async function createGeminiWorkspace(server, tabId, doc, nonce, expected) {
  const store = chrome.storage.local, host = 'https://gemini.google.com';
  const saltKey = 'acc.gemini.salt.v1';
  let salt = (await store.get(saltKey))[saltKey];
  if (!salt) {
    await store.set({[saltKey]:crypto.randomUUID()});
    salt = (await store.get(saltKey))[saltKey];
  }
  const [initial] = await chrome.scripting.executeScript({
    target:{tabId,documentIds:[doc]},world:'ISOLATED',func:identifyGemini,args:[salt,nonce,true,expected || '']
  });
  const person = initial?.frameId === 0 && initial.result;
  if (!person?.fingerprint || profile.saved() !== server || !await profile.allowed(server)) throw Error('identity');
  const hash = async value => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',
    new TextEncoder().encode(value))),b=>b.toString(16).padStart(2,'0')).join('');
  const prefix = 'acc.gemini.thread.' + await hash(salt + '\n' + server + '\n' + person.fingerprint) + '.';
  const tabs = new Map();
  const validChat = id => typeof id === 'string' && /^[\w-]{1,180}$/.test(id);
  const matches = (tab, expected) => {
    if (!tab?.url || tab.pendingUrl || tab.incognito || tab.discarded) return false;
    const u = new URL(tab.url);
    return u.origin === host && u.pathname.replace(/\/$/,'') === expected && !u.username && !u.password;
  };
  const pause = ms => new Promise(resolve=>setTimeout(resolve,ms));
  async function connect(m, live) {
    const key = prefix + await hash(salt + '\n' + m.conv);
    const old = (await store.get(key))[key];
    const chat = m.fresh ? '' : old || '';
    if (chat && !validChat(chat) || m.follow && !chat) throw Error('thread');
    const expected = person.base + (chat ? '/' + chat : '');
    const id = chat && tabs.get(key);
    let tab = id ? await chrome.tabs.get(id).catch(()=>null) : null;
    if (!live() || profile.saved() !== server || !await chrome.permissions.contains(geminiGrant)) throw Error('offline');
    // Never navigate, type into or close an unrelated tab. A fresh route
    // always starts with a dedicated, empty Gemini page.
    if (!matches(tab, expected)) {
      tab = await chrome.tabs.create({active:false, url:host + expected + person.suffix});
      tabs.set(key,tab.id);
    }
    const seal = crypto.randomUUID(), until = Date.now()+30000;
    let code = 'unavailable';
    while (live() && Date.now() < until) {
      await pause(300);
      const t = await chrome.tabs.get(tab.id).catch(()=>null);
      if (!t || t.incognito) throw Error('thread');
      if (t.status !== 'complete' || t.pendingUrl || !t.url) continue;
      if (!matches(t,expected)) throw Error(chat ? 'thread' : 'identity');
      const [x] = await chrome.scripting.executeScript({target:{tabId:t.id,frameIds:[0]},world:'ISOLATED',
        func:identifyGemini,args:[salt,seal,false]});
      const r = x?.result;
      if (!r?.fingerprint) { code = 'identity'; continue; }
      if (r.fingerprint !== person.fingerprint || r.base !== person.base || r.suffix !== person.suffix) throw Error('identity');
      if (r.chat !== chat || !chat && !r.blank) throw Error('thread');
      if (!r.ready || !x.documentId) continue;
      if (!live()) throw Error('offline');
      const target = {tabId:t.id,documentIds:[x.documentId]}, name = crypto.randomUUID();
      const [installed] = await chrome.scripting.executeScript({target,world:'ISOLATED',
        func:installGeminiTab,args:[name,seal,true]});
      if (installed?.result !== 'ok') throw Error(installed?.result === 'login' ? 'identity':'unavailable');
      const port = chrome.tabs.connect(t.id,{documentId:x.documentId,name});
      const save = async pathname => {
        if (typeof pathname !== 'string' || !pathname.startsWith(person.base+'/')) throw Error('thread');
        const ref = pathname.slice(person.base.length+1).replace(/\/$/,'');
        if (!validChat(ref) || chat && ref !== chat) throw Error('thread');
        const v = (await store.get(key))[key];
        if (v !== old && v !== ref) throw Error('thread');
        await store.set({[key]:ref});
      };
      return {port,save};
    }
    throw Error(code);
  }
  async function forget() {
    const all = await store.get(null);
    await store.remove(Object.keys(all).filter(k=>k.startsWith(prefix)));
    tabs.clear();
  }
  async function remember(on, autoApprove = false) {
    await chrome.storage.session.set({[openedKey]:true});
    if (on && profile.saved() === server) await store.set({[rememberKey]:{server,fingerprint:person.fingerprint,autoApprove:autoApprove === true}});
    else await store.remove(rememberKey);
  }
  return {connect,forget,remember};
}
