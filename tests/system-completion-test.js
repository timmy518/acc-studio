'use strict';
process.env.WORK_STUDIO_UI = '1'; // this suite drives the studio page and its API, which the window keeps closed unless this is set
// End-to-end verification for all 6 completion items:
// 1. Offline GC schema whitelist with automatic_backups + auto_push_log
// 2. AES-256-GCM secret vault + path-only (AGBK03) & encrypted (AGBK02) NAS auto-backup + restart persistence
// 3. Sandbox evaluation dry-run vs live deploy integrity (candidate draft trial binding)
// 4. Multi-model workflow branch handoff (codex -> gate -> claude -> parent sync)
// 5. Real remote cluster worker `kind: 'agent'` execution with Smart HTTP Git inbox roundtrip
// 6. Automatic Git push (`auto_push`) on turn & merge success + history secret scan block
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { once } = require('node:events');
const { execFileSync, spawn } = require('node:child_process');
const { setTimeout: wait } = require('node:timers/promises');

const root = path.join(__dirname, '..');
const { WorkVersions } = require('../src/versions/work-versions');
const { dispatch } = require('../src/studio/core/studio-operations');
const { collectOfflineObjects } = require('../src/studio/ops/studio-ops-health');
const { runWorkflow, runSandboxEvaluation } = require('../src/studio/ops/studio-workflow');
const vault = require('../src/auth/secret-vault');
const { automaticBackups } = require('../src/backup/backup-automatic');
const { verifyAndRestoreBackup } = require('../src/backup/backup-state');
const { createWorker } = require('../src/cluster/worker-agent');

function makeFixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sys-comp-'));
  const area = path.join(tmp, 'projects'), proj = path.join(area, 'demo');
  const state = path.join(tmp, 'state');
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, 'calc.js'), 'exports.val = () => 1;\n');
  fs.writeFileSync(path.join(proj, 'basic.test.js'), "const assert = require('node:assert/strict'); assert.equal(require('./calc').val(), 1);\n");
  fs.writeFileSync(path.join(proj, 'work-context.json'), JSON.stringify({ project_id: 'comp-proj-1' }));
  const v = new WorkVersions(state, area);
  const job0 = { id: 'j0', agent: 'codex', cwd: proj, text: 'init', mode: 'safe' };
  const runId = v.begin(job0, { agent: 'codex' }, {}, 'init', []);
  v.finish(runId, job0, { ok: true, answer: 'done' });
  const rec = v.record(runId);
  return { tmp, area, proj, state, v, rec };
}

