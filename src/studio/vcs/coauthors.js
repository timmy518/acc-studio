'use strict';
// Who a commit credits: the repository owner and the model that did the work, both on every commit, in the order each user
// chooses (by default the owner authors and the model follows as co-author).
// Node built-ins only, on purpose: scripts/install-git-hooks.js copies this file into the repository's hooks folder as
// the body of its commit-msg hook, so a commit a model makes by hand during a window turn follows the same rule (the server
// passes the turn's agent and model and the user's commit settings in AGENT_CHAT_* variables).
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// account: the email resolves to a GitHub account (claude, codex). GitHub's repository Contributors list counts commit
// AUTHORS only, never Co-authored-by trailers, so an agent shows up there only on commits it authored.
const AGENT_COAUTHORS = Object.freeze({
  claude: { name: 'Claude', email: 'noreply@anthropic.com', account: true },
  codex: { name: 'Codex', email: 'codex@openai.com', account: true },
  antigravity: { name: 'Gemini', email: 'gemini@google.com', account: false },
  gemini: { name: 'Gemini', email: 'gemini@google.com', account: false }
});
// Agent identities seen in this project's history. Such an identity is a model, never the repository owner.
const AGENT_EMAILS = new Set([...Object.values(AGENT_COAUTHORS).map(a => a.email), 'noreply@openai.com', 'noreply@google.com']);
const isAgentEmail = email => AGENT_EMAILS.has(String(email || '').trim().toLowerCase());

const LEVEL_TAIL = /[-_](minimal|low|medium|high|xhigh|max|ultra)$/i; // Antigravity slugs end in a level: gemini-4-neon-xhigh
const cap = w => (w ? w[0].toUpperCase() + w.slice(1) : w);

function modelFamily(model) {
  const s = String(model || '').trim().toLowerCase();
  if (!s) return null;
  if (/(^|[-_.@])(claude|fable|opus|sonnet|haiku)([-_.@]|$)/.test(s)) return 'claude';
  if (/(^|[-_.])gemini([-_.]|$)/.test(s)) return 'gemini';
  if (/^(gpt|codex|o\d)([-_.]|$)/.test(s)) return 'openai';
  return null;
}

// "claude-opus-5-5" → "Opus 5.5", "gpt-6.2-astra" → "GPT-6.2-Astra", "gemini-4-neon-xhigh" → "Gemini 4 Neon"; '' when unknown
function modelLabel(model) {
  const s = String(model || '').trim();
  if (!s || s.length > 80 || /[<>\r\n]/.test(s)) return '';
  const fam = modelFamily(s);
  if (fam === 'claude') {
    const t = s.toLowerCase().replace(/\[[^\]]*\]$/, '').replace(/^.*?anthropic\./, '').replace(/-v\d+(:\d+)?$/, '').replace(LEVEL_TAIL, '');
    const name = (t.match(/(?:^|[-_.@])(fable|opus|sonnet|haiku)(?=$|[-_.@])/) || [])[1];
    if (!name) return '';
    const nums = t.split(/[-_.@]/).filter(x => /^\d{1,2}$/.test(x)); // a date such as 20250805 is not part of the version
    return cap(name) + (nums.length ? ' ' + nums.join('.') : '');
  }
  const base = s.replace(LEVEL_TAIL, '');
  if (fam === 'gemini') return base.split(/[-_ ]+/).filter(Boolean).map(w => (/^\d/.test(w) ? w : cap(w.toLowerCase()))).join(' ');
  if (fam === 'openai') return base.split('-').map((w, i) => (i === 0 || /^(oss|\d+b)$/i.test(w) ? w.toUpperCase() : /^\d/.test(w) ? w : cap(w.toLowerCase()))).join('-');
  return '';
}

// entry: 'claude' or { agent: 'claude', model: 'claude-opus-5-5' } → { name, email, account } or null.
// The name carries the model the user picked for the turn ("Claude Opus 5.5"); the email decides the GitHub account.
function coauthorFor(entry) {
  const obj = entry && typeof entry === 'object';
  const agent = String((obj ? entry.agent : entry) || '').trim().toLowerCase();
  const base = AGENT_COAUTHORS[agent];
  if (!base) return null;
  const model = obj ? String(entry.model || '').trim() : '';
  const label = modelLabel(model);
  if (!label) return { ...base };
  if (agent === 'claude') return { ...base, name: 'Claude ' + label };
  if (agent === 'codex') return { ...base, name: `Codex (${label})` };
  // Antigravity runs Gemini models and, from its own allowance, Claude and GPT ones: credit the model that wrote the code
  const fam = modelFamily(model);
  if (fam === 'claude') return { ...AGENT_COAUTHORS.claude, name: `Claude ${label} (Antigravity)` };
  if (fam === 'gemini') return { ...base, name: label };
  return { ...base, name: `${label} (Antigravity)` };
}

