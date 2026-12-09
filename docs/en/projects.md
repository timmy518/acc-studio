# Project registration and auto-push

**English** | [한국어](../ko/projects.md)

> As of 2026-12-09 · v1.1.0

Two different things in this program are called a "project". One is a **project** that groups several folders (set per conversation). The other is a **work-record registered folder**, a folder the work record watches on every turn (this is where the auto-push setting lives). This document explains where you create and change each of them, what changes once a folder is registered, the conditions and commit format of GitHub auto-push, and what a first-time user should know.

## Contents

1. [Two kinds of "project"](#1-two-kinds-of-project)
2. [Creating and editing projects (folder groups)](#2-creating-and-editing-projects-folder-groups)
3. [Setting a project per conversation](#3-setting-a-project-per-conversation)
4. [Choosing a project for a new conversation](#4-choosing-a-project-for-a-new-conversation)
5. [Registering a folder with the work record](#5-registering-a-folder-with-the-work-record)
6. [What changes once a project is set](#6-what-changes-once-a-project-is-set)
7. [Auto-push](#7-auto-push)
8. [Korean folder names and Claude memory folders](#8-korean-folder-names-and-claude-memory-folders)
9. [The one-time record correction on first start](#9-the-one-time-record-correction-on-first-start)
10. [What a first-time user should know](#10-what-a-first-time-user-should-know)

## 1. Two kinds of "project"

| | Project (folder group) | Work-record registered folder |
|---|---|---|
| Unit | Several folders. Can have parent and child projects | One folder |
| Where to create | **Tools ▾** → **🗂 Projects** | **＋ Register this folder as a project (local only)** in `/versions`, **Register real projects** in `/cluster` |
| What it does | Groups conversations by project. Used for session start records, the scope of `turn_context` and origin checks | Snapshots the whole folder on every turn and keeps it in the work record. Model branches (`work_branch`), auto-push, materials folder link |
| Shown as | **🗂 Project: name** in the conversation header | **📁 path · version tracked** in the projects panel, a solid label in the work record |

The two are connected.

- A work-record registered folder that sits inside a folder of some project belongs to that project.
- A registered folder that belongs to no project shows in the projects panel as a virtual project marked **(registered folder)**. Assigning a conversation to this virtual project, or adding a folder to it, turns it into a real project.

## 2. Creating and editing projects (folder groups)

### 2.1 Opening the panel

- At the top of the chat window, **Tools ▾** → **🗂 Projects** (description: Folder groups · per-conversation projects · memory folder collisions). Press it again to close.
- If a conversation is selected when you open it, **Selected conversation** appears at the top of the panel (section 3).

<p align="center">
  <img src="../images/en/light/chat-menu-tools.png" alt="The Tools ▾ menu (light)" width="29%">
  <img src="../images/en/dark/chat-menu-tools.png" alt="The Tools ▾ menu (dark)" width="29%">
</p>

*🗂 Projects is the fourth of the panel items.*

<p align="center">
  <img src="../images/en/light/chat-panel-projects-all.png" alt="The 🗂 Projects panel opened with no conversation selected: help text, project list with folder rows, New project (light)" width="49%">
  <img src="../images/en/dark/chat-panel-projects-all.png" alt="The 🗂 Projects panel opened with no conversation selected: help text, project list with folder rows, New project (dark)" width="49%">
</p>

### 2.2 Parts of the panel

- Help text: **A project is a group of folders. …**
- **⚠ Claude memory folders overlap: …**: section 8.
- The **Projects (n)** list. For each item:
  - Bold: the project name
  - Small text: the project ID, **parent: name**, **registered folder** (for a virtual project), **n conversations**
  - Buttons: **Rename**, **Parent**, **Add folder**, **Delete** (a virtual project has no **Delete**)
  - Folder rows: **📁 path · role**, **· version tracked** if it is a work-record registered folder, and **Remove** at the end
- **New project** at the bottom.

### 2.3 What each button does

Every button that changes something asks once more in a confirmation dialog before it runs.

| Button | What it does | Confirmation |
|---|---|---|
| **New project** | Asks for a name and creates the project. The ID is made from the Latin letters and digits of the name; if there are none or the ID is taken, random characters are added | Name dialog |
| **Rename** | Changes the name | Name dialog |
| **Parent** | Choose a **Parent project** and press **Save** | **Make “B” the parent of the project “A”?** |
| **Add folder** | Choose an absolute folder path (default: the folder of the current conversation or of the composer) and a role, then press **Add** | **Add this folder to the project “A”? path · role** |
| **Remove** | Removes that folder from the project. The folder and its files stay | **Remove this folder from the project? …** |
| **Delete** | Deletes the project | **Delete the project “A”? …** |

- Roles: **Main folder**, **Development**, **Public**, **Deployment**, **Variant**, **Prototype**, **Docs**, **Module**. Roles are for display only, except that **Create a new folder** in section 4 looks at **Main folder** and **Development** when it picks a base folder.
- A folder belongs to one project only. Adding a folder that is in another project moves it from there.
- Folders whose path contains `secrets` are not registered.
- A circular parent relationship (A's parent is B and B's parent is A) is refused.
- A project cannot be deleted while it still has folders, assigned conversations or child projects. The error text is shown as it is. Remove all folders, clear the conversation assignments and clear the parent of the child projects before deleting it.

## 3. Setting a project per conversation

### 3.1 Where to set it

1. Select a conversation in the list on the left.
2. Open **Conversation ▾** on the banner; it has a **🗂 Project: …** button. What the label means:
   - **🗂 Project: name**: a project you set
   - **🗂 Project: name (by folder)**: not set; the project its working folder belongs to is used
   - **🗂 Project: Not set**: not set, and the folder belongs to no project either
3. Pressing the button opens the projects panel with **Selected conversation** (conversation name, **📁 Working folder**) at the top.
4. Choose a project in the **Project** box and press **Set**.
5. Confirm **Assign this conversation to the project “name”?** and the note **Project set** appears.
6. To clear the assignment, choose **Not set** and press **Set**. Confirmation: **Clear this conversation's project? It will then use the project its working folder belongs to.**

Once you set it, the project attached to that conversation's past turn records also changes to the new project.

<p align="center">
  <img src="../images/en/light/chat-banner-menu.png" alt="Conversation ▾ opened (light)"><br>
  <img src="../images/en/dark/chat-banner-menu.png" alt="Conversation ▾ opened (dark)">
</p>

*The **🗂 Project: … (by folder)** item near the bottom opens the projects panel for this conversation.*

<p align="center">
  <img src="../images/en/light/chat-panel-projects.png" alt="The 🗂 Projects panel opened with a conversation selected (light)" width="49%">
  <img src="../images/en/dark/chat-panel-projects.png" alt="The 🗂 Projects panel opened with a conversation selected (dark)" width="49%">
</p>

*The **Selected conversation** box at the top has the **Project** chooser and the **Set** button.*

### 3.2 Rules when no project is set

When a turn starts, its project is decided in this order.

1. The project chosen for a new conversation (section 4), if any. It is assigned to the conversation the moment the first session is created.
2. The project assigned to the conversation.
3. Among project folders that contain the working folder, the one with the longest path.
4. The project (or virtual project) of the work-record registered folder that contains the working folder.
5. If none of the above, no project.

In addition, a new conversation made by forking inherits the original conversation's project, and a subtask started by delegation uses the delegating turn's project when its own project cannot be found.

## 4. Choosing a project for a new conversation

1. In the **New conversation** state, press **Permission · folder ▾** under the input box to open the folder row.
2. To the right of the **📁 Working folder** box you see a small **🗂 name · by folder ▾** (or **🗂 No project ▾**). It follows the folder when you change it.
3. Pressing it opens the **Project of the new conversation** menu. Choose **By folder (name)** or another project. The chosen project gets a **✓** in front.
4. When you send, the conversation is assigned to the chosen project as its first session is created.

**When conversations of another project also use the same folder**

- Under the folder row you see **⚠ n conversations of other projects (name) also use this folder. Sharing a folder can mix up Claude memory and session start records.**
- If a project is chosen, a **Create a new folder** button appears with it. It asks for a folder name, creates the new folder, adds it to that project and puts it in the working folder box.
  - Where the new folder is created: the parent folder of that project's **Main folder** or **Development** folder. If there is none, the parent folder of another project's **Development** folder; if there is none of those either, the parent folder of the program folder.
  - If the name has no Latin letters or digits at all, `-<project ID>` is added at the end (the reason is in section 8).
  - Characters (`\ / : * ? " < > |`) and names (`con`, `aux` and so on) that Windows does not allow, and names of folders that already exist, are refused.
- If no project is chosen, you see **Pick a project above to create a new folder for it.**

<p align="center">
  <img src="../images/en/light/chat-new-project.png" alt="A warning under the folder row after choosing another project with 🗂 … ▾ in a new conversation (light)"><br>
  <img src="../images/en/dark/chat-new-project.png" alt="A warning under the folder row after choosing another project with 🗂 … ▾ in a new conversation (dark)">
</p>

*The **🗂 Admin tools ▾** on the folder row is the chosen project. Below it, the **⚠ n conversations of other projects (…) also use this folder…** warning and the **Create a new folder** button have appeared. The open menu is not in the picture.*

## 5. Registering a folder with the work record

### 5.1 Two places to register

**(a) From the work record screen**

1. In `/versions`, open a version of a folder that is not registered (dashed label).
2. Press **＋ Register this folder as a project (local only)** on the version detail strip or inside **📄 Changes diff** on a turn card.
3. Confirmation: **Register this folder as a project? path / Once registered, every turn run in the window records this folder's changes in Work history. It is registered with GitHub auto-push off.**
4. Once you confirm, the button changes to **✓ Registered (local only)** and **Registered as a project. (GitHub auto-push off)** appears. The name becomes the folder name.

<p align="center">
  <img src="../images/en/light/versions-register.png" alt="The version detail strip of an unregistered folder and the ＋ Register this folder as a project (local only) button (light)"><br>
  <img src="../images/en/dark/versions-register.png" alt="The version detail strip of an unregistered folder and the ＋ Register this folder as a project (local only) button (dark)">
</p>

*The confirmation dialog that appears when you press it is a browser dialog, so it is not in the picture.*

**(b) From the multi-device cluster screen**

1. Open `/cluster` with **Tools ▾** → **Multi-device cluster · NAS · projects**.
2. Fill in the **Register real projects · unique code (project_id) · GitHub/NAS links** box.
   - **Absolute path of the project folder** (required)
   - **Project name (optional)**: if empty, the folder name
   - **Project unique code project_id (leave empty to assign automatically)**: Latin letters, digits, `_` and `-`, up to 100 characters
   - **Separate AI data folder path (optional, NAS/local)**
   - **Private GitHub repository (e.g. owner/my-private-repo)**
3. Pressing **Register or update project** shows the confirmation **Register this folder as a project? (If it is already registered, its details are updated) …**.
4. The list below shows name (id), **Folder:**, **Data folder: … · GitHub: …** and **Unregister**. **Unregister** removes only the registration after a confirmation and leaves the files alone. Each project also has a **GitHub auto-push** row, a **Push to public repositories too** row, a forbidden words box when public repositories are allowed, and a **Last auto-push** row (section 7.1).

You turn auto-push on with **Turn on** in this list (section 7.1).

<p align="center">
  <img src="../images/en/light/cluster-projects.png" alt="The Register real projects box in /cluster: input boxes, Register or update project, the registered list (light)"><br>
  <img src="../images/en/dark/cluster-projects.png" alt="The Register real projects box in /cluster: input boxes, Register or update project, the registered list (dark)">
</p>

### 5.2 What changes once registered

- The folder becomes a **tracked folder**. Turns that run in this folder snapshot the whole folder at the start and end and also keep the execution history ([version-control.md](version-control.md) section 2.2).
- Turns that run in other folders also snapshot this folder as a baseline every time. So even if another conversation changes this folder with a command, it is caught.
- The folder size is measured at registration. A git repository with more than 1,500 files, or a non-git folder with more than 3,000 files or 100 MB, is marked as a "large folder"; it is left out of the baselines of turns in other folders, and only the edited files are snapshotted.
- Turns running in this folder get the model branch tool `work_branch` ([version-control.md](version-control.md) section 8).
- Automatic backup includes the materials files declared in this folder's `work-context.json`. It does not back up the code folder itself as a whole ([backup.md](backup.md)).
- **Caution**: if you delete or move a registered folder on disk, automatic backup can fail with **The registered folder needed to check project materials is missing**. Before removing a folder, **Unregister** it in `/cluster`.

## 6. What changes once a project is set

### 6.1 Which folders get a baseline

- Default: **every** work-record registered folder gets a baseline, whatever the conversation's project. Only by watching all folders can files written by a turn outside the project be caught as "origin unknown".
- If you start the server with the environment variable `WORK_SCOPE_BASELINES=1`, turns of a conversation with a project snapshot only the registered folders inside that project's folders and those of its parent and child projects.
- The old README says "once set, that conversation's turns take baselines only of folders in the same project and related projects", but in the current code that is true only when this environment variable is on.

### 6.2 Files changed by another conversation

Files changed by another turn that ran at the same time are neither saved nor committed as changes of this turn. How this is decided is in [version-control.md](version-control.md) section 2.6.

### 6.3 Records and references grouped by project

- Every turn context record gets that turn's project.
- The model's `turn_context` tool looks at turns of conversations in the same project family (the project, its parent and its children) with `scope: "project"`, and at file references exchanged with other conversations with `op: "refs"` ([agent-tools.md](agent-tools.md)).
- **n conversations** in the projects panel is counted by this assignment (or by folder when none is set). The **All projects** filter of the work record screen (`/versions`) does not use this assignment; it works per work-record registered folder and auto-tracked folder.

### 6.4 The map file the hooks read

- The server writes the project list, folders, conversation assignments and the conversation and project of each session to `<data folder>/handoff/state/project-map.json`. It rewrites the file at start, when a project or assignment changes and when a new session joins a conversation, at most once every 2 seconds.
- Model processes get the environment variables `AGENT_CHAT_CONV` (conversation), `AGENT_CHAT_PROJECT` (project) and `AGENTS_PROJECT_MAP` (path of the map file). They also get `AGENT_CHAT_AGENT` and `AGENT_CHAT_MODEL` (that turn's model), which the commit co-author hook (section 7.6) reads.
- The session start record hooks (`hooks/handoff.js`, `hooks/handoff-agy.js`) read this map through `hooks/handoff-project.js` and choose records like this:
  - If the current project is known, records outside the family are left out, records of other projects in the family get `[project name]`, and records with no known project are included with `(프로젝트 미확인)` ("project unknown") only when they are from the same folder.
  - If the current project is not known, records are chosen as before, but known records get their project name.
  - If the map is missing or broken, records are chosen as before.
- If you copy the hooks somewhere else, copy `hooks/handoff-project.js` with them. The hook setup is in [mcp.md](mcp.md) and [how-it-works.md](how-it-works.md).

## 7. Auto-push

### 7.1 Where to turn it on

- **Turn it on in the registered list under the Register real projects box in `/cluster`.** Each project has a **GitHub auto-push: on/off** row whose button turns it on and off; turning it on asks once more in a confirmation dialog. The register button in `/versions` registers with auto-push off.
- Under the same row there are **Push to public repositories too** (section 7.7), the public forbidden words box with **Save forbidden words** that appears only when it is allowed (section 7.8), and the **Last auto-push** result (section 7.9). Allowing **Push to public repositories too** also asks in a confirmation dialog.

<p align="center">
  <img src="../images/en/light/cluster-project-autopush.png" alt="A project row in the /cluster registered list: auto-push on, push to public repositories allowed, forbidden words box, last auto-push succeeded (light)"><br>
  <img src="../images/en/dark/cluster-project-autopush.png" alt="A project row in the /cluster registered list: auto-push on, push to public repositories allowed, forbidden words box, last auto-push succeeded (dark)">
</p>

*The row of the demo project shop-cart. The confirmation dialogs that appear when you press **Turn on** or **Allow** are browser dialogs, so they are not in the picture.*

- You can also call the registration API directly on this PC. PowerShell example:

  ```powershell
  Invoke-RestMethod -Method Post -Uri http://127.0.0.1:<port>/api/work-versions/projects `
    -Headers @{ 'X-Agent-Chat' = '1' } -ContentType 'application/json' `
    -Body (@{ folder = '%USERPROFILE%\<folder>'; autoPush = $true } | ConvertTo-Json)
  ```

  If the folder is already registered, only the settings change. To turn it off, call it again with `autoPush = $false`. To set the GitHub repository, add `githubRepo = 'owner/repo'`. Public repository permission and forbidden words go in as `meta = @{ allowPublicPush = $true; publicDeny = @('home domain', 'mail ID') }`.
- To block auto-push for the whole server, start the server with `AGENTCHAT_DISABLE_AUTO_PUSH=1`.

### 7.2 Conditions

The push starts in the background right after a turn ends when all of the following hold.

1. The changed folder is a work-record registered folder with auto-push on.
2. The turn succeeded.
3. At least one file is confirmed as changed by that turn.
4. `AGENTCHAT_DISABLE_AUTO_PUSH=1` is not set.

A version that snapshotted only the edited files (**by modified files**) is also pushed if its target folder is a registered folder with auto-push on.

### 7.3 What gets committed

- **Only files confirmed as edited by that turn** are committed. Only those paths are passed to `git add` and `git commit --only`, so files another turn left half-edited, or other files already in the stage, do not go in.
- New files git ignores (`.gitignore`) are not added. Even if the list of files the turn edited contains ignored files, only those files are left out and the rest is committed. Deleted files are committed as deletions.
- `.agentchat-project.json` (project ID, materials list version, GitHub repository) is written at the top of the folder. It is rewritten only when one of the three values changes, and then this file is committed too. If the repository's `.gitignore` lists this file, it is written but not committed (the ACC Studio repository itself ignores it). The project is recognized by the server's registry, not by this file.
- If the folder is not a git repository, a new repository is created with `git init -b main` and set up with the user name `Work Versions` and the e-mail `studio@localhost`.

### 7.4 Commit message format

```
auto-push turn <first 8 of version> · conv <first 8 of conversation> · <model>
```

Example: `auto-push turn 1a2b3c4d · conv 5e6f7a8b · claude`. The first 8 characters of the version are the work record's version number, the same as `v<8 characters>` in `turn_context`. Co-author lines follow below it (section 7.6).

### 7.5 Changes of unknown origin when several turns overlap

1. When a turn ends, files whose editor cannot be determined are not put in that turn's commit; they are written to the "unknown-origin changes" list in the database with the folder, file and related turns.
2. Once no turn related to that folder is running any more, only the files still showing as changed in git are gathered and **committed at once**. The message looks like this.

   ```
   auto-push shared · 출처 불명 · turns <first 8 of related turns, …>
   ```

   (`출처 불명` means "origin unknown"; the message is written in Korean whatever the screen language.)

3. If the folder is not a git repository or auto-push is off, nothing is committed and only the record stays.

The old README and design document say "unknown-origin changes are not committed and only kept in the record", but the current code commits them as a shared commit after all related turns end, as in step 2.

### 7.6 Co-author credit (Co-authored-by)

Every commit records both the repository owner (a person) and the model that did the work. Each user chooses the order and wording in ⚙ **Commit credit** (the `commit.*` keys for the agent tool, table below), and the chosen values apply the same way whatever model you use, whether it is an auto-push or a commit the model made itself. The settings are stored on that ACC Studio server, so each person keeps their own values on their own server.

- **Author: User (default):** the author and committer of every commit is the repository owner, and that turn's model follows as a `Co-authored-by:` line. GitHub shows the owner and the model in this order.
- **Author: Model:** when one model did a turn, the commit **author** is that model and the committer is the repository owner, who follows as a `Co-authored-by:` line. GitHub's contributor list counts only authors, so this makes the model show as a contributor (Claude and Codex have GitHub accounts; `gemini@google.com` is not linked to an account, so only the name shows). A commit that several models edited together is authored by the owner.
- **The unknown-origin shared commit of section 7.5:** whatever the setting, the owner is the author and the models of all related turns are added as `Co-authored-by:` lines. Since it is not known which turn edited what, `출처 불명` stays in the title.
- **The name includes that turn's model.** For example `Claude Opus 5.5 <noreply@anthropic.com>`, `Codex (GPT-6.2-Astra) <codex@openai.com>`, `Gemini 4 Neon <gemini@google.com>`. When the model is not known, just `Claude`, `Codex` or `Gemini` is used. GitHub finds accounts by e-mail, so it shows the same account even with a different name. A turn that ran a Claude model through Antigravity is written as that model, like `Claude Opus 5.5 (Antigravity) <noreply@anthropic.com>`.
- **List the model as co-author (on by default):** when off, the model is not written in the commit. Then the owner is the author whatever the **Author** setting, and no `Co-authored-by:` line is added.
- The **repository owner** is ⚙ **Commit owner** (`Name <e-mail>`). If it is empty, the repository's `git config user.name` and `user.email` are used, then the author of the most recent commit written by a person, and if there is none of these either, the commit is made as `Work Versions <studio@localhost>` without an owner line. Model addresses (`noreply@anthropic.com`, `codex@openai.com`, `gemini@google.com` and so on) are never counted as the owner. To make commits show under your GitHub account, enter an address GitHub links to that account (for example `<number>+<username>@users.noreply.github.com`).
- If the same e-mail is already in the message (even under another name), it is not added again.

| ⚙ Commit credit | Agent tool key | Values | Default |
|---|---|---|---|
| Author | `commit.author` (approval) | `owner` (user · model is co-author) · `model` (model · user is committer and co-author) | `owner` |
| List the model as co-author | `commit.credit` (approval) | on · off | on |
| Commit owner | `commit.owner` (approval) | `Name <e-mail>` or empty (the repository's git settings) | empty |

The three values are stored on the server (`settings.commit`; defaults are not stored), and you can also change them by telling any model something like "Make the model the commit author" (an approval card appears even under the **Auto** permission).

#### Commits the model makes itself: the commit-msg hook

To keep the same order and wording for commits the model makes by running `git commit` itself inside a turn (not auto-push), install the hook once per repository.

```
node scripts/install-git-hooks.js --repo <repository folder> --owner "Name <e-mail>"
```

- The hook goes into that repository's `.git/hooks/commit-msg` and `acc-coauthors.js` in the same folder (a copy of `src/studio/vcs/coauthors.js`), and applies to every worktree of that repository. When this code changes, run it again to refresh the copy.
- `--owner` sets the repository's `user.name` and `user.email`. You can leave it out if they are already set. If a commit-msg hook that is not ACC Studio's is present, it is not replaced without `--force`.
- On every turn the server passes the model process `AGENT_CHAT_AGENT` (claude, codex, antigravity), `AGENT_CHAT_MODEL` (that turn's model), `AGENT_CHAT_COMMIT_AUTHOR` (`owner` or `model`), `AGENT_CHAT_COMMIT_OWNER` (⚙ Commit owner) and `AGENT_CHAT_COMMIT_CREDIT` (`0` if model credit is off).
- **Keeping the order:** inside a window turn, the hook blocks a commit made in a different order from the one you chose and shows a command you can use right away. Under **User** it blocks commits authored with a model address (`--author`, `-c user.name/user.email`) and tells you to redo it without that option (`--reset-author` for `--amend`). Under **Model** it blocks commits not authored by that turn's model and tells you to redo it like `git commit --author "Claude Opus 5.5 <noreply@anthropic.com>"`. Merge commits and commits that finish a cherry-pick or revert in progress are not blocked. When the owner is unknown (no ⚙ value and no repository account), the **User** order is not checked.
- After that, it adds the owner line if the owner is not the author, and the model line if the model is not the author and credit is on.
- The order check above is the only thing it blocks. If `node` is missing or an error occurs, the commit goes through. `git commit --no-verify` skips the hook.
- Commits made outside this window (each company's own app and so on) are not checked for order, and only the owner line is added because there is no model value. Claude Code adds its own `Co-Authored-By: Claude …` line by default.

### 7.7 Push target and the private check

- Repository: the GitHub repository set at registration. If there is none, a name `agent-<folder name>-<first 8 of id>` is made and saved in the registration.
- If the GitHub CLI (`gh`) is installed and signed in:
  - If the repository does not exist, it is created as **private**.
  - If the repository is **public**, the push stops with **Auto-push blocked: the target GitHub repository is public…** unless that project allows **Push to public repositories too** (blocked by default).
  - If allowed, it pushes to the public repository too, but runs the public push check of section 7.8 first. A newly created repository is always private, whether or not this is allowed.
- A repository registered as a `https://github.com/<owner>/<name>` address is turned into `<owner>/<name>` and checked the same way.
- Without `gh`, the public or private state is not checked and it pushes straight to `https://github.com/<repository>.git`. The private guarantee and the public repository check of section 7.8 work only when `gh` is present.
- It always pushes to the remote `main` branch (`HEAD:refs/heads/main`). Even if you use another branch locally, the remote `main` is the target.
- When the push succeeds, `gh` adds the `agent-managed` topic to the repository and puts it in the GitHub list `AI-Agents`. Change the names with `AGENTCHAT_GH_TOPIC` and `AGENTCHAT_GH_LIST`. The **GitHub list for agents** box in `/cluster` can create the list or apply it to existing repositories; both buttons show a confirmation dialog.

### 7.8 Secret check before pushing

- Before pushing, it checks the file contents and commit messages of **all history** reachable from the commits to push. A file that is deleted now is still caught if it remains in the history.
- What it looks for: private key headers, AWS access keys, GitHub tokens, OpenAI and Anthropic style keys, Google API keys, Slack and Stripe tokens, and secret variable assignments such as `API_KEY=…` and `PASSWORD=…` (values that look like examples are skipped).
- If anything is caught, it stops with `푸시 차단: Git 커밋 히스토리에서 비밀값 의심 항목이 발견되었습니다 — …` ("push blocked: suspected secrets found in the Git commit history"). **The local commit has already been made and stays.** Removing the caught value from the history is up to you.
- A shallow clone stops with `전체 커밋 이력이 필요합니다.` ("the full commit history is needed").
- **Extra check when sending to a public repository:** it reads every commit that this push would make public.
  - For each commit it looks at added lines, the commit message, and the author and committer. Content added and removed again between two pushes is also made public, so it is caught.
  - What is new is decided by asking the target repository directly. If the target does not have that branch (a new public repository), the whole history is read.
  - If anything is caught, it stops with **Push blocked: what would go to the public repository looks like personal information — type "value" @ file (commit)…**, and the local commit stays.
  - The rules are in `src/studio/vcs/public-scan.js`, and `node scripts/privacy-check.js` checks the current files with the same rules.
- What the public repository check looks for:
  - E-mail addresses. Skipped: the models' co-author addresses (`noreply@anthropic.com`, `codex@openai.com`, `gemini@google.com`), service addresses such as `noreply@…` and `git@…`, GitHub's `users.noreply.github.com`, `localhost` and `local`, and example domains such as `example.com/org/net` and `.example`, `.invalid`, `.test`.
  - User folder paths: the `drive:\Users\<name>` form (also with slashes or doubled backslashes), and Git Bash's `/c/Users/<name>`. Skipped: account names that do not point to a person, such as `USER`, `Public`, `Default` and `Administrator`, and placeholders such as `%USERNAME%`. Other folder names are not treated as personal information.
  - IP addresses: private networks (10.x, 172.16–31.x, 192.168.x), Tailscale and CGNAT (100.64–127.x), public IPv4, global and private IPv6. Skipped: loopback, `0.0.0.0`, netmasks, link-local, documentation ranges (RFC 5737, `2001:db8::`), public DNS (`1.1.1.1`, `8.8.8.8` and so on) and browser version strings (`Chrome/131.0.0.0`).
  - DDNS and remote access addresses: addresses under the DDNS domains of Synology, QNAP, ipTIME, ASUS, TP-Link, DuckDNS, No-IP and others (like `<name>.synology.me`), Tailscale's `ts.net`, and ngrok and Cloudflare temporary tunnel domains (the list is `DDNS_SUFFIXES` in `public-scan.js`). Placeholder names such as `example` are skipped.
  - The project's public forbidden words (case-insensitive). Write things a pattern cannot know in the forbidden words box in `/cluster`, separated by commas. For example: your home domain name, your mail ID, your PC name.

<p align="center">
  <img src="../images/en/light/cluster-project-autopush-blocked.png" alt="An auto-push blocked by the public push check: two forbidden words caught after Last auto-push: failed (light)"><br>
  <img src="../images/en/dark/cluster-project-autopush-blocked.png" alt="An auto-push blocked by the public push check: two forbidden words caught after Last auto-push: failed (dark)">
</p>

*A project row in `/cluster`. After **Last auto-push: failed · time · Push blocked: …** come up to 5 caught items (type "value" @ file (commit)). Here two forbidden words were caught.*

### 7.9 Checking the result

- Every push attempt leaves its result (pushed, failed or skipped, remote, commit, error) in the database.
- On screen, the project row in `/cluster` shows **Last auto-push: pushed · failed · nothing to push** with the time and the reason for a failure.
- On this PC, opening `http://127.0.0.1:<port>/api/work-versions/autopush/status` shows the folders with auto-push on and the last 30 attempts as JSON.

## 8. Korean folder names and Claude memory folders

- Claude Code makes the memory folder name by turning every character of the working folder path that is not a Latin letter or digit into `-`. So two folders with Korean names of the same length under the same parent folder end up using the same memory folder, and their memories mix.
- The projects panel finds folders of different projects that collide like this and warns at the top: **⚠ Claude memory folders overlap: path (project) · path (project). These folders share one memory folder (…). Adding Latin letters or digits to one of the folder names separates them.**
- **Create a new folder** in section 4 avoids this problem by adding `-<project ID>` when the name has no Latin letters or digits.
- There is no feature that splits memory files that have already mixed.

<p align="center">
  <img src="../images/en/light/chat-panel-projects-clash.png" alt="The ⚠ Claude memory folders overlap warning at the top of the projects panel (demo folders) (light)" width="49%">
  <img src="../images/en/dark/chat-panel-projects-clash.png" alt="The ⚠ Claude memory folders overlap warning at the top of the projects panel (demo folders) (dark)" width="49%">
</p>

## 9. The one-time record correction on first start

When the server starts, it does the following only once per state folder.

1. **Registry seed (`projects-seed-v1`)**: if `projects.local.json` is in the program folder, the project list in it is put into the registry (section 10). Without the file there is nothing to add. It runs only once and does not bring back items you deleted.
2. **Record correction (`records-v1`)**: conversation assignment is done first, before the first request is answered, and the rest runs in the background.
   - Conversation assignment: sets a project for conversations that have none yet. Conversations listed in `userAssign` and `nameAssign` of `projects.local.json` are assigned as listed; any other conversation is set to a project when it has 2 or more file edit records and 60% or more of them belong to one project. Conversations that already have an assignment are left alone.
   - Fills in the project on past turn records and builds links between conversations from past file references.
   - For each `auto-push turn <8 characters>` commit in repositories with auto-push on (up to the last 300), it checks whether that turn really edited the files in the commit. The changed file lists of past work versions (up to the last 500) are checked the same way.
3. The result is written to `<data folder>/handoff/state/records-migration-report.md` (titled `지난 기록 정정 보고서 (records-v1)`, "past record correction report"). It contains a numeric summary, the list of conversation assignments, the corrected commits (for each file, the turn that really edited it, or `출처 불명` "origin unknown") and the work version corrections.

- **git history is not rewritten.** Corrections stay only in the database's correction table.
- Every write only adds, so if it is cut off in the middle it runs again at the next start. The code makes sure this work does not block **Restart server**. The old README's "restart is refused while it runs" differs from the current code.
- The server window (console) prints `[기록 정정] …` ("record correction") lines and `지난 작업 기록 정정을 마쳤습니다: <report path>` ("finished correcting past work records").

## 10. What a first-time user should know

- **The author's project list is not in the code.** A new installation starts with an empty project registry.
  - To add your own project groups and conversation assignments in advance, put `projects.local.json` in the program folder (the format is in the header comment of `src/projects/local-seed.js`). To use a file in another place, give its path in the environment variable `AGENTCHAT_PROJECTS_SEED`. git ignores this file through the `*.local.*` rule.
  - The seed step of section 9 runs only the first time for each state folder, so the file must be in place before you start the server with that state folder for the first time. Path rows go in even if the folders do not exist (paths containing `secrets` are skipped).
  - To delete a group you added, **Remove** all of its folder rows, then **Delete** it. For a project with child projects, delete the children first. Once deleted, it does not come back.
- The list of working folders that are never snapshotted automatically also contains two folder names under the desktop that match the author's setup ([version-control.md](version-control.md) section 2.2).
- Auto-push is off by default; turn it on per project in `/cluster` (section 7.1). Before turning it on, read section 7.7 (the private check with or without `gh`) and section 7.8.

## Related documents

- [version-control.md](version-control.md): work record, origin checks, branches
- [backup.md](backup.md): registered folders and automatic backup
- [agent-tools.md](agent-tools.md): `scope: "project"` and `op: "refs"` of `turn_context`, `work_branch`
- [cluster.md](cluster.md): the rest of the `/cluster` screen
- [mcp.md](mcp.md), [how-it-works.md](how-it-works.md): hooks and the model process environment
- [settings-env.md](settings-env.md): `WORK_SCOPE_BASELINES`, `AGENTCHAT_DISABLE_AUTO_PUSH`, `AGENTCHAT_GH_TOPIC`, `AGENTCHAT_GH_LIST`
- [screens.md](screens.md): a guide to all screens

## Source code

- `src/projects/project-registry.js` (projects, folders, conversation assignment, roles, applying the seed, memory folder collisions, map file)
- `src/projects/local-seed.js` (reading `projects.local.json`)
- `src/projects/records-migration.js` (running the seed, record correction, report)
- `hooks/handoff-project.js` (the hooks' project scope)
- `src/versions/work-versions.js` (registration, size check, baseline scope, origin checks, unknown-origin shared commit, commit message)
- `src/studio/vcs/studio-catalog.js` (auto-push, commit scope, private check, secret check, topic and list, default repository name)
- `src/studio/vcs/public-scan.js` (public push check rules)
- `src/studio/vcs/coauthors.js` (repository owner, author and co-authors, model names, body of the commit-msg hook), `scripts/install-git-hooks.js` (hook installation)
- `src/studio/ops/studio-gate.js` (secret patterns)
- `src/server/live-view.js` (the `/api/projects`, `/api/conv-project`, `/api/project-folder`, `/api/work-versions/projects` and `/api/work-versions/autopush/status` routes, deciding a turn's project, writing the map, starting the record correction)
- `web/chat.html` (projects panel, conversation menu, new conversation folder row), `web/versions.html` (register button), `web/cluster.html`, `web/cluster-ui.js`
- [design/records-by-conversation.md](design/records-by-conversation.md), section 1 3-1) of the old `README.md`
