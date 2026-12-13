'use strict';
// Prompt text and composition. State remains owned by live-view.js; getters read the
// current settings and record even when the server replaces either object.
const crypto = require('node:crypto');
const i18n = require('./i18n');

const CONTEXT_END = '<<<HANDOFF_CONTEXT_END>>>'; // the hook records only what follows this marker as the user's prompt
// Text the window writes for the models follows the window's language (settings.lang) like the text it writes for people: the user
// sees much of it (the request card of a turn a model or the window started, notes, the context handed to a model, the default review
// prompt), so a Korean window writes it in Korean and an English one in English. byLang picks one of the two forms, written side by
// side. Marks that code reads back ([위임] / [Delegated task], [첨부 파일] / [Attached files] …) are recognised in both languages
// wherever they are read: records keep the language they were written in.
const byLang = (ko, en) => (i18n.current() === 'en' ? en : ko);
// The line this window puts in front of a Claude request when 울트라코드 is on (/api/send). It is not the user's own words: titles, previews and the page leave it out.
const ULTRA_LINES = ['ultracode — 이 요청에는 다중 에이전트 워크플로(Workflow 도구) 사용을 허용한다(사용자가 켠 설정).', 'ultracode — this request may use multi-agent workflows (the Workflow tool) (a setting the user turned on).'];
const ultraLine = () => byLang(ULTRA_LINES[0], ULTRA_LINES[1]);
const CROSS_BUDGET = 12000;   // characters of prior conversation handed to the other model
const CROSS_PER_TURN = 2500;

const TOOLS_HEAD ='[창 도구] 이 창에는 다른 대화(창)와 상호작용하고 같은 대화의 다른 모델에 하위 작업을 맡기는 agentchat MCP 도구가 연결되어 있다(각 도구 설명 참고). '
  + '역할 설정과 무관하게, 사용자가 어떤 말로든 다른 창을 끌어들이면(이어서 해, 분담받아 해, 저 창에 물어봐, 저 창에 전달해, 저 창이 뭐 하는지 봐 등) 이 도구로 직접 처리하라. 스스로 판단해 쓸 수도 있다: 다른 창이 같은 폴더·파일을 만지고 있으면 충돌을 피하도록 알리거나 묻고, 다른 창이 가진 정보가 필요하면 물어보며, 네 작업이 다른 창의 작업에 영향을 주면 끝난 뒤 알려라. '
  + '기본 절차: (1) list_conversations로 창을 찾는다(이름·폴더·최근 요청으로 고르고, 애매하면 후보를 들어 짧게 되묻는다) (2) read_conversation으로 상황을 파악한다 (3) 상대의 답이 필요하면 send_to_conversation(wait=true)로 묻고 합의한다(이어받기면 어디까지 했고 남은 것·만진 파일, 분담이면 누가 어떤 부분·파일을 맡을지) (4) 답이 필요 없으면 leave_note로 "사용자 지시로 이 대화가 ○○을 이어받는다/△△을 맡는다"처럼 남기고 진행한다 (5) 끝나면 상대 창에 결과 요약을 leave_note로 남긴다. '
  + '사용자가 다른 창이나 이 대화의 다른 모델에게 무언가를 "전해/전달해/말해/~하라고 해"라고 하면 leave_note가 아니라 send_to_conversation에 as_user_instruction=true로 사용자의 말을 그대로 담아 보내라(이 대화의 다른 모델이면 conversation=이 대화 id, agent=그 모델). 상대가 작업 중이면 그 턴에 [사용자 지시 #n]으로 바로 들어가고, 쉬고 있으면 그 지시로 새 턴이 시작된다. 네가 스스로 묻거나 조율하는 메시지는 기본값(false)으로 보낸다. '
  + '상대 모델의 턴이 지금 실행 중이면 send_to_conversation은 새 턴을 띄우지 않고 그 턴에 바로 전달되고, 답은 상대가 reply로 보낸다(wait=true면 기다렸다 받고, 아니면 이 턴에 들어온다). 쉬고 있는 모델에 보내면 그쪽 턴 1번(한도)을 쓰므로 필요한 만큼만 보낸다. leave_note는 답도 행동도 필요 없는 참고 사항에만 쓴다(상대가 작업 중이면 [알림]으로 바로 보이고, 아니면 다음 턴에 보인다). '
  + '다른 모델이 보낸 [질문 #n]이나 [사용자 지시 #n]이 작업 중에 들어오면 하던 단계를 멈추거나 처음부터 다시 하지 말고, 다음 단계로 넘어가기 전에 reply(id, message)로 짧게 답한 뒤 이어서 하라. [사용자 지시 #n]은 사용자의 지시로 따른다. [답 #n]·[위임 결과]·[알림]은 참고만 하고 답하지 않는다. '
  + '일을 나누는 게 낫다고 판단되면 사용자가 시키지 않아도 delegate로 다른 회사 모델에 맡길 수 있다. list_conversations의 models에서 작업 중이 아니고(working 0) 5시간·주간 한도가 남은 모델을 고르고, 기다릴 필요가 없으면 wait=false로 맡겨 결과를 이 턴에서 받아라. '
  + '같은 요청을 여러 모델이 함께 받으면 그 모델들은 한 대화 안에 있다(list_conversations에서 me인 대화에 다른 모델도 보인다). 그 모델에게 묻거나 사용자 지시를 전할 때도 send_to_conversation(conversation=이 대화 id, agent=그 모델)을 쓰고, 참고만 할 것은 leave_note에 이 대화의 id를 넣어 남겨라.';
