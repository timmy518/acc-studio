# Development history in brief

**English** | [한국어](../ko/history.md)

> As of 2026-12-09 · v1.1.0

This document sums up what problem ACC Studio started from and what it changed along the way, and why. The repository owner (`@timmy518`) defined the problems and set the direction and priorities, and three agents — Claude Code, Codex and Gemini (Antigravity) — shared the implementation and review. The owner tried the results out and tested them again, and made decisions such as the unit of a record, the operating structure, what to make public and the license.

- **Scope:** from the first problem definition on 2026-11-04 to the first public release on 2026-12-09.
- **Sources:** up to December 8, this is a condensed version of the original history (216 events). The original history was compiled by cross-checking the conversations of the time, the shared record of the three models, the operations log and the Git history. December 8–9 was added from the Git history and the work record.
- **Git history:** the history before going public (2026-12-07 to 09, 82 commits) was squashed into this repository's first commit. The original history is kept in a private repository.
- **Left out:** the names of the author's other projects, conversation IDs, access addresses and secrets are not included.

## At a glance

| Period | Stage | Starting point | What changed |
|---|---|---|---|
| 11-04 – 11-08 | Connecting the tools | Wanting to use other tools and subscriptions together from Claude | A Claude↔Codex MCP bridge and hooks, a shared record used by all three models |
| 11-08 | Web chat window | A separate window and terminal for each model | Model choice, session continuation, approval cards, attachments, change diffs and stopping, all in one browser window |
| 11-08 – 11-12 | Three models working together | Two models, Claude and Codex | Antigravity added, tools for talking to other windows, delegation, requests sent together kept in one conversation |
| 11-12 – 12-06 | Stability work | Wrong usage display, mis-sends, run queueing, long turns | Regression tests, safe restarts, rolling back overstated optimizations, running queued requests first |
| 12-06 | Work version control trial | Hard to follow the context of work from Git file changes alone | Request, instructions, conversation, materials, tool results, settings and code before/after linked into one work version |
| 12-07 | Expansion and re-audit | A completion report saying "all six areas are met" | Shortfalls admitted after other models' audits; jj, Dolt, search, backup and the secret vault filled in |
| 12-07 | NAS operation experiment | A structure with the NAS as server and the PC as worker | After checking the gaps in remote screens, streaming and approvals, switched to the PC running and the NAS storing |
| 12-07 – 12-08 | Turn-centered records | An attempt to keep intermediate states every time a file changed | One user-request turn settled as the basic version; folders without Git on the same record screen |
| 12-08 – 12-09 | First public release | Code and docs fitted to the author's setup | Defaults that work on a single PC, a documentation set, interface language, public push check, Apache-2.0 |

## Main changes by stage

### 1. Connecting the tools (11-04 – 11-08)

- 11-04: It started from wanting to use Codex together with Claude Desktop and Claude Code. An MCP bridge and hooks were installed so that Claude could call Codex and get its results back.
- 11-08: Records scattered across projects were gathered into one common record, and each request passed on only the other model's new records.

### 2. Web chat window (11-08)

- The first web chat window was built, with a conversation list, continuing a specific session, and context that carries over when you switch models.
- Model and reasoning effort choice, requests to two models at once, tool approval cards, attachments, diffs of changed files, debate mode, a usage dashboard, fixed instructions, pre-turn snapshots and revert, and scheduled runs went in one after another on the same day.
- Login and reverse-proxy access were prepared for use from other devices.

### 3. Three models working together (11-08 – 11-12)

- Antigravity was attached as the third subscription-based runner. After the limits of its non-interactive run mode were confirmed, it was switched to the ACP protocol.
- A chat window tool (agentchat) was built with which a model finds, reads and asks other windows and leaves notes. Within one conversation, work could be handed to whichever model does it best.
- Codex moved from `exec` runs to app-server so that approval cards appear.
- The whole interface was redesigned, and requests sent to several models together were grouped into one conversation.
- A full review found that some earlier completion reports did not match the facts, and they were corrected. Autostart was also rebuilt with real Windows paths.

### 4. Stability work (11-12 – 12-06)

- The cause of the weekly limit getting stuck on an old value was found, and a path was made that reads usage without calling a model.
- To a proposal to cut token use, the owner set the condition "leave the features as they are." Four optimizations went in, and then an independent review showed that the savings were overstated and that some behaviour had changed. Only the two safe ones were kept and the rest were rolled back.
- The 30-minute limit per turn was removed, and **⚡ Interrupt and run now** and running queued requests first were added.

