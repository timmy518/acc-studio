'use strict';

const path = require('node:path');

// Context can be shared with relatives, but a folder comparison only proves
// anything about the current project. Freeze ownership for the whole turn.
function recordScope(job, registry, registered, normalize) {
  if (!job || process.env.WORK_SCOPE_BASELINES === '0') return null;
  const cwd = job.cwd && normalize(job.cwd);
  const rows = [];
  const add = (folder, owned) => rows.push({ folder, owned });
  if (registry) {
    for (const group of registry.groups({ virtual: true })) {
      for (const p of group.paths) add(path.normalize(p.key), group.id === job.project);
    }
  } else {
    for (const f of job.projectFolders || []) {
      if (typeof f === 'string' && path.isAbsolute(f)) add(normalize(f), true);
    }
  }
  const contains = (base, file) => file === base || file.startsWith(base.endsWith(path.sep) ? base : base + path.sep);
  const match = file => rows.find(r => contains(r.folder, file));
  // Also protect nested registrations when a registry is missing or a group has no paths.
  // Only declared group paths can absorb a registration. Another fallback
  // registration must not change the result depending on database row order.
  const declared = rows.slice(), managed = [];
  for (const reg of registered) {
    if (!reg.folder) continue;
    const folder = path.resolve(reg.folder);
    const key = process.platform === 'win32' ? folder.toLowerCase() : folder;
    if (reg.meta?.trackMode !== 'touched') managed.push(key);
    if (!declared.some(r => contains(r.folder, key))) add(key, job.project ? reg.project_id === job.project : key === cwd);
  }
  managed.sort((a, b) => b.length - a.length);
  rows.sort((a, b) => b.folder.length - a.folder.length);
  const exactCwd = !job.project && !job.projectFolders?.length;
  const allows = file => {
    const boundary = match(file);
    return !boundary || boundary.owned || (exactCwd && cwd === boundary.folder);
  };
  return {
    managed: file => managed.find(f => contains(f, file)),
    cwd: !cwd || allows(cwd),
    registered: folder => (exactCwd ? folder === cwd : match(folder)?.owned === true),
    allows,
  };
}

module.exports = { recordScope };
