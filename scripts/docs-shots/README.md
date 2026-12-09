# docs-shots: screenshots for the docs

**English** | [한국어](README.ko.md)

This tool makes the screenshots in the docs, `docs/images/<ko|en>/<light|dark>/<name>.png`, and the screenshot catalog of each language, `docs/images/<ko|en>/catalog.md`, from scratch. It shoots the Korean and the English window in the dark theme; the shots marked `themes: ['light', 'dark']` in `shots.js` (the ones used where the docs explain the theme) are taken in light too. It calls no real model and reads none of this PC's own conversation records.

## Requirements

- Windows 10/11
- Microsoft Edge (`C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`; set the `EDGE_BIN` environment variable if it is elsewhere)
- Node 24 or later (for the built-in WebSocket and `node:sqlite`; no outside packages are needed)
- `git` on the PATH (the demo project is made a git repository, and snapshots use git trees)
- Port 47881 free
- One free drive letter from W: to P: (see "What it does" below)

## Usage

From the top folder of the repository:

```
node scripts/docs-shots/capture.js                    everything: both languages (dark; light too for marked shots)
node scripts/docs-shots/capture.js --lang en          one language (ko | en | all, default all)
node scripts/docs-shots/capture.js --only chat-overview,versions-*   some shots (a trailing * matches a prefix)
node scripts/docs-shots/capture.js --keep             leave the last language's demo server running at the end (Ctrl+C stops it)
node scripts/docs-shots/capture.js --reuse --only …   shoot again on a server left by --keep (quick: the demo records are not made again)
node scripts/docs-shots/capture.js --catalog-only     rewrite the catalogs only, pictures untouched (after editing the text or the marks in shots.js or shots.en.js)
node scripts/docs-shots/capture.js --both-themes --only …   these shots in light and dark whatever their mark (for a one-off look)
```

- Output: `docs/images/<lang>/dark/<name>.png` per shot, plus `docs/images/<lang>/light/<name>.png` for a marked shot, and one `docs/images/<lang>/catalog.md` per language. The catalogs are rewritten every time from `shots.js` (Korean) and `shots.en.js` (English).
- Time: about 9 minutes per language on this PC, 90 dark pictures per language and a light one for each marked shot. Without options, Korean is shot first, then English.
- A run without `--only` removes the pictures of shots that are no longer in `shots.js` from that language's folders.
- Taking a shot that is no longer marked removes its light picture. With `--both-themes` nothing is removed; a light picture of an unmarked shot is then unused, and `npm run docs:check` reports it until it is deleted.
- `--reuse` shoots only in the language of the running server (a different `--lang` is refused). The hashed-password shots (`server: 'hash'`) need a server restart and cannot be taken with `--reuse`.
- `--catalog-only` follows `--lang` too.
- At the end the server and Edge are stopped and the drive letter and temporary folder are removed. The exit code is 2 if any shot failed.
- While a server started with `--keep` runs, you can open `http://127.0.0.1:47881` in a browser and look around.

## What it does

For each language, in order:

