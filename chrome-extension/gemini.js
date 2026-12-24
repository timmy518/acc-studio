'use strict';

// Executed only in the isolated world of a signed-in ACC document. The
// in-memory capability never leaves this world, even on an account link.
function geminiBridge(server, conv, name, autoApprove) {
  const shared = conv === null;
  const valid = () => window === top && location.origin === server &&
    ['/', '/index.html'].includes(location.pathname) && document.documentElement.dataset.accChrome === 'v1' &&
    (shared ? 'accGemini' in document.documentElement.dataset : document.documentElement.dataset.accGemini === conv);
  if (!valid()) return false;
  let port, link, key, closed = false, polling = false, route;
  const joinTimer = setTimeout(close, 10000);
  const watch = new MutationObserver(() => { if (!valid()) close(); });
  watch.observe(document.documentElement, { attributes: true, attributeFilter: ['data-acc-gemini','data-acc-chrome'] });
  chrome.runtime.onConnect.addListener(join);
  addEventListener('pagehide', close);
  async function post(op, fields = {}) {
    const res = await fetch('/api/gemini-web', {
      method:'POST', credentials:'same-origin', cache:'no-store', redirect:'error',
      headers:{'X-Agent-Chat':'1','Content-Type':'application/json'},
      body:JSON.stringify({op,conv,link,key,...fields}), keepalive:op === 'close' || op === 'closeAccount',
      signal:AbortSignal.timeout(15000)
    });
    const result = await res.json();
    if (!res.ok || !result.ok) throw Error(result.code || 'offline');
    return result;
  }
  const release = () => post(shared ? 'closeAccount' : 'close').catch(()=>{});
  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(joinTimer);
    watch.disconnect();
    removeEventListener('pagehide',close);
    chrome.runtime.onConnect.removeListener(join);
    if (link) release();
    port?.disconnect();
  }
  async function receive(msg) {
    if (closed || !valid()) return close();
    try {
      if (!link || !key) return;
      if (shared && msg.type === 'setAutoApprove' && typeof msg.enabled === 'boolean') {
        const r = await post('setAutoApprove',{autoApprove:msg.enabled});
        if (closed || !valid() || r.autoApprove !== msg.enabled) return close();
        port.postMessage({type:'autoApprove',enabled:r.autoApprove});
        return;
      }
      if (msg.type === 'pulse') {
        if (polling) return;
        polling = true;
        const r = await post(shared ? 'pollAccount' : 'poll',{busy:!!msg.busy});
        polling = false;
        if (closed || !valid()) return close();
        if (r.question) {
          route = {id:r.id,conv:shared ? r.conv : conv};
          port.postMessage({type:'request',...route,question:r.question,review:r.review,revision:msg.revision,
            title:r.title,agent:r.agent,fresh:r.fresh,follow:r.follow,autoApproved:r.autoApproved});
        } else port.postMessage({type:'state',id:r.id});
        return;
      }
      if (!route || route.id !== msg.id) return;
      const selected = route, id = selected.id;
      if (msg.type === 'confirm') {
        const r = await post('confirm',{...selected,confirm:true});
        if (closed || !valid() || r.id !== id || !r.confirmed) return close();
        port.postMessage({type:'confirmed',id});
      } else if (msg.type === 'prepared') {
        const r = await post('verify',selected);
        if (closed || !valid() || r.id !== id || !r.verified) return close();
        port.postMessage({type:'verified',id});
      } else if (msg.type === 'answer' || msg.type === 'failed') {
        const answer = msg.type === 'answer';
        const r = await post(answer ? 'answer' : 'fail',answer ? {...selected,answer:msg.answer} : {...selected,code:msg.code});
        if (selected === route) route = null;
        if (!closed && valid()) port.postMessage({type:'done',id,code:answer ? r.code || (r.more ? 'more':'saved') : msg.code});
      }
    } catch (err) {
      if (shared && err.message === 'stale' && msg.id) {
        if (route?.id === msg.id) route = null;
        // A withdrawal can cancel the request before our denial arrives.
        // Clear that one task even if the window is already finishing it.
        port.postMessage({type:'state',staleId:msg.id});
        return;
      }
      if (shared) port.postMessage({type:'revoked'});
      close();
    }
  }
  async function join(p) {
    if (p.name !== name || p.sender?.id !== chrome.runtime.id || port || closed) return;
    port = p;
    clearTimeout(joinTimer);
    chrome.runtime.onConnect.removeListener(join);
    p.onDisconnect.addListener(close);
    p.onMessage.addListener(receive);
    try {
      const result = shared ? await post('openAccount',{autoApprove:autoApprove === true}) : await post('open');
      link = result.link; key = result.key;
      if (!link || !key) return close();
      if (closed) { release(); return; }
      if (!valid()) return close();
      port.postMessage({type:'ready',autoApprove:result.autoApprove});
    } catch (e) {
      if (!closed) port.postMessage({type:e.message === 'occupied' ? 'occupied':'revoked'});
      close();
    }
  }
  return true;
}

