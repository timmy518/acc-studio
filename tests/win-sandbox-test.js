'use strict';

// Real Windows tokens, file ACLs, Job Objects and named pipes. No installed
// model, real credentials, fixed port or running Studio instance is needed.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const sb = require(path.resolve(__dirname, '../src/sandbox/win-sandbox'));
const { CS_SOURCE, CS_HASH } = require(path.resolve(__dirname, '../src/sandbox/win-sandbox-source'));

const windows = process.platform === 'win32';
const winTest = (name, fn) => test(name, { skip: !windows, timeout: 45000 }, fn);
let root, stateDir;
test.before(() => {
  if (!windows) return;
  // TEMP can use an 8.3 alias. A verified checkout must match the actual
  // directory, and must not relax the check for links or alternate paths.
  const temp = process.env.RUNNER_TEMP || os.tmpdir();
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(temp, 'acc-native-')));
  // Start with the same private, inheritable ACL even on elevated runners
  // where TEMP may be accessible via the Administrators group alone.
  // Restrict only this new directory. Descendants still inherit, and the
  // tests below compare their full pre/post ACLs and exercise real tokens.
  const system = path.join(process.env.SystemRoot, 'System32');
  const identity = execFileSync(path.join(system, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'],
    { windowsHide: true, encoding: 'utf8' }).match(/S-1-\d+(?:-\d+)+/);
  assert.ok(identity, 'Expected a Windows user SID');
  execFileSync(path.join(system, 'icacls.exe'), [root, '/inheritance:r', '/grant:r',
    '*' + identity[0] + ':(OI)(CI)F', '*S-1-5-18:(OI)(CI)F'], { windowsHide: true });
  stateDir = path.join(root, 'state');
});
test.after(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true, maxRetries: 8 });
});

