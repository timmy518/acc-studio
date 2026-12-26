'use strict';
const fs = require('node:fs');
const path = require('node:path');

// Compose per-turn arguments only. The server launches the CLI and drives the
// app-server and ACP sessions. Check the hooks and tool settings at each call.
function createAgentCommand({
  CLAUDE_BIN, AGY_BIN, CODEX_BIN, APPROVAL_MCP, AGENTCHAT_MCP, PORT, IMAGE_TYPES,
  jobKey, projEnv, shouldVersion, tcToolOn, settingsToolOn, termToolOn, browserToolOn, agyPrintFor,
}) {
  function mcp(job) {
    const sb = job.sandbox;
    const tier = sb && !sb.disabled && job.effectiveTier;
    const container = tier === 'container';
    const isolated = container || tier === 'win';
    return {
      node: isolated
        ? (container ? (sb.containerNodePath || sb.nodePath || '/usr/bin/node') : (sb.nodePath || process.execPath))
        : process.execPath,
      agent: container ? '/opt/acc-hooks/agentchat-mcp.js' : AGENTCHAT_MCP,
      approval: container ? '/opt/acc-hooks/approval-mcp.js' : APPROVAL_MCP,
      env: isolated ? {
        AGENT_CHAT_SANDBOX: '1', AGENT_CHAT_SANDBOX_TIER: tier,
        AGENT_CHAT_PIPE: container ? '/run/acc-mcp.sock' : sb.pipePath,
      } : tier === 'host' ? { AGENT_CHAT_SANDBOX_TIER: tier } : undefined,
    };
  }

  function mappedAttachmentPath(job, rawPath) {
    if (typeof rawPath !== 'string' || !rawPath) return rawPath;
    const sb = job?.sandbox;
    if (!sb || sb.disabled) return rawPath;
    const map = sb.attachmentMap;
    if (map && typeof map === 'object') {
      const hit = map[rawPath]
        || map[rawPath.replace(/\\/g, '/')]
        || map[rawPath.replace(/\//g, '\\')];
      if (hit) return hit;
    }
    if (job.effectiveTier === 'container' && /^[A-Za-z]:[\\/]/.test(rawPath)) {
      return '/run/acc-attachments/' + path.win32.basename(rawPath);
    }
    return rawPath;
  }

  function toolEnv(job, agent) {
    const env = { AGENT_CHAT_PORT: String(PORT), AGENT_CHAT_JOB: job.id };
    // Claude inherits its job key and also needs the project variables here.
    if (agent === 'claude') Object.assign(env, projEnv(job));
    else env.AGENT_CHAT_KEY = jobKey(job);
    if (agent === 'antigravity') env.AGENT_CHAT_MAX_WAIT = '150';
    if (job.command || job.worker) env.AGENT_CHAT_COMMAND = job.worker ? 'worker' : 'lead';
    if (job.studio) env.WORK_CAP = job.studio.cap;
    else if (shouldVersion(job.cwd)) env.WORK_CONTEXT_INDEX = '1';
    if (job.branchKey) env.WORK_BRANCH_KEY = job.branchKey;
    if (tcToolOn(job)) env.AGENT_CHAT_TURN_CONTEXT = '1';
    if (settingsToolOn(job)) {
      env.AGENT_CHAT_SETTINGS = '1';
      if (job.root && !job.worker && !['plan','readonly'].includes(job.mode)) env.AGENT_CHAT_GEMINI = '1';
    }
    if (termToolOn(job)) env.AGENT_CHAT_TERMINAL = '1';
    if (browserToolOn(job)) env.AGENT_CHAT_BROWSER = '1';
    return Object.assign(env, mcp(job).env);
  }

  // ACP gives up after three minutes. Ask the tools to return "still running" sooner.
  function agyMcpServers(job) {
    if (!job.agentTools) return [];
    const env = Object.entries(toolEnv(job, 'antigravity')).map(([name, value]) => ({ name, value }));
    return [{ name: 'agentchat', command: mcp(job).node, args: [mcp(job).agent], env }];
  }

  // Both Codex runners take TOML overrides. The chat server checks each tool's permissions.
  function codexToolArgs(job) {
    if (!fs.existsSync(AGENTCHAT_MCP)) return [];
    const quote = s => JSON.stringify(String(s).replace(/\\/g, '/'));
    job.agentTools = true;
    const env = Object.entries(toolEnv(job, 'codex')).map(([key, value]) => key + '=' + (key === 'AGENT_CHAT_PIPE' ? JSON.stringify(value) : quote(value))).join(',');
    return [
      '-c', 'mcp_servers.agentchat.command=' + quote(mcp(job).node),
      '-c', 'mcp_servers.agentchat.args=[' + quote(mcp(job).agent) + ']',
      '-c', 'mcp_servers.agentchat.env={' + env + '}',
      '-c', 'mcp_servers.agentchat.tool_timeout_sec=1560',
      '-c', 'mcp_servers.agentchat.default_tools_approval_mode="approve"',
    ];
  }

  function buildCommand(job) {
    const command = job.agent === 'claude' ? claudeCommand(job) :
      job.agent === 'antigravity' ? agyCommand(job) : codexCommand(job);
    if (job.sandbox && !job.sandbox.disabled && job.effectiveTier === 'container') command.bin = job.sandbox.cliBin;
    return command;
  }

  function claudeCommand(job) {
    const { mode, resumeId, fork, model, effort } = job;
    const args = ['-p', '--output-format', 'stream-json', '--verbose'];
    // The modes are Claude Code's own (the user's decision, 2026-12-10: as the stock programs, plus one mode that asks nothing):
    // safe: edits are approved automatically by this server, everything else (shell commands, web, MCP) is asked in the page;
    // auto: Claude Code's auto mode, where its own reviewer lets safe steps run and stops risky ones; what it still asks about is a card.
    //   Where auto mode is not offered (plan, model, fast mode) the CLI falls back to its default permissions and the page asks as in safe;
    // bypass (권한 무시): bypassPermissions, nothing is asked, and whatever is asked anyway is allowed here without a card (/api/approval/ask);
    // readonly: no edits or shell at all; plan: planning only. The window's own tools (mcp__agentchat) decide for themselves by mode.
    // The shell is two tools: on Windows Claude Code runs commands with PowerShell, not Bash, so both are named in each list.
    if (mode === 'plan' || mode === 'readonly') {
      args.push('--permission-mode', mode === 'plan' ? 'plan' : 'manual',
        '--disallowedTools', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Bash', 'PowerShell');
    } else if (mode === 'auto') args.push('--permission-mode', 'auto', '--allowedTools', 'mcp__agentchat');
    else if (mode === 'bypass') args.push('--permission-mode', 'bypassPermissions');
    else args.push('--permission-mode', 'manual');
    if (model) args.push('--model', model);
    if (effort) args.push('--effort', effort);
    if (resumeId) { args.push('--resume', resumeId); if (fork) args.push('--fork-session'); }
    const servers = {};
    if (fs.existsSync(APPROVAL_MCP)) { servers.approvals = { command: mcp(job).node, args: [mcp(job).approval], env: mcp(job).env }; args.push('--permission-prompt-tool', 'mcp__approvals__ask'); }
    if (fs.existsSync(AGENTCHAT_MCP)) {
      servers.agentchat = { command: mcp(job).node, args: [mcp(job).agent], env: toolEnv(job, 'claude') };
      job.agentTools = true;
    }
    if (Object.keys(servers).length) args.push('--mcp-config', JSON.stringify({ mcpServers: servers }));
    // Messages from the other models' turns reach this one through its session inbox (agent-messages.js); a -p session takes them
    // without a person to approve them only with this setting.
    if (job.agentTools) args.push('--settings', JSON.stringify({ crossSessionInbound: 'accept' }));
    return { bin: CLAUDE_BIN, args }; // prompt goes in on stdin
  }

  function agyCommand(job) {
    const { mode, model, effort, resumeId } = job;
    job.agyPrint = agyPrintFor(job, job.cwd);
    if (!job.agyPrint) { if (fs.existsSync(AGENTCHAT_MCP)) job.agentTools = true; return { bin: AGY_BIN, args: ['acp'] }; } // the turn runs over ACP: see startAgyAcp
    // Print-mode fallback (AGY_PRINT=1 or pre-approved agy settings). One turn per process: the prompt goes in as a stream-json user event on stdin; events come back as NDJSON.
    // Print mode cannot ask: any action that falls back to Ask is auto-denied and ends the turn. `--mode plan` does nothing while
    // slash commands are off and `--mode auto` is not offered to every account, so read-only and plan turns reset toolPermission to
    // request-review, allow read_file(*) so out-of-folder reads (such as delegated audits or attachments) do not fail, and block all
    // writes, commands and browser actuation with deny rules (Deny beats Allow).
    const args = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--disable-slash-commands', '--mode', 'accept-edits'];
    const only = {}; // settings for this run only (never saved)
    if (process.env.AGY_ALLOW_CREDITS !== '1') only.useG1Credits = false; // subscription quota only
    if (mode === 'plan' || mode === 'readonly') {
      const allow = ['read_file(*)'];
      if (job.debateTools === 'read' || (job.kind === 'delegate' && job.approveDelegateTools === true)) allow.push('read_url(*)');
      only.toolPermission = 'request-review';
      only.permissions = {
        allow,
        deny: [
          'write_file(*)', 'command(*)', 'unsandboxed(*)', 'execute_url(*)', 'download_url(*)',
          'edit_file(*)', 'write_to_file(*)', 'replace_file_content(*)',
          'multi_replace_file_content(*)', 'run_command(*)', 'delete_file(*)', 'move_file(*)',
        ],
      };
    }
    if (Object.keys(only).length) args.push('--settings', JSON.stringify(only));
    if (model) args.push('--model', model);
    if (effort && !/-(low|medium|high|xhigh|max)$/.test(model || '')) args.push('--effort', effort);
    if (resumeId) args.push('--conversation', resumeId);
    return { bin: AGY_BIN, args, stdinJson: true };
  }

  function codexCommand(job) {
    const { mode, model, effort, resumeId } = job;
    const cwd = job.sandbox?.cliBin && job.effectiveTier === 'container' ? '/workspace' : job.cwd;
    const args = ['exec', '--json', '--skip-git-repo-check'];
    // codex exec cannot ask: safe stays in the workspace-write sandbox and Codex turns down what would leave it; auto is Codex's own
    // automatic review (--approve-for-me); bypass (권한 무시) runs with no sandbox and no approvals at all
    if (mode === 'safe') args.push('--sandbox', 'workspace-write');
    else if (mode === 'auto') args.push('--approve-for-me', '--sandbox', 'workspace-write');
    else if (mode === 'bypass') args.push('--dangerously-bypass-approvals-and-sandbox');
    else args.push('--sandbox', 'read-only');
    if (model) args.push('-m', model);
    if (effort) args.push('-c', `model_reasoning_effort="${effort}"`);
    args.push(...codexToolArgs(job));
    if (!resumeId) {
      // Paths for every image also travel on stdin. Leave room for Windows
      // quoting and the CLI launcher so optional -i arguments cannot prevent startup.
      let room = 30000 - [CODEX_BIN, ...args, '-C', cwd, '-'].reduce((n, a) => n + String(a).length + 3, 0);
      for (const a of job.attachments || []) {
        if (!IMAGE_TYPES.test(a.type)) continue;
        const imgPath = mappedAttachmentPath(job, a.path);
        const cost = imgPath.length + 6;
        if (cost > room) continue;
        args.push('-i', imgPath);
        room -= cost;
      }
    }
    if (resumeId) args.push('resume', resumeId, '-');
    else args.push('-C', cwd, '-');
    return { bin: CODEX_BIN, args }; // '-' = prompt from stdin
  }

  return { buildCommand, codexToolArgs, agyMcpServers };
}

module.exports = { createAgentCommand };
