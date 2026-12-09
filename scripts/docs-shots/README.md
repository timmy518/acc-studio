# docs-shots: 문서용 화면 그림 만들기

`docs/images/*.png`(문서에 넣는 화면 그림)와 그 목록 `docs/images/catalog.md`를 처음부터 다시 만드는 도구입니다.
실제 모델을 부르지 않고, 이 PC의 실제 대화 기록도 읽지 않습니다.

## 전제

- Windows 10/11
- Microsoft Edge (`C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`, 다른 곳이면 환경변수 `EDGE_BIN`)
- Node 24 이상 (내장 WebSocket과 `node:sqlite`를 씁니다. 외부 패키지는 필요 없습니다)
- `git`이 PATH에 있을 것 (시연 프로젝트를 git 저장소로 만들고, 스냅샷이 git 트리를 씁니다)
- 포트 47881이 비어 있을 것
- 드라이브 문자 W:~P: 중 하나가 비어 있을 것 (아래 「무엇을 하는가」 참고)

## 쓰는 법

저장소 맨 위 폴더에서:

```
node scripts/docs-shots/capture.js                    그림 전부 (이 PC에서 약 6분)
node scripts/docs-shots/capture.js --only chat-overview,versions-*   일부만 (이름 끝의 *는 앞부분 일치)
node scripts/docs-shots/capture.js --keep             끝난 뒤 시연 서버를 띄워 둠 (Ctrl+C로 끝냄)
node scripts/docs-shots/capture.js --reuse --only …   --keep으로 띄워 둔 서버에 다시 찍기만 함 (시연 자료를 다시 만들지 않아 빠름)
node scripts/docs-shots/capture.js --catalog-only     그림은 그대로 두고 catalog.md만 다시 씀 (shots.js의 설명을 고쳤을 때)
```

끝나면 서버와 Edge를 끄고, 드라이브 문자와 임시 폴더를 지웁니다. `catalog.md`는 매번 `shots.js`에서 다시 씁니다.
`--keep`으로 띄운 서버는 브라우저로 `http://127.0.0.1:47881`을 열어 직접 둘러볼 수 있습니다.

## 무엇을 하는가

1. `%TEMP%\agentchat-docs-shots` 폴더를 비어 있는 드라이브 문자(보통 `W:`)에 `subst`로 붙입니다. 그림에 나오는 경로가 `W:\shop-cart`처럼 짧고, 사용자 폴더 이름이 드러나지 않게 하려는 것입니다.
2. `W:\_demo`에 상태 폴더·공유 기록·가짜 CLI를, `W:\shop-cart`에 가상의 작은 Node 프로젝트(장바구니 합계 계산)를 만듭니다.
3. `demo-server.js`로 서버(`src/server/live-view.js`)를 포트 47881에 띄웁니다. 이 래퍼는 컴퓨터 이름을 `DEMO-PC`로, 계정 이름을 `demo`로, 네트워크 주소를 `192.0.2.20`으로 바꾸고, 개발자 자신의 프로젝트 묶음을 넣는 등록부 시드(`project-registry.js`의 `SEED`)를 비웁니다. 서버의 환경변수도 꼭 필요한 것만 남기고 홈 폴더를 `W:\_demo\home`으로 돌립니다(이 PC의 Claude·Codex 세션 목록을 가져오지 않게).
4. `capture.js`의 `seed()`가 서버 API로 시연 대화를 만듭니다: Claude 버그 수정·쿠폰 테스트·Codex에게 위임, 세 모델에 함께 보낸 질문과 알림, Codex README 수정과 Claude 자동 검토, Antigravity 의존성 점검, 실패한 Codex 턴, 고정한 대화, 숨긴 대화, 등록하지 않은 폴더(`W:\shop-docs`)의 대화(긴 명령 출력, 다른 대화에 남긴 알림), 고정 지시문, 예약, 팀, 프로젝트 묶음.
   모델의 행동은 `world.js`의 시나리오대로 `demo-cli.js`(가짜 claude/codex/agy)가 흉내 냅니다. 파일 수정·명령 출력·승인 요청·설정 변경·위임·알림이 실제 서버 경로로 들어갑니다.