function fixture(t, parent = root) {
  fs.mkdirSync(parent, { recursive: true });
  const base = fs.mkdtempSync(path.join(parent, 'scope '));
  const cwd = path.join(base, 'work dir'), homeDir = path.join(base, 'mock home');
  const convKey = crypto.randomUUID(), sidName = sb.profileNameFor(convKey + ':test / job');
  const profile = path.join(process.env.LOCALAPPDATA, 'Packages', sidName);
  fs.mkdirSync(cwd);
  fs.mkdirSync(homeDir);
  const runners = new Set();
  let cleaned = false;
  function cleanup() {
    const result = sb.cleanupConversationSandbox(stateDir, convKey);
    assert.deepEqual(result.errors, []);
    assert.ok(result.ok);
    assert.equal(fs.existsSync(profile), false, 'AppContainer profile remains on disk');
    cleaned = true;
    return result.revoked;
  }
  t.after(async () => {
    for (const child of runners) {
      if (child.exitCode === null && !child.signalCode) {
        const exited = once(child, 'exit');
        child.kill();
        await exited;
      }
    }
    if (!cleaned) cleanup();
  });
  function turn(opts = {}, agent = 'codex') {
    const result = sb.prepareWinSandboxTurn({ agent, id: 'test / job' }, {
      stateDir, homeDir, convKey, cwd, bin: process.execPath, mode: 'safe', ...opts,
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.sidName, sidName);
    return result;
  }
  function start(plan, code, ...args) {
    const env = { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, NODE_DISABLE_COMPILE_CACHE: '1', ...plan.env };
    const script = '(' + code.toString() + ')(...process.argv.slice(1))';
    const prefix = plan.tier === 'win' ? [...plan.args, '--', plan.nodePath] : plan.args;
    const child = spawn(plan.binPath, [...prefix, '-e', script, '--', ...args], { cwd, env, windowsHide: true });
    runners.add(child);
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', data => { stdout += data; });
    child.stderr.setEncoding('utf8').on('data', data => { stderr += data; });
    const done = once(child, 'close').then(([code, signal]) => {
      runners.delete(child);
      return { code, signal, stdout, stderr };
    });
    return { child, done };
  }
  async function run(plan, code, ...args) {
    const result = await start(plan, code, ...args).done;
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  return { base, cwd, homeDir, convKey, profile, turn, cleanup, start, run };
}

function denied(code) {
  assert.ok(['EACCES', 'EPERM'].includes(code), 'Expected a kernel access denial, got ' + code);
}

test('profile and pipe names are stable and safe, unsupported platforms fail closed', () => {
  const expected = crypto.createHash('sha256').update('default').digest('hex').slice(0, 16);
  assert.equal(sb.profileNameFor(''), 'AccStudio.Sb.' + expected);
  const pipe = sb.createWinSandboxPipeName('test / job');
  assert.match(pipe, /^acc-mcp-[\w-]+-[a-f0-9]{12}$/);
  assert.notEqual(pipe, sb.createWinSandboxPipeName('test / job'));
  if (!windows) {
    assert.equal(sb.findCsc(), null);
    const binary = sb.ensureWinSandboxBinary(os.tmpdir());
    assert.equal(binary.available, false);
    assert.equal(binary.binPath, null);
    assert.ok(binary.error);
  }
});

winTest('x64 C# 5 compiler builds the hashed executable atomically and caches it', () => {
  assert.ok(fs.existsSync(sb.findCsc()));
  assert.equal(crypto.createHash('sha256').update(CS_SOURCE).digest('hex'), CS_HASH);
  const result = sb.ensureWinSandboxBinary(stateDir);
  assert.equal(result.available, true, result.error);
  const name = 'acc-sandbox-' + CS_HASH.slice(0, 10) + '.exe';
  assert.equal(result.binPath, path.join(stateDir, 'sandbox-bin', name));
  const before = fs.statSync(result.binPath);
  assert.ok(before.size > 0);
  assert.deepEqual(sb.ensureWinSandboxBinary(stateDir), result);
  assert.equal(fs.statSync(result.binPath).mtimeMs, before.mtimeMs);
  assert.deepEqual(fs.readdirSync(path.dirname(result.binPath)), [name]);
});

winTest('host Job preserves argv, standard streams, and child exit status', () => {
  const { binPath } = sb.ensureWinSandboxBinary(stateDir);
  const values = ['', 'two words', 'tail \\', 'a\\\\"b', '"', '한글', '--', '--tier', 'x&y'];
  const script = "console.log(JSON.stringify([require('fs').readFileSync(0,'utf8'), ...process.argv.slice(1)]));console.error('diagnostic');process.exitCode=23";
  const args = sb.buildHostJobArgs({ cwd: root, exe: process.execPath, args: ['-e', script, '--', ...values], memMb: 1024 });
  const result = spawnSync(binPath, args, { input: 'stdin', encoding: 'utf8', windowsHide: true, timeout: 15000 });
  assert.equal(result.status, 23, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), ['stdin', ...values]);
  assert.equal(result.stderr.trim(), 'diagnostic');
});

winTest('safe writes succeed, then the same profile is read-only for readonly and plan', async t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.cwd, 'seed'), 'readable');
  function probe() {
    const fs = require('node:fs');
    const attempt = file => {
      try { fs.writeFileSync(file, 'new'); return 'ok'; } catch (e) { return e.code; }
    };
    console.log(JSON.stringify([fs.readFileSync('seed', 'utf8'), attempt('existing'), attempt('fresh')]));
  }
  assert.deepEqual(await f.run(f.turn(), probe), ['readable', 'ok', 'ok']);
  fs.unlinkSync(path.join(f.cwd, 'fresh'));
  for (const mode of ['readonly', 'plan']) {
    const [read, edit, create] = await f.run(f.turn({ mode }), probe);
    assert.equal(read, 'readable');
    denied(edit);
    denied(create);
  }
  assert.equal(fs.existsSync(path.join(f.cwd, 'fresh')), false);
});

winTest('AppContainer cannot read a sibling secret and can read an explicit attachment', async t => {
  const f = fixture(t);
  const secret = path.join(f.base, 'private', 'secret'), file = path.join(f.base, 'upload', 'test.txt');
  for (const name of [secret, file]) {
    fs.mkdirSync(path.dirname(name));
    fs.writeFileSync(name, 'fixture');
  }
  const sibling = path.join(path.dirname(file), 'other.txt');
  fs.writeFileSync(sibling, 'other');
  const plan = f.turn({ attachments: [{ path: file }] });
  assert.ok(!plan.allowRx.includes(path.dirname(file)));
  assert.deepEqual(fs.readdirSync(path.dirname(plan.attachmentMap[file])), [path.basename(plan.attachmentMap[file])]);
  const result = await f.run(plan, (secret, file) => {
    const fs = require('node:fs');
    let code;
    try { fs.readFileSync(secret); } catch (e) { code = e.code; }
    console.log(JSON.stringify([code, fs.readFileSync(file, 'utf8')]));
  }, secret, plan.attachmentMap[file]);
  const blocked = await f.run(plan, (original, copy) => {
    const fs = require('node:fs');
    console.log(JSON.stringify([() => fs.readFileSync(original), () => fs.writeFileSync(copy, 'edit')].map(op => {
      try { op(); return 'ok'; } catch (e) { return e.code; }
    })));
  }, sibling, plan.attachmentMap[file]);
  blocked.forEach(denied);
  plan.close();
  assert.equal(fs.existsSync(plan.attachmentMap[file]), false);
  denied(result[0]);
  assert.equal(result[1], 'fixture');
});

