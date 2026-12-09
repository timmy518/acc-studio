# 변경 기록

[English](CHANGELOG.md) | **한국어**

ACC Studio에서 사용자가 알아야 할 변화를 버전별로 적습니다. 가장 새 것이 위에 있습니다. 버전은 `package.json`의 `version`입니다.

## 1.1.0 — 2026-12-09

### 직접 확인할 것

- **기본 작업 폴더가 사용자 홈 폴더로 바뀌었습니다.** `npm start`로 띄우고 ⚙ 「창을 처음 열었을 때」 → 「작업 폴더」도, 환경변수 `AGENTS_DEFAULT_CWD`도 정하지 않았다면, 처음 열 때의 작업 폴더가 코드에 적혀 있던 작성자의 바탕 화면 폴더 대신 사용자 홈 폴더(`%USERPROFILE%`)가 됩니다. 다른 폴더에서 일하려면 ⚙ 「작업 폴더」에 넣거나 서버를 띄울 때 `AGENTS_DEFAULT_CWD`를 주세요. 이미 있는 대화는 그 대화의 폴더를 계속 씁니다. `npm run start:pc`, `npm run lab`, NAS Docker의 기본 폴더는 바뀌지 않았습니다.
- **API 과금 환경변수를 서버와 워커가 지웁니다.** 어느 실행 방식이든 서버가 시작할 때 `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `CODEX_API_KEY` 같은 변수를 지우고 지운 이름을 콘솔에 적습니다. 워커(`npm run worker`)도 같습니다. 일부러 API 키로 쓰려면 `AGENTCHAT_ALLOW_API_KEYS=1`을 주세요. CLI에 API 키로 로그인해 둔 경우는 서버가 막지 못하니 각 CLI의 로그인 상태를 확인하세요([과금 주의](docs/ko/operations.md#과금-주의)).
- **Node.js 24 이상이 필요합니다.** 더 낮은 버전이면 서버와 `bin/`의 실행 파일이 필요한 버전을 알려 주고 바로 끝납니다. `package.json`의 `engines`에도 `>=24`로 적었습니다.
- **창 밖에서 MCP 서버를 직접 등록했다면 포트를 확인하세요.** `hooks/agentchat-mcp.js`와 `hooks/approval-mcp.js`의 기본 포트가 47831에서 47862로 바뀌었습니다. 창이 띄우는 턴에는 늘 실제 포트가 넘어가므로 영향이 없습니다. 손으로 등록했고 서버를 47862가 아닌 포트로 띄운다면 `AGENT_CHAT_PORT`를 맞춰 주세요.

### 커밋 표기

- 커밋마다 저장소 주인과 그 턴의 모델이 함께 남습니다. 기본은 주인이 작성자이고 모델이 `Co-authored-by:` 줄로 붙는 것입니다. 공동 작성자 이름에는 그 턴의 모델이 들어갑니다(예: `Claude Opus 5.5 <noreply@anthropic.com>`).
- ⚙ 「커밋 표기」에서 사용자마다 「작성자」(사용자 또는 모델), 「모델을 공동 작성자로 적기」, 「커밋 주인」을 정합니다. 에이전트 도구 키는 `commit.author`, `commit.credit`, `commit.owner`이고, 「자동」 권한에서도 승인 카드를 띄웁니다.
- 모델이 턴 안에서 직접 만든 커밋에도 같은 순서를 지키게 하는 commit-msg 훅을 더했습니다(`node scripts/install-git-hooks.js`). 규칙 전체는 [projects.md](docs/ko/projects.md#76-공동-작성자-표기co-authored-by)에 있습니다.

### 화면 글자

- **영어 화면의 수 표시가 1이면 단수가 됩니다**: **1 turn with changes**, **1 changed file**, **1 file**, **1 step**, **1 note**, **1 worker online**, **1 core** 등(전에는 1일 때도 복수형). 한국어 화면은 그대로입니다.
- **영어 이름표**: 대화 목록의 고정 묶음은 **Pinned**(단추는 그대로 **Pin**), 예약·팀 편집 칸의 이름표는 **Name**(전에는 **Rename**), 승인 카드의 도구 이름은 **Change setting**, **Merge branch**, **Change context record**, **Work version · …**입니다(전에는 한국어로 나왔습니다).
- 영어 화면의 **📊 Usage**: 머리 글자와 칸 여백을 줄여 **Turns · tokens** 표가 잘리지 않고 모델 이름이 한 줄에 들어갑니다.
- **로그인 화면(비밀번호 파일 방식), 두 언어 모두**: 칸에는 「비밀번호」만 적고, 칸 아래 안내 줄이 비밀번호가 있는 곳을 알려 줍니다(「비밀번호: MCP 폴더 → 접속용 비밀번호 → 비밀번호.txt 첫 줄」). ⚙의 「단계 제한」「턴당 횟수」 칸을 넓혀 두 언어 모두 「제한 없음」이 다 보입니다.
- **공개 푸시 검사**: 한국어 화면에서 찾은 종류(금지어, 이메일 주소, 사용자 폴더 경로, 공인 IP, IPv6 주소, DDNS 호스트)를 한국어로 보여 줍니다.
- **백업 상태 상자**: 영어 화면에서 이름과 값 사이에 콜론을 넣었습니다(**This PC: Done**, **last point: …**, **full backup: every 7 days, 4 kept**, **vault key: Not created**).
- **예약**: 영어 목록의 요일을 띄어 씁니다(**Mon Tue Wed Thu Fri**).

### 문서

- 상세 문서의 영어판(`docs/en/`)을 더했습니다. 한국어판과 영어판은 같은 파일 이름으로 짝을 이룹니다.
- 설계 문서(작업 버전, 턴 컨텍스트, 대화 단위 작업 기록)를 `docs/ko/design/`과 `docs/en/design/`으로 옮겨 두 언어로 두었습니다.
- NAS 설치 안내를 코드와 맞춰 고치고 두 언어로 두었습니다: [deploy/NAS-install-guide.ko.md](deploy/NAS-install-guide.ko.md)(영어판 `deploy/NAS-install-guide.md`). 구성 파일 `deploy/docker-compose.yml`을 그 자리에서 쓰고, 마스터 키를 먼저 만들며, 닫혀 있는 `/versions/studio`를 더는 안내하지 않습니다.
- 두 언어판이 맞는지 보는 검사를 더했습니다: `npm run docs:check`(구조·링크·그림·동기화 기록, 화면 사전과 맞춘 화면 글자), `npm run docs:stamp`(두 언어판을 함께 고친 뒤 기록), `npm run docs:embed`(그림 블록 넣기). 동기화 기록은 `docs/i18n-sync.json`입니다.
- 화면 그림을 한국어 화면과 영어 화면, 라이트와 다크 테마로 따로 찍습니다(`docs/images/<ko|en>/<light|dark>/`). 그림 목록도 언어마다 있습니다. 찍는 법은 [scripts/docs-shots/README.ko.md](scripts/docs-shots/README.ko.md)에 있습니다.
- 이 변경 기록, [기여·이슈 안내](CONTRIBUTING.ko.md), 코딩 에이전트가 따를 규칙 파일(`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`)을 더했습니다.

### 바뀐 동작

- 기본 포트를 47862로 맞췄습니다. 서버의 실제 기본값은 원래 47862였지만, 서버 파일 머리 주석, 백업 화면 안내문, MCP 서버 기본값이 47831이었습니다. 백업 화면 안내문은 이제 서버가 실제로 듣는 포트를 보여 줍니다.
- 작성자 폴더 이름을 코드에서 없앴습니다. 처음 열 때의 작업 폴더는 ⚙ 「작업 폴더」 → `AGENTS_DEFAULT_CWD` → 사용자 홈 폴더 순으로 정하고, 앞의 것이 없는 폴더를 가리키면 건너뛰며 서버 콘솔에 한 줄 남깁니다.
- 워커의 사용법과 오류 문구가 옛 파일 이름(`node start-worker.js`) 대신 `npm run worker`(또는 `node bin/worker.js`)를 알려 줍니다.
- 이 저장소에서 `.agentchat-project.json`을 git이 무시합니다. 자동 푸시는 등록한 프로젝트 폴더마다 이 파일을 계속 쓰고, 그 저장소가 무시하지 않으면 함께 커밋합니다.

### 고친 버그

- 자동 푸시가 git이 무시하는 파일에서 실패하던 문제를 고쳤습니다. 턴이 고친 파일만 커밋하는 방식에서 무시 대상인지 묻는 명령을 git이 거절해 무시 목록이 늘 비어 있었고, 그래서 `.gitignore`에 있는 파일이 목록에 끼면 `git add`가 실패해 그 푸시 전체가 실패했습니다.
- NAS Docker 이미지에 컨테이너의 데이터가 들어가지 않게 했습니다. `.dockerignore`가 옛 폴더 이름 `nas-deploy/data/`, `nas-deploy/backups/`만 적고 `*.sqlite` 같은 무늬도 맨 위 폴더에만 맞아서, 데이터가 생긴 뒤 다시 빌드하면 `deploy/data/`와 `deploy/backups/`(기록, DB, 로그인 해시, 암호문 금고)가 이미지로 복사될 수 있었습니다. 이제 두 폴더와 모든 폴더의 그런 파일을 뺍니다.

### 시험과 CI

- `npm test`는 중복을 빼고 시작 기본값 시험을 더한 핵심 시험 17개 파일을 돌립니다(약 30초, 모델 호출 없음).
- `npm run test:all`을 더했습니다. 모든 시험 묶음을 하나씩 차례로 돌리고 묶음마다 결과와 걸린 시간을 한 줄로 보여 줍니다(약 7분). `-- window`처럼 그룹이나 이름 일부로 고르고, `-- --list`로 목록을 봅니다. Chrome이나 jj·dolt·python이 없으면 해당 묶음은 SKIP으로 표시합니다.
- `npm run check`는 개인정보 점검과 화면 점검 뒤에 두 언어 문서 검사도 돌립니다.
- GitHub Actions(`.github/workflows/ci.yml`)가 push와 pull request마다 Windows·Node 24에서 `npm ci`, `npm run check`, `npm test`를 돌립니다. `npm run test:all`은 Actions 탭에서 손으로 실행할 때만 돕니다.

## 1.0.0 — 2026-12-09

- Claude Code, Codex, Antigravity CLI를 브라우저 한 창에서 쓰고, 턴마다 요청·지시문·도구 결과·바뀐 파일을 작업 기록으로 남기는 첫 공개판입니다. 모델 사이 위임, 여러 모델에 함께 보내기, 승인 카드, 자동 백업, 선택형 NAS·멀티 기기 구성이 들어 있습니다.
- PC 한 대로도 쓰는 기본값, 한국어 문서 세트, 한국어·영어 화면 언어, 공개 저장소로 푸시하기 전 개인정보 검사가 함께 들어갔습니다.
- 라이선스는 Apache-2.0입니다([LICENSE](LICENSE), [NOTICE](NOTICE)).
- 공개 전 이력(커밋 82개)은 첫 커밋 하나로 합쳤습니다. 2026-11-04 첫 문제 정의부터 이 판까지의 과정은 [개발 연혁 요약](docs/ko/history.md)에 있습니다.
