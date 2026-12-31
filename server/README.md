# ERD Studio server

The optional ERD Studio server provides shared project storage, editor/admin sessions, GitHub OAuth AI access, and AI provider routing. The supported topology is one Fastify process with one SQLite database.

## Authentication and project access

`POST /api/auth/login` accepts `{password}` over the same origin. A successful response contains only `{ok, role}` and sets an opaque editor-session cookie. The raw password is not a bearer token and is never returned. Session tokens are 256-bit random values; SQLite stores only their SHA-256 hashes. Sessions expire after 8 hours by default.

Project reads are private by default:

| Method | Path | Access |
|---|---|---|
| GET | `/healthz` | Anonymous, on the server's own port only. The nginx template does not pass it on |
| POST | `/api/auth/login` | Same-origin password login |
| GET | `/api/auth/me` | Anonymous session summary |
| POST | `/api/auth/editor/logout` | Same-origin editor-session logout |
| POST | `/api/auth/logout` | Same-origin full OAuth + editor logout |
| GET | `/api/projects` | Editor session, or anonymous when `PROJECT_READ_ACCESS=public` |
| GET | `/api/projects/:name` | Editor session, or anonymous when `PROJECT_READ_ACCESS=public` |
| PUT | `/api/projects/:name` | Same-origin editor/admin session |
| PATCH | `/api/projects/:name` | Same-origin editor/admin session |
| DELETE | `/api/projects/:name` | Same-origin editor/admin session |
| POST | `/api/presence/:name` | Same-origin heartbeat that returns who is viewing a project; editor session, or anonymous when `PROJECT_READ_ACCESS=public`. Kept in memory only |
| POST | `/api/ai/chat/completions` | Same-origin admin session or enabled OAuth AI grant; Codex remains local-admin only |

`PATCH` saves only what changed. It needs the `If-Match` of the version that the change builds on, and a body with `change` and `sha256`:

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

`change` is the new project, but in its two lists `[start, count]` stands for items of the stored list. Every other item is written out. A number in place of the `columns` of a table means the columns of the stored table at that position. A stored item can be used once. `sha256` is the checksum of the new project as `JSON.stringify` writes it, in UTF-8. The server stores the new project in the same form as after a `PUT`, with the same checks, limits and conflict answer. If the result has another checksum, it stores nothing and answers `422`, and the client sends the whole project with `PUT`.

`GET /api/projects/:name` answers `304` without a body if `If-None-Match` names the current version. The app asks this every five seconds for the project that is open. Such answers do not count towards the limit on anonymous reads.

The answers of `GET`, `PUT` and `PATCH` for a project end with `updatedAt`, `version` and `uid`. The `uid` stays the same when the project is saved, and a new project with the name of a deleted one gets another.

OAuth and editor sessions use separate cookies. The editor cookie is `erd-editor-session` for local HTTP development and `__Host-erd-editor-session` for secure production. The OAuth session cookie remains separate.

## Configuration

Copy `.env.example` to `.env` for local development and fill values locally.

