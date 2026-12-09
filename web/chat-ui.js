'use strict';
const themeKey = 'agentchat.theme';
function applySavedTheme() {
  let choice = '';
  try { choice = localStorage.getItem(themeKey); } catch {}
  setChatTheme(choice);
}
function setChatTheme(choice) {
  const theme = choice === 'light' || choice === 'dark' ? choice : '';
  if (theme) document.documentElement.dataset.theme = theme;
  else delete document.documentElement.dataset.theme;
  const select = document.getElementById('themeSel');
  if (select) select.value = theme;
}
applySavedTheme();

const expandedChildGroups = new Set();

function childSessionList(conversation) {
  const group = document.createElement('details');
  group.className = 'child-sessions';
  group.open = expandedChildGroups.has(conversation.root);
  group.ontoggle = () => {
    if (!group.isConnected) return;
    if (group.open) expandedChildGroups.add(conversation.root);
    else expandedChildGroups.delete(conversation.root);
  };
  const summary = document.createElement('summary');
  summary.textContent = T('보조 세션 ({0}', conversation.childSessions.length) + ')';
  group.append(summary);
  const tree = document.createElement('ul'), branches = new Map();
  for (const session of conversation.childSessions) {
    const row = document.createElement('li'), button = document.createElement('button');
    button.type = 'button';
    button.textContent = session.name;
    button.title = T('{0} · 작업 로그 열기', session.name);
    button.onclick = () => showChildLog(conversation, session);
    row.append(button);
    branches.set(session.id, row);
  }
  for (const session of conversation.childSessions) {
    const parent = branches.get(session.parent);
    let list = tree;
    if (parent) {
      list = parent.querySelector(':scope > ul') || document.createElement('ul');
      if (!list.parentNode) parent.append(list);
    }
    list.append(branches.get(session.id));
  }
  group.append(tree);
  return group;
}

function showChildLog(conversation, session) {
  const dialog = document.createElement('dialog');
  dialog.className = 'child-log';
  dialog.setAttribute('aria-label', T('{0} 작업 로그', session.name));
  const header = document.createElement('header'), heading = document.createElement('strong');
  heading.textContent = T('{0} · 작업 로그', session.name);
  const close = document.createElement('button');
  close.type = 'button'; close.textContent = T('닫기');
  header.append(heading, close);
  const parent = document.createElement('div');
  parent.className = 'child-log-parent';
  parent.textContent = conversation.name;
  const entries = document.createElement('ol'), footer = document.createElement('footer');
  const status = document.createElement('span'), more = document.createElement('button');
  status.setAttribute('role', 'status');
  more.type = 'button'; more.textContent = T('새로고침');
  footer.append(status, more); dialog.append(header, parent, entries, footer);
  document.body.append(dialog);
  dialog.showModal();

  let cursor = 0, loading = false, hasMore = false, timer;
  const controller = new AbortController();
  function dismiss() {
    clearTimeout(timer);
    controller.abort();
    dialog.close();
    dialog.remove();
  }
  close.onclick = dismiss;
  dialog.oncancel = event => { event.preventDefault(); dismiss(); };
  async function load() {
    if (loading || !dialog.open) return;
    clearTimeout(timer);
    loading = true; more.disabled = true;
    try {
      const params = new URLSearchParams({root: conversation.root, session: session.id, cursor: String(cursor)});
      const response = await fetch('/api/child-session-log?' + params, {signal: controller.signal, cache: 'no-store'});
      if (!response.ok) throw new Error();
      const page = await response.json();
      if (!dialog.open) return;
      for (const event of page.events) {
        const row = document.createElement('li'), label = document.createElement('b');
        label.textContent = event.title;
        if (event.time) {
          const time = document.createElement('time');
          time.dateTime = event.time; time.textContent = new Date(event.time).toLocaleTimeString(I18N.locale);
          row.append(time);
        }
        row.append(label);
        if (event.detail) {
          const body = document.createElement('pre'); body.textContent = event.detail; row.append(body);
        }
        entries.append(row);
      }
      cursor = page.cursor; hasMore = page.more;
      status.textContent = entries.children.length ? T('작업 기록 {0}건', entries.children.length) : T('표시할 작업 기록이 없습니다.');
      more.textContent = hasMore ? T('다음 기록 보기') : T('새로고침');
      if (!hasMore) timer = setTimeout(load, 5000);
    } catch {
      if (dialog.open) { status.textContent = T('작업 기록을 불러오지 못했습니다.'); more.textContent = T('다시 시도'); }
    } finally { loading = false; more.disabled = false; }
  }
  more.onclick = load;
  load();
}
document.addEventListener('DOMContentLoaded', applySavedTheme);
window.addEventListener('pageshow', applySavedTheme);
window.addEventListener('storage', event => {
  if (!event.key || event.key === themeKey) applySavedTheme();
});
document.addEventListener('change', event => {
  if (event.target.id !== 'themeSel') return;
  const choice = event.target.value;
  try { localStorage.setItem(themeKey, choice); } catch {}
  setChatTheme(choice);
});

