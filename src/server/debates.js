'use strict';
// Debate prompts and alternating turns. The server supplies current state and
// queue/lifecycle callbacks; creating this module starts no jobs or timers.
const { CONTEXT_END } = require('./prompts');
const { TIER_RANK, asIsolation } = require('./sandbox-runtime');

function stricterTier(a, b) {
  const va = a && Object.hasOwn(TIER_RANK, a) ? a : null;
  const vb = b && Object.hasOwn(TIER_RANK, b) ? b : null;
  if (!va) return vb;
  if (!vb) return va;
  return TIER_RANK[va] >= TIER_RANK[vb] ? va : vb;
}

function createDebates({
  getSessions, getJobs, getQueues, nextJobId, T, byLang, NAME, other,
  membersOf, findConversation, attachToConversation, saveSessions,
  broadcast, enqueue, later, finishJob,
}) {
  // ---------- debate mode: the two models take turns on one topic inside one conversation ----------
  const debates = new Map();
  // Debate turns that may use tools (d.tools). "read": look at the files and the web to ground what is said, change nothing.
  // "work": the two models take turns improving the project itself in the working folder, each checking the other's last change.
  function debateToolPrompt(d, k, prev, me, them, total, head) {
    const coop = d.style === 'coop';
    const quoted = byLang(`--- ${them}의 직전 발언 ---`, `--- ${them}'s last turn ---`) + `\n${String(prev || '').slice(0, 6000)}\n${byLang('--- 끝 ---', '--- End ---')}\n${CONTEXT_END}\n`;
    if (d.tools === 'read') {
      const rule = byLang(' 말하기 전에 필요한 만큼 이 작업 폴더의 파일을 읽고 검색·조회해서 사실을 확인하라. 확인한 근거(파일 경로와 줄, 조회한 내용)를 발언에 적어라. 파일을 만들거나 고치거나 지우지 말고, 상태를 바꾸는 명령도 실행하지 마라.',
        ' Before you speak, read, search and look up the files of this working folder as far as needed to check the facts. Put what you checked (file paths and lines, what you looked up) into what you say. Do not create, change or delete files, and run no command that changes anything.');
      if (k === 1) return head + byLang(`너는 ${me}다. 먼저 주제에 대한 네 입장과 근거를 15문장 이내로 제시하라.`, `You are ${me}. Open with your position on the topic and your reasons, in at most 15 sentences.`) + rule;
      const style = coop
        ? byLang(`상대(${them})의 직전 발언을 읽고 그 근거를 직접 확인한 뒤, 빠진 점을 보완하고 더 나은 안을 제시하라.`, `Read the other side's (${them}) last turn, check its grounds yourself, then fill in what is missing and propose something better.`)
        : byLang(`상대(${them})의 직전 발언에서 약한 논거, 사실관계 오류, 빠진 고려사항을 직접 확인해 구체적으로 짚고 네 입장을 근거와 함께 펼쳐라. 동의하는 부분은 짧게 인정하라.`, `Check the other side's (${them}) last turn yourself and point out concretely its weak arguments, factual errors and missing considerations, then set out your position with its grounds. Acknowledge briefly where you agree.`);
      const last = k === total ? byLang(' 이것이 마지막 발언이니 두 입장을 요약하고 합의점과 남은 쟁점을 정리하라.', ' This is the last turn: sum up both positions, what was agreed and what is still open.') : '';
      return quoted + head + byLang(`너는 ${me}다. ${style} 15문장 이내로 답하라.`, `You are ${me}. ${style} Answer in at most 15 sentences.`) + `${rule}${last}`;
    }
    const intro = byLang('이 토론은 말로만 하지 않고 이 작업 폴더에서 두 모델이 번갈아 직접 개선하는 방식이다.', 'This debate is not only talk: the two models take turns improving things directly in this working folder.');
    const rule = byLang(' 한 번에 한 가지씩 작게 고쳐라. 상대가 한 변경을 통째로 되돌리지 말고, 반대하면 이유와 대안을 적고 필요한 부분만 고쳐라. 답변에는 (1) 바꾼 파일과 요지 (2) 확인한 방법과 결과 (3) 상대에게 넘길 다음 과제를 적어라.',
      ' Make one small change at a time. Do not undo the other side\'s change wholesale: if you disagree, write why and what instead, and change only the part that needs it. In your answer write (1) the files you changed and the gist (2) how you checked and the result (3) the next task you hand to the other side.');
    if (k === 1) return head + byLang(`너는 ${me}다. ${intro} 먼저 주제와 관련된 현재 상태를 파일에서 확인하고, 가장 효과가 큰 개선 하나를 골라 직접 적용하라.`, `You are ${me}. ${intro} First check the current state of what the topic is about in the files, then pick the one improvement that helps most and make it yourself.`) + rule;
    const style = coop
      ? byLang(`상대(${them})가 직전에 한 작업과 제안을 파일에서 직접 확인하고, 빠진 점을 보완하거나 다음 개선을 이어서 적용하라.`, `Check in the files what the other side (${them}) just did and proposed, then fill in what is missing or make the next improvement.`)
      : byLang(`상대(${them})가 직전에 한 작업과 주장을 파일에서 직접 확인하라. 틀렸거나 약한 부분은 근거를 들어 짚고 직접 고쳐라. 동의하는 부분은 짧게 인정하고 다음 개선을 적용하라.`, `Check in the files what the other side (${them}) just did and claimed. Point out what is wrong or weak with your grounds and fix it yourself. Acknowledge briefly where you agree, then make the next improvement.`);
    const last = k === total ? byLang(' 이것이 마지막 발언이다. 새로운 큰 변경은 시작하지 말고, 지금까지의 변경을 점검해 문제가 있으면 고친 뒤 전체 변경 요약과 검증 상태, 남은 쟁점을 정리하라.', ' This is the last turn. Start no new large change: go over the changes so far, fix any problem, then sum up all the changes, how far they were checked and what is still open.') : '';
    return quoted + head + byLang(`너는 ${me}다. ${intro} ${style}`, `You are ${me}. ${intro} ${style}`) + `${rule}${last}`;
  }
  function debatePrompt(d, agent, k, prev) {
    const me = NAME[agent], them = NAME[agent === d.first ? (d.second || other(d.first)) : d.first];
    const total = d.rounds * 2;
    const head = byLang(`[토론 모드 ${k}/${total}] 주제: ${d.topic}\n`, `[Debate ${k}/${total}] Topic: ${d.topic}\n`);
    if (d.tools === 'read' || d.tools === 'work') return debateToolPrompt(d, k, prev, me, them, total, head);
    const noTools = byLang(' 도구·파일·명령은 쓰지 말고 답변만 하라.', ' Use no tools, files or commands: just answer.');
    if (k === 1) return head + byLang(`너는 ${me}다. 먼저 주제에 대한 네 입장과 근거를 10문장 이내로 제시하라.`, `You are ${me}. Open with your position on the topic and your reasons, in at most 10 sentences.`) + noTools;
    const style = d.style === 'coop'
      ? byLang(`상대(${them})의 직전 발언을 읽고 빠진 점을 보완하고 더 나은 안을 제시하라.`, `Read the other side's (${them}) last turn, fill in what is missing and propose something better.`)
      : byLang(`상대(${them})의 직전 발언에서 약한 논거, 사실관계 오류, 빠진 고려사항을 구체적으로 짚고 네 입장을 근거와 함께 펼쳐라. 동의하는 부분은 짧게 인정하라.`, `Point out concretely the weak arguments, factual errors and missing considerations in the other side's (${them}) last turn, then set out your position with its grounds. Acknowledge briefly where you agree.`);
    const last = k === total ? byLang(' 이것이 마지막 발언이니 두 입장을 요약하고 합의점과 남은 쟁점을 정리하라.', ' This is the last turn: sum up both positions, what was agreed and what is still open.') : '';
    // the quoted speech goes before the marker so the shared log keeps only the instruction as the "user" line
    return byLang(`--- ${them}의 직전 발언 ---`, `--- ${them}'s last turn ---`) + `\n${String(prev || '').slice(0, 6000)}\n${byLang('--- 끝 ---', '--- End ---')}\n${CONTEXT_END}\n` + head + byLang(`너는 ${me}다. ${style} 10문장 이내로 답하라.`, `You are ${me}. ${style} Answer in at most 10 sentences.`) + `${noTools}${last}`;
  }
  function startDebate(d) { d.k = 0; d.status = 'running'; d.jobs = []; d.sessionOf = {}; d.lastTs = {}; debates.set(d.id, d); broadcast('debate.progress', { id: d.id, k: 0, total: d.rounds * 2, topic: d.topic }); nextDebateTurn(d, null); }
  function nextDebateTurn(d, prevText) {
    if (d.cancelled) return finishDebate(d, T('중단했습니다'));
    d.k++;
    if (d.k > d.rounds * 2) return finishDebate(d, T('모든 발언이 끝났습니다'));
    const agent = (d.k % 2 === 1) ? d.first : (d.second || other(d.first));
    const isolation = asIsolation(d.isolation || getSessions?.()?.settings?.defaults?.isolation || 'auto');
    const minTier = stricterTier(d.minTier, ['win', 'container'].includes(isolation) ? isolation : null);
    const prevJobId = d.jobs.length ? d.jobs[d.jobs.length - 1] : undefined;
    const job = { id: nextJobId(), agent, text: debatePrompt(d, agent, d.k, prevText), cwd: d.cwd, mode: d.mode || 'readonly',
      isolation, ...(minTier ? { minTier } : {}), ...(prevJobId ? { parentJobId: prevJobId } : {}),
      model: (d.models && d.models[agent]) || '', effort: (d.efforts && d.efforts[agent]) || '', attachments: [], resumeId: null, fork: false, status: 'new', createdAt: new Date().toISOString(), debateId: d.id, debateTools: d.tools === 'read' || d.tools === 'work' ? d.tools : '' };
    if (d.root) {
      job.root = d.root; job.members = membersOf(d.root); const conv = findConversation(d.root); if (conv) for (const m of conv.members) job.members.add(m);
      const mine = d.sessionOf[agent];
      if (mine) { job.resumeId = mine; job.interim = d.lastTs[agent] || '1970-01-01'; }
      else if (d.attached) attachToConversation(job, d.root, false); /* inside an existing conversation: go on in this model's own session there, or start one seeded with the conversation so far */
      else job.crossFrom = d.root;
    }
    job.onDone = (j) => {
      d.minTier = stricterTier(d.minTier, stricterTier(j.effectiveTier, j.minTier));
      if (j.sessionId) { d.sessionOf[agent] = j.sessionId; d.lastTs[agent] = j.finishedAt; if (!d.root) { d.root = j.sessionId; if (!getSessions().names[d.root]) { getSessions().names[d.root] = byLang('토론: ', 'Debate: ') + d.topic.slice(0, 28); saveSessions(); } } }
      broadcast('debate.progress', { id: d.id, k: d.k, total: d.rounds * 2, agent, root: d.root, topic: d.topic });
      if (!j.ok) return finishDebate(d, T('오류로 멈췄습니다: {0}', j.error || ''));
      if (d.cancelled) return finishDebate(d, T('중단했습니다')); // stopped while this turn was winding down: there is no next speech to wait for
      d.unhold = later(1500, T('토론이 진행 중입니다(다음 발언을 기다리는 중). 끝나거나 중단한 뒤 다시 시작하세요'), () => nextDebateTurn(d, j.text_out || ''));
    };
    d.jobs.push(job.id);
    enqueue(job);
  }
  function finishDebate(d, why) { if (d.unhold) d.unhold(); if (d.status === 'done') return; d.status = 'done'; d.why = why; broadcast('debate.done', { id: d.id, why, root: d.root, topic: d.topic }); setTimeout(() => debates.delete(d.id), 10 * 60 * 1000); }
  function stopDebate(id) {
    const d = debates.get(id); if (!d) return false;
    d.cancelled = true;
    for (const jid of d.jobs) { const j = getJobs().get(jid); if (j && j.status !== 'done') { j.stopped = true; try { if (j.child) j.child.kill(); } catch (e) { /* ignore */ } if (j.status === 'queued') { getQueues()[j.agent] = getQueues()[j.agent].filter(x => x !== j); finishJob(j, { ok: false, error: T('토론 중단') }); } } }
    if (d.status !== 'done') finishDebate(d, T('중단했습니다'));
    return true;
  }

  return { debates, debateToolPrompt, debatePrompt, startDebate, nextDebateTurn, finishDebate, stopDebate };
}

module.exports = { createDebates };
