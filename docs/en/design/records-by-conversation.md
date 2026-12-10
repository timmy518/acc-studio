# Work records by conversation, project relations as tags (2026-12-08)

**English** | [한국어](../../ko/design/records-by-conversation.md)

This document is the contract the worker agents follow when they split the implementation among themselves. If the implementation departs from this document, the document is updated with it.

> Note for the public edition: the author's other projects are written as projects B to E, and the commit numbers and conversation IDs of the pre-public history were removed. The author's actual seed is in `projects.local.json`, which is not put in git (format in `src/projects/local-seed.js`).

## User decisions (2026-12-08)

- Work records are managed per chat window (conversation). Within the same project or related projects, versions and referenced code are recorded across each other.
- The development repository (`<work folder>\통합대화창-작업버전-시험`, the author's real folder name, Korean for "unified chat window - working copy - test") and the public repository (`<work folder>\agentchat-studio-public`) are the development and public editions of **the same project**.
- **Project B is a separate project**.
- **Project C is a subproject of project B**.
- Project D is a separate project (already split out as `<work folder>\프로젝트 D`, "project D").
- Order: ① origin attribution ② per-conversation project assignment and folder choice for new conversations ③ cross-conversation references and project-scoped lookup ④ session start records and memory separation ⑤ correcting past records.

## The current problem (evidence)

- Auto commit ① (`auto-push turn <run8>`): under the name of a turn of a project D conversation (which changed only a memory file), `src/server/live-view.js`, which a turn of another conversation was changing at the same time, was committed.
- Auto commit ②: under the name of a Codex turn that only read, the 3 test files and live-view.js changed by that other conversation's turn from ① were committed.
- Auto commit ③: a turn of a project D conversation left a commit in the chat window repository (only `updated_at` in `.agentchat-project.json` changed).
- Causes:
  1. `live-view.js` startJob takes **all registered projects** as baselines with `versions.captureRegisteredBaselines()` in every turn that is not a studio turn.
  2. At the end, `commitWatchedChanges()` (work-versions.js) and `finish()` record the whole-folder difference `diff(base, after)` as that turn's change.
  3. `runAutoPush` → `syncGitRemote` (studio-catalog.js) writes a new `updated_at` into `.agentchat-project.json` every time and commits the whole working tree with `git add -A`.
  4. A version's parent (`runs.parent = spaces.head`) is one line per folder, so the versions of conversations using the same folder chain into each other alternately.
  5. hooks/handoff.js puts records from the same folder (or the same folder name) into the session start context.
  6. Claude Code's automatic memory is split per working folder. The folder name is encoded by turning every non-alphanumeric character into `-`, so **Korean-named folders with the same number of characters share the same memory folder.** Example: 통합대화창-작업버전-시험 · 주간 보고서 자동화 도구 · 사진 정리 스크립트 모음 ("unified chat window - working copy - test", "weekly report automation tool", "photo sorting script collection"; 13 characters each) all become `C--Users-USER-Desktop---------------------`.

## Data model: the project registry (`src/projects/project-registry.js`)

- **Project (group)**: what the user calls a 'project'. It can have several folders and a parent project.
- **Registered project** (`registered_projects`, work-versions.js): as now, per **single folder**. Version tracking and auto-push settings stay here.
- Tables (in the same SQLite DB. live-view passes `versions.db`; without it, `STATE_DIR/projects.sqlite` is opened):
  - `project_groups(id TEXT PRIMARY KEY, name TEXT NOT NULL, parent TEXT, created TEXT NOT NULL, meta TEXT NOT NULL DEFAULT '{}')`
  - `project_paths(key TEXT PRIMARY KEY, path TEXT NOT NULL, group_id TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'main', registered_project TEXT, created TEXT NOT NULL)`
    - `key` = the normalized absolute path. On win32, lowercase, unified to `/`, with the trailing `/` removed.
    - `role`: `main | dev | public | deploy | variant | prototype | docs | module`
  - `conv_projects(conv_root TEXT PRIMARY KEY, group_id TEXT NOT NULL, set_by TEXT NOT NULL, at TEXT NOT NULL)`
    - `set_by`: `user | auto | migration`
- Rules:
  - Path → project: among registered paths, **the longest prefix path** wins.
  - A registered project folder that is not a registered path belongs to another group if it is inside that group's path. Otherwise it is treated as **a group whose id is its own project_id** (may be created lazily).
  - Family = self + ancestors + descendants. This is the range of 'the same project and related projects'.
  - A conversation's project: `conv_projects` comes first. Otherwise, the group if the conversation cwd belongs to **exactly one group**. Otherwise unassigned (null).
- Seed (idempotent, facts the user confirmed + findings):
  - `agentchat-studio` "ACC Studio — Agent Chat & Code":
    - development repository (dev, registered `e63a84b7-4159-4d13-a2b2-c96d68ff0a6d`)
    - public repository (public, registered `agentchat-studio-public`)
    - `<server run folder>` (deploy, NAS production copy)
    - `A:\docker\agentchat-vcs` (deploy)
  - `project-b` "Project B":
    - `<NAS>\docker\project-b` (main, registered `project-b`)
    - `<NAS>\docker\project-b-publish` (variant)
    - `<NAS>\docker\project-b-standalone` (variant)
    - `<work folder>\프로젝트 B` ("project B", main). The `하위 모델` ("sub-model") folder inside it (registered `sub-model`) belongs to this group. This is an inference from the findings and can be changed on screen.
  - `project-c` "Project C", parent `project-b`:
    - `<NAS>\docker\project-c` (main, registered `project-c`)
  - `project-d` "Project D":
    - `<work folder>\프로젝트 D` (main)
    - `<work folder>\프로젝트 D-시안` ("project D - draft", prototype)
  - `project-e` "Project E":
    - `<work folder>\project-e` (main). project-e-proofs and project-e-proofs-codex inside it belong to this group.
- Folders with `secrets` in their name are not registered.

## ① Origin attribution and auto commits (work-versions.js, studio-catalog.js)

- **Turn watch registry** (inside WorkVersions, in memory):
  - `watch: Map<jobId, {jobId, conv, project, startedAt, endedAt, folders:Set<normDir>, claims:Set<normAbsPath>}>`
  - Finished turns stay in `recentWatch` for 2 hours.
  - Registration: `captureRegisteredBaselines(excludeFolder, job)` and `begin(job)` call `watchBegin`.
  - Claims: filled by `event(version,'file.edited')`, `captureBeforeEdit`, and `job.editedPaths` at finish.
  - End: `watchEnd` in the finish family.
- **Attribution** `attribute(job, folder, changes)` → `{own, foreign:[{file, jobId, conv, runId}], unknown}`:
  1. Files the turn claimed → own
  2. Files claimed by another turn that overlapped in time and watched the same folder → foreign (only a link to that turn is kept)
  3. If no turn overlapped → own. Files written by commands also fall here.
  4. Anything else → unknown ("unknown origin · concurrent run")
  - Overlap criterion: `other.startedAt < this.endedAt && (other.endedAt ?? now) > this.startedAt`.
- **Application**:
  - `commitWatchedChanges`: creates a run only when there is own. `final.changes = own`, and `final.foreign`, `final.unknown` and `initial.attribution = 2` are kept.
  - `finish` (runs whose cwd is a registered or trial project) uses the same attribution.
  - `commitTouchedEdits` already handles only its own files, so it stays as is. It does pass paths to auto-push, though.
- **Auto commit**:
  - `runAutoPush(..., paths)` → `syncGitRemote(..., paths)` uses `git add -A -- <paths>` and `git commit -m <msg> --only -- <paths>`.
  - If paths is empty, it **does not commit**. It only pushes already existing unpushed commits.
  - `.agentchat-project.json` is rewritten only when project_id, catalog_version or github_repo change; writes that would change only `updated_at` are not done.
  - The studio merge path (treeFiles) keeps its behavior.
  - The commit message starts with `auto-push turn <run8>`, followed by ` · conv <root8> · <agent>`.
- **Baseline scope**: if there is `job.projectFolders` (an array), only registered projects inside those folders are taken. If null, all are taken as now. The attribution protects unassigned conversations too.

## ② Per-conversation project assignment and folder choice for new conversations (live-view.js, screen)

- startJob:
  - Puts the result of `registry.resolveJob({convRoot: job.root, cwd: job.cwd})` into `job.project`, `job.projectFamily` and `job.projectFolders` (the family's folders).
  - Passes these values to `captureRegisteredBaselines(…, job)` and to the turn record (turn-context begin).
  - Puts `AGENT_CHAT_CONV` and `AGENT_CHAT_PROJECT` into the env of the three CLIs (Claude spawn, Codex app-server spawnEnv, Antigravity acp) and of the agentchat MCP server.
- Routes:
  - `GET /api/projects`: groups, paths, relations, conversation assignments, the list of Claude memory folder collisions
  - `POST /api/projects`: create, edit and delete groups, add and remove paths
  - `POST /api/conv-project {root, group|null}`
  - `POST /api/project-folder {group, base?, name}`: creates a new folder and adds it to the group. If the name has only Korean characters, an English tail is added so the Claude memory folder does not collide.
  - Writes follow the same authentication rules as the existing write routes.
- Screen (only inside existing menus and panels. Check three widths and both themes):
  - a "set project" item in the ⋯ menu of the conversation header
  - a "Projects" panel (#drawer) in the Tools ▾ menu: groups, folders and roles, parent, number of conversations, memory folder collision warnings
  - If a folder chosen in a new conversation is also used by conversations of another project, it is noted with a `.hint` under the folder row and a **Create a new folder** button is shown.
- Map for the hooks: `STATE_DIR/project-map.json`
  - `{version:1, groups:{id:{name,parent}}, paths:[{key,path,group}], convs:{root:group}, sessions:{sessionId:{conv,project}}}`
  - Written at start, when an assignment changes, and when a session is linked to a conversation (batched, at most once every 2 seconds).

## ③ Cross-conversation references and project-scoped lookup (turn-context.js)

- Add a `tc_turns.project` column (ALTER, skipped if present) and create an index on `(project, started_at)`. begin stores `job.project`.
- `tc_links(from_turn, from_seq, to_turn, file_key, file, line_start, line_end, kind, at, PRIMARY KEY(from_turn, from_seq, to_turn, file_key))`
  - Put an index on `to_turn`.
  - `kind`: `read-ref | edit-ref`
- When recording a file reference, find the record where a turn of **another conversation** last changed (edit·write) the same file_key, and keep a link.
- Left out of links:
  - README*, CLAUDE.md, AGENTS.md, MEMORY.md, .agentchat-project.json
  - `*.jsonl`
  - files whose path contains `/.claude/projects/`, `/memory/`, `/handoff/` or `/uploads/`
- Resolver injection: `tc.setResolver({convName(root), familyOf(project)})`. live-view puts it in.
- scope `project`: `t.project IN familyOf(current project)`. If there is no current project, the same as conversation.
- Lines from other conversations get ` [conversation name]` (toc·file·search).
- op `refs` (ref = version): what this version referenced (`참조: 대화 X의 vY · 파일 줄`, "reference: conversation X's vY · file lines") and what referenced this version (`참조됨: …`, "referenced by: …")
- pack: puts `[같은 프로젝트의 다른 대화]` ("other conversations of the same project") at the very end (the place cut first). Up to 6 recent turns of other conversations in the family, with names shown.
- Add scope `project` and op `refs` to turn_context of the MCP tool (hooks/agentchat-mcp.js). Keep the schema short (tests/token-opt).

## ④ Session start records and memory separation (hooks/handoff.js, hooks/handoff-agy.js)

- If the env has `AGENT_CHAT_CONV` and `AGENT_CHAT_PROJECT`, put `conv` and `project` fields into the stop record.
- start·prompt selection:
  - Current project = env → sessions[session_id] of the map → cwd path (when it belongs to only one group)
  - A record's project = rec.project → map sessions[rec.session_id] → convs[rec.conv] → rec.cwd path (when one group)
  - When the current project is known:
    - Records confirmed to be outside the family are left out.
    - Records of other groups within the family get the group name.
    - Records with an unknown project are put in only when they are from the same folder, and get `(프로젝트 미확인)` ("project unconfirmed").
  - When the current project is unknown, select as now, but add the project name to records whose project is known.
- Claude memory:
  - If the folders are split per conversation, it splits on its own.
  - The registry's `claudeDirCollisions()` finds folders of different groups with the same encoding and warns in the Projects panel.
  - The main session cleans up memory files that are already mixed.

## ⑤ Correcting past records (once at server start)

- `migrations(id TEXT PRIMARY KEY, at TEXT, report TEXT)`. Runs only when there is no `records-v1`. The short synchronous part (seed, conversation assignments) finishes before the first request, and the rest runs in the background. Every write is additive and idempotent, and `records-v1` is marked only at the very end, so it does not block a restart (if it is cut off midway, it runs again at the next start).
- It compares not only commits but also old work versions (`runs.final.changes`) and keeps the results in `record_corrections` (kind `run-changes`).
- Tasks:
  - Conversation assignments:
    - Confirmed by the user: 1 conversation of this project → agentchat-studio, 1 conversation of project D → project-d
    - By name: by conversation name, 3 conversations of project B → project-b, 1 conversation of project E → project-e
    - For the rest, auto if a majority of the files the conversation changed belong to one group, otherwise unassigned
  - Fill in `tc_turns.project`.
  - Fill `tc_links` from existing file references.
  - Correcting auto commits: for every `auto-push turn <run8>` commit in the repositories of registered projects with auto_push, compare the file list.
    - Is there a record that the turn of that run changed that file?
    - If not, look for turns that changed the file in the same time range (previous commit time, this commit time].
    - Keep the result in `record_corrections(id, kind, target, named_turn, actual_json, unknown_json, note, at)`.
  - **The git history is not rewritten.**
  - The report is `STATE_DIR/records-migration-report.md`.
- Must be idempotent and write only new tables and new columns. Existing rows are not deleted.

## Decisions settled after the first implementation (main session, 2026-12-08)

- ① Overlap judgment: another turn that watched the same folder (or a folder inside or around it), or that claimed a file inside that folder, counts as overlapping. Changes of unknown origin are not committed and stay in `final.unknown`. Manual GitHub sync (paths=null) uploads everything as now.
- ③ scope `project` shows the family's turns together with the calling conversation's own turns. A link is made only **when the most recent change to that file (whoever made it) belongs to another conversation**. If my conversation changed it later, no link is made.
- ④ The record field names are `conv` and `project_id`. `project` is the folder name as before. The shared code is in `hooks/handoff-project.js`, so it **must be copied along when deploying.** The map location is `<log folder>/state/project-map.json` (= the server's STATE_DIR). The server also puts `AGENTS_PROJECT_MAP` into the CLI env. Antigravity conversation ids also go into `sessions`.
- Registry:
  - `seed()` runs only once (`projects-seed-v1` in `migrations`). Seed entries the user deleted are not brought back.
  - A group that has subprojects cannot be deleted.
  - Assigning a conversation by registered project id actually creates that group.
- ⑤ Entry point: `runRecordsMigration({ db, tc, registry, conversations, repos, stateDir, log }) → Promise<report|null>`
  - `src/projects/records-migration.js`
  - `conversations`: `[{root, name, cwd, sessions:[id]}]`
  - `repos`: registered projects with auto_push on `[{projectId, folder}]`

## Deleting a conversation and per-conversation records (added 2026-12-10)

With deleting a conversation (**🗑 Delete conversation**, `POST /api/delete`) added in 1.2.0, the stores of this document are cleaned up as follows. The full order is in [how-it-works.md](../how-it-works.md#conversations-and-sessions).

- Tombstones: `deleted` in `webchat-sessions.json` (session → time of the delete) is saved first, and shared record lines up to that time are left out when read. Tombstones are never removed. The clean-up still to do waits in `deletePending` and is finished at the next start.
- Turn records (③): `deleteTurns` removes, for the turns of the session (or of the conversation it is the root of, or that resumed it without a session of their own) that started up to the time of the delete, their `tc_turns`, `tc_entries`, `tc_file_refs`, `tc_fts` and `tc_links` in both directions. It is safe to run again. The bodies in `objects` are not deleted: that store is shared with the work versions and deduplicated.
- Per-conversation project assignment (②): the registry's assignment is removed and the hooks' map (`project-map.json`) is rewritten.
- Shared record (the file ④ writes): other processes append to it, so it is rewritten while checking size and modification time. Lines the hooks wrote to the working folder's `.agents/handoff.jsonl` instead of the shared record are not deleted; if they are moved in later, the tombstone hides them.
- Work versions and auto commits (①) and the results of correcting past records (⑤) are left as they are.

## File ownership (avoiding conflicts in parallel work)

| Worker | Files owned | live-view.js |
|---|---|---|
| W1 ① | src/versions/work-versions.js, src/studio/vcs/studio-catalog.js, new tests | Not changed. Reports the needed call-site changes |
| W2 ③ | src/studio/ops/turn-context.js, hooks/agentchat-mcp.js (turn_context entry only), new tests | Not changed. Reports |
| W3 ④ | hooks/handoff.js, hooks/handoff-agy.js, new tests | Not changed |
| W4 registry | src/projects/project-registry.js (new), new tests | Not changed |
| W5 ② and integration | src/server/live-view.js (including the screen), web/* | Owns it |
| W6 ⑤ | src/projects/records-migration.js (new), new tests | W5 connects it |

## Must keep

- Working copy: `<work tree>` (branch `records-by-conversation`). **Do not touch** the development repository itself, the NAS production copy (`A:\...\MCP`), or the production DB (`%LOCALAPPDATA%\agentchat-vcs-local\handoff\state\work-versions.sqlite`). Send only GET lookups to the production server (47831).
- Do not run real model turns that spend tokens. Tests use only node --test and fake CLI instance tests.
- Run instance tests (ports 478xx) **one at a time**. Running them at once causes false failures.
- Write newline escapes inside the PAGE template as `\\n`.
- Write comments in the middle of a long one-line statement as `/* */` (`//` swallows the rest of the line).
- Keep "`;" + blank line + "server.listen" right after PAGE.
- Do not use ad/ads/adv/advert/sponsor/promo in classes or ids.
- Use askText/askYes for dialogs that ask the user.
- Find answer cards with `#list .card`.
- New work that runs without a turn uses holdWork/later.
- When changing the Claude tool list, put PowerShell next to Bash too.
- Run Node from a short cwd. Write files containing backslashes with the Write tool.
