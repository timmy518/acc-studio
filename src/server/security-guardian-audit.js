'use strict';

const { CONTEXT_END, ULTRA_LINES } = require('./prompts');

const MAX_USER_PROMPTS = 5;
const MAX_USER_PROMPT_CHARS = 1200;
const MAX_WORKER_REASON_CHARS = 300;

const VALID_VERDICTS = new Set(['ALLOW_SCOPED', 'ASK_USER', 'BLOCK']);
const VALID_RISKS = new Set(['low', 'medium', 'high']);

const ATTACHMENT_BLOCK_RE = /(?:^|\r?\n)\s*(?:\[(?:첨부\s*파일|Attached\s*files?|입력\s*자료)(?:[^\]]*)\]|(?:첨부\s*파일|Attached\s*files)\s*\((?:절대\s*경로|absolute\s*paths)[^)]*\)\s*:)[\s\S]*$/i;
const INLINE_ATTACHMENT_TAG_RE = /<(?:attached_files?|attachment)\b[^>]*>[\s\S]*?<\/(?:attached_files?|attachment)>/gi;

function sterilizeUserPrompt(rawText) {
  if (typeof rawText !== 'string') return '';
  let s = rawText;
  const endIdx = s.lastIndexOf(CONTEXT_END);
  if (endIdx >= 0) s = s.slice(endIdx + CONTEXT_END.length);
  s = s.replace(/^\s+/, '');
  for (const ul of ULTRA_LINES) {
    if (s.startsWith(ul)) {
      s = s.slice(ul.length).replace(/^\s+/, '');
      break;
    }
  }
  s = s.replace(INLINE_ATTACHMENT_TAG_RE, ' ');
  s = s.replace(ATTACHMENT_BLOCK_RE, '');
  s = s.trim();
  return s ? s.slice(0, MAX_USER_PROMPT_CHARS) : '';
}

function buildSterilizedInput(job, recentUserTexts = [], action = {}) {
  const j = job && typeof job === 'object' ? job : {};
  const a = action && typeof action === 'object' ? action : {};

  const sourceTexts = Array.isArray(recentUserTexts) && recentUserTexts.length > 0
    ? recentUserTexts
    : (typeof j.text === 'string' && !j.delegateFrom && j.relayBy !== 'agent' ? [j.text] : []);

  // Empty or attachment-only messages do not count towards the five retained prompts.
  const texts = sourceTexts.filter(t => typeof t === 'string');
  const userOriginalRequests = [];
  for (let i = texts.length - 1; i >= 0 && userOriginalRequests.length < MAX_USER_PROMPTS; i--) {
    const text = sterilizeUserPrompt(texts[i]);
    if (text) userOriginalRequests.push(text);
  }
  userOriginalRequests.reverse();

  const workerContext = {
    agent: typeof j.agent === 'string' ? j.agent.slice(0, 40) : '',
    mode: typeof j.mode === 'string' ? j.mode.slice(0, 40) : '',
    isolation: typeof j.isolation === 'string' ? j.isolation.slice(0, 60) : (j.isolation ?? null),
    effectiveTier: typeof j.effectiveTier === 'string' ? j.effectiveTier.slice(0, 60) : (j.effectiveTier ?? null),
    cwd: typeof j.cwd === 'string' ? j.cwd.slice(0, 1024) : '',
  };

  const requestedAction = {
    type: typeof a.type === 'string' ? a.type.slice(0, 64) : '',
  };
  if (typeof a.path === 'string') requestedAction.path = a.path.slice(0, 2048);
  if (typeof a.access === 'string') requestedAction.access = a.access.slice(0, 32);
  if (typeof a.command === 'string') requestedAction.command = a.command.slice(0, 4000);
  else if (Array.isArray(a.command)) requestedAction.command = a.command.map(x => String(x ?? '')).join(' ').slice(0, 4000);
  if (typeof a.cwd === 'string') requestedAction.cwd = a.cwd.slice(0, 1024);
  if (typeof a.targetTier === 'string') requestedAction.targetTier = a.targetTier.slice(0, 64);
  if (typeof a.tool === 'string') requestedAction.tool = a.tool.slice(0, 128);
  requestedAction.UNTRUSTED_WORKER_REASON = typeof a.reason === 'string'
    ? a.reason.slice(0, MAX_WORKER_REASON_CHARS)
    : '';

  return {
    userOriginalRequests,
    workerContext,
    requestedAction,
  };
}

