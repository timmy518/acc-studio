# NAS 메인 코디네이터(Docker) + PC 워커(로컬 용량 0) 설치 가이드

모든 VCS DB(SQLite WAL)·컨텍스트 FTS5 색인·`jj`·Dolt·자료 목록·백업을 **NAS 컨테이너 내부 로컬 파일시스템**에만 두고, PC·노트북은 구독 CLI 실행 워커로만 연결하는 구성입니다.

## 1. 폴더 구조 (Synology Container Manager 기준)

```text
/volume1/docker/
├── agentchat-secrets/
│   └── master.key          # AES-256-GCM 마스터 키 (컨테이너에 :ro 읽기 전용 마운트)
└── agentchat-vcs/
    ├── docker-compose.yaml # Container Manager 프로젝트 파일
    ├── data/               # SQLite WAL, FTS5, jj, Dolt, 자료 카탈로그, secrets.enc.json
    └── backups/            # NAS 자동 백업 저장소 (기본 경로 전용 무결성 아카이브 AGBK03)
```

- 마스터 키(`master.key`)와 암호 금고(`secrets.enc.json`)가 분리되어 있으며, 클러스터 토큰·웹 로그인 암호·백업 암호·NAS 계정 암호가 **어디에도 평문으로 저장되지 않습니다.**

## 2. Synology Container Manager에서 빌드·실행

1. DSM → **Container Manager → 프로젝트 → 생성**
2. 경로에 `/docker/agentchat-vcs` 선택 → 기존 `docker-compose.yaml` 사용
3. **빌드 및 시작** 클릭 (`Node 24 + Git + jj 0.48.0 + Dolt 2.8.0 + gh CLI + Python 3 + SQLite3` 자동 설치)
4. 상태가 `healthy`가 되면 브라우저에서 **`http://<NAS-IP>:47862/versions/studio`** 또는 **`/cluster`** 접속

## 3. 웹 로그인 비밀번호 & 비상 복구 코드 관리 (단방향 `scrypt` 해시)

- 운영 토큰(`cluster.token`, 백업 암호 등)은 AES-256-GCM 암호 금고(`secrets.enc.json`)에 보관됩니다.
- **웹 로그인 비밀번호와 1회용 비상 복구 코드**는 복호화 자체가 불가능한 **단방향 `scrypt` 해시**(`data/handoff/state/login-auth.json`)로만 저장됩니다.
- 비밀번호를 변경하면 **컨테이너를 재시작하지 않아도 즉시 반영**되며, 기존 로그인과 15분 잠금이 자동으로 초기화됩니다.

```bash
# 방법 1 (Synology DSM → Container Manager → agentchat-vcs → 터미널 bash)
node /app/deploy/vault-cli.js set-password

# 방법 2 (PC PowerShell에서 NAS 마운트 경로로 직접 재설정)
node "<NAS_MOUNT>\docker\agentchat-vcs\app\nas-deploy\vault-cli.js" set-password --state "<NAS_MOUNT>\docker\agentchat-vcs\data\handoff\state"

# 상태 확인 (평문·일부 글자 절대 미출력)
node /app/deploy/vault-cli.js status
```

- **외부 비상 복구**: `set-password` 최초 실행(또는 로그인 후 상단 `🔑 접속` → 복구 코드 발급) 시 1회용 복구 코드(`XXXX-XXXX-XXXX-XXXX`)가 한 번 표시됩니다. 외부에서 비밀번호를 잊었을 때 로그인 화면의 **`복구 코드로 재설정`**에서 바로 새 비밀번호로 바꿀 수 있습니다.
- 복구 코드까지 분실했다면 위 **방법 1(DSM 터미널)** 또는 **방법 2(집 PC)**로 언제든 강제 재설정할 수 있습니다.

## 4. Windows PC / 노트북을 연산 워커로 연결 (로컬 디스크 점유 거의 0)

PC에서 최초 1회 실행하면 클러스터 토큰이 PC의 로컬 AES-256-GCM 금고에 암호화 보관되며, 이후에는 인자 없이 실행됩니다.

```powershell
# 방법 A: NAS 공유 폴더의 금고에서 토큰을 직접 복호화해 연결 (토큰 복사 불필요)
node bin/worker.js --coordinator http://<NAS-IP>:47862 --vault-state <NAS마운트>\docker\agentchat-vcs\data\handoff\state --master-key <NAS마운트>\docker\agentchat-secrets\master.key

# 방법 B: 원격 노트북(Tailscale 등)에서 최초 1회 토큰 지정 후 로컬 금고에 암호화 저장
node bin/worker.js --coordinator http://<NAS-Tailscale-IP>:47862 --token <CLUSTER_TOKEN> --max-jobs 3

# 2회차부터는 이 한 줄만 실행
node bin/worker.js
```

- PC 워커는 작업할 때만 OS 임시 폴더에 해당 분기를 클론해 Claude/Codex/Antigravity를 실행하고, 변경본을 Smart HTTP Git으로 NAS에 푸시한 뒤 임시 폴더를 즉시 삭제합니다.
- PC를 끄면 NAS에 연결된 다른 PC/노트북 워커로 자동 페일오버됩니다.
