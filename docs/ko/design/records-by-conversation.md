# 작업기록을 대화 단위로, 프로젝트 관계는 꼬리표로 (2026-12-08)

[English](../../en/design/records-by-conversation.md) | **한국어**

이 문서는 작업자 에이전트들이 나눠 구현할 때 따르는 계약이다. 구현이 이 문서와 달라지면 문서를 같이 고친다.

> 공개판 메모: 작성자의 다른 프로젝트는 프로젝트 B~E로 바꿔 적었고, 공개 전 이력의 커밋 번호와 대화 ID는 뺐다. 작성자의 실제 시드는 git에 넣지 않는 `projects.local.json`에 있다(형식은 `src/projects/local-seed.js`).

## 사용자 결정 (2026-12-08)

- 작업기록은 대화창(대화) 단위로 관리한다. 같은 프로젝트나 연관 프로젝트끼리는 버전과 참조 코드를 서로 기록한다.
- 개발 저장소(`<작업 폴더>\통합대화창-작업버전-시험`)와 공개 저장소(`<작업 폴더>\agentchat-studio-public`)는 **같은 프로젝트**의 개발판과 공개판이다.
- **프로젝트 B는 별개의 프로젝트**다.
- **프로젝트 C는 프로젝트 B의 하위 프로젝트**다.
- 프로젝트 D는 별개의 프로젝트다(이미 `<작업 폴더>\프로젝트 D`로 분리됨).
- 순서: ① 출처 판정 ② 대화별 프로젝트 지정·새 대화 폴더 선택 ③ 대화 간 참조·프로젝트 범위 조회 ④ 세션 시작 기록·메모리 분리 ⑤ 지난 기록 정정.

## 지금 문제 (근거)

- 자동 커밋 ①(`auto-push turn <run8>`): 프로젝트 D 대화의 턴(메모리 파일만 고침) 이름으로, 같은 시간 다른 대화의 턴이 고치던 `src/server/live-view.js`가 커밋됨.
- 자동 커밋 ②: 읽기만 한 Codex 턴 이름으로, ①의 그 다른 대화 턴이 고친 시험 파일 3개와 live-view.js가 커밋됨.
- 자동 커밋 ③: 프로젝트 D 대화의 턴이 ACC Studio 개발 저장소에 커밋을 남김(`.agentchat-project.json`의 `updated_at`만 바뀜).
- 원인:
  1. `live-view.js` startJob이 스튜디오가 아닌 모든 턴에서 `versions.captureRegisteredBaselines()`로 **등록된 프로젝트 전부**를 기준점으로 잡는다.
  2. 끝날 때 `commitWatchedChanges()`(work-versions.js)와 `finish()`가 `diff(base, after)` 폴더 전체 차이를 그 턴의 변경으로 기록한다.
  3. `runAutoPush` → `syncGitRemote`(studio-catalog.js)가 매번 `.agentchat-project.json`에 `updated_at`을 새로 쓰고 `git add -A`로 작업 트리 전체를 커밋한다.
  4. 버전의 부모(`runs.parent = spaces.head`)가 폴더마다 한 줄이라, 같은 폴더를 쓰는 대화들의 버전이 번갈아 이어진다.
  5. hooks/handoff.js는 같은 폴더(또는 같은 폴더 이름)의 기록을 세션 시작 맥락에 넣는다.
  6. Claude Code의 자동 메모리는 작업 폴더별로 나뉜다. 폴더 이름은 영숫자가 아닌 글자를 모두 `-`로 바꿔 인코딩하므로, **한글 폴더는 글자 수가 같으면 같은 메모리 폴더를 쓴다.** 예: 통합대화창-작업버전-시험 · 주간 보고서 자동화 도구 · 사진 정리 스크립트 모음은 모두 `C--Users-USER-Desktop---------------------`.

## 데이터 모델: 프로젝트 등록부 (`src/projects/project-registry.js`)

