'use strict';

const {test, before, after} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {DatabaseSync} = require('node:sqlite');
const {FileJournal} = require('../src/versions/file-journal');

let root;
const env = new Map();
before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-file-journal-'));
  for (const key of ['AGENTCHAT_MASTER_KEY_FILE', 'AGENTCHAT_VAULT_FILE']) {
    env.set(key, process.env[key]);
    delete process.env[key];
  }
  process.env.AGENTCHAT_MASTER_KEY_FILE = path.join(root, 'test-vault', 'master.key');
});
after(() => {
  for (const [key, previous] of env) {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
  fs.rmSync(root, {force:true, recursive:true});
});

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(root, 'case-'));
  const cwd = path.join(dir, 'workspace'), state = path.join(dir, 'state');
  fs.mkdirSync(cwd);
  fs.mkdirSync(state);
  const dbfile = path.join(state, 'work-versions.sqlite'), connections = [], turns = [];
  function open(file=dbfile) {
    const db = new DatabaseSync(file);
    connections.push(db);
    const v = {db, state, tx(callback) {
      db.exec('BEGIN IMMEDIATE');
      try {const result=callback(); db.exec('COMMIT'); return result;}
      catch (error) {db.exec('ROLLBACK'); throw error;}
    }};
    return new FileJournal(v);
  }
  const journal=open();
  function start(session='primary', watch=false, agent='codex') {
    const s=journal.start({agent,cwd},session,watch);
    turns.push(s);
    return s;
  }
  t.after(() => {
    for (const s of turns) s.watcher?.close();
    for (const db of connections) if(db.isOpen) db.close();
  });
  return {cwd,dir,dbfile,open,journal,start};
}

test('a nested project never leaks into its parent journal via before, finish or tool callbacks', t => {
  const {cwd, journal, start} = fixture(t);
  const child = path.join(cwd, 'child'), file = path.join(child, 'index.js');
  fs.mkdirSync(child);
  fs.writeFileSync(file, 'child base');
  const turn = start(), own = path.join(cwd, 'index.js');
  const boundary = process.platform === 'win32' ? child.toLowerCase() : child;
  journal.v.recordScopes = new WeakMap([[turn.job, { allows: full => !full.startsWith(boundary + path.sep) }]]);
  journal.capture(turn, file, 'before');
  fs.writeFileSync(file, 'other writer');
  journal.capture(turn, file, 'finish');
  journal.capture(turn, file, 'tool');
  journal.capture(turn, own, 'before');
  fs.writeFileSync(own, 'mine');
  journal.capture(turn, own, 'tool');
  journal.stop(turn, 'primary');
  assert.deepEqual(journal.conversationEdits(['primary']).map(r => r.file), ['index.js']);
});

test('two confirmed modifications preserve both edit pairs even when final bytes equal initial bytes', t => {
  const {cwd, journal, start} = fixture(t), turn=start(), file=path.join(cwd,'코드.txt');
  fs.writeFileSync(file,'A');
  journal.capture(turn,file,'before');
  fs.writeFileSync(file,'B');
  journal.capture(turn,file,'tool');
  journal.capture(turn,file,'before');
  fs.writeFileSync(file,'A');
  journal.capture(turn,file,'tool');
  journal.stop(turn,'primary');
  const rows=journal.list({sessions:['primary']}).reverse();
  assert.equal(rows.length,2);
  assert.deepEqual(rows.map(r=>['before','after'].map(side=>journal.download(r.id,side).body.toString())),[['A','B'],['B','A']]);
});

