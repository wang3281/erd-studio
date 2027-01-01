# ERD Studio

[English](README.md) | **한국어**

ERD Studio는 로컬 우선 방식의 시각적 데이터베이스 설계 도구입니다. MySQL 또는 PostgreSQL DDL을 붙여 넣어 ER 다이어그램을 확인하고 편집할 수 있으며, 증분 DDL을 안전하게 병합하고 모델을 SQL, DBML, Mermaid, PNG 또는 JSON으로 내보낼 수 있습니다.

> `0.1.0-alpha`: 평가 및 소규모 자체 호스팅 환경에 적합합니다. 중요한 작업은 백업하고, 생성된 DDL을 데이터베이스에 적용하기 전에 반드시 검토하세요.

![ERD Studio에 표시된 26개 테이블 규모의 마켓플레이스 스키마](docs/images/marketplace-overview.png)

## 주요 기능

- `CREATE TABLE`, `ALTER TABLE`, 외래 키와 `ON DELETE`/`ON UPDATE`, 주석, 고유성, NULL 허용 여부 및 자동 증가 메타데이터를 파싱합니다. `pg_dump --schema-only` 결과도 읽습니다.
- 바뀐 데이터베이스의 SQL을 다시 가져올 수 있습니다. Smart Merge는 바뀐 컬럼과 외래 키를 반영하고 기존 엔티티 ID, 위치, 수동 관계는 보존합니다. 입력 DDL이 컬럼을 없애서 함께 사라지는 수동 관계와 입력 DDL에 없는 테이블은 미리보기에 표시하며, 그런 테이블은 삭제하기로 고르지 않으면 그대로 남습니다.
- 큰 스키마를 단계적으로 읽을 수 있습니다. 업무 도메인으로 거르고, 확대 비율에 따라 테이블에 표시되는 정보량이 달라지며, 테이블을 선택하면 직접 연결된 부모·자식만 밝게 표시됩니다.
- `Shift`+클릭으로 두 테이블 사이의 최단 조인 경로를 찾고, `Cmd/Ctrl+K`로 물리명·논리명·컬럼명을 검색해 바로 이동합니다.
- 지금 보는 화면을 그대로 공유합니다. 주소창이 항상 현재 화면을 나타내므로, 링크를 연 팀원에게 같은 포커스·필터·위치가 보입니다.
- PostgreSQL, MySQL, DBML, Mermaid, PNG 및 무손실 ERD Studio JSON으로 내보낼 수 있습니다.
- Claude Code, Cursor, Codex 같은 AI가 [MCP](mcp/README.ko.md)로 프로젝트를 읽고 고칠 수 있습니다. 바뀐 내용은 열어 둔 다이어그램에 바로 나타납니다.
- 브라우저에서만 사용할 수 있으며, 선택 사항인 Fastify/SQLite 서버를 추가하면 프로젝트 공유와 AI 관계 제안을 사용할 수 있습니다.

공개 예제인 [`examples/marketplace-platform.sql`](examples/marketplace-platform.sql)에는 테이블 26개, 컬럼 242개, 외래 키 47개가 포함되어 있습니다. 함께 제공되는 증분 예제는 테이블 2개와 외래 키 5개를 추가하여 Smart Merge를 검증합니다.

## 빠른 시작

Node.js 22.14 이상 또는 24를 지원합니다.

```bash
git clone <your-fork-url>
cd erd-studio

cd client
npm ci
npm run dev
```

`http://localhost:5173`을 여세요. 서버가 없어도 로컬에서 편집, 가져오기 및 내보내기를 사용할 수 있습니다. 상태 표시줄에는 `Local draft — kept in this browser`가 표시되며, 서버 Open/Save와 자동 저장은 비활성화됩니다.

공유 프로젝트를 활성화하려면 다음을 실행하세요.

```bash
cd server
cp .env.example .env
# EDIT_PASSWORD는 로컬에서 설정하세요. .env를 커밋하지 마세요.
npm ci
npm run dev
```

개발 중에는 Vite가 `/api` 요청을 `http://localhost:3001`로 프록시합니다.

AI가 이 프로젝트들을 다루게 하려면 [MCP 서버](mcp/README.ko.md)를 설정하세요.

## 스키마 읽기와 공유

빈 캔버스의 `이커머스 샘플 보기`를 누르면 아무것도 가져오지 않고 7개 테이블 예제로 모든 기능을 써볼 수 있습니다.