function agentInfos(agents) {
  const list = Array.isArray(agents) ? agents : (agents ? [agents] : []);
  const seen = new Set(), out = [];
  for (const raw of list) {
    const info = coauthorFor(raw);
    if (!info || seen.has(info.email)) continue;
    seen.add(info.email); out.push(info);
  }
  return out;
}

// the email of a "Co-authored-by: Name <email>" line, lower-cased; '' for any other line
function coauthorEmail(line) {
  const m = /^co-authored-by:[ \t]*[^<>\r\n]*<([^<>\s]+)>[ \t]*$/i.exec(String(line || '').trim());
  return m ? m[1].toLowerCase() : '';
}

// extra: more people to credit as co-authors, e.g. the repository owner when an agent authors the commit.
// A person whose email the footer already credits (under any name, e.g. Claude Code's own trailer) is not added again.
function formatAgentCommitMessage(baseMessage, agents = [], extra = []) {
  const msg = String(baseMessage || '').trim();
  // Only the last paragraph is eligible for Git trailer parsing.
  const paragraphs = msg.split(/\r?\n[ \t]*\r?\n/);
  const lastLines = paragraphs[paragraphs.length - 1].split(/\r?\n/);
  const hasFooter = paragraphs.length > 1 &&
    lastLines.every(line => /^[\w-]+:[ \t]/.test(line) || /^[ \t]+\S/.test(line));
  const have = new Set(hasFooter ? lastLines.map(coauthorEmail).filter(Boolean) : []);
  const trailers = [];
  const people = agentInfos(agents).concat((extra || []).filter(p => p && p.name && p.email));
  for (const info of people) {
    const email = String(info.email).trim().toLowerCase();
    if (have.has(email)) continue;
    have.add(email);
    trailers.push(`Co-authored-by: ${info.name} <${info.email}>`);
  }
  if (!trailers.length) return msg;
  return msg + (hasFooter ? '\n' : '\n\n') + trailers.join('\n');
}

// Who authors a commit: each user's own setting (⚙ 커밋 표기 → 작성자, settings key commit.author), the same for every model
// (the user's decision, 2026-12-09):
// author 'owner' (the default): the owner authors every commit and the models follow as co-authors.
// author 'model': a turn by one model is authored by that model, the owner stays the committer and follows as a co-author, so
//   the model can appear in the repository's Contributors list (Claude and Codex have accounts there, Gemini's address has
//   none and shows as a name only). Several models, or none: the owner authors it.
function commitIdentity(agents, ownerName, ownerEmail, { author = 'owner' } = {}) {
  const infos = agentInfos(agents);
  const solo = author === 'model' && infos.length === 1 ? infos[0] : null;
  const ownerReal = !!ownerEmail && ownerEmail !== 'studio@localhost' && !isAgentEmail(ownerEmail);
  if (!solo) return { author: null, extra: [] };
  return { author: `${solo.name} <${solo.email}>`, extra: ownerReal ? [{ name: ownerName, email: ownerEmail }] : [] };
}

// "Name <email>" → { name, email }, or null. A model's address is never an owner.
function parseOwner(text) {
  const m = /^\s*([^<>\r\n]*?)\s*<([^<>\s@]+@[^<>\s@]+\.[^<>\s@]+)>\s*$/.exec(String(text || ''));
  if (!m || !m[1] || m[1].length > 100 || isAgentEmail(m[2])) return null;
  return { name: m[1], email: m[2] };
}

// The repository owner: user.name / user.email from git config, else the newest commit by a person.
// runGit(args) returns trimmed stdout and throws on failure. An agent identity never counts: taking "the last commit's
// author" made an agent the owner after one agent-authored commit, and every later commit then credited agents only.
function ownerIdentity(runGit) {
  let name = '', email = '';
  try { name = runGit(['config', 'user.name']); } catch {}
  try { email = runGit(['config', 'user.email']); } catch {}
  if (isAgentEmail(email)) { name = ''; email = ''; }
  if (!name || !email) {
    try {
      for (const line of runGit(['log', '-n', '200', '--format=%an%x1f%ae']).split(/\r?\n/)) {
        const [n, e] = line.split('\x1f');
        if (!n || !e || isAgentEmail(e) || e === 'studio@localhost') continue;
        if (!name) name = n;
        if (!email) email = e;
        break;
      }
    } catch {}
  }
  return { name: name || 'Work Versions', email: email || 'studio@localhost' };
}