| Variable | Default | Description |
|---|---|---|
| `EDIT_PASSWORD` | required | Instance-wide editor password |
| `ADMIN_PASSWORD` | unset | Separate admin password for self-hosted AI fallback |
| `PROJECT_READ_ACCESS` | `private` | `private` or explicit anonymous `public` reads |
| `EDITOR_SESSION_TTL_HOURS` | `8` | Editor/admin session lifetime; greater than 0 and at most 168 |
| `APP_BASE_URL` | request origin in development | Public origin; HTTPS is required in production |
| `COOKIE_SECURE` | `true` if `APP_BASE_URL` uses HTTPS, otherwise `false` | Must be set to `true` in production. `false` has no effect with an HTTPS `APP_BASE_URL` |
| `DB_PATH` | `./erd.db` | SQLite database path |
| `HOST` | `127.0.0.1` | Listen address |
| `PORT` | `3001` | Listen port |
| `TRUST_PROXY` | `loopback` | Addresses of the reverse proxies whose `X-Forwarded-*` headers are believed, separated by commas, or `false` for none. See [Behind a reverse proxy](#behind-a-reverse-proxy) |
| `AI_PROVIDER` | `litellm` | `litellm` or loopback-only `codex` |
| `LITELLM_BASE_URL` | unset | OpenAI-compatible upstream |
| `LITELLM_API_KEY` | unset | Upstream credential |
| `LITELLM_MODEL` | unset | Optional server-enforced model |
| `CODEX_MODEL` | Codex default | Optional local subscription model |
| `AI_RATE_LIMIT_MAX` | `20` | AI requests that one person can send per window |
| `AI_RATE_LIMIT_WINDOW_MS` | `60000` | Length of that window |
| `AI_MAX_CONCURRENT_REQUESTS` | `8`, or `2` with Codex | AI requests that run at the same time |
| `AI_MAX_TOKENS` | `4096` | Most tokens that an answer can have |
| `GITHUB_OAUTH_CLIENT_ID` | unset | GitHub OAuth application ID |
| `GITHUB_OAUTH_CLIENT_SECRET` | unset | GitHub OAuth secret |
| `LOG_LEVEL` | `info` | Fastify log level |

A blank line such as `HOST=` or `DB_PATH=` counts as not set and gives the default. `DB_PATH=:memory:` keeps projects only until the server stops, which it says at startup.

Production mode, `NODE_ENV=production`, refuses to start unless `APP_BASE_URL` uses HTTPS and `COOKIE_SECURE=true`. The server never starts while a password is still the `[SET_LOCALLY]` of `.env.example`. With `AI_PROVIDER=litellm` it also refuses a `LITELLM_BASE_URL` that is not `http(s)` or that contains a user name or password, and a `LITELLM_API_KEY` that a header cannot hold, such as one with a line break inside. A `LITELLM_*` value that is still `[SET_LOCALLY]` counts as not set.

### Behind a reverse proxy

Login attempts are limited per client address, so the server has to know the real one. The default fits a proxy on the same machine, like the nginx template. When the proxy runs in another container or on another host, set `TRUST_PROXY` to its address. Otherwise everybody counts as one client, and a few wrong passwords lock all of them out for a minute.

Name only the proxy. Ranges with a prefix length, `linklocal` and `uniquelocal` work too, for a proxy whose address changes, but every machine in them can send a made-up `X-Forwarded-For` and so guess passwords without the limit. The server says so at startup. For the same reason, let only the proxy reach the port of the server.

The server compresses the answer of `GET /api/projects/:name` itself when the client accepts gzip and the project is larger than about 14 KB, so the proxy needs no rule for it. It must pass `Accept-Encoding` on, as nginx does by default.

### Limits

- Ten wrong passwords a minute per IPv4 address or IPv6 `/64`, and fifty per IPv6 `/48`.
- With `PROJECT_READ_ACCESS=public`, 120 opened projects a minute per IPv4 address or IPv6 `/64` for people who are not signed in as editors.
- `PUT /api/projects/:name` takes a body of up to 17 MB. The project in it can have up to 16,000,000 bytes as JSON without spaces. `PATCH` has the same two limits, for its body and for the project that it leads to. Other requests take much less. The origin and the session are checked before a body is read.
- A request must arrive completely within 120 seconds.

## Run and verify

```bash
cd server
npm ci
npm run dev

npm run typecheck
npm run lint
npm test
npm run build
```

For production, build first and run `node --enable-source-maps dist/index.js` as an unprivileged service user behind the nginx template in `deploy/nginx/erd.conf`.

## SQLite lifecycle

Startup creates the additive `editor_sessions` table and index with short `CREATE TABLE/INDEX IF NOT EXISTS` statements, and adds its `password_fingerprint` column when it is missing. The first start of a version that knows `uid` also adds this column to `projects` and fills it, which writes every project once. Back up the database before, stop the older server, and leave as much free disk space as the database takes. Later starts rewrite no project rows. Editor and admin sessions without a fingerprint, or with that of a password that has changed since, are removed, so everyone unlocks once more after the upgrade from `0.1.0-alpha.2`. Rolling back to an older binary can leave the table in place without affecting project data. Remove the table only during an intentional offline cleanup.

Use SQLite's online backup mechanism for live backups, for example:

```bash
sqlite3 /var/lib/erd/erd.db ".backup '/secure-backups/erd.db'"
```

Restrict the database and environment file to the service account. The server creates a new database so that only its own account can read it. An existing one keeps its permissions, and the server warns at startup if every user of the machine can read it.