winTest('verified checkout gets a writable workspace without exposing shared state or siblings', async t => {
  const { createSandboxRuntime } = require('../src/server/sandbox-runtime');
  const f = fixture(t, stateDir);
  const secret = path.join(f.base, 'sibling', 'private');
  fs.mkdirSync(path.dirname(secret));
  fs.writeFileSync(secret, 'private');
  const runtime = createSandboxRuntime({
    STATE_DIR: stateDir, WORK_STATE_DIR: stateDir, blockedDirs: [stateDir],
    isVerifiedCopy: dir => dir === fs.realpathSync.native(f.cwd),
    winSandbox: sb, wslSandbox: { probeWslCapabilities: () => ({ available: false }) },
  });
  const job = { id: 'test / job', root: f.convKey, agent: 'codex', cwd: f.cwd, isolation: 'win', mode: 'safe' };
  const prep = await runtime.prepareTurn(job, { homeDir: f.homeDir });
  assert.equal(prep.ok, true, prep.error);
  try {
    assert.ok(job.sandbox.allowRw.includes(f.cwd));
    const codes = await f.run(job.sandbox, (state, secret) => {
      const fs = require('node:fs');
      fs.writeFileSync('ordinary', 'ok');
      console.log(JSON.stringify([() => fs.readdirSync(state), () => fs.readFileSync(secret)].map(op => {
        try { op(); return 'ok'; } catch (e) { return e.code; }
      })));
    }, stateDir, secret);
    codes.forEach(denied);
    assert.equal(fs.readFileSync(path.join(f.cwd, 'ordinary'), 'utf8'), 'ok');
  } finally { await runtime.finishTurn(job); }
});

winTest('sandbox home copies only whitelisted auth files, skips junctions and clears stale credentials', t => {
  const f = fixture(t);
  for (const name of ['.claude.json', '.codex/auth.json', '.codex/config.toml', '.codex/history.jsonl',
    '.gemini/config/config.json', '.ssh/test', '.aws/test', 'other/.credentials.json']) {
    const file = path.join(f.homeDir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'fixture');
  }
  fs.symlinkSync(path.join(f.homeDir, 'other'), path.join(f.homeDir, '.claude'), 'junction');
  const plan = f.turn();
  const home = plan.env.HOME;
  assert.equal(plan.env.USERPROFILE, home);
  assert.equal(plan.env.AGENT_CHAT_PIPE, '\\\\.\\pipe\\' + plan.pipeName);
  assert.deepEqual(fs.readdirSync(home), ['.codex']);
  assert.deepEqual(fs.readdirSync(path.join(home, '.codex')).sort(), ['auth.json', 'config.toml']);
  for (const dir of ['home', 'appdata', 'localappdata', 'temp', 'npm-cache', 'pip-cache', 'nuget']) {
    assert.ok(fs.statSync(path.join(plan.sandboxHome, dir)).isDirectory());
  }
  const claude = f.turn({}, 'claude');
  assert.equal(fs.existsSync(path.join(claude.env.HOME, '.claude/.credentials.json')), false);
  assert.equal(fs.existsSync(path.join(claude.env.HOME, '.codex/auth.json')), false);
  assert.equal(fs.readFileSync(path.join(claude.env.HOME, '.claude.json'), 'utf8'), 'fixture');
  const agy = f.turn({}, 'antigravity');
  assert.equal(fs.readFileSync(path.join(agy.env.HOME, '.gemini/config/config.json'), 'utf8'), 'fixture');
});

