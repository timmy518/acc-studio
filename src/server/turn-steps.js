'use strict';
// Live turn steps and persisted step records. The server owns CLI lifecycles and
// supplies current context/version stores and the callbacks used by each step.
const fs = require('fs');
const path = require('path');

function createTurnSteps({
  STATE_DIR, getTurnCtx, getVersions, messenger, broadcast, claudeSubs, claudeModelName,
  claudeSubFiles, jobRoot, toolSummary, versionToolResult, T,
}) {
  // ---------- the steps of a turn, for the "작업 과정" list above each answer ----------
  // What the model did on the way to its answer, in order: thoughts (or their summaries, when the tool sends them), tool calls with
  // how they ended, and what it said before going on. Sent live as job.step events and kept per session for finished turns.
  // kind: 'think' | 'tool' | 'say' | 'sum' (a one-line summary of the calls before it); state of a tool step: run | done | fail | stop.
  const STEPS_DIR = path.join(STATE_DIR, 'steps');
  const stepClip = (s, n) => { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n) + ' …' : s; };
  const baseName = p => String(p || '').replace(/\\/g, '/').split('/').filter(Boolean).pop() || '';
  const stepsFile = id => path.join(STEPS_DIR, String(id).replace(/[^\w.-]+/g, '_').slice(0, 120) + '.jsonl');
  const journal = require('./turn-step-store').createTurnStepStore(stepsFile);
  // Keep the two sides of a question together, including a synchronous reply
  // that never produced a separate "answer received" event. Do not serialize the
  // messenger, its routing data, formatted prompts, waiters or delivery hooks.
  function recentMessages(filter) {
    try { return messenger?.list?.(filter) || []; }
    catch { return []; } // Message history must never prevent the step journal from being written.
  }
  function exchanges(jobId, start, end, index) {
    if (!jobId || !start) return [];
    const rows = [];
    const matches = index ? index.get(jobId) || [] : recentMessages(m => m.to?.jobId === jobId || m.from?.jobId === jobId);
    for (const m of matches) {
      const incoming = m.to?.jobId === jobId;
      const ask = m.kind === 'question' || m.kind === 'instruction';
      if (!ask && (!incoming || !['notice', 'result'].includes(m.kind) || m.meta?.noted)) continue;
      // An authenticated reply can arrive during the inbox transport's
      // acknowledgement delay. In that case the pump never sets deliveredAt.
      if (incoming && m.state !== 'answered' && (!m.deliveredAt || ['pickup', 'undeliverable'].includes(m.state))) continue;
      if (!m.createdAt || m.createdAt < start || (end && m.createdAt > end)) continue;
      rows.push({
        kind: ask && m.meta?.guidance ? 'guidance' : m.kind, at: m.createdAt, text: m.text, incoming,
        from: m.from?.label || '', to: m.to?.label || '',
        ...(ask && { number: m.id }),
        ...(m.kind === 'instruction' && m.meta?.userRelay && { userRelay: true }),
        ...(ask && m.answer && { answer: m.answer, answeredAt: m.answeredAt }),
        ...(ask && !m.answer && m.error && { error: m.error }),
      });
    }
    return rows;
  }
  function messageReader() {
    const index = new Map();
    for (const m of recentMessages()) {
      for (const id of new Set([m.from?.jobId, m.to?.jobId])) {
        if (!id) continue;
        if (!index.has(id)) index.set(id, []);
        index.get(id).push(m);
      }
    }
    return record => {
      if (Array.isArray(record.messages)) {
        // A sender sometimes finishes before the other turn replies. Only
        // update its own recorded question, never a reused message number.
        const pending = record.messages.some(m => m?.number && !m.incoming && !m.answer);
        if (!pending || !index.has(record.jobId)) return record.messages;
        const updates = exchanges(record.jobId, record.started, record.ts, index);
        return record.messages.map(m => m?.number && !m.incoming && !m.answer
          ? updates.find(u => u.answer && u.number === m.number && u.at === m.at && u.text === m.text) || m : m);
      }
      const recent = exchanges(record.jobId, record.started, record.live ? null : record.ts, index);
      if (record.live) return recent;
      const calls = legacyMessages(record);
      if (!recent.length) return calls;
      return recent.concat(calls.filter(c => !recent.some(m =>
        c.number ? c.number === m.number : c.text === m.text || c.text === m.answer)));
    };
  }
  // Older journals may only have the explicit Agent Chat tool call. Recover
  // the message field of known tools, never a shell command, prompt or output.
  const oldMessages = new WeakMap();
  const messageTool = /^(?:mcp__agentchat__|mcp:agentchat\/|mcp_agentchat_)(reply|send_to_conversation|command_workers)$/;
  function legacyMessages(record) {
    const { steps, jobId, agent, started, ts, session_id } = record;
    if (!jobId || !agent || !started || !ts || !session_id || !steps?.length) return [];
    if (oldMessages.has(steps)) return oldMessages.get(steps);
    const result = [];
    try {
      if (steps.some(s => s?.kind === 'tool' && (s.tool === 'call_mcp_tool' || messageTool.test(s.tool)))) {
        const ctx = getTurnCtx();
        if (!ctx?.db || !ctx.getText) return [];
        const turns = ctx.db.prepare('SELECT id FROM tc_turns WHERE job_id=? AND agent=? AND started_at=? ' +
          'AND finished_at=? AND COALESCE(session_id,conv_root)=? LIMIT 2').all(jobId, agent, started, ts, session_id);
        if (turns.length !== 1) return [];
        const query = "SELECT tool,at_ms,input_ref,CASE WHEN output_bytes<=4096 THEN output_ref END AS receipt " +
          "FROM tc_entries WHERE turn_id=? AND kind='tool' AND status='done' AND input_bytes<=131072 " +
          "AND (tool='call_mcp_tool' OR tool GLOB 'mcp*agentchat*') ORDER BY seq";
        for (const e of ctx.db.prepare(query).iterate(turns[0].id)) {
          try {
            const wrapped = e.tool === 'call_mcp_tool';
            let tool = messageTool.exec(e.tool)?.[1];
            if (!wrapped && !tool) continue;
            const input = JSON.parse(ctx.getText(e.input_ref));
            if (wrapped) {
              if (input?.ServerName !== 'agentchat') continue;
              tool = input.ToolName;
            }
            if (!['reply', 'send_to_conversation', 'command_workers'].includes(tool)) continue;
            let args = wrapped ? input.Arguments : input?.arguments ?? input;
            if (typeof args === 'string') args = JSON.parse(args);
            if (tool === 'command_workers' && !['ask', 'message'].includes(args?.op)) continue;
            if (typeof args?.message !== 'string' || !args.message.trim()) continue;
            // A blocked call is not a delivery. Never turn a model's claim
            // of user authority into an instruction in reconstructed history.
            if (args.as_user_instruction) continue;
            const kind = tool === 'reply' ? 'answer' : tool === 'command_workers' && args.op === 'message' ? 'guidance' : 'question';
            let number;
            if (kind === 'answer') number = Number(args.id);
            else if (e.receipt) {
              try { number = JSON.parse(ctx.getText(e.receipt))?.messageId; } catch { /* an old CLI may store no receipt */ }
            }
            const at = new Date(Date.parse(started) + Math.max(0, e.at_ms || 0)).toISOString();
            // An explicit worker call fixes the other job. This field is
            // internal to matching and is not part of a history response.
            const peer = tool === 'command_workers' && (args.op === 'ask' ? record.worker?.lead : args.id);
            result.push({ kind, at, text: args.message.slice(0, 20000), legacy: true,
              ...(typeof peer === 'string' && peer && { peer }),
              ...(Number.isSafeInteger(number) && number > 0 && { number }) });
          } catch { /* Skip malformed arguments, not the remaining calls. */ }
        }
      }
      oldMessages.set(steps, result);
    } catch { /* Older or disabled context store. */ }
    return result;
  }

  // Pre-1.7.1 journals stopped recording the main turn at 500. Keep the
  // originals immutable. A replaced file gives us new record objects and
  // invalidates this cache along with the journal's own cache.
  const recovered = new WeakMap();
  function withLegacyTail(record) {
    if (record.stepsComplete || !Array.isArray(record.steps) || record.steps.length < 500) return record;
    if (recovered.has(record)) return recovered.get(record);
    if (record.steps.filter(step => step && !step.parent).length !== 500) return record;
    try {
      const tail = getTurnCtx()?.displayTail?.(record);
      if (tail?.length) {
        const result = { ...record, steps: record.steps.concat(tail) };
        recovered.set(record, result);
        return result;
      }
    } catch { /* Keep the original steps if the optional context store is unavailable. */ }
    return record;
  }
  const turnStepStore = {
    append: journal.append,
    read: session => journal.read(session).map(withLegacyTail),
    messageReader,
    toolPage(record, offset, limit, whole) {
      const context = getTurnCtx();
      if (!context?.jobSteps || !record.jobId) return [];
      return context.jobSteps({ job: record.jobId, page: { record, offset, limit, whole } }).entries;
    },
  };
  // Tool completion and subagent updates must not scan an entire long turn.
  const indexes = new WeakMap();
  function indexFor(job) {
    let index = indexes.get(job);
    if (!index) {
      index = { tools: new Map(), main: new Map(), next: 0 };
      indexes.set(job, index);
    }
    while (index.next < job.steps.length) {
      const step = job.steps[index.next++];
      if (step.kind !== 'tool' || !step.id) continue;
      index.tools.set(step.id, step);
      if (!step.parent) index.main.set(step.id, step);
    }
    return index;
  }
  function stepAdd(job, s, force) {
    if (job.status === 'done' && !force) return null;
    if (getTurnCtx() && job.tc) getTurnCtx().step(job, s);
    job.steps = job.steps || [];
    const par = s.parent ? String(s.parent) : '';
    const step = { n: job.steps.length, at: Math.max(0, Date.now() - new Date(job.startedAt || Date.now()).getTime()), kind: s.kind, tool: s.tool || '', label: stepClip(String(s.label || '').replace(/\s+/g, ' ').trim(), 300), detail: stepClip(s.detail || '', s.kind === 'tool' ? 800 : par ? 2000 : 6000), id: s.id ? String(s.id) : '', state: s.state || (s.kind === 'tool' ? 'run' : 'done'), ...(par ? { parent: par } : {}) };
    job.steps.push(step);
    broadcast('job.step', { jobId: job.id, step });
    return step;
  }
  function stepSayNow(job) { const said = (job.sayBuf || '').trim(); job.sayBuf = ''; if (said) stepAdd(job, { kind: 'say', label: said.split('\n', 1)[0], detail: said }); }
  function stepThinkNow(job, text, force) {
    const t = String(text || '').trim(); if (!t) return;
    stepAdd(job, { kind: 'think', label: stepFirst(t), detail: t }, force);
  }
  function stepFlush(job) { if (job.thinkBuf) { const t = job.thinkBuf; job.thinkBuf = ''; stepThinkNow(job, t); } stepSayNow(job); }
  // Text the model writes is held back until a tool call shows it was said on the way; what is left at the end is the answer itself.
  function stepText(job, text, delta) {
    if (!text) return;
    if (job.thinkBuf) { const t = job.thinkBuf; job.thinkBuf = ''; stepThinkNow(job, t); }
    job.sayBuf = (job.sayBuf || '') + (!delta && job.sayBuf ? '\n\n' : '') + text;
  }
  function stepThink(job, text) { stepFlush(job); stepThinkNow(job, text); }                 // a whole thought
  function stepThinkChunk(job, text) { if (!text) return; if (job.sayBuf && job.sayBuf.trim()) stepSayNow(job); job.thinkBuf = (job.thinkBuf || '') + text; } // a thought arriving in pieces
  function stepTool(job, t) { stepFlush(job); return stepAdd(job, { kind: 'tool', tool: t.tool, label: t.label || t.tool, detail: t.detail, id: t.id, state: t.state, input: t.input }); }
  function stepEnd(job, id, state, note) {
    if (getTurnCtx() && job.tc && id) getTurnCtx().toolState(job, String(id), state);
    if (!job.steps || !id) return false;
    const s = indexFor(job).tools.get(String(id));
    if (!s) return false;
    if (s.state !== 'run' && !(state === 'fail' && s.state === 'done')) return true;
    s.state = state;
    s.ms = Math.max(0, Date.now() - new Date(job.startedAt || Date.now()).getTime() - s.at);
    if (note) s.detail = stepClip(s.detail ? s.detail + ' ' + note : note, 800);
    broadcast('job.step', { jobId: job.id, step: s });
    return true;
  }
  // A subagent's own step (its message carries parent_tool_use_id): kept under its Agent call; the main loop's held text is left alone.
  function subStep(job, par, s) { return stepAdd(job, { ...s, parent: par }); }
  function stepFirst(value) {
    const text = String(value || '');
    for (let start = 0; start < text.length;) {
      const end = text.indexOf('\n', start);
      const line = text.slice(start, end < 0 ? text.length : end).replace(/^[#*>\s-]+/, '');
      // Walk backwards to avoid repeated suffix searches inside long Markdown runs.
      let n = line.length;
      while (n && /[*\s]/.test(line[n - 1])) n--;
      if (n) return line.slice(0, n);
      if (end < 0) break;
      start = end + 1;
    }
    return text;
  }
  // The Agent call's step carries what is known of its agent (claude-subagents.js subView); each change goes to the page.
  function subStepSync(job, id) {
    const s = job.subs && job.subs.get(id); if (!s || !job.steps) return;
    const step = indexFor(job).main.get(id);
    if (!step) return;
    step.sub = claudeSubs.subView(s, claudeModelName);
    broadcast('job.step', { jobId: job.id, step });
  }
  // A short label for one Claude tool call, in the manner of the step rows of the Claude Code desktop app.
  function claudeStepOf(c) {
    const i = c.input || {}; const name = String(c.name || 'tool');
    const host = u => { try { return new URL(String(u)).host; } catch (e) { return String(u || ''); } };
    if (name === 'Bash' || name === 'PowerShell') return { label: i.description || stepClip(i.command, 80), detail: i.command || '' };
    if (name === 'Read') return { label: T('파일 읽기 · {0}', baseName(i.file_path)), detail: i.file_path || '' };
    if (name === 'Write') return { label: T('파일 쓰기 · {0}', baseName(i.file_path)), detail: i.file_path || '' };
    if (/^(Edit|MultiEdit|NotebookEdit)$/.test(name)) return { label: T('파일 수정 · {0}', baseName(i.file_path || i.notebook_path)), detail: i.file_path || i.notebook_path || '' };
    if (name === 'Glob') return { label: T('파일 찾기 · {0}', i.pattern || ''), detail: i.path || '' };
    if (name === 'Grep') return { label: T('내용 검색 · {0}', i.pattern || ''), detail: [i.path, i.glob].filter(Boolean).join(' ') };
    if (name === 'WebSearch') return { label: T('웹 검색 · {0}', i.query || ''), detail: '' };
    if (name === 'WebFetch') return { label: T('웹 페이지 읽기 · {0}', host(i.url)), detail: i.url || '' };
    if (name === 'Skill') return { label: T('스킬 불러옴 · {0}', i.skill || ''), detail: i.args || '' };
    if (name === 'Agent' || name === 'Task') return { label: T('하위 에이전트 · {0}', i.description || ''), detail: stepClip(i.prompt, 400) };
    if (name === 'ToolSearch') return { label: T('도구 찾기 · {0}', i.query || ''), detail: '' };
    if (/^Todo|^Task(Create|Update|List|Get)$/.test(name)) return { label: T('할 일 목록 정리'), detail: '' };
    const m = /^mcp__(.+?)__(.+)$/.exec(name);
    if (m) return { label: (m[1] === 'agentchat' ? T('창 도구 · ') : m[1] + ' · ') + m[2], detail: stepClip(i.conversation || i.agent || i.instruction || i.message || i.query || '', 300) };
    return { label: name, detail: String(i.command || i.file_path || i.pattern || i.query || i.url || i.description || '') };
  }
  // The same for the one-line tool summaries Codex and Antigravity runs already produce ({ name, detail }).
  function genericStepOf(name, detail) {
    const n = String(name || 'tool'), d = String(detail || '');
    if (n === 'command') return { label: T('명령 실행'), detail: d };
    if (n === 'file_change') return { label: T('파일 변경'), detail: d };
    if (n === 'web_search') return { label: T('웹 검색 · {0}', d), detail: '' };
    if (n === 'view_image') return { label: T('이미지 보기'), detail: d };
    if (n === 'image_gen') return { label: T('이미지 생성'), detail: d };
    const m = /^mcp:([^/]*)\/(.*)$/.exec(n) || /^mcp_([a-z]+)_(.+)$/.exec(n);
    if (m) return { label: (m[1] === 'agentchat' ? T('창 도구 · ') : (m[1] || 'mcp') + ' · ') + (m[2] || ''), detail: d };
    return { label: n, detail: d };
  }
  // A finished Codex item (exec runner): close the step its "started" event opened, or add one when there was none.
  function codexStepDone(job, it) {
    const g = toolSummary('codex', it);
    versionToolResult(job,it.id,it.status,it.aggregated_output || it.result?.content,it.exit_code);
    const bad = it.status === 'failed' || it.status === 'declined' || (it.exit_code != null && it.exit_code !== 0);
    if (!stepEnd(job, it.id, bad ? 'fail' : 'done', it.exit_code ? `(exit ${it.exit_code})` : '')) stepTool(job, { id: it.id, tool: g.name, ...genericStepOf(g.name, g.detail), state: bad ? 'fail' : 'done', input: it });
  }
  // Collapse only the suffix when it already contains the entire display tail.
  function answerTail(value) {
    const text = String(value || '').trimEnd();
    const suffix = text.slice(-256).replace(/\s+/g, ' ').trimStart();
    if (text.length <= 256 || suffix.length >= 80) return suffix.slice(-80);
    return text.replace(/\s+/g, ' ').trimStart().slice(-80);
  }
  function appendRecord(session, record) {
    try { turnStepStore.append(session, record); }
    catch (error) {
      // Create or restore the directory only on a failed open. A write
      // that could already have appended bytes must never be retried.
      if (error.code !== 'ENOENT' || error.syscall !== 'open') throw error;
      fs.mkdirSync(STEPS_DIR, { recursive: true });
      turnStepStore.append(session, record);
    }
  }
  function recordTurnSteps(job) {
    if (job.thinkBuf) { const t = job.thinkBuf; job.thinkBuf = ''; stepThinkNow(job, t, true); }
    job.sayBuf = ''; // what was still held back is the answer
    if (job.subs) { claudeSubs.subsEnd(job, job.ok); for (const id of job.subs.keys()) subStepSync(job, id); if (job.sessionId) claudeSubFiles.forget(job.sessionId); } // agents still marked running end with the turn; the helper list looks again
    if(!getVersions() && !job.steps?.length && job.ok && !job.worker && !job.command)return; // a turn that was stopped or failed is always kept: the window draws its card from this record after a reload
    for (const s of job.steps||[]) if (s.kind === 'tool' && s.state === 'run') { s.state = job.ok ? 'done' : 'stop'; broadcast('job.step', { jobId: job.id, step: s }); }
    const session=job.sessionId || jobRoot(job);
    if (!session) return;
    try {
      const safePreview=value=>String(value==null?'':value).slice(0,1200); // kept as written: the CLIs keep the same text in their own session files
      const clip=(value,n)=>String(value==null?'':value).slice(0,n);
      // a turn that did not finish keeps what the window needs to draw it again: the request, why it ended and the text it had received
      const ended=job.ok?{}:{end:job.end||'error',request:clip(job.text,8000),error:clip(job.error,2000),text:clip(job.text_out,20000)};
      const leadership = job.command ? { command: { mode: job.command.mode, count: job.command.workers?.length }, model: job.model, effort: job.effort } :
        job.worker ? { worker: job.worker } : {};
      // Separate from steps so tool positions, subagent nesting and paging never shift.
      const messages = getVersions() ? exchanges(job.id, job.startedAt || job.createdAt, job.finishedAt) : null;
      appendRecord(session, { ...leadership, promptSource: job.promptSource, ts: job.finishedAt, started: job.startedAt || job.createdAt || null, jobId: job.id, agent: job.agent, session_id: session, root: job.root || null, ok: !!job.ok, ms: job.startedAt ? Math.max(0, new Date(job.finishedAt) - new Date(job.startedAt)) : 0, tail: answerTail(job.text_out), ...(getVersions()?{request:safePreview(job.text),error:safePreview(job.error),version:job.version||null,journal:job.fileJournal?.id||null,messages}:{}),...ended,stepsComplete:true,steps:job.steps||[] });
    } catch (e) { /* the list is a convenience: a turn never fails over it */ }
  }
  // what the window draws a stopped or failed turn from (its card after a reload); older records have no end: the page guesses it from the reason
  const endedFields = r => (r.ok === false ? { ok: false, ...(r.promptSource && { promptSource: r.promptSource }), end: r.end || null, error: r.error || '', request: r.request || '', text: r.text || '', started: r.started || null, agent: r.agent || '' } : {});
  function turnStepsFor(sessionIds, includeMessages = false) {
    const out = [];
    for (const id of sessionIds) {
      if (id) for (const { messages, ...record } of turnStepStore.read(id)) {
        if (includeMessages && messages) record.messages = messages;
        out.push(record);
      }
    }
    return out;
  }

  return { turnStepStore, stepsFile, stepFirst, endedFields, stepAdd, stepSayNow, stepThinkNow, stepFlush, stepText, stepThink, stepThinkChunk, stepTool, stepEnd, subStep, subStepSync, claudeStepOf, genericStepOf, codexStepDone, recordTurnSteps, turnStepsFor };
}

module.exports = { createTurnSteps };