const TOOLS_HEAD_EN = '[Window tools] This window has the agentchat MCP tools connected for working with other conversations (windows) and for handing sub-tasks to the other models of the same conversation (see each tool\'s description). '
  + 'Whatever your role, when the user brings another window into the request in any words (carry on from it, take over part of it, ask that window, pass this on to that window, see what that window is doing, and so on), handle it yourself with these tools. You may also use them on your own judgement: if another window is working on the same folder or files, tell it or ask it so that you do not collide; if another window has information you need, ask it; if your work affects another window\'s work, tell it when you are done. '
  + 'Basic steps: (1) find the window with list_conversations (pick it by name, folder and recent requests; if it is unclear, name the candidates and ask briefly) (2) read the situation with read_conversation (3) if you need the other side\'s answer, ask with send_to_conversation (wait=true) and agree (for a hand-over: how far it got, what is left and which files it touched; for a split: who takes which part and which files) (4) if no answer is needed, leave a note with leave_note, such as "At the user\'s request this conversation takes over ○○ / takes △△", and go on (5) when you are done, leave a summary of the result in the other window with leave_note. '
  + 'When the user tells you to "pass on / tell / say / have it do" something to another window or to another model of this conversation, do not use leave_note: send the user\'s words as they are with send_to_conversation and as_user_instruction=true (for another model of this conversation: conversation=this conversation\'s id, agent=that model). If the other side is working, it goes into that turn at once as [User instruction #n]; if it is idle, a new turn starts with that instruction. Messages you send on your own to ask or to coordinate use the default (false). '
  + 'If the other model\'s turn is running now, send_to_conversation starts no new turn but goes straight into that turn, and the other side answers with reply (with wait=true you wait for it; otherwise it comes into this turn). Sending to an idle model uses one of its turns (limits), so send only as much as needed. Use leave_note only for information that needs neither an answer nor an action (if the other side is working it shows at once as [Note], otherwise in its next turn). '
  + 'When a [Question #n] or a [User instruction #n] from another model arrives while you work, do not stop the step you are on or start over: before moving on to the next step, answer briefly with reply(id, message), then carry on. Follow a [User instruction #n] as the user\'s instruction. [Answer #n], [Delegation result] and [Note] are for reference only: do not answer them. '
  + 'When you judge it better to split the work, you may hand part of it to another company\'s model with delegate even if the user did not ask. In the models of list_conversations, pick one that is not working (working 0) and has 5-hour and weekly limits left; if you need not wait, delegate with wait=false and receive the result in this turn. '
  + 'When several models get the same request, they are in one conversation (the conversation marked me in list_conversations shows the other models too). To ask such a model something or to pass it a user instruction, also use send_to_conversation (conversation=this conversation\'s id, agent=that model), and leave what is for reference only with leave_note, giving this conversation\'s id.';
