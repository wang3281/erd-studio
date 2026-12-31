# 자동 검사 (guards)

[English](README.md) | **한국어**

`client/`, `server/`, `mcp/`의 테스트는 입력 하나에 앱이 무엇을 하는지 확인합니다. 여기의 검사는 어떤 입력에도 지켜져야 하는 법칙을 확인합니다. 예를 들면 "가져온 SQL을 다시 내보내면 실제 PostgreSQL이 똑같은 테이블을 만든다"입니다. 긴 목록과 무작위 순서로 확인하고, 맞고 틀림은 ERD Studio를 전혀 모르는 다른 프로그램이 판정합니다.

| 폴더 | 지켜져야 하는 것 | 판정하는 쪽 |
|---|---|---|
| `static/` | 예시 설정, 워크플로, 문서, 환경 변수가 서로 맞고, 린트 규칙마다 찾아야 할 것을 찾는다 | 파일 자체 |
| `sql/` | 데이터베이스가 읽는 대로 읽는다. 표기가 달라도, 일부가 깨져 있어도 마찬가지이고, 걸리는 시간은 길이에 비례한다 | PostgreSQL, MySQL, SQLite, `pg_dump` |
| `export/` | SQL, DBML, Mermaid에 다이어그램이 빠짐없이 들어 있고, 이름이나 주석이 명령문이 되지 않는다 | PostgreSQL, MySQL, DBML과 Mermaid의 파서 |
| `merge/` | Smart Merge 뒤의 다이어그램은 SQL과 같고, 나머지는 그대로이며, 미리보기는 바뀌는 것만 정확히 말한다 | PostgreSQL, MySQL, Chromium |
| `state/` | 네트워크가 끊기고 탭이 여러 개여도 실행 취소, 초안, 저장, 병합이 작업을 잃지 않고 사실과 다른 말을 하지 않는다 | 검사가 따로 적는 장부 |
| `server/` | 모든 경로와 설정이 HTTP와 문서대로 동작하고 비밀 값이 새지 않는다 | HTTP 규격, 같은 데이터베이스를 쓰는 다른 프로세스, 실제 Codex |
| `mcp/` | AI 앱이 받는 답은 사실이고, 변경은 도구의 설명대로만 이루어지며, 되돌리거나 동시에 작업해도 다른 사람의 작업을 잃지 않고, 비밀 값이 새지 않는다 | PostgreSQL, MySQL, 검사가 따로 적는 장부 |
| `canvas/` | 어떤 확대 비율과 화면에서도 테이블, 선, 글자를 읽고 누를 수 있다 | 기하 계산 |

가장 단순한 검사는 타입과 린트 규칙입니다. `client/eslint-rules.js`, `server/eslint-rules.js`와 그 옆의 ESLint 설정에 있고 `cd client && npm run lint`와 `cd server && npm run lint`로 실행합니다.

## 실행

```bash
npm ci --prefix client && npm ci --prefix server && npm ci --prefix mcp && npm ci --prefix guards
cd client && npx playwright install --only-shell chromium && cd ..
docker run --rm -d -p 3306:3306 -e MYSQL_ALLOW_EMPTY_PASSWORD=yes mysql:8.4

cd guards
npm run typecheck
GUARDS_MYSQL_URL=mysql://root@127.0.0.1:3306 npm test
```

`npx vitest run sql/`처럼 폴더 하나만 돌릴 수 있습니다. PostgreSQL은 의존성에 들어 있습니다. `GUARDS_MYSQL_URL`이 없으면 MySQL이 필요한 검사를 건너뜁니다. 그래서 목록은 이 값을 두고 갱신하세요. 목록은 위 명령으로 켠 MySQL에 맞춰져 있고, 설정이 다른 서버에서는 검사가 이유를 말하고 멈춥니다.

## 검사가 실패하면

검사 옆의 `known/*.txt`는 지금 앱이 제대로 하지 못하는 것의 목록입니다. 목록이 늘어도, 줄어도 검사가 실패합니다.

- **New:** 이번 변경으로 전에 없던 문제가 생겼습니다. 코드를 고치세요.
- **Gone:** 이번 변경으로 문제가 고쳐졌습니다. `npm run accept`를 실행하고, 달라진 줄을 읽은 뒤 짧아진 목록을 커밋하세요.
- **`product/`의 타입 오류:** 함수가 옮겨졌거나 앱에 새 동작이나 필드가 생겼습니다. 앱의 구조를 아는 것은 `product/`의 파일뿐이니 거기만 맞추세요. 법칙은 그대로 둡니다.
- **답을 이해하지 못한다는 오류:** MCP 서버의 답에 쓰인 말이 달라졌습니다. 그 말을 아는 것은 `product/mcp.ts`뿐이니 거기만 고치세요. 새 도구를 더했다면 `guards/mcp/read.guard.ts`에 예시도 하나 넣으세요.
- **린트 오류:** 메시지에 무엇으로 바꿔 써야 하는지 나옵니다. `eslint-suppressions.json`은 규칙보다 먼저 있던 곳의 목록이고, 짧아지기만 해야 합니다.

새 줄을 받아들이는 것은 새 동작이 의도한 것일 때만 맞습니다. 이유를 Pull Request에 적으세요. 공격에 쓰일 수 있는 문제는 이 목록에 넣지 말고 [보안 정책](../SECURITY.ko.md)대로 알려 주세요.

## 새 검사 쓰기

- 앱의 목적만 아는 사람이 버그를 알기 전에도 쓸 수 있었을 법칙을 쓰세요. 버그 하나를 위한 테스트는 `client/`, `server/`, `mcp/` 중 한 곳에 둡니다.
- 입력은 설명서, 문법, 데이터베이스가 스스로 알려 주는 목록, 시드가 고정된 무작위 순서에서 가져오세요.
- 우리 코드가 아닌 것이 판정하게 하세요.
- 얼마나 많이 보았는지 `expectAtLeast`로 밝히세요. 아무것도 보지 않는 검사는 언제나 통과합니다.
- 문구, 클래스 이름, 픽셀, 초를 고정하지 마세요. 속도는 `lib/growth.ts`로 `n`과 `4n`의 시간을 비교하세요.

## 보지 못하는 것

- 가져오기 창을 뺀 화면 컴포넌트 안에서만 일어나는 일. 일부는 `client/e2e`의 브라우저 테스트가 봅니다.
- AI 앱이 `mcp/`의 MCP 서버를 얼마나 잘 쓰는지. 검사는 도구를 부르기만 합니다.
- Firefox, Safari, 실제 휴대폰, 실제 GitHub 로그인.