test('1. offline GC schema accepts automatic_backups and auto_push_log tables', async () => {
  const fx = makeFixture();
  const nasDir = path.join(fx.tmp, 'nas-share');
  fs.mkdirSync(nasDir, { recursive: true });
  try {
    const ab = automaticBackups(fx.v, { directory: nasDir, passphrase: '', encryptArchive: false }, { start: false });
    ab.stop();
    fx.v.studio.catalog.ensureAutoPushTable(fx.v.db);
    fx.v.db.close();
    const res = collectOfflineObjects(fx.state, { dryRun: true });
    assert.equal(res.dryRun, true);
    assert.equal(typeof res.objects, 'number');
  } finally {
    if (fx.v.db.isOpen) fx.v.db.close();
    fs.rmSync(fx.tmp, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
});

test('2. AES-256-GCM secret vault stores secrets encrypted only, survives restart, and supports both encrypted (AGBK02) and path-only (AGBK03) NAS backups', async () => {
  const fx = makeFixture();
  const nasDir = path.join(fx.tmp, 'nas-backup-dir');
  fs.mkdirSync(nasDir, { recursive: true });
  const testPass = 'VaultTest' + 'Passphrase#2026!';
  const testNasPwd = 'NasLogin' + 'Secret#99!';
  try {
    // Save settings + secrets via vault
    const ab1 = automaticBackups(fx.v, {}, { start: false });
    const st1 = ab1.reconfigure({
      directory: nasDir,
      encryptArchive: true,
      backupPassphrase: testPass,
      nasUsername: 'nasadmin',
      nasPassword: testNasPwd,
      enabled: true
    });
    assert.equal(st1.configured, true);
    assert.equal(st1.ready, true);
    assert.equal(st1.encryptArchive, true);
    assert.equal(st1.hasPassphrase, true);
    assert.equal(st1.hasNasPassword, true);
    assert.ok(st1.vaultKeyId);

    // Plaintext secrets must NEVER appear in backup-settings.json or secrets.enc.json!
    const settingsRaw = fs.readFileSync(vault.backupSettingsPath(fx.state), 'utf8');
    const vaultRaw = fs.readFileSync(vault.vaultPath(fx.state), 'utf8');
    assert.ok(!settingsRaw.includes(testPass), 'backup-settings.json must not contain backup passphrase');
    assert.ok(!settingsRaw.includes(testNasPwd), 'backup-settings.json must not contain NAS password');
    assert.ok(!vaultRaw.includes(testPass), 'secrets.enc.json must not contain plaintext passphrase');
    assert.ok(!vaultRaw.includes(testNasPwd), 'secrets.enc.json must not contain plaintext NAS password');
    // Master key lives outside stateDir
    assert.ok(fs.existsSync(vault.masterKeyPath(fx.state)));
    assert.ok(!vault.masterKeyPath(fx.state).startsWith(fx.state));

    // Decryption works and AAD prevents swapping ciphertexts across keys
    assert.equal(vault.getSecret(fx.state, 'backup.passphrase'), testPass);
    assert.equal(vault.getSecret(fx.state, 'nas.password'), testNasPwd);

    // Simulate server restart (fresh automaticBackups with empty env -> auto-loads persisted config + vault!)
    ab1.stop();
    const ab2 = automaticBackups(fx.v, {}, { start: false });
    assert.equal(ab2.status().ready, true);
    const encRun = await ab2.runNow('enc-test');
    assert.equal(encRun.ok, true);
    assert.equal(encRun.encrypted, true);
    assert.equal(encRun.created.format, 2);
    assert.equal(encRun.verified.ok, true);

    // Switch to path-only mounted NAS mode (no archive encryption password needed!)
    const stPlain = ab2.reconfigure({ directory: nasDir, encryptArchive: false, clearPassphrase: true, enabled: true });
    assert.equal(stPlain.ready, true);
    assert.equal(stPlain.encryptArchive, false);
    assert.equal(stPlain.hasPassphrase, false);
    const plainRun = await ab2.runNow('plain-test');
    assert.equal(plainRun.ok, true);
    assert.equal(plainRun.encrypted, false);
    assert.equal(plainRun.created.format, 3);
    assert.equal(plainRun.verified.ok, true);

    // Tampering with AGBK03 archive is detected by archive-wide SHA-256!
    const bytes = fs.readFileSync(plainRun.backupFile);
    bytes[20] ^= 0xff;
    const badFile = path.join(nasDir, 'tampered.agbackup');
    fs.writeFileSync(badFile, bytes);
    assert.throws(() => verifyAndRestoreBackup({ backupFile: badFile, passphrase: '', dryRun: true }), /체크섬/);
    ab2.stop();
  } finally {
    if (fx.v.db.isOpen) fx.v.db.close();
    fs.rmSync(fx.tmp, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
});

test('3. sandbox dry-run cannot unlock deploy; real sandbox binds candidate draft trial and unlocks deploy on pass', async () => {
  const fx = makeFixture();
  try {
    await dispatch(fx.v.studio, fx.rec, { op: 'init', point: 'after' });
    const d = await dispatch(fx.v.studio, fx.rec, {
      op: 'draft',
      name: 'cand-v1',
      spec: {
        agents: { codex: { instruction: 'be strict' } },
        evaluation: [{ name: 'c1', request: 'say OK', answerIncludes: 'LIVE_OK', requireGatePass: true }]
      }
    });

    // Dry-run returns preview ONLY, never unlocks deploy!
    const dry = await runSandboxEvaluation(fx.v.studio, { projectId: fx.rec.project, draftId: d.id, seedRecord: fx.rec, dryRun: true });
    assert.equal(dry.mode, 'sandbox-dry-run');
    assert.equal(dry.deployEligible, false);
    assert.equal(dry.ok, false);
    assert.throws(() => fx.v.studio.config.deploy(fx.rec.project, { draft: d.id, percent: 100, epoch: 0 }), /실제 실행/);

    // Even if a forged dry-run row had ok=1 in studio_evals, deploy MUST still refuse it!
    fx.v.db.prepare('INSERT INTO studio_evals VALUES(?,?,?,?,?,?,?)')
      .run('forged-eval', fx.rec.project, d.id, null, 1, JSON.stringify({ mode: 'sandbox-dry-run', dryRun: true, deployEligible: false, ok: true }), new Date().toISOString());
    assert.throws(() => fx.v.studio.config.deploy(fx.rec.project, { draft: d.id, percent: 100, epoch: 0 }), /드라이런/);

    // Real sandbox evaluation binds candidate draftId on forkTask via studio_trials & unlocks deploy on pass!
    let boundDraftDuringEval = null;
    const live = await runSandboxEvaluation(fx.v.studio, {
      projectId: fx.rec.project, draftId: d.id, seedRecord: fx.rec, dryRun: false,
      execCase: async ({ task }) => {
        boundDraftDuringEval = fx.v.db.prepare('SELECT draft FROM studio_trials WHERE task=?').get(task.id)?.draft || null;
        return { ok: true, answer: 'LIVE_OK', changedFiles: [] };
      }
    });
    assert.equal(boundDraftDuringEval, d.id, 'isolated eval branch must bind candidate draft');
    assert.equal(live.mode, 'sandbox-live');
    assert.equal(live.deployEligible, true);
    assert.equal(live.ok, true);
    const dep = fx.v.studio.config.deploy(fx.rec.project, { draft: d.id, percent: 100, epoch: 0 });
    assert.equal(dep.stable, d.id);
  } finally {
    if (fx.v.db.isOpen) fx.v.db.close();
    fs.rmSync(fx.tmp, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
});

test('4. multi-model workflow hands off modified sub-branch code across agent -> gate -> reviewer -> parent', async () => {
  const fx = makeFixture();
  try {
    await dispatch(fx.v.studio, fx.rec, { op: 'init', point: 'after' });
    const parentTask = await dispatch(fx.v.studio, fx.rec, { op: 'fork', title: 'wf-parent', owner: 'codex' });
    // Break calc.js initially on parentTask (so gate will FAIL unless codex's sub-branch fix is handed off!)
    await dispatch(fx.v.studio, fx.rec, { op: 'write', task: parentTask.id, expected: parentTask.tip, path: 'calc.js', text: 'exports.val = () => 999;\n' });

    const graph = {
      entry: 'fix',
      nodes: {
        fix: { type: 'agent', agent: 'codex', next: 'verify' },
        verify: { type: 'gate', pass: 'review', fail: 'fix', maxRetries: 0 },
        review: { type: 'agent', agent: 'claude' }
      }
    };

    let reviewerSawCode = '';
    const wfRes = await runWorkflow(fx.v.studio, {
      projectId: fx.rec.project, task: fx.v.studio.task(fx.rec.project, parentTask.id), graph, request: 'fix calc',
      execAgent: async ({ nodeId, node, currentTaskId, currentTip }) => {
        const sub = await dispatch(fx.v.studio, fx.rec, { op: 'fork', owner: node.agent, title: 'DAG-' + nodeId, revision: currentTip, parent: currentTaskId });
        if (nodeId === 'fix') {
          const w = await dispatch(fx.v.studio, fx.rec, { op: 'write', task: sub.id, expected: sub.tip, path: 'calc.js', text: 'exports.val = () => 1;\n' });
          return { ok: true, answer: 'fixed calc.js', taskId: sub.id, tip: w.tip, changedFiles: ['calc.js'] };
        }
        // Reviewer reads calc.js from handed-off revision!
        const readRes = await dispatch(fx.v.studio, fx.rec, { op: 'read', task: sub.id, path: 'calc.js' });
        reviewerSawCode = readRes.text;
        return { ok: true, answer: 'reviewed OK', taskId: sub.id, tip: sub.tip, changedFiles: [] };
      }
    });

    assert.equal(wfRes.ok, true, 'gate must inspect sub-branch fix and pass');
    assert.match(reviewerSawCode, /=> 1;/, 'downstream reviewer must see upstream model changes');
    assert.ok(wfRes.syncedParentTip, 'parent task should receive verified workflow tree');
    const parentAfter = await dispatch(fx.v.studio, fx.rec, { op: 'read', task: parentTask.id, path: 'calc.js' });
    assert.match(parentAfter.text, /=> 1;/);
  } finally {
    if (fx.v.db.isOpen) fx.v.db.close();
    fs.rmSync(fx.tmp, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
});

test('5. remote cluster worker executes real kind=agent task and pushes code back via Smart HTTP Git', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-remote-'));
  const area = path.join(tmp, 'projects'), proj = path.join(area, 'demo');
  fs.mkdirSync(proj, { recursive: true });
  fs.mkdirSync(path.join(tmp, 'materials'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'app.js'), 'exports.v = 1;\n');
  fs.writeFileSync(path.join(proj, 'basic.test.js'), "require('node:assert/strict').ok(true);\n");
  fs.writeFileSync(path.join(proj, 'work-context.json'), JSON.stringify({ project_id: 'remote-wf-proj' }));

  const probe = net.createServer(); probe.listen(0, '127.0.0.1'); await once(probe, 'listening');
  const port = probe.address().port; await new Promise(r => probe.close(r));
  const base = 'http://127.0.0.1:' + port;
  const clusterToken = 'test-cluster-tok-' + Date.now();

  const env = {
    ...process.env, SHARED_TEST_DIR: tmp, WORK_VERSION_AREA: area, WORK_VERSION_LIBRARY: path.join(tmp, 'materials'),
    AGENTS_HANDOFF_DIR: tmp, AGENTS_HANDOFF_PENDING: path.join(tmp, 'pending'),
    LIVE_VIEW_HOST: '127.0.0.1', CLUSTER_TOKEN: clusterToken, CLUSTER_ADVERTISE_URL: base,
    AGENTCHAT_DISABLE_AUTO_PUSH: '1'
  };
  for (const k of ['AGENT_CHAT_LOOP_PID', 'AGENT_CHAT_JOB', 'LIVE_VIEW_PROXY', 'LIVE_VIEW_TOKEN']) delete env[k];
  for (const [vName, bName] of [['CLAUDE_BIN', 'claude'], ['CODEX_BIN', 'codex'], ['AGY_BIN', 'agy']]) {
    env[vName] = path.join(tmp, bName + '.exe');
    fs.closeSync(fs.openSync(env[vName], 'a'));
  }

  let out = '';
  const child = spawn(process.execPath, [path.join(__dirname, 'shared-conversation', 'instance.js'), path.join(root, 'src', 'server', 'live-view.js'), String(port)], {
    env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', d => out += d);
  child.stderr.on('data', d => out += d);

  let worker = null;
  try {
    for (let i = 0; i < 100; i++) {
      if (child.exitCode !== null) throw Error('server exited: ' + out);
      try { if ((await fetch(base + '/versions/studio')).ok) break; } catch {}
      await wait(80);
    }
    const api = async (route, body) => {
      const r = await fetch(base + route, body === undefined ? {} : {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Agent-Chat': '1' }, body: JSON.stringify(body)
      });
      const j = await r.json();
      if (!r.ok) throw Error(j.error || String(r.status));
      return j;
    };

    // Start remote worker with zero-quota customAgentExecutor that writes remote_done.txt in cloned git repo!
    worker = createWorker({
      coordinator: base, token: clusterToken, hostname: 'remote-pc-1', agents: ['codex', 'claude'],
      workDir: path.join(tmp, 'worker-work'),
      agentExecutor: async ({ agent, cwd }) => {
        fs.writeFileSync(path.join(cwd, 'remote_done.txt'), `edited-by-${agent}-on-remote-pc\n`);
        return { ok: true, answer: `remote ${agent} updated remote_done.txt` };
      }
    });
    await worker.start();

    // Seed initial turn
    fs.writeFileSync(path.join(tmp, 'fake.json'), JSON.stringify({}));
    await api('/api/send', { agent: 'codex', text: 'seed turn', cwd: proj, mode: 'safe', resume: false });
    let runRec = null;
    for (let i = 0; i < 120; i++) {
      const list = await api('/api/work-versions?q=seed');
      const hit = list.find(x => x.request === 'seed turn' && x.status !== '실행 중');
      if (hit) { runRec = hit; break; }
      await wait(80);
    }
    assert.ok(runRec, 'seed run finished');

    const studio = body => api(`/api/work-versions/${runRec.id}/studio`, body);
    await studio({ op: 'init', point: 'after' });
    const branch = await studio({ op: 'fork', title: 'remote-wf', owner: 'codex' });
    const graph = {
      entry: 'par',
      nodes: {
        par: {
          type: 'parallel',
          useCluster: true,
          branches: [
            { id: 'r1', agent: 'codex', promptTemplate: 'write remote file' },
            { id: 'r2', agent: 'claude', promptTemplate: 'review remote file' }
          ]
        }
      }
    };
    const wf = await studio({ op: 'workflow-run', task: branch.id, graph, request: 'remote test', dryRun: false });
    assert.equal(wf.ok, true);
    const b1 = wf.trace[0].branches.find(b => b.id === 'r1');
    assert.equal(b1.worker, 'remote-pc-1');
    assert.ok(b1.taskId);
    // Remote worker's committed file MUST have been pushed via Smart HTTP Git & imported into Studio branch!
    const readRemote = await studio({ op: 'read', task: b1.taskId, path: 'remote_done.txt' });
    assert.equal(readRemote.exists, true);
    assert.match(readRemote.text, /edited-by-codex-on-remote-pc/);
  } finally {
    if (worker) await worker.stop();
    if (child.exitCode === null) { const done = once(child, 'exit'); child.kill(); await done; }
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 4, retryDelay: 120 });
  }
});

test('6. auto_push pushes automatically on successful turn & merge to local bare remote, and blocks history secrets', async () => {
  const fx = makeFixture();
  const bare = path.join(fx.tmp, 'remote-bare.git');
  fs.mkdirSync(bare, { recursive: true });
  execFileSync('git', ['init', '--bare', '-b', 'main'], { cwd: bare, windowsHide: true });
  try {
    fx.v.registerProject({
      projectId: 'comp-proj-1',
      folder: fx.proj,
      name: 'comp-demo',
      githubRepo: bare,
      autoPush: true
    });

    // Turn edits feature.js -> finish() triggers auto_push!
    const job1 = { id: 'j1', agent: 'codex', cwd: fx.proj, text: 'add feature', mode: 'safe' };
    const r1 = fx.v.begin(job1, { agent: 'codex' }, {}, 'add feature', []);
    fs.writeFileSync(path.join(fx.proj, 'feature.js'), 'exports.hello = () => "ok";\n');
    fx.v.finish(r1, job1, { ok: true, answer: 'added feature.js' });

    // Wait briefly for setImmediate auto_push
    let status = null;
    for (let i = 0; i < 40; i++) {
      status = fx.v.studio.catalog.autoPushStatus(fx.v, 'comp-proj-1');
      if (status.recent.length >= 1) break;
      await wait(50);
    }
    assert.ok(status.recent.length >= 1, 'auto_push log recorded');
    assert.equal(status.recent[0].ok, 1);
    assert.equal(status.recent[0].pushed, 1);

    // Verify bare remote received feature.js & .agentchat-project.json and honest AI Co-authored-by trailer!
    const remoteFiles = execFileSync('git', ['ls-tree', '--name-only', 'main'], { cwd: bare, encoding: 'utf8', windowsHide: true });
    assert.match(remoteFiles, /feature\.js/);
    assert.match(remoteFiles, /\.agentchat-project\.json/);
    const commitBody = execFileSync('git', ['log', '-1', '--format=%B', 'main'], { cwd: bare, encoding: 'utf8', windowsHide: true });
    assert.match(commitBody, /Co-authored-by: Codex <codex@openai\.com>/);
    const { formatAgentCommitMessage } = require('../src/studio/vcs/studio-catalog');
    const multiMsg = formatAgentCommitMessage('multi-agent update', ['claude', 'codex', 'antigravity', 'claude']);
    assert.match(multiMsg, /Co-authored-by: Claude <noreply@anthropic\.com>/);
    assert.match(multiMsg, /Co-authored-by: Codex <codex@openai\.com>/);
    assert.match(multiMsg, /Co-authored-by: Gemini <gemini@google\.com>/);
    // By default the owner authors every auto-pushed commit and the model follows as co-author (the owner's setting, 2026-12-09).
    const authorLine = execFileSync('git', ['log', '-1', '--format=%an <%ae>|%cn', 'main'], { cwd: bare, encoding: 'utf8', windowsHide: true }).trim();
    assert.doesNotMatch(authorLine, /Codex/);
    const { commitIdentity } = require('../src/studio/vcs/studio-catalog');
    assert.equal(commitIdentity(['claude'], 'Owner', 'owner@example.com').author, null);
    // another user's choice, author "model": a one-model turn is authored by that model and the owner follows
    const soloClaude = commitIdentity(['claude'], 'Owner', 'owner@example.com', { author: 'model' });
    assert.equal(soloClaude.author, 'Claude <noreply@anthropic.com>');
    assert.match(formatAgentCommitMessage('x', ['claude'], soloClaude.extra), /Co-authored-by: Owner <owner@example\.com>/);
    assert.equal(commitIdentity(['antigravity'], 'o', 'o@x', { author: 'model' }).author, 'Gemini <gemini@google.com>');
    assert.equal(commitIdentity(['claude', 'codex'], 'o', 'o@x', { author: 'model' }).author, null);

    // Commit a secret -> auto_push MUST block and log error!
    const fakeKey = 'ghp_' + 'AbCdEfGhIjKlMnOpQrStUvWxYz012345';
    fs.writeFileSync(path.join(fx.proj, 'leak.txt'), 'token=' + fakeKey + '\n');
    const blocked = fx.v.studio.catalog.runAutoPush(fx.v, { projectId: 'comp-proj-1', folder: fx.proj, reason: 'secret-test' });
    assert.equal(blocked.ok, false);
    assert.match(blocked.error, /푸시 차단/);
    const afterStatus = fx.v.studio.catalog.autoPushStatus(fx.v, 'comp-proj-1');
    assert.equal(afterStatus.recent[0].ok, 0);
  } finally {
    if (fx.v.db.isOpen) fx.v.db.close();
    fs.rmSync(fx.tmp, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
});