- **프로젝트(그룹)**: 사용자가 말하는 '프로젝트'. 폴더 여러 개와 부모 프로젝트를 가질 수 있다.
- **등록 프로젝트**(`registered_projects`, work-versions.js): 지금처럼 **폴더 하나** 단위. 버전 추적과 자동 푸시 설정은 그대로 여기 있다.
- 표(같은 SQLite DB. live-view가 `versions.db`를 넘기고, 없으면 `STATE_DIR/projects.sqlite`를 연다):
  - `project_groups(id TEXT PRIMARY KEY, name TEXT NOT NULL, parent TEXT, created TEXT NOT NULL, meta TEXT NOT NULL DEFAULT '{}')`
  - `project_paths(key TEXT PRIMARY KEY, path TEXT NOT NULL, group_id TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'main', registered_project TEXT, created TEXT NOT NULL)`
    - `key` = 정규화한 절대 경로. win32에서는 소문자, `/`로 통일하고 끝의 `/`는 뺀다.
    - `role`: `main | dev | public | deploy | variant | prototype | docs | module`
  - `conv_projects(conv_root TEXT PRIMARY KEY, group_id TEXT NOT NULL, set_by TEXT NOT NULL, at TEXT NOT NULL)`
    - `set_by`: `user | auto | migration`
- 규칙:
  - 경로 → 프로젝트: 등록된 경로 중 **가장 긴 접두 경로**가 이긴다.
  - 등록된 경로가 아닌 등록 프로젝트 폴더는, 다른 그룹 경로 안에 있으면 그 그룹 소속이다. 아니면 **자기 project_id를 id로 하는 그룹**으로 본다(지연 생성 가능).
  - 가족(family) = 자신 + 조상 + 자손. '같은 프로젝트·연관 프로젝트' 범위다.
  - 대화의 프로젝트: `conv_projects`가 우선한다. 없으면 대화 cwd가 **정확히 한 그룹**에만 속할 때 그 그룹. 아니면 미지정(null).
- 시드(멱등, 사용자 확인 사실 + 조사 결과):
  - `agentchat-studio` "ACC Studio — Agent Chat & Code":
    - 개발 저장소(dev, registered `e63a84b7-4159-4d13-a2b2-c96d68ff0a6d`)
    - 공개 저장소(public, registered `agentchat-studio-public`)
    - `<서버 실행 폴더>`(deploy, NAS 운영본)
    - `A:\docker\agentchat-vcs`(deploy)
  - `project-b` "프로젝트 B":
    - `<NAS>\docker\project-b`(main, registered `project-b`)
    - `<NAS>\docker\project-b-publish`(variant)
    - `<NAS>\docker\project-b-standalone`(variant)
    - `<작업 폴더>\프로젝트 B`(main). 안의 `하위 모델`(registered `sub-model`)은 이 그룹 소속이다. 조사 추정이며 화면에서 바꿀 수 있다.
  - `project-c` "프로젝트 C", parent `project-b`:
    - `<NAS>\docker\project-c`(main, registered `project-c`)
  - `project-d` "프로젝트 D":
    - `<작업 폴더>\프로젝트 D`(main)
    - `<작업 폴더>\프로젝트 D-시안`(prototype)
  - `project-e` "프로젝트 E":
    - `<작업 폴더>\project-e`(main). 안의 project-e-proofs, project-e-proofs-codex는 이 그룹 소속이다.
- `secrets`가 이름에 든 폴더는 등록하지 않는다.

## ① 출처 판정과 자동 커밋 (work-versions.js, studio-catalog.js)

- **턴 감시 등록부**(WorkVersions 안, 메모리):
  - `watch: Map<jobId, {jobId, conv, project, startedAt, endedAt, folders:Set<normDir>, claims:Set<normAbsPath>}>`
  - 끝난 턴은 2시간 동안 `recentWatch`에 남긴다.
  - 등록: `captureRegisteredBaselines(excludeFolder, job)`와 `begin(job)`이 `watchBegin`을 부른다.
  - 주장(claims): `event(version,'file.edited')`, `captureBeforeEdit`, finish 때 `job.editedPaths`가 채운다.
  - 끝: finish 계열에서 `watchEnd`.
