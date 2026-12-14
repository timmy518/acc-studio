'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { needsCatalog, MODEL_TOKEN } = require('./model-choices');
const { T } = require('./i18n');
const { byLang, CONTEXT_END, ultraLine } = require('./prompts');

// The model approval routes use the same file check as a send from the page.
function createUploads(UPLOAD_DIR) {
  function saveUpload(name, type, base64) {
    const d = new Date(); const p = n => String(n).padStart(2, '0');
    const day = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
    const dir = path.join(UPLOAD_DIR, day); fs.mkdirSync(dir, { recursive: true });
    const safe = String(name || 'file').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').slice(-80) || 'file';
    const file = path.join(dir, `${Date.now().toString(36)}-${safe}`);
    const buf = Buffer.from(String(base64 || ''), 'base64');
    fs.writeFileSync(file, buf);
    return { path: file.replace(/\\/g, '/'), name: safe, type: String(type || ''), size: buf.length };
  }

  function validAttachment(a) {
    try {
      const root = fs.realpathSync(UPLOAD_DIR);
      const pth = fs.realpathSync(path.resolve(String(a.path || '')));
      const rel = path.relative(root, pth);
      if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel) || !fs.statSync(pth).isFile()) return null;
      return { path: pth.replace(/\\/g, '/'), name: String(a.name || path.basename(pth)), type: String(a.type || '') };
    } catch { return null; }
  }

  return { saveUpload, validAttachment };
}

