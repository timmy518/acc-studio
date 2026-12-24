'use strict';

// Runs only inside the selected ACC document. Neither the connection secret
// nor a login leaves its isolated world, including on disconnect.
function geminiBridge(server, conv, name) {
  const valid = () => window === top && location.origin === server &&
    ['/', '/index.html'].includes(location.pathname) && document.documentElement.dataset.accChrome === 'v1' &&
    document.documentElement.dataset.accGemini === conv;
  if (!valid()) return false;
  let port, link, key, closed = false, polling = false;
  const joinTimer = setTimeout(close, 10000);
  const watch = new MutationObserver(() => { if (!valid()) close(); });
  watch.observe(document.documentElement, { attributes: true, attributeFilter: ['data-acc-gemini','data-acc-chrome'] });
  chrome.runtime.onConnect.addListener(join);
  addEventListener('pagehide', close);

  async function post(op, fields = {}) {
    const res = await fetch('/api/gemini-web', {
      method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
      headers: { 'X-Agent-Chat': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ op, conv, link, key, ...fields }), keepalive: op === 'close',
      signal: AbortSignal.timeout(15000)
    });
    const result = await res.json();
    if (!res.ok || !result.ok) throw Error(result.code || 'offline');
    return result;
  }
  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(joinTimer);
    watch.disconnect();
    removeEventListener('pagehide', close);
    chrome.runtime.onConnect.removeListener(join);
    if (link) post('close').catch(() => {});
    port?.disconnect();
  }
  async function receive(msg) {
    if (closed || !valid()) return close();
    try {
      if (!link || !key) return;
      const id = msg.id;
      if (msg.type === 'pulse' && !polling) {
        polling = true;
        const r = await post('poll');
        polling = false;
        if (closed || !valid()) return close();
        if (r.question) port.postMessage({ type: 'request', id: r.id, question: r.question, review: r.review });
        else port.postMessage({ type: 'state', id: r.id });
      } else if (msg.type === 'confirm') {
        const r = await post('confirm', { id, confirm: true });
        if (closed || !valid() || r.id !== id || !r.confirmed) return close();
        port.postMessage({ type: 'confirmed', id });
      } else if (msg.type === 'prepared') {
        const r = await post('verify', { id });
        if (closed || !valid() || r.id !== id || !r.verified) return close();
        port.postMessage({ type: 'verified', id });
      } else if (msg.type === 'answer' || msg.type === 'failed') {
        const answer = msg.type === 'answer';
        await post(answer ? 'answer' : 'fail', answer ? { id, answer: msg.answer } : { id, code: msg.code });
        if (!closed && valid()) port.postMessage({ type: 'done', id, code: answer ? 'saved' : msg.code });
      }
    } catch { close(); }
  }
  async function join(p) {
    if (p.name !== name || p.sender?.id !== chrome.runtime.id || port || closed) return;
    port = p;
    clearTimeout(joinTimer);
    chrome.runtime.onConnect.removeListener(join);
    p.onDisconnect.addListener(close);
    p.onMessage.addListener(receive);
    try {
      const result = await post('open');
      link = result.link; key = result.key;
      if (!link || !key) return close();
      if (closed) { post('close').catch(() => {}); return; }
      if (!valid()) return close();
      port.postMessage({ type: 'ready' });
    } catch (e) {
      if (!closed && e.message === 'occupied') port.postMessage({ type: 'occupied' });
      close();
    }
  }
  return true;
}

const ko = (globalThis.chrome?.i18n?.getUILanguage?.() || navigator.language).startsWith('ko');
const T = (k, e) => ko ? k : e;
const $ = id => document.getElementById(id);
const [tab, doc, nonce] = location.hash.slice(1).split('/');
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
  'ACC의 이 로그인에서 보낸 질문은 바로 전송됩니다. 다른 로그인에서 온 질문은 이 창에서 확인합니다. 선택한 Gemini 대화에는 기존 대화 맥락과 Google 계정 설정이 적용됩니다.',
  'Questions from this ACC sign-in go directly to Gemini. Other sign-ins need your approval here. The selected Gemini chat uses its existing context and Google account settings.');
