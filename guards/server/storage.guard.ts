import { createHash } from "node:crypto";
import { existsSync, readdirSync, readlinkSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { createRandom } from "../lib/random";
import { connectTo, emptyProject, openStorage, runProgram, startServer, VALID_BODIES, watchQueries, type Answer, type Call, type Server } from "../product/server";
import { expectNoFaults, internet, newFolder, readTables } from "./outside";
import "./work";

/** What is in a folder and who else on this machine can use it. */
const listOpen = (folder: string) => readdirSync(folder, { recursive: true }).map(String).filter((name) => (statSync(join(folder, name)).mode & 0o077) !== 0);

/** The database holds private projects, so nobody else on the machine may read what the server makes. */
it("Files and folders of the server are for its own account only", async () => {
  for (const path of ["erd.db", "new/folder/erd.db"]) {
    const folder = newFolder();
    const { server, stop } = await runProgram({ EDIT_PASSWORD: "editor", DB_PATH: path }, folder);
    const { cookies: [cookie] } = await server!.ask({ method: "POST", url: "/api/auth/login", body: { password: "editor" } });
    await server!.ask({ method: "PUT", url: "/api/projects/shop", body: { schema: emptyProject("shop") }, headers: { cookie } });
    expectAtLeast(1, "files", readdirSync(folder).length);
    expect(listOpen(folder), "while it runs").toEqual([]);
    await stop();
    expect(listOpen(folder), "after it has ended").toEqual([]);
  }
  // Not only the server program opens databases, and what its caller has set for new files is not its own choice.
  const folder = newFolder();
  const umask = process.umask(0o022);
  openStorage(join(folder, "one/two/erd.db")).close();
  process.umask(umask);
  expect(listOpen(folder).filter((name) => !name.endsWith(".db"))).toEqual([]);
});

/** Whoever cannot open a database can repair or move it, which an open file prevents. */
it.runIf(existsSync("/proc/self/fd"))("A database that cannot be used is not kept open", () => {
  const make = (damage: (path: string) => void) => {
    const path = join(newFolder(), "erd.db");
    openStorage(path).close();
    damage(path);
    return path;
  };
  const change = (sql: string) => (path: string) => { const database = new DatabaseSync(path); database.exec(`PRAGMA foreign_keys = OFF; ${sql}`); database.close(); };
  const tables = Object.keys(readTables(make(() => {})));
  const damages: ((path: string) => void)[] = [
    ...tables.flatMap((table) => [change(`DROP TABLE "${table}"; CREATE VIEW "${table}" AS SELECT 1 AS a`), change(`DROP TABLE "${table}"; CREATE TABLE "${table}" (a)`)]),
    (path) => writeFileSync(path, "not a database".repeat(1_000)), (path) => truncateSync(path, 5_000),
  ];
  const openFiles = (path: string) => readdirSync("/proc/self/fd").filter((file) => { try { return readlinkSync(`/proc/self/fd/${file}`).startsWith(path); } catch { return false; } });
  let refused = 0;
  for (const damage of damages) {
    const path = make(damage);
    let storage: { close(): void } | undefined;
    try { storage = openStorage(path); } catch { refused += 1; }
    if (storage) storage.close();
    expect(openFiles(path), String(damage)).toEqual([]);
  }
  expectAtLeast(8, "databases that cannot be used", refused);
});

const login = (server: Server) => ({ cookie: server.signIn("editor") });
/** What one of two programs with the same database does. */
const OTHER_WRITES = {
  "saves it": `INSERT INTO projects (name, schema_json) VALUES ('shop', '{"other":1}') ON CONFLICT(name) DO UPDATE SET schema_json = excluded.schema_json, updated_at = '2002-02-02T00:00:00.000Z', version = version + 1`,
  "deletes it": "DELETE FROM projects WHERE name = 'shop'",
};

describe("With another program on the same database", () => {
  /** Transactions are serializable: whatever two of them do at once is also what they do one after the other. */
  it("a request does what it would do before or after the other one, whenever they meet", async () => {
    const path = join(newFolder(), "erd.db");
    const server = await startServer({ dbPath: path });
    const other = connectTo(path);
    const headers = login(server);
    const url = "/api/projects/shop";
    const setUp = (isThere: boolean) => other.exec(`DELETE FROM projects; ${isThere ? `INSERT INTO projects (name, schema_json, updated_at, version) VALUES ('shop', '{"old":1}', '2001-01-01T00:00:00.000Z', 3)` : ""}`);
    setUp(true);
    const etag = (await server.ask({ url, headers })).headers.etag;
    const save = { method: "PUT", body: { schema: emptyProject("shop") } };
    const change = { method: "PATCH", body: { change: emptyProject("shop"), sha256: createHash("sha256").update(JSON.stringify(emptyProject("shop"))).digest("hex") } };
    const requests: Record<string, Partial<Call>> = {
      "GET": {}, "GET, If-None-Match": { headers: { "if-none-match": etag } }, "GET of the list": { url: "/api/projects" },
      "PUT": save, "PUT, If-None-Match: *": { ...save, headers: { "if-none-match": "*" } }, "PUT, If-Match: *": { ...save, headers: { "if-match": "*" } }, "PUT, If-Match": { ...save, headers: { "if-match": etag } },
      "PATCH, If-Match": { ...change, headers: { "if-match": etag } }, "DELETE, If-Match": { method: "DELETE", headers: { "if-match": etag } },
    };
    const faults: string[] = [];
    let moments = 0;
    for (const [what, { headers: more, ...rest }] of Object.entries(requests)) {
      for (const [does, sql] of Object.entries(OTHER_WRITES)) {
        for (const isThere of [true, false]) {
          /** Lets the other one write before the query of the request with this number, or as soon as the database is free. */
          const run = async (moment: number) => {
            setUp(isThere);
            let queries = 0;
            let isWritten = false;
            const write = () => { try { other.exec(sql); isWritten = true; } catch { /* The request is in the middle of a change. */ } };
            const answer = await watchQueries(() => { if (queries++ >= moment && !isWritten) write(); }, () => server.ask({ url, ...rest, headers: { ...headers, ...more } }));
            if (!isWritten) other.exec(sql);
            const left = other.prepare("SELECT schema_json, version FROM projects").all().map((row) => `${String(row.schema_json)} version ${String(row.version)}`);
            const text = rest.method ? "" : answer.text.replace(/2\d{3}-[^"]+Z|(?<="uid":")\w+/g, "…");
            return { outcome: `${answer.status} ${text}, then ${left.join() || "nothing"}`, queries };
          };
          const after = await run(Infinity);
          const allowed = [after.outcome, (await run(0)).outcome];
          for (let moment = 1; moment < after.queries; moment++) {
            moments++;
            const { outcome } = await run(moment);
            if (!allowed.includes(outcome)) faults.push(`${what}, when the other one ${does} (${isThere ? "it was there" : "it was not there"}): ${outcome} instead of ${allowed.join(" or ")}`);
          }
        }
      }
    }
    other.close();
    await server.stop();
    expectAtLeast(100, "moments", moments);
    expectNoFaults(faults);
  });

  /** Nobody is told that a save has worked or failed for good when it only has to be repeated. */
  it("a request that waits too long says so, and works when it is repeated", async () => {
    const path = join(newFolder(), "erd.db");
    const server = await startServer({ dbPath: path, dbBusyTimeoutMs: 5, githubOAuthClientId: "id", githubOAuthClientSecret: "secret", oauthRateLimitPoints: 1e6 });
    const other = connectTo(path);
    let isLocked = false;
    const lock = () => { if (!isLocked) other.exec("BEGIN IMMEDIATE"); isLocked = true; };
    const unlock = () => { if (isLocked) other.exec("ROLLBACK"); isLocked = false; };
    let isLockedByAnswer = false;
    internet.answer = ({ url }) => {
      if (isLockedByAnswer) lock();
      return Response.json(url.endsWith("/user") ? { id: 1, login: "ann", email: "ann@mail.example" } : { access_token: "token" });
    };
    const comeBack = async (): Promise<Call> => {
      const { headers, cookies: [cookie] } = await server.ask({ url: "/api/auth/oauth/github/start" });
      return { url: `/api/auth/oauth/github/callback?code=1&state=${new URL(headers.location!).searchParams.get("state")}`, headers: { cookie: cookie.split(";")[0] } };
    };
    const faults: string[] = [];
    let waited = 0;
    const repeat = async (what: string, call: Call) => {
      const isGood = ({ status }: Answer) => status < 400;
      const first = await server.ask(call);
      unlock();
      if (isGood(first)) return;
      waited++;
      const label = `${what}: ${first.status}`;
      if (first.status !== 503 || !/^\d+$/.test(first.headers["retry-after"] ?? "")) faults.push(`${label} does not say that it can be repeated`);
      isLockedByAnswer = false;
      const second = await server.ask(call);
      if (!isGood(second)) faults.push(`${label}, and ${second.status} when it is repeated`);
    };
    for (const route of server.routes.filter(({ method }) => method !== "HEAD")) {
      const name = `${route.method} ${route.url}`;
      if (route.url.endsWith("/callback")) continue;
      const { etag } = (await server.ask({ method: "PUT", url: "/api/projects/shop", body: { schema: emptyProject("shop") }, headers: login(server) })).headers;
      const call: Call = { method: route.method, url: route.url.replace(":name", "shop"), body: route.method === "GET" ? undefined : VALID_BODIES[name], headers: { cookie: server.signIn("admin"), "if-match": etag } };
      if (route.method === "PATCH" || route.url.includes("/ai/")) continue;
      lock();
      await repeat(name, call);
    }
    // Signing in with GitHub talks to the database before and after it has talked to GitHub.
    for (const isLate of [false, true]) {
      const call = await comeBack();
      isLockedByAnswer = isLate;
      if (!isLate) lock();
      await repeat(`the way back from GitHub, locked ${isLate ? "while GitHub answers" : "from the start"}`, call);
    }
    other.close();
    await server.stop();
    expectAtLeast(5, "requests that waited too long", waited);
    await expectOnlyKnown("busy-database", faults);
  });

  /** Each program may remember what it has read, but not longer than it is true. */
  it("every read shows the last save, whoever made it", async () => {
    const path = join(newFolder(), "erd.db");
    const servers = [await startServer({ dbPath: path }), await startServer({ dbPath: path })];
    const headers = login(servers[0]);
    const random = createRandom(11);
    const names = ["shop", "blog"];
    const saved = new Map<string, string>();
    const faults: string[] = [];
    for (let step = 0; step < 300; step++) {
      const name = random.pick(names);
      const url = `/api/projects/${name}`;
      const writes = random.pick(servers);
      const action = random.below(10);
      if (action < 4) {
        const schema = emptyProject(name, { step });
        await writes.ask({ method: "PUT", url, headers, body: { schema } });
        saved.set(name, JSON.stringify(schema));
      } else if (action === 4) {
        const { etag } = (await writes.ask({ url, headers })).headers;
        await writes.ask({ method: "DELETE", url, headers: { ...headers, "if-match": etag } });
        saved.delete(name);
      }
      for (const server of servers) {
        const { status, text } = await server.ask({ url, headers });
        const found = status === 200 ? JSON.stringify((JSON.parse(text) as { schema: unknown }).schema) : undefined;
        if (found !== saved.get(name)) faults.push(`step ${step}: ${status} ${found} instead of ${saved.get(name)}`);
        const { projects } = JSON.parse((await server.ask({ url: "/api/projects", headers })).text) as { projects: { name: string }[] };
        if (projects.map((project) => project.name).sort().join() !== [...saved.keys()].sort().join()) faults.push(`step ${step}: the list is ${JSON.stringify(projects)}`);
      }
    }
    for (const server of servers) await server.stop();
    expectNoFaults(faults);
  });
});
