# ERD Studio MCP 서버

[English](README.md) | **한국어**

Claude Code, Claude Desktop, Cursor, Codex 같은 AI 앱이 ERD Studio 서버에 저장된 프로젝트를 읽고 고칠 수 있게 하는 프로그램입니다. [Model Context Protocol](https://modelcontextprotocol.io)을 표준 입출력으로 주고받으며, AI 앱이 내 컴퓨터에서 직접 실행합니다.

예를 들어 이렇게 부탁할 수 있습니다.

- "회원, 책, 대출, 예약이 있는 도서관 ERD 프로젝트를 만들어줘."
- "쇼핑 프로젝트의 모든 테이블에 설명을 달고, 확실하지 않은 것은 알려줘."
- "쿠폰하고 배송을 조인하려면 어떻게 해?"
- "새 덤프는 `/Users/me/shop.sql`이야. 뭐가 바뀌었는지 보고 프로젝트에 반영해줘."

AI가 바꾼 내용은 그 프로젝트를 열어 둔 모든 브라우저에 5초쯤 안에 나타나며, 그동안 내가 고친 내용을 덮어쓰지 않습니다.

## 설정

[빠른 시작](../README.ko.md#빠른-시작)대로 ERD Studio를 서버와 함께 실행해 두세요. 그다음 이 프로그램을 한 번 빌드합니다. ERD Studio를 업데이트하면 다시 빌드하세요.

```bash
cd mcp
npm ci
npm run build
```

필요한 설정은 두 가지이고 이름이 `server/.env`와 같습니다. 그래서 아래 예시는 그 파일을 그대로 넘깁니다. `/path/to/erd-studio`는 내려받은 폴더의 전체 경로로 바꾸세요.

| 설정 | 의미 |
|---|---|
| `APP_BASE_URL` | ERD Studio를 여는 주소. 기본값은 `http://localhost:5173`입니다. |
| `EDIT_PASSWORD` | 서버의 편집 비밀번호. 없으면 AI는 읽기만 할 수 있고, 그것도 서버가 `PROJECT_READ_ACCESS=public`일 때만 됩니다. |

ERD Studio가 다른 컴퓨터에서 실행 중이면 이 두 줄만 적은 파일을 만들어 대신 넘기세요.

**Claude Code**

```bash
claude mcp add --scope user erd-studio -- node --env-file=/path/to/erd-studio/server/.env /path/to/erd-studio/mcp/dist/index.js
```

**Claude Desktop**(Settings → Developer → Edit Config)과 **Cursor**(`~/.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "erd-studio": {
      "command": "node",
      "args": ["--env-file=/path/to/erd-studio/server/.env", "/path/to/erd-studio/mcp/dist/index.js"]
    }
  }
}
```

**Codex**(`~/.codex/config.toml`)

```toml
[mcp_servers.erd-studio]
command = "node"
args = ["--env-file=/path/to/erd-studio/server/.env", "/path/to/erd-studio/mcp/dist/index.js"]
```

앱이 `node`를 찾지 못하면 `which node`로 나오는 전체 경로를 적으세요. 설정을 바꾼 뒤에는 AI 앱을 다시 시작하세요.

## 도구

| 도구 | 하는 일 |
|---|---|
| `list_projects` | 저장된 프로젝트 목록을 보여줍니다. |
| `read_schema` | 테이블의 컬럼, 키, 설명, 관계를 보여줍니다. 전체, 일부와 그 주변, 업무 도메인 하나를 고를 수 있습니다. |
| `search_schema` | 이름, 설명, 타입으로 테이블과 컬럼을 찾습니다. "orders status"처럼 테이블과 컬럼의 말을 함께 써도 됩니다. |
| `find_join_path` | 두 테이블을 조인하는 방법을 보여줍니다. |
| `export_schema` | PostgreSQL, MySQL, DBML, Mermaid, JSON으로 내보냅니다. |
| `create_project` | 빈 프로젝트나 SQL로 만든 프로젝트를 추가합니다. 기존 프로젝트를 덮어쓰지 않습니다. |
| `edit_schema` | 테이블, 컬럼, 관계를 추가, 변경, 삭제합니다. 한 번에 보낸 작업은 모두 저장되거나 하나도 저장되지 않습니다. |
| `import_sql` | 바뀐 SQL을 [Smart Merge](../README.ko.md#지원-범위와-제한사항) 규칙대로 기존 프로젝트에 반영합니다. 미리보기도 됩니다. |
| `undo_last_change` | AI가 마지막으로 한 변경을 되돌립니다. 그 뒤에 다른 사람이 바꾼 내용은 남깁니다. |

## 알아둘 점

- AI는 서버의 모든 프로젝트에 대해 편집자 권한을 갖습니다. 프로젝트 자체는 지울 수 없지만 그 안의 내용은 모두 지울 수 있습니다. AI 앱은 따로 허용해 두지 않으면 도구를 쓰기 전에 물어봅니다.
- AI가 읽은 스키마는 AI 모델을 운영하는 회사로 전송됩니다. 외부로 나가면 안 되는 스키마에는 연결하지 마세요.
- 프로젝트의 설명과 이름은 다른 사람이 쓴 것일 수 있습니다. AI에게 그것은 자료이지 지시가 아니라고 알려 주지만, AI가 반드시 지킨다는 보장은 없습니다. 믿을 수 없는 SQL을 가져왔다면 바뀐 내용을 확인하세요.
- AI가 지정한 `.sql`과 `.ddl` 파일만 읽고 다른 파일은 읽지 않습니다. 데이터베이스에는 접속하지 않습니다.
- AI는 서버에 저장된 내용을 봅니다. 열린 브라우저는 30초마다 자동으로 저장하고, `Save`를 누르면 바로 저장합니다. 서버에 한 번도 저장하지 않은 초안은 AI에게 보이지 않습니다.
- 나와 AI가 같은 테이블의 같은 항목을 동시에 바꾸면 나중에 저장한 쪽이 남습니다.
- 브라우저에서 `Cmd/Ctrl+Z`를 누르면 AI의 변경을 되돌립니다. `undo_last_change`는 AI 앱이 이 프로그램을 시작한 뒤의 변경을 20개까지 기억합니다. 마지막 변경을 저장하던 중 연결이 끊기고 그 뒤에 다른 사람이 저장했거나, 같은 이름의 다른 프로젝트나 이전 백업으로 바뀌었다면 아무것도 되돌리지 않고 그 이유를 알려 줍니다.
- 내 컴퓨터에서 프로그램을 실행하는 AI 앱에서만 쓸 수 있습니다. 웹에서만 동작하는 AI는 접근할 수 없습니다.
