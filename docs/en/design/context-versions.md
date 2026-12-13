# Context per version (turn context)

**English** | [한국어](../../ko/design/context-versions.md)

A feature that saves tokens when fixing code by letting the agent open only the parts of past records it needs. Added on 2026-12-08.

## What is kept
- **A version = one chat window turn.** Every turn has a version record, including turns that changed no files and turns in folders that are not registered.
- **What one version holds**: the request, the full prompt the chat window actually sent to the model, what the model said and thought along the way, every tool call (input and result in full), the final answer, usage, context size (the tokens carried by the last model call), automatic labels (decision, constraint, bug fix and so on), and the related files.
- Kept **verbatim**. Secret values are not masked or encrypted either, because each CLI leaves the same content in plain text in its own session files (the user's decision). For the same reason, the `[REDACTED:…]` handling the existing context archive (`studio-context-index.js`) and the step records used to do was removed.
- Text over 4KB goes into the content-addressed store (`studio-objects.js`). The same content is stored only once, and over 256KB it is compressed and stored in chunks.

## Where it is collected
The server collects records from the live output of the three CLIs.
- `startJob` in `turn-runner.js` calls `beginTurnRecords` in `turn-recording.js`. Once the prompt is complete, `turnCtx.begin` opens the version.
- `stepAdd` in `src/server/turn-steps.js` forwards interim messages, thoughts and tool starts to turn context and appends them to the display list without a count limit. For older lists without `stepsComplete` and with exactly 500 main steps, `displayTail` checks the prefix against the same turn before reading the missing tail. It leaves the file intact.
- `versionToolResult` in `cli-events.js` records the full tool result, success or failure and the exit code.
- `finishJob` in `turn-completion.js` closes the version with the answer, usage, context size and the built-in version control record ID (`vcs_id`).
- Context size: for Claude, the usage of each model call (input + cache read + cache write, excluding subagents); for the Codex app-server, the input of the last call in `thread/tokenUsage/updated`; for the rest, the per-call average of the turn's usage.

## Where it is stored
Four tables are added to the built-in version control DB (`work-versions.sqlite`). If built-in version control is off, `turn-context.sqlite` in the state folder is used.
- `tc_turns`: one row per version (turn)
- `tc_entries`: one row per sequence number (entry) within a version. Tool calls have a unified kind (read·edit·search·exec·web·mcp·agent·other).
- `tc_file_refs`: the code map. Which entry read or changed which lines of which file.
- `tc_fts`: the search index (trigram). Long results are indexed on their first 16K and last 16K characters. The full text can always be opened.

## Reference format and tables of contents
- `v<8 characters>` is a version, and `v<8 characters>#<number>` is an entry of that version. `#0` is the request. The 8 characters are the built-in version control ID if there is one, the same as in the auto-push commit message (`auto-push turn <8 characters>`).
- Conversation table of contents: one line per version (time, model, start of the request, labels, number of files, number of entries, size).
- Version table of contents: one line per entry (kind, key input, exit code · number of result lines · first error line, size, "changed since").
- The table of contents lines are made by rules. No model is called.

## Opening
- The MCP tool for models `turn_context` (`hooks/agentchat-mcp.js`) → server `POST /api/agent/turns`.
- For the screen and tests, `GET /api/turns?op=…`.
- op:
  - `toc`: conversation table of contents. `scope=conversation|folder|all`, `limit`, and `before` to page back.
  - `version`: the entry table of contents of one version. `ref`.
  - `file`: the entries that handled a file (and optionally a function). For JavaScript, acorn finds the function range; for others, line patterns do, and only the overlapping entries are picked. If the function is not found, the list of functions is returned.
  - `search`: search requests, answers and tool results. `kind` filters by kind.
  - `open`: only part of the original. `part=output|input|request|prompt|answer`, `lines`, `grep` (a string or `/regex/`), `context`, `head`, `tail`, `max_tokens`.
  - `pack`: a bundle for a new session.
- If a file read earlier changed afterwards, "changed since" is attached (based on the file's modification time).

## Continuing in a new session
- `maybeStartFresh` in `src/server/context-continuation.js` starts a fresh session within the same conversation when the last context size of the session being resumed reaches or exceeds the threshold.
- The pack is put in front of the new session's prompt under `[Context carried over]` (the header follows the window's language; the pack's own lines are written in Korean). It holds the last 3 turns, 25 lines of the conversation table of contents, the records of files mentioned in the request and recently changed files, and the decisions and constraints so far, cut down to 6,000 tokens by default.
- The threshold is **New session threshold** in settings (⚙). Choose from off, 100K, 200K (default), 400K and 600K tokens; the value is stored in `settings.contextResetTokens`.
- Not used for debate turns, forks or Studio work.
- The `turn_context` tool is not attached to every turn, because tool descriptions also go into every turn's prompt. It is attached only to turns of sessions that started with a pack. The server passes `AGENT_CHAT_TURN_CONTEXT=1` and notes such sessions in `sessions.tcSessions`.
- The "continuing in a new session" notice and the compaction recovery notice are sent after `job.start` (`preStartNote`, `flushPreNotes`). Until 2026-12-08 they were sent first, so the screen drew the request card as **User → undefined** with empty content. The screen also holds events that arrive before it knows the model and request until `job.start` comes.

## When another model joins a conversation for the first time
- If the conversation so far fits within the handover limit (12,000 characters, 2,500 per record), all of it is passed as before.
- If it overflows, recent records are passed in full and the earlier part as `[Table of contents of the earlier part]` (`prepareCross`). One line per record with the time, who, and the first 90 characters, up to the last 60 lines. Until 2026-12-08 this part was dropped entirely as "the first N turns omitted".
- If the conversation has version records, the version table of contents, related files, and decisions and constraints are attached too (within 2,500 tokens). In this case the `turn_context` tool is attached as well, and it stays attached for the next turns of that session.
- `before` (a time) of `read_conversation` opens the records before that point listed in the table of contents.

## Tests (no model calls)
- `tests/context-continuation-module-test.js` covers the new-session threshold, cross-model handover and turn-record queries.
- `node --test tests/turn-context-test.js`: collection, tables of contents, code map, search, partial opening, deduplicated storage, pack, context size, the screen getting one turn's tool calls by job id (6).
- `node tests/turn-context/window-test.js`: on a second server (47857) started with fake CLIs, version records, the read API, a new session and pack past the threshold, notice order, the scope where the tool is exposed, saving the setting, the table of contents and tool when another model joins a long conversation, and `before` of `read_conversation` (21).
- The fake CLI (`tests/shared-conversation/fake-cli.js`) imitates tool calls and context size with `tools` and `ctxTokens` in `fake.json`.

## Limits
- Tool results the CLI already cut before handing them to the model stay cut.
- The system prompt, tool definitions and the model's hidden reasoning are not kept.
- A new session carries the fine details the CLI remembered only as far as the pack holds them. For the rest, the model has to look them up with `turn_context`. This cannot be enforced.
- The retention period is not decided yet (kept indefinitely).