- **판정** `attribute(job, folder, changes)` → `{own, foreign:[{file, jobId, conv, runId}], unknown}`:
  1. 그 턴이 주장한 파일 → own
  2. 시간이 겹치고 같은 폴더를 감시한 다른 턴이 주장한 파일 → foreign(그 턴과 연결만 남김)
  3. 겹친 턴이 없으면 → own. 명령으로 쓴 파일도 여기에 해당한다.
  4. 그 밖 → unknown(「출처 불명·동시 실행」)
  - 겹침 기준: `other.startedAt < this.endedAt && (other.endedAt ?? now) > this.startedAt`.
- **적용**:
  - `commitWatchedChanges`: own이 있을 때만 run을 만든다. `final.changes = own`이고, `final.foreign`·`final.unknown`과 `initial.attribution = 2`를 남긴다.
  - `finish`(cwd가 등록·시험 프로젝트인 run)도 같은 판정을 쓴다.
  - `commitTouchedEdits`는 이미 자기 파일만 다루므로 그대로 둔다. 다만 자동 푸시에 경로를 넘긴다.
- **자동 커밋**:
  - `runAutoPush(..., paths)` → `syncGitRemote(..., paths)`는 `git add -A -- <paths>`와 `git commit -m <msg> --only -- <paths>`를 쓴다.
  - paths가 비면 **커밋하지 않는다**. 이미 있는 미푸시 커밋만 푸시한다.
  - `.agentchat-project.json`은 project_id·catalog_version·github_repo가 바뀔 때만 다시 쓰고, `updated_at`만 바뀌는 쓰기는 하지 않는다.
  - 스튜디오 병합 경로(treeFiles)는 동작을 유지한다.
  - 커밋 메시지는 `auto-push turn <run8>`으로 시작하고, 뒤에 ` · conv <root8> · <agent>`를 붙인다.
- **기준점 범위**: `job.projectFolders`(배열)가 있으면 그 폴더 안의 등록 프로젝트만 잡는다. null이면 지금처럼 전부 잡는다. 판정이 미지정 대화도 보호한다.

## ② 대화별 프로젝트 지정과 새 대화 폴더 선택 (live-view.js, 화면)

- startJob:
  - `registry.resolveJob({convRoot: job.root, cwd: job.cwd})`의 결과를 `job.project`, `job.projectFamily`, `job.projectFolders`(가족의 폴더)로 둔다.
  - 이 값을 `captureRegisteredBaselines(…, job)`과 턴 기록(turn-context begin)에 넘긴다.
  - 세 CLI(Claude spawn, Codex app-server spawnEnv, Antigravity acp)와 agentchat MCP 서버의 env에 `AGENT_CHAT_CONV`, `AGENT_CHAT_PROJECT`를 넣는다.
- 경로:
  - `GET /api/projects`: 그룹, 경로, 관계, 대화 지정, Claude 메모리 폴더 충돌 목록
  - `POST /api/projects`: 그룹 생성·수정·삭제, 경로 추가·삭제
  - `POST /api/conv-project {root, group|null}`
  - `POST /api/project-folder {group, base?, name}`: 새 폴더를 만들고 그룹에 추가한다. 이름에 한글만 있으면 Claude 메모리 폴더가 겹치지 않게 영문 꼬리를 붙인다.
  - 쓰기는 기존 쓰기 경로와 같은 인증 규칙을 따른다.
