'use strict';
// Multi-language top-level symbol extraction for Nool-style fine-grained agent claims.
// Supports JavaScript (Acorn AST), TypeScript, Python, Rust, Go, Java, C/C++.
const { parse } = require('acorn');

function parseJS(code) {
  try { return parse(code, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true }); }
  catch { return parse(code, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true }); }
}

function jsSymbols(text) {
  const ast = parseJS(text);
  const symbols = new Map();
  for (const n of ast.body) {
    const d = n.declaration || n;
    let name = d.id?.name;
    if (d.type === 'VariableDeclaration' && d.declarations.length === 1 && d.declarations[0].id.type === 'Identifier') {
      name = d.declarations[0].id.name;
    }
    if (!name || !['FunctionDeclaration', 'ClassDeclaration', 'VariableDeclaration'].includes(d.type)) continue;
    symbols.set(name, text.slice(n.start, n.end));
  }
  return symbols;
}

// Indentation-scoped extractor for Python top-level def / async def / class
function pythonSymbols(text) {
  const lines = text.split(/\r?\n/);
  const symbols = new Map();
  let cur = null, start = 0;
  const flush = end => {
    if (cur) symbols.set(cur, lines.slice(start, end).join('\n'));
    cur = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = /^(?:async\s+def|def|class)\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(line);
    if (m) {
      flush(i);
      cur = m[1];
      start = i;
    } else if (cur && line.length > 0 && !/^\s/.test(line) && !/^#/.test(line) && !/^@/.test(line)) {
      flush(i);
    }
  }
  flush(lines.length);
  return symbols;
}

// Brace-balanced extractor for TypeScript, Rust, Go, Java, C/C++
function braceSymbols(text, pattern) {
  const symbols = new Map();
  const re = new RegExp(pattern.source, 'gm');
  let m;
  while ((m = re.exec(text)) !== null) {
    const name = m[1];
    if (!name) continue;
    const start = m.index;
    const braceIdx = text.indexOf('{', re.lastIndex - 1);
    const semiIdx = text.indexOf(';', re.lastIndex - 1);
    if (semiIdx >= 0 && (braceIdx < 0 || semiIdx < braceIdx)) {
      symbols.set(name, text.slice(start, semiIdx + 1));
      continue;
    }
    if (braceIdx < 0) continue;
    let depth = 0, i = braceIdx, inStr = null, esc = false;
    for (; i < text.length; i++) {
      const ch = text[i];
      if (inStr) {
        if (esc) { esc = false; continue; }
        if (ch === '\\') { esc = true; continue; }
        if (ch === inStr) inStr = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; continue; }
      if (ch === '{') depth++;
      else if (ch === '}') { depth--; if (depth === 0) { i++; break; } }
    }
    symbols.set(name, text.slice(start, i));
  }
  return symbols;
}

function extractSymbols(filePath, text) {
  const lower = String(filePath || '').toLowerCase();
  if (/\.[cm]?js$/.test(lower)) return jsSymbols(text);
  if (/\.py$/.test(lower)) return pythonSymbols(text);
  if (/\.tsx?$/.test(lower)) {
    return braceSymbols(text, /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:async\s+)?(?:function|class|interface|type|enum|const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/);
  }
  if (/\.rs$/.test(lower)) {
    return braceSymbols(text, /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:fn|struct|enum|trait|mod|type)\s+([A-Za-z_][A-Za-z0-9_]*)\b/);
  }
  if (/\.go$/.test(lower)) {
    return braceSymbols(text, /^(?:func(?:\s*\([^)]*\))?\s+|type\s+)([A-Za-z_][A-Za-z0-9_]*)\b/);
  }
  if (/\.(?:java|cs|kt)$/.test(lower)) {
    return braceSymbols(text, /^(?:(?:public|private|protected|static|final|abstract|async|override|sealed)\s+)*(?:class|interface|enum|record|[A-Za-z0-9_<>\[\]]+)\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:\(|<|\{|extends|implements)/);
  }
  if (/\.(?:c|cc|cpp|cxx|h|hpp)$/.test(lower)) {
    return braceSymbols(text, /^(?:(?:static|inline|extern|virtual|constexpr|const)\s+)*(?:struct|class|enum|[A-Za-z_][A-Za-z0-9_:*&<>]*)\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:\(|\{)/);
  }
  return null;
}

function supportsSymbols(filePath) {
  return /\.(?:[cm]?js|tsx?|py|rs|go|java|cs|kt|c|cc|cpp|cxx|h|hpp)$/i.test(String(filePath || ''));
}

module.exports = { extractSymbols, supportsSymbols, jsSymbols, pythonSymbols };