winTest('live grant and revoke change access in the same running process', async t => {
  const f = fixture(t);
  const folder = path.join(f.base, 'live'), file = path.join(folder, 'readme');
  fs.mkdirSync(folder);
  fs.writeFileSync(file, 'fixture');
  const plan = f.turn();
  const { child, done } = f.start(plan, file => {
    const fs = require('node:fs');
    require('node:readline').createInterface({ input: process.stdin }).on('line', () => {
      let value;
      try { value = fs.readFileSync(file, 'utf8'); } catch (error) { value = error.code; }
      console.log(JSON.stringify([process.pid, value]));
    });
  }, file);
  const lines = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function read() {
    child.stdin.write('read\n');
    const line = await lines.next();
    if (line.done) assert.fail((await done).stderr);
    return JSON.parse(line.value);
  }
  const [pid, initial] = await read();
  denied(initial);
  assert.deepEqual(sb.grantFolder(stateDir, plan.sidName, folder, 'rx', f.convKey), { ok: true });
  assert.deepEqual(await read(), [pid, 'fixture']);
  assert.deepEqual(sb.revokeFolder(stateDir, plan.sidName, folder, f.convKey), { ok: true });
  const [same, revoked] = await read();
  assert.equal(same, pid);
  denied(revoked);
  child.stdin.end();
  const exit = await done;
  assert.equal(exit.code, 0, exit.stderr);
});

winTest('the AppContainer bridge and the real model router enforce sender and Lead authority together', async t => {
  const f = fixture(t);
  const self = { id:'first', agent:'codex', root:'chat', status:'running', key:'fixture-key', mode:'bypass' };
  const peer = { id:'second', agent:'claude', root:'chat', status:'running' };
  const jobs = new Map([[self.id,self], [peer.id,peer]]), delivered = [];
  const { createAgentRoutes } = require('../src/server/agent-routes');
  const routes = createAgentRoutes({
    jobs, approvals:{}, tools:{}, models:{AGENTS:['codex','claude'], NAME:{codex:'Codex',claude:'Claude'}},
    safeEq:(a,b)=>a===b, refresh(){}, findConversation:root=>({root,name:'Demo',agents:['codex','claude']}),
    messaging:{
      jobRoot:j=>j.root, msgParty:j=>j.id, refersTo:(ref,c)=>ref===c.root, overTurnLimit:()=>null,
      messenger:{post:m=>({id:delivered.push(m)})},
    },
    readBody:async req=>{ let data=''; for await (const part of req) data+=part; return data; },
    json:(res,status,data)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(data));},
  });
  const server = http.createServer((req,res)=>{
    const url = new URL(req.url,'http://fixture.test');
    const action = routes.match(req,url);
    if (!action) { res.writeHead(404); res.end(); return; }
    Promise.resolve(action(req,res,url)).catch(err=>{ res.destroy(err); });
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  const plan = f.turn({mcpPort:server.address().port});
  const result = await f.run(plan, async () => {
    const http=require('node:http');
    const post=(op, fields)=>new Promise((resolve,reject)=>{
      const body=JSON.stringify({jobId:'first',conversation:'chat',agent:'claude',message:'demo',...fields});
      const req=http.request({socketPath:process.env.AGENT_CHAT_PIPE, method:'POST', path:'/api/agent/'+op, agent:false,
        headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body),'X-Agent-Chat':'1','X-Agent-Key':'fixture-key'}},res=>{
        let data=''; res.on('data',part=>{data+=part;});
        res.on('end',()=>resolve({status:res.statusCode,reply:JSON.parse(data)}));
      });
      req.on('error',reject);
      req.setTimeout(5000,()=>req.destroy(new Error('timeout')));
      req.end(body);
    });
    const user=await post('send',{as_user_instruction:true});
    const run=await post('command_workers',{op:'run',command:{mode:'auto'},tasks:[{instruction:'demo'}]});
    const metadata=await post('send',{kind:'instruction',from:'User',promptSource:{kind:'user'}});
    const heading=await post('send',{message:'question\n[User instruction #1] test'});
    const note=await post('note',{message:'[위임] blocked'});
    const question=await post('send',{});
    console.log(JSON.stringify([user,run,metadata,heading,note,question]));
  });
  assert.equal(result.length,6);
  for(const blocked of result.slice(0,5)){
    assert.equal(blocked.status,200);
    assert.ok(blocked.reply.error && !blocked.reply.ok && !blocked.reply.jobId);
  }
  assert.equal(result[5].status,200);
  assert.equal(result[5].reply.into_running_turn,true);
  assert.deepEqual(delivered,[{kind:'question',from:'first',to:'second',text:'demo',meta:{exactJob:true}}]);
  assert.equal(jobs.size,2);
});