- 화면(기존 메뉴·패널 안에만 둔다. 세 폭과 두 테마를 확인한다):
  - 대화 머리의 ⋯ 메뉴에 「프로젝트 지정」
  - 도구 ▾ 메뉴에 「프로젝트」 패널(#drawer): 그룹, 폴더·역할, 부모, 대화 수, 메모리 폴더 충돌 경고
  - 새 대화에서 고른 폴더를 다른 프로젝트의 대화도 쓰면, 폴더 줄 아래 `.hint`로 알리고 「새 폴더 만들기」 버튼을 보여 준다.
- 훅용 지도: `STATE_DIR/project-map.json`
  - `{version:1, groups:{id:{name,parent}}, paths:[{key,path,group}], convs:{root:group}, sessions:{sessionId:{conv,project}}}`
  - 시작할 때, 지정이 바뀔 때, 세션이 대화에 연결될 때 쓴다(묶어서 최대 2초에 한 번).

## ③ 대화 간 참조와 프로젝트 범위 조회 (turn-context.js)

- `tc_turns.project` 열을 추가하고(ALTER, 있으면 건너뜀) `(project, started_at)` 색인을 만든다. begin에서 `job.project`를 저장한다.
- `tc_links(from_turn, from_seq, to_turn, file_key, file, line_start, line_end, kind, at, PRIMARY KEY(from_turn, from_seq, to_turn, file_key))`
  - `to_turn` 색인을 둔다.
  - `kind`: `read-ref | edit-ref`
- 파일 참조를 기록할 때, 같은 file_key를 **다른 대화**의 턴이 마지막으로 고친(edit·write) 기록을 찾아 연결을 남긴다.
- 연결에서 빼는 것:
  - README*, CLAUDE.md, AGENTS.md, MEMORY.md, .agentchat-project.json
  - `*.jsonl`
  - 경로에 `/.claude/projects/`, `/memory/`, `/handoff/`, `/uploads/`가 든 파일
- 해석기 주입: `tc.setResolver({convName(root), familyOf(project)})`. live-view가 넣는다.
- scope `project`: `t.project IN familyOf(현재 project)`. 현재 project가 없으면 conversation과 같다.
- 다른 대화의 줄에는 ` [대화 이름]`을 붙인다(toc·file·search).
- op `refs`(ref = 버전): 이 버전이 참조한 것(「참조: 대화 X의 vY · 파일 줄」)과 이 버전을 참조한 것(「참조됨: …」)
- pack: 맨 끝(가장 먼저 잘리는 자리)에 「[같은 프로젝트의 다른 대화]」를 둔다. 가족 안 다른 대화의 최근 턴 최대 6개, 이름 표시.
- MCP 도구(hooks/agentchat-mcp.js)의 turn_context에 scope `project`와 op `refs`를 더한다. 스키마는 짧게 유지한다(tests/token-opt).

## ④ 세션 시작 기록과 메모리 분리 (hooks/handoff.js, hooks/handoff-agy.js)

- stop 기록에 env의 `AGENT_CHAT_CONV`, `AGENT_CHAT_PROJECT`가 있으면 `conv`, `project` 필드를 넣는다.
- start·prompt 선택:
  - 현재 프로젝트 = env → 지도의 sessions[session_id] → cwd 경로(한 그룹에만 속할 때)
  - 기록의 프로젝트 = rec.project → 지도 sessions[rec.session_id] → convs[rec.conv] → rec.cwd 경로(한 그룹일 때)
  - 현재 프로젝트를 알면:
    - 가족 밖으로 확인된 기록은 뺀다.
    - 가족 안 다른 그룹의 기록에는 그룹 이름을 붙인다.
    - 프로젝트를 모르는 기록은 같은 폴더일 때만 넣고 「(프로젝트 미확인)」을 붙인다.
  - 현재 프로젝트를 모르면 지금처럼 고르되, 아는 기록에는 프로젝트 이름을 붙인다.
- Claude 메모리:
  - 대화마다 폴더가 나뉘면 저절로 나뉜다.
  - 등록부의 `claudeDirCollisions()`가 다른 그룹인데 인코딩이 같은 폴더를 찾아 프로젝트 패널에 경고한다.
  - 이미 섞인 메모리 파일 정리는 메인 세션이 한다.

## ⑤ 지난 기록 정정 (서버 시작 때 한 번)

- `migrations(id TEXT PRIMARY KEY, at TEXT, report TEXT)`. `records-v1`이 없을 때만 실행한다. 짧은 동기 부분(시드, 대화 지정)은 첫 요청 전에 끝나고, 나머지는 백그라운드에서 돈다. 모든 쓰기가 추가·멱등이고 `records-v1`은 맨 끝에만 표시하므로 다시 시작을 막지 않는다(중간에 끊기면 다음 시작 때 다시 돈다).
- 커밋뿐 아니라 옛 작업 버전(`runs.final.changes`)도 대조해 `record_corrections`(kind `run-changes`)에 남긴다.
- 할 일:
  - 대화 지정:
    - 사용자 확인: 이 프로젝트의 대화 1개→agentchat-studio, 프로젝트 D의 대화 1개→project-d
    - 이름 근거: 대화 이름으로 프로젝트 B의 대화 3개→project-b, 프로젝트 E의 대화 1개→project-e
    - 나머지는 그 대화가 고친 파일의 그룹이 과반이면 auto, 아니면 미지정
  - `tc_turns.project`를 채운다.
  - 기존 파일 참조로 `tc_links`를 채운다.
  - 자동 커밋 정정: 등록 프로젝트 중 auto_push인 저장소의 `auto-push turn <run8>` 커밋마다 파일 목록을 대조한다.
    - 그 run의 턴이 그 파일을 고친 기록이 있는가?
    - 없으면 같은 시간 범위(앞 커밋 시각, 이 커밋 시각]에 그 파일을 고친 턴을 찾는다.
    - 결과를 `record_corrections(id, kind, target, named_turn, actual_json, unknown_json, note, at)`에 남긴다.
  - **git 기록은 다시 쓰지 않는다.**
  - 보고서는 `STATE_DIR/records-migration-report.md`.
- 멱등이어야 하고, 새 표·새 열만 쓴다. 기존 행은 지우지 않는다.

## 1차 구현 뒤 확정한 결정 (메인 세션, 2026-12-08)

- ① 겹침 판단: 같은 폴더(또는 그 안·바깥 폴더)를 감시했거나, 그 폴더 안 파일을 주장한 다른 턴이면 겹친 것으로 본다. 출처 불명 변경은 커밋하지 않고 `final.unknown`에 남는다. 수동 GitHub 동기화(paths=null)는 지금처럼 전체를 올린다.
- ③ scope `project`는 가족의 턴과 호출한 대화 자신의 턴을 함께 보여 준다. 연결은 그 파일의 **가장 최근 수정(누가 했든)이 다른 대화의 것일 때만** 만든다. 내 대화가 더 나중에 고쳤으면 연결하지 않는다.
- ④ 기록 필드 이름은 `conv`, `project_id`다. `project`는 예전처럼 폴더 이름이다. 공통 코드는 `hooks/handoff-project.js`에 있어 **배포할 때 함께 복사해야 한다.** 지도 위치는 `<로그 폴더>/state/project-map.json`(= 서버 STATE_DIR)이다. 서버는 CLI env에 `AGENTS_PROJECT_MAP`도 넣는다. Antigravity 대화 id도 `sessions`에 넣는다.
- 등록부:
  - `seed()`는 한 번만 돈다(`migrations`의 `projects-seed-v1`). 사용자가 지운 시드 항목은 되살리지 않는다.
  - 하위 프로젝트가 있는 그룹은 지울 수 없다.
  - 등록 프로젝트 id로 대화를 지정하면 그 그룹을 실제로 만든다.
- ⑤ 진입점: `runRecordsMigration({ db, tc, registry, conversations, repos, stateDir, log }) → Promise<report|null>`
  - `src/projects/records-migration.js`
  - `conversations`: `[{root, name, cwd, sessions:[id]}]`
  - `repos`: auto_push가 켜진 등록 프로젝트 `[{projectId, folder}]`

## 대화 삭제와 대화 단위 기록 (2026-12-10 추가)

1.2.0에서 대화 삭제(「🗑 대화 삭제」, `POST /api/delete`)를 더하면서 이 문서의 저장소들이 다음처럼 정리된다. 자세한 순서는 [how-it-works.md](../how-it-works.md#대화와-세션)에 있다.

- 삭제 표시: `webchat-sessions.json`의 `deleted`(세션 → 삭제 시각)를 먼저 저장하고, 그 시각까지의 공유 기록 줄은 읽을 때 빠진다. 표시는 지우지 않는다. 남은 정리는 `deletePending`에 두고 다음 시작 때 끝낸다.
- 턴 기록(③): `deleteTurns`가 그 세션의(또는 그 세션을 뿌리로 하는, 자기 세션 없이 이어간) 삭제 시각 이전 턴의 `tc_turns`, `tc_entries`, `tc_file_refs`, `tc_fts`와 양쪽 방향의 `tc_links`를 지운다. 다시 돌려도 된다. `objects`의 본문은 작업 버전과 함께 쓰고 중복을 없앤 저장소라 지우지 않는다.
- 대화별 프로젝트 지정(②): 등록부의 지정을 지우고 훅용 지도(`project-map.json`)를 다시 쓴다.
- 공유 기록(④가 쓰는 파일): 다른 프로세스가 덧붙이는 파일이라 크기·수정 시각을 확인하며 다시 쓴다. 훅이 공유 기록 대신 작업 폴더의 `.agents/handoff.jsonl`에 적어 둔 줄은 지우지 않고, 나중에 옮겨지면 삭제 표시가 가린다.
- 작업 버전·자동 커밋(①)과 지난 기록 정정 결과(⑤)는 건드리지 않는다.

## 파일 소유 (병렬 작업 충돌 방지)

| 작업자 | 소유 파일 | live-view.js |
|---|---|---|
| W1 ① | src/versions/work-versions.js, src/studio/vcs/studio-catalog.js, 새 시험 | 고치지 않음. 필요한 호출부 변경을 보고 |
| W2 ③ | src/studio/ops/turn-context.js, hooks/agentchat-mcp.js(turn_context 항목만), 새 시험 | 고치지 않음. 보고 |
| W3 ④ | hooks/handoff.js, hooks/handoff-agy.js, 새 시험 | 고치지 않음 |
| W4 등록부 | src/projects/project-registry.js(새), 새 시험 | 고치지 않음 |
| W5 ②·통합 | src/server/live-view.js(화면 포함), web/* | 소유 |
| W6 ⑤ | src/projects/records-migration.js(새), 새 시험 | W5가 연결 |

## 지켜야 할 것

- 작업 사본: `<작업 트리>`(브랜치 `records-by-conversation`). 개발 저장소 본체, NAS 운영본(`A:\...\MCP`), 운영 DB(`%LOCALAPPDATA%\agentchat-vcs-local\handoff\state\work-versions.sqlite`)는 **건드리지 않는다**. 운영 서버(47831)에는 GET 조회만 한다.
- 토큰을 쓰는 실제 모델 턴은 돌리지 않는다. 시험은 node --test와 가짜 CLI 인스턴스 시험만 쓴다.
- 인스턴스 시험(포트 478xx)은 **한 번에 하나만** 돌린다. 동시에 돌리면 거짓 실패가 난다.
- PAGE 템플릿 안의 줄바꿈 이스케이프는 `\\n`으로 쓴다.
- 긴 한 줄 문장 중간의 주석은 `/* */`로 쓴다(`//`는 줄 끝까지 삼킨다).
- PAGE 바로 뒤 "`;" + 빈 줄 + "server.listen"은 유지한다.
- 클래스·id에 ad/ads/adv/advert/sponsor/promo를 쓰지 않는다.
- 사용자에게 묻는 대화상자는 askText/askYes를 쓴다.
- 답 카드는 `#list .card`로 찾는다.
- 턴 없이 도는 새 작업은 holdWork/later를 쓴다.
- Claude 도구 목록을 고치면 Bash 옆에 PowerShell도 넣는다.
- Node는 짧은 cwd에서 실행한다. 백슬래시가 든 파일은 Write 도구로 쓴다.
