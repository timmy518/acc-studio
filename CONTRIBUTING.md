# Contributing

**English** | [한국어](CONTRIBUTING.ko.md)

ACC Studio is run by one person, the repository owner (`@timmy518`), and built together with AI coding agents (Claude Code, Codex, Gemini/Antigravity); see [Contributors in the README](README.md#contributors). So far it has been tested on a single Windows 11 PC only. Reports from other operating systems or setups are especially helpful. Since one person reads them, replies may take a while.

## Reporting issues

Please report bugs and suggestions in GitHub Issues.

### What to include

- Operating system and version (for example Windows 11 24H2)
- Node version (`node -v`)
- How you run it (`npm start`, `npm run start:pc`, `npm run lab`, NAS Docker, `npm run worker`) and the window language
- The CLIs you use and their versions (whichever apply of `claude --version`, `codex --version`, `agy --version`)
- Steps to reproduce, what you expected and what happened
- A screenshot or the relevant part of the server console

### Hide private details first

Logs, screenshots and settings files can contain private information. Before posting, hide IP addresses, domains and DDNS addresses, tokens, passwords and API keys, paths that contain a user name (`C:\Users\<name>\…`) and e-mail addresses. Writing paths as `C:\Users\USER` or `%USERPROFILE%` is enough.

### Security problems

Do not describe security problems in detail in a public issue. If GitHub's private vulnerability reporting (**Report a vulnerability** on the repository's Security tab) is available, please use it. This repository has no separate security contact.

## Pull requests

### Commands to run before sending

```
npm test
npm run check
```

- `npm test` runs the core tests and calls no model.
- `npm run check` runs the privacy check (`scripts/privacy-check.js`), the page syntax check (`tests/page/page-test.js`) and the bilingual docs check (`scripts/docs/check.js`), in that order.
- The privacy check reads forbidden words no pattern can know (a domain, a PC name and so on) from a list kept outside the repository: `--deny <file>`, the environment variable `AGENTCHAT_PRIVACY_DENY_FILE`, or the git-ignored `scripts/privacy-deny.local.txt` (one per line, `#` starts a comment). Without a list that part is skipped. Never put the words into the repository.
- If you changed how the server or the window behaves, also run `npm run test:all` (every test, one at a time, about 7 minutes). Tests that use ports collide with each other, so do not run them at the same time.
- Do not write tests that call a real model. Tests run with fake CLIs (such as `tests/shared-conversation/fake-cli.js`).

### Documentation rules

- When you change the README or a detailed doc, change the Korean and the English edition together: `README.ko.md` ↔ `README.md`, `docs/ko/` ↔ `docs/en/`, and any other `X.ko.md` ↔ `X.md`.
- When the window changes, retake its screenshots in the Korean and in the English window (there is one theme). The capture tool is described in [scripts/docs-shots/README.md](scripts/docs-shots/README.md). It checks every picture's language before taking it (no Korean in an English picture) and records the pictures that passed; `npm run docs:check` refuses any other picture, so take pictures only with that tool.
- When you are done, check that both editions match with `npm run docs:check`, then update the sync record (`docs/i18n-sync.json`) with `npm run docs:stamp`.

### Window text and the English dictionary

When you add or change text in the window, update the English dictionary too. Window text goes through `T()` with the Korean text as the key; the English is in `web/i18n/en.json` (pages) and `src/i18n/en.json` (server messages). `node scripts/i18n/scan.js` finds text that is not wrapped yet. Check with `node tests/i18n/i18n-test.js` when you are done.

### Commit credit

On every commit the commit owner (a person) is the author, and the model that did the work, if any, follows in a `Co-authored-by:` line. Install the commit-msg hook once in your clone to keep this order.

```
node scripts/install-git-hooks.js --owner "Name <email>"
```

The details are in [the co-author section of projects.md](docs/en/projects.md#76-co-author-credit-co-authored-by). The address goes to a public repository, so you may use the noreply address GitHub links to your account.

## License

ACC Studio is licensed under the [Apache License 2.0](LICENSE) (see [NOTICE](NOTICE)). Contributions sent as pull requests come in under the same Apache License 2.0 (section 5 of the license).
