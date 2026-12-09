# docs-shots: 문서용 화면 그림 만들기

[English](README.md) | **한국어**

문서에 넣는 화면 그림 `docs/images/<ko|en>/<light|dark>/<이름>.png`와 언어별 그림 목록 `docs/images/<ko|en>/catalog.md`를 처음부터 다시 만드는 도구입니다. 한국어 화면과 영어 화면을 각각 다크 테마로 찍고, `shots.js`에 `themes: ['light', 'dark']`로 표시한 그림(문서에서 테마를 설명하는 곳에 쓰는 그림)만 라이트로도 찍습니다. 실제 모델을 부르지 않고, 이 PC의 실제 대화 기록도 읽지 않습니다.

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
node scripts/docs-shots/capture.js                    두 언어 전부 (다크, 표시한 그림은 라이트도)
node scripts/docs-shots/capture.js --lang en          한 언어만 (ko | en | all, 기본 all)
node scripts/docs-shots/capture.js --only chat-overview,versions-*   일부만 (이름 끝의 *는 앞부분 일치)
node scripts/docs-shots/capture.js --keep             끝난 뒤 마지막 언어의 시연 서버를 띄워 둠 (Ctrl+C로 끝냄)
node scripts/docs-shots/capture.js --reuse --only …   --keep으로 띄워 둔 서버에 다시 찍기만 함 (시연 자료를 다시 만들지 않아 빠름)
node scripts/docs-shots/capture.js --catalog-only     그림은 그대로 두고 그림 목록만 다시 씀 (shots.js나 shots.en.js의 글이나 표시를 고쳤을 때)
node scripts/docs-shots/capture.js --both-themes --only …   표시와 관계없이 이 그림들을 라이트·다크로 찍음 (한 번 보려고 할 때)
```

- 출력: 그림마다 `docs/images/<언어>/dark/<이름>.png`, 표시한 그림은 `docs/images/<언어>/light/<이름>.png`도, 언어마다 `docs/images/<언어>/catalog.md` 하나. 그림 목록은 매번 `shots.js`(한국어)와 `shots.en.js`(영어)에서 다시 씁니다.
- 걸리는 시간: 이 PC에서 언어마다 약 9분이고, 언어마다 다크 90장과 표시한 그림의 라이트입니다. 옵션 없이 돌리면 한국어를 끝낸 뒤 영어를 찍습니다.
- `--only` 없이 돌리면 `shots.js`에 더는 없는 그림 파일을 그 언어의 폴더에서 지웁니다.
- 표시를 뗀 그림을 찍으면 그 그림의 라이트 파일을 지웁니다. `--both-themes`로 찍으면 아무것도 지우지 않으므로, 표시 없는 그림의 라이트 파일은 쓰이지 않는 파일로 남고 지울 때까지 `npm run docs:check`가 알립니다.
- `--reuse`는 띄워 둔 서버와 같은 언어로만 찍습니다(`--lang`을 다르게 주면 거절합니다). 해시 비밀번호 그림(`server: 'hash'`)은 서버를 다시 띄워야 해서 `--reuse`로는 찍을 수 없습니다.
- `--catalog-only`도 `--lang`을 따릅니다.
- 끝나면 서버와 Edge를 끄고, 드라이브 문자와 임시 폴더를 지웁니다. 실패한 그림이 있으면 종료 코드 2입니다.
- `--keep`으로 띄운 서버는 브라우저로 `http://127.0.0.1:47881`을 열어 직접 둘러볼 수 있습니다.

## 무엇을 하는가

언어마다 다음을 차례로 합니다.

