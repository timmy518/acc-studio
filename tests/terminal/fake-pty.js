'use strict';
// A fake pseudo-terminal for the terminal tests (AGENT_CHAT_TERMINAL_PROVIDER=<this file>): no process is started.
// It behaves like a tiny shell that echoes what is typed and understands a few commands, one per line:
//   echo <text>        prints the text
//   ask <prompt>       prints the prompt and waits for one line, then prints "got <line>"
//   sleep <ms>         waits
//   flood <n>          prints n characters
//   env <NAME>         prints the variable from the environment it was given, or <unset>
//   size               prints <cols>x<rows>
//   pwd                prints the folder it was started in
//   exit <n>           ends with that code
// A command given at the start (a model's `run`) is run the same way, line by line separated by " && ", and then it ends with 0
// (or the code of an exit). The prompt of the interactive shell is "fake$ ".
const sleep = ms => new Promise(r => setTimeout(r, ms));
module.exports = {
  name: 'fake',
  spawn(o) {
    let onData = () => {}, onExit = () => {}, ended = false, cols = o.cols, rows = o.rows, line = '', waitLine = null;
    const out = s => { if (!ended) setImmediate(() => onData(s)); };
    const end = code => { if (ended) return; ended = true; setTimeout(() => onExit({ exitCode: code }), 5); };
    async function run(cmd) {
      const [word, ...rest] = String(cmd).trim().split(' '); const arg = rest.join(' ');
      if (!word) return null;
      if (word === 'echo') out(arg + '\r\n');
      else if (word === 'ask') { out(arg + ' '); const got = await new Promise(r => { waitLine = r; }); out('\r\ngot ' + got + '\r\n'); }
      else if (word === 'sleep') await sleep(Number(arg) || 0);
      else if (word === 'flood') out('x'.repeat(Number(arg) || 0) + '\r\n');
      else if (word === 'env') out((o.env && o.env[arg] !== undefined ? o.env[arg] : '<unset>') + '\r\n');
      else if (word === 'size') out(cols + 'x' + rows + '\r\n');
      else if (word === 'pwd') out(o.cwd + '\r\n');
      else if (word === 'exit') return Number(arg) || 0;
      else out(word + ': not found\r\n');
      return null;
    }
    (async () => {
      if (o.command) {
        for (const part of o.command.split(' && ')) { const code = await run(part); if (code !== null) return end(code); }
        return end(0);
      }
      out('fake$ ');
    })();
    let busy = false;
    return {
      onData: fn => { onData = fn; }, onExit: fn => { onExit = fn; },
      write(s) {
        for (const ch of String(s)) {
          if (ended) return;
          if (ch === '\r' || ch === '\n') {
            out('\r\n'); const l = line; line = '';
            if (waitLine) { const w = waitLine; waitLine = null; w(l); continue; }
            if (o.command || busy) continue;
            busy = true;
            run(l).then(code => { busy = false; if (code !== null) end(code); else out('fake$ '); });
          } else if (ch === '\x03') { line = ''; out('^C\r\n'); }
          else { line += ch; out(ch); }
        }
      },
      resize(c, r) { cols = c; rows = r; },
      kill() { end(null); }
    };
  }
};
