'use strict';
// A scripted pseudo-terminal for the documentation screenshots (capture.js points AGENT_CHAT_TERMINAL_PROVIDER of the demo server
// at this file). No process is started, so no real shell, path, computer or account name can reach a picture. It looks like
// PowerShell (the shell the window opens on Windows): the prompt is "PS <folder>> ", what is typed is echoed, and a command prints
// what pty.json beside the demo's shared log says (capture.js writes it from world.js, in the run's language):
//   { shell: { "<command line>": "output" | [part…] },   commands typed into a shell the user opened
//     run:   { "<command line>": [part…] } }             a command a model runs with its terminal tool (then it ends with 0)
// A part is a string to print, { read: 'echo' | 'hide' } to wait for one line (shown as typed, or hidden like a password),
// { wait: ms }, or { exit: code }. "\n" is printed as "\r\n". A command it does not know gets PowerShell's short "not recognized" line.
const fs = require('fs'), path = require('path');
const sleep = ms => new Promise(r => setTimeout(r, ms));
function script() {
  try { return JSON.parse(fs.readFileSync(path.join(path.dirname(process.env.AGENTS_HANDOFF_LOG || ''), 'pty.json'), 'utf8')); } catch (e) { return {}; }
}
module.exports = {
  name: 'demo',
  spawn(o) {
    const S = script();
    let onData = () => {}, onExit = () => {}, ended = false, line = '', reader = null, busy = false;
    const out = s => { if (!ended && s) setImmediate(() => onData(String(s).replace(/\r?\n/g, '\r\n'))); };
    const end = code => { if (ended) return; ended = true; setTimeout(() => onExit({ exitCode: code }), 5); };
    const prompt = () => out(`PS ${o.cwd}> `);
    async function play(parts) {
      for (const p of [].concat(parts)) {
        if (ended) return null;
        if (typeof p === 'string') { out(p); await sleep(40); }
        else if (p && p.read) { const got = await new Promise(r => { reader = { r, hide: p.read === 'hide' }; }); void got; }
        else if (p && p.wait) await sleep(p.wait);
        else if (p && p.exit !== undefined) return Number(p.exit) || 0;
      }
      return null;
    }
    async function run(cmd) {
      const c = String(cmd).trim();
      if (!c) return null;
      const known = (S.shell || {})[c];
      if (known !== undefined) return play(known);
      if (c === 'exit') return 0;
      const word = c.split(/\s+/)[0];
      out(`${word} : The term '${word}' is not recognized as the name of a cmdlet, function, script file, or operable program.\n`);
      return null;
    }
    (async () => {
      if (o.command) {
        const parts = (S.run || {})[String(o.command).trim()];
        const code = parts ? await play(parts) : await run(o.command);
        return end(code == null ? 0 : code);
      }
      prompt();
    })();
    return {
      onData: fn => { onData = fn; }, onExit: fn => { onExit = fn; },
      write(s) {
        for (const ch of String(s)) {
          if (ended) return;
          if (ch === '\r' || ch === '\n') {
            out('\n'); const l = line; line = '';
            if (reader) { const w = reader; reader = null; w.r(l); continue; }
            if (o.command || busy) continue;
            busy = true;
            run(l).then(code => { busy = false; if (code !== null) end(code); else prompt(); });
          } else if (ch === '\x03') { line = ''; out('^C\n'); if (!o.command && !busy) prompt(); }
          else if (ch === '\x7f' || ch === '\b') { if (line) { line = line.slice(0, -1); if (!(reader && reader.hide)) out('\b \b'); } }
          else { line += ch; if (!(reader && reader.hide)) out(ch); }
        }
      },
      resize() {},
      kill() { end(null); }
    };
  }
};