1. `%TEMP%\agentchat-docs-shots` 폴더를 비어 있는 드라이브 문자(보통 `W:`)에 `subst`로 붙입니다. 그림에 나오는 경로가 `W:\shop-cart`처럼 짧고, 사용자 폴더 이름이 드러나지 않게 하려는 것입니다.
2. `W:\_demo`에 상태 폴더·공유 기록·가짜 CLI와 그 언어의 시나리오(`scenarios.json`)를, `W:\shop-cart`에 가상의 작은 Node 프로젝트(장바구니 합계 계산)를 만듭니다. 창의 언어 설정(`settings.lang`)과 `AGENTCHAT_LANG`을 그 언어로 정합니다.
3. `demo-server.js`로 서버(`src/server/live-view.js`)를 포트 47881에 띄웁니다. 이 래퍼는 컴퓨터 이름을 `DEMO-PC`로, 계정 이름을 `demo`로, 네트워크 주소를 `192.0.2.20`으로 바꿉니다. 또 `AGENTCHAT_PROJECTS_SEED`를 없는 파일로 정해, 이 PC의 `projects.local.json`이 있어도 시연 서버의 등록부에 들어가지 않게 합니다. 서버의 환경변수도 꼭 필요한 것만 남기고 홈 폴더를 `W:\_demo\home`으로 돌립니다(이 PC의 Claude·Codex 세션 목록을 가져오지 않게).
4. `capture.js`의 `seed()`가 서버 API로 시연 대화를 만듭니다: Claude 버그 수정·쿠폰 테스트·Codex에게 위임, 세 모델에 함께 보낸 질문과 알림, Codex README 수정과 Claude 자동 검토, Antigravity 의존성 점검, 실패한 Codex 턴, 고정한 대화, 숨긴 대화, 등록하지 않은 폴더(`W:\shop-docs`)의 대화(긴 명령 출력, 다른 대화에 남긴 알림), 고정 지시문, 예약, 팀, 프로젝트 묶음.
   모델의 행동은 `world.js`의 시나리오대로 `demo-cli.js`(가짜 claude/codex/agy)가 흉내 냅니다. 파일 수정·명령 출력·승인 요청·설정 변경·위임·알림이 실제 서버 경로로 들어갑니다.
   보조 세션 그림(`chat-child-sessions`, `chat-child-log`)의 자료는 `seed()`가 아니라 찍기 직전에 만듭니다. 준비 단계 `{ helpers: 'readme' }`가 「README 설치 안내」의 Codex 세션 아래에 보조 세션 세 개의 Codex 세션 파일(rollout)을 `W:\_demo\home\.codex\sessions`에 쓰고, `{ helpers: null }`이 찍은 뒤 지웁니다(이름과 글은 `world.js`의 `D.helpers`). 그래서 다른 그림에는 보조 세션이 나오지 않습니다.
5. 헤드리스 Edge를 DevTools 프로토콜(CDP)로 몰아 `shots.js`의 그림을 차례로 찍습니다. 그림마다 브라우저 저장소를 비운 깨끗한 페이지에서 준비 단계를 한 번 거친 뒤, 다크 테마로 찍습니다. 표시한 그림은 라이트 테마로 먼저 찍고 테마만 다크로 바꿔 같은 상태를 한 번 더 찍으며, 두 테마 사이에 잘라 낼 영역이 움직이면 경고합니다.
6. 승인 카드·실행 중 카드처럼 「지금 진행 중」이어야 하는 그림(`live: true`)은 뒤쪽에 찍고, 그때 기다리는 턴을 띄웁니다.
7. `server: 'hash'`인 그림(해시 비밀번호 로그인)은 맨 끝에 찍습니다. 그 전에 시연 비밀번호를 해시(`login-auth.json`)로 저장하고 서버를 한 번 다시 띄웁니다.
8. 그 언어의 그림 목록을 쓰고, 서버를 끄고 드라이브 문자와 임시 폴더를 지운 뒤 다음 언어로 넘어갑니다.

## 영어 화면과 영어 글

- 영어 그림은 화면도 시연 내용도 영어입니다. 화면은 창의 언어 설정으로, 시연 대화·파일·프로젝트 이름은 `world.js`의 영어 세계(`world('en')`)로 바뀝니다. 영어 세계는 한국어 세계를 문장마다 옮긴 것이라 두 언어판 문서가 같은 장면을 설명합니다.
- 화면 글자를 찾는 단계는 한국어 글자를 직접 쓰지 않고 `ui.js`의 `ui('한국어 키')`로 그 실행 언어의 글자를 얻습니다(영어 사전 `web/i18n/en.json`, `src/i18n/en.json`). 단계가 찾은 키에 영어가 없으면 실행이 끝날 때 목록으로 알려 줍니다.
- `ui.js`는 사전의 두 표식을 제품과 같이 읽습니다. `'{0} {0|step|steps}'`처럼 쓴 번역은 수에 맞는 낱말을 고르고(`ui()`는 `src/server/i18n.js`의 `fill`을 그대로 써서 채우므로 `ui('바뀌는 파일 {0}개: {1}', 2, …)`는 `2 files change: …`), `uiRe()`는 두 낱말 어느 쪽에나 맞습니다. 키에 붙은 메모(`'고정{#묶음}'`)는 화면에 나오지 않습니다(영어 `Pinned`, 한국어 `고정`).
- 영어 그림에도 한국어로 남는 글이 있습니다. 창이 모델에게 쓰는 글이거나 기록으로 남는 값이라서입니다: 알림의 머리(`[알림 · '…'의 Claude]`), 위임 요청의 감싸는 글(`[위임]`과 그 뒤 문단), 기본 자동 검토 지시문, 「모델에 전달한 맥락」 앞쪽의 창 안내, 「에이전트 구성」에 기록된 값(`CLI 기본`), 비밀번호 파일 이름 `비밀번호.txt`. 영어 그림 목록은 그것이 보이는 그림에 그렇다고 적습니다.
- 영어 그림 목록의 글(제목, 설명, 만든 방법, 번호별 설명)은 `shots.en.js`에서 읽습니다. 항목이나 칸이 없으면 한국어 글로 대신 쓰고, 목록을 쓸 때 빠진 칸 수를 경고합니다.
- 프로젝트 메모리 폴더가 겹치는 그림(`chat-panel-projects-clash`)은 한글 이름 폴더가 요점이라 영어판에서도 폴더 이름이 한국어입니다.

