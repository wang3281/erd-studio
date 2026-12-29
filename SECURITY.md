# Security Policy

## Supported versions

ERD Studio is pre-1.0 software. Only the latest published `0.1.x` alpha receives security fixes.

## Reporting a vulnerability

Please use GitHub's private vulnerability reporting for this repository. If that feature is unavailable, contact the repository owner through the private contact method shown on the `@wang3281` GitHub profile. Do not include credentials, private ERD schemas, production database files, or AI prompts in a public issue.

We aim to acknowledge a complete report within 5 business days. Include the affected commit or version, reproduction conditions, likely impact, and a minimal proof of concept that does not contain real data.

## Security defaults

- Project list and schema reads are private unless `PROJECT_READ_ACCESS=public` is explicitly configured.
- Editor and admin passwords are exchanged only at same-origin login. Successful login creates an opaque, hashed, expiring server-side session and an HttpOnly `SameSite=Strict` cookie.
- Production requires an HTTPS `APP_BASE_URL` and `COOKIE_SECURE=true`.
- OAuth and editor sessions use separate cookies.
- Codex provider mode is loopback-only.
- The MCP server for AI assistants is a separate local program that signs in with the editor password. It opens no port, sends the password only to `APP_BASE_URL`, never shows it to the AI, and reads only the `.sql` and `.ddl` files that the AI names.

Treat ERD schemas and AI prompts as sensitive data. Terminate TLS at a trusted reverse proxy, restrict the SQLite file and environment file to the service account, rotate shared passwords, and back up SQLite using its online backup mechanism.

## Known alpha limitations

- Shared editor/admin passwords are instance-wide; this release has no per-user project ACL or audit attribution for editor actions.
- An AI assistant that is connected over MCP has the rights of an editor for every project, and the schemas that it reads go to the provider of its model. Texts in a schema can try to give it instructions. Keep the confirmation of tool calls on in the AI app when a project holds SQL from somebody you do not trust.
- The supported topology is one Fastify process with one SQLite database. Horizontal scaling requires an external session and data store and is not supported.
- Changes not yet saved to the server, including local/offline drafts, are backed up unencrypted in the browser's storage for this origin (IndexedDB, and localStorage for the last edits before a page is left) until a server save succeeds or the user discards them. Up to ten drafts that this version cannot open stay there too, and the app does not offer them. On shared machines, clear the site data when finished, because discarding a draft does not remove those.
- The client lockfile resolves Vite 8.4.6, which has the fixes of `7.3.8`. Development servers are still local tooling and must not be exposed to untrusted networks. CI audits the client, server, and MCP lockfiles (`npm audit --package-lock-only --audit-level=moderate`).
