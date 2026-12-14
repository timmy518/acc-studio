'use strict';
// Unified World Checkpoint Manifest, Multi-Store Consistency Doctor, Safe Repair,
// and Lossless-Safe Garbage Collector (never removes context_archive, studio_revs, runs, or studio_ops).
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const T = require('../core/studio-tree');

const now = () => new Date().toISOString();
const uid = () => crypto.randomUUID();

function initHealthTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS studio_world_manifests (
      id TEXT PRIMARY KEY,
      p TEXT NOT NULL,
      task TEXT,
      rev_id TEXT NOT NULL,
      jj_op_id TEXT,
      jj_change_id TEXT,
      dolt_commits_json TEXT NOT NULL,
      catalog_version TEXT,
      session_pointer_json TEXT,
      label TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS studio_world_proj ON studio_world_manifests(p, created_at DESC);
  `);
}

function isNetworkSharePath(p) {
  if (!p) return false;
  const s = String(p);
  return /^\\\\[^\\]+\\/.test(s) || /^\/\/[^/]+\//.test(s);
}

function readJjSnapshot(s, p) {
  try {
    const {repoDir,runJj} = require('../vcs/studio-jj');
    const dir = repoDir(s,p);
    if (!fs.existsSync(path.join(dir,'.jj'))) return {present:false,opId:null,changeId:null,divergent:[]};
    if (!s.jj?.available()) throw Error('jj 실행 파일을 찾을 수 없습니다.');
    const read = args => runJj(dir,['--ignore-working-copy',...args]).trim();
    // Read every pointer at the same immutable operation without snapshotting the working copy.
    const opId = read(['op','log','--no-graph','-n','1','-T','id']);
    const log = (rev, template) => read(['--at-operation',opId,'log','-r',rev,'--no-graph','-T',template]);
    const changeId = log('@','change_id');
    const rows = log('divergent()', 'change_id.short() ++ "\\t" ++ commit_id.short() ++ "\\n"');
    const divergent = rows ? rows.split(/\r?\n/).map(line => {
      const [changeId,commitId] = line.split('\t'); return { changeId,commitId };
    }) : [];
    return { present:true, opId, changeId, divergent };
  } catch (e) {
    return { present: true, error: e.message, opId: null, changeId: null, divergent: [] };
  }
}

async function readDoltSnapshot(s, p) {
  const out = Object.create(null);
  if (!s.dolt) return out;
  const names = await s.dolt.listDbs(p);
  if (names.length && !s.dolt.available()) throw Error('Dolt 실행 파일을 찾을 수 없습니다.');
  for (const name of names) {
    const result = await s.dolt.branches(p, name);
    if (!result.branches?.length || result.branches.some(b => !b.name || !b.hash)) throw Error('Dolt 브랜치를 읽을 수 없습니다: ' + name);
    out[name] = Object.fromEntries(result.branches.map(b => [b.name, b.hash]));
  }
  return out;
}

async function captureManifest(s, p, { taskId = null, revId = null, label = '' } = {}) {
  initHealthTables(s.db);
  const proj = s.project(p);
  const task = taskId ? s.task(p, taskId) : null;
  const targetRev = revId || task?.tip || proj.main;
  const rev = s.rev(p, targetRev);
  const jj = readJjSnapshot(s, p);
  if (jj.error) throw Error(jj.error);
  const doltCommits = await readDoltSnapshot(s, p);
  const cat = s.catalog?.getCatalog(p);
  const catalogVersion = cat?.catalog?.catalog_version || null;
  if (cat?.project?.latest_catalog && !catalogVersion) throw Error('카탈로그가 가리키는 버전을 찾을 수 없습니다.');
  const sessionPointer = rev.meta?.sessionPointer || null;

  const id = uid();
  const createdAt = now();
  s.db.prepare(`
    INSERT INTO studio_world_manifests(id, p, task, rev_id, jj_op_id, jj_change_id, dolt_commits_json, catalog_version, session_pointer_json, label, created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)
  `).run(
    id, p, taskId || null, targetRev,
    jj.opId || null, jj.changeId || null,
    JSON.stringify(doltCommits),
    catalogVersion,
    sessionPointer ? JSON.stringify(sessionPointer) : null,
    String(label || 'world-checkpoint').slice(0, 180),
    createdAt
  );
  return {
    id, p, task: taskId || null, rev_id: targetRev,
    jj_op_id: jj.opId || null, jj_change_id: jj.changeId || null,
    dolt_commits: doltCommits,
    catalog_version: catalogVersion,
    session_pointer: sessionPointer,
    label: String(label || 'world-checkpoint').slice(0, 180),
    created_at: createdAt
  };
}

function listManifests(s, p, limit = 25) {
  initHealthTables(s.db);
  const n = Math.min(Math.max(Number(limit) || 25, 1), 100);
  return s.db.prepare('SELECT * FROM studio_world_manifests WHERE p=? ORDER BY created_at DESC,rowid DESC LIMIT ?').all(p, n).map(r => ({
    ...r,
    dolt_commits: JSON.parse(r.dolt_commits_json || '{}'),
    session_pointer: r.session_pointer_json ? JSON.parse(r.session_pointer_json) : null
  }));
}

async function doctor(s, p, { coordinator = null } = {}) {
  initHealthTables(s.db);
  const warnings = [];
  const drifts = [];

  if (isNetworkSharePath(s.v.state)) {
    warnings.push({ code: 'smb_state_path', severity: 'high', message: 'state 폴더가 네트워크 공유(SMB/UNC) 경로에 있습니다. SQLite WAL·jj는 로컬 디스크 또는 NAS 코디네이터 단일 라이터 API로만 접근하세요.' });
  }

  const proj = s.db.prepare('SELECT * FROM studio_projects WHERE p=?').get(p);
  if (!proj) {
    return { ok: true, status: 'uninitialized', warnings, drifts: [], jjDivergent: [], staleClaims: [], latestManifest: null };
  }

  // 1. Verify studio_revs referential integrity for main & open tasks
  if (!s.db.prepare('SELECT 1 FROM studio_revs WHERE p=? AND id=?').get(p, proj.main)) {
    drifts.push({ store: 'studio_revs', severity: 'critical', message: `main 리비전(${proj.main})이 studio_revs에 없습니다.` });
  }
  const openTasks = s.db.prepare("SELECT * FROM studio_tasks WHERE p=? AND state='open'").all(p);
  for (const t of openTasks) {
    if (!s.db.prepare('SELECT 1 FROM studio_revs WHERE p=? AND id=?').get(p, t.tip)) {
      drifts.push({ store: 'studio_revs', severity: 'critical', task: t.id, message: `분기 ${t.title}의 tip(${t.tip})이 studio_revs에 없습니다.` });
    }
    if (t.folder && !fs.existsSync(t.folder)) {
      warnings.push({ code: 'missing_checkout_folder', task: t.id, message: `분기 ${t.title}의 체크아웃 폴더가 디스크에 없습니다: ${t.folder}` });
    }
  }

  // 2. Compare latest World Checkpoint Manifest against live jj, dolt, catalog pointers
  const manifests = listManifests(s, p, 1);
  const latestManifest = manifests[0] || null;
  const jj = readJjSnapshot(s, p);
  let doltNow;
  try { doltNow = await readDoltSnapshot(s, p); }
  catch (e) { warnings.push({ code: 'dolt_probe_error', message: e.message }); }
  const cat = s.catalog?.getCatalog(p);
  const catVerNow = cat?.catalog?.catalog_version || null;

  if (cat?.project?.latest_catalog && !catVerNow) drifts.push({store:'catalog',severity:'high',expected:cat.project.latest_catalog,actual:null,message:'연결한 카탈로그 버전을 찾을 수 없습니다.'});
  if (jj.divergent && jj.divergent.length) {
    drifts.push({
      store: 'jj',
      severity: 'high',
      message: `jj 저장소에 divergent change ${jj.divergent.length}건이 감지되었습니다. jj op-restore 또는 수동 해결이 필요합니다.`,
      items: jj.divergent
    });
  }
  if (jj.error) {
    warnings.push({ code: 'jj_probe_error', message: 'jj 상태 확인 오류: ' + jj.error });
  }

  if (latestManifest) {
    if (!latestManifest.task && latestManifest.rev_id !== proj.main) {
      drifts.push({ store: 'studio_revs', severity: 'medium', expected: latestManifest.rev_id, actual: proj.main, message: `최신 통합 매니페스트(${latestManifest.rev_id.slice(0, 8)}) 이후 main(${proj.main.slice(0, 8)})이 이동했습니다.` });
    }
    if (latestManifest.task) {
      const tip = s.db.prepare('SELECT tip FROM studio_tasks WHERE id=? AND p=?').get(latestManifest.task, p)?.tip;
      if (tip !== latestManifest.rev_id) drifts.push({ store: 'studio_revs', task: latestManifest.task, expected: latestManifest.rev_id, actual: tip || null, severity: 'medium' });
    }
    // Legacy manifests stored a 16-character operation ID.
    if (latestManifest.jj_op_id && !jj.opId?.startsWith(latestManifest.jj_op_id)) {
      drifts.push({ store: 'jj', severity: 'medium', expected: latestManifest.jj_op_id, actual: jj.opId, message: `jj op ID가 매니페스트(${latestManifest.jj_op_id})와 다릅니다(${jj.opId}).` });
    }
    if (latestManifest.catalog_version && latestManifest.catalog_version !== catVerNow) {
      drifts.push({ store: 'catalog', severity: 'low', expected: latestManifest.catalog_version, actual: catVerNow, message: `NAS 자료 카탈로그 버전이 매니페스트(${latestManifest.catalog_version})에서 ${catVerNow}로 변경되었습니다.` });
    }
    for (const [dbName, expectedBranches] of Object.entries(latestManifest.dolt_commits || {})) {
      if (!doltNow) break;
      const actualBranches = doltNow[dbName];
      if (!actualBranches) {
        drifts.push({ store: 'dolt', severity: 'high', db: dbName, message: `매니페스트에 기록된 Dolt DB(${dbName})가 현재 디스크에 없습니다.` });
        continue;
      }
      for (const [branch, hash] of Object.entries(expectedBranches)) {
        if (actualBranches[branch] !== hash) drifts.push({ store: 'dolt', severity: 'medium', db: dbName, branch, expected: hash, actual: actualBranches[branch] || null, message: 'DB 브랜치가 저장 시점과 다릅니다.' });
      }
    }
  }

  // 3. Stale claims & expired leases
  const staleClaims = typeof s.staleClaims === 'function' ? s.staleClaims(p, coordinator) : [];
  if (staleClaims.length) {
    warnings.push({ code: 'stale_claims', count: staleClaims.length, message: `만료·보관·오프라인 워커 선점(claim) ${staleClaims.length}건이 남아 있습니다.` });
  }
  const nowMs = Date.now();
  const expiredQueueLeases = s.db.prepare('SELECT count(*) n FROM studio_leases WHERE until <= ? AND q IN (SELECT id FROM studio_queue WHERE p=?)').get(nowMs,p).n;
  const expiredRunnerLeases = s.db.prepare('SELECT count(*) n FROM studio_runner_leases WHERE until <= ? AND task IN (SELECT id FROM studio_tasks WHERE p=?)').get(nowMs,p).n;
  if (expiredQueueLeases || expiredRunnerLeases) {
    warnings.push({ code: 'expired_leases', queue: expiredQueueLeases, runner: expiredRunnerLeases, message: `만료된 실행/큐 리스가 남아 있습니다 (queue=${expiredQueueLeases}, runner=${expiredRunnerLeases}).` });
  }

  // 4. Storage footprint
  const dbPath = path.join(s.v.state, 'work-versions.sqlite');
  const dbBytes = fs.existsSync(dbPath) ? fs.statSync(dbPath).size : 0;
  const objectsCount = s.db.prepare('SELECT count(*) n FROM objects').get().n;
  const contextCount = s.db.prepare('SELECT count(*) n FROM context_archive WHERE project_id=?').get(p).n;

  const status = drifts.length ? 'drift' : (warnings.length ? 'warning' : 'healthy');
  return {
    ok: drifts.length === 0,
    status,
    project: p,
    main: proj.main,
    warnings,
    drifts,
    jjDivergent: jj.divergent || [],
    staleClaims,
    latestManifest,
    storage: { dbBytes, objectsCount, contextCount, doltDbs: Object.keys(doltNow || {}) }
  };
}

function repair(s, p, { coordinator = null, releaseStaleClaims = true, clearExpiredLeases = true } = {}) {
  return s.v.tx(() => {
    const releasedClaims = releaseStaleClaims ? s.reapClaims(p, coordinator).removed : 0;
    let clearedLeases = 0;
    if (clearExpiredLeases) {
      const nowMs = Date.now();
      s.db.prepare("UPDATE studio_queue SET status='pending' WHERE p=? AND status='testing' AND id IN (SELECT q FROM studio_leases WHERE until<=?)").run(p, nowMs);
      clearedLeases += s.db.prepare("DELETE FROM studio_leases WHERE until<=? AND q IN (SELECT id FROM studio_queue WHERE p=?)").run(nowMs,p).changes;
      clearedLeases += s.db.prepare("DELETE FROM studio_runner_leases WHERE until<=? AND task IN (SELECT id FROM studio_tasks WHERE p=?)").run(nowMs,p).changes;
    }
    return { ok: true, releasedClaims, clearedLeases };
  });
}

// Every entry, including ignored files, must belong to this immutable checkout.
function verifiedCheckout(folder, files, cutoff) {
  const directories = new Set();
  for (const file of Object.keys(files)) {
    T.rel(file);
    for (let i = file.indexOf('/'); i !== -1; i = file.indexOf('/', i+1))
      directories.add(file.slice(0, i));
  }
  let bytes = 0, count = 0;
  function walk(dir, base) {
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.mtimeMs > cutoff) return false;
    for (const item of fs.readdirSync(dir,{withFileTypes:true})) {
      const rel = base ? base + '/' + item.name : item.name;
      const full = path.join(dir, item.name);
      if (item.isSymbolicLink()) return false;
      if (item.isDirectory()) {
        if (!directories.has(rel) || !walk(full, rel)) return false;
        continue;
      }
      if (!item.isFile() || !Object.hasOwn(files,rel)) return false;
      const st = fs.lstatSync(full);
      if (!st.isFile() || st.mtimeMs > cutoff) return false;
      const fd = fs.openSync(full,'r');
      const hash = crypto.createHash('sha256');
      try {
        const buf = Buffer.allocUnsafe(65536);
        let n;
        while ((n = fs.readSync(fd,buf)) > 0) hash.update(buf.subarray(0,n));
      } finally { fs.closeSync(fd); }
      if (hash.digest('hex') !== files[rel]) return false;
      bytes += st.size;
      count++;
    }
    return true;
  }
  return walk(folder,'') && count === Object.keys(files).length ? { bytes, directories } : null;
}

function gc(s, { projectId, dryRun = true, olderThanHours = 24, vacuumOrphanBlobs = false } = {}) {
  s.project(projectId || '');
  const age = Number(olderThanHours);
  if (!Number.isFinite(age) || age < 0) throw Error('보관 기간은 0 이상이어야 합니다.');
  const cutoff = Date.now() - age * 3600000;
  const area = fs.realpathSync(s.v.area);
  const result = { ok: true, dryRun, olderThanHours: age, abandonedCheckouts: [], removedJjWorkspaces: [],
    removedRewindRows: 0, removedOrphanBlobs: 0, reclaimedBytes: 0, retained: [] };
  // Shared objects lack project ownership; live snapshot caches can reference them.
  // jj workspaces are user-named and may contain uncommitted work.
  if (vacuumOrphanBlobs) result.retained.push({kind:'shared_objects', reason:'실행 중 작업과 다른 프로젝트의 공유 객체는 보존합니다.'});
  return s.v.tx(() => {
    const rows = s.db.prepare("SELECT c.folder,c.tip,t.id FROM studio_checkouts c JOIN studio_tasks t ON t.id=c.task " +
      "WHERE t.p=? AND t.state IN ('merged','archived') AND NOT EXISTS (SELECT 1 FROM studio_tasks a WHERE a.state='open' AND a.folder=c.folder) " +
      "AND NOT EXISTS (SELECT 1 FROM studio_runner_leases l WHERE l.task=t.id AND l.until>?) " +
      "AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.folder=c.folder AND r.final IS NULL)").all(projectId,Date.now());
    const protectedPaths = s.db.prepare('SELECT folder,materials_dir,nas_catalog_dir FROM registered_projects').all()
      .flatMap(r => [r.folder,r.materials_dir,r.nas_catalog_dir]).concat(s.v.library || []).filter(Boolean);
    for (const row of rows) {
      const folder = path.resolve(row.folder);
      if (path.dirname(folder) !== area || !/^agent-[A-Za-z0-9]{6}$/.test(path.basename(folder)) ||
          !fs.existsSync(folder) || fs.realpathSync(folder) !== folder) continue;
      const contains = (a,b) => {
        const rel = path.relative(a,b);
        return !rel || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
      };
      if (protectedPaths.some(f => contains(folder,f) || contains(f,folder))) continue;
      const files = s.rev(projectId,row.tip).tree.files;
      const snapshot = verifiedCheckout(folder,files,cutoff);
      if (!snapshot) continue;
      if (!dryRun) {
        const parked = path.join(area, '.gc-' + uid());
        fs.renameSync(folder,parked);
        try {
          // Recheck after detaching, then unlink only known entries. Leave any newly
          // added file intact; a nonempty directory cannot be removed by rmdir.
          if (!verifiedCheckout(parked, files, Infinity)) throw Error('정리 도중 파일이 변경되었습니다.');
          for (const file of Object.keys(files)) fs.unlinkSync(path.join(parked,file));
          for (const dir of [...snapshot.directories].sort((a,b) => b.length-a.length)) fs.rmdirSync(path.join(parked,dir));
          fs.rmdirSync(parked);
        } catch (error) {
          if (!fs.existsSync(folder)) fs.renameSync(parked,folder);
          result.ok = false;
          result.retained.push({folder: fs.existsSync(parked) ? parked : folder,reason:error.message});
          continue;
        }
        s.db.prepare('DELETE FROM studio_checkouts WHERE folder=? AND task=?').run(row.folder,row.id);
        s.db.prepare('UPDATE studio_tasks SET folder=NULL WHERE id=? AND folder=?').run(row.id,row.folder);
      }
      result.abandonedCheckouts.push({ folder, bytes:snapshot.bytes });
      result.reclaimedBytes += snapshot.bytes;
    }
    const filter = "consumed=1 AND task IN (SELECT id FROM studio_tasks WHERE p=? AND state IN ('merged','archived'))";
    result.removedRewindRows = s.db.prepare('SELECT count(*) n FROM studio_rewinds WHERE '+filter).get(projectId).n;
    if (!dryRun) s.db.prepare('DELETE FROM studio_rewinds WHERE '+filter).run(projectId);
    return result;
  });
}


const objectSchema = new Map(`studio_points:id,p,name,bundle,at
studio_world_manifests:id,p,task,rev_id,jj_op_id,jj_change_id,dolt_commits_json,catalog_version,session_pointer_json,label,created_at
studio_git:p,rev,oid
studio_frames:rev,run,seq,trace
studio_trials:task,draft
studio_native_reads:p,rev,file,connection,name,hash
studio_native_exports:p,task,connection,name,revision,file,at
studio_leases:q,worker,until
studio_rewinds:task,agent,resume_id,source_rev,consumed
studio_assignments:run,task,tip,draft,policy
studio_mounts:token,p,task,expires
studio_evals:id,p,draft,run,ok,detail,at
studio_channels:p,stable,canary,percent
studio_drafts:id,p,parent,name,spec,at
studio_stack:origin,leaf
spaces:folder,project,head
studio_deploys:id,p,before,after,at
registered_projects:project_id,folder,name,materials_dir,github_repo,auto_push,nas_catalog_dir,created,meta
context_compactions:id,project_id,conv_root,session_id,agent,detected_at,reason,last_input_tokens,new_input_tokens,recovered_turn_run,injected_at
runs:id,folder,project,parent,started,initial,final
studio_ops:id,p,ref,before,after,oldBase,newBase,kind,at
studio_queue:id,p,task,tip,deps,status,info,at
definitions:id,project,source,parent,created,name,spec
events:seq,run,at,type,body
object_parts:hash,size,parts
studio_checkouts:folder,task,tip
content_chunks:hash,size,body
context_labels:entry_id,label,reason,source
studio_runner_leases:task,run,worker,until
studio_tasks:id,p,title,owner,base,tip,parent,folder,source,state
context_archive:id,entry_uid,project_id,conv_root,parent_conv,seq,run_id,task_id,rev_id,agent,created_at,request_text,answer_text,tools_text,summary,files_json,active_decisions_json,pinned,superseded_by
studio_projects:p,main,source
studio_reviews:id,p,task,tip,status,note,at,decided
objects:hash,body
pins:folder,materials
context_supersessions:older,newer
forks:folder,point,source
context_token_track:session_key,project_id,conv_root,last_input_tokens,turns,updated_at
studio_published:p,ref,oid
studio_revs:id,p,parent,other,at,label,tree,run,meta
studio_claims:p,task,file,symbol,claimed_at,expires_at,worker_id
studio_remote:task,cert,expires,closed
automatic_backups:run_id,project,git_head,filename,status,attempts,retry_at,lease_owner,lease_until,last_error,verified_at,backup_path
backup_queue:run_id,project,git_head,queued_at,local_status,extra_status,local_point,extra_point,attempts,retry_at,last_error,done_at
backup_lease:id,owner,until
auto_push_log:id,project_id,run_id,rev_id,remote,branch,head,ok,pushed,skipped,error,at
detached_versions:version,turn_id,replacement,reason,at
reviewed_changes:version,turn_id,commits,changes,at
unattributed_changes:id,folder,file,jobs_json,convs_json,first_seen,settled_at,commit_sha`.trim().split('\n').map(line => line.split(':')));

function checkObjectSchema(db) {
  const tables = db.prepare('PRAGMA main.table_list').all();
  const stores = ['objects','object_parts','content_chunks'];
  const roots = [];
  const columns = db.prepare('SELECT name FROM pragma_table_xinfo(?) ORDER BY cid');
  const ftsNames = new Set(['context_fts_data','context_fts_idx','context_fts_content','context_fts_docsize','context_fts_config']);
  for (const t of tables) {
    if (t.name.startsWith('sqlite_')) continue;
    if ((t.type === 'virtual' && t.name === 'context_fts') ||
        (t.type === 'shadow' && ftsNames.has(t.name))) continue;
    if (t.type !== 'table' || !objectSchema.has(t.name) ||
        columns.all(t.name).map(c=>c.name).join(',') !== objectSchema.get(t.name))
      throw Error('지원하지 않는 저장소 스키마: ' + t.name);
    if (!stores.includes(t.name)) roots.push(t.name);
  }
  if (!['studio_revs','runs',...stores].every(name=>tables.some(t=>t.name===name)) ||
      db.prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger' LIMIT 1").get())
    throw Error('지원하지 않는 저장소 스키마입니다.');
  return roots;
}

// A new SQLite connection in exclusive locking mode must own the WAL lock
// before scanning. An idle server or worker holding this DB open blocks GC.
function collectOfflineObjects(stateDir,{dryRun=true}={}) {
  if (!stateDir) throw Error('state 폴더를 지정하세요.');
  const file = fs.realpathSync(path.join(stateDir,'work-versions.sqlite'));
  const {DatabaseSync} = require('node:sqlite');
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=0; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE');
    if (db.prepare('PRAGMA journal_mode').get().journal_mode !== 'wal') throw Error('WAL 데이터베이스만 지원합니다.');
    const roots = checkObjectSchema(db);
    // All projects and histories participate, including nested references in
    // frame/transcript objects, event payloads, manifests and native table imports.
    const known = new Set(db.prepare('SELECT hash FROM objects UNION SELECT hash FROM object_parts').iterate().map(r=>r.hash));
    const chunks = new Set(db.prepare('SELECT hash FROM content_chunks').iterate().map(r=>r.hash));
    const kept = new Set(), keptChunks = new Set(), pending = [];
    function retain(id) {
      if (known.has(id) && !kept.has(id)) { kept.add(id); pending.push(id); }
      if (chunks.has(id)) keptChunks.add(id);
    }
    function scan(text) {
      for (const m of text.matchAll(/[a-fA-F0-9]{64}/g)) retain(m[0].toLowerCase());
    }
    for (const name of roots) {
      for (const row of db.prepare('SELECT * FROM "'+name+'"').iterate()) {
        for (const value of Object.values(row)) {
          if (typeof value==='string') scan(value);
          else if (value instanceof Uint8Array) scan(Buffer.from(value).toString('latin1'));
        }
      }
    }
    const parts = db.prepare('SELECT parts FROM object_parts WHERE hash=?');
    const {blocks} = require('../core/studio-objects');
    while (pending.length) {
      const id = pending.pop(), manifest = parts.get(id);
      if (manifest) {
        for (const part of JSON.parse(manifest.parts)) keptChunks.add(part);
      }
      let carry = '';
      for (const bytes of blocks(db,id)) {
        const text = carry+bytes.toString('latin1');
        scan(text);
        carry = text.slice(-63);
      }
    }
    const result={dryRun,objects:0,manifests:0,chunks:0,reusableBytes:0};
    for (const [table,column,live,counter] of [
      ['objects','body',kept,'objects'],['object_parts','parts',kept,'manifests'],
      ['content_chunks','body',keptChunks,'chunks']]) {
      const rows = db.prepare('SELECT hash,length('+column+') n FROM '+table).all();
      const del = db.prepare('DELETE FROM '+table+' WHERE hash=?');
      for (const row of rows) {
        if (live.has(row.hash)) continue;
        result[counter]++;
        result.reusableBytes+=row.n;
        if (!dryRun) del.run(row.hash);
      }
    }
    db.exec('COMMIT');
    return result;
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK');
    db.close();
  }
}

function runCli() {
  const [operation,state,mode,...extra]=process.argv.slice(2);
  try {
    if (operation!=='gc-objects' || !state || extra.length || (mode && mode!=='--apply'))
      throw Error('node bin/ops-health.js gc-objects <state-directory> [--apply]');
    console.log(JSON.stringify(collectOfflineObjects(state,{dryRun:mode!=='--apply'})));
  } catch (err) { console.error(err.message); process.exitCode=1; }
}

if (require.main === module) runCli();

module.exports = { collectOfflineObjects, initHealthTables, captureManifest, listManifests, doctor, repair, gc, isNetworkSharePath, runCli };
