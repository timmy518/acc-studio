'use strict';

importScripts('profile.js','gemini-workspace.js');

// Optional one-time restore on a new Chrome session. It never opens a site
// or sends text. It requires existing signed-in tabs on both origins.
let restoringGemini = false, restoreRetry;
async function restoreGemini(retries = 3) {
  if (restoringGemini) return;
  restoringGemini = true;
  clearTimeout(restoreRetry);
  try {
    await profile.ready;
    const server = profile.saved();
    if (!server || (await chrome.storage.session.get(openedKey))[openedKey]) return;
    const saved = await chrome.storage.local.get([rememberKey,'acc.gemini.salt.v1']);
    const user = saved[rememberKey], salt = saved['acc.gemini.salt.v1'];
    if (!salt || user?.server !== server || !user.fingerprint || !await chrome.permissions.contains(geminiGrant)) return;
    // An SPA may not have mounted the editor or signed-in header at load.
    if (retries) restoreRetry = setTimeout(()=>restoreGemini(retries-1).catch(()=>{}),3500);
    if (!(await profile.find(server,'workspace')).length) return;
    const tabs = await chrome.tabs.query({url:geminiGrant.origins});
    for (const tab of tabs) {
      if (tab.incognito || tab.status !== 'complete' || tab.pendingUrl) continue;
      const nonce = crypto.randomUUID();
      const [x] = await chrome.scripting.executeScript({target:{tabId:tab.id,frameIds:[0]},world:'ISOLATED',
        func:identifyGemini,args:[salt,nonce,false,user.fingerprint]}).catch(()=>[]);
      if (!x?.documentId || x.frameId !== 0 || x.result?.fingerprint !== user.fingerprint || !x.result.ready) continue;
      if (profile.saved() !== server || (await chrome.storage.session.get(openedKey))[openedKey]) return;
      if ((await chrome.storage.local.get(rememberKey))[rememberKey]?.fingerprint !== user.fingerprint) return;
      clearTimeout(restoreRetry);
      await chrome.storage.session.set({[openedKey]:true});
      const ref = [tab.id,x.documentId,nonce,'restore'].join('/');
      await chrome.windows.create({type:'popup',focused:false,width:462,height:644,
        url:chrome.runtime.getURL('gemini.html')+'#'+ref});
      return;
    }
  } finally { restoringGemini = false; }
}
chrome.runtime.onStartup.addListener(()=>{ restoreGemini().catch(()=>{}); });
chrome.tabs.onUpdated.addListener((_,change,tab)=>{
  if (change.status !== 'complete' || !tab.url || tab.incognito) return;
  // A cold service worker can receive the tab event before local storage
  // resolves. Wait for the saved address before deciding which tab changed.
  profile.ready.then(()=>{
    const server = profile.saved();
    if (server && ['https://gemini.google.com',server].includes(profile.origin(tab.url))) return restoreGemini();
  }).catch(()=>{});
});
chrome.storage.onChanged.addListener((changes,area)=>{
  if (area==='local' && changes['acc.profile.origin.v1']) {
    chrome.storage.local.get(rememberKey).then(v=>{
      if (v[rememberKey]?.server !== changes['acc.profile.origin.v1'].newValue) return chrome.storage.local.remove(rememberKey);
    }).catch(()=>{});
  }
});
chrome.permissions.onRemoved.addListener(()=>chrome.permissions.contains(geminiGrant).then(ok=>{
  if (!ok) return chrome.storage.local.remove(rememberKey);
}).catch(()=>{}));

// A browser without the optional ACC grant exposes no matching URL here.
// Loading the registered ACC page marks it ready, with no target selected.
chrome.tabs.onUpdated.addListener((_, change, tab) => {
  if (change.status === 'complete' && tab.url) profile.announce(tab).catch(() => {});
});
chrome.permissions.onRemoved.addListener(() => profile.lostPermission().catch(() => {}));

