'use strict';
// This document is compiled into the executable. Chat pages live in a separate
// control with web messaging and host objects disabled.
const el = id => document.getElementById(id);
const send = (action, fields = {}) => window.chrome?.webview?.postMessage({ action, ...fields });
const ports = { attach: 47862, own: 47863 };
let mode = 'attach';
const lang = window.I18N.lang;
const text = (id, value) => { el(id).textContent = value; };
function select(value) {
  mode = value;
  const own = mode === 'own';
  el('attach').setAttribute('aria-pressed', String(!own));
  el('own').setAttribute('aria-pressed', String(own));
  el('port').value = ports[mode];
  el('lanRow').hidden = !own;
  el('accountRow').hidden = !own;
  el('accountHint').hidden = !own || !el('account').checked;
  text('go', own ? T('시작하기') : T('연결하기'));
  text('hint', !own ? T('브라우저 주소에서 컴퓨터 이름 뒤에 표시된 포트 번호를 입력하세요.') :
    el('lan').checked ? T('다른 기기는 접속 비밀번호가 필요합니다. 신뢰하는 네트워크에서만 허용하세요.') :
      T('이 PC에서만 접속할 수 있습니다. 창을 닫으면 서버는 트레이에서 계속 실행됩니다.'));
}
function show(s) {
  if (s.reset) {
    if (s.port) ports[s.own ? 'own' : 'attach'] = s.port;
    el('auto').checked = !!s.auto;
    el('lan').checked = !!s.lan;
    el('account').checked = !!s.sessions;
    if (s.draft && !s.connected) {
      const d = s.draft;
      ports.attach = d.attachPort;
      ports.own = d.ownPort;
      el('auto').checked = d.auto;
      el('lan').checked = d.lan;
      el('account').checked = d.sessions;
    }
    select((s.draft?.own ?? s.own) ? 'own' : 'attach');
  }
  document.body.classList.toggle('strip', !s.panel);
  for (const id of ['nav','status','browserBtn','settingsBtn']) el(id).hidden = s.panel;
  for (const id of ['panel','foot','langBtn']) el(id).hidden = !s.panel;
  el('connection').hidden = !!s.connected;
  el('connected').hidden = !s.connected;
  text('langBtn', lang === 'en' ? 'KO' : 'English');
  text('title', s.connected ? T('데스크톱 설정') : T('작업 공간 열기'));
  text('intro', s.connected ? T('현재 작업 공간의 연결 상태와 시작 옵션을 확인하세요.') :
    T('이 PC에서 사용할 ACC Studio 서버를 선택하세요.'));
  text('kind', s.own ? (s.sessions ? T('전용 서버 · CLI 세션 포함') : T('전용 서버')) : T('기존 서버'));
  text('endpoint', '127.0.0.1:' + s.port);
  text('engine', s.version || '—');
  text('explain', s.detached ? T('서버는 실행 중이지만 자동 복구가 중단됐습니다. 작업이 끝나면 전용 서버를 중지한 뒤 다시 시작하세요.') :
    s.own ? T('서버를 중지하면 열린 터미널과 브라우저 탭이 닫힙니다. 작업이 진행 중이면 중지하지 않습니다.') :
    T('연결을 끊거나 프로그램을 종료해도 기존 서버와 진행 중인 작업은 유지됩니다.'));
  text('disconnect', s.own ? T('전용 서버 중지') : T('연결 끊기'));
  text('statusText', s.offline ? T('다시 연결하는 중…') : s.detached ? T('자동 복구 중단') :
    (s.own ? T('전용 서버') : T('기존 서버')) + '  ·  ' + (s.version || ''));
  el('status').classList.toggle('wait', !!s.offline || !!s.detached);
  el('backBtn').disabled = !s.back;
  el('forwardBtn').disabled = !s.forward;

  for (const i of document.querySelectorAll('main input, main button, #langBtn')) i.disabled = !!s.pending;
  el('message').hidden = !s.message;
  el('message').className = s.pending ? 'pending' : '';
  text('message', s.message || '');
}
window.chrome?.webview?.addEventListener('message', event => show(event.data));
window.showDesktop = show;
for (const id of ['attach','own']) el(id).onclick = () => { select(id); el('message').hidden = true; };
el('port').oninput = () => { ports[mode] = el('port').value; };
el('lan').onchange = () => select(mode);
el('account').onchange = () => select(mode);
el('startup').onclick = () => {
  el('message').hidden = false;
  text('message', T('Windows 키와 R을 누르고 shell:startup을 여세요. 시작프로그램 폴더에 ACC Studio의 바로 가기를 복사하면 로그인 시 실행됩니다. 해제하려면 그 바로 가기만 삭제하세요.'));
};
el('langBtn').onclick = () => {
  ports[mode] = el('port').value;
  send('langBtn', { draft: { attachPort: String(ports.attach), ownPort: String(ports.own), own: mode === 'own',
    lan: el('lan').checked, sessions: el('account').checked, auto: el('auto').checked } });
};
for (const id of ['backBtn','forwardBtn','refreshBtn','settingsBtn','browserBtn','resume','exit','disconnect'])
  el(id).onclick = () => send(id);
el('connection').onsubmit = event => {
  event.preventDefault();
  const port = Number(el('port').value);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    el('message').hidden = false;
    text('message', T('포트는 1024부터 65535까지 입력하세요.'));
    return;
  }
  send('connect', { own: mode === 'own', port, lan: mode === 'own' && el('lan').checked,
    sessions: mode === 'own' && el('account').checked, auto: el('auto').checked });
};
show({ panel: true, reset: true, port: 47862, auto: true });
