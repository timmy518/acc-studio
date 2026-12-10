# Side pane

**English** | [한국어](../ko/side-pane.md)

> As of 2026-12-10 · v1.4.0

The side pane is a panel on the right of the chat window. It opens the files a model's answer mentions, or the files a turn changed, as tabs, without leaving the conversation. This document covers how to open the pane, what a file tab can do, which files it can open, the limits on other devices, and the width and phone layout. The rest of the chat window is in the [screen guide](screens.md) and the [feature list](features.md).

## Contents

- [What it is](#what-it-is)
- [Opening it](#opening-it)
- [File tabs](#file-tabs)
  - [The text view](#the-text-view)
  - [Markdown preview](#markdown-preview)
  - [Pictures and other files](#pictures-and-other-files)
  - [A turn's change](#a-turns-change)
  - [The buttons at the top of a tab](#the-buttons-at-the-top-of-a-tab)
- [The Files menu and the empty pane](#the-files-menu-and-the-empty-pane)
- [Which files open and which never do](#which-files-open-and-which-never-do)
- [On another device](#on-another-device)
- [Width, wide view, phone](#width-wide-view-phone)
- [Related documents](#related-documents)
- [Source code](#source-code)

## What it is

<p align="center">
  <img src="../images/en/dark/side-pane-file.png" alt="The side pane: its title row with Files ▾, ⤢ and Close, the tab row, and cart.js with line numbers and highlighting" width="100%">
</p>

- It is one panel of the drawer on the right (where panels such as ⚙ Settings and 📊 Usage open). Its title row holds **Side pane**, **Files ▾**, ⤢ (wide view) and **Close**; below it are the tab row and then the content of the picked tab.
- The tab kind there is now is **File** (📄). One file is one tab. Opening a file that already has a tab goes to that tab instead of making a new one.
- A tab shows 📄, the file name and ×. Hover over a tab to see the full path. Close a tab with × or the middle mouse button. When the tabs do not fit, scroll the mouse wheel over the tab row to move sideways.
- Like the other drawer panels, only one is shown at a time. Open ⚙ Settings while the side pane is open and the side pane is hidden; open the side pane again and its tabs are still there. Closing the pane with **Close** keeps the tabs too.
- It only reads files. The pane does not edit or delete them.

## Opening it

| What you do | What happens |
|---|---|
| Click a file link in an answer | The file opens in a new tab (or its existing tab). If the link has a line number, the pane goes to that line and marks it (the whole range, for a range). |
| Click a file name under **📝 Changed files: …** on an answer card | The change that turn made to the file opens in the **Change** view ([A turn's change](#a-turns-change)). |
| **Tools ▾** → **📄 Side pane** | Opens the pane. With no tab open, the [empty pane](#the-files-menu-and-the-empty-pane) shows. |

- **File links**: links shown with a dotted underline in an answer. A model that points at a file with a Markdown link such as `[cart.js](src/cart.js#L42)` makes one. `http` and `https` addresses are not file links; they open in a new browser tab. Text that is not a link, such as a path in backticks (`src/cart.js`), does not open.
- **How a line number is written**: `cart.js:42`, `cart.js:42-50`, `cart.js#L42`, `cart.js#L42-L50`. A `file:///W:/shop-cart/cart.js` address works too.
- **Relative paths** are looked up from the selected conversation's working folder. Links inside a Markdown preview are looked up from that file's folder.

## File tabs

At the top of a tab are the file's path (the folder dimmed, the file name in bold) and the [button row](#the-buttons-at-the-top-of-a-tab); below them come notes and the content. The view it opens in:

- **Change** when opened from **📝 Changed files** or **Files this conversation worked on**.
- **Preview** for a Markdown file (`.md`, `.markdown`, `.mdx`) opened without a line number.
- **Raw** otherwise.

When a file can be shown more than one way, the left of the button row holds whichever of **Change** · **Raw** · **Preview** apply, to switch between them. For a file that is not text, such as a picture, **Current file** takes the place of **Raw**.

### The text view

- Every line has its number on the left. Long lines are not wrapped; they scroll sideways. **Wrap** folds them at the pane's width, and pressing it again unfolds them (this browser remembers it).
- Languages it knows get comments, strings, numbers and keywords in colour: JavaScript, TypeScript and JSON, Python, PowerShell, shell scripts, CSS, HTML, XML and SVG, Markdown, the C family (C, C++, C#, Java, Kotlin, Go, Rust, Swift, PHP), and settings files (YAML, TOML, INI and similar). Other files are shown without colour.
- Opened with a line number, the view scrolls that line to about a third of the way down and marks it (or the range).
- Big files get a note:
  - over 2 MB, only the first 2 MB are read: **A big file: showing the first 2.0 MB (of …).**
  - over 256 KB: **A big file: shown without highlighting.**
  - over 50,000 lines, only the first 50,000 are shown.
- The text encoding is read as UTF-8 first; UTF-16 (with a BOM) and the old Korean Windows encoding (EUC-KR) are read too. Anything other than UTF-8 is named in a note, such as **Text encoding: EUC-KR**.

### Markdown preview

<p align="center">
  <img src="../images/en/dark/side-pane-preview.png" alt="README.md previewed in the side pane: headings, lists and a code block drawn, with the Change, Raw and Preview buttons" width="100%">
</p>

- Markdown is drawn the same way as the answers in the conversation (headings, lists, tables, code blocks, links).
- **Raw** switches to the text with line numbers.
- Click a file link inside the preview and that file opens in a new tab of the side pane. Relative paths are taken from this Markdown file's folder.
- A file over 512 KB says **Too big for the preview: showing the text.** and shows the text.

### Pictures and other files

- **Pictures** (`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.svg`): shown to fit the pane, with a note giving the type, size and width×height in pixels (for example `image/png · 48.0 KB · 1366×860`). A picture over 10 MB is not shown. An SVG is drawn only as a picture; scripts inside it do not run.
- **Files that are not text** (programs, archives and so on): the content is not shown, only the size and extension, as in **Not a text file, so its content is not shown. Size … · type ZIP**.

### A turn's change

<p align="center">
  <img src="../images/en/dark/side-pane-diff.png" alt="The Change view of the side pane: the lines a turn removed from and added to cart.js, and Open large in the work record ↗ below" width="100%">
</p>

- It opens when you click a file name under **📝 Changed files: …** on an answer card. It shows the change that turn made to the file the same way the work record screen compares code: removed lines on a red background with `-`, added lines on a green background with `+`.
- A file the turn created shows **A new file.** and its content. With nothing to show, it says **No change to show.**
- When the turn has a work record version, **Open large in the work record ↗** appears at the bottom. It goes to that version on the work record screen (`/versions`), where the side-by-side view, branching and the rest are ([Work record](version-control.md)).
- **Raw** shows the file as it is on disk now; **Change** goes back to the change.
- Changes are recorded only for turns sent from this window. A turn sent from a terminal or a desktop app has no **📝 Changed files** row.

### The buttons at the top of a tab

| Button | What it does |
|---|---|
| **Change** · **Raw** (or **Current file**) · **Preview** | Switch the view. Shown only when there is more than one view. |
| **Wrap** | Folds or unfolds long lines of the text. Shown only in the text view. |
| **Copy** | Copies the file's content. Shown only for a text file and not in the **Change** view. For a big file of which only the first part was read, it copies that part and says so. |
| **Copy path** | Copies the file's full path. |
| ⟳ | Reads the file again, keeping the scroll position. Use it to see a file after a model changed it. |

## The Files menu and the empty pane

**Files ▾** in the title row opens a menu.

- **Files this conversation worked on**: the files the selected conversation's turns changed (40, newest first). Each shows its name and folder; a deleted file is marked **· deleted**. Click one to open it in the **Change** view. With no conversation selected it says **Pick a conversation first**.
- **Reopen a closed tab**: reopens a recently closed tab (up to 5). Shown only when a tab was closed.
- **Close all tabs**: closes every open tab. Shown only when tabs are open.

With no tab open, the pane shows its empty view:

- A note at the top: **Click a file link in an answer or a file under 「📝 Changed files」 to open it here as a tab. Tabs stay when you open another panel and come back.**
- **Files this conversation worked on**: the same list as the menu, up to 200. It is built from the records of turns sent from this window, so without such turns it says **This conversation's turn records have no files (only turns sent from this window are recorded).**
- **Open by path**: type a file path in the box and press **Open** (or Enter). An absolute path works, and so does a path relative to the working folder. A line number such as `cart.js:42` works too.

## Which files open and which never do

Before opening a file the server judges its real path (links, `..`, letter case and short 8.3 names all resolved). There is no listing of the files in a folder.

**Files that open**

- Files in the conversation's working folders (the folders its turns ran in).
- Files in a registered project folder ([Project registration and auto-push](projects.md)).
- Files the conversation's turn records name (the changed-files record and the work record's changed files), even outside those folders.

Any other file does not open, with the note **Only files in this conversation's working folders or a registered project folder, or files its turn records name, can be opened.**

**Files that never open**

- The sign-in password folder (`<program folder>\access` by default, or the folder set with `LIVE_VIEW_TOKEN_DIR`).
- The server's state folder (`state`, with the sign-in records and secrets), the secret vault and its master key.

These are refused with **This file cannot be opened (the server's password or state folder).** even inside a project folder or named in a turn record.

**Files that open after a confirmation**

A file whose name suggests it may hold secrets (`.env`, key and certificate files, token, credential and password files and so on; the same rule the work record uses for files whose content it does not save) does not open at once. A window opened on this PC shows **This file may hold secrets. It opens after you confirm.** and a **Confirm and open** button. Press it, answer the question that follows with **Open**, and the content shows. The confirmation applies to that tab only.

## On another device

Another device that signed in with the password (a phone, for example) can open the side pane and view files in the same range. Two things differ:

- A file whose name suggests secrets is refused with no confirm button: **A file that may hold secrets can be viewed only in a window opened on this PC.**
- Requests sent by a page of another site are refused. Only the chat window page can open files.

How to connect from another device is in [Access from outside](remote-access.md), and what counts as this PC is in [Login, remote access and secret vault](security.md).

## Width, wide view, phone

- **A wide window (1,181 px or more)**: the side pane becomes a column on the right, and the conversation area narrows to make room. Its first width is 34% of the window (400 to 560 px).
- **Changing the width**: drag the pane's left border. It goes down to 320 px and up to the point that leaves the conversation list (300 px) and 360 px of conversation area. Double-click the border for the first width again. This browser remembers the width.
- **A narrow window (1,180 px or less)**: like the other drawer panels it opens from the right over the conversation (540 px at first).
- **⤢ Wide view**: the pane covers the whole conversation area. The conversation list stays in sight (at 900 px or less the pane covers the screen to its left edge). The button turns into ⤡; press it to go back to the normal width. This browser remembers this choice too.
- **Phone (640 px or less)**: the pane covers the whole screen. There is no border to drag and no ⤢, and **Close**, the tabs and the buttons get bigger for fingers.

<p align="center">
  <img src="../images/en/dark/side-pane-mobile.png" alt="The side pane at phone width: a file tab covering the whole screen" width="100%">
</p>

## Related documents

- [Screens](screens.md)
- [Features and how to use them](features.md)
- [Work record (built-in version control)](version-control.md)
- [Project registration and auto-push](projects.md)
- [Login, remote access and secret vault](security.md)

## Source code

- `web/side-pane.js`: the pane and its tabs (`SidePane.open`, `register`, the empty pane `paintEmpty`, the **Files ▾** menu `fillMenu`, width `setWidth`, `dragStart`, wide view `setWide`), the file tab (`fileTab`: text `renderSource`, highlighting `highlight`, preview, pictures `renderImage`, change `renderDiff`), links in answers (`parseRef`). Its head comment explains how another tab kind is added (`SidePane.register`).
- `web/side-pane.css`: width and layout (1180, 900 and 640 px, wide view `sp-wide`)
- `src/server/file-view.js`: `GET /api/file`, `GET /api/file/raw` (pictures). What may be opened, the folders never opened, secret names, size limits (text 2 MB, pictures 10 MB)
- `web/chat.html`: **📄 Side pane** in **Tools ▾** (`sidePaneBtn`), the file names under **📝 Changed files** (`a[data-diff]`)