// A toolbar click selects the initial tab. Only an explicitly remembered
// Gemini account may restore a workspace on a later browser start.
chrome.action.onClicked.addListener(async tab => {
  let key = 'invalid';
  try {
    const u = new URL(tab.url);
    const ready = tab.status === 'complete' && !tab.pendingUrl && !tab.incognito && !u.username && !u.password;
    if (ready && u.origin === 'https://gemini.google.com' && /^\/(?:u\/\d+\/)?app(?:\/[\w-]+)?\/?$/.test(u.pathname)) {
      const [r] = await chrome.scripting.executeScript({
        target: { tabId: tab.id, frameIds: [0] }, world: 'ISOLATED', args: [tab.url],
        func: url => {
          if (window !== top || location.href !== url || globalThis.accStudioTab) return false;
          globalThis.accGeminiSelection = { href: url, nonce: crypto.randomUUID() };
          return globalThis.accGeminiSelection.nonce;
        }
      });
      if (r?.frameId === 0 && r.documentId && r.result) {
        const hash = [tab.id, r.documentId, r.result].join('/');
        await chrome.windows.create({ type: 'popup', width: 462, height: 644,
          url: chrome.runtime.getURL('gemini.html') + '#' + hash });
        return;
      }
      key = 'busy';
    }
    if (ready && ['/', '/index.html'].includes(u.pathname) && (u.protocol === 'https:' ||
        (u.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(u.hostname)))) {
      const [r] = await chrome.scripting.executeScript({
        target: { tabId: tab.id, frameIds: [0] }, world: 'ISOLATED',
        func: url => location.href === url && document.documentElement.dataset.accChrome === 'v1', args: [tab.url]
      });
      if (r.frameId === 0 && r.documentId && r.result) key = ['profile', tab.id, r.documentId, encodeURIComponent(u.origin)].join('/');
    }
    if (ready && key === 'invalid' && u.protocol === 'https:' && u.hostname.includes('.') &&
        !/(^|\.)(localhost|local|internal|lan)\.?$|^[\d.]+$/i.test(u.hostname)) {
      const name = crypto.randomUUID();
      const [r] = await chrome.scripting.executeScript({
        target: { tabId: tab.id, frameIds: [0] }, world: 'ISOLATED', func: attach, args: [tab.url, name]
      });
      if (r.frameId === 0 && r.documentId && r.result === 'ok') key = [tab.id, r.documentId, name].join('/');
      else if (r.result === 'busy') key = 'busy';
    }
  } catch { /* Chrome may refuse this page or the tab may have gone away. */ }
  await chrome.windows.create({ type: 'popup', width: 462, height: 626, url: chrome.runtime.getURL('panel.html') + '#' + key });
});

// Keep the ordinary single-tab workflow available from the Gemini picker.
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg?.type !== 'ordinary' || sender.id !== chrome.runtime.id ||
      sender.url?.split('#')[0] !== chrome.runtime.getURL('gemini.html')) return;
  (async () => {
    const target = { tabId: msg.tabId, documentIds: [msg.doc] };
    const [r] = await chrome.scripting.executeScript({ target, world: 'ISOLATED', args: [msg.nonce],
      func: nonce => location.origin === 'https://gemini.google.com' && globalThis.accGeminiSelection?.nonce === nonce &&
        globalThis.accGeminiSelection.href === location.href && location.href });
    if (r?.frameId !== 0 || !r.result) return reply(false);
    const name = crypto.randomUUID();
    const [result] = await chrome.scripting.executeScript({ target, world: 'ISOLATED', func: attach, args: [r.result, name] });
    reply(result.result === 'ok' && name);
  })().catch(() => reply(false));
  return true;
});