1. It attaches the folder `%TEMP%\agentchat-docs-shots` to a free drive letter (usually `W:`) with `subst`, so paths in the pictures read short, like `W:\shop-cart`, and never show the user folder name.
2. It makes the state folder, shared log, fake CLIs and that language's scenarios (`scenarios.json`) in `W:\_demo`, and a small invented Node project (a shopping cart total) in `W:\shop-cart`. The window's language setting (`settings.lang`) and `AGENTCHAT_LANG` are set to that language.
3. It starts the server (`src/server/live-view.js`) on port 47881 through `demo-server.js`. This wrapper changes the computer name to `DEMO-PC`, the account name to `demo` and the network address to `192.0.2.20`. It also points `AGENTCHAT_PROJECTS_SEED` at a file that does not exist, so this PC's `projects.local.json`, if any, never reaches the demo server's registry. The server gets only the environment variables it needs, with its home folder moved to `W:\_demo\home` (so this PC's Claude and Codex session lists are not read).
4. `seed()` in `capture.js` makes the demo conversations through the server API: a Claude bug fix, coupon tests and a delegation to Codex; a question sent to three models at once, with notes; a Codex README edit with an automatic review by Claude; an Antigravity dependency check; a failed Codex turn; a pinned conversation; a hidden conversation; a conversation in a folder that is not a registered project (`W:\shop-docs`, with a long command output and a note left in another conversation); pinned instructions, schedules, a team and a project group.
   `demo-cli.js` (fake claude/codex/agy) plays what the models do from the scenarios in `world.js`. File edits, command output, approval requests, settings changes, delegations and notes all go through the server's real paths.
   The data of the helper session shots (`chat-child-sessions`, `chat-child-log`) is made just before those shots, not by `seed()`: the prep step `{ helpers: 'readme' }` writes the Codex session files (rollouts) of three helper sessions under the Codex session of "README install guide" into `W:\_demo\home\.codex\sessions`, and `{ helpers: null }` removes them after the shot (names and texts from `D.helpers` in `world.js`). So no other picture shows helper sessions.
5. It drives a headless Edge over the DevTools protocol (CDP) and takes the shots of `shots.js` one by one. Each shot starts from a clean page with the browser storage cleared and goes through its preparation steps once; then it is taken in the dark theme. A marked shot is taken in the light theme first, then the theme alone is switched to dark and the same state is taken again; if the area to clip moves between the two themes, it warns.
6. Shots that need something still at work, such as approval cards or a running card (`live: true`), are taken later, with turns started that wait.
7. Shots with `server: 'hash'` (hashed-password login) are taken last. Before them, a demo password is stored as a hash (`login-auth.json`) and the server is restarted once.
8. It writes that language's catalog, stops the server, removes the drive letter and temporary folder, and moves on to the next language.

## The English window and English text

- The English pictures are English in both the window and the demo content. The window changes through its language setting; the demo conversations, files and project names come from the English world of `world.js` (`world('en')`). The English world is the Korean one put into English sentence by sentence, so both editions of the docs describe the same scene.
- Steps that look for window text never use a Korean word directly: they get the run language's text with `ui('Korean key')` from `ui.js` (from the English dictionaries `web/i18n/en.json` and `src/i18n/en.json`). Keys that a step looked for and that have no English are listed at the end of the run.
- `ui.js` reads the two marks of the dictionaries as the product does. A translation such as `'{0} {0|step|steps}'` picks the word for the count (`ui()` fills it with the product's own `fill` from `src/server/i18n.js`, so `ui('바뀌는 파일 {0}개: {1}', 2, …)` is `2 files change: …`), and `uiRe()` matches either word. A note in a key, such as `'고정{#묶음}'`, is never shown (`Pinned` in English, `고정` in Korean).
- Some text stays Korean in the English pictures, because the window writes it for the models or keeps it as a record: the head of notes (`[알림 · '…'의 Claude]`), the wrapper of a delegation request (`[위임]` and the paragraph after it), the default auto review prompt, the window's instructions at the start of "Context forwarded to the model", recorded values in "Agent setup" (`CLI 기본`), and the password file name `비밀번호.txt`. The English catalog says so where it shows.
- The English catalog's text (title, description, how it was made, the text of each number) is read from `shots.en.js`. A missing entry or field gets the Korean text instead, and writing the catalog warns how many fields were missing.
- The shot of two projects whose memory folders collide (`chat-panel-projects-clash`) is about folders with Korean names, so its folder names stay Korean in English too.

## Adding a shot

Add an entry to `shots.js`. The fields are described in the comment at the top of the file. In short:

```js
{ name: 'chat-something',            // file name (lowercase letters and -)
  title: '무슨 화면', desc: '무엇이 찍혔는지 구체적으로',   // goes into the Korean catalog
  url: '/#c=@fix',                   // @fix = root of a conversation seed() made (fix · rounding · readme · outdated · deploy · csv · old · docs)
  width: 1366, height: 860,          // page size (taken in dark; add themes: ['light', 'dark'] only for a theme shot)
  prep: [{ click: '#toolsBtn' }, { click: '#usageBtn', wait: 900 }],   // what to click or open
  clip: '#drawer > .panel',          // cut out this element only (none = the whole page)
  marks: [{ sel: '#side', n: 1, ko: '대화 목록' }] }  // numbers, on overview shots only
```

Then add the English text under the same name in `shots.en.js`:

```js
'chat-something': { title: 'Which screen', desc: 'What exactly is in the picture', marks: { 1: 'Conversation list' } },
```

- When a step picks an element by window text, use `ui('Korean key')` or `uiRe()`; when it picks by demo content, use values from `world.js` such as `D.m.*`. A Korean word written as is will not be found in the English window.
- Close-ups (panels, cards) are cut out with `clip` and have no numbers (`marks`).
- If a number badge covers text, move it with `pos` (`tl` · `tr` · `bl` · `br` · `c` · `out-l` · `out-r` · `out-t` · `out-tr` · `out-b` · `out-bc`), nudge it with `dx` and `dy`, or shrink it with `size`.
- A screen the fake CLIs cannot produce is filled in with `intercept: { '/api/path': answer }`, which replaces what the page receives. Write the text inside the answer in the run's language, as in `lang === 'en' ? … : …`. Such pictures are marked "Intercepted" in the catalog. For a picture where only the situation was staged through the server's paths, write `how: '재현: …'`, and its English in the `how` of `shots.en.js`.
- A new demo situation needs request text (`REQ`) and sentences in both the Korean and the English world of `world.js`, a scenario in `scenarios()`, and the sending order in `seed()` of `capture.js`.
- To check a change quickly, start once with `--keep`, then shoot again with `--reuse --only <name>`.

With the environment variable `DOCS_SHOTS_DEBUG=1`, it prints the address it opens, the preparation steps, the clip area and the `eval` results for each shot.

Open the pictures yourself, in both languages (and both themes for marked shots), and check that the text is readable, nothing overlaps or is cut off, and the numbers sit in the right places.

## Pitfalls

- A headless Edge window narrower than 500 px is laid out at 500 px and then cut. The width is set with `Emulation.setDeviceMetricsOverride` (`cdp.js`).
- Shooting after scrolling the top-level window gives black pictures. Scroll a scrolling area inside the page instead (`#scroll` and so on; the `scroll` step of `prep`).
- Going from `/#c=a` to `/#c=b` changes only the hash and does not reload the page. `cdp.js` opens a blank page in between every time.
- The theme is switched with `prefers-color-scheme` through `Emulation.setEmulatedMedia`. The pages follow the theme through CSS alone, so the same state can be taken twice without preparing again.
- The window language is one value per server, so one demo server cannot shoot both languages. That is why each language gets new demo records and its own server.
- The open list of a native select box (`<select>`) and the browser's confirmation dialogs do not appear in screenshots.

## Putting pictures into the docs

In the docs, a picture goes in as a block with the dark picture of the document's language, at its own size: a picture narrower than the page keeps its pixel width, a wider one takes the full width. Only a shot marked `themes: ['light', 'dark']` goes in as a light and dark pair block; mark only the shots used where the docs explain the theme itself. Blocks are made with the tool, not by hand.

```
node scripts/docs/embed.js               turn old picture lines into blocks (dark, or a pair for marked shots), switch blocks
                                         whose shot's mark changed, add the language switch line
node scripts/docs/embed.js --relayout    recompute block widths and layouts after picture widths changed
npm run docs:check                       check the structure, links and pictures of both editions
```

- Write one line `![description](../images/<name>.png)` in a Korean doc and run `embed.js`: it becomes a block of `images/ko/dark` (of `images/ko/light` and `images/ko/dark` for a marked shot). An English doc gets an `images/en/` block the same way.
- When you add or change a picture, put it into the Korean and the English doc in the same order. `npm run docs:check` reports an error if the picture order differs, a picture is missing (the dark one in both languages, and the light one too for a marked shot), a block is of the wrong kind for its shot's mark, or a PNG under `docs/images` is used by no doc and no catalog.
- When you edit this guide, edit the Korean (`README.ko.md`) and the English (`README.md`) edition together and record them with `npm run docs:stamp`.

## Files

| File | What it does |
|---|---|
| `capture.js` | The whole run per language (drive, server, demo records, shooting, cleanup) and the catalog of each language |
| `shots.js` | The list of shots (declarative) and the Korean catalog's text |
| `shots.en.js` | The English catalog's text, by shot name |
| `world.js` | The invented project files, request texts and fake models' scenarios (a Korean and an English world) |
| `ui.js` | Window text in the run's language (looked up in the English dictionaries; count and note marks as in the product) |
| `demo-cli.js` | Fake claude/codex/agy (plays scenarios in the real CLIs' output formats) |
| `demo-server.js` | Wrapper that sets neutral machine facts and blocks the registry seed, then starts the server |
| `cdp.js` | Headless Edge and the DevTools protocol |
