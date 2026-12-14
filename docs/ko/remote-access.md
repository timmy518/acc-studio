# 밖에서 접속하기

[English](../en/remote-access.md) | **한국어**

> 기준: 2026-12-11 · 1.6.1

서버는 기본으로 이 PC에서만 열립니다. 휴대폰이나 다른 PC에서 쓰려면 아래 네 가지 길 중 하나를 고릅니다. ACC Studio에는 Tailscale 같은 연결 프로그램이 들어 있지 않습니다. 필요한 프로그램은 각 서비스의 공식 배포처에서 직접 받아 설치하고, 본인 계정으로 씁니다. 어느 길이든 다른 기기는 비밀번호로 로그인합니다.

**Windows 데스크톱 0.2.0 이상**에서는 [원격 서버 연결](desktop.md)을 선택하고 `https://studio.example.org:8443`처럼 설정해 둔 HTTPS 주소를 입력하세요. 브라우저의 로그인 주소나 대화 링크를 그대로 붙여 넣을 수도 있습니다. 원격 PC에 앱을 설치해도 서버의 접속 범위나 네트워크 설정은 바뀌지 않습니다.

## 목차

- [어떤 길을 고를까](#어떤-길을-고를까)
- [어느 길이든 같은 것](#어느-길이든-같은-것)
- [같은 네트워크에서](#같은-네트워크에서)
- [Tailscale 앱으로](#tailscale-앱으로)
- [Tailscale Funnel로](#tailscale-funnel로)
- [NAS 역방향 프록시로](#nas-역방향-프록시로)
- [그 밖의 터널과 프록시](#그-밖의-터널과-프록시)
- [확인과 문제 해결](#확인과-문제-해결)
- [이 안내에서 확인하지 못한 것](#이-안내에서-확인하지-못한-것)
- [관련 문서](#관련-문서)
- [근거 코드](#근거-코드)

## 어떤 길을 고를까

| | 같은 네트워크 | Tailscale 앱 | Tailscale Funnel | NAS 역방향 프록시 |
|---|---|---|---|---|
| 휴대폰에 필요한 것 | 같은 와이파이 | Tailscale 앱, PC와 같은 계정 | 브라우저만 | 브라우저만 |
| PC에 설치할 것 | 없음 | Tailscale 공식 앱 | Tailscale 공식 앱 | 없음 |
| 공유기 설정 | 없음 | 없음 | 없음 | 포트 포워딩(이미 해 두었으면 없음) |
| 주소에 닿는 사람 | 같은 네트워크의 기기 | 내 Tailscale 기기만 | 인터넷의 누구나 | 인터넷의 누구나 |
| 서버 시작 | `npm start -- --lan` | `npm start -- --tunnel-port=47864` | `npm start -- --tunnel-port=47864` | `npm start -- --lan --proxy` |
| 맞는 경우 | 집 안에서만 쓸 때 | 휴대폰에 앱을 깔 수 있을 때 | 휴대폰에 아무것도 깔고 싶지 않을 때 | 밖에서 HTTPS로 열린 NAS가 이미 있을 때 |

처음이라면 **Tailscale 앱**을 권합니다. 주소가 인터넷에 열리지 않아 가장 안전합니다. 휴대폰에 앱을 깔 수 없으면 **Funnel**을 씁니다. Funnel과 NAS 길은 인터넷의 누구나 로그인 화면까지 올 수 있으므로, 비밀번호가 유일한 문입니다.

## 어느 길이든 같은 것

- **비밀번호.** 다른 기기는 처음 열 때 비밀번호를 한 번 넣고, 30일 동안 로그인이 유지됩니다. 비밀번호는 이 PC 창의 「도구 ▾」 → 「접속」에서 보고 복사합니다(비밀번호 파일 방식). 처음 만들어지는 비밀번호는 무작위 12자입니다. 직접 정한다면 12자 이상을 권합니다. 자세한 것은 [security.md](security.md)에 있습니다.
- **이 PC로 보는 요청.** 이 PC의 창은 비밀번호 없이 열리고, 「항상 허용」, 「서버 다시 시작」, 비밀번호 보기, 자동 백업 설정처럼 이 PC에서만 되는 일도 할 수 있습니다. 서버는 다음을 모두 만족하는 요청만 이 PC로 봅니다.
  - `127.0.0.1`이나 `::1`에서 왔습니다.
  - 주소창 이름(`Host`)이 `localhost`, `127.0.0.1`, `[::1]` 중 하나입니다.
  - 프록시가 붙이는 전달 헤더(`X-Forwarded-For`, `Forwarded`, `X-Real-IP`, `Tailscale-Funnel-Request` 등)가 없습니다.
  - 터널 포트로 들어오지 않았습니다.

  그래서 같은 PC에서 도는 터널을 거쳐 온 요청은 `127.0.0.1`에서 왔더라도 비밀번호를 묻습니다.
- **터널 포트(`--tunnel-port=<포트>`).** 서버가 `127.0.0.1:<포트>`에서 한 번 더 듣습니다. 이 포트로 들어온 요청은 무엇이 붙어 있든 다른 기기로 봅니다. 이 PC에서 도는 터널(Tailscale, cloudflared 등)은 이 포트로 보내고, 이 PC의 브라우저는 서버 포트(기본 47862)를 그대로 씁니다. 값은 `=`로 붙여 씁니다. 환경변수 `AGENTCHAT_TUNNEL_PORT`로 줘도 됩니다.
- **틀린 비밀번호 제한.** 한 주소에서 15분 안에 10번 틀리면 그 주소를 15분 잠급니다. 모든 주소를 합쳐 15분 안에 30번 틀리면, 15분 동안 다른 기기의 새 로그인을 모두 거절합니다. 이미 로그인한 기기와 이 PC의 창은 그대로 씁니다.
- **로그인 화면.** 비밀번호 칸 아래 안내는 비밀번호 파일의 위치를 "프로그램 폴더의 `access\password.txt`"처럼 짧게만 보여 줍니다. 로그인 전에 인터넷의 누구나 볼 수 있는 화면이라 PC의 전체 경로는 보이지 않습니다.
- **다른 기기에서 막히는 것.** 이 PC에서만 되는 일 말고도, 옆 패널에서 비밀값이 들어 있을 수 있는 파일(`.env`, 키·토큰·비밀번호 파일 등)은 다른 기기에서 열리지 않습니다. 이 PC의 창에서는 한 번 확인하고 엽니다. 서버의 상태 폴더와 비밀번호 폴더는 어느 기기에서도 열리지 않습니다([security.md](security.md#옆-패널의-파일-보기)).
- **옆 패널의 터미널과 브라우저.** 다른 기기에서는 터미널 출력과 브라우저 화면을 보기만 합니다. 새 터미널 열기·입력과 브라우저 조작(주소 이동, 클릭, 입력)은 이 PC에서 연 창만 합니다. 터미널 입력은 이 PC에서 명령을 실행하는 것과 같기 때문입니다. 휴대폰에서도 쓰려면 이 PC의 창에서 ⚙ 설정 → 「옆 패널」의 「다른 기기에서 터미널 입력 허용」·「다른 기기에서 브라우저 조작 허용」을 켭니다(기본 꺼짐, 켤 때 한 번 묻습니다). 그러면 비밀번호를 아는 누구나 그 일을 할 수 있으므로, 필요한 동안만 켜 두세요([옆 패널](side-pane.md#다른-기기에서-볼-때), [security.md](security.md#옆-패널의-터미널과-브라우저)).

## 같은 네트워크에서

```powershell
npm start -- --lan
```

- 휴대폰 브라우저에서 `http://<PC의 내부 주소>:47862`를 엽니다. 주소는 서버 콘솔과 「접속」에 나옵니다.
- 서버가 모든 주소에서 들으므로 같은 네트워크의 누구나 로그인 화면까지 옵니다.
- 앞에 프록시가 없으므로 `--proxy`는 켜지 않습니다. 켜면 같은 네트워크의 기기가 `X-Forwarded-For`로 주소를 꾸밀 수 있습니다.

## Tailscale 앱으로

PC와 휴대폰을 내 Tailscale 네트워크(tailnet)로 묶고, PC의 Tailscale이 서버로 요청을 넘깁니다. 주소는 내 tailnet의 기기에서만 열립니다.

**준비**

1. PC와 휴대폰에 Tailscale 공식 앱을 설치합니다([tailscale.com/download](https://tailscale.com/download)). 둘 다 같은 계정으로 로그인합니다. Tailscale 약관에는 본인이 직접 동의합니다.
2. Tailscale 관리 콘솔([login.tailscale.com/admin/machines](https://login.tailscale.com/admin/machines))에서 PC의 기기 이름을 실명이나 회사 이름이 들어가지 않은 이름으로 바꿔 둡니다. HTTPS 인증서를 켜면 기기 이름과 tailnet 이름이 공개된 인증서 기록(CT 로그)에 남습니다.

**실행**

```powershell
npm start -- --tunnel-port=47864
tailscale serve --bg 47864
```

- 아직 켜지 않은 기능(HTTPS 인증서 등)이 있으면 `tailscale serve`가 터미널에 관리 콘솔 링크를 보여 줍니다. 링크를 열어 켠 뒤 다시 실행합니다.
- 휴대폰의 Tailscale을 켠 채 브라우저에서 `https://<기기 이름>.<tailnet 이름>.ts.net`을 엽니다. 정확한 주소는 `tailscale serve status`에 나옵니다.
- `--bg`로 연 설정은 창을 닫아도 남습니다. ACC Studio 서버도 늘 `--tunnel-port=47864`로 띄웁니다.
- 끄려면 `tailscale serve reset`을 실행합니다. 이 PC의 Serve·Funnel 설정이 모두 지워집니다.
- 인증서를 켜고 싶지 않으면 `tailscale serve --bg --http=80 47864`로 열고 휴대폰에서 `http://<기기 이름>`을 엽니다. tailnet 안의 연결은 Tailscale이 암호화하지만, 브라우저는 주소를 「안전하지 않음」으로 표시합니다.

## Tailscale Funnel로

PC의 Tailscale이 공개 HTTPS 주소를 받아 바깥 요청을 서버로 넘깁니다. 휴대폰에는 브라우저만 있으면 됩니다. 이 주소는 인터넷 전체에 열립니다.

**알아 둘 것**

- Funnel은 Tailscale의 베타 기능이고 기본으로 꺼져 있습니다. 처음 실행하면 터미널에 켜는 링크가 나옵니다(MagicDNS, HTTPS 인증서, Funnel 허용을 켭니다).
- Tailscale의 무료 Personal 요금제는 개인·비상업 용도입니다. 업무에 쓴다면 Tailscale 요금제를 확인합니다.
- Funnel의 대역폭 한도는 공개되어 있지 않습니다.
- 위 「Tailscale 앱으로」의 준비 1·2를 PC에서 똑같이 합니다(휴대폰 앱은 필요 없음).

**실행**

```powershell
npm start -- --tunnel-port=47864
tailscale funnel --bg 47864
```

- 휴대폰 브라우저에서 `https://<기기 이름>.<tailnet 이름>.ts.net`을 열면 로그인 화면이 나옵니다. 비밀번호를 넣습니다.
- **반드시 터널 포트로 보냅니다.** Funnel의 기본 HTTP 전달은 전달 헤더를 붙이므로 서버 포트로 보내도 비밀번호를 묻습니다. 하지만 `--tcp`나 `--tls-terminated-tcp` 같은 TCP 전달은 헤더를 붙이지 않아, 서버 포트로 보내면 바깥 방문자가 이 PC로 보일 수 있습니다. 터널 포트는 어느 경우든 다른 기기로 봅니다.
- 터널 포트에서는 Funnel이 붙인 `X-Forwarded-For`(방문자 주소)로 틀린 비밀번호를 셉니다. `--proxy`는 필요 없습니다.
- 상태는 `tailscale funnel status`, 끄기는 `tailscale funnel reset`입니다.

## NAS 역방향 프록시로

바깥 주소로 온 요청을 NAS의 역방향 프록시가 PC 서버로 넘깁니다. 작성자가 쓰는 길입니다([environment.md](environment.md#집-밖에서-접속)).

**전제:** NAS가 이미 밖에서 HTTPS로 열려 있어야 합니다(공유기 포트 포워딩, DDNS 주소, 인증서). 아직이라면 공유기, 인증서, 통신사의 공인 IP까지 손봐야 하므로 Funnel이 더 쉽습니다.

**PC**

```powershell
$env:AGENTCHAT_TRUSTED_PROXIES = "<NAS의 내부 주소>"
npm start -- --lan --proxy
```

- `--proxy`를 켜면 서버는 믿는 프록시가 덧붙인 `X-Forwarded-For`의 마지막 값을 방문자 주소로 씁니다. 방문자가 앞쪽에 적어 보낸 값은 무시합니다.
- `AGENTCHAT_TRUSTED_PROXIES`를 NAS 주소로 좁히기를 권합니다. 주지 않으면 사설망 주소 전부를 프록시로 믿습니다. 그러면 같은 네트워크의 기기가 서버에 바로 붙어 `X-Forwarded-For`를 꾸미는 방법으로, 주소별 잠금을 피할 수 있습니다. 모든 주소를 합친 제한은 그래도 걸립니다.
- `npm run start:pc`는 항상 `--lan --proxy`로 뜹니다. 환경변수는 같이 씁니다.

**Synology DSM 7 설정**

1. 「제어판」 → 「로그인 포털」 → 「고급」 → 「역방향 프록시」 → 「생성」.
2. 소스: 프로토콜 HTTPS, 호스트 이름은 NAS의 바깥 주소(예: `<이름>.synology.me`), 포트는 바깥에서 쓸 포트.
3. 대상: 프로토콜 HTTP, 호스트 이름은 PC의 내부 주소, 포트는 PC 서버 포트(기본 47862).
4. 사용자 지정 헤더는 더하지 않습니다. 작성자 환경에서는 기본 설정으로 로그인 기록에 방문자의 바깥 주소가 남고, 실시간 갱신도 동작합니다.
5. 공유기에서 바깥 포트를 NAS로 포워딩하고, 인증서는 DSM의 「보안」 → 「인증서」에서 받습니다.

**주의**

- 대상 포트에 바깥 포트를 적으면 요청이 응답 없이 멈춥니다(작성자가 겪음). 대상은 PC 서버 포트입니다.
- 모든 방문자가 NAS 주소 하나로 기록되면, 프록시가 `X-Forwarded-For`를 붙이지 않는 것입니다. 이때는 `AGENTCHAT_CLIENT_IP_HEADER=x-real-ip`를 줍니다.
- 서버를 늘 켜 두는 방법은 [operations.md](operations.md)에 있습니다.

## 그 밖의 터널과 프록시

- **이 PC에서 도는 터널**(cloudflared, ngrok, `ssh -R` 등)은 모두 터널 포트로 보냅니다. `--proxy`는 필요 없습니다.
- **다른 기기에서 도는 역방향 프록시**(공유기, 다른 서버)는 NAS와 같습니다. `--lan --proxy`로 띄우고, `AGENTCHAT_TRUSTED_PROXIES`에 그 프록시의 주소를 줍니다.
- 프록시가 방문자 주소를 다른 헤더 하나로만 준다면 `AGENTCHAT_CLIENT_IP_HEADER`에 그 이름을 줍니다(예: `cf-connecting-ip`, `x-real-ip`). 이 헤더는 믿는 프록시에서 온 요청에서만 읽습니다.
- nginx는 기본 설정으로 `X-Forwarded-For`를 붙이지 않습니다. `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`를 더합니다. 붙이지 않으면 모든 방문자가 프록시 주소 하나로 세어져, 한 사람이 10번 틀리면 모두가 15분 잠깁니다.

## 확인과 문제 해결

서버를 띄우면 콘솔에 다음 줄이 나옵니다.

- `터널 포트: 127.0.0.1:47864 — …` (`--tunnel-port`를 줬을 때)
- `외부 프록시 모드(--proxy): …` (`--proxy`일 때, 믿는 프록시와 주소를 읽는 헤더)
- `로그인 제한: …`

| 증상 | 원인과 할 일 |
|---|---|
| 다른 기기에서 열었는데 비밀번호를 묻지 않음 | 터널이 서버 포트로 TCP 전달을 하고 있습니다. 터널을 터널 포트로 보냅니다 |
| 「시도가 너무 많습니다」 | 15분 기다리거나 서버를 다시 시작합니다(잠금은 메모리에만 있음). 콘솔에 「모든 주소를 합쳐 … 틀려」가 찍혔다면 누군가 비밀번호를 맞혀 보는 중일 수 있으니, 「로그인 실패」 줄을 보고 비밀번호를 바꿉니다 |
| 콘솔의 「로그인: <주소>」가 늘 같은 주소 | 프록시가 `X-Forwarded-For`를 붙이지 않거나, 프록시 주소가 `AGENTCHAT_TRUSTED_PROXIES`에 없습니다 |
| 서버가 「--tunnel-port 에는 값을 = 로 붙여 주세요」로 끝남 | `--tunnel-port 47864`처럼 띄어 썼습니다. `--tunnel-port=47864`로 씁니다 |
| 「터널 포트 47864 을 열지 못했습니다」 | 다른 프로그램이 그 포트를 씁니다. 다른 포트를 고르고 터널 설정도 같이 바꿉니다 |

## 이 안내에서 확인하지 못한 것

- 작성자는 실제 Tailscale Serve·Funnel 연결로 시험하지 않았습니다. 서버의 판정은 Tailscale 공개 소스(`ipn/ipnlocal/serve.go`)를 읽고, 그것이 붙이는 헤더를 흉내 낸 요청으로 시험했습니다. Tailscale은 HTTP 전달에서 원래 `Host`를 그대로 넘기고, `X-Forwarded-For`(방문자 주소), `X-Forwarded-Host`, `X-Forwarded-Proto`를 붙이며, Funnel 요청에는 `Tailscale-Funnel-Request: ?1`을 붙입니다.
- Funnel·Serve를 거친 실시간 갱신(서버가 보내는 이벤트 스트림)이 끊기지 않는지.
- 휴대폰의 Tailscale 앱에서 기기 이름만으로 여는 주소(`http://<기기 이름>`).

## 관련 문서

- [security.md](security.md) — 로그인 쿠키, 실패 잠금, 비밀번호 방식, `--lan`·`--proxy`·`--tunnel-port`
- [settings-env.md](settings-env.md) — `AGENTCHAT_TUNNEL_PORT`, `AGENTCHAT_TRUSTED_PROXIES`, `AGENTCHAT_CLIENT_IP_HEADER`, `AGENTCHAT_LOGIN_GLOBAL_LIMIT`
- [getting-started.md](getting-started.md) — 설치와 실행 방식
- [environment.md](environment.md) — 작성자의 NAS 구성
- [operations.md](operations.md) — 서버를 늘 켜 두기

## 근거 코드

- `src/server/request-trust.js` — 이 PC 판정, 믿는 프록시, 방문자 주소, HTTPS 판정
- `src/server/login-limit.js` — 주소별·전체 실패 제한, IPv6는 /64 단위
- `src/server/server-listeners.js` — `--proxy`, `--tunnel-port`(`TUNNEL_PORT`, 터널 포트 듣기)
- `src/server/window-access.js` — `/api/login`, 복구 코드와 기기별 접속 정보
- `src/server/window-status.js` — `/api/meta`의 `tunnel`
- `tests/request-trust-test.js`, `tests/login-trust/login-trust-test.js` — 판정과 제한의 시험
