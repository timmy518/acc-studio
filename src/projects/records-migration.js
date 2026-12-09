'use strict';
// Records migration, step ⑤ of docs/en/design/records-by-conversation.md ("Correcting past records"). Runs once at server start (live-view wires it):
//   A. projects-seed-v1: the project registry's seed, once.
//   B. records-v1: conversation → project assignments (user-confirmed, by name, by the files a conversation changed), the project
//      column of older turns, links between conversations from older file references, and a check of every "auto-push turn <run8>"
//      commit against what the named turn really changed, and the same check of older run records' final.changes (record_corrections).
// Additive only: new tables, new rows, a filled NULL column. Nothing is deleted and git history is only read (log), never rewritten.
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const { readLocalSeed } = require('./local-seed'); // the author's conversation assignments (projects.local.json)
const AUTO_MIN_REFS = 2;
const AUTO_SHARE = 0.6;
const EDIT_ACTIONS = ['edit', 'write'];   // turn-context.js records every edit and write tool as 'edit'
const LINK_CHUNK = 500;
const MAX_COMMITS = 300;
const MAX_RUNS = 500;
const REPORT_RUN_ROWS = 30;
const PROJECT_FILE = '.agentchat-project.json';
const REPORT_FILE = 'records-migration-report.md';

// Same as turn-context.js normFile / fileKey (not exported there).
const normFile = f => String(f || '').replace(/^\/(?=[A-Za-z]:)/, '').replace(/\\/g, '/').replace(/\/+$/, '');
const fileKey = f => normFile(f).toLowerCase();
const now = () => new Date().toISOString();
const short = s => String(s || '').slice(0, 8);
const tick = () => new Promise(r => setImmediate(r));