function esc(s){return String(s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]))}
// Markdown, enough of it for answers to read well: headings, lists, tables, quotes, code, bold and links. The text is escaped before anything else.
function mdInline(t){t=esc(t);t=t.replace(/`([^`\n]+)`/g,'<code>$1</code>');t=t.replace(/\*\*([^*\n]+)\*\*/g,'<b>$1</b>');t=t.replace(/\[([^\]\n]+)\]\((https?:[^)\s]+)\)/g,'<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');t=t.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g,'<span class="lk" title="$2">$1</span>');return t}
function md(s){
  const L=String(s==null?'':s).replace(/\r/g,'').split('\n'),out=[];let i=0;
  const isRow=l=>/^\s*\|.*\|\s*$/.test(l),cells=l=>l.trim().replace(/^\||\|$/g,'').split('|').map(c=>c.trim());
  const isHr=l=>/^\s*([-*_])\s*\1\s*\1[-*_\s]*$/.test(l),LI=/^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
  const blockStart=l=>/^\s*(```|#{1,6}\s|>)/.test(l)||LI.test(l)||isRow(l)||isHr(l);
  while(i<L.length){const l=L[i];let m;
    if(/^\s*```/.test(l)){const buf=[];i++;while(i<L.length&&!/^\s*```/.test(L[i]))buf.push(L[i++]);i++;out.push(T('<div class="pre"><button class="cpy" data-copycode title="이 코드를 복사합니다">복사</button><pre>{0}', esc(buf.join('\n')))+'</pre></div>');continue}
    if(/^\s*$/.test(l)){i++;continue}
    if((m=/^\s*(#{1,6})\s+(.*)$/.exec(l))){out.push('<div class="h h'+m[1].length+'">'+mdInline(m[2].replace(/\s+#+\s*$/,''))+'</div>');i++;continue}
    if(isHr(l)){out.push('<hr>');i++;continue}
    if(isRow(l)&&i+1<L.length&&/^\s*\|?\s*:?-+\s*:?\s*(\||$)/.test(L[i+1])){const head=cells(l);i+=2;const rows=[];while(i<L.length&&isRow(L[i]))rows.push(cells(L[i++]));
      out.push('<div class="tw"><table><tr>'+head.map(c=>'<th>'+mdInline(c)+'</th>').join('')+'</tr>'+rows.map(r=>'<tr>'+r.map(c=>'<td>'+mdInline(c)+'</td>').join('')+'</tr>').join('')+'</table></div>');continue}
    if(LI.test(l)){
      while(i<L.length){const k=LI.exec(L[i]);if(!k||isHr(L[i]))break;let txt=k[3];i++;
        while(i<L.length&&/^\s+\S/.test(L[i])&&!blockStart(L[i]))txt+='\n'+L[i++].trim();
        const box=/^\[([ xX])\]\s+/.exec(txt);if(box)txt=txt.slice(box[0].length);
        out.push('<div class="li" style="margin-left:'+Math.min(6,Math.floor(k[1].replace(/\t/g,'  ').length/2))*14+'px"><span class="b">'+(box?(box[1]===' '?'☐':'☑'):/\d/.test(k[2])?esc(k[2]):'•')+'</span><span class="x">'+txt.split('\n').map(mdInline).join('<br>')+'</span></div>')}
      continue}
    if(/^\s*>/.test(l)){const buf=[];while(i<L.length&&/^\s*>/.test(L[i]))buf.push(L[i++].replace(/^\s*>\s?/,''));out.push('<blockquote>'+buf.map(mdInline).join('<br>')+'</blockquote>');continue}
    const buf=[l];i++;while(i<L.length&&!/^\s*$/.test(L[i])&&!blockStart(L[i]))buf.push(L[i++]);
    out.push('<p>'+buf.map(mdInline).join('<br>')+'</p>')}
  return out.join('')}

function copyText(t){t=String(t||'');const old=()=>{const a=document.createElement('textarea');a.value=t;a.style.cssText='position:fixed;left:-9999px;top:0';document.body.appendChild(a);a.select();let ok=false;try{ok=document.execCommand('copy')}catch(e){}a.remove();return ok}; // plain http from another device has no clipboard API
  return navigator.clipboard&&window.isSecureContext?navigator.clipboard.writeText(t).then(()=>true,old):Promise.resolve(old())}

document.addEventListener('click', ev => {
  const k=ev.target.closest('button[data-copycode]');if(k){const pre=k.parentElement.querySelector('pre');copyText(pre?pre.textContent:'').then(ok=>{k.textContent=ok?T('복사됨'):T('실패');setTimeout(()=>{k.textContent=T('복사')},1200)})}
});
