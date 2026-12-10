'use strict';
// Pre-publish privacy & secret scanner for Git-includable files (safe for public repositories).
// Usage: node privacy-check.js [targetDir] [--deny <file>]
// Forbidden words (things no pattern can know, such as a domain or a PC name) are never kept in the repository: they come from a local file
// named by --deny, by AGENTCHAT_PRIVACY_DENY_FILE, or scripts/privacy-deny.local.txt (git-ignored), one word per line (# starts a comment).
// With no such file, as on CI, that part is skipped and said so. Hits name the file, the line and the word's number, never the word.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const argv = process.argv.slice(2);
const denyAt = argv.indexOf('--deny');
const denyArg = denyAt >= 0 ? argv.splice(denyAt, 2)[1] : '';
const targetDir = path.resolve(argv[0] || path.resolve(__dirname, '..'));
function loadDeny() {
  const file = denyArg || process.env.AGENTCHAT_PRIVACY_DENY_FILE || path.join(__dirname, 'privacy-deny.local.txt');
  if (!fs.existsSync(file)) return { file: '', words: [] };
  const words = fs.readFileSync(file, 'utf8').split(/\r?\n/).map(s => s.trim()).filter(s => s && !s.startsWith('#'));
  return { file, words };
}
const deny = loadDeny();
// Secrets are matched here. Personal details and network addresses (e-mail, user folder paths of named accounts,
// LAN/Tailscale/public IPs, DDNS hosts) come from public-scan.js, the rules the public push check uses as well.
const { findPersonal } = require(path.join(__dirname, '..', 'src', 'studio', 'vcs', 'public-scan.js'));

const CHECKS = [
  { name: 'Private Key PEM', re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/g },
  { name: 'AWS Access Key', re: /\bAKIA[0-9A-Z]{16,20}\b/g },
  { name: 'GitHub Token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  { name: 'OpenAI/Anthropic Key', re: /\bsk-(?:ant-api\d\d-|proj-)?[A-Za-z0-9_-]{24,}\b/g },
  { name: 'Google API Key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { name: 'Slack Token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { name: 'Tailscale Key', re: /\btskey-[a-z]+-[A-Za-z0-9_-]{16,}\b/g }
];

const OFFICIAL_AI_COAUTHORS = new Set(['noreply@anthropic.com', 'codex@openai.com', 'gemini@google.com']);
const mailOk = rel => m => OFFICIAL_AI_COAUTHORS.has(m.toLowerCase()) || /@github\.com$/i.test(m) || (/^tests\//.test(rel) && /@local/i.test(m));
const ALLOW_TEST_DUMMY = (rel, name, val) =>
  /^tests\//.test(rel) && name === 'AWS Access Key' && val === ('AKIA' + 'IOSFODNN7EXAMPLE1');

const tmpGit = fs.mkdtempSync(path.join(os.tmpdir(), 'privacy-check-'));
try {
  execFileSync('git', ['init', '--bare', tmpGit], { windowsHide: true, stdio: 'ignore' });
  const status = execFileSync('git', ['-c', 'core.quotepath=false', '--git-dir=' + tmpGit, '--work-tree=' + targetDir, 'status', '--porcelain', '--untracked-files=all'], {
    cwd: targetDir, encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024
  }).trim().split(/\r?\n/).filter(Boolean);

  const files = status.map(l => l.slice(3).replace(/^"|"$/g, ''));
  const leaks = [];
  for (const rel of files) {
    if (rel === 'scripts/privacy-check.js' || rel === 'privacy-check.js') continue;
    const full = path.join(targetDir, rel);
    let buf;
    try { buf = fs.readFileSync(full); } catch { continue; }
    if (buf.includes(0)) continue;
    const text = buf.toString('utf8');
    for (const c of CHECKS) {
      c.re.lastIndex = 0;
      let m;
      while ((m = c.re.exec(text)) !== null) {
        if (ALLOW_TEST_DUMMY(rel, c.name, m[0])) continue;
        const line = text.slice(0, m.index).split('\n').length;
        leaks.push({ file: rel, line, kind: c.name });
      }
    }
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      for (const f of findPersonal(lines[i], { mailOk: mailOk(rel), deny: deny.words })) leaks.push({ file: rel, line: i + 1, kind: f.type === 'forbidden word' ? `forbidden word #${deny.words.indexOf(f.value) + 1}` : f.type });
    }
  }
  console.log(`Scanned ${files.length} git-includable files in ${targetDir}`);
  console.log(deny.file ? `Forbidden words: ${deny.words.length} from a local list` : 'Forbidden words: skipped (no local list; see the header of this script)');
  if (leaks.length) {
    console.error(`FAIL: ${leaks.length} potential secret/PII hit(s) found:`);
    for (const l of leaks) console.error(`  - [${l.kind}] ${l.file}:${l.line}`);
    process.exitCode = 1;
  } else {
    console.log('PASS: 0 secrets, 0 personal e-mails or user folder paths, 0 LAN/Tailscale/public IPs or DDNS hosts.');
  }
} finally {
  fs.rmSync(tmpGit, { recursive: true, force: true });
}
