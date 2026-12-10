# Permissions and approval cards

**English** | [한국어](../ko/permissions.md)

> As of 2026-12-10 · v1.4.0

**Permission** in the composer decides whether a model edits files or runs commands without asking, asks with an approval card, or is blocked. Even under the same permission name, Claude, Codex and Antigravity use different CLIs, so the way the permission is passed on and the details of its behaviour differ. This document describes, based on the code, what each of the four permissions does for each model, how approval cards appear and what happens when you do not answer, and the security limits you must know about.

## Contents

1. [The four permissions at a glance](#1-the-four-permissions-at-a-glance)
2. [Claude](#2-claude)
3. [Codex](#3-codex)
4. [Antigravity](#4-antigravity)
5. [Approval cards](#5-approval-cards)
6. [The Codex approval method and the Always allow list](#6-the-codex-approval-method-and-the-always-allow-list)
7. [Permissions of turns started by delegation, forwarding and the like](#7-permissions-of-turns-started-by-delegation-forwarding-and-the-like)
8. [Permissions of the window tools, settings tool and work branch tool](#8-permissions-of-the-window-tools-settings-tool-and-work-branch-tool)
9. [Warning: turns on the same PC can call the server without a password](#9-warning-turns-on-the-same-pc-can-call-the-server-without-a-password)

---

## 1. The four permissions at a glance

<p align="center">
  <img src="../images/en/dark/chat-mode-list.png" alt="The four choices of the composer's Permission box" width="100%">
</p>

*To show the unfolded list, the picture was taken with the select box turned into a list.*

On screen they are called **Safe · asks first**, **Auto · no asking**, **Read-only** and **Plan only**. The table below shortens them to Safe, Auto, Read-only and Plan only.

| | Safe | Auto | Read-only | Plan only |
|---|---|---|---|---|
| **Claude** | File edits do not ask. Commands (Bash, PowerShell), web and MCP tools ask with a card | Edits, commands, web and window tools do not ask. Anything the CLI still asks about, the server allows without a card | Edit and command tools are blocked. Anything else the CLI asks about asks with a card | Claude Code's plan mode |
| **Codex** (default: app-server runner) | Sandbox that can write to the working folder. Commands and file changes outside the sandbox, network, extra permissions and app use ask with a card | Same sandbox. The server allows each approval Codex asks for right away, for that one request only | Read-only sandbox. Nothing is asked; everything is declined | Same as Read-only |
| **Codex** (old `exec` runner) | Sandbox that can write to the working folder. It cannot ask, so Codex itself declines requests outside the sandbox | Same as Safe | Read-only sandbox | Same as Read-only |
| **Antigravity** (ACP) | Edits inside the folder do not ask. Other requests that need permission ask with a card | The server allows every request (including deletes and moves) without asking | Edits, deletes, moves, commands and mode switches are declined. Other requests ask with a card | Plan mode. Same decline rules as Read-only |

Requests the server allowed on your behalf under Auto permission are left on the turn card. For Claude and Antigravity it is **🔧 tool name · content (auto-allowed)**; for Codex it is **ℹ … — allowed without asking (Auto permission)**. Under Safe permission, Claude's file edits are left as **(edit auto-allowed)**.

The permission when the window first opens is set by ⚙ Settings → **When the window first opens** → **Permission** (Safe by default, saved on the server). The permission is set per turn, and there is no button to change the permission of a running turn.

---

## 2. Claude

For every Claude turn the server runs `claude -p --output-format stream-json --verbose …` and feeds the request through standard input. The launch arguments added per permission are:

| Permission | Launch arguments |
|---|---|
| Safe | `--permission-mode manual` |
| Auto | `--permission-mode acceptEdits --allowedTools Bash PowerShell WebFetch WebSearch mcp__agentchat` |
| Read-only | `--permission-mode manual --disallowedTools Edit Write NotebookEdit Bash PowerShell` |
| Plan only | `--permission-mode plan` |

Every permission also gets `--permission-prompt-tool mcp__approvals__ask` and the approval MCP server (`hooks/approval-mcp.js`). When the CLI needs permission it calls this tool, and the tool asks the server's `/api/approval/ask`. The server answers in this order:

1. If a Safe turn asks about a file edit tool (Edit, Write, MultiEdit, NotebookEdit), it is allowed at once and **(edit auto-allowed)** is left.
2. Among the window tools, the lookup tools (`list_conversations`, `conversation_status`, `read_conversation`) and the settings tool (`settings`) are allowed at once. The settings tool is asked about separately by the server when it changes something ([section 8](#8-permissions-of-the-window-tools-settings-tool-and-work-branch-tool)).
3. Reading a file attached through this window with Read is allowed at once.
4. Tools for which **Keep allowing this tool for this task** was pressed in this turn are allowed at once.
5. In an Auto turn, anything is allowed without a card and **(auto-allowed)** is left. This covers things the CLI asks about even under `acceptEdits`, such as writes outside the working folder or tools not on the allow list.
6. WebSearch and WebFetch in a **Read allowed** debate turn are allowed at once.
7. Everything else shows an approval card.

Keep in mind:

- On Windows, Claude Code runs commands with PowerShell, so both Bash and PowerShell are listed.
- In a Read-only turn, a card appears when the CLI asks about a tool that was not blocked (web reading, MCP tools and so on).
- The window's Claude turns run with `--settings {"crossSessionInbound":"accept"}` so they can receive messages from other models ([Features 4.10](features.md#410-working-models-asking-each-other-questions)).
- Exactly which tools the CLI asks about in each permission mode is Claude Code's own behaviour and could not be checked in this repository. The table above shows the arguments the server passes and the server's rules for answering.

---

## 3. Codex

A Codex turn runs in one of two ways. The default is the app-server runner (`codex app-server`), and you can switch to the old runner (`codex exec`) in the **🛡 Codex approvals** panel ([section 6](#6-the-codex-approval-method-and-the-always-allow-list)).

### 3.1 App-server runner (default)

For every turn it starts one `codex app-server` and opens a thread over JSON-RPC. The policy per permission (`policyFor`) is:

| Permission | `approvalPolicy` | `sandbox` | When an approval request comes in |
|---|---|---|---|
| Safe | `on-request` | `workspace-write` | Asks with a card |
| Auto | `on-request` | `workspace-write` | The server allows that one request right away and leaves a note |
| Read-only | `never` | `read-only` | Declines without asking |
| Plan only | `never` | `read-only` | Declines without asking |

Under every permission `approvalsReviewer` is sent as `user`. Even if your Codex settings name a different reviewer, approvals come to this window. If the sandbox Codex actually opened is wider than the one requested (because a managed policy or `config.toml` overrode it), the turn does not start and ends with an error.

Requests Codex asks about, and how they are handled:

| Codex request | Safe | Auto |
|---|---|---|
| Running a command outside the sandbox, network access | Card **Run command** / **Network access** | Allowed at once, note **Run outside the sandbox: …** |
| File changes outside the sandbox | Card **File changes** | Allowed at once, note **n file changes outside the sandbox** |
| Extra permissions (file system, network) | Card **Extra permissions** | Allowed for that turn only, with a note |
| Approval for using an MCP server's tool (for example computer use: "may I use this app?") | Card (if it was allowed earlier for this conversation or always, it goes ahead without asking) | Allowed at once, nothing remembered |
| A link the MCP server asks to open | Card **OK** / **Decline** | Card (shown under Auto too) |
| A multiple-choice question from the model to you | Card **Question from Codex** | Card (shown under Auto too) |

Keep in mind:

- A request that does not say what it will run or change is declined even under Auto.
- MCP requests that need an input form filled in are declined, because the form cannot be filled in this window. Questions that ask for free text or secret input get an empty answer.
- When an approval request comes in during a Read-only or Plan only turn, the note **Codex asked for approval; declined without asking because this is a Read-only / Plan only turn** is left, and things allowed earlier are not applied either.
- Auto does not turn off the sandbox. What Codex runs without asking runs inside the sandbox; only what Codex requests by name goes outside it.
- The window tools (agentchat) are attached with `default_tools_approval_mode="approve"`. Codex does not ask about these tools, and the server applies its permission rules separately ([section 8](#8-permissions-of-the-window-tools-settings-tool-and-work-branch-tool)).

### 3.2 Old runner (`exec`)

It runs as `codex exec --json --skip-git-repo-check …`.

| Permission | Launch arguments |
|---|---|
| Safe, Auto | `--sandbox workspace-write` |
| Read-only, Plan only | `--sandbox read-only` |

With this runner Codex has no way to ask a person. Codex itself declines requests that would need to leave the sandbox. So Safe and Auto behave the same, and no approval cards appear. The model is passed with `-m` and the effort with `-c model_reasoning_effort="…"`.

With both runners, Plan only just runs in a read-only sandbox; no argument that turns on a separate plan mode for Codex was found.

---

## 4. Antigravity

The default is `agy acp` (Agent Client Protocol). After opening a session, the server sets the mode with `session/set_mode`. If setting the mode fails, the turn ends so that it never runs in a looser mode than requested.

| Permission | ACP mode | What the server does (`agyPermission`) |
|---|---|---|
| Safe | `accept-edits` | The CLI does not ask about edits inside the folder. Other requests for which the CLI asks permission are asked with a card. |
| Auto | `accept-edits` | The server allows at once every request the CLI asks permission for (commands, files, deletes and moves, search, web) and leaves **(auto-allowed)**. |
| Read-only | `default` | Requests to edit, delete, move, run commands or switch modes (`switch_mode`) are declined with **(denied: Read-only)**. Other requests are asked with a card. |
| Plan only | `plan` | The same decline rules as Read-only (**(denied: Plan only)**). Other requests are asked with a card. |

Keep in mind:

- The Antigravity CLI ends the turn silently when a single request is declined. So the server adds a note saying what was declined (`[자동 안내]`, "automatic notice") and continues the turn up to two more times. The progress card shows **Continuing without the denied request: …**. If everything keeps getting declined and there is no answer, the turn ends as failed.
- In Read-only and Plan only turns, a note saying that it "cannot edit files or run shell commands" is put in front of the request in advance.
- Reading files attached through this window is not asked about. Reading, searching and lookups in a **Read allowed** debate turn are not asked about either.
- **When it falls back to print mode**: if the environment variable `AGY_PRINT=1` is set, or if a Read-only or Plan only turn finds pre-allowed rules (`permissions.allow`) or a tool policy that does not ask (`toolPermission` set to `always-proceed`/`proceed-in-sandbox`) in agy's own settings (`~/.gemini/antigravity-cli/settings.json`), that turn runs in print mode. This is because an ACP session does not take per-turn decline rules, so it cannot block what is pre-allowed. Print mode runs with `--mode accept-edits`, and for Read-only and Plan only it passes `{"permissions":{"deny":["write_file(*)","command(*)"]}}` with `--settings`. In print mode there are no approval cards and no window tools; commands and file access outside the folder are declined, and the turn ends there.

### 4.1 Blocking paid credits

- This window is set up to use Antigravity only within subscription limits. If `useG1Credits` in agy's settings (`~/.gemini/antigravity-cli/settings.json`) or `userSettings.useAiCredits` in the settings shared with the Antigravity app (`~/.gemini/config/config.json`) is on, the Antigravity turn does not start and ends with "Not run because “Use AI Credits” is on in Antigravity settings". Turn it off in agy's `/config` or in the Antigravity app settings, then send again.
- In print mode, `useG1Credits:false` is put into `--settings` on every run (it applies only to that run and is not saved).
- With the environment variable `AGY_ALLOW_CREDITS=1`, this block is lifted. The turn card then gets the note "Note: running with “Use AI Credits” on … Paid credits may be used once the subscription limit is exceeded."

---

## 5. Approval cards

<p align="center">
  <img src="../images/en/dark/chat-approval-command.png" alt="Approval card shown below the records when Claude tries to run a command" width="100%">
</p>

*You can see the **⚠ Approval request · Claude** head, the command to run, **Show full input**, and three buttons. A Codex app-use card is not in this picture.*

### 5.1 What it looks like

The card appears at the very bottom of the records (below the progress cards). Its head has **⚠ Approval request · model name**, the time of the request, and the tool name or request name; below that are a one-line description, a summary such as the command, file or URL, **Show full input** (unfolds the whole input, up to 30,000 characters) and the buttons. Once answered, the buttons are replaced by **✅ Allowed** / **⛔ Declined** (or the name of the button pressed), and the card disappears after 6 seconds.

The card is always visible regardless of the selected conversation. Even when a turn in another conversation asks, it appears on the current screen. If browser notifications are on, a sound plays when a card appears, and when the tab is hidden its title becomes "(n) Approval request · ACC Studio".

### 5.2 Kinds and buttons

| Card (tool or request name in the head) | Who shows it | Buttons |
|---|---|---|
| Claude tools (for example `Bash`, `PowerShell`, `WebFetch`, `mcp__agentchat__delegate`) | Claude Safe and Read-only turns | **Allow**, **Keep allowing this tool for this task**, **Decline** |
| Antigravity tools (commands, files, search and so on) | Antigravity Safe, Read-only and Plan only turns | **Allow**, **Keep allowing this tool for this task**, **Decline** |
| **Run command** / **Network access** | Codex Safe turns | **Allow**, **Allow the same request for this turn** (only when Codex offers it), **Decline** |
| **File changes** | Codex Safe turns | **Allow**, **Allow for this turn**, **Decline** |
| **Extra permissions** | Codex Safe turns | **Allow for this turn**, **Decline** |
| **MCP server …** (tool use approval, app approval for computer use and so on) | Codex Safe turns | **Allow once**, **Allow for this conversation** (or **Allow the same request for this conversation**), **Always allow** (or **Always allow the same request**), **Decline**. The last two buttons appear only when the MCP server offers them. |
| **MCP server …** (opening a link) | Codex Safe and Auto turns | **OK**, **Decline** |
| **Question from Codex** | Codex Safe and Auto turns | One button per option (up to 6), **Don't answer** |
| **Change setting** | When a model tries to change a value with the settings tool | **Allow**, **Keep allowing this tool for this task**, **Decline** |
| **Merge branch** | When a model tries to merge a branch into the folder with `work_branch` | **Allow**, **Keep allowing this tool for this task**, **Decline** |
| **터미널 실행** (the terminal card; its tool name is not translated yet) | When a model in a Safe turn tries to run a command (`run`), type text (`write`) or end a program (`kill`) in a side pane terminal with `terminal`. The card shows the command and folder (or the text, or the terminal to end) | **Allow**, **Keep allowing this tool for this task**, **Decline** |
| **Open browser** | When a model in a Safe turn tries to open, with `browser`, a site (origin) the turn has not opened before in the side pane browser. The card shows the site and address | **Allow**, **Keep allowing this tool for this task**, **Decline** |
| **Change context record** | When a model in a Safe turn tries to pin or supersede a context index entry | **Allow**, **Keep allowing this tool for this task**, **Decline** |

What the buttons mean:

- **Allow** / **Allow once** / **OK**: allows this one request only.
- **Keep allowing this tool for this task**: does not ask again about requests with the same tool name until this turn ends. The next turn asks again.
- **Allow … for this turn** (Codex): Codex's "for the session" allowance. This window starts a new Codex process for every turn, so in practice it lasts for this turn.
- **Allow for this conversation**: does not ask again about the same approval in this conversation (the same app for computer use; otherwise a request with the same server, tool, question and arguments). It is kept only in server memory, so it is lost when the server restarts.
- **Always allow**: saved in the window settings under this PC's name, so it survives server restarts. You can revoke it in the **🛡 Codex approvals** panel ([section 6](#6-the-codex-approval-method-and-the-always-allow-list)). It is not written to Codex's own settings file.
- **Decline** / **Don't answer**: declines. Claude receives "denied by the user", and Antigravity continues without the declined request (section 4).

### 5.3 If you do not answer

- A card waits 10 minutes by default. If there is no answer by then, it is treated as declined and "Denied: no answer within 10 min" is returned to the model.
- An app approval card for Codex computer use waits 4 minutes 30 seconds (because Codex gives up after 5 minutes).
- When the model cuts a tool call short early (Antigravity's settings tool and so on), the card waits a shorter time to match.
- When the turn ends or is stopped, its cards are withdrawn too, and when Codex withdraws a request, the card closes with "Codex withdrew the request".
- Claude's approval MCP server waits up to 11 minutes for the server's answer.

### 5.4 Answering from another device

- The server sends cards to every open window over the event stream. A window opened on another device such as a phone, after signing in, shows the same card and can answer it. Whichever answers first wins. A newly opened window receives the waiting cards from the start.
- However, **Always allow** can be pressed only in a window opened on this PC. On other devices the button is not shown, and the server also refuses it with "“Always allow” works only in a window opened on this PC". Use **Allow for this conversation** instead.
- Approval requests from turns running on another PC's worker ([multi-device cluster](cluster.md)) also come as cards on this server.

### 5.5 Records under Auto permission

Under Auto permission no card appears; instead, what the server allowed on your behalf is left in the tool lines of the turn card.

- Claude: the tool name and summary followed by **(auto-allowed)**, as in **🔧 Bash · command (auto-allowed)**.
- Antigravity: **🔧 tool · target (auto-allowed)**.
- Codex (app-server): a note such as **ℹ Run outside the sandbox: … — allowed without asking (Auto permission)**.

In folders with the work record on, these records are also saved as events of the turn.

---

## 6. The Codex approval method and the Always allow list

<p align="center">
  <img src="../images/en/dark/chat-panel-codex.png" alt="🛡 Codex approvals panel: the When Codex asks for approval box, the explanation, always-allowed items and Revoke" width="464">
</p>

- **Where**: **Tools ▾** → **🛡 Codex approvals**.
- **When Codex asks for approval**:
  - **Show a card in this window** (default): the app-server runner. Works as in the table in 3.1.
  - **Decline without asking (old behaviour)**: the `exec` runner. Works as in 3.2.
  - A change is saved on the server and applies from the next Codex turn. If the app-server module cannot be loaded, it runs with `exec` regardless of this value.
- **Always allowed**: items for which **Always allow** was pressed on an MCP approval card are listed with their time. Remove them with **Revoke**. The list is saved only under this PC's name. Even if the settings file is shared with other PCs (on a NAS and so on), other PCs do not inherit this list.
- **Keep in mind**: **Always allow** does not change the Codex app's own settings. This list is not applied in Read-only and Plan only turns either.

---

## 7. Permissions of turns started by delegation, forwarding and the like

Turns that a person did not send from the composer get their permission by these rules.

| How it started | Permission |
|---|---|
| Delegation by a model (`delegate`) | The value the model chose (Read-only, Safe or Auto; Read-only by default), but never higher than the delegating turn's permission. Read-only if the delegating turn is Plan only. |
| A model sent to another conversation (`send_to_conversation`, when a new turn is created) | The same permission as the sending turn |
| A person sent it with **📨 Forward** | **Permission** in the forward panel (the composer's value is the default) |
| Automatic review | **Review permission** in the review settings: Read-only (default) or Safe |
| **Ask … to review** buttons, forks | The composer's permission |
| Team runs | The **Permission** chosen when running |
| Schedules | The **Permission** set for each schedule |
| Debates | Read-only for **Talk only** and **Read allowed**. **Work allowed** uses Auto if the composer is on Auto, Safe otherwise |
| Work branch runs (`run` of `work_branch`) | See [Internal tools the models use](agent-tools.md) |

Turns started by delegation, forwarding, teams, debates, automatic review, schedules or branches do not get the settings tool. The depth limit and times per turn set in **Forwarding and delegation between models** in ⚙ Settings apply to both delegation and forwarding ([Features 4.9](features.md#49-delegation-the-models-decide-on)).

---

## 8. Permissions of the window tools, settings tool and work branch tool

The detailed rules are covered by other documents. Here only the parts that touch permissions are summarized.

- **Window tools (looking up, sending, notes, stopping, delegation)**: Read-only and Plan only turns cannot send to other conversations (`send_to_conversation`) or stop them (`stop_conversation`). Notes (`leave_note`) and lookups are allowed. In Safe turns, Claude asks with a card before sending, leaving notes, stopping and delegating, and Antigravity also asks with a card about window tools other than lookups. Codex does not ask about window tools. Auto turns do not ask. [Internal tools the models use](agent-tools.md).
- **Settings tool (`settings`)**: Read-only and Plan only turns can only look up. Safe turns ask with a **Change setting** card every time they change something. Auto turns change values right away, but items that affect the prompts or permissions of later turns (first-open permission, Codex approval method, fixed instructions, roles, automatic review prompt, delegation limits) ask even under Auto. The result is left on the turn card as **⚙ Setting changed: …**. [What you can hand to the agents](agent-settings.md).
- **Work branch tool (`work_branch`)**: Read-only and Plan only turns see only the status and diff. Safe turns ask with a **Merge branch** card before merging, and Auto turns merge right away once the checks pass. If the project setup requires human review, it asks even under Auto. [Internal tools the models use](agent-tools.md).
- **Terminal tool (`terminal`)**: Read-only and Plan only turns can only read output (`read`) and list terminals (`list`). Safe turns ask with the terminal card before every run, typing and ending, and Auto turns run at once. `ask_user`, which asks the user to type, and `wait` are not asked. Commands run on this PC with your own rights and no sandbox ([Side pane](side-pane.md#terminal-tabs)).
- **Browser tool (`browser`)**: Read-only and Plan only turns can only read (`read`) and take screenshots (`screenshot`). Safe turns ask with an **Open browser** card for each site the turn opens for the first time, and Auto turns open at once. The model cannot click or type; things a person must do, such as signing in, go to the user with `wait_user` ([Side pane](side-pane.md#browser-tabs)).
- Both tools are attached only to turns you sent yourself. Delegated, forwarded, team, debate, automatic review, scheduled and branch turns do not have them.

---

## 9. Warning: turns on the same PC can call the server without a password

The server accepts requests from the same PC (addresses `127.0.0.1` and `::1`) without sign-in. That is why a window opened on this PC opens without a password. A POST request only needs the `X-Agent-Chat: 1` header. A model's turn is also a program running on the same PC, so a turn that can run commands can call this server's API directly.

As a result, an **Auto permission turn** (a turn that runs commands without asking) can do the following, bypassing the settings tool's approval rules.

- It can call `POST /api/setting` with a command such as `curl` and change window settings (first-open permission, Codex approval method, delegation limits, automatic review prompt, default models and so on). Items the settings tool would ask about even under Auto are not asked about here. The same goes for other routes such as `/api/instructions` (fixed instructions), `/api/role` (roles) and `/api/review` (automatic review).
- It can change the sign-in password with the vault command. With the one-way hash method, `node deploy/vault-cli.js set-password --state <state folder>` takes a new password from the environment variable `VAULT_NEW_PASSWORD` and saves it at once, and the server reads the changed hash again on the next request. With the password file method, it can make a new password with `POST /api/token/rotate` (allowed only from this PC) or edit the first line of the password file. Either way, other devices are signed out.
- In the same way, it can call `/api/approval/decide` and answer another turn's waiting approval card in your place (since the request comes from this PC, **Always allow** is accepted too).

Under Safe permission, such commands are asked about first with Claude's and Antigravity's command approval cards. Codex Safe turns ask with a card about requests the sandbox blocks. Look at the command on the card, and decline it if it contains `/api/` or `vault-cli`. Read-only and Plan only turns cannot run commands.

Use Auto permission only for work you trust. A server restart (`/api/restart`) is refused while work is running, so a turn cannot shut down the server while it is itself running.

## Related documents

- [Features and how to use them](features.md)
- [Internal tools the models use](agent-tools.md)
- [What you can hand to the agents](agent-settings.md)
- [MCP server setup](mcp.md)
- [Sign-in, outside access and secret vault](security.md)
- [Full settings list](settings.md)
- [How it works](how-it-works.md)

## Code references

- `src/server/live-view.js`: `buildCommand` (arguments for Claude, Codex exec and Antigravity print mode), `codexToolArgs`, `/api/approval/ask`, `/api/approval/decide`, `/api/approval/list`, `approvalAsk`, `approvalDecide`, `approvalView`, `codexAllowed`, `codexAllow`, `APPROVAL_TIMEOUT_MS`, `AGY_ACP_MODE`, `agyPermission`, `agyAsk`, `agyPreApproved`, `agyCreditsOn`, `startAgyAcp`, `composePrompt` (Read-only and Plan only notes), `settings`, `send`, `delegate`, `stop` and `context` under `/api/agent/*`, `relayTurn`, `maybeAutoReview`, `nextDebateTurn`, `runSchedule`, `teamMemberJob`, `branchMerge`, `workBranch`, `settingsToolOn`, `applySetting`, `authed`, `isLoopback`, `/api/token/rotate`, `/api/restart`, cluster `op === 'approval'`
- `src/server/codex-appserver.js`: `policyFor`, `onServerRequest` (cards and auto-allow per request kind), sandbox check
- `hooks/approval-mcp.js`: Claude approval bridge
- `src/server/agent-settings.js`: settings keys that ask even under Auto (`ask: true`)
- `src/server/terminals.js`, `src/server/browser-pane.js`: how the `terminal` and `browser` tools behave per permission, and their approval cards
- `deploy/vault-cli.js`: `set-password`
- `web/chat.html`: `approvalCard`, `approvalDone`, `openCodexPanel`, permission select box
