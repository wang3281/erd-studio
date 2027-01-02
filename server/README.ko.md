# ERD Studio 서버

[English](README.md) | **한국어**

선택 사항인 ERD Studio 서버는 공유 프로젝트 저장소, 편집자·관리자 세션, GitHub OAuth AI 접근 및 AI provider routing을 제공합니다. 지원 구성은 Fastify 프로세스 1개와 SQLite 데이터베이스 1개입니다.

## 인증과 프로젝트 접근

`POST /api/auth/login`은 동일 출처에서 `{password}`를 받습니다. 성공 응답에는 `{ok, role}`만 포함되며 불투명한 편집자 세션 쿠키가 설정됩니다. 원본 비밀번호는 bearer token이 아니며 반환되지 않습니다. 세션 토큰은 256-bit 난수이고 SQLite에는 SHA-256 해시만 저장됩니다. 세션은 기본적으로 8시간 후 만료됩니다.

프로젝트 읽기는 기본적으로 비공개입니다.

| Method | Path | 접근 권한 |
|---|---|---|
| GET | `/healthz` | 익명. 서버 자체 port에서만 열리며 nginx 템플릿은 전달하지 않음 |
| POST | `/api/auth/login` | 동일 출처 비밀번호 로그인 |
| GET | `/api/auth/me` | 익명 세션 요약 |
| POST | `/api/auth/editor/logout` | 동일 출처 편집자 세션 로그아웃 |
| POST | `/api/auth/logout` | 동일 출처 OAuth + 편집자 전체 로그아웃 |
| GET | `/api/projects` | 편집자 세션 또는 `PROJECT_READ_ACCESS=public`일 때 익명 |
| GET | `/api/projects/:name` | 편집자 세션 또는 `PROJECT_READ_ACCESS=public`일 때 익명 |
| PUT | `/api/projects/:name` | 동일 출처 편집자·관리자 세션 |
| PATCH | `/api/projects/:name` | 동일 출처 편집자·관리자 세션 |
| DELETE | `/api/projects/:name` | 동일 출처 편집자·관리자 세션 |
| POST | `/api/presence/:name` | 프로젝트를 보고 있는 사람을 돌려주는 동일 출처 heartbeat. 편집자 세션 또는 `PROJECT_READ_ACCESS=public`일 때 익명. 메모리에만 보관 |
| POST | `/api/ai/chat/completions` | 동일 출처 관리자 세션 또는 활성화된 OAuth AI 권한. Codex는 로컬 관리자만 가능 |

`PATCH`는 바뀐 부분만 저장합니다. 변경의 기준이 되는 버전을 `If-Match`로 보내고, 본문에는 `change`와 `sha256`을 넣습니다.

```json
{
  "change": {
    "version": 1,
    "name": "shop",
    "entities": [[0, 7], { "id": "t8", "name": "orders", "columns": 7, "position": { "x": 300, "y": 0 }, "width": 220, "height": 96 }, [8, 12]],
    "relations": [[0, 19]],
    "viewport": { "x": 0, "y": 0, "zoom": 1 }
  },
  "sha256": "…"
}
```

`change`는 새 프로젝트이지만, 두 목록에서 `[시작 위치, 개수]`는 저장된 목록의 항목을 뜻하고 나머지 항목은 전체 내용을 적습니다. 테이블의 `columns` 자리에 숫자가 있으면 저장된 목록에서 그 위치에 있는 테이블의 컬럼을 뜻합니다. 저장된 항목은 한 번씩만 쓸 수 있습니다. `sha256`은 `JSON.stringify`로 만든 새 프로젝트 JSON(UTF-8)의 체크섬입니다. 서버는 `PUT`과 같은 형식으로 저장하고, 검사·제한·충돌 응답도 같습니다. 결과의 체크섬이 다르면 아무것도 저장하지 않고 `422`로 응답하며, 클라이언트는 `PUT`으로 프로젝트 전체를 보냅니다.

`GET /api/projects/:name`은 `If-None-Match`가 현재 버전이면 본문 없이 `304`로 응답합니다. 앱은 열려 있는 프로젝트를 5초마다 이렇게 확인하며, 이 응답은 익명 읽기 횟수 제한에 포함되지 않습니다.

프로젝트에 대한 `GET`, `PUT`, `PATCH` 응답의 끝에는 `updatedAt`, `version`, `uid`가 있습니다. `uid`는 프로젝트를 저장해도 그대로이고, 삭제한 프로젝트와 같은 이름으로 새로 만들면 달라집니다.

