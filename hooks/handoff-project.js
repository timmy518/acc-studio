'use strict';
// Project scope for the handoff hooks (handoff.js, handoff-agy.js), 2026-12-08 (docs/en/design/records-by-conversation.md ④).
// The chat server writes <state dir>/project-map.json:
//   {version:1, groups:{id:{name,parent}}, paths:[{key,path,group}], convs:{root:group}, sessions:{sessionId:{conv,project}}}
// Records carry `conv` and `project_id` (the project group id). The older `project` field stays the folder basename.
// Everything here is fail-safe: a missing or broken map gives null, and the hooks then select as before.
const fs = require('fs');
const path = require('path');

const MAX_MAP_BYTES = 4 * 1024 * 1024;
const own = (o, k) => !!o && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k);
// Path key as the registry writes it: forward slashes, no trailing slash, lower case on Windows.
function pathKey(p, platform) {
  let s = String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
  if ((platform || process.platform) === 'win32') s = s.toLowerCase();
  return s;
}
// AGENTS_PROJECT_MAP names the file directly; otherwise it is project-map.json in the hook's state folder.
function mapFile(stateDir) { return process.env.AGENTS_PROJECT_MAP || path.join(stateDir, 'project-map.json'); }
function loadMap(stateDir) {
  try {
    const f = mapFile(stateDir);
    const st = fs.statSync(f);
    if (!st.isFile() || st.size > MAX_MAP_BYTES) return null;
    const m = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (!m || typeof m !== 'object' || !m.groups || typeof m.groups !== 'object') return null;
    const paths = (Array.isArray(m.paths) ? m.paths : [])
      .filter(p => p && typeof p.group === 'string' && own(m.groups, p.group) && (p.key || p.path))
      .map(p => ({ key: pathKey(p.key || p.path), group: p.group }))
      .filter(p => p.key)
      .sort((a, b) => b.key.length - a.key.length); // longest prefix first
    return {
      groups: m.groups,
      paths,
      convs: m.convs && typeof m.convs === 'object' ? m.convs : {},
      sessions: m.sessions && typeof m.sessions === 'object' ? m.sessions : {},
    };
  } catch (e) { return null; }
}
function known(map, g) { return typeof g === 'string' && g && own(map.groups, g) ? g : null; }
function groupOfPath(map, p) {
  const k = pathKey(p);
  if (!k) return null;
  for (const e of map.paths) if (k === e.key || k.startsWith(e.key + '/')) return e.group;
  return null;
}
function groupOfSession(map, sid) {
  if (!sid || !own(map.sessions, sid)) return null;
  const s = map.sessions[sid] || {};
  return known(map, s.project) || (s.conv && own(map.convs, s.conv) ? known(map, map.convs[s.conv]) : null);
}
// Current project: env AGENT_CHAT_PROJECT → env AGENT_CHAT_CONV in map.convs → map.sessions[session] → folder (longest prefix).
function currentProject(map, { sessionId, dirs }) {
  const env = process.env.AGENT_CHAT_PROJECT;
  if (env) return known(map, env);
  const conv = process.env.AGENT_CHAT_CONV;
  if (conv && own(map.convs, conv) && known(map, map.convs[conv])) return map.convs[conv];
  const s = groupOfSession(map, sessionId);
  if (s) return s;
  for (const d of dirs || []) { const g = groupOfPath(map, d); if (g) return g; }
  return null;
}
// A record's project: rec.project_id → map.sessions[rec.session_id] → map.convs[rec.conv] → rec.cwd (longest prefix).
function recordProject(map, rec) {
  return known(map, rec.project_id)
    || groupOfSession(map, rec.session_id)
    || (rec.conv && own(map.convs, rec.conv) ? known(map, map.convs[rec.conv]) : null)
    || groupOfPath(map, rec.cwd);
}
// Family = the group, its ancestors and its descendants.
function family(map, g) {
  const fam = new Set([g]);
  for (let p = g, i = 0; i < 64; i++) {
    const parent = map.groups[p] && map.groups[p].parent;
    if (!known(map, parent) || fam.has(parent)) break;
    fam.add(parent); p = parent;
  }
  const isDesc = id => { const seen = new Set(); for (let p = id; known(map, p) && !seen.has(p); p = map.groups[p].parent) { if (p === g) return true; seen.add(p); } return false; };
  for (const id of Object.keys(map.groups)) if (isDesc(id)) fam.add(id);
  return fam;
}
const nameOf = (map, g) => String((map.groups[g] && map.groups[g].name) || g);
const UNKNOWN_LABEL = '(프로젝트 미확인)';

// Scope a list of records (already the other agents' answers).
// Returns null when there is no map (callers keep the old selection), else
//   { current, currentName, scoped, labelled }
//   scoped   : null when the current project is unknown, else the records kept for its family
//              (known family records anywhere, unknown-project records only from the same folder)
//   labelled : every input record (same order), labelled where a label applies
// Labels go on shallow copies in `_label`: another family group's name in brackets, or 「(프로젝트 미확인)」.
function scope(stateDir, entries, { sessionId, dirs }) {
  const map = loadMap(stateDir);
  if (!map) return null;
  const cur = currentProject(map, { sessionId, dirs });
  const sameDirs = new Set((dirs || []).map(d => pathKey(d)).filter(Boolean));
  const out = [];
  const labelled = new Map();
  const fam = cur ? family(map, cur) : null;
  for (const e of entries) {
    const rp = recordProject(map, e);
    let lab = '';
    if (cur) {
      if (rp) {
        if (!fam.has(rp)) continue;
        if (rp !== cur) lab = `[${nameOf(map, rp)}]`;
      } else {
        if (!sameDirs.has(pathKey(e.cwd))) continue;
        lab = UNKNOWN_LABEL;
      }
    } else if (rp) lab = `[${nameOf(map, rp)}]`;
    const c = lab ? { ...e, _label: lab } : e;
    labelled.set(e, c);
    out.push(c);
  }
  return {
    current: cur,
    currentName: cur ? nameOf(map, cur) : '',
    scoped: cur ? out : null,
    labelled: entries.map(e => labelled.get(e) || e),
  };
}

module.exports = { pathKey, loadMap, currentProject, recordProject, family, scope, UNKNOWN_LABEL };
