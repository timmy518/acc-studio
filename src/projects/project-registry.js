'use strict';
// Project registry (docs/en/design/records-by-conversation.md, "Data model: the project registry").
// A project (group) is what the user calls a project: several folders, an optional parent. Registered projects
// (work-versions.js, one folder each) stay where they are; a registered folder that is not a group path belongs to the
// group whose path contains it, or else is seen as a virtual group whose id is its project_id.
// Tables live in the same SQLite DB as work-versions (live-view passes versions.db) or in a file of their own.
const fs = require('node:fs');
const path = require('node:path');
const { T } = require('../server/i18n');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const ROLES = new Set(['main', 'dev', 'public', 'deploy', 'variant', 'prototype', 'docs', 'module']);
const SET_BY = new Set(['user', 'auto', 'migration']);
const now = () => new Date().toISOString();
const isWin = process.platform === 'win32';

// Normalized absolute path: realpath when it exists, else path.resolve; win32 lowercase; '/' separators; no trailing '/'.
function normKey(p) {
  let abs = path.resolve(String(p));
  try { abs = fs.realpathSync(abs); } catch {}
  let k = abs.replace(/\\/g, '/');
  if (isWin) k = k.toLowerCase();
  while (k.length > 1 && k.endsWith('/')) k = k.slice(0, -1);
  return k;
}
// true when key equals base or lies under it (C:/a/b does not contain C:/a/bc).
const within = (key, base) => key === base || key.startsWith(base.endsWith('/') ? base : base + '/');
const hasSecrets = p => /secrets/i.test(String(p));
// Claude Code names a project's folder by replacing every character outside [A-Za-z0-9] with '-' (path as given).
const claudeDirOf = folder => path.resolve(String(folder)).replace(/[^A-Za-z0-9]/g, '-');

const { readLocalSeed } = require('./local-seed'); // the author's groups live in projects.local.json, not here