OAuth와 편집자 세션은 서로 다른 쿠키를 사용합니다. 편집자 쿠키는 로컬 HTTP 개발 환경에서 `erd-editor-session`, 보안 운영 환경에서 `__Host-erd-editor-session`입니다. OAuth 세션 쿠키는 별도로 유지됩니다.

## 설정

로컬 개발 시 `.env.example`을 `.env`로 복사하고 값을 로컬에서 입력하세요.

| 변수 | 기본값 | 설명 |
|---|---|---|
| `EDIT_PASSWORD` | 필수 | 인스턴스 전체 편집자 비밀번호 |
| `ADMIN_PASSWORD` | 미설정 | 자체 호스팅 AI fallback을 위한 별도 관리자 비밀번호 |
| `PROJECT_READ_ACCESS` | `private` | `private` 또는 명시적인 익명 `public` 읽기 |
| `EDITOR_SESSION_TTL_HOURS` | `8` | 편집자·관리자 세션 수명. 0보다 크고 최대 168 |
| `APP_BASE_URL` | 개발 환경에서는 요청 origin | 공개 origin. 운영 환경에서는 HTTPS 필수 |
| `COOKIE_SECURE` | `APP_BASE_URL`이 HTTPS이면 `true`, 아니면 `false` | 운영 환경에서는 `true`로 적어야 합니다. `APP_BASE_URL`이 HTTPS이면 `false`로 적어도 적용되지 않습니다 |
| `DB_PATH` | `./erd.db` | SQLite 데이터베이스 경로 |
| `HOST` | `127.0.0.1` | listen 주소 |
| `PORT` | `3001` | listen port |
| `TRUST_PROXY` | `loopback` | `X-Forwarded-*` 헤더를 믿을 리버스 프록시의 주소. 쉼표로 구분해 적고, 아무것도 믿지 않으려면 `false`를 적습니다. [리버스 프록시 뒤에서 실행하기](#리버스-프록시-뒤에서-실행하기) 참고 |
| `AI_PROVIDER` | `litellm` | `litellm` 또는 loopback 전용 `codex` |
| `LITELLM_BASE_URL` | 미설정 | OpenAI 호환 upstream |
| `LITELLM_API_KEY` | 미설정 | upstream 인증정보 |
| `LITELLM_MODEL` | 미설정 | 서버에서 강제할 선택적 model |
| `CODEX_MODEL` | Codex 기본값 | 선택적 로컬 subscription model |
| `AI_RATE_LIMIT_MAX` | `20` | 한 사람이 정해진 시간 안에 보낼 수 있는 AI 요청 수 |
| `AI_RATE_LIMIT_WINDOW_MS` | `60000` | 위 제한을 적용하는 시간(ms) |
| `AI_MAX_CONCURRENT_REQUESTS` | `8`, Codex는 `2` | 동시에 실행하는 AI 요청 수 |
| `AI_MAX_TOKENS` | `4096` | 응답 하나의 최대 토큰 수 |
| `GITHUB_OAUTH_CLIENT_ID` | 미설정 | GitHub OAuth application ID |
| `GITHUB_OAUTH_CLIENT_SECRET` | 미설정 | GitHub OAuth secret |
| `LOG_LEVEL` | `info` | Fastify log level |

`HOST=`나 `DB_PATH=`처럼 값을 비워 두면 설정하지 않은 것으로 보고 기본값을 씁니다. `DB_PATH=:memory:`이면 프로젝트가 서버가 멈출 때까지만 남으며, 시작할 때 이를 알립니다.

운영 모드(`NODE_ENV=production`)는 `APP_BASE_URL`이 HTTPS를 사용하지 않거나 `COOKIE_SECURE=true`가 아니면 시작되지 않습니다. 비밀번호가 `.env.example`의 `[SET_LOCALLY]` 그대로이면 어떤 모드에서도 시작되지 않습니다. `AI_PROVIDER=litellm`이면 `LITELLM_BASE_URL`이 `http(s)` 주소가 아니거나 사용자 이름·비밀번호를 포함할 때, `LITELLM_API_KEY` 안에 줄바꿈처럼 헤더에 넣을 수 없는 문자가 있을 때도 시작되지 않습니다. `LITELLM_*` 값이 `[SET_LOCALLY]` 그대로이면 설정하지 않은 것으로 봅니다.

### 리버스 프록시 뒤에서 실행하기

로그인 시도는 접속 주소별로 제한하므로 서버가 실제 주소를 알아야 합니다. 기본값은 nginx 템플릿처럼 같은 컴퓨터에 있는 프록시에 맞습니다. 프록시가 다른 컨테이너나 다른 서버에 있으면 `TRUST_PROXY`에 그 주소를 적으세요. 적지 않으면 모든 사람이 한 주소로 세어져서, 누군가 비밀번호를 몇 번 틀리면 모두 1분 동안 로그인하지 못합니다.

프록시의 주소만 적으세요. 프록시 주소가 바뀌는 환경을 위해 `/`가 붙은 주소 범위, `linklocal`, `uniquelocal`도 쓸 수 있지만, 그 범위의 모든 컴퓨터가 `X-Forwarded-For`를 꾸며 내어 제한 없이 비밀번호를 추측할 수 있습니다. 이때는 서버가 시작할 때 경고합니다. 같은 이유로 서버 포트에는 프록시만 접속할 수 있게 하세요.

클라이언트가 gzip을 받을 수 있고 프로젝트가 약 14KB보다 크면 서버가 `GET /api/projects/:name`의 응답을 직접 압축하므로 프록시에 압축 규칙을 따로 둘 필요가 없습니다. 프록시는 nginx의 기본 동작처럼 `Accept-Encoding`을 그대로 전달해야 합니다.

### 제한

- 틀린 비밀번호는 IPv4 주소 또는 IPv6 `/64`마다 1분에 10번, IPv6 `/48`마다 1분에 50번까지입니다.
- `PROJECT_READ_ACCESS=public`이면 편집자로 로그인하지 않은 사람은 IPv4 주소 또는 IPv6 `/64`마다 1분에 프로젝트를 120번까지 열 수 있습니다.
- `PUT /api/projects/:name`은 본문을 17MB까지 받고, 그 안의 프로젝트는 공백을 뺀 JSON으로 16,000,000바이트까지 저장합니다. `PATCH`의 본문과 그 결과로 만들어지는 프로젝트에도 같은 제한이 적용됩니다. 다른 요청은 훨씬 작은 크기만 받습니다. 본문을 읽기 전에 출처와 세션을 확인합니다.
- 요청 하나는 120초 안에 모두 도착해야 합니다.

## 실행과 검증

```bash
cd server
npm ci
npm run dev

npm run typecheck
npm run lint
npm test
npm run build
```

운영 환경에서는 먼저 빌드한 뒤 nginx 템플릿 뒤에서 비특권 서비스 사용자로 `node --enable-source-maps dist/index.js`를 실행하세요. 템플릿은 `deploy/nginx/erd.conf`에 있습니다.

## SQLite 수명주기

서버 시작 시 짧은 `CREATE TABLE/INDEX IF NOT EXISTS` 문으로 additive `editor_sessions` 테이블과 인덱스를 생성하고, `password_fingerprint` 컬럼이 없으면 추가합니다. `uid`를 아는 버전을 처음 시작할 때는 `projects`에도 이 컬럼을 추가하고 값을 채우므로, 모든 프로젝트 row를 한 번씩 다시 씁니다. 그 전에 데이터베이스를 백업하고 이전 서버를 멈춘 뒤, 데이터베이스 크기만큼 디스크 여유 공간을 확보하세요. 그다음 시작부터는 프로젝트 row를 다시 쓰지 않습니다. fingerprint가 없거나 비밀번호가 바뀐 편집자·관리자 세션은 삭제하므로, `0.1.0-alpha.2`에서 업그레이드하면 모두 한 번씩 다시 잠금을 해제해야 합니다. 이전 binary로 rollback해도 테이블을 그대로 둘 수 있으며 프로젝트 데이터에는 영향을 주지 않습니다. 의도적인 offline 정리 작업에서만 테이블을 제거하세요.

실시간 백업에는 SQLite 온라인 백업 기능을 사용하세요.

```bash
sqlite3 /var/lib/erd/erd.db ".backup '/secure-backups/erd.db'"
```

데이터베이스와 환경 파일은 서비스 계정만 접근할 수 있도록 제한하세요. 서버가 새로 만드는 데이터베이스는 서버를 실행한 계정만 읽을 수 있습니다. 이미 있는 데이터베이스의 권한은 바꾸지 않으며, 그 컴퓨터의 모든 사용자가 읽을 수 있으면 시작할 때 경고합니다.