function ensureTables(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS migrations(id TEXT PRIMARY KEY, at TEXT NOT NULL, report TEXT);
    CREATE TABLE IF NOT EXISTS record_corrections(id TEXT PRIMARY KEY, kind TEXT NOT NULL, target TEXT NOT NULL, named_turn TEXT,
      actual_json TEXT, unknown_json TEXT, note TEXT, at TEXT NOT NULL, UNIQUE(kind, target));`);
}
const applied = (db, id) => !!db.prepare('SELECT 1 FROM migrations WHERE id=?').get(id);
const markApplied = (db, id, report) => db.prepare('INSERT OR IGNORE INTO migrations(id, at, report) VALUES(?,?,?)').run(id, now(), report == null ? null : String(report));
const hasTable = (db, name) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);

// ---------- git (read-only) ----------
function git(cwd, args) {
  return new Promise((resolve, reject) => {
    execFile('git', ['-c', 'core.quotepath=false', ...args], { cwd, windowsHide: true, maxBuffer: 256 * 1024 * 1024, encoding: 'utf8', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } },
      (err, stdout, stderr) => (err ? reject(new Error(String(stderr || err.message).trim())) : resolve(stdout)));
  });
}
// Newest auto-push commits first: [{sha, subject, at (ISO UTC), run8, files:[path]}]. One extra (older) commit is kept as the
// lower time bound of the oldest one.
async function autoPushCommits(folder) {
  const SEP = '\x1e', FS = '\x1f';
  const out = await git(folder, ['log', '--no-renames', '--name-status', '-n', String(MAX_COMMITS * 4), '--grep=^auto-push turn ',
    `--format=${SEP}%H${FS}%cI${FS}%s`]);
  const list = [];
  for (const block of out.split(SEP)) {
    if (!block.trim()) continue;
    const lines = block.split(/\r?\n/);
    const [sha, cdate, subject] = lines[0].split(FS);
    const m = /^auto-push turn ([0-9a-f]{4,})/i.exec(subject || '');
    if (!m) continue;
    const files = [];
    for (const l of lines.slice(1)) {
      if (!l.trim()) continue;
      const parts = l.split('\t');
      if (parts.length >= 2) files.push(parts[parts.length - 1]);
    }
    const t = Date.parse(cdate);
    list.push({ sha, subject, at: new Date(t).toISOString(), eff: new Date(t + 999).toISOString(), run8: m[1].toLowerCase(), files });
    if (list.length > MAX_COMMITS) break;
  }
  return list;
}

// ---------- step B parts ----------
function convNames(conversations) {
  const m = new Map();
  for (const c of conversations || []) if (c && c.root) m.set(c.root, c.name || null);
  return m;
}

function assignConversations({ db, registry, conversations, log, userAssign = {}, nameAssign = {} }) {
  const names = convNames(conversations);
  const out = [];
  const roots = new Set([...names.keys()]);
  for (const r of db.prepare('SELECT DISTINCT conv_root FROM tc_turns WHERE conv_root IS NOT NULL').all()) roots.add(r.conv_root);
  for (const r of [...Object.keys(userAssign), ...Object.keys(nameAssign)]) roots.add(r);
  // Memoized per parent folder: groupOfPath realpaths its argument, and on a network drive every call is a round trip.
  // Registered paths are folders, so a file's group is its folder's group.
  const groupCache = new Map();
  const groupIdOf = file => {
    let dir = path.posix.dirname(normFile(file));
    if (/^[A-Za-z]:$/.test(dir)) dir += '/';   // 'C:' alone would resolve to the drive's current folder
    const k = fileKey(dir) || dir;
    if (!groupCache.has(k)) { let g = null; try { g = registry.groupOfPath(dir); } catch { g = null; } groupCache.set(k, g ? g.id : null); }
    return groupCache.get(k);
  };
  const editQ = db.prepare(`SELECT r.file FROM tc_file_refs r JOIN tc_turns t ON t.id=r.turn_id
    WHERE t.conv_root=? AND r.action IN (${EDIT_ACTIONS.map(() => '?').join(',')})`);
  for (const root of roots) {
    const name = names.get(root) || null;
    const existing = registry.convProject(root);
    if (existing) { out.push({ root, name, group: existing.group_id, set_by: existing.set_by, evidence: '이미 지정됨(그대로 둠)', changed: false }); continue; }
    let group = null, setBy = null, evidence = '';
    if (userAssign[root]) { group = userAssign[root]; setBy = 'user'; evidence = '사용자 확인'; }
    else if (nameAssign[root]) { group = nameAssign[root]; setBy = 'migration'; evidence = '대화 이름 근거'; }
    else {
      const files = editQ.all(root, ...EDIT_ACTIONS).map(r => r.file);
      if (files.length < AUTO_MIN_REFS) continue;
      const count = new Map();
      for (const f of files) { const g = groupIdOf(f); if (g) count.set(g, (count.get(g) || 0) + 1); }
      let best = null, n = 0;
      for (const [g, c] of count) if (c > n) { best = g; n = c; }
      if (!best || n / files.length < AUTO_SHARE) continue;
      group = best; setBy = 'auto'; evidence = `고친 파일 기록 ${files.length}건 중 ${n}건(${Math.round(100 * n / files.length)}%)`;
    }
    if (!registry.group(group)) { log(`기록 정정: ${short(root)} → ${group} 지정 건너뜀(프로젝트 없음)`); continue; }
    registry.setConvProject(root, group, setBy);
    out.push({ root, name, group, set_by: setBy, evidence, changed: true });
  }
  return out;
}

async function fillTurnsAndLinks({ db, tc, registry }) {
  let turns = 0;
  const rows = typeof registry.convs === 'function' ? registry.convs() : db.prepare('SELECT conv_root, group_id FROM conv_projects').all();
  for (const c of rows) turns += Number(tc.setProjectForConversation(c.conv_root, c.group_id)) || 0;
  let after = 0, scanned = 0, created = 0;
  for (;;) {
    const r = tc.backfillLinks({ limit: LINK_CHUNK, after });
    scanned += r.scanned; created += r.created; after = r.last;
    if (r.done || !r.scanned) break;
    await tick();
  }
  return { turns, linksScanned: scanned, linksCreated: created };
}

function turnRef(t) { return t ? String(t.vcs_id || t.id) : null; }

async function correctCommits({ db, repos, names, log }) {
  const stats = { repos: 0, reposFailed: 0, commits: 0, corrected: 0, newRows: 0, files: 0, ok: 0, actual: 0, unknown: 0, projectFileSkipped: 0, projectFileOnly: 0, runMissing: 0 };
  const list = [];
  if (!hasTable(db, 'runs')) return { stats, list };
  // Prefix range on the primary key (an index SEARCH; LIKE would scan runs once per commit). run8 is lowercase hex.
  const runQ = db.prepare('SELECT id, started, initial FROM runs WHERE id >= ? AND id < ? ORDER BY started DESC');
  const turnByVcs = db.prepare('SELECT id, vcs_id, conv_root FROM tc_turns WHERE vcs_id=? ORDER BY started_at DESC LIMIT 1');
  const turnByJob = db.prepare('SELECT id, vcs_id, conv_root FROM tc_turns WHERE job_id=? ORDER BY started_at DESC LIMIT 1');
  const editedBy = db.prepare(`SELECT 1 FROM tc_file_refs WHERE turn_id=? AND file_key=? AND action IN (${EDIT_ACTIONS.map(() => '?').join(',')}) LIMIT 1`);
  const editorsIn = db.prepare(`SELECT DISTINCT t.id, t.vcs_id, t.conv_root FROM tc_file_refs r JOIN tc_turns t ON t.id=r.turn_id
    WHERE r.file_key=? AND r.action IN (${EDIT_ACTIONS.map(() => '?').join(',')}) AND r.at>? AND r.at<=? AND t.id<>? ORDER BY t.started_at`);
  const ins = db.prepare(`INSERT OR IGNORE INTO record_corrections(id, kind, target, named_turn, actual_json, unknown_json, note, at) VALUES(?,?,?,?,?,?,?,?)`);
  const label = root => (root ? `${names.get(root) || '(이름 없음)'}(${short(root)})` : '(대화 미상)');
  for (const repo of repos || []) {
    if (!repo || !repo.folder) continue;
    let commits;
    try {
      if (!fs.existsSync(repo.folder)) throw new Error('폴더가 없습니다');
      commits = await autoPushCommits(repo.folder);
    } catch (e) { stats.reposFailed++; log(`기록 정정: ${repo.projectId || repo.folder} git log 실패: ${e.message}`); continue; }
    stats.repos++;
    for (let i = 0; i < Math.min(commits.length, MAX_COMMITS); i++) {
      const c = commits[i], prev = commits[i + 1] || null;
      stats.commits++;
      const runs = runQ.all(c.run8, c.run8 + '\uffff');
      const run = runs.find(r => String(r.started) <= c.eff) || runs[0] || null;
      let turn = null;
      if (run) {
        turn = turnByVcs.get(run.id) || null;
        if (!turn) { let job = null; try { job = JSON.parse(run.initial || '{}').job || null; } catch { job = null; } if (job) turn = turnByJob.get(String(job)) || null; }
      } else stats.runMissing++;
      // lower bound: the previous auto-push commit of the repo; for the oldest one, the run's start, else a day before
      const lower = prev ? prev.eff : run && run.started ? String(run.started) : new Date(Date.parse(c.at) - 86400000).toISOString();
      const actual = {}, unknown = [];
      let okN = 0, real = 0;
      for (const f of c.files) {
        if (path.posix.basename(f) === PROJECT_FILE) { stats.projectFileSkipped++; continue; }
        real++; stats.files++;
        const key = fileKey(path.join(repo.folder, f));
        if (turn && editedBy.get(turn.id, key, ...EDIT_ACTIONS)) { okN++; stats.ok++; continue; }
        const eds = editorsIn.all(key, ...EDIT_ACTIONS, lower, c.eff, turn ? turn.id : '');
        if (eds.length) { actual[f] = eds.map(t => ({ turn: turnRef(t), conv: t.conv_root || null, convName: (t.conv_root && names.get(t.conv_root)) || null })); stats.actual++; }
        else { unknown.push(f); stats.unknown++; }
      }
      if (!real && c.files.length) stats.projectFileOnly++;
      if (okN === real) continue;
      stats.corrected++;
      const actualConvs = [...new Set(Object.values(actual).flat().map(a => a.conv))];
      const note = `이름: ${turn ? label(turn.conv_root) : run ? '(턴 기록 없음)' : '(run 없음)'} · 실제: ${actualConvs.length ? actualConvs.map(label).join(', ') : '(찾지 못함)'}${unknown.length ? ` · 출처 불명 ${unknown.length}개` : ''}`;
      const row = { sha: c.sha, repo: repo.projectId || repo.folder, subject: c.subject, at: c.at, run8: c.run8, namedTurn: turnRef(turn), namedConv: turn ? turn.conv_root || null : null,
        namedConvName: turn && turn.conv_root ? names.get(turn.conv_root) || null : null, ok: okN, actual, unknown, note };
      list.push(row);
      const r = ins.run('auto-push-commit:' + c.sha, 'auto-push-commit', c.sha, row.namedTurn, JSON.stringify(actual), JSON.stringify(unknown), note, now());
      stats.newRows += Number(r.changes) || 0;
      if (i % 20 === 19) await tick();
    }
  }
  return { stats, list };
}

// Run records written before attribution (no '$.attribution' in initial or final) took final.changes as the whole folder diff over
// the turn's time window, so they can list other turns' files. Check the newest MAX_RUNS of them against the turns' file refs.
async function correctRuns({ db, names }) {
  const stats = { checked: 0, noTurn: 0, noChanges: 0, files: 0, ok: 0, actual: 0, unknown: 0, projectFileSkipped: 0, corrected: 0, newRows: 0 };
  const list = [];
  if (!hasTable(db, 'runs')) return { stats, list };
  const runs = db.prepare(`SELECT id, folder, started, json_extract(initial,'$.job') job, json_extract(final,'$.at') final_at,
      json_extract(final,'$.changes') changes FROM runs
    WHERE final IS NOT NULL AND json_extract(initial,'$.attribution') IS NULL AND json_extract(final,'$.attribution') IS NULL
    ORDER BY started DESC, rowid DESC LIMIT ?`).all(MAX_RUNS);
  const turnByVcs = db.prepare('SELECT id, vcs_id, conv_root FROM tc_turns WHERE vcs_id=? ORDER BY started_at DESC LIMIT 1');
  const turnByJob = db.prepare('SELECT id, vcs_id, conv_root FROM tc_turns WHERE job_id=? ORDER BY started_at DESC LIMIT 1');
  const editedBy = db.prepare(`SELECT 1 FROM tc_file_refs WHERE turn_id=? AND file_key=? AND action IN (${EDIT_ACTIONS.map(() => '?').join(',')}) LIMIT 1`);
  const editorsIn = db.prepare(`SELECT DISTINCT t.id, t.vcs_id, t.conv_root FROM tc_file_refs r JOIN tc_turns t ON t.id=r.turn_id
    WHERE r.file_key=? AND r.action IN (${EDIT_ACTIONS.map(() => '?').join(',')}) AND r.at>=? AND r.at<=? AND t.id<>? ORDER BY t.started_at`);
  const ins = db.prepare(`INSERT OR IGNORE INTO record_corrections(id, kind, target, named_turn, actual_json, unknown_json, note, at) VALUES(?,?,?,?,?,?,?,?)`);
  const label = root => (root ? `${names.get(root) || '(이름 없음)'}(${short(root)})` : '(대화 미상)');
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i];
    stats.checked++;
    if (i % 50 === 49) await tick();
    const turn = turnByVcs.get(run.id) || (run.job ? turnByJob.get(String(run.job)) : null) || null;
    if (!turn) { stats.noTurn++; continue; }
    let changes = [];
    try { changes = JSON.parse(run.changes || '[]'); } catch { changes = []; }
    const files = [...new Set((Array.isArray(changes) ? changes : []).map(c => c && c.file).filter(f => typeof f === 'string' && f))];
    if (!files.length) { stats.noChanges++; continue; }
    // the run was open from its start (runs.started: the job's start or the row's creation) to final.at
    const lower = String(run.started), upper = run.final_at ? String(run.final_at) : now();
    const actual = {}, unknown = [];
    let okN = 0, real = 0;
    for (const f of files) {
      if (path.posix.basename(f.replace(/\\/g, '/')) === PROJECT_FILE) { stats.projectFileSkipped++; continue; }
      real++; stats.files++;
      const key = fileKey(path.join(run.folder, f));
      if (editedBy.get(turn.id, key, ...EDIT_ACTIONS)) { okN++; stats.ok++; continue; }
      const eds = editorsIn.all(key, ...EDIT_ACTIONS, lower, upper, turn.id);
      if (eds.length) { actual[f] = eds.map(t => ({ turn: turnRef(t), conv: t.conv_root || null, convName: (t.conv_root && names.get(t.conv_root)) || null })); stats.actual++; }
      else { unknown.push(f); stats.unknown++; }
    }
    if (okN === real) continue;
    stats.corrected++;
    const actualConvs = [...new Set(Object.values(actual).flat().map(a => a.conv))];
    const note = `이름: ${label(turn.conv_root)} · 실제: ${actualConvs.length ? actualConvs.map(label).join(', ') : '(찾지 못함)'}${unknown.length ? ` · 출처 불명 ${unknown.length}개` : ''}`;
    const row = { run: run.id, run8: short(run.id), namedTurn: turnRef(turn), namedConv: turn.conv_root || null,
      namedConvName: turn.conv_root ? names.get(turn.conv_root) || null : null, ok: okN, actual, unknown, note };
    list.push(row);
    const r = ins.run('run-changes:' + run.id, 'run-changes', run.id, row.namedTurn, JSON.stringify(actual), JSON.stringify(unknown), note, now());
    stats.newRows += Number(r.changes) || 0;
  }
  return { stats, list };
}

function reportText(rep) {
  const L = [];
  const s = rep.counts;
  L.push('# 지난 기록 정정 보고서 (records-v1)', '', `- 실행 시각: ${rep.at}`, '- **git 기록은 고치지 않았습니다.** 커밋 메시지·이력은 그대로이고, 정정 내용은 DB의 `record_corrections` 표에만 남겼습니다.', '');
  L.push('## 숫자', '',
    `- 대화 지정: 새로 ${s.assignedNew}개 (사용자 ${s.byUser} · 이름 근거 ${s.byName} · 자동 ${s.byAuto}), 이미 지정되어 그대로 둔 대화 ${s.kept}개`,
    `- 프로젝트를 채운 턴: ${s.turnsFilled}개`,
    `- 대화 간 연결: 파일 참조 ${s.linksScanned}건 확인, 연결 ${s.linksCreated}개 추가`,
    `- 자동 커밋 대조: 저장소 ${s.repos}개(실패 ${s.reposFailed}), 커밋 ${s.commits}개, 파일 ${s.files}개 (맞음 ${s.ok} · 다른 턴 ${s.actual} · 출처 불명 ${s.unknown})`,
    `- 정정 기록한 커밋: ${s.corrected}개 (새 행 ${s.newRows}개)`,
    `- 건너뛴 .agentchat-project.json: ${s.projectFileSkipped}건 (그 파일만 바뀐 커밋 ${s.projectFileOnly}개)`,
    `- run을 찾지 못한 커밋: ${s.runMissing}개`, '');
  L.push('## 대화 지정', '');
  if (!rep.assignments.length) L.push('- 없음');
  for (const a of rep.assignments) L.push(`- ${a.name || '(이름 없음)'} (${short(a.root)}) → ${a.group} · ${a.set_by} · ${a.evidence}`);
  L.push('', '## 정정한 커밋', '');
  if (!rep.corrections.length) L.push('- 없음');
  for (const c of rep.corrections) {
    L.push(`- ${short(c.sha)} (${c.repo}) "${c.subject}" · 이름의 턴 ${c.namedTurn ? 'v' + short(c.namedTurn) : '(없음)'} · 대화 ${c.namedConv ? (c.namedConvName || '(이름 없음)') + '(' + short(c.namedConv) + ')' : '(미상)'} · 맞는 파일 ${c.ok}개`);
    for (const [f, ts] of Object.entries(c.actual)) L.push(`  - ${f} → ${ts.map(t => 'v' + short(t.turn) + ' ' + (t.convName || '(이름 없음)') + '(' + short(t.conv) + ')').join(', ')}`);
    for (const f of c.unknown) L.push(`  - ${f} → 출처 불명`);
  }
  const rs = rep.runCounts || {};
  const rl = rep.runCorrections || [];
  L.push('', '## 작업 버전 정정', '',
    `- 확인한 작업 버전(귀속 기록 이전, 최근 ${MAX_RUNS}개까지): ${rs.checked || 0}개 · 턴 기록 없어 건너뜀 ${rs.noTurn || 0}개 · 바뀐 파일 없음 ${rs.noChanges || 0}개`,
    `- 파일 ${rs.files || 0}개 (맞음 ${rs.ok || 0} · 다른 턴 ${rs.actual || 0} · 출처 불명 ${rs.unknown || 0}), 건너뛴 .agentchat-project.json ${rs.projectFileSkipped || 0}건`,
    `- 정정 기록한 작업 버전: ${rs.corrected || 0}개 (새 행 ${rs.newRows || 0}개)`, '');
  if (!rl.length) L.push('- 없음');
  for (const c of rl.slice(0, REPORT_RUN_ROWS)) {
    L.push(`- ${c.run8} · 이름의 턴 ${c.namedTurn ? 'v' + short(c.namedTurn) : '(없음)'} · 대화 ${c.namedConv ? (c.namedConvName || '(이름 없음)') + '(' + short(c.namedConv) + ')' : '(미상)'} · 맞는 파일 ${c.ok}개`);
    for (const [f, ts] of Object.entries(c.actual)) L.push(`  - ${f} → ${ts.map(t => 'v' + short(t.turn) + ' ' + (t.convName || '(이름 없음)') + '(' + short(t.conv) + ')').join(', ')}`);
    if (c.unknown.length) L.push(`  - 출처 불명 ${c.unknown.length}개: ${c.unknown.slice(0, 5).join(', ')}${c.unknown.length > 5 ? ' …' : ''}`);
  }
  if (rl.length > REPORT_RUN_ROWS) L.push(`- …그 밖에 ${rl.length - REPORT_RUN_ROWS}개는 DB의 record_corrections(kind 'run-changes')에 있습니다.`);
  L.push('');
  return L.join('\n');
}

async function runRecordsMigration({ db, tc, registry, conversations = [], repos = [], stateDir, log = () => {}, seed = null, userAssign = null, nameAssign = null } = {}) {
  const say = m => { try { log(m); } catch {} };
  const local = readLocalSeed(); // seed and assignments not given here come from projects.local.json
  try {
    if (!db) throw new Error('DB가 없습니다');
    ensureTables(db);
  } catch (e) { say('기록 정정: 준비 실패: ' + e.message); return null; }
  // A. seed of the project registry, once
  if (!applied(db, 'projects-seed-v1')) {
    try { const r = registry.seed(seed || local.seed); markApplied(db, 'projects-seed-v1', JSON.stringify(r)); say(`등록부 시드: 그룹 ${r.groups} · 경로 ${r.paths}`); }
    catch (e) { say('등록부 시드 실패: ' + e.message); return null; }
  }
  if (applied(db, 'records-v1')) return null;
  // B. records
  try {
    const names = convNames(conversations);
    // No yield before the assignment scan: the server starts this inside its listen callback so the
    // short synchronous part (seed, assignments) is done before the first request is answered.
    const assigns = assignConversations({ db, registry, conversations, log: say, userAssign: userAssign || local.userAssign, nameAssign: nameAssign || local.nameAssign });
    await tick();
    const fill = await fillTurnsAndLinks({ db, tc, registry });
    const { stats, list } = await correctCommits({ db, repos, names, log: say });
    await tick();
    const runFix = await correctRuns({ db, names });
    const changed = assigns.filter(a => a.changed);
    const rep = {
      at: now(),
      counts: { assignedNew: changed.length, byUser: changed.filter(a => a.set_by === 'user').length, byName: changed.filter(a => a.set_by === 'migration').length,
        byAuto: changed.filter(a => a.set_by === 'auto').length, kept: assigns.length - changed.length, turnsFilled: fill.turns, linksScanned: fill.linksScanned, linksCreated: fill.linksCreated, ...stats },
      runCounts: runFix.stats, runCorrections: runFix.list,
      assignments: assigns, corrections: list, gitUntouched: true, reportPath: null, text: '',
    };
    rep.text = reportText(rep);
    if (stateDir) {
      try { fs.mkdirSync(stateDir, { recursive: true }); rep.reportPath = path.join(stateDir, REPORT_FILE); fs.writeFileSync(rep.reportPath, rep.text); }
      catch (e) { say('기록 정정: 보고서 파일 쓰기 실패: ' + e.message); rep.reportPath = null; }
    }
    markApplied(db, 'records-v1', rep.text);
    say(`기록 정정 끝: 대화 지정 ${changed.length} · 턴 ${fill.turns} · 연결 ${fill.linksCreated} · 정정 커밋 ${stats.corrected} · 정정 작업 버전 ${runFix.stats.corrected}`);
    return rep;
  } catch (e) {
    say('기록 정정 실패(다음 시작 때 다시 시도): ' + (e && e.stack || e));
    return null;
  }
}

// ---------- CLI dry run on a copy of the DB ----------
async function cli(argv) {
  const arg = n => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : null; };
  const dbPath = arg('--db'), stateDir = arg('--state'), url = arg('--sessions-url');
  if (!dbPath || !stateDir) { console.error('사용법: node src/projects/records-migration.js --db <copy.sqlite> --state <dir> [--sessions-url URL]'); process.exit(2); }
  const { DatabaseSync } = require('node:sqlite');
  const { TurnContext } = require('../studio/ops/turn-context');
  const { ProjectRegistry } = require('./project-registry');
  const db = new DatabaseSync(path.resolve(dbPath));
  db.exec('PRAGMA busy_timeout=15000;');
  const tc = new TurnContext({ db, objects: require('../studio/core/studio-objects') });
  const registry = new ProjectRegistry(db);
  let conversations = [];
  if (url) {
    const r = await fetch(url, { method: 'GET' });
    if (!r.ok) throw new Error('세션 목록 실패: HTTP ' + r.status);
    const j = await r.json();
    conversations = (j.sessions || []).map(s => ({ root: s.root, name: s.name, cwd: s.cwd, sessions: s.members || [s.root] }));
  }
  const repos = hasTable(db, 'registered_projects')
    ? db.prepare('SELECT project_id, folder FROM registered_projects WHERE auto_push=1').all().map(r => ({ projectId: r.project_id, folder: r.folder })) : [];
  const rep = await runRecordsMigration({ db, tc, registry, conversations, repos, stateDir: path.resolve(stateDir), log: m => console.log(m) });
  db.close();
  if (!rep) { console.log('실행하지 않음(이미 적용됐거나 실패)'); process.exitCode = 1; return; }
  console.log('보고서: ' + rep.reportPath);
}

if (require.main === module) cli(process.argv.slice(2)).catch(e => { console.error(e && e.stack || e); process.exit(1); });

module.exports = { runRecordsMigration, fileKey, REPORT_FILE };
