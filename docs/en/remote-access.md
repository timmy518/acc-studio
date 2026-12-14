# Access from outside

**English** | [한국어](../ko/remote-access.md)

> As of 2026-12-11 · v1.6.1

By default the server opens only on this PC. To use it from a phone or another PC, pick one of the four routes below. ACC Studio does not include a connection program such as Tailscale. You download any program you need from the service's official site, install it yourself and use it with your own account. On every route, other devices sign in with the password.

In **Windows desktop 0.2.0 or later**, choose [Remote server](desktop.md) and enter the HTTPS address you set up, such as `https://studio.example.org:8443`. You can also paste a sign-in URL or chat link directly from your browser. Installing the app on a remote PC leaves the server’s network and access settings unchanged.

## Contents

- [Which route to pick](#which-route-to-pick)
- [What every route shares](#what-every-route-shares)
- [On the same network](#on-the-same-network)
- [With the Tailscale app](#with-the-tailscale-app)
- [With Tailscale Funnel](#with-tailscale-funnel)
- [Through a NAS reverse proxy](#through-a-nas-reverse-proxy)
- [Other tunnels and proxies](#other-tunnels-and-proxies)
- [Checks and troubleshooting](#checks-and-troubleshooting)
- [What this guide did not check](#what-this-guide-did-not-check)
- [Related documents](#related-documents)
- [Source code](#source-code)

## Which route to pick

| | Same network | Tailscale app | Tailscale Funnel | NAS reverse proxy |
|---|---|---|---|---|
| What the phone needs | The same Wi-Fi | The Tailscale app, signed in to the same account as the PC | Only a browser | Only a browser |
| What the PC needs | Nothing | The official Tailscale app | The official Tailscale app | Nothing |
| Router setup | None | None | None | Port forwarding (none if already done) |
| Who can reach the address | Devices on the same network | Only your own Tailscale devices | Anyone on the internet | Anyone on the internet |
| Starting the server | `npm start -- --lan` | `npm start -- --tunnel-port=47864` | `npm start -- --tunnel-port=47864` | `npm start -- --lan --proxy` |
| Good for | Use at home only | When you can install an app on the phone | When you want nothing installed on the phone | When you already have a NAS open over HTTPS from outside |

If this is your first time, the **Tailscale app** is recommended: the address is not open to the internet, which makes it the safest. If you cannot install an app on the phone, use **Funnel**. On the Funnel and NAS routes anyone on the internet can reach the sign-in screen, so the password is the only door.

## What every route shares

- **Password.** Another device enters the password once when it first opens the window and stays signed in for 30 days. On this PC's window you see and copy the password under **Tools ▾** → **Access** (password file method). The first password is 12 random characters. If you set your own, 12 characters or more are recommended. Details are in [security.md](security.md).
- **Requests that count as this PC.** This PC's window opens without a password and may do the things only this PC can do, such as **Always allow**, **Restart server**, seeing the password and the automatic backup settings. The server counts a request as this PC only when all of these hold:
  - it came from `127.0.0.1` or `::1`;
  - the address-bar name (`Host`) is `localhost`, `127.0.0.1` or `[::1]`;
  - it carries none of the forwarding headers proxies add (`X-Forwarded-For`, `Forwarded`, `X-Real-IP`, `Tailscale-Funnel-Request` and so on);
  - it did not arrive on the tunnel port.

  So a request that came through a tunnel running on the same PC is asked for the password even though it came from `127.0.0.1`.
- **Tunnel port (`--tunnel-port=<port>`).** The server listens once more on `127.0.0.1:<port>`. Every request that arrives on this port counts as another device, whatever it carries. Point a tunnel running on this PC (Tailscale, cloudflared and so on) at this port; this PC's browser keeps using the server port (47862 by default). Join the value with `=`. The environment variable `AGENTCHAT_TUNNEL_PORT` does the same.
- **Wrong-password limits.** 10 failures from one address within 15 minutes lock that address for 15 minutes. 30 failures from all addresses together within 15 minutes refuse every new sign-in from other devices for 15 minutes. Devices already signed in and this PC's window keep working.
- **The sign-in screen.** The hint under the password field gives the password file's place only in short, as in "`access\password.txt` in the program folder". Anyone on the internet may see this screen before signing in, so the PC's full path is not shown.
- **What other devices cannot do.** Besides the things only this PC can do, files in the side pane that may hold secrets (`.env`, key, token and password files and so on) do not open on another device; a window on this PC opens them after one confirmation. The server's state folder and password folder open on no device ([security.md](security.md#side-pane-file-view)).
- **The side pane's terminal and browser.** Other devices only watch terminal output and the browser's picture. Opening a terminal, typing, and driving the browser (going to an address, clicking, typing) are for windows opened on this PC, because typing into a terminal is running commands on this PC. To use them from a phone too, turn on **Allow terminal input from other devices** or **Allow driving the browser from other devices** under ⚙ Settings → **Side pane** in a window on this PC (off by default; each asks once). Then anyone who knows the password can do the same, so keep them on only while you need them ([Side pane](side-pane.md#on-another-device), [security.md](security.md#side-pane-terminal-and-browser)).

## On the same network

```powershell
npm start -- --lan
```

- Open `http://<PC's local address>:47862` in the phone's browser. The address appears in the server console and in **Access**.
- The server listens on every address, so anyone on the same network can reach the sign-in screen.
- There is no proxy in front, so do not turn on `--proxy`. With it on, a device on the same network could make up its address with `X-Forwarded-For`.

## With the Tailscale app

The PC and the phone join your own Tailscale network (tailnet), and Tailscale on the PC passes requests to the server. The address opens only on your tailnet's devices.

**Preparation**

1. Install the official Tailscale app on the PC and the phone ([tailscale.com/download](https://tailscale.com/download)) and sign in to the same account on both. You accept Tailscale's terms yourself.
2. In the Tailscale admin console ([login.tailscale.com/admin/machines](https://login.tailscale.com/admin/machines)), rename the PC to a name without your real name or company name. Once HTTPS certificates are on, the machine name and the tailnet name are written to the public certificate logs (CT logs).

**Running**

```powershell
npm start -- --tunnel-port=47864
tailscale serve --bg 47864
```

- If something is not switched on yet (HTTPS certificates and so on), `tailscale serve` shows an admin console link in the terminal. Open it, switch it on, then run the command again.
- With Tailscale on in the phone, open `https://<machine name>.<tailnet name>.ts.net` in its browser. `tailscale serve status` shows the exact address.
- A setting made with `--bg` stays after you close the terminal. Always start the ACC Studio server with `--tunnel-port=47864` too.
- To turn it off, run `tailscale serve reset`. This removes every Serve and Funnel setting of this PC.
- If you do not want certificates, open it with `tailscale serve --bg --http=80 47864` and open `http://<machine name>` on the phone. Tailscale encrypts connections inside the tailnet, but the browser marks the address as not secure.

## With Tailscale Funnel

Tailscale on the PC gets a public HTTPS address and passes outside requests to the server. The phone needs only a browser. This address is open to the whole internet.

**Good to know**

- Funnel is a beta feature of Tailscale and is off by default. The first run shows a link in the terminal that switches it on (it turns on MagicDNS, HTTPS certificates and the Funnel permission).
- Tailscale's free Personal plan is for personal, non-commercial use. If you use it for work, check Tailscale's plans.
- Funnel's bandwidth limits are not published.
- Do preparation steps 1 and 2 of "With the Tailscale app" above on the PC (no phone app needed).

**Running**

```powershell
npm start -- --tunnel-port=47864
tailscale funnel --bg 47864
```

- Open `https://<machine name>.<tailnet name>.ts.net` in the phone's browser and the sign-in screen appears. Enter the password.
- **Always point it at the tunnel port.** Funnel's default HTTP forwarding adds forwarding headers, so even the server port would ask for the password. TCP forwarding such as `--tcp` or `--tls-terminated-tcp` adds no headers, though, so on the server port an outside visitor could count as this PC. The tunnel port counts every request as another device either way.
- On the tunnel port, wrong passwords are counted by the `X-Forwarded-For` value Funnel adds (the visitor's address). `--proxy` is not needed.
- `tailscale funnel status` shows the state; `tailscale funnel reset` turns it off.

## Through a NAS reverse proxy

The NAS's reverse proxy passes requests that arrive at the outside address to the PC server. This is the route the author uses ([environment.md](environment.md#access-from-outside-the-home)).

**Prerequisite:** the NAS must already be open over HTTPS from outside (router port forwarding, a DDNS address, a certificate). If it is not, you would have to set up the router, a certificate and even a public IP from your provider, so Funnel is easier.

**PC**

```powershell
$env:AGENTCHAT_TRUSTED_PROXIES = "<NAS local address>"
npm start -- --lan --proxy
```

- With `--proxy`, the server takes the last `X-Forwarded-For` value, the one a trusted proxy appended, as the visitor's address. Values the visitor wrote further left are ignored.
- Narrowing `AGENTCHAT_TRUSTED_PROXIES` to the NAS address is recommended. Without it, every private-network address is trusted as a proxy. A device on the same network could then connect to the server directly and dodge the per-address lock by making up `X-Forwarded-For`. The limit over all addresses still applies.
- `npm run start:pc` always starts with `--lan --proxy`. The environment variable works with it too.

**Synology DSM 7 settings**

1. **Control Panel** → **Login Portal** → **Advanced** → **Reverse Proxy** → **Create**.
2. Source: protocol HTTPS, host name the NAS's outside address (for example `<name>.synology.me`), port the outside port.
3. Destination: protocol HTTP, host name the PC's local address, port the PC server port (47862 by default).
4. Add no custom headers. In the author's setup the default settings leave the visitor's outside address in the sign-in records, and live updates work.
5. Forward the outside port to the NAS on the router, and get the certificate under DSM's **Security** → **Certificate**.

**Cautions**

- If the destination port is set to the outside port, requests hang with no answer (the author ran into this). The destination is the PC server port.
- If every visitor is recorded under the one NAS address, the proxy does not add `X-Forwarded-For`. Then set `AGENTCHAT_CLIENT_IP_HEADER=x-real-ip`.
- How to keep the server running is in [operations.md](operations.md).

## Other tunnels and proxies

- **Tunnels running on this PC** (cloudflared, ngrok, `ssh -R` and so on) all point at the tunnel port. `--proxy` is not needed.
- **Reverse proxies running on another device** (a router, another server) work like the NAS: start with `--lan --proxy` and put the proxy's address in `AGENTCHAT_TRUSTED_PROXIES`.
- If the proxy gives the visitor's address only in one other header, put that name in `AGENTCHAT_CLIENT_IP_HEADER` (for example `cf-connecting-ip`, `x-real-ip`). The header is read only on requests from a trusted proxy.
- nginx does not add `X-Forwarded-For` with its default settings. Add `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`. Without it every visitor is counted under the one proxy address, so one person's 10 wrong tries lock everyone out for 15 minutes.

## Checks and troubleshooting

When the server starts, the console prints these lines (in Korean):

- `터널 포트: 127.0.0.1:47864 — …` ("tunnel port", when `--tunnel-port` is given)
- `외부 프록시 모드(--proxy): …` ("outside proxy mode", with `--proxy`: the trusted proxies and the header the address is read from)
- `로그인 제한: …` ("sign-in limits")

| Symptom | Cause and what to do |
|---|---|
| Another device opens the window without being asked for the password | A tunnel is forwarding TCP to the server port. Point the tunnel at the tunnel port |
| **Too many attempts. Try again in 15 minutes, or recover or reset the password.** | Wait 15 minutes or restart the server (locks live only in memory). If the console printed `모든 주소를 합쳐 … 틀려` ("all addresses together … wrong"), someone may be guessing the password: read the `로그인 실패` ("sign-in failure") lines and change the password |
| The console's `로그인: <address>` ("signed in") always shows the same address | The proxy does not add `X-Forwarded-For`, or the proxy's address is not in `AGENTCHAT_TRUSTED_PROXIES` |
| The server exits with `--tunnel-port 에는 값을 = 로 붙여 주세요` ("join the value of --tunnel-port with =") | The value was written with a space, as in `--tunnel-port 47864`. Write `--tunnel-port=47864` |
| `터널 포트 47864 을 열지 못했습니다` ("could not open tunnel port 47864") | Another program uses that port. Pick another port and change the tunnel setting with it |

## What this guide did not check

- The author did not test through a real Tailscale Serve or Funnel connection. The server's rules were checked by reading Tailscale's public source (`ipn/ipnlocal/serve.go`) and testing with requests that imitate the headers it adds. Tailscale's HTTP forwarding passes the original `Host` on unchanged, adds `X-Forwarded-For` (the visitor's address), `X-Forwarded-Host` and `X-Forwarded-Proto`, and adds `Tailscale-Funnel-Request: ?1` to Funnel requests.
- Whether live updates (the event stream the server sends) survive through Funnel or Serve without dropping.
- The address opened by machine name alone in the phone's Tailscale app (`http://<machine name>`).

## Related documents

- [security.md](security.md) — the sign-in cookie, the failure lock, the password methods, `--lan`, `--proxy` and `--tunnel-port`
- [settings-env.md](settings-env.md) — `AGENTCHAT_TUNNEL_PORT`, `AGENTCHAT_TRUSTED_PROXIES`, `AGENTCHAT_CLIENT_IP_HEADER`, `AGENTCHAT_LOGIN_GLOBAL_LIMIT`
- [getting-started.md](getting-started.md) — installing and the ways to run
- [environment.md](environment.md) — the author's NAS setup
- [operations.md](operations.md) — keeping the server running

## Source code

- `src/server/request-trust.js` — what counts as this PC, trusted proxies, the visitor's address, the HTTPS check
- `src/server/login-limit.js` — per-address and overall failure limits, IPv6 per /64
- `src/server/server-listeners.js` — `--proxy`, `--tunnel-port` (`TUNNEL_PORT`, listening on the tunnel port)
- `src/server/window-access.js` — `/api/login`, recovery codes and per-device access information
- `src/server/window-status.js` — `tunnel` in `/api/meta`
- `tests/request-trust-test.js`, `tests/login-trust/login-trust-test.js` — tests of the rules and limits