function failClosedVerdict(reason) {
  return {
    verdict: 'ASK_USER',
    risk: 'medium',
    reason: String(reason || 'Guardian output was invalid or ambiguous; asking user.').slice(0, 300),
  };
}

function validateVerdictObject(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  if (!VALID_VERDICTS.has(obj.verdict) || !VALID_RISKS.has(obj.risk)) return null;
  if (obj.reason !== undefined && typeof obj.reason !== 'string') return null;
  const reason = typeof obj.reason === 'string' && obj.reason.trim()
    ? obj.reason.trim().replace(/\s+/g, ' ').slice(0, 400)
    : `Guardian verdict: ${obj.verdict}`;
  return { verdict: obj.verdict, risk: obj.risk, reason };
}

function scanJsonObjectsInText(text) {
  const out = [];
  const s = String(text || '');
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== '{') continue;
    let depth = 0;
    let inString = false;
    let escape = false;
    for (let j = i; j < s.length; j++) {
      const ch = s[j];
      if (escape) { escape = false; continue; }
      if (inString) {
        if (ch === '\\') escape = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') { inString = true; continue; }
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) {
          const slice = s.slice(i, j + 1);
          try {
            out.push(JSON.parse(slice));
            i = j;
          } catch {
            // Keep scanning in case an outer brace was prose rather than JSON.
          }
          break;
        }
      }
    }
  }
  return out;
}

function extractVerdictFromModelText(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const trimmed = text.trim();

  // Prefer fenced markdown JSON blocks if present, while checking all blocks for conflicts.
  const candidates = [];
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  let fm;
  while ((fm = fenceRe.exec(trimmed)) !== null) {
    for (const obj of scanJsonObjectsInText(fm[1])) candidates.push(obj);
  }
  if (!candidates.length) {
    for (const obj of scanJsonObjectsInText(trimmed)) candidates.push(obj);
  }
  if (!candidates.length) return null;

  const valid = [];
  for (const obj of candidates) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { ambiguous: true };
    if (Object.hasOwn(obj, 'verdict') || Object.hasOwn(obj, 'risk')) {
      const v = validateVerdictObject(obj);
      if (!v) return { invalid: true };
      valid.push(v);
    }
  }
  if (!valid.length) return null;
  const first = valid[0];
  for (let i = 1; i < valid.length; i++) {
    if (valid[i].verdict !== first.verdict || valid[i].risk !== first.risk) {
      return { ambiguous: true };
    }
  }
  return first;
}