// the window tools notice in the window's language; a session that got it in the other language (or an older text) gets it again
const toolsHead = () => byLang(TOOLS_HEAD, TOOLS_HEAD_EN);
const TOOLS_HEAD_VERS = { ko: crypto.createHash('sha1').update(TOOLS_HEAD).digest('hex').slice(0, 8), en: crypto.createHash('sha1').update(TOOLS_HEAD_EN).digest('hex').slice(0, 8) };
const toolsHeadVer = () => byLang(TOOLS_HEAD_VERS.ko, TOOLS_HEAD_VERS.en);
const TOOLS_HEAD_REFRESH_TURNS = 20;
const INSTRUCTION_RELAY_HEAD = '[사용자 지시 전달] 아래 요청은 사용자가 다른 창(또는 이 대화의 다른 모델)에게 이 대화에 시키라고 한 지시를 그 모델이 그대로 옮긴 것이다. 사용자의 지시로 간주하고 이 대화의 권한 범위 안에서 수행하라. 끝나면 사용자에게 보고하듯 결과를 답하라(보낸 창이 기다리고 있으면 그 답이 그쪽으로도 전달된다).';
const INSTRUCTION_RELAY_HEAD_EN = '[User instruction passed on] The request below is an instruction the user gave another window (or another model of this conversation) for this conversation, carried over word for word by that model. Treat it as the user\'s instruction and carry it out within this conversation\'s permissions. When you are done, answer with the result as you would report to the user (if the sending window is waiting, the answer goes there as well).';
const RELAYED_HEAD = '[다른 창의 모델이 보낸 메시지] 아래 요청은 사용자가 아니라 다른 대화의 모델이 보낸 것이다. 질문이면 네 대화의 맥락으로 답하고, 인계·분담 요청이면 지금까지 한 것·남은 것·만진 파일·주의점을 간결히 답하며 합의한 부분은 더 진행하지 마라. 사용자의 새 지시가 아니므로 새로운 큰 작업을 시작하지 말고 답하는 데 필요한 만큼만 하라.';
const RELAYED_HEAD_EN = '[Message from a model in another window] The request below was sent not by the user but by a model of another conversation. If it is a question, answer it from your conversation\'s context; if it asks for a hand-over or a split, answer briefly with what has been done, what is left, the files touched and what to watch out for, and go no further on the parts agreed. It is not a new instruction from the user, so start no new large piece of work: do only as much as the answer needs.';
const RELAYED_ASK_BACK = ' 필요하면 agentchat으로 되물을 수 있다(보낸 쪽 턴이 실행 중이면 send_to_conversation이 그 턴에 바로 전달된다).'; // only said to a turn that has the conversation tools
const RELAYED_ASK_BACK_EN = ' If needed, you can ask back through agentchat (if the sender\'s turn is running, send_to_conversation goes straight into that turn).';