| 하고 싶은 일 | 방법 |
|---|---|
| 한 도메인만 보기 | 왼쪽 사이드바의 칩을 고릅니다. 도메인은 테이블 이름과 주석으로 추정하며, 테이블의 편집 탭에서 `Domain`을 직접 지정할 수 있습니다. |
| 테이블 하나 숨기기 | 사이드바에서 체크를 해제합니다. |
| 정보량 바꾸기 | 확대 비율을 바꿉니다. 50% 미만은 이름만, 100%까지는 키와 상태 컬럼, 그 이상은 모든 컬럼과 타입을 표시합니다. 간략 / PK·FK / 전체 버튼으로 고정할 수도 있습니다. 약 18% 미만에서는 행을 읽을 수 없으므로 고정해도 이름만 표시합니다. |
| 테이블에 집중하기 | 테이블을 클릭합니다. 오른쪽에 상세 정보가 열리고 연결된 테이블만 밝게 남습니다. |
| 조인 경로 찾기 | 두 테이블을 `Shift`+클릭하거나, 오른쪽 패널의 관계 흐름 탭에서 시작합니다. |
| 화면 공유하기 | 공유 버튼이 현재 링크를 복사합니다. 먼저 프로젝트를 서버에 저장해야 다른 사람이 열 수 있습니다. |

링크는 읽기 쉬운 쿼리 파라미터로 되어 있어 직접 작성할 수도 있습니다.

```
https://erd.example.com/?project=shop&domain=order&focus=orders&depth=1&zoom=85
```

| 파라미터 | 의미 |
|---|---|
| `project` | 열 서버 프로젝트. 비공개 프로젝트는 먼저 비밀번호를 묻습니다. |
| `domain` | 표시할 도메인(쉼표로 구분): `member`, `order`, `product`, `delivery`, `system`, `etc` 또는 직접 지정한 이름 |
| `focus`, `depth` | 선택한 테이블과 밝게 표시할 관계 단계(1–3) |
| `relation` | 테이블 대신 선택한 관계선. 예: `relation=orders,user_id,users,id` |
| `zoom`, `x`, `y` | 확대 비율(%)과 캔버스 중앙의 좌표 |
| `mode`, `line` | `overview`, `keys`, `full` / 까마귀발 표기는 `line=crow` |
| `hide` / `only` | 숨길 테이블 / 이 테이블만 표시 |
| `path` | 조인 경로를 찾을 두 테이블. 예: `path=users,discount_coupons` |
| `inferred` | `1`이면 추론된 관계도 표시 |
| `sample` | `ecommerce`이면 프로젝트 대신 내장 샘플을 엽니다. |

이름이 같은 테이블이 둘이면 두 번째는 `users~2`로 적고, 이미 쓰인 번호라면 더 큰 번호를 씁니다.

링크에는 테이블 이름이 들어 있습니다. 팀 밖에 올릴 때는 스키마와 똑같이 취급하세요.

서버를 함께 실행하면 같은 프로젝트를 열어 둔 사람들이 서로의 아바타를 볼 수 있습니다. 그중 한 명이나 AI가 저장한 내용은 5초쯤 안에 다른 사람 화면에도 나타나고, 그 사람이 아직 저장하지 않은 변경과 합쳐집니다. `Cmd/Ctrl+Z`를 누르면 되돌립니다. 같은 항목을 양쪽에서 바꿨다면 나중에 저장한 쪽이 남습니다. 접속 정보는 메모리에 1분 미만으로만 보관되며, 이름은 각자 초대 창에서 입력한 이름이나 OAuth 표시 이름입니다.

## 보안 기본값

- 프로젝트 이름과 스키마는 기본적으로 비공개입니다. 익명 읽기 접근은 `PROJECT_READ_ACCESS=public`을 명시적으로 설정해야만 허용됩니다.
- 편집자·관리자 비밀번호는 토큰으로 반환되거나 브라우저에 저장되지 않습니다. 로그인하면 불투명하고 해시되며 만료되는 서버 세션과 HttpOnly `SameSite=Strict` 쿠키가 생성됩니다.
- 운영 모드는 HTTPS `APP_BASE_URL`과 `COOKIE_SECURE=true`가 없으면 시작되지 않습니다.
- 상태를 변경하는 요청은 설정된 동일 출처에서만 허용됩니다.
- OAuth 쿠키와 편집자 쿠키는 분리됩니다. Codex provider 모드는 loopback 전용입니다.

ERD 스키마와 AI 프롬프트에는 민감한 업무 정보가 포함될 수 있습니다. 앱을 인터넷에 공개하기 전에 [한국어 보안 정책](SECURITY.ko.md)과 [한국어 서버 배포 안내](server/README.ko.md)를 읽으세요.

