'use strict';
// Permission-prompt bridge for Claude Code runs started from the unified chat (live-view.js).
// Claude Code calls this MCP server's `ask` tool whenever a tool needs permission in non-interactive
// mode (--permission-prompt-tool mcp__approvals__ask). The request is forwarded to the chat server,
// which shows 허용/거부 buttons in the page and answers when the user decides (or after a timeout).
// Env (set by live-view.js when it spawns claude): AGENT_CHAT_PORT, AGENT_CHAT_JOB, AGENT_CHAT_KEY (the turn's key, sent with every ask).
const http = require('http');
const readline = require('readline');

const PORT = Number(process.env.AGENT_CHAT_PORT || 47862); // inherited from the claude process the window starts; the default is for a hand run
const pipe = process.env.AGENT_CHAT_PIPE;
const endpoint = pipe ? { socketPath: pipe } : { host: '127.0.0.1', port: PORT };
const pipeHeaders = pipe ? { Host: '127.0.0.1' } : {};
const JOB = process.env.AGENT_CHAT_JOB || '';

function send(obj) { process.stdout.write(JSON.stringify(obj) + '\n'); }
function askServer(args) {
  return new Promise(resolve => {
    const data = JSON.stringify({ jobId: JOB, tool_name: args.tool_name || args.toolName || '', input: args.input || {}, tool_use_id: args.tool_use_id || null });
    const req = http.request({ ...endpoint, path: '/api/approval/ask', method: 'POST', headers: { ...pipeHeaders, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), 'X-Agent-Chat': '1', 'X-Agent-Key': process.env.AGENT_CHAT_KEY || '' } }, res => {
      let s = ''; res.on('data', d => s += d); res.on('end', () => { try { resolve(JSON.parse(s)); } catch (e) { resolve({ behavior: 'deny', message: '승인 서버 응답을 읽지 못했습니다' }); } });
    });
    req.on('error', e => resolve({ behavior: 'deny', message: '승인 서버에 연결할 수 없습니다: ' + e.message }));
    req.setTimeout(11 * 60 * 1000, () => { req.destroy(); resolve({ behavior: 'deny', message: '승인 대기 시간이 지났습니다' }); });
    req.end(data);
  });
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async line => {
  let msg; try { msg = JSON.parse(line); } catch (e) { return; }
  const { id, method, params } = msg;
  if (method === 'initialize') {
    return send({ jsonrpc: '2.0', id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'approvals', version: '0.1.0' } } });
  }
  if (method === 'notifications/initialized' || method === 'ping') { if (id !== undefined) send({ jsonrpc: '2.0', id, result: {} }); return; }
  if (method === 'tools/list') {
    return send({ jsonrpc: '2.0', id, result: { tools: [{ name: 'ask', description: 'Asks the user in the unified chat window whether a tool call may proceed.',
      inputSchema: { type: 'object', properties: { tool_name: { type: 'string' }, input: { type: 'object' }, tool_use_id: { type: 'string' } } } }] } });
  }
  if (method === 'tools/call') {
    const args = (params && params.arguments) || {};
    const result = await askServer(args);
    return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(result) }] } });
  }
  if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found: ' + method } });
});
