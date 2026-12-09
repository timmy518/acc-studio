'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { CatalogManager } = require('../src/studio/vcs/studio-catalog');
const { runWorkflow } = require('../src/studio/ops/studio-workflow');
const { findProtectedChanges } = require('../src/studio/ops/studio-gate');

test('sync refuses a historical secret in a large binary, then a clean orphan branch pushes only its own tip', t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'vcs-push-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const dir = path.join(temp, 'work'), remote = path.join(temp, 'remote.git');
  fs.mkdirSync(dir);
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe', encoding:'utf8' }).trim();
  git('init','-b','main'); git('config','user.name','Tester'); git('config','user.email','tester@localhost');
  git('init','--bare',remote);
  const mgr = Object.create(CatalogManager.prototype);
  mgr.linkProject = () => ({latest_catalog:'test'});
  const marker = 'ghp_' + 'Q'.repeat(36);
  const bytes = Buffer.alloc(3 * 1024 * 1024);
  bytes.write(marker, 256 * 1024 - 8);
  fs.writeFileSync(path.join(dir,'old.bin'),bytes);
  git('add','.');git('commit','-m','first');
  fs.unlinkSync(path.join(dir,'old.bin'));git('add','-A');git('commit','-m','removed');
  const sync = () => mgr.syncGitRemote('unit-test',{folder:dir,remoteUrl:remote});
  assert.throws(sync,/푸시 차단/);
  assert.throws(() => git('--git-dir='+remote,'rev-parse','--verify','refs/heads/main'));
  assert.throws(() => mgr.scanGitHistorySecrets(dir,'missing'));
  git('checkout','--orphan','clean'); git('rm','-rf','.');
  fs.writeFileSync(path.join(dir,'source.txt'),'ok');
  const result=sync(); assert.equal(result.pushed,true);
  assert.equal(git('--git-dir='+remote,'rev-parse','refs/heads/main'),result.head);
});

test('parallel workflow reserves all turns before dispatch',async () => {
  const graph={ entry:'pair',nodes:{pair:{type:'parallel',branches:[{id:'one',agent:'codex'},{id:'two',agent:'claude'}]}} };
  let calls=0;
  const run = maxAgentTurns => runWorkflow({}, {graph,request:'test',budget:{maxAgentTurns},execAgent:async()=>{calls++;return {ok:true};}});
  const blocked=await run(1);
  assert.equal(blocked.circuitBroken,true);assert.equal(calls,0);assert.equal(blocked.budgetUsed.agentTurns,0);
  const ok=await run(2);assert.equal(ok.ok,true);assert.equal(calls,2);assert.equal(ok.budgetUsed.agentTurns,2);
});
test('human review covers modifications, removals and new protected files',()=>{
  assert.deepEqual(findProtectedChanges({'package.json':'old','tests/x.py':'old'},{'package.json':'new','.gitignore':'new'}),['package.json','tests/x.py','.gitignore']);
});

test('file budget includes isolated branches in a parallel step', async () => {
  const graph={entry:'review',nodes:{review:{type:'parallel',branches:[{id:'one',agent:'codex'},{id:'two',agent:'claude'}]}}};
  const result=await runWorkflow({}, {graph,request:'change',budget:{maxChangedFiles:1},
    execAgent:async ({nodeId}) => ({ok:true,changedFiles:[nodeId]})});
  assert.equal(result.circuitBroken,true);assert.equal(result.budgetUsed.changedFiles,2);
});