const keep = T('이 창과 두 탭을 열어 두세요. 최대 1시간 동안 연결됩니다.','Keep this window and both tabs open. The connection lasts up to one hour.');
const check = T('Gemini 탭에서 전송 여부를 확인하세요. 자동으로 다시 보내지 않습니다.','Check the Gemini tab before sending again. Nothing is retried automatically.');
const errors = {
  login: T('이 탭에서 Gemini에 로그인한 뒤 확장 아이콘을 다시 누르세요.', 'Sign in to Gemini in this tab and click the extension icon again.'),
  draft: T('Gemini의 기존 초안이나 첨부파일을 정리한 뒤 다시 보내세요.', 'Clear the draft or attachments in Gemini before trying again.'),
  denied: T('질문을 거절했습니다. Gemini에 보내지 않았습니다.', 'Question declined. Nothing was sent to Gemini.'),
  unavailable: T('Gemini 로그인과 입력란을 확인하세요. 입력 내용이 남아 있을 수 있습니다.', 'Check your Gemini sign-in and input box. A draft may remain.'),
  long: T('답변이 너무 깁니다. 필요한 부분을 직접 복사하세요.', 'The reply is too long. Copy the relevant section manually.'),
  occupied: T('이 대화가 이미 연결되어 있거나 연결 수가 가득 찼습니다.', 'This chat is already connected or all slots are in use.'),
  offline: T('ACC 로그인과 선택한 두 탭을 확인하고 Gemini에서 확장 아이콘을 다시 누르세요.', 'Check your ACC sign-in and both tabs, then click the extension on Gemini again.')
};
let server, row, acc, target, timer, task, ended = false, joined = false, search = 0;
function render(state, title, text) {
  document.body.dataset.state = state;
  $('status').textContent = title;
  $('description').textContent = text;
  $('choices').replaceChildren();
  $('check').hidden = state !== 'review';
  $('question').textContent = state === 'review' ? task.question : '';
  $('retry').hidden = state !== 'missing' && state !== 'choose';
  $('ordinary').hidden = !!row || ended;
  $('destination').hidden = !server;
  $('server').textContent = server || '';
  $('conversation').textContent = row && label(row) || '';
  $('end').hidden = !row || ended;
  $('dismiss').textContent = !ended && row ? T('닫고 연결 끊기', 'Close and disconnect') : T('닫기', 'Close');
}
function label(r) {
  return (r.title || T('대화', 'Conversation')).slice(0,100) + ' · ' + r.conv.slice(0,8);
}
function choose(rows) {
  if (!rows.length) return render('missing', T('열린 ACC 대화가 없습니다', 'No open ACC conversation'),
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
  if (!ended && !row && n === search) choose(rows);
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
  if (row || ended || r.server !== server || !tabId || !doc || !nonce) return;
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
  const [x] = await chrome.scripting.executeScript({ target: { tabId: row.tabId, documentIds: [row.doc] },
    world: 'ISOLATED', func: geminiBridge, args: [server, row.conv, name] });
  if (ended || !x?.result || x.frameId !== 0 || profile.saved() !== server) return stop('offline');
  acc = listen(chrome.tabs.connect(row.tabId, { documentId: row.doc, name }), fromAcc);
}
function fromTarget(m) {
  if (m.type === 'attached' && !acc) return void bind().catch(() => stop('offline'));
  if (!task || task.id !== m.id || !acc) return;
  if (m.type === 'prepared') acc.postMessage({ type: 'prepared', id: m.id });
  else if (m.type === 'answer' || m.type === 'failed') {
    task.finishing = true;
    acc.postMessage(m);
  }
}
function prepare() {
  render('sending', T('Gemini 입력란 확인 중', 'Checking the Gemini input'), keep);
  target.postMessage({ type: 'prepare', id: task.id, question: task.question });
}
function pulse() {
  try {
    acc.postMessage({ type: 'pulse' });
    if (task) target.postMessage({ type: 'pulse' });
  } catch { stop('offline'); }
}
function fromAcc(m) {
  if (m.type === 'occupied') return stop('occupied');
  if (m.type === 'ready') {
    clearTimeout(joined);
    render('ready', T('연결됐습니다', 'Connected'), T('ACC에서 Gemini Web을 눌러 질문하세요. ', 'Choose Gemini Web in ACC to ask a question. ') + keep);
    timer = setInterval(pulse, 1500);
    pulse();
  } else if (m.type === 'request') {
    if (task) return stop('offline');
    task = m;
    if (m.review) render('review', T('다른 ACC 로그인에서 온 질문', 'Question from another ACC sign-in'),
      T('이 Google 계정으로 보낼 내용을 먼저 확인하세요.', 'Review the text before sending it with this Google account.'));
    else prepare();
  } else if (m.type === 'state' && task && !task.finishing && m.id !== task.id) {
    stop('offline');
  } else if (m.type === 'confirmed' && task?.review && task.id === m.id) {
    task.review = false;
    prepare();
  } else if (m.type === 'verified' && task && task.id === m.id && !task.sent) {
    task.sent = true;
    target.postMessage({ type: 'send', id: task.id });
    render('working', T('Gemini 답변 기다리는 중', 'Waiting for Gemini'), keep);
  } else if (m.type === 'done' && task && task.id === m.id) {
    task = null;
    if (m.code === 'saved') render('saved', T('ACC에 답변을 저장했습니다', 'Reply saved in ACC'), keep);
    else render('error', T('질문을 마치지 못했습니다', 'Question incomplete'), errors[m.code] || check);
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
$('end').onclick = () => stop();
$('dismiss').onclick = () => window.close();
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
    if (server) profile.allowed(server).then(ok => { if (!ok) stop('offline'); });
  });
  find();
} else choose([]);
