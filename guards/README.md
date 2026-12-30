# Guards

**English** | [한국어](README.ko.md)

The tests in `client/`, `server/` and `mcp/` say what the app does with one input. A guard checks a law that holds for every input, such as "a real PostgreSQL creates the same tables from the export of an import". It goes through long lists and random sequences, and the judge is a program that knows nothing of ERD Studio.

| Folder | What must hold | Who judges |
|---|---|---|
| `static/` | Example configurations, workflows, documents and settings fit together, and each lint rule finds what it is for | The files themselves |
| `sql/` | The import reads what the database reads, in any spelling and with damage in it, and takes time in step with the length | PostgreSQL, MySQL, SQLite, `pg_dump` |
| `export/` | SQL, DBML and Mermaid hold the whole diagram, and nothing in a name or comment becomes a statement | PostgreSQL, MySQL, the parsers of DBML and Mermaid |
| `merge/` | After Smart Merge the diagram is what the SQL says, everything else stays, and the preview says exactly what changes | PostgreSQL, MySQL, Chromium |
| `state/` | Undo, drafts, saving and merging lose no work and say nothing untrue, with a network that fails and several tabs | An account that the guard keeps on its own |
| `server/` | Every route and every setting does what HTTP and the documents say, and no secret gets out | HTTP, a second process on the same database, the real Codex |
| `mcp/` | An AI app gets true answers, its changes do exactly what the tools say, undo and work at the same time lose nothing of others, and no secret gets out | PostgreSQL, MySQL, an account that the guard keeps on its own |
| `canvas/` | Tables, lines and texts can be read and hit at every zoom, on every screen | Geometry |

Types and lint rules are the simplest guards. They are in `client/eslint-rules.js`, `server/eslint-rules.js` and the ESLint configurations beside them, and run with `cd client && npm run lint` and `cd server && npm run lint`.

## Run

```bash
npm ci --prefix client && npm ci --prefix server && npm ci --prefix mcp && npm ci --prefix guards
cd client && npx playwright install --only-shell chromium && cd ..
docker run --rm -d -p 3306:3306 -e MYSQL_ALLOW_EMPTY_PASSWORD=yes mysql:8.4

cd guards
npm run typecheck
GUARDS_MYSQL_URL=mysql://root@127.0.0.1:3306 npm test
```

`npx vitest run sql/` runs one folder. PostgreSQL is part of the dependencies. Without `GUARDS_MYSQL_URL` the guards that need MySQL are skipped, so accept lists only with it. The lists hold for MySQL as the command above starts it, and the guards refuse a server with other settings.

## When a guard fails

`known/*.txt` beside a guard lists what the app does not do right today. A guard fails if its list changes in either direction.

- **New:** the change brings a fault that was not there before. Repair the code.
- **Gone:** the change repairs something. Run `npm run accept`, read the difference and commit the shorter list.
- **A type error in `product/`:** a function has moved, or the app has a new action or field. Only the files in `product/` know how the app is built, so adapt them there. The laws stay as they are.
- **An answer that is not understood:** the MCP server says something in other words. Only `product/mcp.ts` knows them, so change it there. A new tool also needs an example in `guards/mcp/read.guard.ts`.
- **A lint error:** the message says what to write instead. `eslint-suppressions.json` lists the places that were there before the rule. It should only get shorter.

Accepting a new line is right only if the new behavior is intended. Say why in the pull request. A fault that somebody could use for an attack does not belong in these lists. Report it as [SECURITY.md](../SECURITY.md) says.

## Write one

- Write a law that somebody who knows only the purpose of the app could have written before the bug was known. A test for one bug belongs in `client/`, `server/` or `mcp/`.
- Take the inputs from a manual, a grammar, a list that the database itself gives, or a random sequence with a fixed seed.
- Let something outside of our code judge.
- State how much the guard saw with `expectAtLeast`. A guard that looks at nothing passes for ever.
- Do not pin texts, class names, pixels or seconds. For speed, compare the time of `n` and `4n` with `lib/growth.ts`.

## What they do not see

- What only happens inside the components of the page, apart from the import dialog. The browser tests in `client/e2e` look at some of it.
- How well an AI app works with the MCP server in `mcp/`. The guards only call its tools.
- Firefox, Safari, real phones, and signing in at the real GitHub.