function createJobRoutes({
  command,
  json, readBody, broadcast, uploads: { saveUpload, validAttachment },
  jobs, queues, nextJobId, enqueue, preemptJob, finishJob,
  conversations: { sessions, skey, cache, refresh, rootOf, membersOf, findConversation, sendBatch, sharedConversationOf },
  messaging: { jobRoot, attachToConversation, lastAgentOf, lastChoiceFor, quoteRecent },
  models: { AGENTS, asAgent, asMode, EFFORT_RE, refreshCodexModels, supportsEffort, defaultsOf },
  folders: { defaultCwd, norm, versions, shouldVersion, registry },
}) {
  function post(action) {
    return async (req, res) => {
      let body;
      try { body = JSON.parse(await readBody(req) || '{}'); }
      catch { return json(res, 400, { error: 'bad json' }); }
      return action(res, body);
    };
  }

  const actions = new Map([
    ['/api/lead-models', post(async res => json(res, 200, await command.menu()))],
    ['/api/upload', upload], ['/api/send', post(send)], ['/api/preempt', post(preempt)],
    ['/api/stop', post(stop)], ['/api/relay', post(relay)], ['/api/fork', post(fork)],
  ]);

  function match(req, url) {
    if (req.method === 'GET' && url.pathname === '/api/job') return status;
    return req.method === 'POST' ? actions.get(url.pathname) || null : null;
  }

  async function upload(req, res) {
    let b;
    try { b = JSON.parse(await readBody(req, 40e6) || '{}'); }
    catch (e) {
      if (e.status === 413) return json(res, 413, { error: T('파일이 너무 큽니다. 25MB 이하만 올릴 수 있습니다.') });
      return json(res, 400, { error: T('업로드 내용을 읽지 못했습니다(25MB 이하만 가능)') });
    }
    if (!b.data) return json(res, 400, { error: T('파일 내용이 없습니다') });
    try { return json(res, 200, saveUpload(b.name, b.type, b.data)); } catch (e) { return json(res, 500, { error: T('저장 실패: {0}', e.message) }); }
  }

  function choices(b) {
    const model = typeof b.model === 'string' && MODEL_TOKEN.test(b.model) ? b.model : '';
    const raw = typeof b.effort === 'string' ? b.effort : '';
    const effort = EFFORT_RE.test(raw) || (raw && supportsEffort(b.agent, model || defaultsOf()[b.agent]?.model, raw)) ? raw : '';
    return { model, effort };
  }

  function lastFolder(sessionId) {
    if (!sessionId) return '';
    refresh();
    const root = rootOf(String(sessionId));
    const members = membersOf(root);
    const conv = findConversation(root);
    if (conv) for (const id of conv.members) members.add(id);
    const seen = new Set();
    for (let i = cache.entries.length - 1; i >= 0; i--) {
      const en = cache.entries[i];
      if (!en.cwd || !members.has(en.session_id) || seen.has(en.cwd)) continue;
      seen.add(en.cwd);
      try { if (fs.statSync(en.cwd).isDirectory()) return en.cwd; }
      catch { /* this folder is gone too */ }
    }
    return '';
  }

  async function send(res, b) {
    const agent = asAgent(b.agent);
    const attachments = Array.isArray(b.attachments) ? b.attachments.map(validAttachment).filter(Boolean).slice(0, 10) : [];
    let text = String(b.text || '').trim();
    if (attachments.length) text += (text ? '\n\n' : '') + byLang('[첨부 파일]', '[Attached files]') + '\n' + attachments.map(a => `- ${a.path}${a.type ? ' (' + a.type + ')' : ''}`).join('\n') + '\n' + byLang(`(위 파일을 읽어 참고하라. ${agent === 'claude' ? '이미지는 Read 도구로 열면 보인다' : agent === 'codex' ? '이미지는 view_image 도구로 볼 수 있다' : '이미지는 이 메시지에 함께 붙어 있다. 보이지 않으면 파일 보기 도구로 열어 보라'}.)`,
      `(Read the files above for reference. ${agent === 'claude' ? 'Images show when you open them with the Read tool' : agent === 'codex' ? 'Images can be seen with the view_image tool' : 'Images come attached to this message; if you cannot see them, open them with a file viewing tool'}.)`);
    let cwd = String(b.cwd || defaultCwd()).trim();
    if (versions && process.env.WORK_VERSION_AREA && norm(cwd) === norm(process.env.WORK_VERSION_AREA)) {
      cwd = defaultCwd();
    }
    const mode = asMode(b.mode);
    if (!text) return json(res, 400, { error: T('내용이 비어 있습니다') });
    if (shouldVersion(cwd)) {
      try { versions.manifest(cwd); } catch (e) { return json(res, 400, { error: e.message }); }
    }
    let movedFrom = '';
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
      // A conversation can outlive the folder a page still names for it (an open page that has not reloaded, or a folder removed since):
      // a message sent into a conversation then goes on in the folder that conversation used last that is still there.
      const alt = lastFolder(b.sessionId);
      if (!alt) return json(res, 400, { error: T`폴더가 없습니다: ${cwd}` });
      movedFrom = cwd; cwd = alt;
    }
    // Lead choices must reach per-model validation intact. Never turn a stale
    // or newly introduced option into a request for the default.
    const verify = b.command == null && needsCatalog(b.effort);
    if (verify && agent === 'codex') await refreshCodexModels();
    const { model, effort } = b.command != null ? { model: b.model ?? '', effort: b.effort ?? '' } : choices(b);
    if (verify && (!effort || !supportsEffort(agent, model || defaultsOf()[agent]?.model, effort))) {
      return json(res, 400, { error: effort === 'persistent' ? T('선택한 모델은 persistent 강도를 지원하지 않습니다.') :
        T('선택한 모델은 이 추론 강도를 지원하지 않습니다.') });
    }
    // Claude Code's multi-agent workflows ("ultracode") are allowed only when the prompt itself carries the keyword.
    const ultracode = agent === 'claude' && b.ultracode === true;
    if (ultracode && !/\bultracode\b/i.test(text)) text = ultraLine() + '\n' + text;
    const job = {
      id: nextJobId(),
      agent,
      text,
      cwd,
      mode,
      model,
      effort,
      attachments,
      resumeId: null,
      fork: false,
      status: 'new',
      createdAt: new Date().toISOString(),
      ultracode
    };
    if (b.command != null) {
      if (b.group || !AGENTS.includes(b.agent)) return json(res, 400, { error: T('지휘 모델을 하나만 선택하세요.') });
      if (typeof model !== 'string' || typeof effort !== 'string') return json(res, 400, { error: T('지휘 모델을 하나만 선택하세요.') });
      try {
        await command.refreshModels(true);
        job.command = command.plan(b.command, job);
      }
      catch (e) { return json(res, 400, { error: e.message }); }
    }
    const batch = /^[\w-]{6,40}$/.test(String(b.group || '')) ? sendBatch(String(b.group)) : null; // one message sent to several models at once
    if (batch) job.sendGroup = batch.id;
    if (b.sessionId) attachToConversation(job, rootOf(String(b.sessionId)), b.direct === true);
    else if (batch) {
      if (batch.conv === undefined) batch.conv = b.resume !== false ? sharedConversationOf(b.groupAgents, cwd) : null; // settled by the batch's first request
      if (batch.conv) attachToConversation(job, batch.conv, false); // this folder's last shared conversation goes on
      else job.group = batch; // a conversation of its own: see linkSession
    }
    else if (b.resume !== false) {
      const prev = sessions.byFolder[skey(agent, cwd)];
      if (prev && prev.session_id) job.resumeId = prev.session_id;
    }
    // Only a newly created conversation takes a project choice from the page.
    if (registry && !b.sessionId && b.project && typeof b.project === 'string') {
      try { if (registry.group(b.project)) job.chosenProject = b.project; }
      catch { /* unknown project: the folder decides */ }
    }
    enqueue(job);
    const preempt = b.interrupt === true && job.status === 'queued' && job.queuedWhy === 'lane' ? preemptJob(job) : null;
    if (movedFrom) broadcast('job.note', { jobId: job.id, note: T`이 대화가 처음 쓰던 폴더가 없어져, 마지막으로 쓴 폴더(${cwd})에서 실행합니다` });
    return json(res, 200, {
      jobId: job.id,
      agent,
      cwd,
      model,
      effort,
      resumeId: job.resumeId,
      fork: job.fork,
      root: job.root || null,
      cross: !!job.crossFrom,
      status: job.status,
      ...(job.status === 'queued' ? { reason: job.queuedWhy } : {}),
      ...(preempt ? { preempt } : {})
    });
  }

  function preempt(res, b) {
    const ids = Array.isArray(b.jobIds) ? b.jobIds.map(String).filter(Boolean) : b.jobId ? [String(b.jobId)] : [];
    if (!ids.length) return json(res, 400, { error: 'jobId required' });
    const results = []; const stopped = []; let firstErr = '';
    for (const id of ids) {
      const r = preemptJob(jobs.get(id));
      results.push({ jobId: id, ...r });
      if (Array.isArray(r.stopped)) stopped.push(...r.stopped);
      if (!r.ok && !firstErr) firstErr = r.error || T('전환 실패');
    }
    return json(res, 200, {
      ok: results.some(x => x.ok),
      stopped: [...new Set(stopped)],
      results,
      error: results.every(x => !x.ok) ? firstErr : (firstErr || undefined)
    });
  }

  function stop(res, b) {
    const job = jobs.get(String(b.jobId || ''));
    if (!job) return json(res, 404, { error: 'no such job' });
    job.stopped = true;
    if (job.command) command.stopChildren(job);
    try { if (job.child) job.child.kill(); } catch (e) { /* ignore */ }
    if (job.status === 'queued') {
      queues[job.agent] = queues[job.agent].filter(j => j !== job);
      finishJob(job, { ok: false, error: T('대기 중 취소') });
    }
    return json(res, 200, { ok: true });
  }

  // The model job tool has its own conversation check in agent-routes.js.
  function status(req, res, url) {
    const j = jobs.get(String(url.searchParams.get('id') || ''));
    if (!j) return json(res, 404, { error: 'no such job' });
    return json(res, 200, {
      id: j.id,
      ...(j.command && { command: j.command }), ...(j.worker && { worker: j.worker }),
      agent: j.agent,
      status: j.status,
      ok: j.ok,
      mode: j.mode,
      root: jobRoot(j) || null,
      error: j.error || null,
      text: j.status === 'done' ? String(j.text_out || '').slice(0, 12000) : String(j.text_out || '').slice(-2000)
    });
  }

  function relay(res, b) {
    // Hand an answer (or just an instruction) from one conversation to another: the receiving conversation gets it as a new turn of its own model.
    const toRoot = rootOf(String(b.toRoot || '')); if (!toRoot) return json(res, 400, { error: 'toRoot required' });
    refresh();
    const conv = findConversation(toRoot); if (!conv) return json(res, 404, { error: T('받을 대화를 찾을 수 없습니다') });
    const fromRoot = b.fromRoot ? rootOf(String(b.fromRoot)) : null;
    const fromConv = fromRoot ? findConversation(fromRoot) : null;
    if (fromRoot && fromRoot === toRoot) return json(res, 400, { error: T('같은 대화로는 보낼 수 없습니다') });
    const text = String(b.text || '').trim();
    let quote = String(b.quote || '').slice(0, 8000);
    if (!quote && fromRoot && Number(b.quoteTurns) > 0) {
      const members = membersOf(fromRoot);
      if (fromConv) for (const id of fromConv.members) members.add(id);
      quote = quoteRecent(members, b.quoteTurns);
    }
    if (!text && !quote) return json(res, 400, { error: T('전달할 내용이 비어 있습니다') });
    const agent = AGENTS.includes(b.agent) ? b.agent : lastAgentOf(toRoot, conv);
    const fromName = fromConv ? (fromConv.name || '') : '';
    const head = quote ? byLang(`--- ${fromName ? `'${fromName}' 대화` : '다른 대화'}에서 전달된 내용 ---`, `--- Forwarded from ${fromName ? `the conversation '${fromName}'` : 'another conversation'} ---`) + `\n${quote}\n${byLang('--- 끝 ---', '--- End ---')}\n${CONTEXT_END}\n` : '';
    const prompt = `${head}` + byLang(`[다른 대화에서 전달됨${fromName ? ': ' + fromName : ''}] ${text || '위 내용을 참고해서 이 대화의 맥락에 맞게 이어서 진행하라.'}`, `[Forwarded from another conversation${fromName ? ': ' + fromName : ''}] ${text || 'Use the content above and carry on in the context of this conversation.'}`);
    const mode = asMode(b.mode);
    const { model, effort } = choices(b);
    const lc = lastChoiceFor(toRoot, agent);
    const job = {
      id: nextJobId(),
      agent,
      text: prompt,
      cwd: conv.cwd && fs.existsSync(conv.cwd) ? conv.cwd : defaultCwd(),
      mode,
      model: model || lc.model,
      effort: effort || lc.effort,
      attachments: [],
      resumeId: null,
      fork: false,
      status: 'new',
      createdAt: new Date().toISOString(),
      relayFrom: fromRoot || 'user',
      kind: 'relay'
    };
    attachToConversation(job, toRoot, false);
    enqueue(job);
    return json(res, 200, { jobId: job.id, agent, toRoot, toName: conv.name || '' });
  }

  function fork(res, b) {
    // Fork a conversation into a new, independent one. Claude: the latest Claude session is forked natively (whole context, unless a cut point is given);
    // otherwise the record up to the cut point is handed to a fresh session of the chosen model.
    const root = rootOf(String(b.root || '')); if (!root) return json(res, 400, { error: 'root required' });
    refresh();
    const conv = findConversation(root); if (!conv) return json(res, 404, { error: T('대화를 찾을 수 없습니다') });
    const members = membersOf(root); for (const m of conv.members) members.add(m);
    const text = String(b.text || '').trim() || '이 대화를 여기서 포크했다. 지금까지의 상태를 한 줄로 확인하고, 이어서 진행할 준비가 됐다고 답해.';
    const agent = AGENTS.includes(b.agent) ? b.agent : asAgent((conv.agents || [])[0]);
    const cwd = String(b.cwd || conv.cwd || defaultCwd());
    if (!fs.existsSync(cwd)) return json(res, 400, { error: T`폴더가 없습니다: ${cwd}` });
    const mode = asMode(b.mode);
    const { model, effort } = choices(b);
    const cutTs = b.uptoTs ? String(b.uptoTs) : null;
    const job = {
      id: nextJobId(),
      agent,
      text,
      cwd,
      mode,
      model,
      effort,
      attachments: [],
      resumeId: null,
      fork: false,
      status: 'new',
      createdAt: new Date().toISOString(),
      forkFrom: root,
      cutTs,
      members,
      kind: 'fork'
    };
    if (agent === 'claude' && conv.latest && conv.latest.claude && !cutTs) { job.resumeId = conv.latest.claude; job.fork = true; }
    const name = String(b.name || '').trim().slice(0, 80) || `${conv.name || '대화'} (포크)`;
    job.forkName = name; job.forkSourceName = conv.name || '';
    enqueue(job);
    return json(res, 200, { jobId: job.id, agent, native: !!job.fork });
  }

  return { match };
}

module.exports = { createJobRoutes, createUploads };