## 그림을 더하는 법

`shots.js`에 항목을 하나 더합니다. 필드는 파일 맨 위 주석에 있습니다. 요점:

```js
{ name: 'chat-something',            // 파일 이름 (영문 소문자와 -)
  title: '무슨 화면', desc: '무엇이 찍혔는지 구체적으로',   // 한국어 그림 목록에 들어감
  url: '/#c=@fix',                   // @fix = seed()가 만든 대화의 root (fix·rounding·readme·outdated·deploy·csv·old·docs)
  width: 1366, height: 860,          // 페이지 크기 (다크로 찍음. 테마 그림만 themes: ['light', 'dark']를 더함)
  prep: [{ click: '#toolsBtn' }, { click: '#usageBtn', wait: 900 }],   // 누를 것·열 것
  clip: '#drawer > .panel',          // 이 요소만 잘라 찍음 (없으면 화면 전체)
  marks: [{ sel: '#side', n: 1, ko: '대화 목록' }] }  // 전체 개요 그림에만 번호
```

그리고 `shots.en.js`에 같은 이름으로 영어 글을 넣습니다.

```js
'chat-something': { title: 'Which screen', desc: 'What exactly is in the picture', marks: { 1: 'Conversation list' } },
```

- 단계에서 화면 글자로 요소를 고를 때는 `ui('한국어 키')`나 `uiRe()`를, 시연 내용으로 고를 때는 `D.m.*`처럼 `world.js`가 주는 값을 씁니다. 한국어 글자를 그대로 쓰면 영어 화면에서 찾지 못합니다.
- 확대 그림(패널·카드)은 `clip`으로 그 영역만 자르고 번호(`marks`)를 쓰지 않습니다.
- 번호 배지가 글자를 가리면 `pos`(`tl`·`tr`·`bl`·`br`·`c`·`out-l`·`out-r`·`out-t`·`out-tr`·`out-b`·`out-bc`)로 옮기고, `dx`·`dy`로 조금씩 밀고, `size`로 줄입니다.
- 가짜 CLI로 만들 수 없는 화면은 `intercept: { '/api/경로': 응답 }`으로 페이지가 받는 응답을 바꿔 채웁니다. 응답 안의 글은 `lang === 'en' ? … : …`처럼 실행 언어에 맞춥니다. 그렇게 만든 그림은 그림 목록에 「가로채기」로 표시됩니다. 서버 경로로 상황만 흉내 낸 그림은 `how: '재현: …'`을 적고, 영어는 `shots.en.js`의 `how`에 적습니다.
- 새 시연 상황이 필요하면 `world.js`의 한국어 세계와 영어 세계 양쪽에 요청 글(`REQ`)과 문장을, `scenarios()`에 시나리오를, `capture.js`의 `seed()`에 보내는 순서를 더합니다.
- 고친 뒤 빨리 확인하려면 `--keep`으로 한 번 띄워 두고 `--reuse --only 이름`으로 다시 찍습니다.

환경변수 `DOCS_SHOTS_DEBUG=1`을 주면 그림마다 여는 주소, 준비 단계, 자르는 영역, `eval` 결과를 찍어 줍니다.

찍은 그림은 두 언어 모두(표시한 그림은 두 테마 모두) 직접 열어서 글자가 읽히는지, 겹치거나 잘린 데가 없는지, 번호가 맞는 자리에 있는지 확인합니다.

