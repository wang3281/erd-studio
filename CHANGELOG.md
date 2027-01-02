# Changelog

All notable changes will be documented in this file. The project follows Semantic Versioning once stable API guarantees are introduced.

## Unreleased

### Added

- An [MCP server](mcp/README.md) in `mcp/` lets AI assistants such as Claude Code, Claude Desktop, Cursor and Codex list, read, search, create and edit projects, import SQL with a preview, export, and take back their own changes.
- An open project shows what an AI or a teammate saves within about five seconds. It is merged with unsaved edits, a message names the changed tables, and `Cmd/Ctrl+Z` takes it back.

### Changed

- Saving a project that somebody else saved meanwhile merges both versions, table by table and field by field. It used to stop with "Save conflict". If both changed the same field, what is saved last stays.
- `GET /api/projects/:name` answers `304` if `If-None-Match` names the current version. Such answers do not count towards the limit on anonymous reads.
- Reading or saving one project over the API also answers its `uid`, which tells a new project from a deleted one with the same name. The first start adds a column for it to the database and writes every project once, which takes about as much free disk space as the database has. Older versions still work with that database.
- DDL import says so when it skips a `COMMENT ON` for a table that the SQL does not create.
- Links find tables and columns whose names have spaces at their ends or line breaks. If several names look alike, a link selects none of them. If tables are called `a`, `a` and `a~2`, the second one is now `a~3` in links, because `a~2` is the name of the third.

### Fixed

- An open project that somebody deletes, or replaces with another one of the same name or an older backup, is no longer merged with the new one or created again. Unsaved edits stay on the screen as a draft for Save As, and without any the new project opens. A save that gets a sign-in page as its answer no longer counts as saved, and opening a project and cancelling no longer lets the next save overwrite what somebody else saved.

## 0.1.0-alpha.4 — 2026-12-29

### Upgrading from 0.1.0-alpha.3

- If `DB_PATH=` is blank in your settings, export every project as JSON before you stop the server. alpha.3 keeps them in a temporary database then, which is gone after a restart.
- Back up the database, for example with `sqlite3 erd.db ".backup 'copy.db'"`. Then run `npm ci` and build the client and the server again. Node.js 22.14 or newer, or 24, as before. If `DB_PATH` is a relative path and you unpack the new version in another folder, write the full path of the database.
- The first start adds one index to the database and does not change projects. Going back to alpha.3 works with the same database, but alpha.3 drops `ON DELETE`, `ON UPDATE` and the order of a primary key from a project when it saves it, and cannot save projects over 5 MB.
- PostgreSQL exports now quote names with capitals, such as `"userId"`. Projects saved by older versions do not know whether the imported SQL had quotes. If it had none, import it again with Replace to get names without quotes. Smart Merge leaves the quotes of names that are already there as they are.
- Older versions did not keep `ON DELETE`, `ON UPDATE`, array types and the order of a primary key. Import the SQL again with Smart Merge to add them to an existing project.
- If the reverse proxy is not on the same machine as the server, set `TRUST_PROXY` to its address. Until now such a server counted everybody as one client.
- Receiving a request is limited to 120 seconds. Only saving a project (17 MB) and AI requests (1 MiB) take a body over 64 KB.
- With `AI_PROVIDER=litellm` the server no longer starts if `LITELLM_BASE_URL` is not an `http(s)` address or contains a user name or password, or if `LITELLM_API_KEY` contains a line break. A `[SET_LOCALLY]` from an older `.env.example` counts as not set.
- A blank `HOST=` now means `127.0.0.1`. It used to open the server to every network. If other machines must reach it directly, write `HOST=0.0.0.0`.
- With an `https://` address in `APP_BASE_URL`, sign-in cookies work over HTTPS only, even with `COOKIE_SECURE=false`. If you had it that way, everybody has to sign in again once, and scripts that sign in must use the `https://` address too.
- If you use the systemd unit with a copy of `.env.example`, remove `NODE_ENV=development` from it. That line switched off the checks of production mode, and is no longer in `.env.example`. Before you remove it, set `COOKIE_SECURE=true` and an `https://` address in `APP_BASE_URL`, because the server does not start in production mode without them. Other spellings such as `NODE_ENV=Production` now count as production mode too.
- Databases of older versions may be readable for every user of the machine. The server says so at startup. `chmod 600` on the database, and on the `-wal` and `-shm` files next to it, stops that.
- If you copied the nginx example, add its new `location /api/projects` block and the `large_client_header_buffers` line. Without them nginx still refuses to save projects over 8 MB, and to open links that name hundreds of hidden tables. The example now also compresses the files of the app, and keeps them in the browser by their folder `/assets/` instead of their file extension.
- Smart Merge now removes a foreign key that the SQL no longer has, if the SQL creates its table. If you keep the foreign keys in another file, import both files as one text.
- If a diagram has some relations twice because its own SQL export was imported again, delete one of the two. This version no longer makes such pairs, but does not take existing ones apart.