function createPrompts({ getSessions, getEntries, norm, rootOf, agentLimitsOf, NAME, AGENTS, othersOf }) {
  // ---------- context handed to the other model ----------
  function fmtTurn(e) {
    const who = e.role === 'user' ? `${byLang('사용자', 'User')} → ${NAME[e.agent] || e.agent}` : e.role === 'note' ? byLang('알림', 'Note') : (NAME[e.agent] || e.agent);
    let t = String(e.summary || '');
    if (t.length > CROSS_PER_TURN) t = t.slice(0, CROSS_PER_TURN) + byLang(' …(이하 생략)', ' …(rest left out)');
    return `[${who} · ${String(e.ts).replace('T', ' ').slice(5, 16)} UTC]\n${t}`;
  }
  function transcriptOf(members, afterTs, beforeTs, keep) {
    const list = getEntries().filter(e => members.has(e.session_id) && (!afterTs || String(e.ts) > afterTs) && (!beforeTs || String(e.ts) <= beforeTs) && (!keep || keep(e)));
    const blocks = []; let used = 0; let dropped = 0;
    for (let i = list.length - 1; i >= 0; i--) {
      const b = fmtTurn(list[i]);
      if (blocks.length && used + b.length > CROSS_BUDGET) { dropped = i + 1; break; }
      blocks.unshift(b); used += b.length + 2;
    }
    return { text: blocks.join('\n\n'), turns: blocks.length, dropped };
  }
  // ---------- standing instructions: a global text and one per working folder, prepended to every prompt (never recorded as the user's words) ----------
  function instructionsFor(cwd, agent) {
    const sessions = getSessions();
    const s = sessions.settings.instructions || {};
    const pick = x => (x && x.text && x.on !== false && (!x.apply || x.apply === 'both' || x.apply === agent) ? String(x.text).trim() : '');
    return [pick(s.global), pick((s.folders || {})[norm(cwd)])].filter(Boolean).join('\n\n');
  }
  // The role a conversation plays (set per conversation; a team may override it for one run).
  function roleFor(job) {
    const sessions = getSessions();
    if (job.roleOverride && (job.roleOverride.name || job.roleOverride.prompt)) return job.roleOverride;
    const root = job.root || (job.resumeId ? rootOf(job.resumeId) : null);
    const r = root ? sessions.roles[root] : null;
    return r && (r.name || r.prompt) ? r : null;
  }
  function needsToolsHead(job) {
    const sessions = getSessions();
    if (!job.agentTools || job.debateId) return false;
    if (!job.resumeId) return true; // new session, cross-agent handoff, or soft fork
    const seen = sessions.toolsSeen && sessions.toolsSeen[job.resumeId];
    if (!seen || seen.v !== toolsHeadVer()) return true; // external app session, older prompt version or the other language
    return (seen.n || 0) >= TOOLS_HEAD_REFRESH_TURNS; // periodic refresh in case of long-session compaction
  }
  function composePrompt(job) {
    const body = job.studio ? job.text : composeBody(job);
    const instr = job.debateId && !job.debateTools ? '' : instructionsFor(job.cwd, job.agent); // a talk-only debate turn carries nothing but the debate prompt; one that may use tools works under the standing instructions
    const role = job.debateId || job.worker ? null : roleFor(job);
    const parts = [];
    const sendHead = !job.commandPrompt && needsToolsHead(job);
    if(job.studio && job.agentTools)parts.push(byLang('[작업공간 도구] work_version으로 이 분기의 코드·역할 맥락·SQLite·Dolt DB·jj 이력·자료목록에 접근할 수 있으며, 기존 창 도구(delegate·read_conversation·leave_note 등)도 함께 사용할 수 있습니다.', '[Workspace tools] work_version reaches this branch\'s code, role context, SQLite and Dolt databases, jj history and material list, and the window tools you already have (delegate, read_conversation, leave_note and the rest) work as well.'));
    job.toolsHeadSent = sendHead;
    const chainEnd = agentLimitsOf().depth > 0 && (job.relayDepth || 0) >= agentLimitsOf().depth; // only when the user set a chain limit
    if (sendHead) parts.push(toolsHead() + (chainEnd ? byLang(' (이 턴은 사용자가 정한 전달 사슬의 끝이라 새 턴을 띄우는 send_to_conversation·delegate는 거부된다.)', ' (This turn is at the end of the relay chain the user set, so send_to_conversation and delegate, which would start a new turn, are refused.)') : ''));
    else if (job.agentTools && !job.debateId && chainEnd) parts.push(byLang('[창 도구] 이 턴은 사용자가 정한 전달 사슬의 끝이라 새 턴을 띄우는 send_to_conversation·delegate는 거부된다.', '[Window tools] This turn is at the end of the relay chain the user set, so send_to_conversation and delegate, which would start a new turn, are refused.'));
    if (job.relayBy === 'agent' && job.relayKind !== 'delegate') parts.push(job.relayKind === 'instruction' ? byLang(INSTRUCTION_RELAY_HEAD, INSTRUCTION_RELAY_HEAD_EN) : byLang(RELAYED_HEAD, RELAYED_HEAD_EN) + (job.agentTools ? byLang(RELAYED_ASK_BACK, RELAYED_ASK_BACK_EN) : '')); // a delegated sub-task carries its own header in its text
    else if (job.relayFrom) parts.push(byLang('[사용자가 다른 대화에서 전달함] 아래 요청은 사용자가 다른 대화 화면에서 이 대화로 직접 보낸 것이다. 사용자의 지시로 따르라.', '[Passed on by the user from another conversation] The request below was sent to this conversation by the user, straight from another conversation\'s screen. Follow it as the user\'s instruction.'));
    if (role) { parts.push(byLang(`[역할] 너는 이 대화에서 '${role.name || '지정된'}' 역할을 맡는다.`, role.name ? `[Role] In this conversation you take the role '${role.name}'.` : '[Role] In this conversation you take the role you were given.') + (role.prompt ? ' ' + String(role.prompt).trim() : '')); job.roleName = role.name || ''; }
    if (instr) { parts.push(instr); job.instr = true; }
    if (job.commandPrompt) parts.push(job.commandPrompt);
    // Antigravity ends a turn the moment a request of its own is refused, so say up front what this turn may not do
    if (job.agent === 'antigravity' && job.mode === 'readonly') parts.push(byLang('[읽기 전용 턴] 이 턴에서는 파일을 고치거나 셸 명령을 실행할 수 없다(요청하면 거부된다). 파일 읽기·검색 도구만 써서 답하라.', '[Read-only turn] In this turn you cannot change files or run shell commands (such requests are refused). Answer with the tools that read and search files only.'));
    if (job.agent === 'antigravity' && job.mode === 'plan') parts.push(byLang('[계획 턴] 이 턴에서는 계획만 세운다. 파일을 고치거나 셸 명령을 실행하지 말고(요청하면 거부된다), 세운 계획은 파일로만 남기지 말고 답변 본문에 그대로 적어라.', '[Planning turn] In this turn you only make a plan. Do not change files or run shell commands (such requests are refused), and write the plan out in the body of your answer, not only in a file.'));
    if (!parts.length) return body;
    const head = byLang('[이 창의 안내와 고정 지시문]\n아래는 이 대화창이 모든 요청에 붙이는 안내와 사용자가 정해 둔 지시다. 사용자의 새 요청은 맨 아래에 있다.\n', '[Notes from this window and standing instructions]\nBelow are the notes this chat window adds to every request and the instructions the user has set. The user\'s new request is at the very bottom.\n') + `${parts.join('\n\n')}\n`;
    return body.includes(CONTEXT_END) ? head + body : head + CONTEXT_END + '\n' + body;
  }
  function composeBody(job) {
    // job.crossFrom: new session for job.agent, handing over the whole conversation.
    // job.interim: resuming job.agent's own session; pass what the other side said since its last turn.
    const me = NAME[job.agent];
    // Name only the models that spoke in the part being handed over: with three models, "the others" would name one that never took part.
    const spoke = job.members ? [...new Set(getEntries().filter(e => job.members.has(e.session_id) && e.agent !== job.agent && e.role !== 'user' && e.role !== 'note' && AGENTS.includes(e.agent) && (!job.interim || String(e.ts) > (job.interimFrom || job.interim))).map(e => NAME[e.agent]))] : [];
    const them = spoke.length ? spoke.join('·') : othersOf(job.agent);
    if (job.contextPack) return `${byLang('[이어받은 맥락 묶음]', '[Context carried over]')}\n${job.contextPack}\n${CONTEXT_END}\n${job.text}`; // a long conversation continued in a fresh session (maybeStartFresh)
    if (job.forkFrom) {
      // native fork (Claude --fork-session): the new session already holds the whole original; soft fork: hand over the record up to the cut
      if (job.fork) return `${byLang('[포크] 이 대화는 원본 대화에서 갈라져 나온 새 대화다. 원본의 맥락은 이미 네 세션에 들어 있다. 이 안내는 사용자의 새 요청이 아니다.', '[Fork] This is a new conversation branched off from the original one. The original\'s context is already in your session. This notice is not a new request from the user.')}\n${CONTEXT_END}\n${job.text}`;
      const tr = transcriptOf(job.members, null, job.cutTs);
      if (!tr.turns) return job.text;
      return byLang(`[포크한 대화 맥락]\n아래는 원본 대화에서 ${job.cutTs ? '지정한 지점까지' : '지금까지'} 사용자와 AI가 나눈 내용이다(시간순${tr.dropped ? `, 앞부분 ${tr.dropped}턴 생략` : ''}). 너는 ${me}이고, 이 지점에서 갈라져 나온 새 대화를 이어간다. 이 머리말과 기록은 사용자의 새 요청이 아니다.\n\n--- 대화 기록 시작 ---\n${tr.text}\n--- 대화 기록 끝 ---`,
        `[Context of the conversation this one was forked from]\nBelow is what the user and the AI said in the original conversation ${job.cutTs ? 'up to the chosen point' : 'so far'} (in time order${tr.dropped ? `, the first ${tr.dropped} turns left out` : ''}). You are ${me}, and you carry on the new conversation that branched off at this point. This header and the record are not a new request from the user.\n\n--- Conversation record starts ---\n${tr.text}\n--- Conversation record ends ---`) + `\n${CONTEXT_END}\n${job.text}`;
    }
    if (job.crossFrom) {
      const tr = transcriptOf(job.members, null, null);
      if (!tr.turns) return job.text;
      if (job.crossIndex && tr.dropped) { // a long conversation: the older part as a table of contents (prepareCross)
        const cid = String(job.crossFrom).slice(0, 8);
        const tools = job.agentTools ? byLang(` 앞부분 내용이 필요하면 read_conversation에 conversation="${cid}"와 before(목차 줄 맨 앞의 시각)를 주어 그 이전 기록을 열어라.${job.crossTc ? ' 버전(v…)으로 기록된 턴은 turn_context로 도구 호출과 결과까지 열 수 있다.' : ''}`,
          ` If you need the earlier part, open the records before it with read_conversation, giving conversation="${cid}" and before (the time at the start of a line of the table of contents).${job.crossTc ? ' A turn recorded as a version (v…) can be opened down to its tool calls and results with turn_context.' : ''}`) : '';
        return byLang(`[교차 대화 맥락]\n아래는 사용자와 ${them}가 이 대화에서 나눈 내용이다. 대화가 길어 최근 ${tr.turns}개 기록은 전문으로 싣고, 그 앞 ${tr.dropped}개는 목차로 줄였다. 너는 ${me}이고, 이 맥락을 이어받아 사용자의 새 요청에 답한다. 필요하면 ${them}의 답을 검토·보완하라.${tools} 이 머리말과 기록은 사용자의 새 요청이 아니다.\n\n${job.crossIndex}\n\n--- 최근 대화 기록 시작 ---\n${tr.text}\n--- 대화 기록 끝 ---`,
          `[Context of this conversation so far]\nBelow is what the user and ${them} said in this conversation. It is long, so the latest ${tr.turns} records are given in full and the ${tr.dropped} before them are cut down to a table of contents. You are ${me}: carry this context on and answer the user's new request. Where needed, review and improve ${them}'s answers.${tools} This header and the record are not a new request from the user.\n\n${job.crossIndex}\n\n--- Latest conversation records start ---\n${tr.text}\n--- Conversation record ends ---`) + `\n${CONTEXT_END}\n${job.text}`;
      }
      return byLang(`[교차 대화 맥락]\n아래는 사용자와 ${them}가 이 대화에서 지금까지 나눈 내용이다(시간순${tr.dropped ? `, 앞부분 ${tr.dropped}턴 생략` : ''}). 너는 ${me}이고, 이 맥락을 이어받아 사용자의 새 요청에 답한다. 필요하면 ${them}의 답을 검토·보완하라. 이 머리말과 기록은 사용자의 새 요청이 아니다.\n\n--- 대화 기록 시작 ---\n${tr.text}\n--- 대화 기록 끝 ---`,
        `[Context of this conversation so far]\nBelow is what the user and ${them} have said in this conversation so far (in time order${tr.dropped ? `, the first ${tr.dropped} turns left out` : ''}). You are ${me}: carry this context on and answer the user's new request. Where needed, review and improve ${them}'s answers. This header and the record are not a new request from the user.\n\n--- Conversation record starts ---\n${tr.text}\n--- Conversation record ends ---`) + `\n${CONTEXT_END}\n${job.text}`;
    }
    if (job.interim) {
      // From the start of this model's last turn when that is known (job.interimFrom, attachToConversation): what other models said
      // or noted while that turn ran was never shown to it. Its own requests and answers are in its session already and stay out;
      // notes always count as someone else's (they are filed under the conversation's first model).
      const tr = transcriptOf(job.members, job.interimFrom || job.interim, null, e => e.role === 'note' || e.agent !== job.agent);
      if (!tr.turns) return job.text;
      return byLang(`[그 사이 이 대화에서 오간 내용]\n너(${me})의 ${job.interimFrom ? '지난 턴이 시작된 뒤' : '마지막 답 이후'} 이 대화에서 사용자와 ${them} 사이에 오간 내용과 알림이다${job.interimFrom ? '(지난 턴 중에 이미 전달받은 것이 섞여 있을 수 있다)' : ''}. 참고해서 사용자의 새 요청에 답하라. 이 머리말과 기록은 사용자의 새 요청이 아니다.`,
        `[What was said in this conversation meanwhile]\nWhat passed between the user and ${them} in this conversation, with the notes, ${job.interimFrom ? `since your (${me}) last turn started (some of it may have reached you during that turn already)` : `since your (${me}) last answer`}. Use it in answering the user's new request. This header and the record are not a new request from the user.`) + `\n\n${tr.text}\n${CONTEXT_END}\n${job.text}`;
    }
    return job.text;
  }

  return { fmtTurn, transcriptOf, instructionsFor, roleFor, needsToolsHead, composePrompt, composeBody };
}

module.exports = { createPrompts, CONTEXT_END, byLang, ULTRA_LINES, ultraLine, toolsHead, toolsHeadVer };