// Serialized by chrome.scripting. Never send the target's full URL to ACC.
// Keep element references in this document. Never act on a selector from a model.
function attach(url, name) {
  if (window !== top || location.href !== url) return 'invalid';
  if (globalThis.accStudioTab) return 'busy';
  globalThis.accStudioTab = true;
  let channel, closed = false, pending;
  const controls = new Map();
  const timer = setTimeout(close, 15000);
  const moved = () => { if (location.href !== url) close(); };
  navigation.addEventListener('currententrychange', moved);
  addEventListener('pagehide', close);
  chrome.runtime.onConnect.addListener(connect);

  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    controls.clear();
    delete globalThis.accStudioTab;
    chrome.runtime.onConnect.removeListener(connect);
    navigation.removeEventListener('currententrychange', moved);
    removeEventListener('pagehide', close);
    channel?.disconnect();
  }
  function connect(port) {
    if (port.name !== name || port.sender?.id !== chrome.runtime.id) return;
    if (location.href !== url) return close();
    chrome.runtime.onConnect.removeListener(connect);
    clearTimeout(timer);
    channel = port;
    port.onDisconnect.addListener(close);
    port.onMessage.addListener(receive);
    port.postMessage({ type: 'attached', origin: location.origin });
  }

  const privateArea = 'script,style,noscript,template,iframe,object,embed,svg,input,textarea,select,[contenteditable],[role="textbox"],[aria-hidden="true"],[hidden],[inert]';
  function visible(el) {
    return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
      getComputedStyle(el).fontSize !== '0px' && el.getClientRects().length > 0;
  }
  function describe(el) {
    if (!el?.isConnected || !visible(el) || el.closest('[hidden],[inert],[aria-hidden="true"],[aria-disabled="true"],[contenteditable]') ||
        el.matches(':disabled,[readonly],[aria-readonly="true"]')) return;
    const r = el.getBoundingClientRect();
    const x = r.x + r.width / 2, y = r.y + r.height / 2;
    if (!r.width || !r.height || !el.contains(document.elementFromPoint(x, y))) return;
    const fill = el.matches('textarea,input[type="text"],input[type="search"],input:not([type])');
    if (fill) {
      if (el.value || (el.autocomplete && !['off', 'on'].includes(el.autocomplete)) ||
          el.form?.querySelector('input[type="password"]') || getComputedStyle(el).webkitTextSecurity !== 'none') return;
    } else if (!el.matches('button,a[href]') || el.matches('[download]') ||
        (el.matches('a') && (el.protocol !== 'https:' || el.username || el.password))) return;
    const label = (el.getAttribute('aria-label') || (fill ? el.labels?.[0]?.innerText || el.placeholder : el.innerText) || el.title || '').trim();
    if (!label || label.length > 120) return;
    return { action: fill ? 'fill' : 'click', label, href: el.href || '' };
  }
  function read() {
    controls.clear();
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let text = '', node;
    while ((node = walker.nextNode()) && text.length <= 20000) {
      const el = node.parentElement;
      if (!el || el.closest(privateArea) || !node.data.trim() || !visible(el)) continue;
      text += node.data.trim().slice(0, 20001) + '\n';
    }
    const list = [];
    for (const el of document.querySelectorAll('button,a[href],textarea,input')) {
      const item = describe(el);
      if (!item) continue;
      const ref = crypto.randomUUID();
      controls.set(ref, { el, ...item });
      list.push({ ref, action: item.action, label: item.label });
      if (list.length === 80) break;
    }
    return { text: text.slice(0, 20000), truncated: text.length > 20000, controls: list };
  }
  function target(request) {
    const item = controls.get(request.ref);
    const now = describe(item?.el);
    if (!now || request.type !== 'chrome_' + item.action || item.action !== now.action ||
        item.label !== now.label || item.href !== now.href || location.href !== url) throw Error();
    return item;
  }
  function receive(msg) {
    if (location.href !== url) return close();
    const id = msg.id;
    try {
      if (msg.type === 'cancel') { if (pending?.id === id) pending = null; return; }
      if (msg.type === 'preview') {
        pending = { id, type: msg.op, ref: msg.ref, until: msg.until };
        const item = pending.type === 'chrome_read' ? null : target(pending);
        channel.postMessage({ type: 'preview', id, label: item?.label, destination: item?.href ? new URL(item.href).origin : '' });
        return;
      }
      if (msg.type !== 'allow' || !pending || pending.id !== id) return;
      const request = pending;
      pending = null;
      if (Date.now() >= request.until) throw Error();
      let data;
      if (request.type === 'chrome_read') data = read();
      else {
        const { el, action } = target(request);
        if (action === 'fill') {
          el.focus({ preventScroll: true });
          if (document.activeElement !== el || !msg.text || msg.text.length > 4000 || target(request).el !== el) throw Error();
          if (el.maxLength >= 0 && msg.text.length > el.maxLength) throw Error();
          const proto = el.matches('textarea') ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, msg.text);
          el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: msg.text }));
          if (el.value !== msg.text) throw Error();
        } else el.click();
        controls.clear();
      }
      if (location.href !== url) return close();
      channel.postMessage({ type: 'result', id, ...data });
    } catch {
      pending = null;
      if (!closed) channel.postMessage({ type: 'error', id });
    }
  }
  return 'ok';
}