test('creation, binary multi-block save, empty file and deletion round-trip byte-for-byte', t => {
  const {cwd,journal,start}=fixture(t), turn=start(), file=path.join(cwd,'data.bin');
  const bytes=Buffer.alloc(1024*1024+1024,0xb3); bytes[1]=0;
  journal.capture(turn,file,'before');
  fs.writeFileSync(file,bytes); journal.capture(turn,file,'tool');
  fs.writeFileSync(file,''); journal.capture(turn,file,'tool');
  fs.unlinkSync(file); journal.capture(turn,file,'tool');
  journal.stop(turn,'primary');
  const rows=journal.list({sessions:['primary']}).reverse();
  assert.equal(rows.length,3);
  assert.equal(journal.download(rows[0].id,'before'),null);
  assert.deepEqual(journal.download(rows[0].id,'after').body,bytes);
  assert.deepEqual(journal.download(rows[1].id,'before').body,bytes);
  assert.deepEqual(journal.download(rows[1].id,'after').body,Buffer.alloc(0));
  assert.deepEqual(journal.download(rows[2].id,'before').body,Buffer.alloc(0));
  assert.equal(journal.download(rows[2].id,'after'),null);
});

test('private, out-of-scope, linked, and directory paths do not enter the journal', t => {
  const {cwd,dir,journal,start}=fixture(t), turn=start();
  for(const rel of ['.env','secrets.enc.json','login-auth.json','node_modules/n.txt','.ssh/key','handoff/state/config.txt','접속용 비밀번호/비밀번호.txt','access/password.txt']) {
    const file=path.join(cwd,rel);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,'fixture');
    journal.capture(turn,file,'tool');
  }
  const outside=path.join(dir,'outside.bin');
  fs.writeFileSync(outside,'fixture');
  journal.capture(turn,outside,'tool');
  fs.linkSync(outside,path.join(cwd,'innocent.txt'));
  journal.capture(turn,'innocent.txt','tool');
  fs.mkdirSync(path.join(cwd,'dir'));
  journal.capture(turn,'dir','tool');
  journal.capture(turn,'..','tool');
  assert.equal(journal.list({sessions:['primary']}).length,0);
});

test('fork and original editing the same physical path retain their own confirmed edits', t => {
  const {cwd,journal,start}=fixture(t), original=start(), fork=start('fork',false,'claude');
  const file=path.join(cwd,'shared.txt');
  fs.writeFileSync(file,'A'); journal.capture(original,file,'before');
  fs.writeFileSync(file,'B'); journal.capture(original,file,'tool');
  journal.capture(fork,file,'before');
  fs.writeFileSync(file,'C'); journal.capture(fork,file,'tool');
  journal.stop(fork,'fork'); journal.stop(original,'primary');
  const edits=session=>journal.list({sessions:[session]}).filter(row=>row.source==='tool')
    .map(row=>[row.agent,journal.download(row.id,'after').body.toString()]);
  assert.deepEqual(edits('primary'),[['codex','B']]);
  assert.deepEqual(edits('fork'),[['claude','C']]);
});

test('journal data remains readable after database restart and VACUUM backup using its recovery key', t => {
  const {cwd,dir,journal,start,open}=fixture(t), s=start(), file=path.join(cwd,'note.txt');
  const text='example content not stored in database plaintext';
  fs.writeFileSync(file,text); journal.capture(s,file,'tool'); journal.stop(s,'primary');
  const [row]=journal.list({sessions:['primary']});
  const copy=path.join(dir,'backup.sqlite');
  journal.db.exec("VACUUM INTO '"+copy.replaceAll("'","''")+"'");
  journal.db.close();
  const reopened=open(), restored=open(copy);
  assert.ok(!fs.readFileSync(copy).includes(Buffer.from(text)));
  assert.equal(reopened.download(row.id,'after').body.toString(),text);
  assert.equal(restored.download(row.id,'after').body.toString(),text);
});

test('file system change during a running turn records observable shell output', async t => {
  const {cwd,journal,start}=fixture(t), s=start('shell',true), file=path.join(cwd,'output.txt');
  const until=async fn=>{
    for(let i=0;i<120;i++){
      if(fn())return;
      await new Promise(resolve=>setTimeout(resolve,25));
    }
    assert.fail('timed out waiting for watcher');
  };
  for(const value of ['first','second']){
    fs.writeFileSync(file,value);
    await until(()=>journal.list({sessions:['shell']}).some(r=>r.source==='watch' && r.hasAfter && journal.download(r.id,'after').body.toString()===value));
  }
  journal.stop(s,'shell');
});