### 5. Work version control trial (12-06)

- Git records only how files changed, not which request and instructions, or which materials and tool results, made them change. So the goal became keeping the whole work as a version, not just the code.
- A trial version separate from the production one was built and tested with real Codex edits and Antigravity handovers. Function-level merges, row merges of SQL tables and remote worker isolation went into the trial version.
- The design changed so that code goes to GitHub privately and materials are stored separately.

### 6. Expansion and re-audit (12-07)

- Codex's own audit and Gemini's audit concluded that "all six areas met" was really only partly met. That result was accepted and the scope of the follow-up work was reset.
- jj and Dolt were installed and connected, and conversation context storage (FTS5 search) and recovery after compaction were added.
- The backup scope was widened beyond the code to material originals, workspaces and settings. A design that confused backup file encryption with secret storage was corrected and split into a secret vault and optional backup encryption.

### 7. NAS operation experiment (12-07)

- A structure in which the NAS is the always-on server and the PC is a worker (plan B) was tried with Docker.
- As model detection, sessions, folders, real-time events and approvals moved from the PC to the remote side, the gaps showed up one by one. After fixing them, the final choice was a structure in which the PC runs the CLIs directly and the NAS stores materials and backups (plan A).

### 8. Turn-centered records (12-07 – 12-08)

- Before the first Git commit, personal information in the development folder was cleaned up.
- A FileJournal that keeps an intermediate state every time a file changes was built, but the owner decided that the basic version should be one turn that handled a user request, not individual characters or tool calls. Whether a turn ended and whether the request was fully completed are recorded separately.
- Changes in folders without Git or not registered also appear on the same record screen.
- Every commit started listing the agents that took part in the work as co-authors.

### 9. First public release (12-08 – 12-09)

- Work records came to be managed per conversation, with project relations attached as tags ([design document](design/records-by-conversation.md)).
- The defaults were changed so that it works on a single PC without a NAS. Backups go to a local folder by default, the NAS is an additional location, and only changed parts are saved.
- Running turns can now ask and answer each other, and work can be handed to models that are idle and still have quota left.
- An English README and a Korean README, 17 detailed documents and 84 screenshots were made. The interface text can be switched between Korean and English.
- The name became ACC Studio — Agent Chat & Code. Every auto-push to a public repository now checks for email addresses, user folder paths, IPs, DDNS addresses and forbidden words.
- The owner chose Apache-2.0 as the only license. The history before going public was squashed into one first commit to start this repository.

## Where the design changed

### From attaching more models to sharing one conversation's context

At first the center was the connection through which Claude calls Codex. Later it widened to three models sharing one conversation, leaving notes in or handing work to other conversations, and making sure the selected conversation and the actual send target never diverge. It does not merge each company's models' internal memory into one.

### Storage unit: code commit → work bundle → one user-request turn

Starting from Git snapshots, the request, instructions, conversation, materials, tool results, settings and file states before and after were bundled into one piece of work. Keeping intermediate file states was also tried, but the final basic unit is one user-request turn. The per-conversation turn cards and before/after diffs came out of this decision.

### Storage location: NAS as the base → NAS server experiment → PC runs, NAS stores → a single PC also works

The design started with the NAS as the base server, but after real testing, the structure that remained has the PC running and the NAS storing. In the public release, local became the default so that it also works on a single PC without a NAS.

### Backups and GitHub sync are separate

GitHub gets the code and the Git history. What is needed to bring back the whole work — the conversation context DB, material originals, workspaces, settings — is the job of backups.

### What is encrypted and how access is authenticated

Backup file encryption and secret storage were once confused. Now the secret vault, backups that keep only paths, and optional backup encryption are kept apart.

### Passing tests is not the same as verifying real use

Even after tests passed, problems with screens, approvals, streaming, folders and send targets came up several times while the owner actually used it. Fake CLI and temporary DB tests are evidence only for the behaviour they cover; they do not prove long tasks by real models or operation across several devices. That is why the re-audits and re-fixes after completion reports are kept in the history as they happened.

## Limits of this summary

- "Passed" and "applied" in the original history are the results left by whoever ran the work at the time. Those tests were not run again while writing this document.
- Changes before Git was used (before December 7) were checked against conversations and the operations log. No line-level diffs remain from that period.