5. 헤드리스 Edge를 DevTools 프로토콜(CDP)로 몰아 `shots.js`의 그림을 차례로 찍습니다. 승인 카드·실행 중 카드처럼 「지금 진행 중」이어야 하는 그림(`live: true`)은 맨 끝에 찍고, 그때 기다리는 턴을 띄웁니다.
6. `server: 'hash'`인 그림(해시 비밀번호 로그인)은 맨 끝에 찍습니다. 그 전에 시연 비밀번호를 해시(`login-auth.json`)로 저장하고 서버를 한 번 다시 띄웁니다. 그래서 이 그림들은 `--reuse`로는 찍을 수 없습니다.
7. 서버·Edge를 끄고 드라이브 문자와 임시 폴더를 지웁니다.

## 그림을 더하는 법

`shots.js`에 항목을 하나 더합니다. 필드는 파일 맨 위 주석에 있습니다. 요점:

```js
{ name: 'chat-something',            // 파일 이름 (영문 소문자와 -)
  title: '무슨 화면', desc: '무엇이 찍혔는지 구체적으로',   // catalog.md에 들어감
  url: '/#c=@fix',                   // @fix = seed()가 만든 대화의 root (fix·rounding·readme·outdated·deploy·csv·old)
  width: 1366, height: 860, theme: 'light',
  prep: [{ click: '#toolsBtn' }, { click: '#usageBtn', wait: 900 }],   // 누를 것·열 것
  clip: '#drawer > .panel',          // 이 요소만 잘라 찍음 (없으면 화면 전체)
  marks: [{ sel: '#side', n: 1, ko: '대화 목록', en: '' }] }  // 전체 개요 그림에만 번호
```

- 확대 그림(패널·카드)은 `clip`으로 그 영역만 자르고 번호(`marks`)를 쓰지 않습니다.
- 번호 배지가 글자를 가리면 `pos`(`tl`·`tr`·`bl`·`br`·`c`·`out-l`·`out-t`·`out-b`)로 옮깁니다.
- 가짜 CLI로 만들 수 없는 화면은 `intercept: { '/api/경로': 응답 }`으로 페이지가 받는 응답을 바꿔 채웁니다. 그렇게 만든 그림은 catalog.md에 「가로채기」로 표시됩니다. 서버 경로로 상황만 흉내 낸 그림은 `how: '재현: …'`을 적습니다.
- 새 시연 상황이 필요하면 `world.js`에 요청 글(`REQ`)과 시나리오를, `capture.js`의 `seed()`에 보내는 순서를 더합니다.
- 고친 뒤 빨리 확인하려면 `--keep`으로 한 번 띄워 두고 `--reuse --only 이름`으로 다시 찍습니다.

환경변수 `DOCS_SHOTS_DEBUG=1`을 주면 그림마다 여는 주소, 준비 단계, 자르는 영역, `eval` 결과를 찍어 줍니다.

찍은 그림은 직접 열어서 글자가 읽히는지, 겹치거나 잘린 데가 없는지, 번호가 맞는 자리에 있는지 확인합니다.

## 알아 둘 함정

- 헤드리스 Edge는 창 폭이 500px보다 좁으면 500px로 그린 뒤 자릅니다. 폭은 `Emulation.setDeviceMetricsOverride`로 정합니다(`cdp.js`).
- 최상위 창을 스크롤한 뒤 찍으면 검게 나옵니다. 페이지 안의 스크롤 영역(`#scroll` 등)을 스크롤합니다(`prep`의 `scroll`).
- `/#c=a`에서 `/#c=b`로 가면 해시만 바뀌어 페이지가 다시 읽히지 않습니다. `cdp.js`는 매번 빈 페이지를 거쳐 엽니다.
- 테마는 `Emulation.setEmulatedMedia`의 `prefers-color-scheme`으로 바꿉니다.
- 네이티브 선택 상자(`<select>`)의 펼친 목록은 화면 그림에 나오지 않습니다.

## 파일

| 파일 | 하는 일 |
|---|---|
| `capture.js` | 전체 순서(드라이브·서버·시연 자료·촬영·정리)와 catalog.md 쓰기 |
| `shots.js` | 그림 목록(선언형) |
| `world.js` | 가상 프로젝트 파일, 요청 글, 가짜 모델의 시나리오 |
| `demo-cli.js` | 가짜 claude/codex/agy (시나리오를 실제 CLI 출력 형식으로 흉내) |
| `demo-server.js` | 컴퓨터 이름 등을 중립값으로 바꾼 뒤 서버를 띄우는 래퍼 |
| `cdp.js` | 헤드리스 Edge와 DevTools 프로토콜 |