class ProjectRegistry {
  constructor(dbOrPath, { listRegisteredProjects } = {}) {
    if (typeof dbOrPath === 'string') {
      fs.mkdirSync(path.dirname(path.resolve(dbOrPath)), { recursive: true });
      this.db = new DatabaseSync(dbOrPath);
      this.db.exec('PRAGMA busy_timeout=15000; PRAGMA journal_mode=WAL;');
      this.ownDb = true;
    } else if (dbOrPath && typeof dbOrPath.prepare === 'function') {
      this.db = dbOrPath;
      this.ownDb = false;
    } else throw new Error(T('등록부 DB가 없습니다'));
    this.listRegistered = typeof listRegisteredProjects === 'function' ? listRegisteredProjects : null;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS project_groups (id TEXT PRIMARY KEY, name TEXT NOT NULL, parent TEXT, created TEXT NOT NULL, meta TEXT NOT NULL DEFAULT '{}');
      CREATE TABLE IF NOT EXISTS project_paths (key TEXT PRIMARY KEY, path TEXT NOT NULL, group_id TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'main', registered_project TEXT, created TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS project_paths_group ON project_paths(group_id);
      CREATE TABLE IF NOT EXISTS conv_projects (conv_root TEXT PRIMARY KEY, group_id TEXT NOT NULL, set_by TEXT NOT NULL, at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS conv_projects_group ON conv_projects(group_id);`);
  }
  close() { if (this.ownDb) this.db.close(); }
  tx(fn) {
    if (this.db.isTransaction) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); this.db.exec('COMMIT'); return r; } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  // ---- registered projects (work-versions) ----
  registered() {
    let rows = [];
    try {
      if (this.listRegistered) rows = this.listRegistered() || [];
      else if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='registered_projects'").get())
        rows = this.db.prepare('SELECT project_id, folder, name FROM registered_projects').all();
    } catch { rows = []; }
    return rows.filter(r => r && r.project_id && r.folder && !hasSecrets(r.folder))
      .map(r => ({ project_id: r.project_id, folder: r.folder, name: r.name || r.project_id, key: normKey(r.folder) }));
  }

  // ---- groups ----
  rowToGroup(r) {
    let meta = {};
    try { meta = JSON.parse(r.meta || '{}'); } catch {}
    return { id: r.id, name: r.name, parent: r.parent || null, created: r.created, meta, paths: this.pathsOf(r.id) };
  }
  pathsOf(groupId) {
    return this.db.prepare('SELECT key, path, role, registered_project FROM project_paths WHERE group_id=? ORDER BY created, key').all(groupId)
      .map(p => ({ key: p.key, path: p.path, role: p.role, registered_project: p.registered_project || null }));
  }
  // Groups of the DB with their paths. {virtual:true} adds registered projects that belong to no group as virtual groups.
  groups({ virtual = false } = {}) {
    const out = this.db.prepare('SELECT * FROM project_groups ORDER BY created, id').all().map(r => this.rowToGroup(r));
    if (virtual) {
      const ids = new Set(out.map(g => g.id));
      for (const g of this.virtualGroups()) if (!ids.has(g.id)) out.push(g);
    }
    return out;
  }
  group(id) {
    if (!id) return null;
    const r = this.db.prepare('SELECT * FROM project_groups WHERE id=?').get(String(id));
    if (r) return this.rowToGroup(r);
    return this.virtualGroups().find(g => g.id === id) || null;
  }
  // Registered folders not inside any group path and not linked to a group: one virtual group each.
  virtualGroups() {
    const paths = this.db.prepare('SELECT key, registered_project FROM project_paths').all();
    const linked = new Set(paths.map(p => p.registered_project).filter(Boolean));
    const out = [];
    for (const r of this.registered()) {
      if (linked.has(r.project_id) || paths.some(p => within(r.key, p.key))) continue;
      out.push(this.virtualOf(r));
    }
    return out;
  }
  virtualOf(r) {
    return { id: r.project_id, name: r.name, parent: null, created: null, meta: {}, virtual: true,
      paths: [{ key: r.key, path: r.folder, role: 'main', registered_project: r.project_id }] };
  }
  upsertGroup({ id, name, parent = null, meta } = {}) {
    id = String(id == null ? '' : id).trim();
    if (!id || id.length > 100 || /[\s\\/]/.test(id)) throw new Error(T('프로젝트 id가 올바르지 않습니다'));
    return this.tx(() => {
      const existing = this.db.prepare('SELECT * FROM project_groups WHERE id=?').get(id);
      const nm = name != null ? String(name).trim() : existing?.name;
      if (!nm) throw new Error(T('프로젝트 이름이 필요합니다'));
      const par = parent ? String(parent) : null;
      if (par) {
        if (par === id) throw new Error(T('자기 자신을 부모로 둘 수 없습니다'));
        if (!this.db.prepare('SELECT 1 FROM project_groups WHERE id=?').get(par)) throw new Error(T('부모 프로젝트가 없습니다: {0}', par));
        let cur = par;
        const seen = new Set();
        while (cur && !seen.has(cur)) {
          if (cur === id) throw new Error(T('부모 관계가 순환합니다'));
          seen.add(cur);
          cur = this.db.prepare('SELECT parent FROM project_groups WHERE id=?').get(cur)?.parent || null;
        }
      }
      const m = JSON.stringify(meta !== undefined ? (meta || {}) : JSON.parse(existing?.meta || '{}'));
      this.db.prepare(`INSERT INTO project_groups(id, name, parent, created, meta) VALUES(?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name, parent=excluded.parent, meta=excluded.meta`)
        .run(id, nm, par, existing?.created || now(), m);
      return this.group(id);
    });
  }
  removeGroup(id) {
    return this.tx(() => {
      if (!this.db.prepare('SELECT 1 FROM project_groups WHERE id=?').get(id)) return { removed: false };
      if (this.db.prepare('SELECT 1 FROM project_paths WHERE group_id=? LIMIT 1').get(id)) throw new Error(T('폴더가 남아 있어 지울 수 없습니다'));
      if (this.db.prepare('SELECT 1 FROM conv_projects WHERE group_id=? LIMIT 1').get(id)) throw new Error(T('지정된 대화가 있어 지울 수 없습니다'));
      if (this.db.prepare('SELECT 1 FROM project_groups WHERE parent=? LIMIT 1').get(id)) throw new Error(T('하위 프로젝트가 있어 지울 수 없습니다'));
      return { removed: this.db.prepare('DELETE FROM project_groups WHERE id=?').run(id).changes > 0 };
    });
  }

  // ---- paths ----
  addPath(groupId, folder, role = 'main', registeredProject = null) {
    if (!folder || typeof folder !== 'string') throw new Error(T('폴더 경로가 필요합니다'));
    if (hasSecrets(folder)) throw new Error(T('secrets 폴더는 등록하지 않습니다'));
    role = role || 'main';
    if (!ROLES.has(role)) throw new Error(T('알 수 없는 역할: {0}', role));
    return this.tx(() => {
      if (!this.db.prepare('SELECT 1 FROM project_groups WHERE id=?').get(groupId)) throw new Error(T('프로젝트가 없습니다: {0}', groupId));
      const key = normKey(folder);
      const old = this.db.prepare('SELECT created FROM project_paths WHERE key=?').get(key);
      this.db.prepare(`INSERT INTO project_paths(key, path, group_id, role, registered_project, created) VALUES(?,?,?,?,?,?)
        ON CONFLICT(key) DO UPDATE SET path=excluded.path, group_id=excluded.group_id, role=excluded.role, registered_project=excluded.registered_project`)
        .run(key, path.resolve(folder), groupId, role, registeredProject || null, old?.created || now());
      const r = this.db.prepare('SELECT * FROM project_paths WHERE key=?').get(key);
      return { key: r.key, path: r.path, group_id: r.group_id, role: r.role, registered_project: r.registered_project || null };
    });
  }
  removePath(folder) {
    return { removed: this.db.prepare('DELETE FROM project_paths WHERE key=?').run(normKey(folder)).changes > 0 };
  }
  // Longest group path containing absPath wins; else the registered folder containing it (linked group or virtual group).
  groupOfPath(absPath) {
    if (!absPath) return null;
    const key = normKey(absPath);
    let best = null;
    for (const p of this.db.prepare('SELECT key, group_id FROM project_paths').all())
      if (within(key, p.key) && (!best || p.key.length > best.key.length)) best = p;
    if (best) return this.group(best.group_id);
    let reg = null;
    for (const r of this.registered())
      if (within(key, r.key) && (!reg || r.key.length > reg.key.length)) reg = r;
    if (!reg) return null;
    const link = this.db.prepare('SELECT group_id FROM project_paths WHERE registered_project=? LIMIT 1').get(reg.project_id);
    if (link) return this.group(link.group_id);
    const own = this.db.prepare('SELECT * FROM project_groups WHERE id=?').get(reg.project_id);
    return own ? this.rowToGroup(own) : this.virtualOf(reg);
  }
  // Self + ancestors + descendants.
  familyOf(groupId) {
    if (!groupId) return [];
    const rows = this.db.prepare('SELECT id, parent FROM project_groups').all();
    const parentOf = new Map(rows.map(r => [r.id, r.parent || null]));
    const fam = [groupId];
    const seen = new Set(fam);
    for (let cur = parentOf.get(groupId); cur && !seen.has(cur); cur = parentOf.get(cur)) { fam.push(cur); seen.add(cur); }
    const queue = [groupId];
    while (queue.length) {
      const cur = queue.shift();
      for (const r of rows) if (r.parent === cur && !seen.has(r.id)) { seen.add(r.id); fam.push(r.id); queue.push(r.id); }
    }
    return fam;
  }
  // Folder paths (as stored) of a group, or of its whole family with {family:true}.
  foldersOf(groupId, { family = false } = {}) {
    if (!groupId) return [];
    const ids = family ? this.familyOf(groupId) : [groupId];
    const out = [];
    const keys = new Set();
    for (const id of ids) {
      const g = this.group(id);
      for (const p of g ? g.paths : []) if (!keys.has(p.key)) { keys.add(p.key); out.push(p.path); }
    }
    return out;
  }

  // ---- conversations ----
  setConvProject(convRoot, groupId, setBy = 'user') {
    if (!convRoot) throw new Error(T('대화가 없습니다'));
    if (!SET_BY.has(setBy)) throw new Error(T('알 수 없는 지정 출처: {0}', setBy));
    if (groupId == null || groupId === '') {
      this.db.prepare('DELETE FROM conv_projects WHERE conv_root=?').run(convRoot);
      return null;
    }
    return this.tx(() => {
      if (!this.db.prepare('SELECT 1 FROM project_groups WHERE id=?').get(groupId)) {
        // A virtual group (registered project) becomes a real group when a conversation is assigned to it.
        const reg = this.registered().find(r => r.project_id === groupId);
        if (!reg) throw new Error(T('프로젝트가 없습니다: {0}', groupId));
        this.db.prepare('INSERT INTO project_groups(id, name, parent, created, meta) VALUES(?,?,NULL,?,?)').run(reg.project_id, reg.name, now(), '{"lazy":1}');
        if (!this.db.prepare('SELECT 1 FROM project_paths WHERE key=?').get(reg.key))
          this.db.prepare('INSERT INTO project_paths(key, path, group_id, role, registered_project, created) VALUES(?,?,?,?,?,?)')
            .run(reg.key, path.resolve(reg.folder), reg.project_id, 'main', reg.project_id, now());
      }
      this.db.prepare(`INSERT INTO conv_projects(conv_root, group_id, set_by, at) VALUES(?,?,?,?)
        ON CONFLICT(conv_root) DO UPDATE SET group_id=excluded.group_id, set_by=excluded.set_by, at=excluded.at`).run(convRoot, groupId, setBy, now());
      return this.convProject(convRoot);
    });
  }
  convProject(convRoot) {
    if (!convRoot) return null;
    return this.db.prepare('SELECT conv_root, group_id, set_by, at FROM conv_projects WHERE conv_root=?').get(convRoot) || null;
  }
  convs() {
    return this.db.prepare('SELECT conv_root, group_id, set_by, at FROM conv_projects ORDER BY at').all();
  }
  // conversation assignment > group of cwd > null.
  resolveJob({ convRoot, cwd } = {}) {
    let project = null, source = null;
    const c = this.convProject(convRoot);
    if (c && this.group(c.group_id)) { project = c.group_id; source = 'conversation'; }
    else if (cwd) { const g = this.groupOfPath(cwd); if (g) { project = g.id; source = 'cwd'; } }
    if (!project) return { project: null, family: [], folders: null, source: null };
    return { project, family: this.familyOf(project), folders: this.foldersOf(project, { family: true }), source };
  }

  // ---- Claude memory folders ----
  claudeDirOf(folder) { return claudeDirOf(folder); }
  // Folders of different groups (registered folders included) that encode to the same Claude project folder.
  claudeDirCollisions() {
    const items = [];
    const seen = new Set();
    for (const p of this.db.prepare('SELECT key, path, group_id FROM project_paths').all()) { seen.add(p.key); items.push({ path: p.path, group: p.group_id }); }
    for (const r of this.registered()) {
      if (seen.has(r.key)) continue;
      seen.add(r.key);
      const g = this.groupOfPath(r.folder);
      items.push({ path: path.resolve(r.folder), group: g ? g.id : r.project_id });
    }
    const byDir = new Map();
    for (const it of items) {
      const dir = claudeDirOf(it.path);
      const k = isWin ? dir.toLowerCase() : dir;
      if (!byDir.has(k)) byDir.set(k, { dir, folders: [] });
      byDir.get(k).folders.push(it);
    }
    return [...byDir.values()].filter(e => new Set(e.folders.map(f => f.group)).size > 1);
  }

  // ---- hook map (STATE_DIR/project-map.json) ----
  hookMap(sessions = {}) {
    const groups = {}, paths = [], convs = {};
    for (const g of this.groups({ virtual: true })) {
      groups[g.id] = { name: g.name, parent: g.parent || null };
      for (const p of g.paths) paths.push({ key: p.key, path: p.path, group: g.id });
    }
    for (const c of this.convs()) convs[c.conv_root] = c.group_id;
    return { version: 1, groups, paths, convs, sessions: sessions || {} };
  }
  writeHookMap(file, sessions = {}) {
    const data = this.hookMap(sessions);
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    const tmp = file + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
    try {
      fs.writeFileSync(tmp, JSON.stringify(data, null, 1));
      fs.renameSync(tmp, file);
    } catch (e) { try { fs.rmSync(tmp, { force: true }); } catch {} throw e; }
    return data;
  }

  // ---- seed (idempotent; never creates folders; skips paths with 'secrets'); list: groups as in projects.local.json ----
  seed(list = readLocalSeed().seed) {
    let groups = 0, paths = 0;
    this.tx(() => {
      for (const s of list || []) {
        if (!this.db.prepare('SELECT 1 FROM project_groups WHERE id=?').get(s.id)) {
          if (s.parent && !this.db.prepare('SELECT 1 FROM project_groups WHERE id=?').get(s.parent)) continue;
          this.db.prepare('INSERT INTO project_groups(id, name, parent, created, meta) VALUES(?,?,?,?,?)').run(s.id, s.name, s.parent, now(), '{"seed":1}');
          groups++;
        }
        for (const [folder, role, reg] of s.paths) {
          if (hasSecrets(folder)) continue;
          const key = normKey(folder);
          if (this.db.prepare('SELECT 1 FROM project_paths WHERE key=?').get(key)) continue;
          this.db.prepare('INSERT INTO project_paths(key, path, group_id, role, registered_project, created) VALUES(?,?,?,?,?,?)')
            .run(key, path.resolve(folder), s.id, role, reg, now());
          paths++;
        }
      }
    });
    return { groups, paths };
  }
}

module.exports = { ProjectRegistry, normKey, claudeDirOf, ROLES: [...ROLES] };