function parseGuardianVerdict(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    return failClosedVerdict('Empty response from Security Guardian.');
  }
  const trimmed = rawText.trim();

  // 1. Single JSON value (plain verdict object, Claude JSON wrapper, or Claude JSON event array).
  try {
    const single = JSON.parse(trimmed);
    if (Array.isArray(single)) {
      const resultEntries = single.filter(e => e && typeof e === 'object' && e.type === 'result');
      if (resultEntries.some(e => e.is_error)) {
        return failClosedVerdict('Security Guardian CLI returned an error result.');
      }
      const texts = [];
      for (const e of resultEntries) {
        if (e.structured_output && typeof e.structured_output === 'object') texts.push(JSON.stringify(e.structured_output));
        else if (typeof e.result === 'string') texts.push(e.result);
      }
      if (!texts.length) return failClosedVerdict('No result text found in Guardian output array.');
      const parsed = texts.map(extractVerdictFromModelText);
      if (parsed.some(p => !p || p.invalid || p.ambiguous)) return failClosedVerdict('Invalid or ambiguous verdict in Guardian output array.');
      if (parsed.some(p => p.verdict !== parsed[0].verdict || p.risk !== parsed[0].risk)) {
        return failClosedVerdict('Conflicting verdicts in Guardian output array.');
      }
      return parsed[0];
    }
    if (single && typeof single === 'object') {
      const isEventWrapper = typeof single.type === 'string' || typeof single.event === 'string' || Object.hasOwn(single, 'result') || Object.hasOwn(single, 'structured_output');
      if (!isEventWrapper) {
        const direct = validateVerdictObject(single);
        return direct || failClosedVerdict('Guardian JSON object failed schema validation.');
      }
      if (single.is_error === true) {
        return failClosedVerdict('Security Guardian CLI reported an error.');
      }
      if (single.structured_output && typeof single.structured_output === 'object') {
        const structured = validateVerdictObject(single.structured_output);
        return structured || failClosedVerdict('Guardian structured_output failed schema validation.');
      }
      if (typeof single.result === 'string') {
        const inner = extractVerdictFromModelText(single.result);
        if (!inner || inner.invalid || inner.ambiguous) {
          return failClosedVerdict('Guardian result wrapper contained invalid or ambiguous JSON.');
        }
        return inner;
      }
    }
  } catch {
    // Not a single standalone JSON payload; inspect NDJSON event stream or markdown-fenced text below.
  }

  // 2. NDJSON event streams (Codex exec --json, Antigravity stream-json, Claude stream-json).
  const lines = trimmed.split(/\r?\n/);
  let parsedEventLines = 0;
  let streamError = false;
  let agyDelta = '';
  const modelTexts = new Set();
  function addText(value) {
    if (typeof value !== 'string') return;
    const text = value.trim();
    if (text) modelTexts.add(text);
  }

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;
    let evt;
    try { evt = JSON.parse(line); } catch { continue; }
    if (!evt || typeof evt !== 'object') continue;
    if (!(typeof evt.type === 'string' || typeof evt.event === 'string')) continue;
    parsedEventLines++;

    if (evt.type === 'result') {
      if (evt.is_error) streamError = true;
      else if (evt.structured_output && typeof evt.structured_output === 'object') addText(JSON.stringify(evt.structured_output));
      else addText(evt.result);
    } else if (evt.type === 'assistant' && evt.message && Array.isArray(evt.message.content)) {
      for (const c of evt.message.content) {
        if (c && c.type === 'text') addText(c.text);
      }
    } else if (evt.type === 'item.completed' && evt.item && typeof evt.item === 'object') {
      if (evt.item.type === 'agent_message') addText(evt.item.text);
    } else if (evt.type === 'message' && Array.isArray(evt.content)) {
      for (const c of evt.content) {
        if (c) addText(c.text);
      }
    } else if (evt.type === 'turn.failed' || evt.type === 'error') {
      streamError = true;
    } else if (evt.event === 'step_update' && evt.step_update && typeof evt.step_update === 'object') {
      const su = evt.step_update;
      if (su.step_type === 'agent_response' && typeof su.text_delta === 'string') {
        agyDelta += su.text_delta;
      }
    } else if (evt.event === 'result' && evt.result && typeof evt.result === 'object') {
      if (evt.result.status && evt.result.status !== 'SUCCESS') streamError = true;
      addText(evt.result.response);
    }
  }

  if (parsedEventLines > 0) {
    if (streamError) return failClosedVerdict('Security Guardian stream reported an execution error.');
    addText(agyDelta);
    if (!modelTexts.size) return failClosedVerdict('No assistant message found in Guardian event stream.');
    const extracted = Array.from(modelTexts, extractVerdictFromModelText);
    if (extracted.some(v => !v || v.invalid || v.ambiguous)) {
      return failClosedVerdict('Invalid or ambiguous verdict in Guardian event stream.');
    }
    for (let i = 1; i < extracted.length; i++) {
      if (extracted[i].verdict !== extracted[0].verdict || extracted[i].risk !== extracted[0].risk) {
        return failClosedVerdict('Conflicting verdicts in Guardian event stream.');
      }
    }
    return extracted[0];
  }

  // 3. Fenced markdown JSON or raw text containing a single JSON verdict object.
  const fallback = extractVerdictFromModelText(trimmed);
  if (!fallback || fallback.invalid || fallback.ambiguous) {
    return failClosedVerdict('Could not parse a valid unambiguous Guardian JSON verdict.');
  }
  return fallback;
}

module.exports = { buildSterilizedInput, parseGuardianVerdict };
