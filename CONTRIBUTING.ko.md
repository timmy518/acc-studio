# 기여 안내

[English](CONTRIBUTING.md) | **한국어**

ACC Studio는 저장소 소유자(`@timmy518`) 한 사람이 운영하고, AI 코딩 에이전트(Claude Code, Codex, Gemini/Antigravity)와 함께 만듭니다([README의 기여자 절](README.ko.md#기여자-contributors)). 지금까지 확인한 환경은 Windows 11 PC 한 대뿐입니다. 다른 운영체제나 설정에서 생긴 문제 제보는 특히 도움이 됩니다. 한 사람이 보므로 답이 늦을 수 있습니다.

## 이슈 올리기

버그와 제안은 GitHub Issues에 올려 주세요.

### 적어 줄 것

- 운영체제와 버전(예: Windows 11 24H2)
- Node 버전(`node -v`)
- 실행 방식(`npm start`, `npm run start:pc`, `npm run lab`, NAS Docker, `npm run worker`)과 화면 언어
- 쓰는 CLI와 버전(`claude --version`, `codex --version`, `agy --version` 중 해당하는 것)
- 다시 일으키는 순서와, 기대한 결과와 실제 결과
- 화면 그림이나 서버 콘솔의 관련 부분

### 올리기 전에 가릴 것

로그, 화면 그림, 설정 파일에는 개인 정보가 들어 있을 수 있습니다. 올리기 전에 IP 주소, 도메인과 DDNS 주소, 토큰·비밀번호·API 키, 사용자 이름이 든 경로(`C:\Users\<이름>\…`), 이메일 주소를 가려 주세요. 경로는 `C:\Users\USER`나 `%USERPROFILE%`처럼 바꿔 적으면 됩니다.

### 보안 문제

보안 문제는 공개 이슈에 자세히 적지 마세요. 저장소의 Security 탭에서 GitHub의 비공개 취약점 제보(「Report a vulnerability」)를 쓸 수 있으면 그것을 써 주세요. 이 저장소에 따로 정한 보안 연락처는 없습니다.

## 풀 리퀘스트

### 보내기 전에 돌릴 명령

```
npm test
npm run check
```

- `npm test`는 핵심 시험이고 모델을 부르지 않습니다.
- `npm run check`는 개인정보 점검(`scripts/privacy-check.js`), 화면 문법 점검(`tests/page/page-test.js`), 두 언어 문서 검사(`scripts/docs/check.js`)를 차례로 돌립니다.
- 개인정보 점검은 무늬로 알 수 없는 금지어(도메인, PC 이름 등)를 저장소 밖 목록에서 읽습니다: `--deny <파일>`, 환경변수 `AGENTCHAT_PRIVACY_DENY_FILE`, 또는 git이 무시하는 `scripts/privacy-deny.local.txt`(한 줄에 하나, `#`은 주석). 목록이 없으면 그 부분을 건너뜁니다. 금지어를 저장소에 넣지 마세요.
- 서버나 화면 동작을 고쳤다면 `npm run test:all`(모든 시험을 하나씩, 약 7분)도 돌려 주세요. 포트를 쓰는 시험은 서로 부딪히므로 동시에 돌리지 않습니다.
- 실제 모델을 부르는 시험은 만들지 않습니다. 시험은 가짜 CLI(`tests/shared-conversation/fake-cli.js` 등)로 돌립니다.

### 문서 규칙

- README나 상세 문서를 고치면 한국어판과 영어판을 함께 고칩니다: `README.ko.md` ↔ `README.md`, `docs/ko/` ↔ `docs/en/`, 그 밖의 `X.ko.md` ↔ `X.md`.
- 화면이 바뀌면 화면 그림을 한국어 화면과 영어 화면에서 각각 다시 찍습니다(테마는 하나입니다). 찍는 도구는 [scripts/docs-shots/README.ko.md](scripts/docs-shots/README.ko.md)에 있습니다. 이 도구는 찍기 전에 그림마다 언어를 검사하고(영어 그림에 한국어가 보이면 안 됨) 통과한 그림을 기록합니다. `npm run docs:check`는 그 밖의 그림을 거부하므로 그림은 이 도구로만 찍습니다.
- 마친 뒤 `npm run docs:check`로 두 언어판이 맞는지 보고, `npm run docs:stamp`로 동기화 기록(`docs/i18n-sync.json`)을 갱신합니다.

### 화면 글자와 영어 사전

화면에 글자를 더하거나 바꾸면 영어 사전도 맞춥니다. 화면 글자는 한국어를 키로 `T()`를 거치고, 영어는 `web/i18n/en.json`(화면)과 `src/i18n/en.json`(서버 문구)에 있습니다. 감싸지 않은 글자는 `node scripts/i18n/scan.js`로 찾습니다. 마친 뒤 `node tests/i18n/i18n-test.js`로 확인합니다.

### 커밋 표기

커밋마다 커밋 주인(사람)이 작성자이고, 그 일을 한 모델이 있으면 `Co-authored-by:` 줄로 붙습니다. 클론한 저장소에 commit-msg 훅을 한 번 설치하면 이 순서를 지킵니다.

```
node scripts/install-git-hooks.js --owner "이름 <이메일>"
```

설명은 [projects.md의 공동 작성자 절](docs/ko/projects.md#76-공동-작성자-표기co-authored-by)에 있습니다. 공개 저장소에 올라가므로 GitHub가 계정과 잇는 noreply 주소를 써도 됩니다.

## 라이선스

ACC Studio는 [Apache License 2.0](LICENSE)으로 배포합니다([NOTICE](NOTICE)). 풀 리퀘스트로 보낸 기여는 같은 Apache License 2.0으로 들어옵니다(라이선스 5절).