### Added

- DDL import reads the keys in `pg_dump` files: `ALTER TABLE ONLY`, `ADD PRIMARY KEY`, `ADD UNIQUE`, `CREATE UNIQUE INDEX … USING btree`, identity columns and `nextval` defaults, and several actions in one `ALTER TABLE`. Files with data work too. (#60)
- DDL import tells tables of the same name in several schemas apart when it reads their keys, also when `SET search_path` or `USE` names the schema. A foreign key to a table of another schema that is not in the SQL, such as `auth.users`, is not drawn to a table of the same name. (#60)
- Relations keep `ON DELETE` and `ON UPDATE`. The relation editor shows and changes them, Smart Merge shows when they differ, and the SQL and DBML exports write them. (#60)
- The SELECT query to copy can be written for PostgreSQL or MySQL. The browser remembers the choice. (#60)
- `TRUST_PROXY` for the server. It warns at startup if that names whole networks, because every machine in them could avoid the login limit. (#60, #62)
- The preview of Smart Merge lists the tables on the canvas that the SQL does not have, and deletes the ones that you choose. They used to stay without a word, and the preview said that 0 tables were removed. (#88)
- SQL files can be opened or dropped in the import dialog. (#75)
- SQL exports convert the types and default values of the other database, so that a schema from a `pg_dump` file loads in MySQL and MariaDB, and one from `mysqldump` in PostgreSQL. Where MySQL has no such type, for example for an enum that `CREATE TYPE` defines, a comment in the SQL names the original one. (#61)

### Changed

- The server checks origin and sign-in, and the limit on AI requests, before it reads the body of a request. (#60)
- Login attempts are counted per IPv6 `/64` network instead of per address, and password checks no longer hold up other requests. (#60)
- Presence is only kept for projects that exist, with a limit per client address. (#60)
- Opening a large project and listing projects keep the server busy for much less time. With `PROJECT_READ_ACCESS=public`, people who are not signed in as editors can open 120 projects a minute per client address. (#62)
- With `AI_PROVIDER=codex`, Codex can no longer open image files or start other agents, and no longer reads instructions (`AGENTS.md`, skills) from the temporary folder. (#62)
- New databases can be read only by the account that runs the server. (#62)
- A notice about a shared link shows the project or table name from the link only if it can be a name. (#60)
- Smart Merge no longer says that the diagram matches when it had to skip parts of the SQL. (#60)
- Imports take up to 2,000 tables, 40,000 columns and 10,000 relations, and JSON files up to 25 MB. The server saves schemas up to 16 MB instead of 5 MB, and the app says so when a project is too large to save. Up to 500 columns per table, as before. (#59)
- Smart Merge into an empty canvas arranges the tables by domain, like Replace. (#59)
- With more than 200 tables, or more than 4,000 tables, columns and relations together, the text version of the diagram for screen readers has one entry per table, with its columns and the tables it refers to. (#59, #78)
- SQL exports quote the words that the chosen database reserves, such as `rank` in MySQL, and leave others without quotes. (#61)
- PostgreSQL exports write an auto-increment column of type `NUMERIC` or `DECIMAL` as `BIGSERIAL`, and a `tinyint(1)` that is auto-increment or part of a foreign key as an integer instead of a boolean. (#61)
- MySQL exports write `TEXT` and `BLOB` columns in a primary or foreign key as `VARCHAR(255)` and `VARBINARY(255)`, and `varchar` without a length as `VARCHAR(255)`, with a comment. A `UNIQUE` key on such a column covers its first 768 characters. Both ends of a foreign key get the same integer type, and a constraint name that several tables use gets a number. (#61)
- Generated constraint names are at most 63 bytes long, which both databases take. (#61)
- A relation that the app only guessed from equal column names is written as a comment in SQL, DBML and Mermaid exports, no longer as a foreign key. Drawing it, or changing it in the relation editor, makes it a foreign key. In SQL, a changed one stays a comment if the types of its columns do not fit. A PNG leaves such a guess out while the diagram hides it. (#61, #87)
- A foreign key in the SQL confirms a relation that the app or AI suggested. The preview of Smart Merge shows that. (#88)
- Large diagrams are much faster. With 2,000 tables, compared with the state before these changes and measured on one machine, with opening and saving over a simulated 20 Mbit/s connection: a shared link opens in 1.1 instead of 4.6 seconds, a small change is saved in 0.2 instead of 3 seconds, the PNG export takes 2.7 instead of 9.9 seconds, a table follows the pointer about four times as often, and opening the search and switching the theme take about a sixth of the time. (#65–#72, #74, #76–#79, #81–#86)
- SQL texts from 200,000 characters on are shown as a card with their first lines, and are read without holding up the page. (#75)
- With a detail level chosen by hand, tables show only their names below about 18% zoom, where the rows are too small to read. (#83)

### Fixed

- SQL exports put the foreign key of a relation drawn as 1:N on the child table. It used to be on the parent. An N:M relation is written as a comment instead of a foreign key. (#60)
- PostgreSQL exports and copied SELECT queries keep names with capitals. (#60)
- Smart Merge keeps primary key, unique, foreign key and auto-increment marks when the SQL adds its keys after the tables. (#60)
- The preview of Smart Merge lists relations drawn by hand or suggested by the app that go away because the SQL no longer has one of their columns. It used to say that all of them are preserved. (#63)
- Smart Merge replaces a foreign key that now refers to another table, and removes one that is gone. It used to keep the old one next to the new one. (#88)
- Smart Merge no longer draws a relation twice when the SQL has a foreign key for a relation that was drawn in the app or suggested, for example after importing the app's own export. (#88)
- DDL import reads strings with line breaks, such as comments and default values over several lines. One of them used to block the whole import. (#88)
- DDL import reads `CREATE OR REPLACE TABLE`, `CREATE UNLOGGED TABLE` and `CREATE FOREIGN TABLE`, foreign keys that SQL Server scripts add `WITH CHECK`, and `LIKE` in the columns of a table if the SQL has the table to copy. It says so when it skips a `CREATE TABLE` without a list of columns, or a foreign key in code that runs later, such as `DO`, `EXEC` or `PREPARE`. (#88)
- In SQL that creates a table and changes it afterwards, such as migrations put together in one file, DDL import follows `DROP COLUMN` and `CHANGE COLUMN` of the columns of a foreign key, and `DROP CONSTRAINT` and `DROP FOREIGN KEY` if the SQL gives the key that name, or if it is the one that PostgreSQL gives. A drop in the undo part of a migration (goose, dbmate, sql-migrate, node-pg-migrate) or in a routine does not count. (#88)
- DDL import keeps array types such as `text[]`, types with a schema such as `public.order_status`, foreign keys that name only the table (`REFERENCES users`), the column order of a primary key, and MySQL's `ON UPDATE CURRENT_TIMESTAMP`. (#60)
- PostgreSQL exports write a comment or default value with a backslash as `E'…'`, which every server reads the same way. DDL import reads such strings. (#60)
- MySQL exports add the index that InnoDB needs for an `AUTO_INCREMENT` column, or for a column that a foreign key refers to, when no key starts with it. They leave out actions that InnoDB refuses, with a comment. (#60)
- DDL import keeps columns called `key` or `index`, as `pg_dump` writes them. It used to take them for an index and drop them. (#61)
- DDL import no longer makes a column out of `FULLTEXT KEY`, `SPATIAL KEY` or `VECTOR INDEX`, and reads `DEFAULT nextval(…)` of a `NOT NULL` column in `CREATE TABLE` as auto-increment. (#61)
- MySQL exports no longer contain `::` casts, which MySQL refuses. Default values of `TEXT`, `BLOB` and `JSON` columns are in parentheses, as MySQL wants them. (#61)
- PostgreSQL exports of `bigint unsigned AUTO_INCREMENT`, `current_timestamp()`, `year(4)`, `float(8,2)`, `nvarchar(50)`, zero dates and numbers as defaults of `tinyint(1)` or `bit` columns are no longer refused. (#61)
- The server log no longer contains the key of the LiteLLM server, or a user name and password from its address, when a request to it fails. (#60)
- A blank `DB_PATH=` in the settings uses `./erd.db`. It used to keep all projects in a temporary database that was gone after a restart. Blank `PORT=`, `LOG_LEVEL=` and `EDITOR_SESSION_TTL_HOURS=` give the defaults too. (#62)
- An `EDIT_PASSWORD` or `ADMIN_PASSWORD` of only spaces counts as not set. (#62)
- A project whose view, table positions or sizes are out of range opens with values within the range. The app used to refuse it, although a shared link or a high zoom could save such values. (#62)
- An automatic draft that the app cannot open stays in the browser, up to ten of them. It used to be deleted. (#62)
- Tables with very long names of many words joined by `_` no longer freeze the app when the diagram is zoomed out. (#62)
- With `AI_PROVIDER=codex`, the server no longer stops when Codex ends before it has read the whole request, for example because it cannot start. (#62)
- Moving a table or typing in the editor no longer freezes large diagrams. It worked out every line again by comparing it with every table, which took about 5 seconds with 1,000 tables. The lines run where they did before. (#59)
- Moving the view while a project is being saved no longer leaves it marked as unsaved. (#69)
- With the nginx example, a project called for example `shop.js` could not be opened. (#72)
- Resetting the view, opening a shared link and restoring a draft work out all lines one time less. Closing a dialog in a large diagram is faster too. (#59)
- A new table, from the toolbar or Smart Merge, no longer lands far below a large diagram that is arranged by domain. It is placed right below it. (#59)

## 0.1.0-alpha.3 — 2026-12-25

### Upgrading from 0.1.0-alpha.2

- Install Node.js 22.14 or newer, or 24, then run `npm ci` and build the client and the server again. On Linux the server also needs glibc 2.34 or newer.
- Back up the database first, with `sqlite3 erd.db ".backup 'copy.db'"` or by copying `erd.db` together with `erd.db-wal`. The first start adds one column to `editor_sessions` and does not change projects. Going back to alpha.2 works with the same database.
- Everyone enters the editor or admin password once more. GitHub sign-ins stay valid.
- If your `.env` still has `ADMIN_PASSWORD=[SET_LOCALLY]`, set a password of your own or remove the line. The server does not start with it.
- `APP_BASE_URL` is checked in development too. It must be a full `http://` or `https://` address without a user name, `?` or `#`.
- The new systemd example lets the service write only to `/var/lib/erd`. If you copy it, move the database there and set `DB_PATH=/var/lib/erd/erd.db`.
- Scripts that call the API: a saved schema needs `version`, `name` and `entities`, a malformed `If-Match` gives 400, and deleting without `If-Match` gives 428.
- The client needs Chrome or Edge 111, Firefox 114, Safari 16.4, or newer.

### Added

- A domain explorer: filter the diagram by business domain, show or hide single tables, and set a table's domain by hand. (#55)
- Focus on a table: its parents, children and relations stay bright with flowing lines while everything else is dimmed. Depth 1–3. (#55)
- Shortest join path between two tables with `Shift`+click or from the detail panel. (#55)
- A detail panel with column information, relations to jump along, and a SELECT template to copy. (#55)
- Shareable views. The address bar follows the current focus, filter and camera, and a link with `?project=` opens the saved project. Private projects ask for the password first. (#55)
- Presence: avatars of the people who have the same project open, over a new in-memory `POST /api/presence/:name` endpoint. An invite link and a display name. (#55)
- Minimap, zoom buttons, pinch to zoom on touch screens, three detail levels that follow the zoom, and crow's foot as an option. (#55)
- Search also matches logical names and comments. (#55)
- A seven-table e-commerce sample on the empty canvas, which can be linked to with `?sample=ecommerce`. (#55)
- Limits for AI requests that operators can set: `AI_RATE_LIMIT_MAX` (20 a minute), `AI_RATE_LIMIT_WINDOW_MS`, `AI_MAX_CONCURRENT_REQUESTS` (8, or 2 with Codex) and `AI_MAX_TOKENS` (4,096 for an answer). (#44)

### Changed

- The app opens in a dark theme built on new color tokens, no longer follows the system setting, and remembers the theme you choose. Exports follow the same colors. (#55)
- Table editing moved to the 편집 tab of the detail panel. The toolbar became a second row that viewers do not see by default. (#55)
- Relations are drawn from parent to child with `1 : N`, `1 : 1` and `N : M` badges. (#55)
- Auto layout and Replace imports arrange tables in one group per domain. (#55)
- The canvas can zoom out to 10%. (#55)
- Every browser tab keeps its own backup of unsaved work, so two tabs no longer overwrite each other's. The ten newest are kept and offered one after another. Restoring one, or opening a project, keeps the unsaved work that was on the canvas. (#55)
- Pretendard and JetBrains Mono (SIL OFL 1.1) are bundled with the client. (#55)
- Node.js 20, and Node.js 22 before 22.14, are no longer supported. The server says so and stops. (#51, #52, #57)
- Imports are limited to 1,000 tables, 500 columns per table, 20,000 columns and 5,000 relations, and JSON files to 5 MB. Larger projects and unsaved work that are already there still open. (#44, #57)
- SQL exports leave out default values that cannot be checked for safety, such as `timezone('utc', now())`, and write such types as `TEXT`. A message says how many default values are missing. The project and the JSON export keep them. (#44, #57)
- Updated Vite 8.4.6, Vitest 5.1.2, TypeScript 6.0.3, Playwright 1.66.1, ESLint 10.17.0, Fastify 5.12.10, `better-sqlite3` 13.2.0, `dotenv` 18.0.10 and `@openai/codex-sdk` 0.180.0. (#44, #52, #53)

### Fixed

- Smart Merge keeps every table when several on the canvas have the same name, for example `auth.users` and `shop.users`. It used to drop all but the first, without saying so, on any import. (#56)
- Smart Merge no longer mixes up two columns of one table that have the same name, or no name yet, or where a new column takes the old name of a renamed one. Both columns got one id, and the project could not be opened again after saving. (#56)
- Relations follow a column that `CHANGE COLUMN` renames, also when it is part of a foreign key. (#56)
- Save As no longer replaces another project that has the same name. (#44)
- Undo after a save, and edits made while a save is running, count as unsaved changes. (#44)
- Edits made less than a second before a reload are no longer lost. (#55)
- Importing a JSON file while a saved project is open starts a new draft instead of changing that project. (#44)
- DDL import keeps MySQL tables that have unique keys with a prefix length or escaped quotes in comments. It no longer creates tables from `#` comments or function bodies. (#44)
- Very large DDL and long chains of relations no longer freeze or crash the page. (#44)
- SQL exports quote reserved words such as `user` and `limit`, and Mermaid exports keep tables with Korean names apart. (#44)
- PNG export no longer cuts off relation lines that run outside the tables, and scales very large diagrams down to a size that browsers can create. (#44, #55)
- Projects with names of 101 to 120 characters can be opened and saved. (#44)
- The unlock dialog says whether the password is wrong, there were too many attempts, or the server cannot be reached. (#44)
- Closing a dialog returns the keyboard focus to where it was. (#55)
- Pressing Enter to finish a Korean, Japanese or Chinese word in a dialog no longer submits it as well. (#55)
- Adding a table moves the canvas to it, and importing a JSON file fits the diagram into view. (#55)
- While a relation is being added, the first column you pick is marked. (#55)
- Moving through search results with the arrow keys keeps the current one in view. (#55)
- The nginx example loads on versions before 1.25.1 too. (#57)

### Security

- The server does not start while a password is still the public placeholder of `.env.example`, which used to work as the admin password. (#57)
- Changing or removing a password signs out everyone who used it, at the next server start. (#44, #49)
- Names, comments, types and default values in a schema can no longer add statements to SQL, DBML or Mermaid exports. (#44)
- The AI proxy forwards only known fields, checks sizes, and no longer passes error text from the AI service to the browser. The schema is marked as untrusted data in the prompt. (#44, #49)
- API responses are never cached, and forwarded headers are trusted only from a proxy on the same machine. (#44)
- The nginx and systemd examples are stricter, and the dependency audit fails on moderate advisories. (#44)

## 0.1.0-alpha.2 — 2026-11-01

### Added

- Back up changes that have not been saved to the server in the browser's IndexedDB, and offer to restore or discard them on the next visit. The backup is cleared after a successful server save. (#33)
- Korean translations of the README, contributing guide, code of conduct, security policy, and release guide. (#9)

### Fixed

- The lock toggle's accessible name now includes its visible status (Read only, Editing, Admin), fixing an axe label/content mismatch. (#28)

### Security

- Refreshed the transitive client `zod` to 4.6.7 for the High-severity GHSA-mrhx-c7xc-m3w5, and pinned a temporary `minimatch` 11.0.1 override for GHSA-g3hv-75wg-m249. (#28)
- Updated server `fast-uri` (3.1.9 and 4.2.3) and `ip-address` (10.7.5) for moderate advisories. (#31, #32)
- Cleared other dependency audit blockers and patched `source-map-js`. (#20, #24)

### Changed

- The offline status bar now reads `Local draft — kept in this browser` when browser storage is available. (#33)
- Updated client and server dependency groups, including React 19.3.1, Playwright 1.64.1, ESLint 10.13, Vitest 4.1.12, and `@openai/codex-sdk` 0.163.0.

## 0.1.0-alpha.1 — 2026-08-27

### Security

- Patched the High-severity transitive vulnerabilities in `brace-expansion`, `nanoid`, and `fast-uri`.
- Preserved High/Critical dependency audits, Gitleaks, and CodeQL as required release gates.

### Changed

- Updated the server dependency group, including Fastify and the OpenAI Codex SDK.
- Updated the client dependency group, including React, Playwright, axe-core, ESLint, and Vitest.

## 0.1.0-alpha.0 — 2026-08-01

### Added

- DDL import, visual ERD editing, Smart Merge, and PostgreSQL/MySQL/DBML/Mermaid/PNG/JSON export.
- Cookie-based editor/admin sessions with private project reads by default.
- Large-diagram entity navigator, semantic overview rendering, and property-panel column search.
- Optional Fastify/SQLite collaboration server, GitHub OAuth AI access, and loopback-only Codex provider.

### Security

- Removed reusable password bearer tokens and client-side editor token storage.
- Added same-origin enforcement for state-changing API requests and secure production cookie requirements.
- Store only a SHA-256 OAuth flow verifier in the browser cookie and rate-limit OAuth start/callback requests per app instance.
- Escape repeated DBML identifier/note delimiters and relation-preview separators before rendering generated output.
- Added High/Critical dependency audit gates and security scanning workflows.
