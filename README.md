# ACC Studio — Agent Chat & Code

**Agent Chat & Code Studio (ACC Studio)** is a self-hosted program that runs three CLIs — Claude Code, Codex and Antigravity — in one browser window and keeps a work record for every turn.

**English** | [한국어](README.ko.md)

![The whole chat window: conversation list on the left, conversation in the middle, composer at the bottom, usage panel on the right](docs/images/chat-overview.png)

> All screenshots were taken on a demo server driven by a fake CLI (a made-up project, computer name `DEMO-PC`). They show the Korean interface; English can be chosen in ⚙ Settings. The list of screenshots is in [docs/images/catalog.md](docs/images/catalog.md).

## Contents

1. [What the program does](#what-the-program-does)
2. [The author's setup](#the-authors-setup)
3. [Quick start](#quick-start)
4. [Documentation guide](#documentation-guide)
5. [Screens at a glance](#screens-at-a-glance)
6. [Things to know](#things-to-know)
7. [Repository layout](#repository-layout)
8. [Updating the docs and screenshots](#updating-the-docs-and-screenshots)
9. [Contributors](#contributors)
10. [License](#license)

## What the program does

A single Node server starts the CLIs installed on this PC (`claude`, `codex`, `agy`) as processes and streams their output to the browser in real time. It never calls a model API directly, so it uses the subscription each CLI is logged in with ([How it works](docs/ko/how-it-works.md)).

- **Three CLIs in one window.** In the composer you pick 「Claude」, 「GPT (Codex)」 or 「Antigravity」 and send. 「여러 모델」 (Multiple models) sends the same text to several models at once. You can switch models and continue within one conversation, and CLI sessions used outside this window also appear in the same list when they go through the hooks. The window opens in a browser on this PC and in a phone browser. → [Features](docs/ko/features.md), [Screens](docs/ko/screens.md)
- **Watch progress, approve commands through cards.** While a turn runs, its thinking, search, read, command and edit steps stream into the card one line at a time. With the 「안전」 (Safe) permission, an approval card appears when the model wants to run a command, and you press 「허용」 (Allow), 「이 작업에서 같은 도구 계속 허용」 (Keep allowing this tool for this task) or 「거부」 (Deny). If you do not answer within 10 minutes, the request is denied. There are four permissions: Safe, Auto, Read-only and Plan-only. → [Permissions and approval cards](docs/ko/permissions.md)
- **A work record for every turn.** The request, the prompt actually sent to the model, the input and output of each tool call, the answer, and the before/after contents of files are kept together as one unit. On the work record screen (`/versions`) you see the before/after diff of files and branch from the state before or after a past turn to work again. It runs separately from git and works without git. → [Work records](docs/ko/version-control.md)
- **Models work together.** A model can read other conversations, send them messages, and hand work to another company's model (delegation). Collaboration you switch on yourself includes debate mode, automatic review and teams, and there are also schedules that run an instruction at a set time. → [Features](docs/ko/features.md#4-모델끼리-함께-일하기), [Internal tools models use](docs/ko/agent-tools.md)
- **Hand window chores to the model in plain words.** Say something like "change the default Codex model" and the model changes the window setting through the settings tool. You can also have it search past records or use per-model work branches. Depending on the permission, it happens right away, an approval card appears, or it is refused. → [What you can hand to agents](docs/ko/agent-settings.md), [MCP servers](docs/ko/mcp.md)
- **Group folders into projects and push finished turns automatically.** Several folders can be grouped into one project, chosen per conversation. Folders registered with the work record can commit changed files and push them to GitHub when a turn ends. → [Project registration and auto-push](docs/ko/projects.md)
- **Automatic backups and access from other devices.** Without any setup it backs up to a folder on this PC, and you can add a NAS or external disk as an 「추가 위치」 (additional location). Other devices log in with a password. There is also a cluster mode that attaches other PCs as workers. → [Automatic backup and restore](docs/ko/backup.md), [Login, remote access, secret vault](docs/ko/security.md), [Multi-device cluster](docs/ko/cluster.md)

## The author's setup

This is the setup the author uses every day. All measured values in the docs (backup time, size and so on) come from this setup. Details are in [docs/ko/environment.md](docs/ko/environment.md).

- **One PC is the center.** On a Windows 11 Pro PC, the server, Claude Code CLI, Codex CLI and Antigravity CLI all run. Every model turn runs on this PC.
- **The server is always on.** At Windows login a startup item launches an autostart loop, and the loop runs the server on port `47831` with `--lan --proxy`. When the server exits, the loop starts it again. The loop scripts are not in the repository ([Operations and troubleshooting](docs/ko/operations.md#서버를-늘-켜-두기)).
- **The NAS is an addition.** A Synology NAS shared folder is mapped to a drive letter on the PC and holds the running copy of the program, the conversation records, the materials library and an additional backup location. The NAS reverse proxy (HTTPS) forwards access from outside the home to the PC server.
- **No API keys.** The three CLIs use subscription logins only, and the autostart loop clears the API key environment variables before starting the server.

| What | Where |
|---|---|
| Running the server and the three CLIs | PC |
| Running copy of the program, conversation record `handoff.jsonl`, state files, access password file | NAS shared folder (mapped to a drive letter on the PC) |
| Work record DB (SQLite), branch stores (jj, Dolt), vault master key | PC local disk (`%LOCALAPPDATA%\agentchat-vcs-local`) |
| Materials library, NAS catalog | Docker folder on the NAS |
| Automatic backup | Default location on the PC + NAS 「추가 위치」 (additional location) |
| Access from outside | NAS reverse proxy (HTTPS) → PC server. Tailscale as a fallback |
| Hook settings | Registered by hand in each of the three CLIs' user settings files |

**A single PC with no NAS also works, and that is the default.** The repository's default run (`npm start`) keeps every record inside the program folder with no NAS. The author's setup adds a NAS on top of that. The differences between the two are tabulated in [environment.md](docs/ko/environment.md#nas-없이-pc-한-대만-쓰는-경우와-무엇이-다른지).

**Verified only in this setup.** The following has not been checked:

- The server has never been run on macOS or Linux. The code has Windows-only path lookups and features (CLI locations, 「다른 앱에서 열기」 (Open in another app), and so on).
- There is no record of the screens being viewed in Safari or Firefox. The author uses a desktop browser and a phone browser, and has not checked each browser type separately.
- Hash-mode login is not used. Only the password-file mode is used daily.
- The path by which a running Antigravity turn receives a question from another model has not been tested with a real turn.
- The setup that attaches other devices as workers (`npm run worker`) is not used.

## Quick start

The full steps and explanations are in [Installation and initial setup](docs/ko/getting-started.md).

### 1. Requirements

- **Node.js 24 and npm.** The server uses the `node:sqlite` module built into Node. Check: `node --version`.
- **At least one model CLI.** Install it and log in with your subscription account.

| CLI | Check version | Check login status |
|---|---|---|
| Claude Code CLI (`claude`) | `claude --version` | `claude auth status` |
| Codex CLI (`codex`) | `codex --version` | `codex login status` |
| Antigravity CLI (`agy`) | `agy --version` | `agy usage` (shows account limits) |

- **Optional tools.** If `git`, `jj`, `dolt`, `gh`, `python` or `tailscale` is installed, it is found and used automatically. Chat works without them.

### 2. Install

```bash
git clone https://github.com/timmy518/acc-studio.git
cd acc-studio
npm ci
```

`npm ci` installs three pure-JavaScript packages (`acorn`, `mysql2`, `pg`). There is no native compilation.

### 3. Run

```bash
npm start
```

- Without a port, it uses **47862**. To change it, append a number as in `npm start -- 47831`, or use the `PORT` environment variable.
- Without arguments, it listens on `127.0.0.1` only. All records are created under `<program folder>\handoff\`.
- If a server is already running on the same port, the new server exits with code 3.

### 4. Open it in a browser

Open `http://127.0.0.1:47862/`. A window opened on this PC does not ask for a password.

### 5. First conversation

1. Above the composer, choose the receiving model (「Claude」, 「GPT (Codex)」, 「Antigravity」).
2. Under 「권한」 (Permission), choose 「안전 · 명령은 물어봄」 (Safe · asks before commands). This is recommended at first.
3. Check the working folder in the 📁 field below the input box. If the field is hidden, press 「권한·폴더 ▾」 (Permission · folder) to expand it.
4. Type your request and press 「보내기」 (Send) or Enter. From this point on, the request counts against that CLI's subscription limits.
5. If an approval card appears, check the command and working folder and answer.
6. When it finishes, open the turn from 「도구 ▾」 (Tools) → 「작업 기록 · 턴별 변경 이력」 (Work record · per-turn change history) (`/versions`).

To try it first without mixing with existing sessions, use `npm run lab`. It creates an example folder (a deliberately wrong `sum.js` and a `test.js`) ([Isolated trial](docs/ko/getting-started.md#격리-시험판으로-먼저-해-보기)).

### What a first-time user must adjust

A few values in the code are still set for the author's environment. Details are in [getting-started.md](docs/ko/getting-started.md#처음-쓰는-사람이-직접-손봐야-하는-것).

- **Working folder on first open.** The code's default is the author's desktop folder (`%USERPROFILE%\Desktop\클로드 프로젝트`). If that folder does not exist, the first request is refused with 「폴더가 없습니다: …」 (Folder does not exist). Put the folder you want in ⚙ → 「창을 처음 열었을 때」 (When the window first opens) → 「작업 폴더」 (Working folder), or pass `AGENTS_DEFAULT_CWD` when starting the server.
- **The author's project list, pre-seeded.** On first start the server adds the author's five project groups to the registry once. In 「도구 ▾」 (Tools) → 「🗂 프로젝트」 (Projects), press 「빼기」 (Remove) on every folder and then 「삭제」 (Delete).
- **Hook registration.** The chat screen reads records only from the shared record (`handoff.jsonl`), and that record is written by hooks registered in each CLI. The server does not register hooks automatically. Without hooks, finished turns do not stay on the chat screen. Register them in `%USERPROFILE%\.claude\settings.json` for Claude, `%USERPROFILE%\.codex\hooks.json` for Codex and `%USERPROFILE%\.gemini\config\hooks.json` for Antigravity ([Registering hooks](docs/ko/getting-started.md#훅-등록하기-공유-기록)).
- **API key environment variables.** `npm start` passes environment variables to the CLIs as they are. If a key such as `ANTHROPIC_API_KEY` is set, the CLI may bill the key instead of your subscription, so clear them ([Billing caution](docs/ko/operations.md#과금-주의)).
- **Folders the work record covers.** `npm start` runs in "record registered folders only" mode. Only folders registered as projects, folders with a `work-context.json`, and folders directly under the project area are recorded ([Project registration](docs/ko/projects.md)).

### Four ways to run

| Command | Default address | Data location | When to use |
|---|---|---|---|
| `npm start` | `127.0.0.1:47862` | `<program folder>\handoff\` | Default. Using a single PC |
| `npm run start:pc` | `0.0.0.0:47862` (always `--lan --proxy`) | `%LOCALAPPDATA%\agentchat-vcs-local\` | Keeping data outside the program folder and attaching a NAS |
| `npm run lab` | `127.0.0.1:47862` (fixed) | `<program folder>\lab-data\` | Trying it for the first time |
| `npm run worker` | No server | `%LOCALAPPDATA%\agentchat-worker\` | Attaching this PC as a worker to a NAS coordinator |

To connect from other devices, use `npm start -- 47862 --lan` on the same network; from outside, use a VPN (`--lan`) or a reverse proxy or tunnel (`--lan --proxy`). Turn on `--proxy` only when a proxy sits in front ([security.md](docs/ko/security.md)).

## Documentation guide

The detailed docs are in [docs/ko/](docs/ko/README.md). **The detailed docs are currently in Korean; English versions are in preparation.** If you are new, read the setup, installation, screens and features docs in that order.

| Group | What you want to know | Doc to read |
|---|---|---|
| Getting started | The setup the author actually uses, what lives where, what has not been verified | [environment.md](docs/ko/environment.md) The author's actual setup |
| | Requirements, install, first run, hook registration, four ways to run, updating and removing | [getting-started.md](docs/ko/getting-started.md) Installation and initial setup |
| | How one request becomes an answer and a record, where files are kept, URL list | [how-it-works.md](docs/ko/how-it-works.md) How it works |
| Screens and features | What is where on each screen (screenshots with numbers) | [screens.md](docs/ko/screens.md) Screens |
| | Every feature of the chat window and how to use it | [features.md](docs/ko/features.md) Features and usage |
| | What the four permissions do for each model, approval cards, security limits | [permissions.md](docs/ko/permissions.md) Permissions and approval cards |
| Work records (version control) | What is recorded and when, how to read `/versions`, working again from a past point | [version-control.md](docs/ko/version-control.md) Work records |
| | Folder-group projects, folders registered with the work record, conditions for GitHub auto-push | [projects.md](docs/ko/projects.md) Project registration and auto-push |
| | Backup locations, what is included, retention rules, encryption, restoring by command | [backup.md](docs/ko/backup.md) Automatic backup and restore |
| Agents | Each tool a model calls: arguments, when it is provided, differences by permission | [agent-tools.md](docs/ko/agent-tools.md) Internal tools models use |
| | The three MCP servers, how they attach to each turn, adding your own MCP server | [mcp.md](docs/ko/mcp.md) MCP servers |
| | Asking in plain words to change settings, handle other conversations and models, find records | [agent-settings.md](docs/ko/agent-settings.md) What you can hand to agents |
| Settings | Every setting changed on screen: defaults, allowed values, when it takes effect | [settings.md](docs/ko/settings.md) Full settings list |
| | Run commands and arguments, every environment variable, locations of settings and state files | [settings-env.md](docs/ko/settings-env.md) Environment variables, arguments, settings files |
| Operations and security | Login and failure lockout, `--lan` and `--proxy`, secret vault, files never to commit | [security.md](docs/ko/security.md) Login, remote access, secret vault |
| | Attaching other PCs as workers, NAS Docker setup, Git Smart HTTP and WebDAV | [cluster.md](docs/ko/cluster.md) Multi-device cluster and NAS Docker |
| | Keeping the server running, 「서버 다시 시작」 (Restart server), billing caution, logs, troubleshooting, tests | [operations.md](docs/ko/operations.md) Operations and troubleshooting |

## Screens at a glance

| Screen | URL | What it does | From other devices |
|---|---|---|---|
| Chat window | `/` | Send requests to the three models and see answers, progress and approval cards | Opens after logging in with the password (kept for 30 days) |
| Login screen | `/login` | Other devices enter the password on first visit | A device that is not logged in is sent here when it opens `/` |
| Work record | `/versions` | Per-conversation record, per-project timeline, before/after file diffs, branching | Opens. With `WORK_ALLOW_REMOTE=0`, only on this PC |
| Multi-device cluster | `/cluster` | Worker status, installed tools, project registration | Same as the work record |
| Automatic backup | `/backup` | Backup status, back up now, location and retention settings | The screen opens, but reading status and changing settings work only on this PC |

The old human workspace screen (`/versions/studio`) is closed and returns 404 (it opens with `WORK_STUDIO_UI=1`). Detailed screenshots for each screen are in [Screens](docs/ko/screens.md).

**Work record · per-conversation record.** Choose a conversation and its turn cards appear, newest first.

![Per-conversation record on the work record screen](docs/images/versions-overview.png)

**Steps.** For each tool call, the input passed in and the result returned are shown.

![Steps in a work record turn card](docs/images/versions-steps.png)

**Before/after code comparison.** The changed files, the diff for each file, and the 「시작 전 분기」 (Branch from before) and 「종료 후 분기」 (Branch from after) buttons appear.

![Change diff in a work record turn card](docs/images/versions-diff.png)

## Things to know

- **Each CLI's subscription login is used as is.** The program calls models only through the CLIs and adds no API keys. Billing is still yours to check ([Billing caution](docs/ko/operations.md#과금-주의)).
  - `npm start` does not clear API key environment variables. Only `npm run start:pc` and `npm run lab` clear `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY` and `GOOGLE_API_KEY`.
  - If 「AI 크레딧 사용(Use AI Credits)」 is on in the Antigravity settings, the server does not run Antigravity turns. `AGY_ALLOW_CREDITS=1` lifts this block.
  - Each CLI's own settings (Claude's extra usage, Codex credits and so on) are not changed. The usage panel only displays them.
  - 「울트라코드」 (Ultracode) in 「옵션 ▾」 (Options) lets Claude run multiple agents and uses a lot of quota. 「이름 없는 새 대화에 제목 붙이기」 (Title untitled new conversations) in ⚙ calls Haiku once per conversation.
- **The verified environment is a single Windows 11 PC.** macOS, Linux, Safari and Firefox have not been checked ([The author's setup](#the-authors-setup)).
- **The interface is Korean or English.** Pick 🌐 Language at the top of ⚙ Settings; Auto follows the language of the computer the server runs on (or `AGENTCHAT_LANG`). The pages, the sign-in screen and the server's own messages switch, and speech input follows the choice. What the window sends to the models (its instructions to them) stays Korean, conversations are never translated, and the screenshots in these docs show the Korean screens.

## Repository layout

| Folder | Contents |
|---|---|
| `bin/` | Run commands: `server.js` (`npm start`), `option-a.js` (`start:pc`), `lab.js` (`lab`), `worker.js` (`worker`), `backup.js` (`backup`), `ops-health.js` (store cleanup), `gateway.js` (test gateway) |
| `hooks/` | CLI hooks `handoff.js`, `handoff-agy.js`, `handoff-project.js` and MCP servers `agentchat-mcp.js`, `approval-mcp.js`, `claude-mcp.js` |
| `src/server/` | Main server `live-view.js`, Codex app-server runner, messages between models, settings tool, turn step store |
| `src/versions/` | Work record `work-versions.js`, diff computation `work-diff.js`, input materials, file journal |
| `src/studio/` | Branching, merging and rewind (`core/`), git, jj, Smart HTTP, WebDAV and catalog (`vcs/`), Dolt and SQL tables (`db/`), checks, tool detection, context index and gateway (`ops/`) |
| `src/backup/` | Automatic backup, points and full backups, conversation record backup, restore |
| `src/projects/` | Project registry, correction of past records |
| `src/cluster/` | Coordinator and worker |
| `src/auth/` | Hash-mode login, secret vault |
| `web/` | Screens: `chat.html` (chat window), `versions.html`, `backup.html`, `cluster.html`, code diff, the closed `studio.html` |
| `deploy/` | NAS Docker (`Dockerfile`, `docker-compose.yml`, `start-nas.js`), vault command `vault-cli.js`, NAS install guide |
| `scripts/` | Privacy check `privacy-check.js`, doc screenshot capture `docs-shots/` |
| `docs/` | Detailed docs `ko/`, screenshots `images/`, in-depth design docs, README backlog |
| `tests/` | Unit and integration tests, and server tests that run with a fake CLI |

## Updating the docs and screenshots

- **Retaking screenshots.** `node scripts/docs-shots/capture.js` starts a demo server and regenerates the screenshots in `docs/images/` together with [catalog.md](docs/images/catalog.md). It calls no real model and reads no real records. Requirements and options are in [scripts/docs-shots/README.md](scripts/docs-shots/README.md).
- **In-depth design docs.** [docs/work-versions.md](docs/work-versions.md) (work version trial), [docs/context-versions.md](docs/context-versions.md) (turn context), [docs/records-by-conversation.md](docs/records-by-conversation.md) (work records by conversation).
- **Tests and pre-push checks.** `npm test` (core tests, no model calls) and `npm run check` (privacy check + screen syntax check) are described in [operations.md](docs/ko/operations.md#시험-돌리기).
- **Things not yet in the README.** They are collected in [docs/readme-backlog.md](docs/readme-backlog.md).

## Contributors

This project was written through real collaboration between the repository owner (`@timmy518`), who handled planning, verification and operations, and three AI coding agents. Every commit is authored by the owner, with the model that did the work following as co-author: the owner's own setting in ACC Studio, applied the same way to every model. Auto-pushes commit this way by themselves, and a commit-msg hook ([`scripts/install-git-hooks.js`](scripts/install-git-hooks.js)) keeps the same order on commits a model makes by hand.

- **Claude Code (`@claude`, Anthropic)** — chat window core, MCP tools and permission bridge, session and test foundations (`Co-authored-by: Claude <noreply@anthropic.com>`)
- **[OpenAI Codex (@codex)](https://github.com/codex)** — work version studio core, conversation routing and restore stabilization, backup integrity, public docs and screenshots. Co-authored commits can be checked in the author list of each commit's details.
- **Gemini (Google Antigravity)** — `jj`/Dolt/FTS5/cluster/NAS deployment, Git-independent built-in VCS, built-in pure-JS diff engine, default enablement and restructuring (`Co-authored-by: Gemini <gemini@google.com>`)

The history from before this repository went public (82 commits, 2026-12-07 to 2026-12-09) was combined into its first commit, which lists the three agents as co-authors; the private development repository keeps the full history. How the project grew from the first problem statement on 2026-11-04 to the first public release is summarized in the [development history](docs/ko/history.md) (in Korean).

## License

ACC Studio is licensed under the [Apache License 2.0](LICENSE). Copyright 2026 손명기 (`@timmy518`); see [NOTICE](NOTICE).
