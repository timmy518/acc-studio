'use strict';

// Separate from setAgent/sendBatch. The only outbound text comes from this
// dialog and an explicit send. Keep drafts in this page, never in a URL.
(() => {
  const el = id => document.getElementById(id);
  const dialog = el('gwDialog');
  if (!dialog || !el('agGeminiWeb')) return;
  const question = el('gwQuestion'), reply = el('gwReply'), drafts = new Map();
  question.placeholder = T('이 칸에 쓴 질문만 Gemini에 보냅니다');
  const messages = {
    waiting: T('전송 대기'),
    review: T('Chrome 확인 대기'),
    received: T('입력란 확인 중'),
    working: T('답변 기다리는 중'),
    ready: T('전송 가능'),
    checking: T('연결 확인 중'),
    offline: T('연결 안 됨'),
    blocked: T('원격 연결 꺼짐'),
    error: T('연결 확인 실패')
  };
  const unsure = T('Gemini에서 전송 여부를 확인하세요. 자동으로 다시 보내지 않습니다.');
  const errorText = {
    draft: T('Gemini에 초안이나 첨부파일이 있습니다. 직접 정리한 뒤 다시 보내세요.'),
    denied: T('Chrome에서 거절해 질문을 보내지 않았습니다.'),
    unavailable: T('Gemini의 로그인, 입력란과 보내기 버튼을 확인하세요. 입력 내용이 남아 있을 수 있습니다.'),
    long: T('답변이 너무 깁니다. 필요한 부분을 직접 복사해 기록하세요.'),
    duplicate: T('이미 처리했거나 다른 질문을 처리 중입니다. 대화 기록을 확인하세요.'),
    conversation: T('이 대화를 찾지 못했습니다. 대화 목록에서 다시 선택하세요.'),
    missing: T('확장 프로그램을 찾지 못했습니다. ACC 설치 파일을 확인하세요.'),
    write: T('대화에 저장하지 못했습니다. Gemini 답변을 따로 복사해 두세요.'),
    invalid: T('질문은 32,000자, 답변은 160,000자 이내로 입력하세요.'),
    login: T('ACC에 다시 로그인하세요.'),
    blocked: T('서버 PC의 설정에서 원격 브라우저 제어 허용 여부를 확인하세요. 직접 복사는 연결 없이 쓸 수 있습니다.')
  };
  let session;
  const current = s => s && s === session && dialog.open && state.sel?.root === s.conv;
  function notice(text) {
    el('gwNotice').textContent = text || '';
    el('gwNotice').hidden = !text;
  }
  function buttons(s) {
    const busy = !!(s.saving || s.pending || s.sending);
    question.readOnly = busy;
    reply.readOnly = busy;
    el('gwDraft').hidden = busy || !!question.value || !el('text')?.value.trim();
    el('gwSend').disabled = busy || s.info.state !== 'ready' || !question.value.trim() || !!reply.value.trim();
    el('gwSave').disabled = busy || !question.value.trim() || !reply.value.trim();
    el('gwCopy').disabled = !question.value.trim();
    const canStop = s.info.link && !s.sending && !s.saving && (s.info.mine || s.pending === s.info.id && !!s.pending);
    el('gwDisconnect').hidden = !canStop;
    el('gwDisconnect').textContent = s.info.id ? T('중지하고 연결 끊기') : T('연결 끊기');
    el('gwDownload').disabled = s.info.state === 'blocked' || s.downloading;
  }
  function draw(s, data) {
    if (!current(s)) return;
    const status = data.state;
    s.info = data;
    dialog.dataset.link = status;
    el('gwStatus').textContent = messages[status] || messages.error;
    const connected = !!data.link;
    if (connected !== s.connected && status !== 'checking') {
      el('gwSetup').open = !connected;
      s.connected = connected;
    }
    el('gwHelp').textContent = status === 'blocked' ? errorText.blocked :
      status === 'review' ? T('연결한 Chrome 확장 창에서 질문을 확인하고 허용하세요.') :
      status === 'ready' ? T('지정한 Gemini 탭으로 전송합니다. 확장 창과 두 탭을 계속 열어 두세요.') :
      status === 'error' ? T('ACC 연결을 확인하세요. 아래에서 질문과 답변을 직접 복사할 수 있습니다.') :
      connected ? T('연결을 끊어도 이미 전송된 질문은 Gemini에서 계속 처리될 수 있습니다.') :
      T('Chrome에서 이 대화를 Gemini 탭에 연결하세요. 연결 없이 직접 복사할 수도 있습니다.');
    buttons(s);
  }
  async function api(s, op, fields = {}) {
    const res = await fetch('/api/gemini-web', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Agent-Chat': '1' },
      credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(20000),
      body: JSON.stringify({ op, conv: s.conv, ...fields })
    });
    if (res.ok && op === 'download') {
      if (!res.headers.get('content-type')?.startsWith('application/zip')) throw Error('missing');
      return res.blob();
    }
    const data = await res.json();
    if (!res.ok || !data.ok) throw Error(data.code || 'offline');
    return data;
  }
  function saved(s) {
    if (!current(s)) return;
    question.value = reply.value = '';
    s.pending = s.manual = null;
    dialog.close();
    drafts.delete(s.conv);
    toast(T('Gemini Web 답변을 이 대화에 기록했습니다.'));
    poll();
  }
  async function refresh(s) {
    if (!current(s) || s.reading || s.sending || s.saving) return;
    const stamp = ++s.stamp;
    s.reading = true;
    try {
      const data = await api(s, 'status');
      if (!current(s) || stamp !== s.stamp) return;
      if (s.pending && s.pending !== data.id) {
        const result = data.last?.id === s.pending ? data.last.code : '';
        if (result === 'saved' || state.entries.some(x => x.geminiWeb?.id === s.pending)) return saved(s);
        s.pending = null;
        notice(errorText[result] || unsure);
      }
      draw(s, data);
    } catch (e) {
      if (!current(s) || stamp !== s.stamp) return;
      if (s.pending) notice(unsure);
      if (e.message === 'blocked') s.pending = null;
      draw(s, { state: e.message === 'blocked' ? 'blocked' : 'error' });
    } finally { s.reading = false; }
  }
  function remember() {
    const s = session;
    if (!s) return;
    clearInterval(s.timer);
    if (question.value || reply.value || s.pending) {
      drafts.set(s.conv, { question: question.value, reply: reply.value, pending: s.pending, manual: s.manual });
    } else drafts.delete(s.conv);
    question.value = reply.value = '';
    session = null;
  }
  function open() {
    const c = state.sel;
    if (!c?.root || c.root === '*') return toast(T('기존 ACC 대화를 먼저 선택한 뒤 Gemini Web을 여세요.'));
    if (dialog.open) return;
    remember();
    const d = drafts.get(c.root) || {};
    question.value = d.question || '';
    reply.value = d.reply || '';
    const s = session = { conv: c.root, stamp: 0, pending: d.pending, manual: d.manual };
    el('gwConversation').textContent = (c.name || c.title || T('대화')) + ' · ' + c.root.slice(0, 8);
    el('gwConversation').title = el('gwConversation').textContent;
    el('gwSetup').open = false;
    el('gwManual').open = !!reply.value;
    notice();
    dialog.showModal();
    draw(s, { state: 'checking' });
    dialog.querySelector('.gw-scroll').scrollTop = 0;
    question.focus({ preventScroll: true });
    refresh(s);
    s.timer = setInterval(() => refresh(s), 2000);
  }
  async function submit(manual) {
    const s = session;
    if (!current(s) || el(manual ? 'gwSave' : 'gwSend').disabled) return;
    const id = manual ? (s.manual ||= crypto.randomUUID()) : crypto.randomUUID();
    ++s.stamp;
    if (manual) s.saving = true;
    else { s.pending = id; s.sending = true; }
    notice();
    buttons(s);
    try {
      const result = await api(s, manual ? 'save' : 'ask', {
        id, question: question.value, ...(manual ? { answer: reply.value } : { link: s.info.link })
      });
      if (!current(s)) {
        if (manual && drafts.get(s.conv)?.manual === id) drafts.delete(s.conv);
        return;
      }
      if (manual) return saved(s);
      draw(s, result);
    } catch (e) {
      if (!current(s)) return;
      if (!manual && errorText[e.message]) s.pending = null;
      notice(errorText[e.message] || (manual ? T('저장 여부를 대화 기록에서 확인하세요.') : unsure));
    } finally {
      s.sending = s.saving = false;
      if (current(s)) { buttons(s); refresh(s); }
    }
  }
  el('agGeminiWeb').onclick = open;
  el('gwClose').onclick = () => dialog.close();
  dialog.addEventListener('close', () => { if (!dialog.open) remember(); });
  dialog.addEventListener('keydown', e => {
    e.stopPropagation();
    if (e.target === question && e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.isComposing && !e.repeat) {
      e.preventDefault(); submit(false);
    }
  });
  window.addEventListener('agentchat:select', () => { if (session && !current(session)) dialog.close(); });
  question.oninput = reply.oninput = () => { if (current(session)) { session.manual = null; buttons(session); } };
  el('gwDraft').onclick = () => {
    if (question.value || question.readOnly) return;
    const value = el('text').value;
    if (value.length > 32000) return notice(errorText.invalid);
    question.value = value;
    question.oninput(); question.focus();
  };
  el('gwCopy').onclick = async () => {
    const s = session, ok = await copyText(question.value);
    if (current(s)) notice(ok ? T('질문을 복사했습니다.') : T('질문을 선택해 직접 복사하세요.'));
  };
  el('gwSend').onclick = () => submit(false);
  el('gwSave').onclick = () => submit(true);
  el('gwDisconnect').onclick = async () => {
    const s = session;
    if (!current(s) || !s.info.link) return;
    const { link, id } = s.info;
    ++s.stamp;
    s.sending = true;
    buttons(s);
    try {
      const data = await api(s, id ? 'cancel' : 'disconnect', { link, id });
      if (!current(s)) return;
      s.pending = null;
      draw(s, data);
      notice(id ? unsure : T('Gemini 탭과의 연결을 끊었습니다.'));
    } catch { if (current(s)) notice(unsure); }
    finally {
      s.sending = false;
      if (current(s)) { buttons(s); refresh(s); }
    }
  };
  el('gwDownload').onclick = async () => {
    const s = session;
    s.downloading = true;
    buttons(s);
    try {
      const blob = await api(s, 'download');
      if (!current(s)) return;
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'ACC-Studio-for-Chrome.zip';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
      notice(T('ZIP 압축을 풀고 chrome://extensions에서 개발자 모드를 켠 뒤 압축 해제된 확장 프로그램을 로드하세요.'));
    } catch (e) { if (current(s)) notice(errorText[e.message] || errorText.missing); }
    finally { s.downloading = false; if (current(s)) buttons(s); }
  };

  // External text is deliberately not HTML, Markdown, links or tool commands.
  function card(e) {
    const g = e.geminiWeb, text = String(e.summary || '');
    const prompt = text.slice(g.start, g.start + g.length);
    const answer = text.slice(g.answer);
    const node = (tag, cls, value) => {
      const n = document.createElement(tag);
      n.className = cls;
      if (value !== undefined) n.textContent = value;
      return n;
    };
    const box = node('div', 'card gw-card');
    box.dataset.ts = e.ts || '';
    const meta = node('div', 'meta');
    const copy = node('button', 'sm', T('답변 복사'));
    copy.onclick = async () => { copy.textContent = await copyText(answer) ? T('복사됨') : T('복사 실패'); };
    const pick = node('button', 'sm', T('이 대화 선택'));
    pick.dataset.pick = e.session_id || '';
    pick.dataset.agent = e.agent || '';
    meta.append(node('span', 'who', '✦ Gemini Web'), node('span', '', kst(e.ts)),
      node('span', 'gw-source', g.manual ? T('직접 기록') : T('Chrome에서 가져옴')), copy, pick);
    const q = node('div', 'gw-text gw-prompt', prompt), a = node('div', 'gw-text gw-answer', answer);
    for (const part of [q, a]) { part.dir = 'auto'; part.dataset.i18n = 'skip'; }
    box.append(meta, q, a);
    return box;
  }
  window.GeminiWeb = { card };
  for (const pending of document.querySelectorAll('#list .gw-pending')) {
    if (pending._gemini) pending.replaceWith(card(pending._gemini));
  }
})();
