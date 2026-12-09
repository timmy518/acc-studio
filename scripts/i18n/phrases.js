#!/usr/bin/env node
'use strict';
/* Translation keys often carry markup ('<div class="hint">문장</div>'). Only the words between the tags and the
   attribute values are translated; the markup is put back by this tool, so a translation can never break it.

   node scripts/i18n/phrases.js list <keys.json> <out.tsv>
       every phrase (id TAB phrase; newlines written \n), in the order of first use, plus a count of keys
   node scripts/i18n/phrases.js build <keys.json> <phrases.tsv> <translations.tsv...> --out web/i18n/en.json [--overrides file.json]
       turns phrase translations (id TAB English) into the page dictionary { key: English } and reports
       phrases left untranslated, placeholder mismatches and any Korean left in a result
   A translation may pick the word for a count with {n|one|other} ('{0} {0|file|files}', see web/i18n.js); it keeps the plain {n}
   as well, so the placeholder check still matches. A phrase with a note ('고정{#묶음}') is a phrase of its own. */
const fs = require('node:fs');

const HANGUL = /[ㄱ-ㆎ가-힣]/;
const unesc = s => s.replace(/\\(n|t|\\)/g, (m, c) => c === 'n' ? '\n' : c === 't' ? '\t' : '\\');
const esc = s => s.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/\t/g, '\\t');

