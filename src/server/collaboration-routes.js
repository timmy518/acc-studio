'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { T } = require('./i18n');

function createCollaborationRoutes({
  json, readBody, sessions, saveSessions, rootOf, refresh, findConversation, defaultCwd,
  AGENTS, asAgent, other, asMode, EFFORT_RE, setConvRole, setConvReview,
  schedules: { MISSED_CHOICES, DIGEST_DIR, nextDue, runSchedule, runDigest, digestList },
  teams: { teamRuns, teamTotal, startTeamRun, stopTeam },
  debates: { startDebate, stopDebate },
  sequences = { team: 0, debate: 0 },
}) {
  // Counters belong to the server instance and are independent of the turn IDs.

  function post(action) {
    return async (req, res) => {
      let body;
      try { body = JSON.parse(await readBody(req) || '{}'); }
      catch { return json(res, 400, { error: 'bad json' }); }
      return action(res, body);
    };
  }

  function conversationSetting(update) {
    return post((res, body) => {
      const root = rootOf(String(body.root || ''));
      if (!root) return json(res, 400, { error: 'root required' });
      return json(res, 200, update(root, body));
    });
  }

  const actions = new Map([
    ['/api/schedule', post(schedule)], ['/api/digest/run', digestNow],
    ['/api/role', conversationSetting(setConvRole)], ['/api/review', conversationSetting(setConvReview)],
    ['/api/team', post(team)], ['/api/team/run', post(runTeam)],
    ['/api/team/stop', post((res, b) => json(res, 200, { ok: stopTeam(String(b.id || '')) }))],
    ['/api/debate', post(debate)],
    ['/api/debate/stop', post((res, b) => json(res, 200, { ok: stopDebate(String(b.id || '')) }))],
  ]);

  function match(req, url) {
    if (url.pathname === '/api/schedules') return listSchedules;
    if (url.pathname === '/api/digest') return digest;
    if (url.pathname === '/api/teams') return listTeams;
    return req.method === 'POST' ? actions.get(url.pathname) || null : null;
  }

  const modelName = value => /^[a-z0-9.\-]{0,40}$/i.test(String(value || '')) ? String(value || '') : '';
  const effort = value => EFFORT_RE.test(String(value || '')) ? String(value || '') : '';

  function listSchedules(req, res) {
    const now = new Date();
    return json(res, 200, {
      now: now.toISOString(),
      schedules: sessions.schedules.map(s => ({ ...s, next: s.enabled ? nextDue(s, now) : null })),
      digests: digestList(),
    });
  }

  function digest(req, res, url) {
    const date = String(url.searchParams.get('date') || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json(res, 400, { error: 'date' });
    try { return json(res, 200, { date, text: fs.readFileSync(path.join(DIGEST_DIR, date + '.md'), 'utf8') }); } catch (e) { return json(res, 404, { error: T('그 날짜의 다이제스트가 없습니다') }); }
  }

  async function digestNow(req, res) {
    const sch = sessions.schedules.find(s => s.kind === 'digest') || { id: 'digest', kind: 'digest' };
    return json(res, 200, await runDigest(sch, '수동 실행'));
  }

  function saveSchedule(res, list, s) {
    const kind = s.kind === 'digest' ? 'digest' : 'prompt';
    const id = kind === 'digest' ? 'digest' : (/^sc[a-z0-9]+$/.test(String(s.id || '')) ? s.id : `sc${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`);
    const prev = list.find(x => x.id === id) || {};
    const time = /^\d{2}:\d{2}$/.test(String(s.time || '')) ? s.time : '09:00';
    const days = Array.isArray(s.days) ? [...new Set(s.days.map(Number).filter(n => n >= 0 && n <= 6))] : [];
    const rec = {
      ...prev,
      id,
      kind,
      name: String(s.name || (kind === 'digest' ? '일일 다이제스트' : '예약')).slice(0, 60),
      time,
      days,
      enabled: s.enabled !== false,
      missed: MISSED_CHOICES.includes(s.missed) ? s.missed : ''
    }; // '' follows ⚙ 「놓친 예약 실행」
    if (kind === 'prompt') {
      const cwd = String(s.cwd || '').trim();
      if (!cwd || !fs.existsSync(cwd)) return json(res, 400, { error: T`폴더가 없습니다: ${cwd}` });
      const text = String(s.text || '').trim().slice(0, 4000);
      if (!text) return json(res, 400, { error: T('실행할 지시가 비어 있습니다') });
      Object.assign(rec, {
        agent: asAgent(s.agent), model: modelName(s.model), effort: effort(s.effort), mode: asMode(s.mode),
        conv: s.conv === 'same' ? 'same' : 'new', cwd, text,
      });
      if (rec.conv !== 'same') delete rec.root;
    }
    const i = list.findIndex(x => x.id === id); if (i >= 0) list[i] = rec; else list.push(rec);
    saveSessions(); return json(res, 200, { ok: true, schedule: rec });
  }

  async function schedule(res, b) {
    const op = String(b.op || ''); const list = sessions.schedules;
    if (op === 'save') return saveSchedule(res, list, b.schedule || {});
    const sch = list.find(x => x.id === String(b.id || '')); if (!sch) return json(res, 404, { error: T('예약이 없습니다') });
    if (op === 'delete') {
      sessions.schedules = list.filter(x => x !== sch);
      saveSessions();
      return json(res, 200, { ok: true });
    }
    if (op === 'toggle') {
      sch.enabled = !sch.enabled;
      saveSessions();
      return json(res, 200, { ok: true, enabled: sch.enabled });
    }
    if (op === 'run') {
      const result = await runSchedule(sch, '수동 실행');
      return json(res, 200, { ok: true, result: result || null });
    }
    return json(res, 400, { error: 'op' });
  }

  function listTeams(req, res) {
    return json(res, 200, {
      teams: Object.values(sessions.teams),
      runs: [...teamRuns.values()].map(r => ({
        id: r.id, name: r.name, status: r.status, k: r.k,
        total: teamTotal(r), why: r.why || null, startedAt: r.startedAt,
      })),
    });
  }

  function member(m) {
    return {
      root: rootOf(String(m.root || '')),
      role: m.role && (m.role.name || m.role.prompt)
        ? { name: String(m.role.name || '').slice(0, 40), prompt: String(m.role.prompt || '').slice(0, 2000) }
        : null,
      agent: AGENTS.includes(m.agent) ? m.agent : '',
      model: modelName(m.model), effort: effort(m.effort),
    };
  }

  function team(res, b) {
    const op = String(b.op || '');
    if (op === 'delete') { delete sessions.teams[String(b.id || '')]; saveSessions(); return json(res, 200, { ok: true }); }
    if (op !== 'save') return json(res, 400, { error: 'op' });
    const t = b.team || {};
    const id = /^tm[a-z0-9]+$/.test(String(t.id || '')) ? t.id : `tm${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
    const members = (Array.isArray(t.members) ? t.members : []).slice(0, 6).map(member).filter(m => m.root);
    if (members.length < 2) return json(res, 400, { error: T('팀원 대화를 2개 이상 고르세요') });
    const rec = {
      id,
      name: String(t.name || '').trim().slice(0, 60) || '팀',
      flow: t.flow === 'pipeline' ? 'pipeline' : 'parallel',
      merge: t.merge !== false,
      mergeRoot: members.some(m => m.root === t.mergeRoot) ? t.mergeRoot : members[0].root,
      members,
      updated: new Date().toISOString()
    };
    sessions.teams[id] = rec; saveSessions();
    return json(res, 200, { ok: true, team: rec });
  }

  function runTeam(res, b) {
    const t = sessions.teams[String(b.teamId || '')]; if (!t) return json(res, 404, { error: T('팀이 없습니다') });
    const task = String(b.task || '').trim(); if (!task) return json(res, 400, { error: T('작업 내용이 비어 있습니다') });
    refresh();
    const run = {
      id: `t${++sequences.team}-${Date.now().toString(36)}`,
      name: t.name,
      flow: t.flow,
      merge: t.merge,
      mergeRoot: t.mergeRoot,
      members: t.members,
      task,
      mode: asMode(b.mode)
    };
    startTeamRun(run);
    return json(res, 200, { teamRun: run.id, total: teamTotal(run) });
  }

  function debate(res, b) {
    const topic = String(b.topic || '').trim(); if (!topic) return json(res, 400, { error: T('주제가 비어 있습니다') });
    const rounds = Math.min(Math.max(parseInt(b.rounds, 10) || 1, 1), 5);
    const cwd = String(b.cwd || defaultCwd()); if (!fs.existsSync(cwd)) return json(res, 400, { error: T`폴더가 없습니다: ${cwd}` });
    const d = {
      id: `d${++sequences.debate}-${Date.now().toString(36)}`,
      topic, rounds, first: asAgent(b.first), second: asAgent(b.second, other(asAgent(b.first))),
      style: b.style === 'coop' ? 'coop' : 'debate', cwd,
      tools: b.tools === 'work' ? 'work' : b.tools === 'read' ? 'read' : 'none',
      mode: b.tools === 'work' ? (b.mode === 'auto' || b.mode === 'bypass' ? b.mode : 'safe') : 'readonly',
      models: Object.fromEntries(AGENTS.map(a => [a, modelName(b[a + 'Model'])])),
      efforts: Object.fromEntries(AGENTS.map(a => [a, effort(b[a + 'Effort'])])),
    };
    if (b.sessionId) {
      const root = rootOf(String(b.sessionId));
      if (root && findConversation(root)) {
        d.root = root;
        d.attached = true;
      }
    }
    startDebate(d);
    return json(res, 200, { id: d.id, turns: rounds * 2, tools: d.tools, mode: d.mode, root: d.root || null });
  }

  return { match };
}

module.exports = { createCollaborationRoutes };
