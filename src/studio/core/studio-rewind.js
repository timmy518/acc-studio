'use strict';
// Entire-style true session checkpoint rewind for Claude Code & Codex CLI.
// Records exact session JSONL file + line count at each checkpoint and clones a fresh forked
// session truncated at that exact line so the CLI resumes genuine pre-divergence context.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const UUID_RE = /^[a-f0-9-]{8,64}$/i;

function walkFind(root, predicate, maxDepth = 4) {
  if (!root || !fs.existsSync(root)) return null;
  const stack = [[root, 0]];
  while (stack.length) {
    const [dir, depth] = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isFile() && predicate(ent.name, full)) return full;
      if (ent.isDirectory() && depth < maxDepth) stack.push([full, depth + 1]);
    }
  }
  return null;
}

function locateSessionFile(agent, sessionId) {
  if (!sessionId || !UUID_RE.test(sessionId)) return null;
  const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
  if (agent === 'claude') {
    const base = process.env.CLAUDE_SESSIONS_DIR || path.join(home, '.claude', 'projects');
    return walkFind(base, name => name === sessionId + '.jsonl', 3);
  }
  if (agent === 'codex') {
    const base = process.env.CODEX_SESSIONS_DIR || path.join(home, '.codex', 'sessions');
    return walkFind(base, name => name.endsWith('-' + sessionId + '.jsonl') || name === sessionId + '.jsonl', 4);
  }
  return null;
}

function countLines(file) {
  const text = fs.readFileSync(file, 'utf8');
  if (!text) return 0;
  const lines = text.split('\n');
  return lines.at(-1) === '' ? lines.length - 1 : lines.length;
}

function capturePointer(agent, sessionId) {
  if (!sessionId) return null;
  const file = locateSessionFile(agent, sessionId);
  if (!file) return { agent, sessionId, file: null, lineCount: 0, capturedAt: new Date().toISOString() };
  try {
    const stat = fs.statSync(file);
    return {
      agent,
      sessionId,
      file,
      lineCount: countLines(file),
      byteSize: stat.size,
      capturedAt: new Date().toISOString()
    };
  } catch {
    return { agent, sessionId, file: null, lineCount: 0, capturedAt: new Date().toISOString() };
  }
}

function rewindFromPointer(pointer) {
  if (!pointer || !pointer.agent) return { ok: false, fallback: 'structured-replay', reason: '체크포인트에 세션 포인터가 없습니다.' };
  if (pointer.agent === 'antigravity') {
    return { ok: false, fallback: 'structured-replay', reason: 'Antigravity ACP 세션은 내부 바이너리 포맷이므로 구조화된 전체 이력 주입으로 복원합니다.' };
  }
  const src = (pointer.file && fs.existsSync(pointer.file)) ? pointer.file : locateSessionFile(pointer.agent, pointer.sessionId);
  if (!src || !pointer.lineCount) {
    return { ok: false, fallback: 'structured-replay', reason: '원본 CLI 세션 파일을 찾지 못해 구조화 이력 주입으로 폴백합니다.' };
  }
  const allLines = fs.readFileSync(src, 'utf8').split('\n');
  const sliced = allLines.slice(0, pointer.lineCount).filter(Boolean);
  if (!sliced.length) {
    return { ok: false, fallback: 'structured-replay', reason: '복원할 세션 라인이 비어 있습니다.' };
  }

  const newId = crypto.randomUUID();
  const dir = path.dirname(src);

  if (pointer.agent === 'claude') {
    const outLines = sliced.map(line => {
      try {
        const obj = JSON.parse(line);
        if (obj.sessionId === pointer.sessionId) obj.sessionId = newId;
        return JSON.stringify(obj);
      } catch { return line; }
    });
    const dest = path.join(dir, newId + '.jsonl');
    fs.writeFileSync(dest, outLines.join('\n') + '\n', 'utf8');
    return { ok: true, agent: 'claude', resumeId: newId, sourceSessionId: pointer.sessionId, file: dest, linesKept: outLines.length };
  }

  if (pointer.agent === 'codex') {
    const outLines = sliced.map(line => {
      try {
        const obj = JSON.parse(line);
        if (obj.type === 'session_meta' && obj.payload && obj.payload.id === pointer.sessionId) {
          obj.payload.id = newId;
          obj.payload.forked_from = pointer.sessionId;
        }
        return JSON.stringify(obj);
      } catch { return line; }
    });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const dest = path.join(dir, `rollout-${stamp}-${newId}.jsonl`);
    fs.writeFileSync(dest, outLines.join('\n') + '\n', 'utf8');
    return { ok: true, agent: 'codex', resumeId: newId, sourceSessionId: pointer.sessionId, file: dest, linesKept: outLines.length };
  }

  return { ok: false, fallback: 'structured-replay', reason: '지원하지 않는 에이전트입니다.' };
}

module.exports = { locateSessionFile, capturePointer, rewindFromPointer };