const ko = (globalThis.chrome?.i18n?.getUILanguage?.() || navigator.language).startsWith('ko');
const T = (k, e) => ko ? k : e;
const $ = id => document.getElementById(id);
const [tab, doc, nonce, intent] = location.hash.slice(1).split('/');
const tabId = Number(tab);
if (location.hash) history.replaceState(null, '', location.pathname);
document.documentElement.lang = ko ? 'ko' : 'en';
$('destLabel').textContent = T('연결할 ACC 서버', 'ACC server');
$('retry').textContent = T('대화 다시 찾기', 'Find conversations');
$('end').textContent = T('연결 끊기', 'Disconnect');
$('deny').textContent = T('거절', 'Decline');
$('approve').textContent = T('이 질문만 보내기', 'Send this question');
$('ordinary').textContent = T('일반 Chrome 탭으로 연결', 'Use as a regular Chrome tab');
$('dismiss').textContent = T('닫기', 'Close');
$('privacy').textContent = T(
  '같은 ACC 로그인에서 보낸 질문은 바로 전송됩니다. 모델이 보낸 질문은 항상 확인합니다. Google 계정의 활동 설정이 적용됩니다.',
  'Questions from this ACC sign-in go straight to Gemini. Always review model requests here. Your Google activity settings apply.');
const keep = T('이 창과 두 탭을 열어 두세요. 최대 1시간 동안 연결됩니다.','Keep this window and both tabs open. The connection lasts up to one hour.');
const allLabel = T('이 계정으로 모든 ACC 대화 연결','Connect all ACC conversations with this account');
$('account').textContent = allLabel;
$('restoreLabel').textContent = T('Chrome을 다시 열 때 같은 계정이면 자동 연결', 'Reconnect to the same account when Chrome restarts');
$('autoLabel').textContent = T('다른 기기의 질문 자동 승인','Auto-approve questions from other devices');
const auto = $('autoApprove');
const autoInfo = T('이 서버에 HTTPS로 로그인한 모든 기기에서 직접 보낸 질문과 공유한 결과가 바로 전송됩니다. 새 로그인도 포함됩니다.',
  'Send questions and results you choose to share from all HTTPS sign-ins to this server, including new ones.');
$('autoInfo').textContent = autoInfo;
$('scopeInfo').textContent = T('첫 질문 때 대화별 Gemini 탭을 열고 다음부터 이어갑니다. 이 Chrome 프로필에 대화 연결을 기억합니다.',
  'Opens a separate Gemini chat on the first question in each conversation. This Chrome profile remembers the matches.');
