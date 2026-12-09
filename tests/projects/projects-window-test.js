'use strict';
// Token-free test of projects in a running window (docs/en/design/records-by-conversation.md ②): live-view.js as a second instance on port
// 47865 with the fake CLIs of tests/shared-conversation. Covers the project routes (/api/projects, /api/conv-project,
// /api/project-folder), the project chosen for a new conversation, the env every model process gets (AGENT_CHAT_CONV,
// AGENT_CHAT_PROJECT, AGENTS_PROJECT_MAP), the hooks' map (state/project-map.json) and turn_context's scope=project and op=refs.
// No model is called; production is not touched (everything lives in a temp folder).
// Usage: node tests/projects/projects-window-test.js [path to a live-view.js]      Exit code 0 = all checks passed.
const { spawn } = require('child_process');
const http = require('http'), fs = require('fs'), os = require('os'), path = require('path');
const FILE = path.resolve(process.argv[2] || path.join(__dirname, '..', '..', 'src', 'server', 'live-view.js'));
const WRAP = path.join(__dirname, '..', 'shared-conversation', 'instance.js');
const PORT = 47865;
const ST = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-proj-'));
const WORK = path.join(ST, 'work'), OTHER = path.join(ST, 'other'), BASE = path.join(ST, 'base');
for (const d of [WORK, OTHER, BASE, path.join(ST, 'state')]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(WORK, 'a.js'), "function alpha() {\n  return 1;\n}\n");
fs.writeFileSync(path.join(ST, 'state', 'webchat-sessions.json'), JSON.stringify({ byFolder: {}, settings: { autoName: false, snapshots: false, codexRunner: 'exec' } }));
const SEED_FILE = path.join(ST, 'projects.local.json'); // a seed as projects.local.json holds it (src/projects/local-seed.js)
fs.writeFileSync(SEED_FILE, JSON.stringify({ seed: [{ id: 'studio', name: 'Studio', parent: null, paths: [[path.join(ST, 'seed-studio'), 'main', null]] }, { id: 'terminal', name: 'Terminal', parent: null, paths: [[path.join(ST, 'seed-terminal'), 'main', null]] }, { id: 'navi', name: 'Navi', parent: 'terminal', paths: [[path.join(ST, 'seed-navi'), 'main', null]] }] }));
const ENV_KEYS = ['AGENT_CHAT_CONV', 'AGENT_CHAT_PROJECT', 'AGENTS_PROJECT_MAP'];
const fake = cfg => fs.writeFileSync(path.join(ST, 'fake.json'), JSON.stringify({ args: true, env: ENV_KEYS, ...cfg }));

