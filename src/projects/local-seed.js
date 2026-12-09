'use strict';
// The author's own project groups and conversation assignments are not part of the program. They live in an optional,
// git-ignored file next to the program, projects.local.json (or the file named by AGENTCHAT_PROJECTS_SEED):
//   { "seed": [{ "id": "my-app", "name": "My app", "parent": null, "paths": [["C:\\work\\my-app", "main", null]] }],
//     "userAssign": { "<conversation root>": "<group id>" }, "nameAssign": { "<conversation root>": "<group id>" } }
// seed: groups and folders put into a new project registry once (projects-seed-v1, src/projects/project-registry.js).
// userAssign / nameAssign: conversation → project assignments the one-time records migration applies (records-migration.js).
// Without the file a new installation starts with no project groups.
const fs = require('node:fs');
const path = require('node:path');

const seedFile = () => process.env.AGENTCHAT_PROJECTS_SEED || path.join(__dirname, '..', '..', 'projects.local.json');
const plain = o => (o && typeof o === 'object' && !Array.isArray(o) ? o : {});

function readLocalSeed() {
  let j = null;
  try { j = JSON.parse(fs.readFileSync(seedFile(), 'utf8')); } catch { j = null; }
  if (!j || typeof j !== 'object') return { seed: [], userAssign: {}, nameAssign: {} };
  const seed = (Array.isArray(j.seed) ? j.seed : []).filter(s => s && typeof s.id === 'string' && Array.isArray(s.paths))
    .map(s => ({ id: s.id, name: String(s.name || s.id), parent: s.parent || null, paths: s.paths.filter(Array.isArray) }));
  return { seed, userAssign: plain(j.userAssign), nameAssign: plain(j.nameAssign) };
}

module.exports = { readLocalSeed, seedFile };
