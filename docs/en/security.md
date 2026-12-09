# Sign-in, outside access and the secret vault

**English** | [한국어](../ko/security.md)

> As of 2026-12-09 · v1.1.0

A window opened on this PC opens without signing in; other devices must sign in with a password. This document covers the sign-in cookie and the failure lock, the two password methods and how to change the password, what `--lan` and `--proxy` mean and what to watch out for, the secret vault that holds operational secrets, and the files you must not commit along with the check to run before pushing.

## Contents

- [Who opens it without signing in](#who-opens-it-without-signing-in)
- [Sign-in cookie](#sign-in-cookie)
- [Failure lock](#failure-lock)
- [Managing signed-in devices (🔑 Access)](#managing-signed-in-devices--access)
- [Two password methods](#two-password-methods)
- [Password file method](#password-file-method)
- [Hash method and single-use recovery codes](#hash-method-and-single-use-recovery-codes)
- [Vault commands (deploy/vault-cli.js)](#vault-commands-deployvault-clijs)
- [--lan and --proxy](#--lan-and---proxy)
- [Request forgery protection](#request-forgery-protection)
- [Secret vault](#secret-vault)
- [Model turns running on the same PC](#model-turns-running-on-the-same-pc)
- [Files you must not commit](#files-you-must-not-commit)
- [Check before pushing](#check-before-pushing)
- [Where the screen text differs from reality](#where-the-screen-text-differs-from-reality)
- [Related documents](#related-documents)
- [Source code](#source-code)

## Who opens it without signing in

- **A browser on this PC:** requests from `127.0.0.1` or `::1` pass without signing in. However, if the server runs with `--proxy` and the request carries a forwarding header (one of `X-Forwarded-For`, `CF-Connecting-IP`, `X-Real-IP`), it is treated as another device even if it came from this PC. This blocks requests that came through a reverse proxy or tunnel on the same PC.
- **Other devices:** need a sign-in cookie. Without one, the screen address (`/`) redirects to the sign-in screen (`/login`), and the API returns 401.
- If the server listens only on `127.0.0.1` without `--lan`, other devices cannot connect at all.

<p align="center">
  <img src="../images/en/light/login.png" alt="Sign-in screen for the password file method (light)" width="49%">
  <img src="../images/en/dark/login.png" alt="Sign-in screen for the password file method (dark)" width="49%">
</p>

<p align="center">
  <img src="../images/en/light/login-hash.png" alt="Sign-in screen for the hash method: it adds Forgot the password? Reset it with a recovery code (light)" width="49%">
  <img src="../images/en/dark/login-hash.png" alt="Sign-in screen for the hash method: it adds Forgot the password? Reset it with a recovery code (dark)" width="49%">
</p>

## Sign-in cookie

| Item | Value |
|---|---|
| Name | `agentchat` |
| Value | A random session ID (24 bytes) made fresh at every sign-in. The password itself is never put in the cookie |
| Attributes | `HttpOnly`, `SameSite=Lax`, `Path=/` |
| `Secure` | Only when the server runs with `--proxy` and the proxy added `X-Forwarded-Proto: https` |
| Lifetime | 30 days from sign-in. It is not extended while in use |
| Stored in | `webchat-logins.json` in the server state folder (creation time, client address, first 120 characters of the browser info, last use time) |

- The last use time is rewritten at most once every 10 minutes.
- With the password file method and no `--proxy`, a cookie whose value equals the password also passes, to stay compatible with the old method.
- The sign-in session file is not included in automatic backup ([backup.md](backup.md)).

## Failure lock

- **10 failures from the same address within 15 minutes** lock that address for **15 minutes**. The "5 times" in the old README is wrong.
- While locked, sign-in requests are refused with 429, and the screen shows **Too many attempts. Try again in 15 minutes, or recover or reset the password.**
- With the hash method, failed recovery code entries count toward the same total.
- Signing in with the right password clears that address's failure count.
- The lock record lives only in server memory. Restarting the server clears it. With the hash method, a change to the password file (`login-auth.json`) also lifts every lock.
- The "address" is usually the IP of the connecting device. With `--proxy`, the value of the forwarding header is used ([--lan and --proxy](#--lan-and---proxy)).
- The server console prints `로그인 실패 N회: <address>` ("sign-in failure N times") and, when it locks, `→ 15분 잠금` ("15-minute lock").

## Managing signed-in devices (🔑 Access)

Open **Tools ▾** → **🔑 Access**. When this menu is shown, and what it contains, depends on the password method.

| | Password file method | Hash method |
|---|---|---|
| Where the menu is shown | In the window on this PC, only when the server runs with `--lan` or `--proxy` | On this PC and on other signed-in devices |
| What it shows | The current password and **Copy**, the number of signed-in devices, the password file path, the addresses on the same network | Authentication method, number of signed-in devices, whether a recovery code is registered |
| Signing out every other device | **Make a new password (signs out every device)** | **Sign out all other devices** (the current device stays signed in) |
| Changing the password | Edit the first line of the password file | **Change password** |
| Other | **Restart server** ([operations.md](operations.md#restart-server)) | **Issue recovery code** |

- There is no per-device list to view and cut off one by one. Only the **number** of signed-in devices is shown, and they are cut off all at once.
- On another device, **⎋ Sign out** near the bottom of **Tools ▾** signs out only that device. The window on this PC does not have this button.

<p align="center">
  <img src="../images/en/light/chat-panel-access-hash.png" alt="The 🔑 Access panel for the hash method: number of signed-in devices, Sign out all other devices, change password, issue recovery code (light)" width="49%">
  <img src="../images/en/dark/chat-panel-access-hash.png" alt="The 🔑 Access panel for the hash method: number of signed-in devices, Sign out all other devices, change password, issue recovery code (dark)" width="49%">
</p>

## Two password methods

| | Password file method (default) | Hash method |
|---|---|---|
| Storage | The plain password on the first line of a file | Only a scrypt one-way hash, in `login-auth.json` |
| When it is on | When the conditions on the right do not apply | When the environment variable `LIVE_VIEW_AUTH_MODE=hash` is set at server start, or `login-auth.json` in the state folder has a password |
| Seeing the password | **🔑 Access** in the window on this PC | Not possible |
| If you forget it | Open the file on this PC | A recovery code, or the vault command on this PC or the server |
| The author's setup | Uses this method | Does not use it |

The method is decided **once, when the server starts**. If you create `login-auth.json` while the server is running with the password file method, it switches to the hash method only after a restart. `npm run start:pc` turns on `LIVE_VIEW_AUTH_MODE=hash` before starting the server if the state folder has a hashed password.

## Password file method

- **Location:** `<access password folder>\비밀번호.txt` (the password file). The folder defaults to `<program folder>\접속용 비밀번호\` (the access password folder) and can be changed with the environment variable `LIVE_VIEW_TOKEN_DIR` (`npm run start:pc` uses `<data>\access\`, `npm run lab` uses `lab-data\access\`). An explanation file, `읽어주세요.txt` ("read me"), is created in the same folder.
- **At first:** when the server starts for the first time and the file does not exist, it creates and writes a random password (12 characters). A password at the old location (`webchat-token.txt` in the state folder) is moved over and the old file deleted.
- **Changing it:**
  - Edit the first line of the file to any text you like and save. The server notices the change on the next request, uses the new password, and signs out every other device. No restart is needed.
  - In the window on this PC, **🔑 Access** → **Make a new password (signs out every device)** changes it to a random password (16 characters) and signs out every device.
- **If you forget it:** open the file on this PC, or look in **🔑 Access**.
- You can also give the password with the environment variable `LIVE_VIEW_TOKEN` (the detailed order of precedence is in [settings-env.md](settings-env.md)).
- Because the plain password is in a file, any person or program that can read files on this PC knows the password.

## Hash method and single-use recovery codes

### How it is stored

- The password is stored only as a scrypt hash (N=16384, r=8, p=1, 32 bytes, random 16-byte salt). The plain password is never kept in files, logs or API responses.
- The password must be 6 to 256 characters after trimming leading and trailing spaces.
- A recovery code is 16 characters in the form `XXXX-XXXX-XXXX-XXXX` (from 32 characters, leaving out the easily confused 0, O, 1 and I). It too is stored only as a hash and is shown **only once**, when issued.

### First setup

The hash method has no place on screen to set the first password. Set it with the vault command.

```bash
node deploy/vault-cli.js set-password --state "<state folder>"
```

- `<state folder>` is the server's state folder: `<program folder>\handoff\state` with `npm start`, `%LOCALAPPDATA%\agentchat-vcs-local\handoff\state` with `npm run start:pc`.
- It asks for the new password twice (shown as `*` on screen) and, if there is no recovery code yet, creates one and shows it once.
- A server already running with the hash method notices the file changed, uses the new password without a restart, signs out every device and lifts the locks. A server that was running with the password file method needs a restart to switch to the hash method.

### Changing it

- In **🔑 Access** → **Change password**, enter the current password and the new password (6 characters or more, twice) and click **Change**. The current device stays signed in and every other device is signed out.
- Under **Emergency recovery code for outside access (single use)**, enter the current password and click **Issue recovery code** (or **Issue a new recovery code (the old one stops working)** if one exists). The new code is shown once and the previous code can no longer be used.

### If you forget it

1. **If you have a recovery code:** on the sign-in screen, click **Forgot the password? Reset it with a recovery code** and enter the recovery code and a new password. On success the password changes, every other device is signed out, the current device is signed in, and a **new recovery code** is shown once. A used code cannot be used again.
2. **If you have no recovery code either:** run the vault command `set-password` on the PC (or container) where the server runs. The window on this PC opens without signing in, so if you are at this PC you can simply set a new one with `set-password`.

## Vault commands (deploy/vault-cli.js)

The actual path is `<program folder>\deploy\vault-cli.js`. Inside the NAS Docker container it is `/app/deploy/vault-cli.js`.

```bash
node deploy/vault-cli.js <command> [item name] [--state <state folder>] [--master-key <key file>]
```

- Without `--state`, it uses the environment variable `AGENTS_STATE_DIR`, or if that is not set either, `/data/handoff/state` (the value for the container). On a PC, always give `--state`.
- `--master-key` points directly to the vault master key file (the same as the environment variable `AGENTCHAT_MASTER_KEY_FILE`).
- It never prints a secret's plain value, any part of it, or its length. The one exception is a newly created recovery code, shown once.

| Command | What it does |
|---|---|
| `status` | Vault status (whether there is a master key, key ID, stored item names, vault and key paths) and sign-in hash status |
| `auth-status` | Sign-in hash status only |
| `set-password` | Stores the sign-in password as a hash. Issues a recovery code if there is none; with `--new-recovery`, issues a new one even if one exists. With `--stdin` or non-terminal input, it uses the first line of standard input; if the environment variable `VAULT_NEW_PASSWORD` is set, it uses that value. With `--json`, the output is JSON |
| `reset-recovery` | Issues a new recovery code (the old one is discarded). A password must exist first |
| `init-key` | Creates the master key if there is none |
| `set <name> --value <value>` | Stores a secret in the vault (the value can also come from the environment variable `VAULT_SECRET_VALUE`). Refuses `live_view.token` |
| `delete <name>` | Deletes a vault item |
| `ensure-nas-tokens` | Creates a cluster token if there is none, and sets a random sign-in password if there is none. The password set this way is **never shown anywhere**, so you must set it again with `set-password` right away |

## --lan and --proxy

| Argument | Equivalent environment variable | What it does |
|---|---|---|
| `--lan` | `LIVE_VIEW_HOST=0.0.0.0` (or `::`) | Listens on every address. Devices on the same network or VPN can connect, and signing in is required. The console and **🔑 Access** show this PC's network addresses |
| `--proxy` | `LIVE_VIEW_PROXY=1` | Assumes a reverse proxy or tunnel in front. Requests with forwarding headers need signing in even if they came from this PC, the client address is read from the forwarding headers, and the cookie gets `Secure` when forwarded over HTTPS |

Without `--lan`, giving a specific address in `LIVE_VIEW_HOST` makes the server listen only on that address. The defaults for each way of running are in [getting-started.md](getting-started.md#four-ways-to-run). `npm run start:pc` always starts with `--lan --proxy`.

### Cautions when turning on --proxy

When `--proxy` is on, the server reads the client address **from request headers**, in the order `CF-Connecting-IP`, the first value of `X-Forwarded-For`, then `X-Real-IP`. The sender can write those headers however it likes.

- With a proxy in front, the proxy fills these headers, so there is little problem (whether the proxy overwrites incoming headers depends on the proxy's settings; not confirmed).
- **If you turn on `--proxy` without a proxy in front**, a device on the same network can change the `X-Forwarded-For` value on every request to pose as a different address each time. The failure lock counts per address, so this way it can avoid the 10-failure lock and keep trying passwords.
- So turn on `--proxy` only when there is a proxy or tunnel in front. If you only use the same network or a VPN, use only `--lan`.
- Conversely, if you use a proxy running on the same PC and leave out `--proxy`, every outside request that came through the proxy looks as if it came from `127.0.0.1` and passes without signing in. If you run a proxy or tunnel on the same PC, always turn on `--proxy`.

## Request forgery protection

- On every request, if there is an `Origin` header, it must equal `http://<Host>` or `https://<Host>`. Otherwise the answer is 403 `forbidden`.
- POST requests that change state must carry the `X-Agent-Chat: 1` header. The screens send this header.
- Responses carry `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`.
- Some actions, such as **Restart server**, making a new password, and the APIs of the automatic backup and vault screen, accept only requests from this PC.

## Secret vault

A store used so that operational secrets are not left in plain text in files.

### What it holds

| Item name | Content | Where it is entered |
|---|---|---|
| `backup.passphrase` | Backup file passphrase | The **Automatic backup · secret vault** screen ([backup.md](backup.md)) |
| `nas.password` | NAS account password | The same screen |
| `cluster.token` | Cluster token | NAS coordinator server and workers ([cluster.md](cluster.md)) |

The sign-in password does not go into the vault (the hash method uses `login-auth.json`, the file method the password file). A `live_view.token` left in the vault from earlier is deleted when a hashed password is set.

### How it is stored

- Each item is encrypted with AES-256-GCM, using a fresh random 12-byte nonce per item and `agentchat-vault:v1:<item name>` as additional authenticated data. If the name changes or the file is tampered with, it does not decrypt.
- The ciphertext is kept in `secrets.enc.json` in the state folder (change it with the environment variable `AGENTCHAT_VAULT_FILE`). The file also holds the master key's fingerprint (the first 16 characters of its SHA-256), so writing with a different key is refused.
- Item names are letters, digits, `.`, `_` and `-`, up to 80 characters.

### Master key

- A file with a 32-byte random key written in base64. It is created the first time a secret is stored.
- **Location:** where the environment variable `AGENTCHAT_MASTER_KEY_FILE` points if set; otherwise `agentchat-secrets\master.key` **one level above the state folder**.
  - `npm start`: `<program folder>\handoff\agentchat-secrets\master.key`. Outside the state folder, but inside the program folder.
  - `npm run start:pc`: `%LOCALAPPDATA%\agentchat-vcs-local\handoff\agentchat-secrets\master.key`.
  - NAS Docker: the `agentchat-secrets` folder outside the container is mounted read-only at `/run/secrets/agentchat/master.key`.
- On Windows, after creating it, `icacls` breaks inheritance and gives read and write only to the current user. On other operating systems the permission is `0600`. Storing still works if this fails.
- The state folder the vault uses is the work record's state folder (`WORK_VERSION_STATE_DIR`, or the conversation side's state folder if that is not set). If you split the two folders as in the author's setup, the sign-in files and the vault are in different places ([environment.md](environment.md#what-is-where)).
- **If you lose the key**, the vault items cannot be decrypted, and you must enter the backup passphrase and the rest again. The relation between encrypted backups and the vault key is in [backup.md](backup.md). The master key and the vault file are not included in automatic backup.

## Model turns running on the same PC

Model turns run on this PC, so they can call the server API through `127.0.0.1`, and those requests pass without signing in. This means a turn under the **Auto** permission could call the settings API with a command, or change the sign-in password with the vault command. What each permission blocks is in [permissions.md](permissions.md).

## Files you must not commit

What `.gitignore` covers:

| Category | Entries |
|---|---|
| Passwords, sessions, keys | `접속용 비밀번호/`, `비밀번호.txt`, `webchat-logins.json`, `webchat-token.txt`, `login-auth.json`, `cluster-token.txt`, `native-connections.json`, `credentials.json`, `auth.json`, `secrets.enc.json`, `agentchat-secrets/`, `master.key`, `*.pem`, `*.key`, `*.pfx`, `*.p12`, `*.crt`, `.env`, `.env.*` |
| Settings | `backup-settings.json`, `option-a.local.json`, `worker-models-cache.json`, `*.local.*`, `*.private.*`, `*-local.json` |
| Records and data | `handoff/`, `lab-data/`, `nas-data/`, `nas-deploy/data/`, `nas-deploy/.env`, `*.sqlite`, `*.sqlite-wal`, `*.sqlite-shm`, `*.db`, `*.log`, `*.bak*`, `*.agbackup`, `backups/`, `deploy/data/`, `deploy/backups/` |
| Personal operational files | `README.local.md`, `통합대화창 열기(외부망).cmd` |
| Other | `node_modules/`, `.DS_Store`, `Thumbs.db` |

**Backup folders:** the default backup location of `npm start`, `<program folder>\backups\`, is ignored as a whole by `backups/` in `.gitignore`. Not only the backup point files (`*.agbackup`) but also the chunk packs (`pack-*.agpack`, `pack-*.keys` and `store.json` under `agentchat-backup\store\`) are left out. The `deploy/data/` and `deploy/backups/` folders of the NAS Docker setup are ignored too. The chunk packs contain file contents from the work record DB, so if you moved the backup location somewhere else inside the program folder, check before using `git add -A` or `git add .`.

## Check before pushing

```bash
npm run check
```

`npm run check` runs `node scripts/privacy-check.js` first and, if it passes, runs the page check (`tests/page/page-test.js`). To run only the privacy check: `node scripts/privacy-check.js [folder]`.

What `privacy-check.js` does:

- It reads every file git could put in a commit (tracked files and new files not caught by `.gitignore`). Binary files and the script itself are skipped.
- It looks for the following.
  - Secrets (the 7 patterns inside `privacy-check.js`): private keys (PEM), AWS access keys, GitHub tokens, OpenAI and Anthropic keys (`sk-…`), Google API keys, Slack tokens, Tailscale keys. Stripe tokens are not part of this check.
  - Personal details and network addresses (the same rules as the public push check, `src/studio/vcs/public-scan.js`): e-mail addresses; Windows user folder paths containing a person's name (`<drive>:\Users\<name>`, and `/c/Users/<name>` in Git Bash; generic account names such as `USER`, `Public` and `Administrator` and placeholders such as `%USERNAME%` are left out); IPs (private-network, Tailscale/CGNAT and public IPv4, global and unique-local IPv6; documentation ranges and public DNS are left out); DDNS and remote-access addresses (Synology, QNAP, ipTIME, ASUS, DuckDNS, No-IP, `ts.net`, ngrok, Cloudflare quick tunnels and so on).
- Exceptions: the AI co-author addresses (`noreply@anthropic.com`, `codex@openai.com`, `gemini@google.com`), `@github.com` addresses, service addresses (addresses starting with `noreply@` or `git@`, `users.noreply.github.com`, `localhost` and `local`, example domains), and `@local` addresses and the set test dummy values inside `tests/`.
- If it finds anything, it prints `FAIL` with the kind, file and line, and exits with code 1. Otherwise `PASS`.

This check looks only for set patterns. It cannot find things like people's names, folder names below the user folder (such as a project folder containing a real name), or project names. What no pattern can know (a real name, a home domain and so on) can be blocked with the project's forbidden words when auto-pushing to a public repository ([projects.md](projects.md#78-secret-check-before-pushing)). Before publishing, have a person look once more.

## Where the screen text differs from reality

| Where | Screen text | Reality |
|---|---|---|
| Sign-in screen (hash method), **🔑 Access** panel (hash method) | If the recovery code is lost too: "If the recovery code is lost too, run `node /app/nas-deploy/vault-cli.js set-password` in a Synology DSM Container Manager terminal to reset it at once." | The file has moved to `deploy/vault-cli.js`. The path inside the container is `/app/deploy/vault-cli.js`; on a PC it is `node deploy/vault-cli.js set-password --state "<state folder>"`. This message also points only to the NAS container, even on a PC server |
| Sign-in screen (password file method) | Hint under the password field **The password is the first line of the password file in the server folder.** (the Korean screen says `비밀번호: MCP 폴더 → 접속용 비밀번호 → 비밀번호.txt 첫 줄`, where "MCP 폴더" is the name of the author's program folder) | The actual file is `<program folder>\접속용 비밀번호\비밀번호.txt` (or under `LIVE_VIEW_TOKEN_DIR`) |
| **Restart server** refusal message | "…Start the loop first with “통합대화창 자동실행.vbs” in Startup, then press again." | This file exists only on the author's PC and is not in the repository ([operations.md](operations.md#when-there-is-no-loop)) |
| Section 6 of the old README | 15-minute lock after 5 failures | 15-minute lock after 10 failures within 15 minutes |
| Section 6 of the old README | Vault command `node nas-deploy/vault-cli.js` | `node deploy/vault-cli.js` |
| Section 6 of the old README | The master key is "outside the project/state folder" | It is outside the state folder, but with `npm start` it is inside the program folder (`handoff\agentchat-secrets\`) |

## Related documents

- [getting-started.md](getting-started.md) — connecting from other devices
- [permissions.md](permissions.md) — permissions and approval cards, API access by turns on the same PC
- [backup.md](backup.md) — the backup passphrase and the vault key
- [cluster.md](cluster.md) — the cluster token
- [settings-env.md](settings-env.md) — `LIVE_VIEW_*` and `AGENTCHAT_*` environment variables
- [operations.md](operations.md) — **Restart server**, troubleshooting
- [environment.md](environment.md) — the author's outside access setup

## Source code

- `src/server/live-view.js` — the access password file (`loadToken`, `currentToken`, `rotateToken`), the hash method (`HASH_AUTH`, `syncAuthHash`), `isLoopback`, `clientIp` and `isHttps`, cookies and sign-in sessions (`LOGIN_TTL`, `loginOk`, `authed`), the failure lock (`loginAllowed`, `loginFailed`), the sign-in screen (`LOGIN_PAGE`), `/api/login`, `/api/logout`, `/api/auth/*`, `/api/token/rotate`, access information in `/api/meta`, `sameOrigin`, response headers
- `src/auth/login-auth.js` — scrypt hashing, recovery codes
- `src/auth/secret-vault.js` — the vault, master key location and permissions, secrets in the backup settings
- `deploy/vault-cli.js` — vault commands
- `deploy/Dockerfile`, `deploy/docker-compose.yml` — paths inside the container and the key location
- `bin/option-a.js` — the PC launcher's choice of the hash method
- `src/backup/backup-incremental.js` — backup folder structure
- `web/chat.html` — the **🔑 Access** panel, **⎋ Sign out**
- `.gitignore`, `scripts/privacy-check.js`, `src/studio/vcs/public-scan.js`