## 알아 둘 함정

- 헤드리스 Edge는 창 폭이 500px보다 좁으면 500px로 그린 뒤 자릅니다. 폭은 `Emulation.setDeviceMetricsOverride`로 정합니다(`cdp.js`).
- 최상위 창을 스크롤한 뒤 찍으면 검게 나옵니다. 페이지 안의 스크롤 영역(`#scroll` 등)을 스크롤합니다(`prep`의 `scroll`).
- `/#c=a`에서 `/#c=b`로 가면 해시만 바뀌어 페이지가 다시 읽히지 않습니다. `cdp.js`는 매번 빈 페이지를 거쳐 엽니다.
- 테마는 `Emulation.setEmulatedMedia`의 `prefers-color-scheme`으로 바꿉니다. 페이지가 CSS만으로 테마를 따르므로 준비를 다시 하지 않고 같은 상태를 두 번 찍을 수 있습니다.
- 화면 언어는 서버 하나에 한 값이라, 한 시연 서버에서 두 언어를 섞어 찍을 수 없습니다. 그래서 언어마다 시연 자료를 새로 만들고 서버를 따로 띄웁니다.
- 네이티브 선택 상자(`<select>`)의 펼친 목록과 브라우저의 확인 창은 화면 그림에 나오지 않습니다.

## 문서에 그림 넣기

문서에는 문서와 같은 언어의 다크 그림 한 장을 블록으로, 제 크기대로 넣습니다. 쪽 폭보다 좁은 그림은 그 픽셀 폭으로, 넓은 그림은 쪽 폭 전체로 나옵니다. `themes: ['light', 'dark']`로 표시한 그림만 라이트·다크 한 쌍의 블록으로 넣고, 표시는 문서에서 테마 자체를 설명하는 곳에 쓰는 그림에만 붙입니다. 블록은 손으로 쓰지 않고 도구로 만듭니다.

```
node scripts/docs/embed.js               옛 형식 그림 줄을 블록(다크 한 장, 표시한 그림은 한 쌍)으로 바꾸고, 표시가 바뀐
                                         그림의 블록 종류를 바꾸고, 언어 전환 줄을 넣음
node scripts/docs/embed.js --relayout    그림 폭이 바뀐 뒤 블록의 폭과 배치를 다시 계산
npm run docs:check                       두 언어판의 구조·링크·그림을 검사
```

- 한국어 문서에 `![설명](../images/<이름>.png)` 한 줄을 쓰고 `embed.js`를 돌리면 `images/ko/dark` 블록(표시한 그림은 `images/ko/light`·`images/ko/dark` 블록)이 됩니다. 영어 문서도 같은 방식으로 `images/en/` 블록이 됩니다.
- 그림을 더하거나 바꾸면 한국어판과 영어판 문서에 같은 순서로 넣습니다. `npm run docs:check`는 그림 순서가 다르거나, 그림이 없거나(두 언어의 다크, 표시한 그림은 라이트도), 블록 종류가 그림의 표시와 맞지 않거나, `docs/images`의 PNG를 어느 문서나 그림 목록도 쓰지 않으면 오류로 알립니다.
- 이 설명서를 고칠 때도 한국어판(`README.ko.md`)과 영어판(`README.md`)을 함께 고치고 `npm run docs:stamp`로 기록합니다.

## 파일

| 파일 | 하는 일 |
|---|---|
| `capture.js` | 언어마다 전체 순서(드라이브·서버·시연 자료·촬영·정리)와 언어별 그림 목록 쓰기 |
| `shots.js` | 그림 목록(선언형)과 한국어 그림 목록의 글 |
| `shots.en.js` | 영어 그림 목록의 글(그림 이름별) |
| `world.js` | 가상 프로젝트 파일, 요청 글, 가짜 모델의 시나리오 (한국어 세계와 영어 세계) |
| `ui.js` | 실행 언어의 화면 글자(영어 사전에서 찾음. 수·메모 표식은 제품과 같이 다룸) |
| `demo-cli.js` | 가짜 claude/codex/agy (시나리오를 실제 CLI 출력 형식으로 흉내) |
| `demo-server.js` | 컴퓨터 이름 등을 중립값으로 바꾸고 등록부 시드를 막은 뒤 서버를 띄우는 래퍼 |
| `cdp.js` | 헤드리스 Edge와 DevTools 프로토콜 |
