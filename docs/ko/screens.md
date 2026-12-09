# 화면 안내

[English](../en/screens.md) | **한국어**

> 기준: 2026-12-09 · 1.1.0

ACC Studio에는 화면이 다섯 개 있습니다. 대화창(`/`), 작업 기록(`/versions`), 자동 백업(`/backup`), 다기기 클러스터(`/cluster`), 그리고 다른 기기에서 처음 들어올 때 나오는 로그인 화면(`/login`)입니다.
이 문서는 각 화면에서 어디에 무엇이 있는지를 그림과 번호로 보여 줍니다. 자세한 사용법은 영역마다 걸어 둔 문서에 있습니다.

그림은 모두 시연용 서버에서 찍었습니다. 가상의 작은 프로젝트(`W:\shop-cart`, 장바구니 합계 계산)와 가짜 CLI가 내는 모델 답을 썼고, 컴퓨터 이름은 `DEMO-PC`입니다. 실제 모델 호출이나 실제 기록은 없습니다. 그림마다 라이트·다크 두 테마를 함께 실었습니다. 한국어 문서에는 한국어 화면을, 영어 문서에는 영어 화면을 찍은 그림을 넣었습니다. 그림 목록은 [그림 목록](../images/ko/catalog.md)에, 그림을 다시 만드는 방법은 [`scripts/docs-shots/README.md`](../../scripts/docs-shots/README.md)에 있습니다.

## 목차

