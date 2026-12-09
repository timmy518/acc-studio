# Rules for coding agents

These rules apply to every coding agent working in this repository (Claude Code, Codex, Antigravity or any other model). The Korean version follows below. Details for people are in [CONTRIBUTING.md](CONTRIBUTING.md).

## English

1. **Docs in both languages.** If a change to a feature means the README or a detailed doc must change, change the Korean and the English edition together: `README.ko.md` ↔ `README.md`, `docs/ko/` ↔ `docs/en/` (same file name), other `X.ko.md` ↔ `X.md`. If the window changes, retake its screenshots for the Korean and the English window in the dark theme; only the shots used where the docs explain the theme are also taken in light (`themes` in `scripts/docs-shots/shots.js`). When done, run `npm run docs:check`, then `npm run docs:stamp`.
2. **Docs go with every push.** Every push that changes behaviour, screens, settings or tools carries the matching change to the README, the detailed docs and the affected screenshots, in both languages, in the same push, without the owner having to ask (the owner's standing rule).
3. **Before you finish,** run `npm test` and `npm run check`. If you changed server or window behaviour, also run `npm run test:all`.
4. **Window text.** New or changed window text goes through `T()` with the Korean text as the key, and gets its English in `web/i18n/en.json` or `src/i18n/en.json` (tools in `scripts/i18n`). Check with `node tests/i18n/i18n-test.js`.
5. **Nothing private in the public repository:** no IP addresses, DDNS names or domains, e-mail addresses, personal paths, secrets or PC names. In examples use RFC 5737 addresses (`192.0.2.10`), `<name>.synology.me`, `C:\Users\USER` or `%USERPROFILE%`. `npm run check` runs the privacy check.
6. **Commit credit.** By default the commit owner is the author and the turn's model is the co-author (`Co-authored-by:`); the commit-msg hook (`node scripts/install-git-hooks.js`) enforces this. Do not put an agent's name in as author with `--author` or `-c user.name=` / `-c user.email=`.
7. **No real model calls in tests.** Use the fake CLIs (`tests/shared-conversation/fake-cli.js` and similar).
8. **Tests that use ports run one at a time.** Several share fixed ports and fail each other when run together.
9. **Nothing drawn on screenshots.** No numbered badges, circles or outlines on any picture, the README's first one included (the owner's rule, 2026-12-10). Name the parts in the text; a part that needs to be seen gets a close-up shot of its own. `scripts/docs-shots/capture.js` refuses a shot with `marks`.

## 한국어

1. **문서는 두 언어로.** 기능을 고치거나 더해서 README나 상세 문서를 바꿔야 하면 한국어판과 영어판을 함께 고친다: `README.ko.md` ↔ `README.md`, `docs/ko/` ↔ `docs/en/`(같은 파일 이름), 그 밖의 `X.ko.md` ↔ `X.md`. 화면이 바뀌면 화면 그림을 한국어 화면과 영어 화면에서 각각 다크 테마로 다시 찍는다. 문서에서 테마를 설명하는 곳에 쓰는 그림만 라이트로도 찍는다(`scripts/docs-shots/shots.js`의 `themes`). 마친 뒤 `npm run docs:check`, 이어서 `npm run docs:stamp`를 돌린다.
2. **README, 상세 문서, 화면 그림은 매 푸시마다 그 푸시의 변경에 맞춰 함께 고친다.** 동작·화면·설정·도구를 바꾸는 푸시에는 그에 맞는 README와 상세 문서 수정, 바뀐 화면의 그림이 두 언어판 모두 같은 푸시에 들어간다. 주인이 따로 시키지 않아도 그렇게 한다(사용자의 상시 규칙).
3. **끝내기 전에** `npm test`와 `npm run check`를 돌린다. 서버나 화면 동작을 고쳤으면 `npm run test:all`도 돌린다.
4. **화면 글자.** 새로 넣거나 바꾼 화면 글자는 한국어를 키로 `T()`를 거치고, 영어를 `web/i18n/en.json`이나 `src/i18n/en.json`에 넣는다(도구는 `scripts/i18n`). `node tests/i18n/i18n-test.js`로 확인한다.
5. **공개 저장소에 개인 정보를 넣지 않는다:** IP 주소, DDNS 이름이나 도메인, 이메일 주소, 개인 경로, 비밀값, PC 이름. 예시에는 RFC 5737 주소(`192.0.2.10`), `<name>.synology.me`, `C:\Users\USER`나 `%USERPROFILE%`를 쓴다. `npm run check`가 개인정보 점검을 돌린다.
6. **커밋 표기.** 기본은 커밋 주인이 작성자이고 그 턴의 모델이 공동 작성자(`Co-authored-by:`)다. commit-msg 훅(`node scripts/install-git-hooks.js`)이 이를 지킨다. `--author`나 `-c user.name=`·`-c user.email=`로 에이전트 이름을 작성자로 넣지 않는다.
7. **시험에서 실제 모델을 부르지 않는다.** 가짜 CLI(`tests/shared-conversation/fake-cli.js` 등)를 쓴다.
8. **포트를 쓰는 시험은 하나씩 돌린다.** 여럿이 같은 고정 포트를 써서 함께 돌리면 서로 실패시킨다.
9. **화면 그림에 아무것도 덧그리지 않는다.** README 맨 위 그림을 포함해 어떤 그림에도 번호 원·동그라미·강조 테두리를 넣지 않는다(사용자 지시, 2026-12-10). 각 부분은 글로 설명하고, 보여 줘야 하는 부분은 그 부분의 확대 그림을 따로 넣는다. `scripts/docs-shots/capture.js`는 `marks`가 있는 그림을 거부한다.