function pieces(key) {
  const out = [];
  const text = s => {
    if (!s) return;
    if (!HANGUL.test(s)) { out.push({ raw: s }); return; }
    const lead = s.match(/^\s*/)[0], trail = s.slice(lead.length).match(/\s*$/)[0];
    out.push({ ph: s.slice(lead.length, s.length - trail.length), lead, trail });
  };
  const tag = s => {
    const ar = /(=\s*)(["'])(.*?)\2/g; let pos = 0, a;
    while ((a = ar.exec(s))) {
      if (!HANGUL.test(a[3])) continue;
      const vStart = a.index + a[1].length + 1;
      out.push({ raw: s.slice(pos, vStart) }); text(a[3]); pos = vStart + a[3].length;
    }
    out.push({ raw: s.slice(pos) });
  };
  let rest = key, tail = '';
  // the whole key may sit inside one tag (an attribute list cut out of a longer string)
  if (!/[<>]/.test(rest) && /(^|[\s"'])[\w-]+=["']/.test(rest)) { tag(rest); return out; }
  // a key may start inside a tag (its run began in an attribute value) ...
  const gt = rest.indexOf('>'), lt = rest.indexOf('<');
  if (gt >= 0 && (lt < 0 || gt < lt) && /["'=]/.test(rest.slice(0, gt + 1))) { tag(rest.slice(0, gt + 1)); rest = rest.slice(gt + 1); }
  // ... and end inside one
  const lt2 = rest.lastIndexOf('<'), gt2 = rest.lastIndexOf('>');
  if (lt2 >= 0 && lt2 > gt2 && /^<\/?[a-z]/i.test(rest.slice(lt2))) { tail = rest.slice(lt2); rest = rest.slice(0, lt2); }
  const re = /<\/?[a-z][^<>]*>/gi; let last = 0, m;
  while ((m = re.exec(rest))) { text(rest.slice(last, m.index)); tag(m[0]); last = re.lastIndex; }
  text(rest.slice(last));
  if (tail) tag(tail);
  return out;
}

const holes = s => (s.match(/\{\d+\}/g) || []).sort().join(',');

function list(keysFile, outFile) {
  const keys = Object.keys(JSON.parse(fs.readFileSync(keysFile, 'utf8')));
  const seen = new Map();
  for (const k of keys) for (const p of pieces(k)) if (p.ph !== undefined && !seen.has(p.ph)) seen.set(p.ph, seen.size + 1);
  fs.writeFileSync(outFile, [...seen].map(([ph, id]) => `${id}\t${esc(ph)}`).join('\n') + '\n');
  console.log(`keys ${keys.length}, phrases ${seen.size}`);
}

function readTsv(file) {
  const m = new Map();
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim() || line.startsWith('#')) continue;
    const head = /^(\d+)[\t ]/.exec(line); // "id TAB text" or "id SPACE text" (text may start with a space of its own)
    if (!head) throw new Error(`${file}: no id in line: ${line.slice(0, 80)}`);
    m.set(head[1], unesc(line.slice(head[0].length)));
  }
  return m;
}

// phrase translations written by id against one phrase list go into a map keyed by the phrase itself,
// so a later list with other ids keeps them
function merge(phrasesFile, trFiles, mapFile) {
  const byId = readTsv(phrasesFile);
  const map = fs.existsSync(mapFile) ? JSON.parse(fs.readFileSync(mapFile, 'utf8')) : {};
  const problems = [];
  let n = 0;
  for (const f of trFiles) for (const [id, en] of readTsv(f)) {
    const ph = byId.get(id);
    if (ph === undefined) { problems.push(`unknown phrase id ${id} in ${f}`); continue; }
    if (holes(ph) !== holes(en)) problems.push(`#${id} placeholders differ: ${JSON.stringify(ph)} -> ${JSON.stringify(en)}`);
    if (HANGUL.test(en)) problems.push(`#${id} Korean left: ${JSON.stringify(en)}`);
    map[ph] = en; n++;
  }
  fs.writeFileSync(mapFile, JSON.stringify(map, null, 1) + '\n');
  console.log(`merged ${n}, map now ${Object.keys(map).length}, problems ${problems.length}`);
  for (const p of problems) console.log('  ' + p);
}

// the phrases of a list that the map does not cover yet, numbered as in the list
function todo(phrasesFile, mapFile, outFile) {
  const map = fs.existsSync(mapFile) ? JSON.parse(fs.readFileSync(mapFile, 'utf8')) : {};
  const rows = [...readTsv(phrasesFile)].filter(([, ph]) => map[ph] === undefined);
  fs.writeFileSync(outFile, rows.map(([id, ph]) => `${id}\t${esc(ph)}`).join('\n') + '\n');
  console.log(`to translate: ${rows.length}`);
}

function build(keysFile, mapFile, outFile, overridesFile) {
  const keys = Object.keys(JSON.parse(fs.readFileSync(keysFile, 'utf8')));
  const tr = new Map(Object.entries(JSON.parse(fs.readFileSync(mapFile, 'utf8'))));
  const problems = [];
  const overrides = overridesFile ? JSON.parse(fs.readFileSync(overridesFile, 'utf8')) : {};
  const dict = {}, missing = new Set();
  for (const k of keys) {
    if (overrides[k] !== undefined) { dict[k] = overrides[k]; continue; }
    let ok = true, en = '';
    for (const p of pieces(k)) {
      if (p.raw !== undefined) { en += p.raw; continue; }
      const t = tr.get(p.ph);
      if (t === undefined) { ok = false; missing.add(p.ph); continue; }
      en += p.lead + t + p.trail;
    }
    if (!ok) continue;
    if (HANGUL.test(en)) { problems.push(`Korean left in key ${JSON.stringify(k).slice(0, 120)}`); continue; }
    if (holes(k) !== holes(en)) { problems.push(`placeholders differ in key ${JSON.stringify(k).slice(0, 120)}`); continue; }
    dict[k] = en;
  }
  const sorted = Object.fromEntries(Object.keys(dict).sort().map(k => [k, dict[k]]));
  fs.writeFileSync(outFile, JSON.stringify(sorted, null, 1) + '\n');
  console.log(`keys ${keys.length}, translated ${Object.keys(dict).length}, phrases missing ${missing.size}, problems ${problems.length}`);
  for (const p of problems.slice(0, 60)) console.log('  ' + p);
  if (missing.size && process.argv.includes('--show-missing')) for (const ph of missing) console.log('  missing: ' + JSON.stringify(ph).slice(0, 140));
  return { dict, missing, problems };
}

function main() {
  const [cmd, ...a] = process.argv.slice(2);
  if (cmd === 'list') return list(a[0], a[1]);
  if (cmd === 'merge') return merge(a[0], a.slice(1, a.indexOf('--into')), a[a.indexOf('--into') + 1]);
  if (cmd === 'todo') return todo(a[0], a[1], a[2]);
  if (cmd === 'build') {
    const out = a[a.indexOf('--out') + 1];
    const ov = a.includes('--overrides') ? a[a.indexOf('--overrides') + 1] : '';
    return build(a[0], a[1], out, ov);
  }
  console.log('usage: phrases.js list <keys.json> <out.tsv> | merge <phrases.tsv> <tr.tsv...> --into <map.json> | todo <phrases.tsv> <map.json> <out.tsv> | build <keys.json> <map.json> --out <en.json> [--overrides f.json]');
}

if (require.main === module) main();
module.exports = { pieces, holes, readTsv };
