'use strict';

// A reviewed correction never changes a checkpoint, parent chain, Git commit
// or turn transcript. The table also keeps old v<id> references resolvable.
function initVersionCorrections(db) {
  db.exec('CREATE TABLE IF NOT EXISTS detached_versions (version TEXT PRIMARY KEY, turn_id TEXT NOT NULL, replacement TEXT, reason TEXT NOT NULL, at TEXT NOT NULL)');
  db.exec('CREATE TABLE IF NOT EXISTS reviewed_changes (version TEXT PRIMARY KEY, turn_id TEXT NOT NULL, commits TEXT NOT NULL, changes TEXT NOT NULL, at TEXT NOT NULL)');
}

function initHistoryView(db) {
  db.exec(`CREATE TEMP VIEW IF NOT EXISTS visible_work_runs AS
    SELECT r.rowid AS rowid,r.*,coalesce(c.changes,json_extract(r.final,'$.changes')) AS owned_changes
    FROM runs r LEFT JOIN reviewed_changes c ON c.version=r.id
    WHERE NOT EXISTS (SELECT 1 FROM detached_versions d WHERE d.version=r.id)`);
}

// Call inside a transaction with a reviewed list of full IDs. Folder ownership
// today is insufficient evidence to rewrite history automatically.
function detachVersion(db, { version, turnId, replacement = null, reason }) {
  if (!db.isTransaction || !version || !turnId || !reason?.trim()) throw Error('Invalid version correction');
  const prior = db.prepare('SELECT * FROM detached_versions WHERE version=?').get(version);
  if (prior) {
    if (prior.turn_id !== turnId || prior.replacement !== replacement || prior.reason !== reason) throw Error('Conflicting version correction');
    return false;
  }
  const t = db.prepare('SELECT id, job_id, vcs_id, started_at, session_id, agent FROM tc_turns WHERE id=? AND finished_at IS NOT NULL').get(turnId);
  const sameTurn = db.prepare("SELECT project, json_extract(initial,'$.watchedFromCwd') watched FROM runs WHERE id=? AND started=? AND json_extract(initial,'$.job')=? AND json_extract(initial,'$.agent')=? AND json_extract(final,'$.session')=?");
  const match = id => t && sameTurn.get(id, t.started_at, t.job_id, t.agent, t.session_id);
  const source = match(version);
  if (db.prepare('SELECT 1 FROM detached_versions WHERE replacement=?').get(version)) throw Error('Version is still a replacement');
  if (db.prepare('SELECT 1 FROM reviewed_changes WHERE version=?').get(version)) throw Error('Version was confirmed');
  if (!source?.watched || db.prepare("SELECT 1 FROM events WHERE run=? AND type='file.edited'").get(version)) throw Error('Not an unclaimed watched version of this turn');
  if (replacement && (replacement === version || !match(replacement) ||
      db.prepare('SELECT 1 FROM detached_versions WHERE version=?').get(replacement))) throw Error('Invalid replacement version');
  db.prepare('INSERT INTO detached_versions(version,turn_id,replacement,reason,at) VALUES(?,?,?,?,?)')
    .run(version, turnId, replacement, reason, new Date().toISOString());
  db.prepare('UPDATE tc_turns SET vcs_id=? WHERE id=? AND vcs_id=?').run(replacement, turnId, version);
  return true;
}

// A local review must first establish which commits the turn made, and
// verify their exact file set and bytes. A time overlap or HEAD alone is
// insufficient. Only a complete, independently checked delta is accepted.
function confirmChanges(db, { version, turnId, commits, files }) {
  if (!db.isTransaction || !Array.isArray(commits) || !commits.length ||
      commits.some(c => !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(c))) throw Error('Invalid change review');
  const row = db.prepare(`SELECT initial, final FROM runs r JOIN tc_turns t
    ON t.id=? AND t.finished_at IS NOT NULL AND t.started_at=r.started
    AND t.job_id=json_extract(r.initial,'$.job') AND t.agent=json_extract(r.initial,'$.agent')
    AND t.session_id=json_extract(r.final,'$.session') WHERE r.id=?
    AND NOT EXISTS (SELECT 1 FROM detached_versions d WHERE d.version=r.id)`).get(turnId, version);
  if (!row) throw Error('Version does not belong to this turn');
  const initial = JSON.parse(row.initial), final = JSON.parse(row.final);
  if (!initial.gitHead || initial.gitHead === final.gitHead || commits.at(-1) !== final.gitHead ||
      final.foreign?.length || initial.base?.skipped?.length || final.after?.skipped?.length)
    throw Error('Incomplete or conflicting checkpoints');
  const changes = require('./work-diff').changedFiles(initial.base.files, final.after.files);
  const recorded = [...final.changes, ...(final.unknown || [])].map(c => c.file).sort();
  const names = JSON.stringify(changes.map(c => c.file));
  if (!changes.length || JSON.stringify(recorded) !== names || JSON.stringify(files) !== names)
    throw Error('File set does not match reviewed changes');
  const prior = db.prepare('SELECT * FROM reviewed_changes WHERE version=?').get(version);
  const refs = JSON.stringify(commits), delta = JSON.stringify(changes);
  if (prior) {
    if (prior.turn_id !== turnId || prior.commits !== refs || prior.changes !== delta) throw Error('Conflicting change review');
    return false;
  }
  db.prepare('INSERT INTO reviewed_changes VALUES(?,?,?,?,?)').run(version, turnId, refs, delta, new Date().toISOString());
  // Keep full-text lookup in step with the view, including files mentioned in the transcript.
  const entries = db.prepare('SELECT id,files_json,summary FROM visible_context_archive WHERE run_id=?').all(version);
  for (const entry of entries) {
    db.prepare('UPDATE context_fts SET files=?,summary=? WHERE entry_id=?').run(JSON.parse(entry.files_json).join(' '), entry.summary, entry.id);
  }
  return true;
}

module.exports = { initVersionCorrections, initHistoryView, detachVersion, confirmChanges };
