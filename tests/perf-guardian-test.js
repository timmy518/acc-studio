'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { CONTEXT_END } = require('../src/server/prompts');
const {
  evaluateRedLines, pickGuardianModel, buildSterilizedInput, parseGuardianVerdict,
} = require('../src/server/security-guardian');

test('repeat targets recheck the real path before host approval', t => {
  const cwd = path.resolve(path.parse(process.cwd()).root, 'project');
  const target = path.join(cwd, 'output');
  const outside = path.resolve(path.parse(process.cwd()).root, 'outside');
  let probes = 0;
  t.mock.method(fs, 'lstatSync', () => ({ isSymbolicLink: () => false }));
  t.mock.method(fs.realpathSync, 'native', p => {
    if (p === target && ++probes === 2) return outside;
    return p;
  });
  const result = evaluateRedLines({
    job: { cwd },
    action: { type: 'broker_command', targetTier: 'host', paths: [target, target] },
  }, { secretName: () => false });
  assert.equal(probes, 2);
  assert.deepEqual(result, {
    verdict: 'BLOCK', risk: 'high', source: 'redline',
    reason: 'Symbolic link inside workspace escapes outside job working directory.',
  });
});

test('repeated protected entries recheck aliases, even when the first target comparison is identical', t => {
  const cwd = path.resolve(path.parse(process.cwd()).root, 'project');
  const target = path.join(cwd, 'output');
  const blocked = path.resolve(path.parse(process.cwd()).root, 'restricted');
  let probes = 0;
  t.mock.method(fs, 'lstatSync', () => ({ isSymbolicLink: () => false }));
  t.mock.method(fs.realpathSync, 'native', p => {
    if (p === blocked && ++probes === 2) return path.join(target, 'private');
    return p;
  });
  const result = evaluateRedLines({ job: { cwd }, action: { path: target } }, {
    secretName: () => false, blockedDirs: [blocked, blocked],
  });
  assert.equal(probes, 2);
  assert.equal(result.verdict, 'BLOCK');
  assert.match(result.reason, /contains a protected/);
});

test('priority takes the last alias, family fallback the first, preserving availability order', () => {
  const calls = [];
  const picked = pickGuardianModel('claude', {
    catalog: {
      codex: [
        'gpt-6.3-astra', { slug: 'GPT-6.3-ASTRA', name: 'mini' },
        'GPT-6.2-ASTRA', 'gpt-17-sol', { slug: 'GPT-17-sol', name: 'mini' }, 'gpt-18-sol',
      ],
    },
    availability(agent, slug) {
      calls.push([agent, slug]);
      return { available: slug === 'gpt-18-sol' };
    },
  });
  assert.deepEqual(calls, [['codex', 'GPT-6.2-ASTRA'], ['codex', 'gpt-17-sol'], ['codex', 'gpt-18-sol']]);
  assert.deepEqual(picked, { agent: 'codex', model: 'gpt-18-sol', effort: 'high' });
});

test('five newest nonempty human requests retain chronological order after attachment stripping', () => {
  const recent = [
    'old', 'one', '[첨부 파일]\nbody', 3, '', 'two', 'three',
    'context\n' + CONTEXT_END + '\n네 번째\n[첨부 파일]\nbody',
    '<attachment>body</attachment>', 'five', '  ', '[Attached files]\nbody',
  ];
  const result = buildSterilizedInput({}, recent);
  assert.deepEqual(result.userOriginalRequests, ['one', 'two', 'three', '네 번째', 'five']);
});

test('duplicate stream events preserve the first reason and fail closed on conflict or later errors', () => {
  const verdict = { verdict: 'ALLOW_SCOPED', risk: 'low', reason: 'first' };
  const message = text => JSON.stringify({ type: 'message', content: [{ text }] });
  const event = message(JSON.stringify(verdict));
  const events = [
    event, message('  ' + JSON.stringify(verdict) + '\n'),
    message(JSON.stringify({ ...verdict, reason: 'second' })),
  ].join('\r\n');
  assert.deepEqual(parseGuardianVerdict(events), verdict);
  const conflict = events + '\n' + message(JSON.stringify({ ...verdict, risk: 'high' }));
  assert.match(parseGuardianVerdict(conflict).reason, /Conflicting verdicts/);
  const invalid = conflict + '\n' + message('invalid');
  assert.match(parseGuardianVerdict(invalid).reason, /Invalid or ambiguous/);
  const error = parseGuardianVerdict(invalid + '\n{"type":"turn.failed"}');
  assert.equal(error.verdict, 'ASK_USER');
  assert.match(error.reason, /execution error/);
});