let failed = 0; const out = [];
const check = (name, ok, detail) => { out.push(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : '  <- ' + detail}`); if (!ok) failed++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const call = (method, pth, body, headers) => new Promise(resolve => {
  const d = body === undefined ? null : JSON.stringify(body);
  const r = http.request({ host: '127.0.0.1', port: PORT, path: pth, method, headers: { 'Content-Type': 'application/json', ...(headers || { 'X-Agent-Chat': '1' }), ...(d ? { 'Content-Length': Buffer.byteLength(d) } : {}) }, timeout: 20000 }, x => { let s = ''; x.on('data', c => s += c); x.on('end', () => { let j = null; try { j = JSON.parse(s); } catch (e) { /* not json */ } resolve({ status: x.statusCode, json: j }); }); });
  r.on('error', e => resolve({ status: 0, error: e.code })); r.on('timeout', () => { r.destroy(); resolve({ status: 0, error: 'timeout' }); });
  if (d) r.write(d); r.end();
});
const events = [];
function listen() {
  http.get({ host: '127.0.0.1', port: PORT, path: '/api/events' }, res => {
    let buf = '';
    res.on('data', d => { buf += d.toString('utf8'); let i; while ((i = buf.indexOf('\n\n')) >= 0) { const chunk = buf.slice(0, i); buf = buf.slice(i + 2); const ev = (chunk.match(/^event: (.*)$/m) || [])[1]; const data = (chunk.match(/^data: (.*)$/m) || [])[1]; if (!ev) continue; try { events.push({ ev, d: JSON.parse(data) }); } catch (e) { /* skip */ } } });
    res.on('error', () => {});
  }).on('error', () => {});
}
const until = async (pred, ms) => { const t0 = Date.now(); while (Date.now() - t0 < (ms || 30000)) { const hit = await pred(); if (hit) return hit; await sleep(80); } return null; };
const envOf = jobId => { try { return fs.readFileSync(path.join(ST, 'fake-env.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(x => x.job === jobId).map(x => x.env).pop() || null; } catch (e) { return null; } };
async function send(body) {
  const from = events.length;
  const r = await call('POST', '/api/send', { agent: 'claude', cwd: WORK, mode: 'readonly', resume: false, ...body });
  const id = r.json && r.json.jobId;
  const done = await until(() => events.slice(from).find(e => e.ev === 'job.done' && e.d.jobId === id), 30000);
  const sess = events.slice(from).find(e => e.ev === 'job.session' && e.d.jobId === id);
  await sleep(300);
  return { id, done: done && done.d, sessionId: (done && done.d.sessionId) || (sess && sess.d.sessionId) || null, error: r.json && r.json.error };
}
const projects = () => call('GET', '/api/projects').then(r => r.json || {});
const post = (p, b) => call('POST', p, b).then(r => ({ status: r.status, ...(r.json || {}) }));

(async () => {
  if ((await call('GET', '/api/meta')).status !== 0) { console.error(`port ${PORT} is already in use on this PC; stop whatever uses it and run again`); process.exit(2); }
  const server = spawn(process.execPath, [WRAP, FILE, String(PORT)], { cwd: os.homedir(), env: { ...process.env, SHARED_TEST_DIR: ST, AGENTCHAT_PROJECTS_SEED: SEED_FILE }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let log = ''; server.stdout.on('data', d => { log += d; }); server.stderr.on('data', d => { log += d; });
  const up = await until(() => new RegExp(':' + PORT).test(log), 20000);
  if (!up) { console.error('the test instance did not start:\n' + log.slice(-800)); try { server.kill(); } catch (e) { /* gone */ } process.exit(2); }
  listen();
  try {
    // ---- the start-up work (seed, records correction) ends and the map exists ----
    const idle = await until(async () => { const m = await call('GET', '/api/meta'); return m.json && !m.json.busy; }, 20000);
    check('start-up records work ends (busy clears)', !!idle, 'still busy');
    const map0 = await until(() => fs.existsSync(path.join(ST, 'state', 'project-map.json')), 8000);
    check('project-map.json is written at start', !!map0, 'no file');

    // ---- GET /api/projects ----
    let p = await projects();
    check('GET /api/projects answers groups, convs, collisions, conversations, roles', Array.isArray(p.groups) && Array.isArray(p.convs) && Array.isArray(p.collisions) && Array.isArray(p.conversations) && Array.isArray(p.roles), JSON.stringify(p).slice(0, 200));
    check('the seed ran once (studio, navi under terminal)', p.groups.some(g => g.id === 'studio') && (p.groups.find(g => g.id === 'navi') || {}).parent === 'terminal', p.groups.map(g => g.id).join(','));

    // ---- write rules: the same header rule as the other write routes ----
    const noHeader = await call('POST', '/api/projects', { op: 'upsertGroup', name: 'x' }, {});
    check('POST without X-Agent-Chat is refused (403)', noHeader.status === 403, noHeader.status);

    // ---- groups and paths ----
    const a = await post('/api/projects', { op: 'upsertGroup', name: 'Test Alpha' });
    check('a new project gets an id from its name', a.ok && a.result && a.result.id === 'test-alpha', JSON.stringify(a));
    const kid = await post('/api/projects', { op: 'upsertGroup', name: '하위 시험' });
    const kidId = kid.result && kid.result.id;
    check('a Hangul-only name gets a generated id', kid.ok && /^p-[0-9a-f]{6}$/.test(kidId || ''), JSON.stringify(kid));
    const par = await post('/api/projects', { op: 'upsertGroup', id: kidId, parent: 'test-alpha' });
    check('setting a parent keeps the name', par.ok && par.result.parent === 'test-alpha' && par.result.name === '하위 시험', JSON.stringify(par));
    const ren = await post('/api/projects', { op: 'upsertGroup', id: kidId, name: '하위 시험 2' });
    check('renaming keeps the parent', ren.ok && ren.result.parent === 'test-alpha' && ren.result.name === '하위 시험 2', JSON.stringify(ren));
    const ap = await post('/api/projects', { op: 'addPath', group: 'test-alpha', folder: WORK, role: 'main' });
    check('addPath registers a folder', ap.ok && ap.result && ap.result.group_id === 'test-alpha', JSON.stringify(ap));
    const ap2 = await post('/api/projects', { op: 'addPath', group: kidId, folder: OTHER, role: 'variant' });
    check('addPath with a role', ap2.ok && ap2.result.role === 'variant', JSON.stringify(ap2));
    const rel = await post('/api/projects', { op: 'addPath', group: 'test-alpha', folder: 'relative/dir' });
    check('a relative folder is refused', rel.status === 400 && /절대 경로/.test(rel.error || ''), JSON.stringify(rel));
    const badRole = await post('/api/projects', { op: 'addPath', group: 'test-alpha', folder: OTHER, role: 'boss' });
    check('an unknown role is refused with the registry message', badRole.status === 400 && /역할/.test(badRole.error || ''), JSON.stringify(badRole));
    const rmA = await post('/api/projects', { op: 'removeGroup', id: 'test-alpha' });
    check('a project with folders cannot be removed (Korean message)', rmA.status === 400 && /지울 수 없습니다/.test(rmA.error || ''), JSON.stringify(rmA));
    const unk = await post('/api/projects', { op: 'explode' });
    check('an unknown op is refused', unk.status === 400 && unk.error, JSON.stringify(unk));
    p = await projects();
    const ga = p.groups.find(g => g.id === 'test-alpha'), gk = p.groups.find(g => g.id === kidId);
    check('GET shows the folders and the parent', ga && ga.paths.some(x => x.role === 'main') && gk && gk.parent === 'test-alpha' && gk.paths.some(x => x.role === 'variant'), JSON.stringify({ ga, gk }).slice(0, 300));

    // ---- a turn in a project folder: env and turn record ----
    fake({ tools: [{ name: 'Edit', input: { file_path: path.join(WORK, 'a.js'), old_string: 'return 1', new_string: 'return 2' }, output: 'ok' }] });
    const t1 = await send({ text: '첫 대화 편집 작업' });
    check('a fake Claude turn finishes', t1.done && t1.done.ok, JSON.stringify(t1).slice(0, 200));
    const e1 = envOf(t1.id);
    check('the Claude process gets the three env vars', e1 && ENV_KEYS.every(k => k in e1), JSON.stringify(e1));
    check('AGENT_CHAT_PROJECT is the folder project', e1 && e1.AGENT_CHAT_PROJECT === 'test-alpha', JSON.stringify(e1));
    check('AGENT_CHAT_CONV is empty for a brand-new conversation', e1 && e1.AGENT_CHAT_CONV === '', JSON.stringify(e1));
    check('AGENTS_PROJECT_MAP names the state folder map', e1 && path.resolve(e1.AGENTS_PROJECT_MAP || '') === path.resolve(ST, 'state', 'project-map.json'), JSON.stringify(e1));
    const root1 = t1.sessionId;
    const t2 = await send({ text: '이어서', sessionId: root1, resume: true });
    const e2 = envOf(t2.id);
    check('a resumed turn gets AGENT_CHAT_CONV = the conversation root', e2 && e2.AGENT_CHAT_CONV === root1 && e2.AGENT_CHAT_PROJECT === 'test-alpha', JSON.stringify(e2));

    // ---- a new conversation with a chosen project ----
    fake({ tools: [{ name: 'Read', input: { file_path: path.join(WORK, 'a.js') }, output: "function alpha() {\n  return 2;\n}" }] });
    const t3 = await send({ text: '둘째 대화 읽기', project: kidId });
    const e3 = envOf(t3.id);
    check('the chosen project reaches the CLI env of a new conversation', e3 && e3.AGENT_CHAT_PROJECT === kidId, JSON.stringify(e3));
    const root2 = t3.sessionId;
    p = await projects();
    const c2 = p.convs.find(c => c.conv_root === root2);
    check('the chosen project is assigned once the root is known (set_by user)', c2 && c2.group_id === kidId && c2.set_by === 'user', JSON.stringify(p.convs));
    const conv1 = p.conversations.find(c => c.root === root1);
    check('GET conversations carry the folder project of an unassigned conversation', conv1 && conv1.project === 'test-alpha' && conv1.set_by === null, JSON.stringify(conv1));
    const gk2 = p.groups.find(g => g.id === kidId), ga2 = p.groups.find(g => g.id === 'test-alpha');
    check('groups count their conversations', gk2 && gk2.convCount === 1 && ga2 && ga2.convCount >= 1, JSON.stringify({ k: gk2 && gk2.convCount, a: ga2 && ga2.convCount }));

    // ---- turn_context: scope=project and op=refs ----
    const toc = (await call('GET', '/api/turns?' + new URLSearchParams({ op: 'toc', scope: 'project', conv: root2 }))).json || {};
    check('/api/turns accepts scope=project', toc.scope === 'project' && Array.isArray(toc.lines), JSON.stringify(toc).slice(0, 200));
    check('scope=project shows the family (parent project conversation too)', toc.lines && toc.lines.length >= 3 && toc.lines.some(l => /첫 대화/.test(l)), JSON.stringify(toc.lines));
    // the first turn of conversation 2 read a.js, which conversation 1 had edited: its newest version references conversation 1
    const v2 = ((await call('GET', '/api/turns?' + new URLSearchParams({ op: 'toc', conv: root2 }))).json || {}).lines?.map(l => (l.match(/^(v[0-9a-f]+)/) || [])[1]).filter(Boolean).pop();
    await projects(); // the window learns the conversation names (turn-context labels other conversations with them)
    const refs = (await call('GET', '/api/turns?' + new URLSearchParams({ op: 'refs', ref: v2 || 'v0000' }))).json || {};
    check('/api/turns accepts op=refs', !refs.error && Array.isArray(refs.lines), JSON.stringify(refs).slice(0, 200));
    check('op=refs names the other conversation', (refs.lines || []).some(l => /참조:/.test(l) && /첫 대화/.test(l)), JSON.stringify(refs.lines));
    const badOp = (await call('GET', '/api/turns?op=nope')).json || {};
    check('an unknown op lists refs among the supported ones', /refs/.test(badOp.error || ''), JSON.stringify(badOp));

    // ---- /api/conv-project ----
    const asg = await post('/api/conv-project', { root: root1, group: kidId });
    check('conv-project assigns a conversation', asg.ok && asg.conv && asg.conv.group_id === kidId && asg.conv.set_by === 'user', JSON.stringify(asg));
    const tcRows = (await call('GET', '/api/turns?' + new URLSearchParams({ op: 'toc', scope: 'project', conv: root1, project: kidId }))).json || {};
    check('/api/turns takes an explicit project', tcRows.scope === 'project' && Array.isArray(tcRows.lines), JSON.stringify(tcRows).slice(0, 200));
    const unasg = await post('/api/conv-project', { root: root1, group: null });
    p = await projects();
    check('conv-project with group null removes the assignment', unasg.ok && !p.convs.some(c => c.conv_root === root1), JSON.stringify(p.convs));
    const badAsg = await post('/api/conv-project', { root: root1, group: 'no-such-project' });
    check('assigning an unknown project is refused', badAsg.status === 400 && /프로젝트가 없습니다/.test(badAsg.error || ''), JSON.stringify(badAsg));

    // ---- /api/project-folder ----
    const mk = await post('/api/project-folder', { group: 'test-alpha', name: '한글폴더', base: BASE });
    check('project-folder creates a folder with an ASCII tail for a Hangul name', mk.ok && mk.folder === path.join(BASE, '한글폴더-test-alpha') && fs.existsSync(mk.folder), JSON.stringify(mk));
    const mk2 = await post('/api/project-folder', { group: 'test-alpha', name: 'plain-name', base: BASE });
    check('an ASCII name is kept as is', mk2.ok && mk2.folder === path.join(BASE, 'plain-name'), JSON.stringify(mk2));
    const again = await post('/api/project-folder', { group: 'test-alpha', name: 'plain-name', base: BASE });
    check('an existing folder is refused', again.status === 409 && again.error, JSON.stringify(again));
    const aux = await post('/api/project-folder', { group: 'test-alpha', name: 'aux', base: BASE });
    check('a Windows reserved name is refused', aux.status === 400 && /Windows/.test(aux.error || '') && !fs.existsSync(path.join(BASE, 'aux-test-alpha')), JSON.stringify(aux));
    const sep = await post('/api/project-folder', { group: 'test-alpha', name: 'a/b', base: BASE });
    check('a name with a separator is refused', sep.status === 400 && sep.error, JSON.stringify(sep));
    const noGroup = await post('/api/project-folder', { group: 'nope', name: 'x', base: BASE });
    check('an unknown project is refused', noGroup.status === 400 && /프로젝트가 없습니다/.test(noGroup.error || ''), JSON.stringify(noGroup));
    p = await projects();
    check('the new folder is a main path of the project', (p.groups.find(g => g.id === 'test-alpha') || { paths: [] }).paths.some(x => x.role === 'main' && path.resolve(x.path) === path.resolve(mk.folder || '?')), JSON.stringify(p.groups.find(g => g.id === 'test-alpha')));

    // ---- the hooks' map ----
    await sleep(2600);
    let map = null; try { map = JSON.parse(fs.readFileSync(path.join(ST, 'state', 'project-map.json'), 'utf8')); } catch (e) { /* checked below */ }
    check('project-map.json has version, groups, paths, convs, sessions', map && map.version === 1 && map.groups && Array.isArray(map.paths) && map.convs && map.sessions, JSON.stringify(map).slice(0, 200));
    check('the map knows the groups and their parent', map && map.groups['test-alpha'] && map.groups[kidId] && map.groups[kidId].parent === 'test-alpha', JSON.stringify(map && map.groups).slice(0, 300));
    check('the map carries conversation assignments', map && map.convs[root2] === kidId && !(root1 in map.convs), JSON.stringify(map && map.convs));
    check('the map carries sessions with conversation and project', map && map.sessions[root1] && map.sessions[root1].conv === root1 && map.sessions[root1].project === 'test-alpha' && map.sessions[root2] && map.sessions[root2].project === kidId, JSON.stringify(map && map.sessions));
    check('the map has the new folder path', map && map.paths.some(x => x.group === 'test-alpha' && path.resolve(x.path) === path.resolve(mk.folder || '?')), JSON.stringify(map && map.paths).slice(0, 300));

    // ---- removing ----
    const rmp = await post('/api/projects', { op: 'removePath', folder: OTHER });
    check('removePath', rmp.ok && rmp.result && rmp.result.removed === true, JSON.stringify(rmp));
    await post('/api/conv-project', { root: root2, group: null });
    const rmk = await post('/api/projects', { op: 'removeGroup', id: kidId });
    check('removeGroup of an empty project', rmk.ok && rmk.result && rmk.result.removed === true, JSON.stringify(rmk));
  } catch (e) { check('the test ran to its end', false, e.stack); }
  finally {
    try { server.kill(); } catch (e) { /* gone */ }
    await sleep(400);
    console.log(out.join('\n'));
    console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
    if (failed) console.log('\n--- server log (tail) ---\n' + log.slice(-1500));
    try { fs.rmSync(ST, { recursive: true, force: true }); } catch (e) { /* temp */ }
    process.exit(failed ? 1 : 0);
  }
})();
