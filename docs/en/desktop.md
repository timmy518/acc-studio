# ACC Studio Desktop for Windows

**English** | [한국어](../ko/desktop.md)

## Dedicated server

Both the web server and the dedicated desktop server run `bin/server.js`. The desktop version is in `desktop/release.json` and the bundled server version is in `package.json`. The server handles lead mode, model discovery, work history, the file, terminal and browser panes, and backups. Features added to the web edition are available when you bundle the same server version.

The dedicated server keeps its projects, history, uploads, settings and access credentials in a per-user data directory. It discards the parent job ID, other servers’ access settings and data paths, and API keys that could trigger usage charges. The CLIs use the subscription logins of the Windows user. The dedicated server isolates automatic imports of external sessions. Use the existing server to continue working with your web history.

By default, only this PC can connect. If you enable access on the local network, other devices use the web edition’s [sign-in controls](remote-access.md). Avoid exposing the port directly to the internet.

## Startup and shutdown

A lock prevents two dedicated servers from running on the same data directory. The web server’s restart checks apply while work is in progress. The supervisor restarts an unexpectedly terminated server and stops retrying after repeated startup failures. A restart does not guarantee that interrupted CLI processes can resume.

## Checks for developers

On Windows x64 with Node.js 24 or later and Git, run `npm ci` on this branch. Run `node --test tests/desktop/desktop-test.js` to check duplicate launches, restart refusal during a job, idle restarts, retained history and shutdown with a temporary profile and fake CLIs. Keep test profiles separate from real conversations.
