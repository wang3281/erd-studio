# ERD Studio

[**English**](README.md) | [한국어](README.ko.md)

ERD Studio is a local-first visual database design tool. Paste MySQL or PostgreSQL DDL, inspect and edit the resulting ER diagram, safely merge incremental DDL, and export the model as SQL, DBML, Mermaid, PNG, or JSON.

> `0.1.0-alpha`: suitable for evaluation and small self-hosted deployments. Back up important work and review generated DDL before applying it to a database.

![A 26-table marketplace schema in ERD Studio](docs/images/marketplace-overview.png)

## Highlights

- Parse `CREATE TABLE`, `ALTER TABLE`, foreign keys with `ON DELETE`/`ON UPDATE`, comments, uniqueness, nullability, and auto-increment metadata, also from `pg_dump --schema-only`.
- Import the SQL of a changed database again: Smart Merge follows the changed columns and foreign keys and preserves existing entity IDs, positions, and manual relations. The preview lists manual relations whose column the DDL removes, and the tables that the DDL leaves out, which stay unless you choose to delete them.
- Read a large schema one step at a time: filter by business domain, let the zoom level decide how much of each table is shown, and select a table to light up only its parents and children.
- Find the shortest join path between two tables with `Shift`+click, and jump anywhere with `Cmd/Ctrl+K` by physical name, logical name, or column.
- Share exactly what you see. The address bar always describes the current view, and teammates who open the link get the same focus, filter, and camera.
- Export PostgreSQL, MySQL, DBML, Mermaid, PNG, and lossless ERD Studio JSON.
- Let an AI assistant such as Claude Code, Cursor or Codex read and edit your projects through [MCP](mcp/README.md), while you watch the changes appear in the open diagram.
- Work entirely in the browser, or add the optional Fastify/SQLite server for shared projects and AI relation suggestions.

The public example in [`examples/marketplace-platform.sql`](examples/marketplace-platform.sql) contains 26 tables, 242 columns, and 47 foreign keys. Its incremental companion adds 2 tables and 5 foreign keys to exercise Smart Merge.

## Quick start

Node.js 22.14 or newer, or 24, is supported.

```bash
git clone <your-fork-url>
cd erd-studio

cd client
npm ci
npm run dev
```

Open `http://localhost:5173`. Without the server, editing/import/export works locally. The status bar shows `Local draft — kept in this browser`; server Open/Save and autosave stay disabled.

To enable shared projects:

```bash
cd server
cp .env.example .env
# Set EDIT_PASSWORD locally. Never commit .env.
npm ci
npm run dev
```

Vite proxies `/api` to `http://localhost:3001` during development.

To let an AI assistant work on these projects, set up the [MCP server](mcp/README.md).

## Reading and sharing a schema

An empty canvas offers a seven-table e-commerce sample (`이커머스 샘플 보기`) to try all of this without importing anything.

| To | Do |
|---|---|
| Show one business domain | Pick chips in the left sidebar. Domains are guessed from table names and comments; set `Domain` in a table's 편집 (edit) tab to override. |
| Hide single tables | Clear their checkbox in the sidebar. |
| Change the amount of detail | Zoom: names below 50%, keys and status columns up to 100%, every column with its type above. Or pin a level with 간략 / PK·FK / 전체. Below about 18%, rows are too small to read, and pinned levels show names only. |
| Focus on a table | Click it. Its details open on the right, related tables stay bright, and everything else is dimmed. |
| Find a join path | `Shift`+click two tables, or start from 관계 흐름 (relations) in the right panel. |
| Share the view | 공유 (share) copies the current link. Save the project to the server first, or nobody else can open it. |

The link uses readable query parameters, so it can also be written by hand:

```
https://erd.example.com/?project=shop&domain=order&focus=orders&depth=1&zoom=85
```