$('forgetThreads').textContent = T('저장한 대화 연결 지우기','Forget saved chat matches');
const accountKeep = T('이 창과 로그인한 ACC 탭을 열어 두세요. 대화를 바꿔도 연결을 유지합니다.','Keep this window and a signed-in ACC tab open. You can switch conversations.');
const check = T('Gemini 탭에서 전송 여부를 확인하세요. 자동으로 다시 보내지 않습니다.','Check the Gemini tab before sending again. Nothing is retried automatically.');
const errors = {
  identity: T('처음 선택한 Google 계정을 확인할 수 없습니다. Gemini 로그인 후 같은 계정에서 다시 연결하세요.',
    'Cannot verify the selected Google account. Sign in to the same account and reconnect.'),
  thread: T('저장한 Gemini 대화를 확인할 수 없습니다. ACC에서 새 Gemini 대화로 시작할 수 있습니다.',
    'Could not verify the saved chat. You can start a fresh Gemini chat in ACC.'),
  login: T('이 탭에서 Gemini에 로그인한 뒤 확장 아이콘을 다시 누르세요.', 'Sign in to Gemini in this tab and click the extension icon again.'),
  draft: T('Gemini의 기존 초안이나 첨부파일을 정리한 뒤 다시 보내세요.', 'Clear the draft or attachments in Gemini before trying again.'),
  denied: T('질문을 거절했습니다. Gemini에 보내지 않았습니다.', 'Question declined. Nothing was sent to Gemini.'),
  unavailable: T('Gemini 로그인과 입력란을 확인하세요. 입력 내용이 남아 있을 수 있습니다.', 'Check your Gemini sign-in and input box. A draft may remain.'),
  long: T('답변이 너무 깁니다. 필요한 부분을 직접 복사하세요.', 'The reply is too long. Copy the relevant section manually.'),
  occupied: T('이 대화가 이미 연결되어 있거나 연결 수가 가득 찼습니다.', 'This chat is already connected or all slots are in use.'),
  offline: T('ACC 로그인과 선택한 두 탭을 확인하고 Gemini에서 확장 아이콘을 다시 누르세요.', 'Check your ACC sign-in and both tabs, then click the extension on Gemini again.')
};
let hub, hostRow, reconnecting = false, pendingAccount = false, changing = false, supported = true;
let approvalRevision = 0;
let server, row, acc, target, timer, task, ended = false, joined = false, search = 0;
function render(state, title, text) {
  document.body.dataset.state = state;
  $('status').textContent = title;
  $('description').textContent = text;
  $('choices').replaceChildren();
  const choosing = state === 'choose' && !!hostRow;
  $('scope').hidden = ended || !choosing && !(hub && ['ready','saved','error','more'].includes(state));
  for (const id of ['account','scopeInfo','restoreOption']) $(id).hidden = !choosing;
  auto.disabled = changing || !supported;
  $('forgetThreads').hidden = !hub || ended || !!task || !['ready','saved','error'].includes(state);
  $('forgetThreads').disabled = changing;
  $('check').hidden = state !== 'review';
  $('question').textContent = state === 'review' ? task.question : '';
  $('retry').hidden = state !== 'missing' && state !== 'choose';
  $('ordinary').hidden = !!row || ended;
  $('destination').hidden = !server;
  $('server').textContent = server || '';
  $('conversation').textContent = hub ? (task?.conv ? label(task) : T('모든 ACC 대화','All ACC conversations')) : row && label(row) || '';
  $('end').hidden = !row || ended;
  $('dismiss').textContent = !ended && row ? T('닫고 연결 끊기', 'Close and disconnect') : T('닫기', 'Close');
}
function label(r) {
  return (r.title || T('대화', 'Conversation')).slice(0,100) + ' · ' + r.conv.slice(0,8);
}
function choose(rows) {
  if (!rows.length && !hostRow) return render('missing', T('열린 ACC 대화가 없습니다', 'No open ACC conversation'),
    T('이 Chrome에서 ACC에 로그인하고 대화를 선택하세요. 처음에는 ACC 탭에서 확장 아이콘을 눌러 주소를 등록한 뒤 아래에서 다시 찾으세요. 외부 접속은 서버의 원격 브라우저 허용이 필요합니다.',
      'Sign in to ACC in this Chrome profile and select a chat. On first use, click the extension on ACC to register the address, then search again. Remote access requires browser control on the server.'));
  render('choose', T('어느 대화에 연결할까요?', 'Choose an ACC conversation'),
    T('현재 Gemini 탭의 Google 계정을 확인하세요. ACC에는 이 연결에서 보낸 질문과 새 답변의 텍스트만 저장합니다.',
      'Check the Google account on this Gemini tab. ACC saves only the questions sent through this link and their new text replies.'));
  for (const r of rows) {
    const button = document.createElement('button');
    const title = document.createElement('span'), action = document.createElement('b');
    title.textContent = label(r); title.dir = 'auto'; action.textContent = T('연결 →','Connect →');
    button.append(title, action);
    button.onclick = () => connect(r).catch(() => stop('offline'));
    $('choices').append(button);
  }
}
async function find() {
  if (ended || row) return;
  const n = ++search;
  render('find', T('ACC 대화 찾는 중', 'Finding ACC conversations'), '');
  await profile.ready;
  server = profile.saved();
  const rows = server ? await profile.find(server, true).catch(() => []) : [];
  const eligible = server ? await profile.find(server,'workspace').catch(()=>[]) : [];
  if (!ended && !row && n === search) {
    hostRow = eligible[0] || null;
    choose(rows);
    if (intent === 'restore' && hostRow) {
      $('restoreAccount').checked = true;
      await $('account').onclick();
    }
  }
}
function stop(reason) {
  if (ended) return;
  ended = true;
  clearInterval(timer);
  clearTimeout(joined);
  target?.disconnect(); acc?.disconnect();
  const pending = !!task;
  task = null;
  render(reason ? 'error' : 'closed', T('연결이 종료됐습니다', 'Disconnected'),
    pending ? check : reason ? errors[reason] || errors.offline : T('이 창을 닫아도 됩니다.', 'You can close this window.'));
}
function listen(port, handler) {
  port.onDisconnect.addListener(() => { void chrome.runtime.lastError; stop('offline'); });
  port.onMessage.addListener(m => {
    if (!ended) { try { handler(m); } catch { stop('offline'); } }
  });
  return port;
}
async function connect(r) {
  if (pendingAccount || row || ended || r.server !== server || !tabId || !doc || !nonce) return;
  row = r;
  render('connecting', T('연결하는 중', 'Connecting'), keep);
  joined = setTimeout(() => stop('offline'), 20000);
  if (profile.saved() !== server || !await profile.allowed(server)) return stop('offline');
  const name = crypto.randomUUID();
  const [x] = await chrome.scripting.executeScript({ target: { tabId, documentIds: [doc] },
    world: 'ISOLATED', func: installGeminiTab, args: [name, nonce] });
  if (x?.result === 'login' || x?.result === 'unavailable') return stop(x.result);
  if (ended || x?.result !== 'ok' || x.frameId !== 0) return stop('offline');
  target = listen(chrome.tabs.connect(tabId, { documentId: doc, name }), fromTarget);
}
async function bind() {
  const name = crypto.randomUUID();
  const [x] = await chrome.scripting.executeScript({target:{tabId:row.tabId,documentIds:[row.doc]},
    world:'ISOLATED',func:geminiBridge,args:[server,hub ? null : row.conv,name,!!hub && auto.checked]});
  if (ended || !x?.result || x.frameId !== 0 || profile.saved() !== server) return stop('offline');
  const port = chrome.tabs.connect(row.tabId,{documentId:row.doc,name});
  acc = port;
  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    if (acc !== port || ended) return;
    if (!hub || task) return stop('offline');
    acc = null;
    clearInterval(timer);
    clearTimeout(joined);
    void restore().catch(()=>stop('offline'));
  });
  port.onMessage.addListener(m => {
    if (acc === port && !ended) { try { fromAcc(m); } catch { stop('offline'); } }
  });
}
async function restore() {
  if (reconnecting) return stop('offline');
  reconnecting = true;
  render('connecting',T('ACC 탭을 다시 찾고 있습니다','Looking for the ACC tab again'),accountKeep);
  for (let i=0; i<20 && !ended; ++i) {
    await new Promise(resolve=>setTimeout(resolve,1250));
    const [host] = await profile.find(server,'workspace');
    if (!host || ended) continue;
    row = host;
    reconnecting = false;
    joined = setTimeout(()=>stop('offline'),20000);
    return bind();
  }
  stop('offline');
}
$('account').onclick = async () => {
  if (!hostRow || row || ended || pendingAccount || !tabId || !doc || !nonce) return;
  pendingAccount = true;
  try {
    // Optional site access is requested only on this click.
    let expected = '';
    if (intent === 'restore') {
      const binding = (await chrome.storage.local.get(rememberKey))[rememberKey];
      if (!binding?.fingerprint || binding.server !== server || !await chrome.permissions.contains(geminiGrant)) return stop('offline');
      expected = binding.fingerprint;
      auto.checked = binding.autoApprove === true;
    } else if (!await chrome.permissions.request(geminiGrant)) return;
    row = hostRow;
    render('connecting',T('Google 계정 확인 중','Verifying the Google account'),accountKeep);
    hub = await createGeminiWorkspace(server,tabId,doc,nonce,expected);
    joined = setTimeout(()=>stop('offline'),20000);
    await bind();
  } catch (err) { stop(err.message === 'identity' ? 'identity' : 'offline'); }
  finally { pendingAccount = false; }
};
// The checkbox never grants permission in a conversation-specific link.
// Only this extension window can change the account controller's setting.
function updateApproval() {
  if (!hub || !acc || ended || changing || !supported) return;
  changing = auto.disabled = true;
  $('forgetThreads').disabled = true;
  if (!auto.checked) {
    ++approvalRevision;
    hub.remember($('restoreAccount').checked,false).catch(()=>stop('offline'));
  }
  try { acc.postMessage({type:'setAutoApprove',enabled:auto.checked}); }
  catch { stop('offline'); }
}
auto.onchange = updateApproval;
$('forgetThreads').onclick = async () => {
  if (!hub || task || ended || !confirm(T('이 프로필과 계정의 대화 연결만 지웁니다. 실제 대화는 남습니다. 계속할까요?',
    'Remove saved matches for this profile and account? The chats themselves will stay.'))) return;
  $('restoreAccount').checked = false;
  if (auto.checked) { auto.checked = false; updateApproval(); }
  await hub.remember(false);
  await hub.forget();
  $('forgetThreads').textContent = T('대화 연결을 지웠습니다','Saved matches removed');
};
function releaseTarget() {
  if (!hub) return;
  const old = target;
  target = null;
  old?.disconnect();
}
function failTask(code) {
  if (!task || task.finishing || !acc || ended) return;
  task.finishing = true;
  acc.postMessage({type:'failed',id:task.id,code});
}
function fromTarget(m) {
  if (m.type === 'attached') {
    if (!hub && !acc) return void bind().catch(()=>stop('offline'));
    if (hub && task && !task.finishing) target.postMessage({type:'prepare',id:task.id,question:task.question});
    return;
  }
  if (!task || task.finishing || task.id !== m.id || !acc) return;
  if (m.type === 'prepared') acc.postMessage({type:'prepared',id:m.id});
  else if (m.type === 'answer' || m.type === 'failed') {
    const original = task;
    original.finishing = true;
    const deliver = () => { if (!ended && task === original) acc.postMessage(m); };
    if (!hub || m.type !== 'answer') return deliver();
    original.save(m.path).then(deliver,()=>{
      if (!ended && task === original) acc.postMessage({type:'failed',id:m.id,code:'thread'});
    });
  }
}
function prepare() {
  render('sending',T('Gemini 입력란 확인 중','Checking the Gemini input'),hub ? accountKeep : keep);
  if (!hub) return target.postMessage({type:'prepare',id:task.id,question:task.question});
  const current = task, live = () => task === current && !current.finishing && !ended;
  hub.connect(current,live).then(({port,save})=>{
    if (!live()) return port.disconnect();
    target = port;
    current.save = save;
    port.onDisconnect.addListener(()=>{
      void chrome.runtime.lastError;
      if (target === port && live()) failTask('changed');
    });
    port.onMessage.addListener(m=>{
      if (target === port && live()) { try { fromTarget(m); } catch { failTask('uncertain'); } }
    });
  }).catch(err=>{
    if (live()) failTask(['identity','thread','unavailable','offline'].includes(err.message) ? err.message : 'uncertain');
  });
}
function pulse() {
  if (!acc || ended) return;
  try {
    acc.postMessage({type:'pulse',busy:!!task || changing,revision:approvalRevision});
    if (task && !task.finishing) target?.postMessage({type:'pulse'});
  } catch { stop('offline'); }
}
function fromAcc(m) {
  if (m.type === 'occupied') return stop('occupied');
  if (m.type === 'revoked') {
    if (hub) hub.remember(false).catch(()=>{});
    return stop('offline');
  }
  if (m.type === 'autoApprove' && hub && changing) {
    if (m.enabled !== auto.checked) return stop('offline');
    changing = auto.disabled = $('forgetThreads').disabled = false;
    hub.remember($('restoreAccount').checked,auto.checked).catch(()=>stop('offline'));
    pulse();
    return;
  }
  if (m.type === 'ready') {
    clearTimeout(joined);
    if (hub) {
      changing = false;
      supported = typeof m.autoApprove === 'boolean';
      if (supported && m.autoApprove !== auto.checked) return stop('offline');
      auto.checked = m.autoApprove === true;
      $('autoInfo').textContent = supported ? autoInfo :
        T('자동 승인을 사용하려면 ACC 서버를 업데이트하세요.', 'Update the ACC server to use auto-approval.');
      hub.remember($('restoreAccount').checked,auto.checked).catch(()=>stop('offline'));
    }
    render('ready',hub ? T('모든 대화에 연결됐습니다','Connected to all conversations') : T('연결됐습니다','Connected'),
      hub ? accountKeep : T('ACC에서 Gemini Web을 눌러 질문하세요. ','Choose Gemini Web in ACC to ask a question. ')+keep);
    timer = setInterval(pulse,1500);
    pulse();
  } else if (m.type === 'request') {
    if (task) return stop('offline');
    task = m;
    // A delayed poll from before a withdrawal cannot type into Gemini,
    // even if the user has already switched automatic approval back on.
    if (m.agent && !m.review || m.autoApproved && (!hub || !auto.checked || m.agent || m.revision !== approvalRevision))
      return failTask('denied');
    if (m.review) render('review',m.agent ? T('다른 모델이 보낸 질문','Question from another model') : T('다른 ACC 로그인에서 온 질문','Question from another ACC sign-in'),
      T('이 Google 계정으로 보낼 내용을 먼저 확인하세요.','Review the text before sending it with this Google account.'));
    else prepare();
  } else if (m.type === 'state' && task && (m.staleId ? m.staleId === task.id : !task.finishing && m.id !== task.id)) {
    if (!hub) return stop('offline');
    releaseTarget();
    task = null;
    render('ready',T('전송이 중지됐습니다','Request stopped'),check);
  } else if (m.type === 'confirmed' && task?.review && task.id === m.id) {
    task.review = false;
    prepare();
  } else if (m.type === 'verified' && task && task.id === m.id && !task.sent) {
    task.sent = true;
    target.postMessage({type:'send',id:task.id});
    render('working',T('Gemini 답변 기다리는 중','Waiting for Gemini'),hub ? accountKeep : keep);
  } else if (m.type === 'done' && task && task.id === m.id) {
    releaseTarget();
    task = null;
    if (m.code === 'saved') render('saved',T('ACC에 답변을 저장했습니다','Reply saved in ACC'),hub ? accountKeep : keep);
    else if (m.code === 'more') render('more',T('ACC에서 다음 단계 확인','Continue in ACC'),
      T('Gemini Web에서 요청과 결과를 확인하세요.','Review the request and result in Gemini Web.'));
    else render('error',T('질문을 마치지 못했습니다','Question incomplete'),errors[m.code] || check);
  }
}
$('approve').onclick = () => {
  if (!task?.review || $('check').hidden) return;
  render('approving', T('전송 확인 중', 'Confirming request'), keep);
  acc.postMessage({ type: 'confirm', id: task.id });
};
$('deny').onclick = () => {
  if (!task?.review || $('check').hidden) return;
  task.finishing = true;
  render('declining', T('거절하는 중', 'Declining'), '');
  acc.postMessage({ type: 'failed', id: task.id, code: 'denied' });
};
$('end').onclick = () => {
  if (hub) hub.remember(false).catch(()=>{});
  stop();
};
$('dismiss').onclick = async () => {
  if (hub && !ended) {
    const forget = hub.remember(false);
    stop();
    await forget.catch(()=>{});
  }
  window.close();
};
$('retry').onclick = find;
$('ordinary').onclick = async () => {
  if (row || ended) return;
  try {
    const name = await chrome.runtime.sendMessage({ type: 'ordinary', tabId, doc, nonce });
    if (name && !row && !ended) return location.replace('panel.html#' + [tabId, doc, name].join('/'));
  } catch {}
  stop('offline');
};
addEventListener('acc-address', () => { if (!row) find(); else if (profile.saved() !== server) stop('offline'); });
addEventListener('pagehide', () => stop(), { once: true });
if (tabId && globalThis.chrome?.permissions) {
  chrome.permissions.onRemoved.addListener(() => {
    if (hub) chrome.permissions.contains(geminiGrant).then(ok=>{ if (!ok) stop('offline'); });
    if (server) profile.allowed(server).then(ok => { if (!ok) stop('offline'); });
  });
  find();
} else choose([]);