test('a watcher never identifies an overlapping fork as the author of a tool edit', async t => {
  const {cwd,journal,start}=fixture(t), primary=start('one',true), fork=start('two',true,'claude');
  const file=path.join(cwd,'both.txt');
  fs.writeFileSync(file,'one');
  journal.capture(primary,file,'tool');
  await new Promise(resolve=>setTimeout(resolve,150));
  journal.stop(fork,'two'); journal.stop(primary,'one');
  const rows=journal.list({sessions:['two']});
  assert.ok(!rows.some(r=>r.source==='tool' && r.file==='both.txt'));
  assert.ok(journal.list({sessions:['one']}).some(r=>r.source==='tool' && r.file==='both.txt'));
});

test('pagination preserves every observed file revision in order', t => {
  const {cwd,journal,start}=fixture(t), state=start(), file=path.join(cwd,'file.txt');
  for(let n=0;n<107;n++){
    fs.writeFileSync(file,String(n));
    journal.capture(state,file,'tool');
  }
  const first=journal.list({sessions:['primary']});
  const later=journal.list({sessions:['primary'],before:first.at(-1).id});
  const results=[...first,...later].map(r=>journal.download(r.id,'after').body.toString());
  assert.equal(new Set(results).size,107);
  assert.equal(results.length,107);
  assert.equal(results.at(-1),'0');
  assert.equal(results[0],'106');
});

test('recovery rejects tampered ciphertext without producing a partial download', t => {
  const {cwd,journal,start}=fixture(t), state=start(), file=path.join(cwd,'owner.txt');
  fs.writeFileSync(file,'fixture'); journal.capture(state,file,'tool');
  const [row]=journal.list({sessions:['primary']});
  journal.db.prepare('UPDATE journal_blocks SET body=zeroblob(length(body))').run();
  assert.throws(()=>journal.download(row.id,'after'));
});

test('wrong recovery key fails closed for both old and newly observed content', t => {
  const {cwd,dir,journal,start,open}=fixture(t), turn=start(), file=path.join(cwd,'note.txt');
  fs.writeFileSync(file,'prior'); journal.capture(turn,file,'tool');
  const [saved]=journal.list({sessions:['primary']});
  journal.stop(turn,'primary');
  const original=process.env.AGENTCHAT_MASTER_KEY_FILE;
  const wrong=path.join(dir,'wrong.key');
  fs.writeFileSync(wrong,Buffer.alloc(32,99).toString('base64'));
  process.env.AGENTCHAT_MASTER_KEY_FILE=wrong;
  try {
    const next=open();
    assert.throws(()=>next.download(saved.id,'after'));
    const state=next.start({cwd,agent:'codex'},'other',false);
    next.capture(state,file,'tool');
    fs.writeFileSync(file,'fresh'); next.capture(state,file,'tool');
    const rows=next.list({sessions:['other']});
    assert.ok(rows.length>0);
    assert.ok(rows.every(row=>row.source==='gap' && !row.hasAfter));
    assert.equal(next.db.prepare('SELECT count(*) n FROM journal_content').get().n,1);
    next.stop(state,'other');
  } finally {process.env.AGENTCHAT_MASTER_KEY_FILE=original;}
  assert.equal(open().download(saved.id,'after').body.toString(),'prior');
});

test('using a private directory itself as cwd still blocks recording descendants', t => {
  const {cwd,journal}=fixture(t);
  const sub=path.join(cwd,'.aws','subfolder');
  fs.mkdirSync(sub,{recursive:true});
  fs.writeFileSync(path.join(sub,'plain.txt'),'dummy credential fixture');
  const state=journal.start({cwd:sub,agent:'codex'},'private',false);
  journal.capture(state,'plain.txt','tool');
  journal.stop(state,'private');
  assert.equal(journal.list({sessions:['private']}).filter(r=>r.hasAfter).length,0);
});