- [화면 한눈에 보기](#화면-한눈에-보기)
- [대화창](#대화창)
  - [전체 구성](#전체-구성)
  - [위쪽 줄](#위쪽-줄)
  - [대화 목록](#대화-목록)
  - [고른 대화의 줄과 「대화 메뉴 ▾」](#고른-대화의-줄과-대화-메뉴-)
  - [입력줄](#입력줄)
  - [대화 영역의 카드](#대화-영역의-카드)
  - [승인 카드](#승인-카드)
  - [서랍 패널](#서랍-패널)
  - [확인 창과 글 입력 창](#확인-창과-글-입력-창)
  - [휴대폰 폭과 어두운 테마](#휴대폰-폭과-어두운-테마)
  - [대화창에서 볼 수 없는 것](#대화창에서-볼-수-없는-것)
- [로그인 화면](#로그인-화면)
- [작업 기록](#작업-기록)
  - [대화별 통합 기록](#대화별-통합-기록)
  - [턴 카드 안에서 보는 것](#턴-카드-안에서-보는-것)
  - [프로젝트별 타임라인](#프로젝트별-타임라인)
  - [턴 상세](#턴-상세)
  - [작업 기록에 남는 것과 남지 않는 것](#작업-기록에-남는-것과-남지-않는-것)
- [자동 백업](#자동-백업)
- [다기기 클러스터](#다기기-클러스터)
- [관련 문서](#관련-문서)
- [근거 코드](#근거-코드)

## 화면 한눈에 보기

| 화면 | 주소 | 이 PC에서 | 로그인한 다른 기기에서 |
|---|---|---|---|
| 대화창 | `/` | 비밀번호 없이 열림 | 비밀번호로 로그인한 뒤 열림(로그인은 30일 유지) |
| 로그인 화면 | `/login` | 나오지 않음 | 로그인하지 않은 기기가 `/`를 열면 이리로 보내짐 |
| 작업 기록 | `/versions` | 열림 | 열림. 서버를 `WORK_ALLOW_REMOTE=0`으로 띄우면 이 PC에서만 열림 |
| 다기기 클러스터 | `/cluster` | 열림 | 작업 기록과 같음 |
| 자동 백업 | `/backup` | 열림 | 화면은 열리지만 백업 상태 읽기와 설정은 이 PC에서만 됨(NAS 코디네이터로 띄운 서버는 예외) |

- 서버는 기본으로 이 PC 안에서만 접속을 받습니다. 다른 기기는 `--lan`으로 띄우거나 프록시·터널을 거칠 때만 들어올 수 있습니다. 자세한 것은 [security.md](security.md)에 있습니다.
- 대화창에서도 몇 가지는 이 PC에서 연 창에서만 됩니다: 승인 카드의 「항상 허용」, 「터미널로」·「앱에서 열기」, 「비밀번호 새로 만들기」, 「서버 다시 시작」.
- 작업 기록 화면은 작업 버전 저장소가 켜져 있을 때만 열립니다(`WORK_VERSIONS_DISABLE=1`이면 꺼짐). [settings-env.md](settings-env.md)를 보세요.

## 대화창

주소 `/`. Claude·Codex·Antigravity에 요청을 보내고 답을 보는 기본 화면입니다.

### 전체 구성

<p align="center">
  <img src="../images/ko/light/chat-overview.png" alt="대화창 전체 (라이트)"><br>
  <img src="../images/ko/dark/chat-overview.png" alt="대화창 전체 (다크)">
</p>

1. **기록 검색**과 「필터」: 화면에 보이는 기록을 글자로 찾고, 보이는 모델·사용자 입력을 고르거나 폴더·컴퓨터로 좁힙니다.
2. **구독 한도 표시**: 모델마다 5시간 창과 주간 창의 사용률입니다. 누르면 📊 사용량 패널이 열립니다.
3. **「도구 ▾」**: 다른 화면으로 가는 링크와 여러 패널을 여는 메뉴입니다.
4. **⚙ 설정**: 설정 패널을 엽니다.
5. **대화 목록**: 「＋ 새 대화」, 「대화 찾기」, 고정·날짜별로 묶인 대화들.
6. **고른 대화의 줄**: 대화를 고르면 대화 영역 위에 뜹니다. 이름, 🔍 자동 검토, 「대화 메뉴 ▾」, 「전체 보기」가 있습니다.
7. **대화 영역**: 요청 카드와 답변 카드가 시간 순서로 쌓입니다.
8. **입력줄**: 받는 모델, 모델·강도·권한, 「옵션 ▾」, 입력칸, 폴더 줄.
9. **서랍 패널**: 오른쪽에 한 번에 하나씩 열립니다(그림은 📊 사용량).

대화를 고르지 않으면 「전체 보기 (모든 모델)」 상태입니다. 모든 대화의 기록이 섞여 보이고, 「필터」의 폴더·컴퓨터 선택이 이때만 쓰입니다.

### 위쪽 줄

<p align="center">
  <img src="../images/ko/light/chat-menu-tools.png" alt="「도구 ▾」 메뉴 (라이트)" width="29%">
  <img src="../images/ko/dark/chat-menu-tools.png" alt="「도구 ▾」 메뉴 (다크)" width="29%">
</p>

「도구 ▾」에 있는 것:

- 「작업 기록 · 턴별 변경 이력」 → [작업 기록](#작업-기록) 화면
- 「다기기 클러스터 · NAS · 프로젝트」 → [다기기 클러스터](#다기기-클러스터) 화면
- 「자동 백업 · 암호 금고」 → [자동 백업](#자동-백업) 화면
- 📊 사용량, ⏰ 예약, 🤝 팀, 🗂 프로젝트, 🛡 Codex 승인, 🔑 접속 → [서랍 패널](#서랍-패널)
- 「⎋ 로그아웃」: 다른 기기에서 연 창에만 나옵니다(이 PC에서 연 창에는 없습니다). 누르면 그 기기만 로그아웃되고 로그인 화면으로 갑니다.
- 맨 아래 줄: 서버와의 연결 상태(기록 수, 마지막 갱신 시각).

🔑 접속은 이 PC에서 연 창이고, 서버를 `--lan`이나 프록시 모드로 띄웠거나 해시 비밀번호 방식일 때만 메뉴에 나옵니다.

<p align="center">
  <img src="../images/ko/light/chat-menu-filter.png" alt="「필터」 메뉴 (라이트)"><br>
  <img src="../images/ko/dark/chat-menu-filter.png" alt="「필터」 메뉴 (다크)">
</p>

「필터」는 보이는 항목(Claude 답변, Codex 답변, Antigravity 답변, 사용자 입력)을 켜고 끄며, 전체 보기에서 폴더와 컴퓨터로 좁힙니다. 하나라도 걸러 두면 단추가 「필터 · N」으로 바뀝니다.

<p align="center">
  <img src="../images/ko/light/chat-limits.png" alt="구독 한도 표시 (라이트)"><br>
  <img src="../images/ko/dark/chat-limits.png" alt="구독 한도 표시 (다크)">
</p>

한도 표시는 각 도구가 마지막으로 알려 준 값입니다. 숫자에 마우스를 올리면 기록 시각이 나옵니다. 값이 어디서 오는지는 [features.md](features.md)를 보세요.

새 화면 버전이 나오면 위쪽 줄에 「⟳ 새 버전 · 새로고침」이 나타납니다. 누르면 쓰던 글과 고른 대화를 그대로 두고 새로 읽습니다.

### 대화 목록

<p align="center">
  <img src="../images/ko/light/chat-conv-list.png" alt="대화 목록 (라이트)" width="36%">
  <img src="../images/ko/dark/chat-conv-list.png" alt="대화 목록 (다크)" width="36%">
</p>

- 맨 위 「＋ 새 대화」는 이 폴더의 이전 세션에 잇지 않고 새 대화를 엽니다.
- 「대화 찾기」는 제목·폴더·세션 id로 찾습니다(Ctrl+K).
- 대화는 「고정」, 「오늘」, 「어제」, 「지난 7일」, 「지난 30일」, 「그 이전」으로 묶입니다.
- 한 줄에는 모델 꼬리표(Claude·Codex·Antigravity), 이름, 🎭 역할, 첫 요청, 📁 폴더, 마지막 시각, 기록 수, 「교차 대화」(두 모델 이상), 「이 창에서 만듦」이 나옵니다.
- 답을 만드는 중인 대화는 이름 앞에 움직이는 점이 붙습니다. 아직 보지 않은 답이 있으면 숫자가 붙고, 「모두 읽음」으로 지웁니다.

<p align="center">
  <img src="../images/ko/light/chat-conv-list-search.png" alt="대화 찾기와 숨긴 대화 (라이트)" width="35%">
  <img src="../images/ko/dark/chat-conv-list-search.png" alt="대화 찾기와 숨긴 대화 (다크)" width="35%">
</p>

「숨긴 대화」를 켜면 목록에서 숨긴 대화가 「(숨김)」 표시와 함께 다시 보입니다.

<p align="center">
  <img src="../images/ko/light/chat-conv-menu.png" alt="대화 항목의 ⋮ 메뉴 (라이트)" width="49%">
  <img src="../images/ko/dark/chat-conv-menu.png" alt="대화 항목의 ⋮ 메뉴 (다크)" width="49%">
</p>

항목에 마우스를 올리면 그 줄 오른쪽 아래에 ✏️(이름 바꾸기)·📌(고정)·🗄(숨기기)·⋮가 나옵니다. 고른 대화의 줄에는 이 단추들이 늘 보입니다. ⋮에는 「📋 이 대화의 작업 기록」, 「🔀 턴별 변경 이력 (diff)」, 이름 바꾸기, 고정, 숨기기가 있습니다.

### 고른 대화의 줄과 「대화 메뉴 ▾」

<p align="center">
  <img src="../images/ko/light/chat-banner.png" alt="고른 대화의 줄 (라이트)"><br>
  <img src="../images/ko/dark/chat-banner.png" alt="고른 대화의 줄 (다크)">
</p>

대화를 고르면 대화 영역 맨 위(위쪽 줄 바로 아래, 기록 위)에 이 줄이 붙어 있고, 기록을 스크롤해도 그 자리에 남습니다. 다른 문서에서 「대화 위 띠」, 「머리띠」, 「머리줄」이라고 부르는 것이 이 줄입니다. 모델 꼬리표와 이름, 폴더·세션 수·첫 요청, 그리고 지금 받는 모델이 이 대화를 어떻게 잇는지가 나옵니다(예: 다른 모델이면 「…가 이 대화를 읽고 새로 이어 답합니다(교차 대화)」).

- 「🔍 자동 검토」: 답이 끝날 때마다 다른 모델이 검토하게 합니다(끔 · Codex가 검토 · Claude가 검토 · Antigravity가 검토 · Claude·Codex 서로 검토).
- 「✕ 전체 보기」: 선택을 풀고 모든 대화의 기록을 봅니다.

<p align="center">
  <img src="../images/ko/light/chat-banner-menu.png" alt="「대화 메뉴 ▾」 (라이트)"><br>
  <img src="../images/ko/dark/chat-banner-menu.png" alt="「대화 메뉴 ▾」 (다크)">
</p>

「대화 메뉴 ▾」에 있는 것: 이름 바꾸기, 📋 작업 기록, 고정, 숨기기, 내보내기 (.md), 요약, 📸 스냅샷, 검토 설정, 🔀 포크, 📨 전달, 🎭 역할, 🗂 프로젝트, 그리고 「다른 곳에서 열기」 아래의 「Claude 터미널로」·「Codex 터미널로」·「Antigravity 터미널로」·「Claude 앱으로 넘기기」(또는 「Claude 앱에서 열기」)·「Codex 앱에서 열기」. 대화에 있는 모델의 항목만 나옵니다. 휴대폰 폭에서는 🔍 자동 검토 선택도 이 메뉴 안으로 들어갑니다.
각 항목의 쓰임은 [features.md](features.md)에 있습니다.

### 입력줄

<p align="center">
  <img src="../images/ko/light/chat-composer.png" alt="입력줄 (라이트)"><br>
  <img src="../images/ko/dark/chat-composer.png" alt="입력줄 (다크)">
</p>

- **받는 모델**: 「Claude」, 「GPT (Codex)」, 「Antigravity」, 「여러 모델」. 「Antigravity」 버튼은 agy CLI가 설치되어 있지 않아도 숨지 않습니다(그때는 「여러 모델」의 선택, 답변 ⋯ 메뉴의 「…에게 검토시키기」, ⚙ 설정의 모델별 기본값에서만 빠집니다).
- **모델 · 강도**: 「기본」으로 두면 ⚙ 설정의 모델별 기본값을 씁니다.
- **권한**: 「안전 · 명령은 물어봄」, 「자동 · 묻지 않고 실행」, 「읽기만」, 「계획만」. 무엇이 달라지는지는 [permissions.md](permissions.md)를 보세요.
- **「옵션 ▾」**: 아래 그림.
- **보낼 대화**: 이 요청이 어느 대화로 들어가는지 알려 줍니다.
- **입력칸 아래 단추**: 📎 첨부(붙여넣기·끌어다 놓기도 됨), 📨 다른 대화로, 🎤 음성 입력(지원하는 브라우저에서만), 「권한·폴더 ▾」(휴대폰 폭에서 접힌 줄을 펼침), 「보내기」. 작업이 돌고 있으면 「모두 중단」이 나옵니다.
- **폴더 줄**: 📁 작업 폴더(절대 경로), 「이어서」(이 폴더의 이전 세션에 이어 보냄), 이어 갈 세션, 「새 대화」, 「📌 지시문」(고정 지시문이 붙고 있으면 「📌 지시문 적용 중」).

<p align="center">
  <img src="../images/ko/light/chat-mode-list.png" alt="「권한」 칸의 네 가지 선택지 (라이트)"><br>
  <img src="../images/ko/dark/chat-mode-list.png" alt="「권한」 칸의 네 가지 선택지 (다크)">
</p>

「권한」의 네 선택지입니다. 펼친 선택 목록은 화면 그림에 나오지 않아, 이 그림만 선택 상자를 목록 모양으로 바꿔 찍었습니다.

<p align="center">
  <img src="../images/ko/light/chat-composer-attach.png" alt="첨부한 파일 (라이트)"><br>
  <img src="../images/ko/dark/chat-composer-attach.png" alt="첨부한 파일 (다크)">
</p>

📎로 파일을 고르거나, 붙여넣거나, 끌어다 놓으면 입력줄 맨 위에 첨부 칩(그림 미리보기, 이름, 크기, ×)이 나옵니다. 보내면 요청 끝에 첨부 파일 목록이 붙고 모델이 그 파일을 읽습니다. 한 번에 10개까지, 파일 하나는 25MB까지 받습니다.

<p align="center">
  <img src="../images/ko/light/chat-composer-options.png" alt="「옵션 ▾」 (라이트)"><br>
  <img src="../images/ko/dark/chat-composer-options.png" alt="「옵션 ▾」 (다크)">
</p>

「옵션 ▾」에는 울트라코드(Claude 다중 에이전트 허용, 한도를 많이 씀), 📸 스냅샷, 🗣 토론 모드가 있습니다.

<p align="center">
  <img src="../images/ko/light/chat-composer-multi.png" alt="「여러 모델」을 고른 입력줄 (라이트)"><br>
  <img src="../images/ko/dark/chat-composer-multi.png" alt="「여러 모델」을 고른 입력줄 (다크)">
</p>

「여러 모델」을 누르면 모델 이름 단추가 넣고 빼는 선택으로 바뀌고(✓ 표시), 받는 모델마다 모델·강도 선택이 따로 나옵니다. 둘 이상 골라야 보낼 수 있습니다. 같은 요청이 한 대화로 들어가 모델마다 답합니다.

<p align="center">
  <img src="../images/ko/light/chat-debate.png" alt="토론 모드 (라이트)"><br>
  <img src="../images/ko/dark/chat-debate.png" alt="토론 모드 (다크)">
</p>

🗣 토론 모드를 켜면 입력줄 위에 토론 줄이 나옵니다. 「먼저 말할 모델」, 「상대」, 「왕복」 횟수, 「방식」(반박·검증 / 협력·보완), 「도구」(말로만 / 읽기 허용 / 작업 허용)를 고르고, 입력칸의 글을 주제로 「토론 시작」을 누릅니다. 총 턴 수와 이어 쓸 대화가 줄 안에 표시됩니다.

<p align="center">
  <img src="../images/ko/light/chat-new.png" alt="새 대화 (라이트)"><br>
  <img src="../images/ko/dark/chat-new.png" alt="새 대화 (다크)">
</p>

「＋ 새 대화」를 누르면 대화 영역에 새 대화 안내가 나옵니다. 폴더 줄에는 새 대화가 들어갈 프로젝트(🗂 …)가 나오고, 눌러서 바꿀 수 있습니다. 같은 폴더를 다른 프로젝트의 대화가 쓰고 있으면 그 아래에 경고와 「새 폴더 만들기」가 나옵니다. 프로젝트는 [projects.md](projects.md)를 보세요.

<p align="center">
  <img src="../images/ko/light/chat-new-project.png" alt="새 대화에서 다른 프로젝트를 고른 뒤의 폴더 경고 (라이트)"><br>
  <img src="../images/ko/dark/chat-new-project.png" alt="새 대화에서 다른 프로젝트를 고른 뒤의 폴더 경고 (다크)">
</p>

「🗂 … ▾」를 누르면 「새 대화의 프로젝트」 메뉴(폴더 기준, 프로젝트 목록)가 열립니다. 그림은 다른 프로젝트를 골라 폴더 경고가 나온 모습입니다.

### 대화 영역의 카드

**요청 카드**

<p align="center">
  <img src="../images/ko/light/chat-card-user.png" alt="요청 카드 (라이트)"><br>
  <img src="../images/ko/dark/chat-card-user.png" alt="요청 카드 (다크)">
</p>

오른쪽에 붙는 카드입니다. 맨 위에 「보낸 사람 → 받은 모델」과 시각이 나옵니다. 보낸 사람은 「사용자」 말고도 「🔁 다른 모델이 맡김」, 「🤖 다른 대화의 모델」, 「🔍 자동 검토」, 「🗣 토론」일 수 있습니다. 울트라코드를 켜고 보낸 요청에는 「⚡ 울트라코드」가 붙습니다. ⧉는 내용 복사, ⋯는 이 턴의 메뉴입니다.

**답변 카드와 ⋯ 메뉴**

<p align="center">
  <img src="../images/ko/light/chat-card-answer-menu.png" alt="답변 카드와 ⋯ 메뉴 (라이트)"><br>
  <img src="../images/ko/dark/chat-card-answer-menu.png" alt="답변 카드와 ⋯ 메뉴 (다크)">
</p>

답변 카드의 ⋯ 메뉴에는 「(다른 모델)에게 검토시키기」, 「이어가기 명령 복사」, 「터미널로」, 「바뀐 파일」, 「⏪ 되돌리기」, 「🔀 여기서 포크」, 「📨 다른 대화로」, 「🔁 같은 요청 다시 넣기」, 「📋 작업 기록」이 있습니다(요청 카드에는 「✏️ 입력칸에 다시 넣기」). 대화를 고르지 않은 전체 보기에서는 「이 대화 선택」도 나옵니다. 긴 답은 접혀 있고 「전체 보기」로 펼칩니다.

**작업 과정**

<p align="center">
  <img src="../images/ko/light/chat-steps-closed.png" alt="작업 과정 접힘 (라이트)"><br>
  <img src="../images/ko/dark/chat-steps-closed.png" alt="작업 과정 접힘 (다크)">
</p>

이 창에서 보낸 턴의 답변 카드에는 맨 위에 「▶ 작업 과정 · N단계 · 걸린 시간」 줄이 붙습니다. 맨 아래 「📝 바뀐 파일」 줄은 그 턴에 바뀐 파일과 「작업 기록 ↗」 링크입니다.

<p align="center">
  <img src="../images/ko/light/chat-steps-open.png" alt="작업 과정 펼침 (라이트)"><br>
  <img src="../images/ko/dark/chat-steps-open.png" alt="작업 과정 펼침 (다크)">
</p>

누르면 단계가 한 줄씩 펼쳐집니다. 앞의 기호가 종류입니다: ✻ 생각, ❝ 중간 발언, ❯ 명령, ▤ 읽기, ⌕ 찾기, ✎ 수정, ◎ 웹, ⇄ 연결(하위 에이전트·창 도구), ⚙ 그 밖의 도구, ✕ 실패, ■ 중단. 줄을 누르면 그 줄의 전체 내용이 보입니다. 머리줄에는 종류별 개수(명령 2 · 읽기 1 · …)와 실패 수가 붙습니다. 도구에 넘긴 입력과 돌려받은 출력 전체는 [작업 기록](#턴-카드-안에서-보는-것)의 「수행 단계」에서 봅니다.

<p align="center">
  <img src="../images/ko/light/chat-changed-files-diff.png" alt="바뀐 파일과 diff (라이트)"><br>
  <img src="../images/ko/dark/chat-changed-files-diff.png" alt="바뀐 파일과 diff (다크)">
</p>

「📝 바뀐 파일」의 파일 이름을 누르면 카드 안에 그 파일의 diff가 열립니다. 「크게 보기 ↗」는 작업 기록 화면으로, 「닫기」는 diff를 닫습니다.

**실행 중인 카드**

<p align="center">
  <img src="../images/ko/light/chat-card-running.png" alt="실행 중인 카드 (라이트)"><br>
  <img src="../images/ko/dark/chat-card-running.png" alt="실행 중인 카드 (다크)">
</p>

답을 만드는 동안 카드 머리에 「(모델) · 진행 중 N초」가 나오고, 폴더, 모델, 📌 지시문, 🎭 역할 같은 표시와 「중단」 단추가 붙습니다. 「작업 중 · …」 줄을 펼치면 지금까지의 단계가 보이고, 지금 하는 일이 줄 끝에 나옵니다. 차례를 기다리는 턴은 「대기 중」과 「대기 N번째」, 「⚡ 바로 실행」이 나옵니다.

**실패한 카드**

<p align="center">
  <img src="../images/ko/light/chat-card-failed.png" alt="실패한 카드 (라이트)"><br>
  <img src="../images/ko/dark/chat-card-failed.png" alt="실패한 카드 (다크)">
</p>

실패한 턴은 「(모델) · 실패」와 맨 아래 ⚠ 오류 문구가 나옵니다. 작업 과정에서 실패한 단계는 ✕로 표시됩니다. 이 카드는 지금 열려 있는 창에서 그 턴을 지켜볼 때 나오는 것입니다(아래 [대화창에서 볼 수 없는 것](#대화창에서-볼-수-없는-것)).

**알림 묶음**

<p align="center">
  <img src="../images/ko/light/chat-notes.png" alt="알림 묶음 (라이트)"><br>
  <img src="../images/ko/dark/chat-notes.png" alt="알림 묶음 (다크)">
</p>

같은 대화를 쓰는 다른 모델이 작업 중에 남긴 알림은 「💬 알림」 카드로 나오고, 이어지면 「💬 알림 N개」 한 줄로 접힙니다. 누르면 펼쳐집니다. 알림은 모델이 쓰는 내부 도구(leave_note)로 남깁니다. [agent-tools.md](agent-tools.md)를 보세요.

<p align="center">
  <img src="../images/ko/light/chat-note-received.png" alt="다른 대화에서 온 알림 (라이트)"><br>
  <img src="../images/ko/dark/chat-note-received.png" alt="다른 대화에서 온 알림 (다크)">
</p>

다른 대화의 모델이 남긴 알림도 받은 대화에 「💬 알림」 카드로 들어옵니다. 본문 앞에 `[알림 · '보낸 대화'의 모델]`이 붙습니다.

**여러 모델의 답**

<p align="center">
  <img src="../images/ko/light/chat-multi-answers.png" alt="여러 모델 답 나란히 (라이트)"><br>
  <img src="../images/ko/dark/chat-multi-answers.png" alt="여러 모델 답 나란히 (다크)">
</p>

한 요청을 여러 모델에 보내면 요청 카드는 하나(「사용자 → Claude · Codex · Antigravity」)이고, 답은 「같은 요청에 대한 답 N개」로 나란히 놓입니다. 「☰ 위아래로 보기」와 「⇄ 나란히 보기」로 바꿉니다(이 기기에 기억됨).

**위임**

<p align="center">
  <img src="../images/ko/light/chat-delegation.png" alt="위임 요청과 결과 (라이트)"><br>
  <img src="../images/ko/dark/chat-delegation.png" alt="위임 요청과 결과 (다크)">
</p>

모델이 같은 대화의 다른 모델에게 일을 맡기면 「🔁 다른 모델이 맡김 → (모델)」 요청 카드가 생기고, 맡은 모델의 답이 그 아래에 붙습니다. 맡긴 모델은 그 결과를 받아 자기 답을 이어 씁니다. 위임 지시 전문이 요청 카드에 그대로 보입니다. 자세한 것은 [agent-tools.md](agent-tools.md)에 있습니다.

**자동 검토**

<p align="center">
  <img src="../images/ko/light/chat-review.png" alt="자동 검토 턴 (라이트)"><br>
  <img src="../images/ko/dark/chat-review.png" alt="자동 검토 턴 (다크)">
</p>

🔍 자동 검토를 켠 대화에서는 답이 끝날 때마다 「🔍 자동 검토 → (검토 모델)」 요청과 검토 답이 붙습니다. 검토 지시문과 검토 모델은 [검토 설정 패널](#서랍-패널)에서 정합니다.

### 승인 카드

권한이 「안전」인 턴이 허락이 필요한 일을 하려 하면 대화 영역 아래에 노란 「⚠ 승인 요청 · (모델)」 카드가 뜹니다. 10분 안에 답하지 않으면 거부됩니다. 자세한 규칙은 [permissions.md](permissions.md)에 있습니다.

<p align="center">
  <img src="../images/ko/light/chat-live-approval.png" alt="실행 중인 턴과 그 턴의 승인 카드 (라이트)"><br>
  <img src="../images/ko/dark/chat-live-approval.png" alt="실행 중인 턴과 그 턴의 승인 카드 (다크)">
</p>

승인을 기다리는 동안 그 턴의 진행 카드는 「진행 중」으로 남고, 승인 카드는 그 아래에 붙습니다.

<p align="center">
  <img src="../images/ko/light/chat-approval-command.png" alt="명령 승인 카드 (라이트)"><br>
  <img src="../images/ko/dark/chat-approval-command.png" alt="명령 승인 카드 (다크)">
</p>

명령 승인 카드: 실행하려는 도구(여기서는 Bash)와 명령, 「전체 입력 보기」, 그리고 「허용」 · 「이 작업에서 같은 도구 계속 허용」 · 「거부」.

<p align="center">
  <img src="../images/ko/light/chat-approval-settings.png" alt="설정 변경 승인 카드 (라이트)"><br>
  <img src="../images/ko/dark/chat-approval-settings.png" alt="설정 변경 승인 카드 (다크)">
</p>

「설정 변경」 카드: 모델이 창의 설정을 바꾸려 할 때 뜹니다. 바꿀 설정과 전후 값이 나옵니다. 모델이 바꿀 수 있는 설정은 [agent-settings.md](agent-settings.md)를 보세요.

<p align="center">
  <img src="../images/ko/light/chat-approval-merge.png" alt="분기 합치기 승인 카드 (라이트)"><br>
  <img src="../images/ko/dark/chat-approval-merge.png" alt="분기 합치기 승인 카드 (다크)">
</p>

「분기 합치기」 카드: 모델이 작업 분기에서 고친 내용을 프로젝트 폴더에 합치려 할 때 뜹니다. 어느 분기를 어느 폴더에 합치는지, 바뀌는 파일, 시험·보안·설정 파일이 들어 있는지가 나옵니다.

Codex가 앱 서버 방식으로 물을 때는 질문마다 고를 답이 따로 붙은 카드가 뜹니다(파일 변경, 샌드박스 밖 실행, 추가 권한 등). 「항상 허용」은 이 PC에서 연 창에만 나옵니다. 답한 카드는 결과(✅/⛔)를 몇 초 보여 준 뒤 사라집니다.

### 서랍 패널

패널은 오른쪽 서랍에 한 번에 하나씩 열리고, 각 패널의 「닫기」로 닫습니다. 휴대폰 폭에서는 화면 전체를 덮습니다.

| 패널 | 여는 곳 | 하는 일 | 자세히 |
|---|---|---|---|
| ⚙ 설정 | 위쪽 줄 ⚙ | 화면 언어, 모델별 기본값, 처음 열었을 때의 선택, 동작, 모델 간 전달·위임 제한, 커밋 표기, 이 기기 | [settings.md](settings.md) |
| 📊 사용량 | 「도구 ▾」, 한도 표시 | 구독 한도, 턴·토큰, API 환산액, 일별 턴 수, 모델별 합계 | [features.md](features.md) |
| ⏰ 예약 | 「도구 ▾」 | 정한 시각의 지시 실행, 일일 다이제스트 | [features.md](features.md) |
| 🤝 팀 | 「도구 ▾」 | 역할을 가진 대화 묶음에 한 작업을 나눠 맡김 | [features.md](features.md) |
| 🗂 프로젝트 | 「도구 ▾」, 「대화 메뉴 ▾」 | 폴더 묶음, 대화별 프로젝트 지정, 메모리 폴더 충돌 | [projects.md](projects.md) |
| 🛡 Codex 승인 | 「도구 ▾」 | Codex 승인을 카드로 받을지, 항상 허용한 항목 | [permissions.md](permissions.md) |
| 🔑 접속 | 「도구 ▾」 | 다른 기기 비밀번호, 로그인 관리 | [security.md](security.md) |
| 📌 고정 지시문 | 폴더 줄 「📌 지시문」 | 모든 요청 앞에 붙는 전역·폴더 지시문 | [features.md](features.md) |
| 📸 스냅샷 | 「옵션 ▾」, 「대화 메뉴 ▾」 | 턴 전 상태 목록과 되돌리기 | [features.md](features.md) |
| 자동 검토 설정 | 「대화 메뉴 ▾」 → 「검토 설정」 | 검토 권한·모델·지시문 | [features.md](features.md) |
| 📨 다른 대화로 전달 | 📨 단추, 답변 ⋯ 메뉴, 「대화 메뉴 ▾」 → 「전달」 | 내용과 지시를 다른 대화의 새 턴으로 보냄 | [features.md](features.md) |
| 🎭 역할 | 「대화 메뉴 ▾」 → 「역할」 | 대화의 역할 이름과 역할 지시문 | [features.md](features.md) |

<p align="center">
  <img src="../images/ko/light/chat-panel-settings.png" alt="⚙ 설정 (라이트)" width="49%">
  <img src="../images/ko/dark/chat-panel-settings.png" alt="⚙ 설정 (다크)" width="49%">
</p>

⚙ 설정: 「🌐 화면 언어 · Language」(자동 · Auto, 한국어, English), 「모델별 기본값」(Claude·Codex·Antigravity의 모델과 강도), 「창을 처음 열었을 때」(받는 모델, 권한, 작업 폴더), 「동작」(이름 없는 새 대화에 제목 붙이기, 동시 실행, 새 세션 기준), 「모델 간 전달·위임」(단계 제한, 턴당 횟수, 남길 5시간·주간 한도 %), 「커밋 표기」(작성자, 모델을 공동 작성자로 적기, 커밋 주인), 「이 기기」(턴이 끝나면 알림, 화면 테마). 바꾸면 바로 저장됩니다. 「이 기기」만 이 브라우저에 저장되고 나머지는 서버에 저장됩니다.

<p align="center">
  <img src="../images/ko/light/chat-panel-settings-lang.png" alt="⚙ 설정 · 화면 언어 (라이트)" width="49%">
  <img src="../images/ko/dark/chat-panel-settings-lang.png" alt="⚙ 설정 · 화면 언어 (다크)" width="49%">
</p>

패널 맨 위의 「🌐 화면 언어 · Language」 줄입니다. 「자동 · Auto」는 서버가 도는 컴퓨터의 언어를 따릅니다. 고른 값은 서버에 저장되어 모든 기기에 적용되고, 화면과 서버 안내만 바뀝니다. 모델에게 보내는 글과 대화 내용은 그대로입니다.

<p align="center">
  <img src="../images/ko/light/chat-panel-settings-commit.png" alt="⚙ 설정 · 커밋 표기 (라이트)" width="49%">
  <img src="../images/ko/dark/chat-panel-settings-commit.png" alt="⚙ 설정 · 커밋 표기 (다크)" width="49%">
</p>

「커밋 표기」 묶음입니다. 「작성자」에서 커밋의 작성자를 사용자(모델은 공동 작성자, 기본)로 할지 모델(사용자는 커미터·공동 작성자)로 할지 고르고, 「모델을 공동 작성자로 적기」와 「커밋 주인」(비우면 저장소의 git 설정)을 정합니다. 어느 모델을 쓰든 같은 설정이 적용됩니다. 자세한 것은 [projects.md](projects.md)에 있습니다.

<p align="center">
  <img src="../images/ko/light/chat-panel-usage.png" alt="📊 사용량 (라이트)" width="49%">
  <img src="../images/ko/dark/chat-panel-usage.png" alt="📊 사용량 (다크)" width="49%">
</p>

📊 사용량: 기간(오른쪽 위 선택) 동안의 모델별 구독 한도, 「턴 · 토큰」 표(오늘·7일·전체), 「최근 7일 API 환산액 · USD 추정」, 일별 턴 수 막대, 모델별 합계.

<p align="center">
  <img src="../images/ko/light/chat-panel-schedule.png" alt="⏰ 예약 (라이트)" width="49%">
  <img src="../images/ko/dark/chat-panel-schedule.png" alt="⏰ 예약 (다크)" width="49%">
</p>

⏰ 예약: 위는 「일일 다이제스트」(지난 24시간 기록을 요약, 「저장」·「지금 만들기」), 아래는 예약 목록(시각·요일·모델·폴더·대화 방식, 「끄기」·「지금 실행」·「편집」·「삭제」)과 「새 예약」. 시각은 한국 시간이고, 서버가 켜져 있어야 실행됩니다.

<p align="center">
  <img src="../images/ko/light/chat-panel-team.png" alt="🤝 팀 (라이트)" width="49%">
  <img src="../images/ko/dark/chat-panel-team.png" alt="🤝 팀 (다크)" width="49%">
</p>

🤝 팀 협업: 팀 목록(진행 방식, 정리 단계, 팀원 대화와 역할, 「실행」·「편집」·「삭제」)과 「새 팀」.

<p align="center">
  <img src="../images/ko/light/chat-panel-projects.png" alt="🗂 프로젝트 (라이트)" width="49%">
  <img src="../images/ko/dark/chat-panel-projects.png" alt="🗂 프로젝트 (다크)" width="49%">
</p>

🗂 프로젝트: 「선택한 대화」의 프로젝트 지정(대화를 고르고 열었을 때), 프로젝트 목록(이름·id·대화 수, 폴더와 역할, 「이름」·「상위」·「폴더 추가」·「삭제」·「빼기」), 「새 프로젝트」. Claude 메모리 폴더가 겹치는 폴더가 있으면 ⚠ 경고가 나옵니다.

<p align="center">
  <img src="../images/ko/light/chat-panel-projects-clash.png" alt="🗂 프로젝트 · 메모리 폴더 경고 (라이트)" width="49%">
  <img src="../images/ko/dark/chat-panel-projects-clash.png" alt="🗂 프로젝트 · 메모리 폴더 경고 (다크)" width="49%">
</p>

경고는 패널 안내 글 아래에 나오고, 겹치는 폴더와 그 프로젝트, 같이 쓰는 메모리 폴더 이름을 보여 줍니다.

<p align="center">
  <img src="../images/ko/light/chat-panel-codex.png" alt="🛡 Codex 승인 (라이트)" width="49%">
  <img src="../images/ko/dark/chat-panel-codex.png" alt="🛡 Codex 승인 (다크)" width="49%">
</p>

🛡 Codex 승인: 「Codex가 승인을 물을 때」(이 창의 카드로 받기 / 묻지 않고 거부 (예전 방식))와 「항상 허용한 항목」 목록.

<p align="center">
  <img src="../images/ko/light/chat-panel-access.png" alt="🔑 접속 (라이트)" width="49%">
  <img src="../images/ko/dark/chat-panel-access.png" alt="🔑 접속 (다크)" width="49%">
</p>

🔑 다른 기기 접속(평문 비밀번호 방식): 비밀번호와 「복사」, 로그인된 기기 수, 비밀번호 파일 위치, 같은 네트워크 주소(`--lan`일 때), 「비밀번호 새로 만들기 (모든 기기 로그아웃)」, 「서버 다시 시작」. 해시 비밀번호 방식이면 대신 비밀번호 변경, 비상 복구 코드 발급, 「다른 기기 모두 로그아웃」이 나옵니다.

<p align="center">
  <img src="../images/ko/light/chat-panel-access-hash.png" alt="🔑 접속 · 해시 방식 (라이트)" width="49%">
  <img src="../images/ko/dark/chat-panel-access-hash.png" alt="🔑 접속 · 해시 방식 (다크)" width="49%">
</p>

<p align="center">
  <img src="../images/ko/light/chat-panel-instructions.png" alt="📌 고정 지시문 (라이트)" width="49%">
  <img src="../images/ko/dark/chat-panel-instructions.png" alt="📌 고정 지시문 (다크)" width="49%">
</p>

📌 고정 지시문: 「모든 폴더에 적용 (전역)」, 「이 폴더만」(각각 사용 여부·적용할 모델·저장), 「지시문이 있는 폴더」 목록, 「지금 이 폴더에서 실제로 붙는 내용」. 공유 기록에는 요청 본문만 남습니다.

<p align="center">
  <img src="../images/ko/light/chat-panel-snapshots.png" alt="📸 스냅샷 (라이트)" width="49%">
  <img src="../images/ko/dark/chat-panel-snapshots.png" alt="📸 스냅샷 (다크)" width="49%">
</p>

📸 스냅샷: 폴더, 「턴 전 자동 스냅샷」 켜기, 「지금 스냅샷」, 그리고 턴마다 저장한 상태(시각, 모델, 요청, 「되돌리기」). 「직전과 같은 내용」은 바뀐 것이 없던 스냅샷입니다.

<p align="center">
  <img src="../images/ko/light/chat-panel-review.png" alt="자동 검토 설정 (라이트)" width="49%">
  <img src="../images/ko/dark/chat-panel-review.png" alt="자동 검토 설정 (다크)" width="49%">
</p>

자동 검토 설정: 「검토 권한」(기본 읽기만), 검토하는 모델마다 모델·강도, 「검토 지시문」(모든 대화 공통, `{who}` 자리에 답한 모델 이름), 「저장」.

<p align="center">
  <img src="../images/ko/light/chat-panel-relay.png" alt="📨 다른 대화로 전달 (라이트)" width="49%">
  <img src="../images/ko/dark/chat-panel-relay.png" alt="📨 다른 대화로 전달 (다크)" width="49%">
</p>

📨 다른 대화로 전달: 「받는 대화 고르기」(찾기와 목록), 「지시」, 「받는 모델」, 「권한」, 「보내기」. 받는 대화의 기록에는 「다른 대화에서 전달됨」으로 남습니다.

<p align="center">
  <img src="../images/ko/light/chat-panel-role.png" alt="🎭 역할 (라이트)" width="49%">
  <img src="../images/ko/dark/chat-panel-role.png" alt="🎭 역할 (다크)" width="49%">
</p>

🎭 역할: 「역할 이름」과 역할 지시문, 「저장」·「역할 지우기」. 이 대화로 보내는 요청 앞에 역할 안내가 붙고, 팀 실행에서 이 이름으로 표시됩니다.

### 확인 창과 글 입력 창

<p align="center">
  <img src="../images/ko/light/chat-dialog-confirm.png" alt="확인 창 (라이트)" width="49%">
  <img src="../images/ko/dark/chat-dialog-confirm.png" alt="확인 창 (다크)" width="49%">
</p>

대화의 프로젝트 지정, 폴더 등록, 프로젝트 삭제처럼 되돌리기 번거로운 일 앞에서는 한 번 더 묻는 창이 뜹니다. 「취소」 또는 「계속」을 누릅니다. Esc는 취소, Enter는 계속입니다.

<p align="center">
  <img src="../images/ko/light/chat-dialog-text.png" alt="글 입력 창 (라이트)" width="49%">
  <img src="../images/ko/dark/chat-dialog-text.png" alt="글 입력 창 (다크)" width="49%">
</p>

이름 바꾸기, 새 프로젝트 이름처럼 글을 받는 창입니다. 「취소」 또는 「확인」(Enter).

### 휴대폰 폭과 어두운 테마

<p align="center">
  <img src="../images/ko/light/chat-mobile.png" alt="휴대폰 폭 대화창 (라이트)" width="45%">
  <img src="../images/ko/dark/chat-mobile.png" alt="휴대폰 폭 대화창 (다크)" width="45%">
</p>

폭이 좁으면(640px 이하) 대화 목록은 ☰로 여닫고, 입력줄의 권한·옵션·폴더 줄은 접힙니다. 고른 대화의 줄에는 이름과 「대화 메뉴 ▾」, ✕만 남습니다.

<p align="center">
  <img src="../images/ko/light/chat-mobile-config.png" alt="휴대폰 폭 · 권한·폴더 펼침 (라이트)" width="45%">
  <img src="../images/ko/dark/chat-mobile-config.png" alt="휴대폰 폭 · 권한·폴더 펼침 (다크)" width="45%">
</p>

「권한·폴더 ▾」를 누르면 접힌 줄(모델·강도·권한·「옵션 ▾」, 폴더 줄)이 펼쳐집니다.

<p align="center">
  <img src="../images/ko/light/chat-mobile-list.png" alt="휴대폰 폭 · 대화 목록 (라이트)" width="45%">
  <img src="../images/ko/dark/chat-mobile-list.png" alt="휴대폰 폭 · 대화 목록 (다크)" width="45%">
</p>

<p align="center">
  <img src="../images/ko/light/chat-mobile-panel.png" alt="휴대폰 폭 · 패널 (라이트)" width="45%">
  <img src="../images/ko/dark/chat-mobile-panel.png" alt="휴대폰 폭 · 패널 (다크)" width="45%">
</p>

휴대폰 폭에서 패널은 화면 전체를 덮습니다.

화면 테마는 기본으로 시스템 설정을 따릅니다(「시스템 설정을 따름」). ⚙ 설정 → 「이 기기」 → 「화면 테마」에서 「밝게」·「어둡게」로 고정할 수 있고, 이 값은 이 브라우저에만 저장됩니다. 이 문서의 그림은 모두 라이트(위 또는 왼쪽)와 다크(아래 또는 오른쪽) 한 쌍으로 실었습니다.

### 대화창에서 볼 수 없는 것

- **「작업 과정」은 이 창에서 보낸 턴에만 있습니다.** 터미널이나 데스크톱 앱에서 직접 보낸 턴은 기록(요청과 답)만 보이고 작업 과정 줄이 없습니다. 대화를 고르지 않은 「전체 보기」에서도 작업 과정 줄은 붙지 않습니다.
- **「바뀐 파일」도 이 창에서 보낸 턴만 기록됩니다.** 기록이 없으면 「이 턴에 기록된 파일 변경이 없습니다(이 창에서 보낸 턴만 기록됩니다).」라고 나옵니다. 「⏪ 되돌리기」도 이 창에서 보낸 턴에만 됩니다.
- **실행 중·실패 카드는 지켜보는 동안만 있습니다.** 끝난 턴은 공유 기록(요청과 답)에서 다시 그려지므로, 창을 새로 열면 실패한 턴의 ⚠ 오류 문구는 대화창에 다시 나오지 않습니다. 이 창에서 돈 턴이면 작업 기록 화면의 그 턴 카드에서 결과와 오류를 볼 수 있습니다.
- 「📸 스냅샷」은 「턴 전 자동 스냅샷」이 켜져 있고 권한이 파일을 바꿀 수 있는 턴(안전·자동)일 때만 쌓입니다.
- 네이티브 선택 상자(모델·강도·권한 등)의 펼친 목록은 위 그림에 나오지 않습니다(「권한」 선택지 그림만 목록 모양으로 바꿔 찍었습니다).

## 로그인 화면

주소 `/login`. 이 PC가 아닌 기기가 처음 `/`를 열면 이 화면으로 보내집니다.

<p align="center">
  <img src="../images/ko/light/login.png" alt="로그인 화면 (라이트)" width="49%">
  <img src="../images/ko/dark/login.png" alt="로그인 화면 (다크)" width="49%">
</p>

비밀번호를 넣고 「들어가기」를 누르면 30일 동안 로그인이 유지됩니다. 10번 틀리면 그 주소는 15분 동안 잠깁니다. 해시 비밀번호 방식이면 「비밀번호를 잊으셨나요? 복구 코드로 재설정」 링크가 더 나옵니다. 이 화면은 테마와 관계없이 늘 어둡습니다. 자세한 것은 [security.md](security.md)를 보세요.

<p align="center">
  <img src="../images/ko/light/login-hash.png" alt="로그인 화면 · 해시 방식 (라이트)" width="49%">
  <img src="../images/ko/dark/login-hash.png" alt="로그인 화면 · 해시 방식 (다크)" width="49%">
</p>

## 작업 기록

주소 `/versions`. 대화창의 「도구 ▾ → 작업 기록 · 턴별 변경 이력」, 답변 카드의 「📋 작업 기록」, 「📝 바뀐 파일」 줄의 「작업 기록 ↗」에서 엽니다.
이 창에서 돈 턴마다 **보낸 요청과 맥락, 단계별 도구 입력·출력, 파일 변경(코드 전후 비교), 실행 이력**이 남고, 그 턴의 시작 전·종료 후 파일 상태로 다시 작업을 시작(분기)할 수 있습니다. 동작 원리는 [version-control.md](version-control.md)에 있습니다.

보기는 둘입니다. 「대화별 통합 기록」(기본)과 「프로젝트별 타임라인」입니다. 왼쪽 위 단추로 바꿉니다. 오른쪽 위에는 「화면 테마」, 「새로고침」, 「← 대화창」(보던 대화로 돌아감)이 있습니다. 폭이 900px 이하이면 왼쪽 목록은 ☰로 여닫습니다.

### 대화별 통합 기록

<p align="center">
  <img src="../images/ko/light/versions-overview.png" alt="작업 기록 · 대화별 통합 기록 (라이트)"><br>
  <img src="../images/ko/dark/versions-overview.png" alt="작업 기록 · 대화별 통합 기록 (다크)">
</p>

1. **보기 전환**: 「대화별 통합 기록」 · 「프로젝트별 타임라인」.
2. **검색**: 대화 이름·프로젝트로 찾습니다(Ctrl+K).
3. **대화 수와 실행 모델 거르기**: 「전체 실행 모델」 / Claude / Codex / Antigravity (Gemini).
4. **프로젝트 거르기**와 「코드 변경 있는 대화만」.
5. **대화 목록**: 이름, 모델 꼬리표, 「변경 N턴」(파일을 바꾼 턴 수), 프로젝트, 마지막 시각.
6. **고른 대화**: 이름과 「대화창 열기」.
7. **턴 거르기**: 「전체 턴 (N)」, 「코드 변경 턴만 (N)」, 프로젝트별.
8. **턴 카드**: 새 턴이 위에 옵니다. 40개씩 보이고 「이전 내역 더 보기」로 더 봅니다.
9. **화면 테마** · 「새로고침」 · 「← 대화창」.

<p align="center">
  <img src="../images/ko/light/versions-conv-list.png" alt="대화 목록과 거르기 (라이트)" width="36%">
  <img src="../images/ko/dark/versions-conv-list.png" alt="대화 목록과 거르기 (다크)" width="36%">
</p>

「코드 변경 있는 대화만」을 켜면 파일을 바꾼 턴이 있는 대화만 남습니다.

<p align="center">
  <img src="../images/ko/light/versions-conv-rows.png" alt="대화 줄 확대 (라이트)" width="35%">
  <img src="../images/ko/dark/versions-conv-rows.png" alt="대화 줄 확대 (다크)" width="35%">
</p>

프로젝트 이름표가 실선이면 등록한 프로젝트, 점선이면 등록하지 않은 폴더(자동 추적)입니다.

### 턴 카드 안에서 보는 것

<p align="center">
  <img src="../images/ko/light/versions-turn-card.png" alt="턴 카드 (라이트)"><br>
  <img src="../images/ko/dark/versions-turn-card.png" alt="턴 카드 (다크)">
</p>

턴 카드 머리줄에는 모델, 결과, 바뀐 프로젝트와 파일 수(예: 「shop-cart · 1」), 시각이 나옵니다. 결과 글자는 「성공」, 「실패·중단」, 「실행 완료」 같은 실행 결과이거나, 이 창에서 돌지 않은 턴이면 「대화 기록」·「요청 기록」입니다. 그 아래에 요청 글이 있고, 실패한 턴은 오류 문구가 빨갛게 나옵니다. 펼쳐 보는 칸은 셋입니다.

- 「응답 보기」: 그 턴의 답.
- 「📄 변경 Diff · 프로젝트 (N개 파일)」: 코드 전후 비교. 바뀐 파일이 없으면 「최종 파일 변경 없음」, 버전이 없고 도구가 알려 준 파일만 있으면 「도구가 보고한 파일 N개」가 나옵니다.
- 「수행 단계 N개」: 단계별 도구 입력과 출력.

**수행 단계**

<p align="center">
  <img src="../images/ko/light/versions-steps.png" alt="수행 단계 (라이트)"><br>
  <img src="../images/ko/dark/versions-steps.png" alt="수행 단계 (다크)">
</p>

「수행 단계」를 펼치면 도구 호출마다 명령창 모양의 상자가 하나씩 나옵니다.

- 상자 위쪽 굵은 글: 단계 이름(예: 「테스트 실행」, 「파일 수정 · cart.js」)과 걸린 시간. 실패면 「실패」, 종료 코드가 0이 아니면 「종료 코드 N」이 붙습니다.
- 상자 첫 칸(`>`로 시작): 도구에 넘긴 입력. 명령이면 명령 줄, 파일 읽기면 파일 경로와 읽은 줄 범위입니다.
- 수정 단계: 지운 줄(`-`, 빨강)과 넣은 줄(`+`, 초록). 새 파일은 넣은 줄만 나옵니다.
- 상자 아래 칸: 돌려받은 출력(명령 출력, 읽은 내용). 성공한 수정은 변경 내용이 더 많은 것을 말하므로 출력 칸을 생략합니다.
- 길면 앞뒤만 보이고 「길어서 앞뒤 일부만 보입니다 · 결과 N줄」과 「전체 보기」가 나옵니다.
- 생각·요약·중간 발언은 상자 없이 「생각」·「요약」·「중간 발언」 꼬리표와 글로 나옵니다.

<p align="center">
  <img src="../images/ko/light/versions-steps-long.png" alt="출력이 긴 명령 상자 (라이트)"><br>
  <img src="../images/ko/dark/versions-steps-long.png" alt="출력이 긴 명령 상자 (다크)">
</p>

**변경 Diff와 분기**

<p align="center">
  <img src="../images/ko/light/versions-diff.png" alt="변경 Diff (라이트)"><br>
  <img src="../images/ko/dark/versions-diff.png" alt="변경 Diff (다크)">
</p>

「📄 변경 Diff」를 펼치면 위에 단추 줄이 있습니다.

- 「버전 상세 열기」: [프로젝트별 타임라인](#턴-상세)의 그 턴 상세로 갑니다.
- 「시작 전 분기」 · 「종료 후 분기」: 그 턴을 시작하기 전, 또는 끝난 뒤의 파일 상태를 새 폴더에 복원합니다. 끝나면 「복원 완료 · (폴더)」와 「복원 폴더에서 대화 열기」 링크가 나오고, 링크를 누르면 대화창이 그 폴더를 작업 폴더로 열어 거기서 다시 작업할 수 있습니다. 실행 중인 턴, 저장에서 빠진 파일이 있는 시점, 「수정 파일 기준」으로만 기록된 턴에는 이 단추가 없습니다.
  <p align="center">
    <img src="../images/ko/light/versions-fork-done.png" alt="분기한 결과 (라이트)"><br>
    <img src="../images/ko/dark/versions-fork-done.png" alt="분기한 결과 (다크)">
  </p>
- 「＋ 이 폴더 프로젝트 등록 (로컬 전용)」: 등록하지 않은 폴더의 턴에만 나옵니다. 누르면 한 번 더 묻고, GitHub 자동 푸시를 끈 채로 등록합니다.

그 아래는 코드 비교입니다. 「코드 변경 (모델) 턴」, 「비교 기준」(이 작업 시작 → 종료, 부모 작업이 있으면 부모 작업 종료 → 이 작업 종료), 「편집 도구 기록」, 「변경 파일 N개」 목록(추가·수정·삭제, 편집한 모델, +/− 줄 수), 그리고 고른 파일의 비교(「통합 보기」 · 「나란히 보기」 · 「원문」)가 있습니다.

<p align="center">
  <img src="../images/ko/light/versions-code-diff.png" alt="코드 변경 카드 · 통합 보기 (라이트)"><br>
  <img src="../images/ko/dark/versions-code-diff.png" alt="코드 변경 카드 · 통합 보기 (다크)">
</p>

<p align="center">
  <img src="../images/ko/light/versions-code-split.png" alt="나란히 보기 (라이트)"><br>
  <img src="../images/ko/dark/versions-code-split.png" alt="나란히 보기 (다크)">
</p>

<p align="center">
  <img src="../images/ko/light/versions-code-source.png" alt="원문 (라이트)"><br>
  <img src="../images/ko/dark/versions-code-source.png" alt="원문 (다크)">
</p>

### 프로젝트별 타임라인

주소 `/versions?view=versions`. **파일을 바꾼 턴만** 시간 순서로 늘어놓은 보기입니다.

<p align="center">
  <img src="../images/ko/light/versions-timeline.png" alt="프로젝트별 타임라인 (라이트)"><br>
  <img src="../images/ko/dark/versions-timeline.png" alt="프로젝트별 타임라인 (다크)">
</p>

1. **턴 목록**: 요청, 모델, 프로젝트(「· 자동」은 등록하지 않은 폴더), 「파일 N개」, 결과, 시각. 위에 「요청·프로젝트·변경 파일 검색」, 실행 모델 거르기, 프로젝트 거르기가 있고, 200개를 넘으면 「이전 기록 더 보기」가 나옵니다.
2. **작업 폴더 줄**: 폴더 이름과 경로, 「💬 이 대화 통합 기록」, 등록하지 않은 폴더면 「＋ 이 폴더 프로젝트 등록 (로컬 전용)」, 앞선 턴이 있으면 「부모 작업 열기」.
3. **요청 카드**: 이 턴의 요청.
4. **결과 카드**: 결과, 끝난 시각, 「실행 이력 (N)」, 답, 오류. 같은 폴더에서 여러 작업이 겹쳤으면 그 안내가 나옵니다.
5. **코드 변경**: 위 [변경 Diff](#턴-카드-안에서-보는-것)와 같은 코드 비교.

<p align="center">
  <img src="../images/ko/light/versions-register.png" alt="등록하지 않은 폴더의 작업 폴더 줄 (라이트)"><br>
  <img src="../images/ko/dark/versions-register.png" alt="등록하지 않은 폴더의 작업 폴더 줄 (다크)">
</p>

등록하지 않은 폴더의 턴이면 작업 폴더 줄에 「＋ 이 폴더 프로젝트 등록 (로컬 전용)」이 나옵니다.

### 턴 상세

타임라인에서 턴을 고르면 오른쪽에 상세가 나옵니다. 위 그림의 아래쪽에 이어지는 칸들입니다.

<p align="center">
  <img src="../images/ko/light/versions-history.png" alt="실행 이력 (라이트)"><br>
  <img src="../images/ko/dark/versions-history.png" alt="실행 이력 (다크)">
</p>

「실행 이력」: 그 턴에서 일어난 일을 시각 순서로 보여 줍니다. 「작업 시작」, 「실행 환경」, 「세션 연결」, 「실행 알림」(스냅샷 저장, 모델 이름 등), 도구 단계(이름 · 상태와 입력), 「도구 결과」(출력, 종료 코드), 「(모델) 편집 도구 완료 · 파일」, 「승인 요청」·「승인 응답」, 「같은 폴더 동시 사용」, 「추가로 전달한 맥락」. 「상세」를 펼치면 원래 값이 보입니다.

<p align="center">
  <img src="../images/ko/light/versions-version-card.png" alt="작업 버전 (라이트)"><br>
  <img src="../images/ko/dark/versions-version-card.png" alt="작업 버전 (다크)">
</p>

「작업 버전」 카드:

- 「시작 전 파일로 분기」 · 「종료 후 파일로 분기」: 위 「시작 전 분기」·「종료 후 분기」와 같습니다. 저장에서 빠진 파일이 있는 시점은 단추 대신 「… 저장 제외 (N)」 목록이 나옵니다. 「수정 파일 기준」으로 기록된 턴은 「수정 파일 기준 스냅샷 (대용량 또는 미등록 폴더 자동 추적 · GitHub 자동 푸시 안 함)」 안내만 나오고 분기 단추가 없습니다.
- 「사용 자료 (N)」: 턴에 넘긴 자료 목록과 「저장한 자료 확인」.
- 「모델에 전달한 맥락」: 아래 그림.
- 「에이전트 구성」: 턴을 시작할 때의 모델·강도·권한 등과, 실행기가 알려 온 모델.
- 「워크플로 정의」.
- 「구성 버전 편집 및 새 분기에 적용」: 모델별 지침과 워크플로를 고쳐 「새 구성 버전 저장」하고, 「선택한 저장 버전으로 종료 후 분기」.
- 「프로젝트와 버전 식별자」: 프로젝트, 버전, 부모, git 커밋 전후, 세션, 작업 id 등.
- 「부모 작업과 실행 조건 비교」(부모 작업이 있을 때): 앞 턴과 달라진 구성·프롬프트·자료.
- 「후속 작업과 복원 폴더」, 「연결된 위임·검토·팀 작업」(있을 때).

<p align="center">
  <img src="../images/ko/light/versions-version-fork.png" alt="작업 버전에서 분기한 뒤 (라이트)"><br>
  <img src="../images/ko/dark/versions-version-fork.png" alt="작업 버전에서 분기한 뒤 (다크)">
</p>

분기 단추를 누르면 카드 맨 아래에 「복원 완료 · (폴더)」와 「복원 폴더에서 대화 열기」가 나옵니다.

<p align="center">
  <img src="../images/ko/light/chat-fork-folder.png" alt="복원 폴더에서 연 대화창 (라이트)"><br>
  <img src="../images/ko/dark/chat-fork-folder.png" alt="복원 폴더에서 연 대화창 (다크)">
</p>

「복원 폴더에서 대화 열기」를 누르면 대화창이 새 대화 상태로 열리고, 작업 폴더 칸에 복원 폴더가 들어갑니다.

<p align="center">
  <img src="../images/ko/light/versions-context.png" alt="모델에 전달한 맥락 (라이트)"><br>
  <img src="../images/ko/dark/versions-context.png" alt="모델에 전달한 맥락 (다크)">
</p>

「모델에 전달한 맥락」: 그 턴에 모델에게 실제로 보낸 프롬프트 전문과 첨부입니다. 창이 붙이는 안내와 고정 지시문, 이어 가는 대화의 맥락, 그리고 사용자의 요청이 차례로 들어 있습니다.

<p align="center">
  <img src="../images/ko/light/versions-config.png" alt="에이전트 구성 (라이트)"><br>
  <img src="../images/ko/dark/versions-config.png" alt="에이전트 구성 (다크)">
</p>

### 작업 기록에 남는 것과 남지 않는 것

- 턴 상세(요청·맥락·수행 단계·실행 이력·버전)는 **이 창에서 돈 턴**에만 있습니다. 터미널이나 데스크톱 앱에서 보낸 턴은 공유 기록에서 요청과 답만 가져와 「대화 기록」(답이 없으면 「요청 기록」) 카드로 보입니다. 이런 카드에는 수행 단계와 변경 Diff가 없습니다.
- 파일 변경의 전후 비교와 분기는 **등록한 프로젝트 폴더**에서 가장 온전합니다. 등록하지 않은 작은 폴더는 바뀐 파일 기준으로 자동 추적되고(「자동」, 「수정 파일 기준」), 이때는 분기 단추가 없습니다. 자동 추적을 끈 서버(`WORK_DISABLE_TOUCHED=1`)에서는 등록하지 않은 폴더의 변경이 버전으로 남지 않습니다.
- 「수행 단계」의 도구 입력·출력 전문은 턴 맥락 기록에서 읽습니다. 그 기록이 없는 예전 턴은 「이 턴은 도구 결과가 따로 저장되지 않은 기록이라 각 단계의 입력만 보입니다.」라고 나옵니다.
- 등록과 자동 푸시는 [projects.md](projects.md), 저장 방식은 [version-control.md](version-control.md)를 보세요.

## 자동 백업

주소 `/backup`. 대화창의 「도구 ▾ → 자동 백업 · 암호 금고」에서 엽니다. 상태 읽기와 설정은 이 PC에서 연 창에서만 됩니다.

<p align="center">
  <img src="../images/ko/light/backup-overview.png" alt="자동 백업 (라이트)"><br>
  <img src="../images/ko/dark/backup-overview.png" alt="자동 백업 (다크)">
</p>

1. **맨 위 단추 셋**: 「백업 상태 새로 읽기」, 「암호 금고 상태」(비밀값을 보관하는 암호 금고의 상태를 아래 칸에 보여 줌), 「지금 즉시 백업+검증」.
2. **상태 칸**: 이 PC 폴더와 추가 위치(켜짐·꺼짐), 되돌릴 시점 수, 전체 백업 수, 조각 묶음 수와 크기, 마지막 시점, 보존 규칙, 최근 작업 목록.
3. 「설정 바꾸기」: 아래 그림.

<p align="center">
  <img src="../images/ko/light/backup-run-done.png" alt="지금 즉시 백업+검증 뒤 (라이트)"><br>
  <img src="../images/ko/dark/backup-run-done.png" alt="지금 즉시 백업+검증 뒤 (다크)">
</p>

「지금 즉시 백업+검증」을 누르면 상태 칸 맨 위에 이번 백업과 복원 검사의 결과가 위치별로 나옵니다.

<p align="center">
  <img src="../images/ko/light/backup-settings.png" alt="백업 설정 (라이트)"><br>
  <img src="../images/ko/dark/backup-settings.png" alt="백업 설정 (다크)">
</p>

「설정 바꾸기」: 「이 PC」(이 PC의 폴더에 백업, 폴더를 비우면 기본 위치), 「추가 위치 (선택)」(NAS 공유 폴더나 외장 디스크, 필요하면 NAS 로그인 계정·암호), 「보존 규칙」(최근 시점 개수, 하루 1개씩 남길 날 수, 전체 백업 주기와 개수), 「암호화」(백업 파일도 암호화, 백업 파일 암호), 「설정 저장」·「자동 백업 끄기」. 추가 위치가 끊겨 있으면 다시 연결될 때까지 기다렸다가 이어서 백업합니다. 비밀값은 AES-256-GCM 암호 금고에 보관됩니다. 복원과 보존 규칙은 [backup.md](backup.md)에 있습니다.

## 다기기 클러스터

주소 `/cluster`. 대화창의 「도구 ▾ → 다기기 클러스터 · NAS · 프로젝트」에서 엽니다. 여러 PC를 묶어 일을 나누는 기능과 프로젝트 등록을 다룹니다.

<p align="center">
  <img src="../images/ko/light/cluster-overview.png" alt="다기기 클러스터 (라이트)"><br>
  <img src="../images/ko/dark/cluster-overview.png" alt="다기기 클러스터 (다크)">
</p>

1. **코디네이터 상태**: 이 서버(컴퓨터 이름, 역할, CPU, 여유 메모리)와 온라인 워커 수·합산 자원.
2. **네이티브 엔진**: git 등 보조 프로그램이 설치되어 있는지.
3. **Tailscale 피어**: Tailscale로 연결된 기기 목록(설치되어 있지 않으면 「Tailscale CLI 미설치」).
4. **워커 연결 명령**: 다른 PC에서 실행해 이 서버의 워커로 붙이는 명령.
5. **연결된 연산 워커 기기**: 워커마다 상태, 자원, 쓸 수 있는 모델 CLI와 도구. 아래 「다기기 병렬 연산 팬아웃 시험 실행 (토큰 미소모)」로 워커에 스크립트를 나눠 돌려 볼 수 있습니다.
6. **GitHub 에이전트 전용 리스트·토픽**: GitHub 계정 연동 상태, 「AI-Agents 리스트 생성·확인」, 기존 저장소에 리스트·토픽 적용.
7. **실제 프로젝트 등록**: 아래 그림.

그 아래에 「기존 프로젝트 정리 분석기 (읽기 전용 미리보기)」와 「최근 분산 작업 이력」이 있습니다.

<p align="center">
  <img src="../images/ko/light/cluster-projects.png" alt="프로젝트 등록 (라이트)"><br>
  <img src="../images/ko/dark/cluster-projects.png" alt="프로젝트 등록 (다크)">
</p>

「실제 프로젝트 등록 · 고유코드(project_id) · GitHub/NAS 연계」: 프로젝트 폴더 절대 경로, 이름, project_id(비우면 자동 발급), 분리된 AI 자료 폴더, GitHub 비공개 저장소를 넣고 「프로젝트 등록·갱신」을 누릅니다. 아래 등록 목록에 프로젝트마다 「GitHub 자동 푸시」 켜기/끄기, 「공개 저장소에도 푸시」 허용/막기(허용하면 금지어 칸), 「마지막 자동 푸시」 결과, 「등록 해제」(파일은 지우지 않습니다)가 나옵니다. 자세한 것은 [projects.md](projects.md)와 [cluster.md](cluster.md)에 있습니다.

<p align="center">
  <img src="../images/ko/light/cluster-project-autopush.png" alt="등록 목록의 프로젝트 줄과 자동 푸시 (라이트)"><br>
  <img src="../images/ko/dark/cluster-project-autopush.png" alt="등록 목록의 프로젝트 줄과 자동 푸시 (다크)">
</p>

자동 푸시를 켜고 공개 저장소 푸시를 허용한 프로젝트 줄입니다. 「GitHub 자동 푸시: 켜짐」·「끄기」, 「공개 저장소에도 푸시: 허용」·「막기」, 허용했을 때만 나오는 금지어 칸(쉼표로 구분)과 「금지어 저장」, 「마지막 자동 푸시: 성공 · 시각」이 보입니다. 자동 푸시를 켜거나 공개 저장소 푸시를 허용할 때는 한 번 더 묻습니다. 공개 저장소로 푸시할 때마다 새로 올라가는 내용에 이메일 주소, 사용자 폴더 경로, IP 주소, DDNS 주소, 금지어가 있으면 그 푸시는 막히고, 이 줄에 「마지막 자동 푸시: 실패 · …」로 나옵니다.

## 관련 문서

- [environment.md](environment.md) 사용 환경
- [getting-started.md](getting-started.md) 설치와 초기 설정
- [how-it-works.md](how-it-works.md) 동작 원리
- [features.md](features.md) 기능 목록과 사용법
- [permissions.md](permissions.md) 권한과 승인 카드
- [version-control.md](version-control.md) 작업 기록(자체 버전관리)
- [projects.md](projects.md) 프로젝트 등록과 자동 푸시
- [backup.md](backup.md) 자동 백업과 복원
- [agent-tools.md](agent-tools.md) 모델이 쓰는 내부 도구
- [mcp.md](mcp.md) MCP 서버 구성
- [agent-settings.md](agent-settings.md) 에이전트에게 맡길 수 있는 일
- [settings.md](settings.md) 설정 전체 목록
- [settings-env.md](settings-env.md) 환경변수·실행 인수·설정 파일
- [security.md](security.md) 로그인·외부 접속·암호 금고
- [cluster.md](cluster.md) 다기기 클러스터와 NAS Docker
- [operations.md](operations.md) 운영과 문제 해결
- [../images/ko/catalog.md](../images/ko/catalog.md) 그림 목록

## 근거 코드

- `web/chat.html`: 대화창 전체(위쪽 줄, 대화 목록, 고른 대화의 줄 `updateBanner`·`bannerMenu`, 카드 `card`·`tidyCard`·`liveCard`, 작업 과정 `stepsHead`·`stepRow`, 승인 카드 `approvalCard`, 패널, `askBox`)
- `web/chat-ui.css`: 휴대폰 폭에서 접히는 줄(`#composer:not(.open) .copt`)
- `src/server/live-view.js`: 주소별 접근 규칙(`authed`, `isLoopback`, `workRemoteOk`, `backupAdminOk`), 로그인 화면 `LOGIN_PAGE`, 승인 요청 `/api/approval/ask`·`approvalAsk`, 설정 변경·분기 합치기 카드
- `src/server/chat-page.js`: 대화창 제목
- `web/versions.html`: 작업 기록(대화별 통합 기록 `conversationHistory`, 수행 단계 `renderSteps`·`paintTerm`, 타임라인 `load`·`show`, 실행 이력 `timeline`)
- `web/code-diff.js`: 코드 변경 비교(`mount`)
- `web/backup.html`: 자동 백업 화면
- `web/cluster.html`, `web/cluster-ui.js`: 다기기 클러스터 화면
- `scripts/docs-shots/`: 이 문서의 그림을 만드는 도구
