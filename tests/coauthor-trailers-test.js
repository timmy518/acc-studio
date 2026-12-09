'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { formatAgentCommitMessage } = require('../src/studio/vcs/studio-catalog');

test('Git recognizes a new Codex credit alongside existing trailers', () => {
  const original = 'Change\n\nSigned-off-by: Maintainer <maintainer@example.com>';
  const once = formatAgentCommitMessage(original, ['codex']);
  assert.equal(formatAgentCommitMessage(once, ['codex']), once);
  const parsed = execFileSync('git', ['interpret-trailers', '--parse'], { input: once, encoding: 'utf8' });
  assert.deepEqual(parsed.trim().split(/\r?\n/), [
    'Signed-off-by: Maintainer <maintainer@example.com>',
    'Co-authored-by: Codex <codex@openai.com>'
  ]);
});

test('a credit quoted in prose does not suppress the actual trailer', () => {
  const original = 'Docs\n\nExample: use Co-authored-by: Codex <codex@openai.com> here.\nMore prose.';
  const msg = formatAgentCommitMessage(original, ['codex']);
  const parsed = execFileSync('git', ['interpret-trailers', '--parse'], { input: msg, encoding: 'utf8' });
  assert.equal(parsed.trim(), 'Co-authored-by: Codex <codex@openai.com>');
});