| Parameter | Meaning |
|---|---|
| `project` | Saved project to open. Private projects ask for the password first. |
| `domain` | Domains to show, comma-separated: `member`, `order`, `product`, `delivery`, `system`, `etc`, or a custom label. |
| `focus`, `depth` | Selected table, and how many relations away stays bright (1–3). |
| `relation` | Selected line instead of a table: `relation=orders,user_id,users,id`. |
| `zoom`, `x`, `y` | Zoom in percent, and the point at the middle of the canvas. |
| `mode`, `line` | `overview`, `keys` or `full`; `line=crow` for crow's foot. |
| `hide` / `only` | Tables left out, or the only ones shown. |
| `path` | Two tables to join, as in `path=users,discount_coupons`. |
| `inferred` | `1` also shows inferred relations. |
| `sample` | `ecommerce` opens the built-in sample instead of a project. |

When two tables have the same name, the second one is written `users~2`, or a higher number if taken.

Links contain table names. Treat them like the schema itself when posting them outside your team.

With the server running, people who have the same project open see each other's avatars. What one of them or an AI saves appears for the others within about five seconds, merged with what they have not saved yet, and `Cmd/Ctrl+Z` takes it back. If both changed the same field, what is saved last stays. Presence is kept in memory for under a minute, and names are whatever each person typed under 초대 (invite), or their OAuth display name.

## Security defaults

- Project names and schemas are private by default. Anonymous read access requires the explicit `PROJECT_READ_ACCESS=public` opt-in.
- Editor/admin passwords are never returned as tokens or stored by the browser. Login creates an opaque, hashed, expiring server session and an HttpOnly `SameSite=Strict` cookie.
- Production mode refuses to start without an HTTPS `APP_BASE_URL` and `COOKIE_SECURE=true`.
- State-changing requests require the configured same origin.
- OAuth cookies and editor cookies are separate. Codex provider mode remains loopback-only.

ERD schemas and AI prompts may contain sensitive business information. Read [SECURITY.md](SECURITY.md) and the [server deployment guide](server/README.md) before exposing the app to the internet.

## Verification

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

CI runs these checks on Node.js 22 and 24 and also runs the [guards](guards/README.md), Browser E2E, Security E2E, CodeQL, secret scanning, and Moderate+ dependency gates.

## Supported scope and limitations

- Supported deployment: one Fastify process and one SQLite database behind HTTPS.
- Shared editor/admin passwords are instance-wide; per-user project ACLs are not included.
- DDL parsing targets common MySQL/PostgreSQL forms, not every vendor extension or procedural statement. Foreign keys and unique constraints over several columns, `CHECK` constraints, and plain indexes are not imported.
- An export for the other database converts types and default values where it has a counterpart. Comments in the SQL say where a type was replaced, and the app says how many default values are missing. Read the file before you run it.
- A relation inferred from matching column names alone is exported as a comment, not as a foreign key. To export it as a foreign key, draw the relation yourself, or change the cardinality, `ON DELETE`, or `ON UPDATE` of the inferred one. In SQL, a changed one stays a comment if it is N:M or the types of its columns do not fit.
- Smart Merge keeps tables omitted from the incoming DDL until you choose them in the preview, because the DDL can be only a part of the database. A table that the DDL creates is taken as complete: columns, keys, and foreign keys that its `CREATE TABLE` and the `ALTER TABLE` statements after it do not have are removed. `DROP TABLE` is not read.
- Smart Merge matches tables by name without the schema, so a table such as `audit.users` updates a `users` table on the canvas. Check the preview before you apply.
- Changes not yet saved to the server are backed up in this browser and offered for restore on the next visit. Every tab keeps its own backup, and work in a tab that is still open is not offered elsewhere (this needs HTTPS or localhost). The ten newest are kept, and a backup is cleared after a successful server save. Export JSON to keep a portable copy. Server autosave begins only after the project has been saved or opened once.
- A restored draft opens as a new draft; use Save As to store it on the server. Unsaved edits that a restored draft or an opened project replaces stay on offer.
- Domain grouping is a guess for names it does not know, and those tables land in 기타 (other).

The client bundles the [Pretendard](https://github.com/orioncactus/pretendard) and [JetBrains Mono](https://github.com/JetBrains/JetBrainsMono) fonts, both under the SIL Open Font License 1.1, so no font is fetched from a third party.

See [CONTRIBUTING.md](CONTRIBUTING.md), [CHANGELOG.md](CHANGELOG.md), and the [Apache-2.0 license](LICENSE).