## 검증

```bash
cd client
npm ci
npm run verify
npm audit --audit-level=moderate

cd ../server
npm ci
npm run typecheck
npm run lint
npm test
npm run build
npm audit --audit-level=moderate

cd ../mcp
npm ci
npm run typecheck
npm test
npm audit --audit-level=moderate
```

CI는 Node.js 22와 24에서 위 검사를 실행하며, [자동 검사(guards)](guards/README.ko.md), Browser E2E, Security E2E, CodeQL, 비밀정보 스캔 및 Moderate 이상 의존성 게이트도 함께 실행합니다.

## 지원 범위와 제한사항

- 지원 배포 구성은 HTTPS 뒤의 Fastify 프로세스 1개와 SQLite 데이터베이스 1개입니다.
- 공유 편집자·관리자 비밀번호는 인스턴스 전체에 적용되며, 사용자별 프로젝트 ACL은 포함되지 않습니다.
- DDL 파서는 일반적인 MySQL/PostgreSQL 구문을 대상으로 하며, 모든 벤더 확장이나 프로시저 구문을 지원하지는 않습니다. 여러 컬럼으로 된 외래 키와 고유 제약, `CHECK` 제약, 일반 인덱스는 가져오지 않습니다.
- 다른 데이터베이스용으로 내보내면 대응하는 타입과 기본값으로 바꿉니다. 바뀐 타입은 SQL 주석으로, 빠진 기본값의 개수는 앱 알림으로 표시합니다. 실행하기 전에 파일을 확인하세요.
- 이름만 보고 추론한 관계는 외래 키로 내보내지 않고 주석으로 적습니다. 외래 키로 내보내려면 관계를 직접 그리거나 추론된 관계의 기수, `ON DELETE`, `ON UPDATE`를 고치세요. 고친 관계도 N:M이거나 두 컬럼의 타입이 맞지 않으면 SQL에는 주석으로 남습니다.
- 입력 DDL이 데이터베이스의 일부일 수 있으므로, Smart Merge는 입력 DDL에 없는 테이블을 미리보기에서 고르기 전까지 삭제하지 않습니다. 반대로 입력 DDL이 `CREATE TABLE`로 만드는 테이블은 전체 정의로 봅니다. 그 `CREATE TABLE`과 뒤따르는 `ALTER TABLE`에 없는 컬럼, 키, 외래 키는 사라집니다. `DROP TABLE`은 읽지 않습니다.
- Smart Merge는 스키마를 뺀 이름으로 테이블을 찾습니다. 그래서 `audit.users` 같은 테이블이 캔버스의 `users` 테이블을 바꿉니다. 적용하기 전에 미리보기를 확인하세요.
- 서버에 아직 저장하지 않은 변경은 이 브라우저에 백업되고, 다음 방문 때 복원할지 묻습니다. 백업은 탭마다 따로 남고, 아직 열려 있는 탭의 작업은 다른 탭에 제안되지 않습니다(HTTPS 또는 localhost에서). 최근 10개까지 보관되며, 서버 저장에 성공하면 삭제됩니다. 다른 곳으로 옮길 수 있는 사본이 필요하면 JSON으로 내보내세요. 서버 자동 저장은 프로젝트를 한 번 이상 저장하거나 연 뒤에 시작됩니다.
- 복원한 초안은 새 초안으로 열리므로, 서버에 보관하려면 Save As를 사용하세요. 초안을 복원하거나 프로젝트를 열 때 저장하지 않은 편집이 있었다면, 그것도 다시 복원할 수 있게 남겨 둡니다.
- 이름만으로 알 수 없는 테이블의 도메인은 추정하지 않고 기타로 분류합니다.

클라이언트는 [Pretendard](https://github.com/orioncactus/pretendard)와 [JetBrains Mono](https://github.com/JetBrains/JetBrainsMono) 글꼴을 함께 배포합니다. 두 글꼴 모두 SIL Open Font License 1.1을 따르며, 외부에서 글꼴을 내려받지 않습니다.

## 한국어 문서

- [기여 안내](CONTRIBUTING.ko.md)
- [보안 정책](SECURITY.ko.md)
- [행동강령](CODE_OF_CONDUCT.ko.md)
- [인터넷 배포 안내](deploy/README.ko.md)
- [공개 알파 릴리스 절차](docs/RELEASING.ko.md)
- [서버 운영 안내](server/README.ko.md)

[변경 이력](CHANGELOG.md)과 [Apache-2.0 라이선스](LICENSE)도 확인하세요.