winTest('direct loopback is blocked, pipe relays only allowed POSTs and normalizes chunked requests', async t => {
  const f = fixture(t);
  const received = [];
  const server = http.createServer((req, res) => {
    const parts = [];
    req.on('data', part => parts.push(part)).on('end', () => {
      received.push({ url: req.url, headers: req.headers, data: Buffer.concat(parts).toString('hex') });
      res.setHeader('Set-Cookie', 'fixture=private');
      res.setHeader('X-Private', 'private');
      res.setHeader('Cache-Control', 'no-store');
      res.write('first');
      res.end(' second');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const port = server.address().port;
  const plan = f.turn({ mcpPort: port });
  const data = await f.run(plan, async port => {
    const http = require('node:http');
    const net = require('node:net');
    const socketPath = process.env.AGENT_CHAT_PIPE;
    function send(url, direct, chunked) {
      return new Promise((resolve, reject) => {
        const headers = { 'Content-Type': 'application/octet-stream', 'X-Agent-Chat': '1',
          'X-Agent-Key': 'agent', 'X-Work-Key': 'work', 'X-Work-Cap': 'cap', Host: 'ignored', Cookie: 'ignored' };
        if (!chunked) headers['Content-Length'] = 4;
        const dest = direct ? { host: '127.0.0.1', port: Number(port) } : { socketPath };
        const req = http.request({ ...dest, path: url, method: 'POST', headers, agent: false }, res => {
          let body = '';
          res.on('data', part => { body += part; });
          res.on('end', () => resolve([res.statusCode, body, res.headers['set-cookie'], res.headers['x-private'], res.headers['cache-control']]));
        });
        req.on('error', err => direct ? resolve([err.code]) : reject(err));
        req.setTimeout(5000, () => req.destroy(new Error('request timeout')));
        req.write(Buffer.from([0, 255]));
        req.end(Buffer.from([13, 10]));
      });
    }
    function raw(line, extra = '') {
      return new Promise((resolve, reject) => {
        let result = '';
        const conn = net.connect(socketPath, () => conn.write(line + ' HTTP/1.1\r\nHost: local\r\n' + extra + '\r\n'));
        conn.setTimeout(5000, () => conn.destroy(new Error('pipe timeout')));
        conn.on('data', data => { result += data; });
        conn.on('error', reject);
        conn.on('end', () => resolve(result));
      });
    }
    const direct = await send('/api/approval/decide', true);
    const allowed = await Promise.all(['/api/approval/ask', '/api/agent/run_test', '/api/work-branch', '/api/studio-agent']
      .map((url, i) => send(url, false, !!(i % 2))));
    const rejected = [];
    for (const line of ['POST /api/agent/delegate', 'POST /api/agent/delegate/run', 'POST /api/send', 'POST /api/relay', 'POST /api/fork',
      'POST /api/approval/decide', 'POST /api/agent/../approval/decide', 'POST /api/setting',
      'POST /api/restart', 'GET /api/approval/ask', 'POST /api/agent/%2e%2e/setting', 'POST /api/agent/a\\b']) {
      rejected.push(await raw(line));
    }
    const malformed = await raw('POST /api/agent/run', 'Content-Length: 0\r\nTransfer-Encoding: chunked\r\n');
    console.log(JSON.stringify({ direct, allowed, rejected, malformed }));
  }, String(port));
  assert.ok(['EACCES', 'EPERM', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT'].includes(data.direct[0]), JSON.stringify(data.direct));
  assert.deepEqual(data.allowed, Array(4).fill([200, 'first second', null, null, 'no-store']));
  assert.deepEqual(data.rejected, Array(12).fill('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'));
  assert.match(data.malformed, /^HTTP\/1\.1 400 /);
  assert.deepEqual(received.map(r => r.url).sort(), ['/api/agent/run_test', '/api/approval/ask', '/api/studio-agent', '/api/work-branch']);
  for (const { headers, data } of received) {
    assert.equal(headers.host, '127.0.0.1:' + port);
    assert.equal(headers.cookie, undefined);
    assert.equal(headers['content-length'], '4');
    assert.equal(headers['content-type'], 'application/octet-stream');
    assert.equal(headers['x-agent-chat'], '1');
    assert.equal(headers['x-agent-key'], 'agent');
    assert.equal(headers['x-work-key'], 'work');
    assert.equal(headers['x-work-cap'], 'cap');
    assert.equal(data, '00ff0d0a');
  }
});

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) {
    if (error.code !== 'ESRCH') throw error;
    return false;
  }
}

for (const tier of ['host', 'win']) {
  for (const killed of [true, false]) {
    winTest(tier + ' Job kills detached grandchild on ' + (killed ? 'runner termination' : 'normal exit'), async t => {
      const f = fixture(t);
      const plan = tier === 'win' ? f.turn() : {
        binPath: sb.ensureWinSandboxBinary(stateDir).binPath,
        args: sb.buildHostJobArgs({ cwd: f.cwd, exe: process.execPath }),
      };
      const { child, done } = f.start(plan, () => {
        const fs = require('node:fs');
        // Keep the grandchild independent of both the runner's pipes and the
        // Windows NUL device. Use only handles to files in this test's cwd.
        const input = fs.openSync('child.in', 'wx+');
        const output = fs.openSync('child.out', 'wx+');
        const script = 'console.log(process.pid); setTimeout(() => {}, 20000)';
        try {
          const gc = require('node:child_process').spawn(process.execPath, ['-e', script],
            { detached: true, stdio: [input, output, output], windowsHide: true });
          gc.unref();
          gc.on('spawn', () => console.log(gc.pid));
        } finally {
          fs.closeSync(input);
          fs.closeSync(output);
        }
        process.stdin.once('data', () => process.exit(0));
      });
      const lines = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
      const line = await lines.next();
      if (line.done) assert.fail((await done).stderr);
      const pid = Number(line.value);
      assert.ok(Number.isSafeInteger(pid) && pid > 0);
      // A PID alone does not establish that the nested process started.
      const output = path.join(f.cwd, 'child.out');
      for (let i = 0; i < 200 && !fs.statSync(output).size && alive(pid); i++) await delay(25);
      assert.equal(fs.readFileSync(output, 'utf8').trim(), String(pid), 'grandchild did not report ready');
      assert.equal(alive(pid), true, 'grandchild must be alive before closing job');
      if (killed) child.kill();
      else child.stdin.end('exit\n');
      const result = await done;
      if (!killed) assert.equal(result.code, 0, result.stderr);
      for (let i = 0; i < 40 && alive(pid); i++) await delay(25);
      assert.equal(alive(pid), false, 'detached grandchild survived job closure');
    });
  }
}

function acl(dir) {
  return execFileSync(path.join(process.env.SystemRoot, 'System32', 'icacls.exe'), [dir], { windowsHide: true });
}

winTest('Git hooks resist both overwrite and create, then cleanup restores ACLs and deletes the profile', async t => {
  const f = fixture(t);
  const hooks = path.join(f.cwd, '.git', 'hooks'), existing = path.join(hooks, 'pre-commit');
  fs.mkdirSync(hooks, { recursive: true });
  fs.writeFileSync(existing, 'original');
  const config = path.join(f.cwd, '.git', 'config');
  fs.writeFileSync(config, '[core]\n');
  const targets = [f.cwd, hooks, existing, config];
  const original = targets.map(acl);
  const plan = f.turn();
  assert.deepEqual(plan.denyW, [hooks, config]);
  const result = await f.run(plan, () => {
    const fs = require('node:fs');
    console.log(JSON.stringify(['ordinary', '.git/hooks/pre-commit', '.git/hooks/new', '.git/config'].map(file => {
      try { fs.writeFileSync(file, 'modified'); return 'ok'; } catch (e) { return e.code; }
    })));
  });
  assert.equal(result[0], 'ok');
  denied(result[1]);
  denied(result[2]);
  denied(result[3]);
  assert.equal(fs.readFileSync(config, 'utf8'), '[core]\n');
  assert.equal(fs.readFileSync(existing, 'utf8'), 'original');
  assert.ok(fs.existsSync(f.profile));
  assert.notDeepEqual(acl(f.cwd), original[0]);
  assert.ok(f.cleanup() >= 3);
  assert.equal(fs.existsSync(plan.sandboxHome), false);
  for (const [i, target] of targets.entries()) {
    assert.ok(acl(target).equals(original[i]), 'ACL was not restored for ' + path.basename(target));
  }
  const records = JSON.parse(fs.readFileSync(path.join(stateDir, 'sandbox', 'grants.json'), 'utf8'));
  assert.equal(records[plan.sidName], undefined);
  assert.equal(fs.readdirSync(path.dirname(plan.binPath)).some(file => file.endsWith('.acl')), false);
});


winTest('a missing hooks directory stays absent and Git can create locks, objects and refs', async t => {
  const f = fixture(t);
  const dot = path.join(f.cwd, '.git');
  const hooks = path.join(dot, 'hooks');
  const config = path.join(dot, 'config');
  fs.mkdirSync(path.join(dot, 'objects'), { recursive: true });
  fs.mkdirSync(path.join(dot, 'refs'));
  fs.writeFileSync(path.join(dot, 'HEAD'), 'ref: refs/heads/main\n');
  // Without a config the guard must protect the whole directory. Extending
  // this ACL to initialized repositories would also prevent Git's index lock.
  const incomplete = f.turn();
  assert.deepEqual(incomplete.denyW, [dot]);
  denied(await f.run(incomplete, () => {
    const fs = require('node:fs');
    try { fs.writeFileSync('.git/index.lock', ''); console.log('"writable"'); }
    catch (e) { console.log(JSON.stringify(e.code)); }
  }));
  incomplete.close();
  fs.writeFileSync(config, '[core]\n');
  const plan = f.turn();
  assert.deepEqual(plan.denyW, [config]);
  assert.equal(fs.existsSync(hooks), false);
  const result = await f.run(plan, () => {
    const fs = require('node:fs');
    fs.writeFileSync('.git/index.lock', '', { flag: 'wx' });
    fs.unlinkSync('.git/index.lock');
    fs.mkdirSync('.git/objects/ab');
    fs.mkdirSync('.git/refs/heads');
    try { fs.writeFileSync('.git/config', 'changed'); console.log('"writable"'); }
    catch (e) { console.log(JSON.stringify(e.code)); }
  });
  denied(result);
  plan.close();
  assert.equal(fs.existsSync(hooks), false);
  fs.mkdirSync(hooks);
  fs.writeFileSync(path.join(hooks, 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const { hostGitFlags } = require('../src/server/snapshots');
  execFileSync('git', [...hostGitFlags(f.cwd), 'hook', 'run', '--ignore-missing', 'pre-commit'],
    { cwd: f.cwd, windowsHide: true });
  const next = f.turn();
  assert.deepEqual(next.denyW, [hooks, config]);
  denied(await f.run(next, () => {
    const fs = require('node:fs');
    try { fs.writeFileSync('.git/hooks/pre-commit', 'changed'); console.log('"writable"'); }
    catch (e) { console.log(JSON.stringify(e.code)); }
  }));
  next.close();
});

winTest('replacing a login isolates its home even when resuming the same account', t => {
  const f = fixture(t);
  const opts = { accountAuthDir: f.homeDir, accountId: 'chosen', accountGeneration: 'original' };
  fs.writeFileSync(path.join(f.homeDir, 'auth.json'), 'first');
  const first = f.turn(opts);
  fs.writeFileSync(path.join(first.env.CODEX_HOME, 'history'), 'private');
  first.close();
  const same = f.turn(opts);
  assert.equal(same.sandboxHome, first.sandboxHome);
  same.close();
  fs.writeFileSync(path.join(f.homeDir, 'auth.json'), 'second');
  const replaced = f.turn({ ...opts, accountGeneration: 'replacement' });
  assert.notEqual(replaced.sandboxHome, first.sandboxHome);
  assert.equal(fs.existsSync(path.join(replaced.env.CODEX_HOME, 'history')), false);
  assert.equal(fs.readFileSync(path.join(replaced.env.CODEX_HOME, 'auth.json'), 'utf8'), 'second');
  replaced.close();
});

winTest('concurrent jobs isolate profile SIDs, protected ACLs and writable account homes, then clean all profiles', async t => {
  const f = fixture(t);
  const dot = path.join(f.cwd, '.git');
  fs.mkdirSync(dot);
  const config = path.join(dot, 'config');
  fs.writeFileSync(config, '[core]\n');
  const before = [f.cwd, config].map(acl);
  const source = path.join(f.homeDir, 'auth.json');
  fs.writeFileSync(source, 'selected');
  const options = { stateDir, convKey: f.convKey, cwd: f.cwd, accountId: 'chosen', accountAuthDir: f.homeDir };
  function prepare(id, mode, overrides = {}, resumeId) {
    const plan = sb.prepareWinSandboxTurn({ id, agent: 'codex', mode, resumeId }, { ...options, ...overrides });
    assert.equal(plan.ok, true, plan.error);
    assert.equal(plan.sidName, sb.profileNameFor(f.convKey + ':' + id));
    return plan;
  }
  const first = prepare('first', 'safe');
  const firstFile = path.join(first.env.CODEX_HOME, 'auth.json');
  fs.writeFileSync(source, 'updated');
  const second = prepare('second', 'readonly');
  assert.notEqual(first.sidName, second.sidName);
  assert.notEqual(first.env.CODEX_HOME, second.env.CODEX_HOME);
  assert.equal(fs.readFileSync(firstFile, 'utf8'), 'selected');
  assert.equal(fs.readFileSync(path.join(second.env.CODEX_HOME, 'auth.json'), 'utf8'), 'updated');
  const probe = other => {
    const fs = require('node:fs');
    console.log(JSON.stringify([
      () => fs.readFileSync(other), () => fs.writeFileSync('.git/config', 'blocked'),
      () => fs.writeFileSync('ordinary-' + process.pid, 'ok'),
    ].map(fn => { try { fn(); return 'ok'; } catch (e) { return e.code; } })));
  };
  const [a, b] = await Promise.all([
    f.run(first, probe, path.join(second.env.CODEX_HOME, 'auth.json')), f.run(second, probe, firstFile),
  ]);
  denied(a[0]); denied(a[1]); assert.equal(a[2], 'ok');
  b.forEach(denied);
  first.close();
  second.close({ sessionId: 'second-session' });
  const resumedSecond = prepare('second-again', 'safe', {}, 'second-session');
  assert.equal(resumedSecond.env.CODEX_HOME, second.env.CODEX_HOME);
  const resumed = prepare('resumed', 'safe');
  assert.equal(resumed.env.CODEX_HOME, first.env.CODEX_HOME);
  resumedSecond.close();
  const replaced = prepare('replacement', 'safe', { accountGeneration: 'new-login' }, 'second-session');
  assert.notEqual(replaced.env.CODEX_HOME, second.env.CODEX_HOME);
  replaced.close();
  const different = prepare('other-account', 'safe', { accountId: 'other' });
  assert.notEqual(different.env.CODEX_HOME, resumed.env.CODEX_HOME);
  const journal = path.join(stateDir, 'sandbox', 'grants.json');
  const profiles = JSON.parse(fs.readFileSync(journal, 'utf8'));
  for (const plan of [first, second, resumed, resumedSecond, replaced, different]) assert.ok(profiles[plan.sidName]);
  f.cleanup();
  for (const plan of [first, second, resumed, resumedSecond, replaced, different]) {
    assert.equal(fs.existsSync(path.join(process.env.LOCALAPPDATA, 'Packages', plan.sidName)), false);
    assert.equal(fs.existsSync(plan.sandboxHome), false);
    assert.equal(JSON.parse(fs.readFileSync(journal, 'utf8'))[plan.sidName], undefined);
  }
  [f.cwd, config].forEach((file, i) => assert.ok(before[i].equals(acl(file))));
});

winTest('selected accounts fail closed, blocked cwd and broker credentials never pass through', t => {
  const f = fixture(t);
  const opts = { stateDir, convKey: f.convKey, cwd: f.cwd };
  const job = { id: 'chosen', agent: 'codex', account: { id: 'named' } };
  for (const accountAuthDir of [undefined, path.join(f.base, 'missing'), f.homeDir]) {
    assert.equal(sb.prepareWinSandboxTurn(job, { ...opts, accountAuthDir }).ok, false);
  }
  assert.equal(sb.prepareWinSandboxTurn({}, { ...opts, blockedDirs: [f.cwd] }).ok, false);
  const broker = sb.prepareWinSandboxTurn(job, { ...opts, broker: true, port: 1234 });
  assert.equal(broker.ok, true, broker.error);
  assert.equal(broker.env.AGENT_CHAT_PIPE, undefined);
  assert.equal(broker.args.includes('--pipe-name'), false);
  assert.equal(broker.args.includes('--mcp-port'), false);
  assert.deepEqual(fs.readdirSync(broker.env.HOME), []);
  assert.deepEqual(broker.close().errors, []);
  assert.equal(fs.existsSync(broker.sandboxHome), false);
});