// ---- commit-msg hook: .git/hooks/commit-msg runs `node acc-coauthors.js --commit-msg <message file>` ----
// In a window turn the server passes the turn's AGENT_CHAT_AGENT / AGENT_CHAT_MODEL and the user's commit settings
// (AGENT_CHAT_COMMIT_AUTHOR, AGENT_CHAT_COMMIT_CREDIT, AGENT_CHAT_COMMIT_OWNER). A commit made against the chosen order is
// turned back with the command that makes it right: with author 'owner' (the default) a commit authored as a model, with
// 'model' a commit the turn's model did not author (merges and a cherry-pick or revert being finished are left alone).
// Then a Co-authored-by trailer goes in for the owner unless the owner authors the commit, and one for the turn's model unless
// the model authors it or model credit is off. The owner is the window's setting, else the repository's own
// user.name/user.email, read from the --local file so a `-c user.email=...` on the command line is not taken for the owner.
// Outside a window turn the order is not checked. Anything that goes wrong lets the commit through.
function commitMsgHook(file, { env = process.env, git = 'git', cwd = process.cwd() } = {}) {
  const run = args => {
    const r = spawnSync(git, args, { cwd, env, encoding: 'utf8', windowsHide: true, timeout: 15000 });
    return r.status === 0 ? String(r.stdout || '').trim() : '';
  };
  const set = parseOwner(env.AGENT_CHAT_COMMIT_OWNER);
  const ownerName = set ? set.name : run(['config', '--local', '--get', 'user.name']);
  const ownerEmail = set ? set.email : run(['config', '--local', '--get', 'user.email']);
  const ownerOk = !!(ownerName && ownerEmail && !isAgentEmail(ownerEmail) && ownerEmail.toLowerCase() !== 'studio@localhost');
  // git commit exports the author it settled on (--author, -c user.*, an amend's original author) to its hooks
  const author = String(env.GIT_AUTHOR_EMAIL || (/<([^<>]*)>/.exec(run(['var', 'GIT_AUTHOR_IDENT'])) || [])[1] || '').trim().toLowerCase();
  const credit = env.AGENT_CHAT_COMMIT_CREDIT !== '0';
  const turnModel = env.AGENT_CHAT_AGENT ? coauthorFor({ agent: env.AGENT_CHAT_AGENT, model: env.AGENT_CHAT_MODEL }) : null;
  if (turnModel) {
    const gitDir = run(['rev-parse', '--git-dir']);
    const finishing = gitDir && ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD'].some(f => fs.existsSync(path.resolve(cwd, gitDir, f)));
    const asModel = env.AGENT_CHAT_COMMIT_AUTHOR === 'model' && credit;
    if (!finishing && !asModel && ownerOk && isAgentEmail(author)) {
      return { reject: `ACC Studio: 이 저장소의 커밋 작성자는 사용자(${ownerName} <${ownerEmail}>)이고, 모델은 그 뒤에 공동 작성자로 붙습니다. ` +
        '--author와 -c user.name/user.email 없이 다시 커밋하세요(--amend라면 --reset-author를 붙이세요).' };
    }
    if (!finishing && asModel && author !== turnModel.email.toLowerCase()) {
      return { reject: `ACC Studio: 이 창의 설정은 모델이 커밋 작성자입니다. 이렇게 다시 커밋하세요: git commit --author "${turnModel.name} <${turnModel.email}>" ...` +
        ' (사용자는 공동 작성자로 붙습니다)' };
    }
  }
  const people = [];
  if (ownerOk && ownerEmail.toLowerCase() !== author) people.push({ name: ownerName, email: ownerEmail });
  const model = credit ? turnModel : null;
  if (model && model.email.toLowerCase() !== author) people.push(model);
  if (!people.length) return { added: [] };
  const have = new Set();
  for (const line of run(['interpret-trailers', '--parse', file]).split(/\r?\n/)) { const e = coauthorEmail(line); if (e) have.add(e); }
  const text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n').trim().split(/\n[ \t]*\n/);
  for (const line of text[text.length - 1].split('\n')) { const e = coauthorEmail(line); if (e) have.add(e); }
  const add = people.filter(p => !have.has(p.email.toLowerCase()));
  if (!add.length) return { added: [] };
  const args = ['interpret-trailers', '--in-place', '--if-exists', 'add', '--if-missing', 'add'];
  for (const p of add) args.push('--trailer', `Co-authored-by: ${p.name} <${p.email}>`);
  const r = spawnSync(git, [...args, file], { cwd, env, encoding: 'utf8', windowsHide: true, timeout: 15000 });
  return r.status === 0 ? { added: add.map(p => `${p.name} <${p.email}>`) } : { added: [], error: String(r.stderr || '').trim() };
}

if (require.main === module) {
  const i = process.argv.indexOf('--commit-msg');
  let res = null;
  if (i > 0 && process.argv[i + 1]) { try { res = commitMsgHook(process.argv[i + 1]); } catch {} }
  if (res && res.reject) { process.stderr.write(res.reject + '\n'); process.exit(3); } // the shell wrapper turns 3, and only 3, into a refusal
  process.exit(0);
}

module.exports = { AGENT_COAUTHORS, AGENT_EMAILS, isAgentEmail, modelFamily, modelLabel, coauthorFor, agentInfos, coauthorEmail, formatAgentCommitMessage, commitIdentity, parseOwner, ownerIdentity, commitMsgHook };
