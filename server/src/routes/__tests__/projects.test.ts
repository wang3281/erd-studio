import test from "node:test";
import assert from "node:assert/strict";
import { createHook } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import Database from "better-sqlite3";
import Fastify, { type FastifyInstance } from "fastify";
import { registerAuth } from "../../auth.js";
import { registerProjectRoutes } from "../projects.js";
import {
  initDb,
  type DeleteProjectResult,
  type EditorSessionStore,
  type ProjectContentRow,
  type ProjectStore,
  type ProjectMetaRow,
  type ProjectRow,
  type UpsertProjectOptions,
  type UpsertProjectResult,
} from "../../db.js";

const EDITOR_HEADERS = {
  cookie: "erd-editor-session=test-editor-session",
  host: "localhost:3001",
  origin: "http://localhost:3001",
};

const editorSessionStore: EditorSessionStore = {
  createEditorSession(role, _sessionHash, expiresAt) {
    return { id: "test-session", role, expiresAt };
  },
  getEditorSessionByHash() {
    return { id: "test-session", role: "editor", expiresAt: "2099-01-01T00:00:00.000Z" };
  },
  deleteEditorSessionByHash() {
    return true;
  },
};

function validSchema(name: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { version: 1, name, entities: [], ...extra };
}

function createMemoryDb(): ProjectStore {
  const rows = new Map<string, ProjectRow & { uid: string }>();
  let version = 1;

  return {
    listProjects(): ProjectMetaRow[] {
      return [...rows.values()].map(({ name, updatedAt, version }) => ({ name, updatedAt, version }));
    },
    getProject(name: string): ProjectRow | null {
      return rows.get(name) ?? null;
    },
    getProjectMeta(name: string): ProjectMetaRow | null {
      return rows.get(name) ?? null;
    },
    getProjectContent(name: string): ProjectContentRow | null {
      const row = rows.get(name);
      return row ? { ...row, schemaJson: Buffer.from(row.schemaJson), isValidJson: true } : null;
    },
    getOutsideChanges: () => 0,
    hasProject(name: string): boolean {
      return rows.has(name);
    },
    upsertProject(
      name: string,
      schemaJson: string,
      expectedOrOptions?: string | UpsertProjectOptions,
    ): UpsertProjectResult {
      const opts: UpsertProjectOptions = typeof expectedOrOptions === "string"
        ? { expectedValidator: expectedOrOptions }
        : (expectedOrOptions ?? {});
      const current = rows.get(name);
      if (opts.createOnly && current) {
        return {
          ok: false,
          reason: "already_exists",
          currentUpdatedAt: current.updatedAt,
          currentVersion: current.version,
        };
      }
      if (opts.requireExists && !current) {
        return {
          ok: false,
          reason: "not_found",
          currentUpdatedAt: null,
          currentVersion: null,
        };
      }
      const currentValidator = current ? `${current.updatedAt}:${current.version}` : null;
      if (opts.expectedValidator !== undefined && currentValidator !== opts.expectedValidator) {
        return {
          ok: false,
          reason: "conflict",
          currentUpdatedAt: current?.updatedAt ?? null,
          currentVersion: current?.version ?? null,
        };
      }
      if (
        opts.expectedValidators !== undefined &&
        (currentValidator === null || !opts.expectedValidators.includes(currentValidator))
      ) {
        return {
          ok: false,
          reason: "conflict",
          currentUpdatedAt: current?.updatedAt ?? null,
          currentVersion: current?.version ?? null,
        };
      }
      const rowVersion = current ? current.version + 1 : version++;
      const updatedAt = `2026-01-01T00:00:00.${rowVersion}Z`;
      const uid = current?.uid ?? randomBytes(16).toString("hex");
      rows.set(name, { name, schemaJson, updatedAt, version: rowVersion, uid });
      return { ok: true, updatedAt, version: rowVersion, uid };
    },
    deleteProject(name: string, expectedValidator?: string | readonly string[]): DeleteProjectResult {
      const current = rows.get(name);
      if (!current) {
        return { ok: false, status: "not_found" };
      }
      if (expectedValidator !== undefined) {
        const currentValidator = `${current.updatedAt}:${current.version}`;
        const matches = typeof expectedValidator === "string"
          ? currentValidator === expectedValidator
          : expectedValidator.includes(currentValidator);
        if (!matches) {
          return {
            ok: false,
            status: "conflict",
            currentUpdatedAt: current.updatedAt,
            currentVersion: current.version,
          };
        }
      }
      rows.delete(name);
      return { ok: true, status: "deleted" };
    },
  };
}

async function makeApp(
  maxSchemaBytes = 5_000_000,
  readAccess: "private" | "public" = "public",
  db: ProjectStore = createMemoryDb(),
  options: { maxAnonymousReads?: number } = {},
) {
  const app = Fastify();
  registerAuth(app, {
    editPassword: "edit",
    adminPassword: "admin",
    editorSessionStore,
  });
  registerProjectRoutes(app, { db, maxSchemaBytes, readAccess, ...options });
  await app.ready();
  return app;
}

test("project routes handle percent characters in decoded route params without 500", async () => {
  const app = await makeApp();
  try {
    const put = await app.inject({
      method: "PUT",
      url: "/projects/a%25b",
      headers: EDITOR_HEADERS,
      payload: { schema: validSchema("a%b") },
    });
    assert.equal(put.statusCode, 400);
    assert.match(put.body, /invalid name/);

    const get = await app.inject({ method: "GET", url: "/projects/a%25b" });
    assert.notEqual(get.statusCode, 500);
  } finally {
    await app.close();
  }
});

test("If-Match wildcard requires an existing project before saving", async () => {
  const app = await makeApp();
  try {
    const createMissing = await app.inject({
      method: "PUT",
      url: "/projects/new-project",
      headers: { ...EDITOR_HEADERS, "if-match": "*" },
      payload: { schema: validSchema("new-project") },
    });
    assert.equal(createMissing.statusCode, 409);

    const create = await app.inject({
      method: "PUT",
      url: "/projects/existing",
      headers: EDITOR_HEADERS,
      payload: { schema: validSchema("existing") },
    });
    assert.equal(create.statusCode, 200);

    const updateExisting = await app.inject({
      method: "PUT",
      url: "/projects/existing",
      headers: { ...EDITOR_HEADERS, "if-match": "*" },
      payload: { schema: validSchema("existing", { updated: true }) },
    });
    assert.equal(updateExisting.statusCode, 200);
  } finally {
    await app.close();
  }
});

test("If-Match entity-tag lists allow update when one tag matches", async () => {
  const app = await makeApp();
  try {
    const create = await app.inject({
      method: "PUT",
      url: "/projects/list-match",
      headers: EDITOR_HEADERS,
      payload: { schema: validSchema("list-match") },
    });
    assert.equal(create.statusCode, 200);
    const currentTag = create.headers.etag;
    assert.equal(typeof currentTag, "string");

    const update = await app.inject({
      method: "PUT",
      url: "/projects/list-match",
      headers: { ...EDITOR_HEADERS, "if-match": `"stale", ${currentTag}` },
      payload: { schema: validSchema("list-match", { updated: true }) },
    });
    assert.equal(update.statusCode, 200);
  } finally {
    await app.close();
  }
});

test("If-None-Match wildcard creates only when the project does not exist", async () => {
  const app = await makeApp();
  try {
    const create = await app.inject({
      method: "PUT",
      url: "/projects/create-only",
      headers: { ...EDITOR_HEADERS, "if-none-match": "*" },
      payload: { schema: validSchema("create-only", { value: 1 }) },
    });
    assert.equal(create.statusCode, 200);

    const overwrite = await app.inject({
      method: "PUT",
      url: "/projects/create-only",
      headers: { ...EDITOR_HEADERS, "if-none-match": "*" },
      payload: { schema: validSchema("create-only", { value: 2 }) },
    });
    assert.equal(overwrite.statusCode, 409);

    const stored = await app.inject({ method: "GET", url: "/projects/create-only" });
    assert.equal(stored.json().schema.value, 1);
  } finally {
    await app.close();
  }
});

test("project schema size limit is enforced by UTF-8 byte length", async () => {
  const schema = validSchema("한글", { note: "🙂🙂🙂" });
  const serialized = JSON.stringify(schema);
  assert.ok(serialized.length <= 60, "UTF-16 string length must stay under limit");
  assert.ok(Buffer.byteLength(serialized, "utf8") > 60, "UTF-8 byte length must exceed limit");

  const app = await makeApp(60);
  try {
    const res = await app.inject({
      method: "PUT",
      url: "/projects/한글",
      headers: EDITOR_HEADERS,
      payload: { schema },
    });
    assert.equal(res.statusCode, 413);
  } finally {
    await app.close();
  }
});

test("project routes reject null and primitive schemas", async () => {
  const app = await makeApp();
  try {
    for (const schema of [null, "broken", 42]) {
      const res = await app.inject({
        method: "PUT",
        url: "/projects/invalid-schema",
        headers: EDITOR_HEADERS,
        payload: { schema },
      });
      assert.equal(res.statusCode, 400);
    }
  } finally {
    await app.close();
  }
});

test("PUT validates project schema structural invariants (version, name, entities, relations, viewport)", async () => {
  const app = await makeApp();
  try {
    const arrayBody = await app.inject({
      method: "PUT",
      url: "/projects/demo",
      headers: EDITOR_HEADERS,
      payload: [validSchema("demo")],
    });
    assert.equal(arrayBody.statusCode, 400);

    const invalidSchemas: unknown[] = [
      [],
      {},
      { name: "demo", entities: [] },
      { version: 2, name: "demo", entities: [] },
      { version: "1", name: "demo", entities: [] },
      { version: 1, entities: [] },
      { version: 1, name: 123, entities: [] },
      { version: 1, name: "other", entities: [] },
      { version: 1, name: "demo" },
      { version: 1, name: "demo", entities: {} },
      { version: 1, name: "demo", entities: [], relations: null },
      { version: 1, name: "demo", entities: [], relations: {} },
      { version: 1, name: "demo", entities: [], viewport: null },
      { version: 1, name: "demo", entities: [], viewport: [] },
      { version: 1, name: "demo", entities: [], viewport: "bad" },
      { version: 1, name: "demo", entities: [], viewport: { x: 0, y: 0 } },
      { version: 1, name: "demo", entities: [], viewport: { x: "0", y: 0, zoom: 1 } },
      { version: 1, name: "demo", entities: [], viewport: { x: 0, y: 0, zoom: 0 } },
      { version: 1, name: "demo", entities: [], viewport: { x: 0, y: 0, zoom: -1 } },
    ];

    for (const schema of invalidSchemas) {
      const res = await app.inject({
        method: "PUT",
        url: "/projects/demo",
        headers: EDITOR_HEADERS,
        payload: { schema },
      });
      assert.equal(res.statusCode, 400, `expected 400 for schema: ${JSON.stringify(schema)}`);
      const body = res.json() as { ok: boolean; error: string };
      assert.equal(body.ok, false);
      assert.equal(typeof body.error, "string");
    }

    const minimalValid = await app.inject({
      method: "PUT",
      url: "/projects/demo",
      headers: EDITOR_HEADERS,
      payload: { schema: { version: 1, name: "demo", entities: [] } },
    });
    assert.equal(minimalValid.statusCode, 200);

    const fullValid = await app.inject({
      method: "PUT",
      url: "/projects/demo",
      headers: EDITOR_HEADERS,
      payload: {
        schema: {
          version: 1,
          name: "demo",
          entities: [],
          relations: [],
          viewport: { x: -10.5, y: 20, zoom: 1.5 },
        },
      },
    });
    assert.equal(fullValid.statusCode, 200);
  } finally {
    await app.close();
  }
});

test("DELETE rejects missing and stale If-Match validators", async () => {
  const app = await makeApp();
  try {
    const create = await app.inject({
      method: "PUT",
      url: "/projects/delete-race",
      headers: EDITOR_HEADERS,
      payload: { schema: validSchema("delete-race", { value: 1 }) },
    });
    const staleTag = create.headers.etag;
    assert.equal(typeof staleTag, "string");
    const update = await app.inject({
      method: "PUT",
      url: "/projects/delete-race",
      headers: { ...EDITOR_HEADERS, "if-match": staleTag },
      payload: { schema: validSchema("delete-race", { value: 2 }) },
    });
    assert.equal(update.statusCode, 200);

    const missing = await app.inject({
      method: "DELETE",
      url: "/projects/delete-race",
      headers: EDITOR_HEADERS,
    });
    assert.equal(missing.statusCode, 428);
    const wildcard = await app.inject({
      method: "DELETE",
      url: "/projects/delete-race",
      headers: { ...EDITOR_HEADERS, "if-match": "*" },
    });
    assert.equal(wildcard.statusCode, 428);
    const stale = await app.inject({
      method: "DELETE",
      url: "/projects/delete-race",
      headers: { ...EDITOR_HEADERS, "if-match": staleTag },
    });
    assert.equal(stale.statusCode, 409);
    assert.equal((await app.inject({ method: "GET", url: "/projects/delete-race" })).statusCode, 200);
  } finally {
    await app.close();
  }
});

test("real SQLite project routes enforce atomic PUT and DELETE preconditions", async () => {
  const db = initDb(":memory:");
  let app: FastifyInstance | undefined;
  try {
    app = await makeApp(5_000_000, "public", db);
    const contradictoryMissing = await app.inject({
      method: "PUT",
      url: "/projects/sqlite-proj",
      headers: { ...EDITOR_HEADERS, "if-none-match": "*", "if-match": "*" },
      payload: { schema: validSchema("sqlite-proj") },
    });
    assert.equal(contradictoryMissing.statusCode, 409);

    const created = await app.inject({
      method: "PUT",
      url: "/projects/sqlite-proj",
      headers: { ...EDITOR_HEADERS, "if-none-match": "*" },
      payload: { schema: validSchema("sqlite-proj", { value: 1 }) },
    });
    assert.equal(created.statusCode, 200);
    const v1Tag = String(created.headers.etag);

    const duplicate = await app.inject({
      method: "PUT",
      url: "/projects/sqlite-proj",
      headers: { ...EDITOR_HEADERS, "if-none-match": "*" },
      payload: { schema: validSchema("sqlite-proj", { value: 2 }) },
    });
    assert.equal(duplicate.statusCode, 409);
    assert.equal(duplicate.json().error, "project already exists");
    assert.equal(duplicate.json().currentVersion, 1);

    const updated = await app.inject({
      method: "PUT",
      url: "/projects/sqlite-proj",
      headers: { ...EDITOR_HEADERS, "if-match": `"other", ${v1Tag}` },
      payload: { schema: validSchema("sqlite-proj", { value: 2 }) },
    });
    assert.equal(updated.statusCode, 200);
    const v2Tag = String(updated.headers.etag);
    assert.equal(updated.json().version, 2);

    const deleteMissingProject = await app.inject({
      method: "DELETE",
      url: "/projects/does-not-exist",
      headers: { ...EDITOR_HEADERS, "if-match": v2Tag },
    });
    assert.equal(deleteMissingProject.statusCode, 404);

    const deleteStale = await app.inject({
      method: "DELETE",
      url: "/projects/sqlite-proj",
      headers: { ...EDITOR_HEADERS, "if-match": v1Tag },
    });
    assert.equal(deleteStale.statusCode, 409);
    assert.equal(deleteStale.json().currentVersion, 2);
    assert.equal(typeof deleteStale.json().currentUpdatedAt, "string");

    const deleteMatch = await app.inject({
      method: "DELETE",
      url: "/projects/sqlite-proj",
      headers: { ...EDITOR_HEADERS, "if-match": `"other", ${v2Tag}` },
    });
    assert.equal(deleteMatch.statusCode, 200);
    assert.equal((await app.inject({ method: "GET", url: "/projects/sqlite-proj" })).statusCode, 404);
  } finally {
    try {
      await app?.close();
    } finally {
      db.close();
    }
  }
});

test("private project reads require an editor session while public mode is explicit", async () => {
  let privateApp: FastifyInstance | undefined;
  let publicApp: FastifyInstance | undefined;
  try {
    privateApp = await makeApp(5_000_000, "private");
    publicApp = await makeApp(5_000_000, "public");
    const anonymousPrivate = await privateApp.inject({ method: "GET", url: "/projects" });
    assert.equal(anonymousPrivate.statusCode, 401);

    const authenticatedPrivate = await privateApp.inject({
      method: "GET",
      url: "/projects",
      headers: { cookie: EDITOR_HEADERS.cookie },
    });
    assert.equal(authenticatedPrivate.statusCode, 200);

    const anonymousPublic = await publicApp.inject({ method: "GET", url: "/projects" });
    assert.equal(anonymousPublic.statusCode, 200);
  } finally {
    await Promise.allSettled([privateApp?.close(), publicApp?.close()]);
  }
});

test("cross-origin project writes are rejected even with an editor session", async () => {
  const app = await makeApp();
  try {
    const response = await app.inject({
      method: "PUT",
      url: "/projects/csrf-target",
      headers: {
        cookie: EDITOR_HEADERS.cookie,
        host: "localhost:3001",
        origin: "https://attacker.example",
      },
      payload: { schema: validSchema("csrf-target") },
    });
    assert.equal(response.statusCode, 403);
  } finally {
    await app.close();
  }
});

test("F10: PUT and DELETE fail closed on quoted '*', weak '*', empty/comma-only, and mixed wildcard preconditions", async () => {
  const db = initDb(":memory:");
  const apps: FastifyInstance[] = [];
  try {
    const app = await makeApp(5_000_000, "public", db);
    apps.push(app);
    const create = await app.inject({
      method: "PUT",
      url: "/projects/guard",
      headers: EDITOR_HEADERS,
      payload: { schema: validSchema("guard", { value: 1 }) },
    });
    assert.equal(create.statusCode, 200);
    const v1Tag = String(create.headers.etag);

    // Quoted "*" and weak W/"*" are opaque entity-tags, NOT wildcard *, so PUT must conflict (409).
    for (const ifMatch of ['"*"', 'W/"*"', '"stale", "*"']) {
      const res = await app.inject({
        method: "PUT",
        url: "/projects/guard",
        headers: { ...EDITOR_HEADERS, "if-match": ifMatch },
        payload: { schema: validSchema("guard", { value: 2 }) },
      });
      assert.equal(res.statusCode, 409, `expected 409 for PUT If-Match: ${ifMatch}`);
    }
    const missingQuoted = await app.inject({
      method: "PUT",
      url: "/projects/missing-quoted",
      headers: { ...EDITOR_HEADERS, "if-match": '"*"' },
      payload: { schema: validSchema("missing-quoted") },
    });
    assert.equal(missingQuoted.statusCode, 409);
    assert.equal((await app.inject({ method: "GET", url: "/projects/missing-quoted" })).statusCode, 404);

    // Empty, whitespace, comma-only, mixed wildcard, and malformed If-Match must fail closed (400) and never overwrite.
    const malformedIfMatch = [
      "",
      "   ",
      ",",
      ", , ",
      '""',
      '"   "',
      '"stale", *',
      '*, "stale"',
      "*, *",
      ", *",
      "*, ",
      '"unclosed',
      "W/*",
      '"a" "b"',
    ];
    for (const ifMatch of malformedIfMatch) {
      const res = await app.inject({
        method: "PUT",
        url: "/projects/guard",
        headers: { ...EDITOR_HEADERS, "if-match": ifMatch },
        payload: { schema: validSchema("guard", { value: 999 }), expectedUpdatedAt: v1Tag.slice(1, -1) },
      });
      assert.equal(res.statusCode, 400, `expected 400 for PUT If-Match: ${JSON.stringify(ifMatch)}`);
      assert.equal(res.json().ok, false);
    }

    // Empty, comma-only, mixed wildcard, and non-wildcard tag If-None-Match on PUT must fail closed (400).
    for (const ifNoneMatch of ["", "   ", ", , ", '"a", *', "*, *", ", *", '"*"', v1Tag]) {
      const res = await app.inject({
        method: "PUT",
        url: "/projects/guard",
        headers: { ...EDITOR_HEADERS, "if-none-match": ifNoneMatch },
        payload: { schema: validSchema("guard", { value: 999 }) },
      });
      assert.equal(res.statusCode, 400, `expected 400 for PUT If-None-Match: ${JSON.stringify(ifNoneMatch)}`);
      assert.equal(res.json().ok, false);
    }

    // Existing project data must remain completely untouched after all rejected PUTs.
    const stillV1 = await app.inject({ method: "GET", url: "/projects/guard" });
    assert.equal(stillV1.statusCode, 200);
    assert.equal(stillV1.json().schema.value, 1);
    assert.equal(stillV1.json().version, 1);

    // DELETE: missing and bare * return 428; quoted "*" / W/"*" return 409; malformed returns 400.
    assert.equal(
      (await app.inject({ method: "DELETE", url: "/projects/guard", headers: EDITOR_HEADERS })).statusCode,
      428,
    );
    assert.equal(
      (await app.inject({ method: "DELETE", url: "/projects/guard", headers: { ...EDITOR_HEADERS, "if-match": "*" } })).statusCode,
      428,
    );
    for (const ifMatch of ['"*"', 'W/"*"']) {
      const res = await app.inject({
        method: "DELETE",
        url: "/projects/guard",
        headers: { ...EDITOR_HEADERS, "if-match": ifMatch },
      });
      assert.equal(res.statusCode, 409, `expected 409 for DELETE If-Match: ${ifMatch}`);
    }
    for (const ifMatch of ["", "   ", ", , ", '"stale", *', "*, *", ", *", '"unclosed', "W/*"]) {
      const res = await app.inject({
        method: "DELETE",
        url: "/projects/guard",
        headers: { ...EDITOR_HEADERS, "if-match": ifMatch },
      });
      assert.equal(res.statusCode, 400, `expected 400 for DELETE If-Match: ${JSON.stringify(ifMatch)}`);
    }

    // Quoted comma inside an entity-tag list and matching tag still succeed on PUT, then DELETE succeeds.
    const validUpdate = await app.inject({
      method: "PUT",
      url: "/projects/guard",
      headers: { ...EDITOR_HEADERS, "if-match": `"a,b", ${v1Tag}` },
      payload: { schema: validSchema("guard", { value: 2 }) },
    });
    assert.equal(validUpdate.statusCode, 200);
    const v2Tag = String(validUpdate.headers.etag);

    const validWildcardUpdate = await app.inject({
      method: "PUT",
      url: "/projects/guard",
      headers: { ...EDITOR_HEADERS, "if-match": " * " },
      payload: { schema: validSchema("guard", { value: 3 }) },
    });
    assert.equal(validWildcardUpdate.statusCode, 200);
    const v3Tag = String(validWildcardUpdate.headers.etag);
    assert.notEqual(v3Tag, v2Tag);

    const validDelete = await app.inject({
      method: "DELETE",
      url: "/projects/guard",
      headers: { ...EDITOR_HEADERS, "if-match": v3Tag },
    });
    assert.equal(validDelete.statusCode, 200);
    assert.equal((await app.inject({ method: "GET", url: "/projects/guard" })).statusCode, 404);
  } finally {
    try {
      await Promise.allSettled(apps.map((instance) => instance.close()));
    } finally {
      db.close();
    }
  }
});

test("SRV-BUG-05: createServerApp routerOptions.maxParamLength allows 120-char ASCII/Korean names and rejects 121+ cleanly", async () => {
  const { createServerApp } = await import("../../index.js");
  const { app, db } = await createServerApp({
    dbPath: ":memory:",
    editPassword: "edit-password",
    logger: false,
  });

  try {
    await app.ready();
    const login = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      headers: { host: "localhost:3001", origin: "http://localhost:3001" },
      payload: { password: "edit-password" },
    });
    assert.equal(login.statusCode, 200);
    const cookie = String(login.headers["set-cookie"]).split(";")[0]!;
    const authHeaders = { host: "localhost:3001", origin: "http://localhost:3001", cookie };

    for (const validName of ["a".repeat(120), "가".repeat(120)]) {
      const encoded = encodeURIComponent(validName);
      const put = await app.inject({
        method: "PUT",
        url: `/api/projects/${encoded}`,
        headers: authHeaders,
        payload: { schema: validSchema(validName) },
      });
      assert.equal(put.statusCode, 200, `expected 200 for 120-char name (${validName.slice(0, 4)}...)`);
      const etag = String(put.headers.etag);

      const get = await app.inject({
        method: "GET",
        url: `/api/projects/${encoded}`,
        headers: { cookie },
      });
      assert.equal(get.statusCode, 200);
      assert.equal(get.json().schema.name, validName);

      const del = await app.inject({
        method: "DELETE",
        url: `/api/projects/${encoded}`,
        headers: { ...authHeaders, "if-match": etag },
      });
      assert.equal(del.statusCode, 200);
    }

    const tooLong121 = await app.inject({
      method: "PUT",
      url: `/api/projects/${"a".repeat(121)}`,
      headers: authHeaders,
      payload: { schema: validSchema("a".repeat(121)) },
    });
    assert.equal(tooLong121.statusCode, 400);
    assert.deepEqual(tooLong121.json(), { ok: false, error: "invalid name" });

    const overRouterCap = await app.inject({
      method: "PUT",
      url: `/api/projects/${"a".repeat(257)}`,
      headers: authHeaders,
      payload: { schema: validSchema("a".repeat(257)) },
    });
    assert.equal(overRouterCap.statusCode, 414);
  } finally {
    try {
      await app.close();
    } finally {
      db.close();
    }
  }
});

test("SRV-GAP-05: GET /projects/:name enforces private readAccess (401/200) and returns 500 on corrupt JSON", async () => {
  const db = initDb(":memory:");
  const app = await makeApp(5_000_000, "private", db);
  try {
    const put = await app.inject({
      method: "PUT",
      url: "/projects/secret-proj",
      headers: EDITOR_HEADERS,
      payload: { schema: validSchema("secret-proj") },
    });
    assert.equal(put.statusCode, 200);

    const unauthGet = await app.inject({ method: "GET", url: "/projects/secret-proj" });
    assert.equal(unauthGet.statusCode, 401);

    const authGet = await app.inject({
      method: "GET",
      url: "/projects/secret-proj",
      headers: { cookie: EDITOR_HEADERS.cookie },
    });
    assert.equal(authGet.statusCode, 200);
    assert.equal(authGet.json().schema.name, "secret-proj");

    // Corrupt JSON stored directly in DB returns sanitized 500
    const upsertCorrupt = db.upsertProject("corrupt-proj", "{not-valid-json");
    assert.equal(upsertCorrupt.ok, true);
    const corruptGet = await app.inject({
      method: "GET",
      url: "/projects/corrupt-proj",
      headers: { cookie: EDITOR_HEADERS.cookie },
    });
    assert.equal(corruptGet.statusCode, 500);
    assert.deepEqual(corruptGet.json(), { ok: false, error: "corrupt schema" });
  } finally {
    try {
      await app.close();
    } finally {
      db.close();
    }
  }
});

test("GET /projects/:name reads the stored schema once until the project changes", async () => {
  const db = initDb(":memory:");
  let contentReads = 0;
  const app = await makeApp(5_000_000, "public", {
    ...db,
    getProjectContent(name) {
      contentReads += 1;
      return db.getProjectContent(name);
    },
  });
  const read = async (name: string) => {
    const res = await app.inject({ method: "GET", url: `/projects/${encodeURIComponent(name)}` });
    return { status: res.statusCode, etag: res.headers.etag, type: res.headers["content-type"], body: res.json() };
  };
  try {
    const schema = validSchema("주문", { note: 'quote " and \\ and \u2028 and \ud83d\ude00' });
    assert.ok(db.upsertProject("주문", JSON.stringify(schema)).ok);
    assert.ok(db.upsertProject("other", JSON.stringify(validSchema("other"))).ok);

    const first = await read("주문");
    const row = db.getProject("주문");
    assert.equal(first.status, 200);
    assert.equal(first.type, "application/json; charset=utf-8");
    assert.equal(first.etag, `"${row?.updatedAt}:${row?.version}"`);
    assert.deepEqual(first.body, { schema, updatedAt: row?.updatedAt, version: row?.version, uid: db.getProjectContent("주문")?.uid });
    assert.deepEqual(await read("주문"), first);
    assert.equal(contentReads, 1);

    assert.equal((await read("other")).body.schema.name, "other");
    assert.deepEqual(await read("주문"), first);
    assert.equal(contentReads, 3);

    assert.ok(db.upsertProject("주문", JSON.stringify({ ...schema, note: "changed" })).ok);
    const changed = await read("주문");
    assert.equal(changed.body.schema.note, "changed");
    assert.equal(changed.body.version, (row?.version ?? 0) + 1);
    assert.notEqual(changed.etag, first.etag);

    assert.ok(db.deleteProject("주문").ok);
    assert.equal((await read("주문")).status, 404);
  } finally {
    await app.close();
    db.close();
  }
});

test("GET /projects/:name is compressed for clients that take gzip", async () => {
  const app = await makeApp(5_000_000, "public", createMemoryDb());
  const send = (method: "GET" | "HEAD", name: string, acceptEncoding?: string) => app.inject({
    method,
    url: `/projects/${name}`,
    headers: acceptEncoding === undefined ? {} : { "accept-encoding": acceptEncoding },
  });
  try {
    for (const [name, note] of [["large", "주문 ".repeat(5_000)], ["small", "주문"]] as const) {
      const put = await app.inject({
        method: "PUT",
        url: `/projects/${name}`,
        headers: EDITOR_HEADERS,
        payload: { schema: validSchema(name, { note }) },
      });
      assert.equal(put.statusCode, 200);
    }
    const plain = await send("GET", "large");
    assert.equal(plain.headers["content-encoding"], undefined);
    assert.equal(plain.headers.vary, "Accept-Encoding");

    const cases: [acceptEncoding: string, compressed: boolean][] = [
      ["gzip, deflate, br, zstd", true],
      ["GZIP", true],
      ["x-gzip", true],
      ["br;q=1.0, gzip;q=0.001", true],
      ["*", true],
      ["*;q=0, gzip", true],
      ["identity;q=0.5, gzip", true],
      ["", false],
      ["br", false],
      ["identity", false],
      ["gzip;q=0", false],
      ["gzip ; Q=0.000, *", false],
      ["*;q=0", false],
      ["gzip;q=0.5, identity", false],
      ["gzip;q=yes", false],
    ];
    for (const [acceptEncoding, compressed] of cases) {
      const res = await send("GET", "large", acceptEncoding);
      assert.equal(res.statusCode, 200);
      assert.equal(res.headers["content-encoding"], compressed ? "gzip" : undefined, `"${acceptEncoding}"`);
      assert.equal(res.headers["content-length"], String(res.rawPayload.length));
      assert.equal(res.headers.vary, "Accept-Encoding");
      assert.equal(res.headers.etag, plain.headers.etag);
      assert.equal(res.headers["content-type"], plain.headers["content-type"]);
      assert.deepEqual(compressed ? gunzipSync(res.rawPayload) : res.rawPayload, plain.rawPayload);

      const head = await send("HEAD", "large", acceptEncoding);
      assert.equal(head.rawPayload.length, 0);
      assert.deepEqual({ ...head.headers, date: "" }, { ...res.headers, date: "" });
    }

    const small = await send("GET", "small", "gzip");
    assert.equal(small.headers["content-encoding"], undefined);
    assert.equal(small.json().schema.note, "주문");
  } finally {
    await app.close();
  }
});

test("GET /projects/:name compresses each stored version once", async () => {
  const db = initDb(":memory:");
  let contentReads = 0;
  let compressions = 0;
  const zlibUse = createHook({
    init(_asyncId, type) {
      if (type === "ZLIB") compressions += 1;
    },
  });
  const app = await makeApp(5_000_000, "public", {
    ...db,
    getProjectContent(name) {
      contentReads += 1;
      return db.getProjectContent(name);
    },
  });
  const read = (name: string) =>
    app.inject({ method: "GET", url: `/projects/${name}`, headers: { "accept-encoding": "gzip" } });
  const noteOf = (res: Awaited<ReturnType<typeof read>>) => JSON.parse(gunzipSync(res.rawPayload).toString()).schema.note;
  const save = (name: string, note: string) =>
    assert.ok(db.upsertProject(name, JSON.stringify(validSchema(name, { note }))).ok);
  try {
    const notes = { one: randomBytes(500_000).toString("hex"), two: randomBytes(500_000).toString("hex") };
    save("one", notes.one);
    save("two", notes.two);

    zlibUse.enable();
    const names = Array.from({ length: 12 }, (_, i) => i % 2 ? "two" : "one");
    const together = await Promise.all(names.map(read));
    const otherSaved = await app.inject({
      method: "PUT",
      url: "/projects/one",
      headers: EDITOR_HEADERS,
      payload: { schema: validSchema("one") },
    });
    assert.equal(otherSaved.statusCode, 200);
    const later = await read("two");
    save("two", "changed ".repeat(5_000));
    const changed = await Promise.all([read("two"), read("two")]);
    zlibUse.disable();

    assert.deepEqual({ contentReads, compressions }, { contentReads: 3, compressions: 3 });
    names.forEach((name, i) => assert.ok(noteOf(together[i]!) === notes[name as "one" | "two"]));
    assert.ok(noteOf(later) === notes.two);
    for (const res of changed) assert.equal(noteOf(res), "changed ".repeat(5_000));
  } finally {
    zlibUse.disable();
    await app.close();
    db.close();
  }
});

test("GET /projects/:name sends projects as they are while two others are being compressed", async () => {
  const db = createMemoryDb();
  const app = await makeApp(5_000_000, "public", db);
  const read = (name: string) =>
    app.inject({ method: "GET", url: `/projects/${name}`, headers: { "accept-encoding": "gzip" } });
  try {
    const names = ["one", "two", "three", "four", "five"];
    for (const name of names) {
      db.upsertProject(name, JSON.stringify(validSchema(name, { note: randomBytes(500_000).toString("hex") })));
    }
    const together = await Promise.all(names.map(read));
    assert.deepEqual(
      together.map((res) => res.headers["content-encoding"]),
      ["gzip", "gzip", undefined, undefined, undefined],
    );
    together.forEach((res, i) => {
      const body = i < 2 ? gunzipSync(res.rawPayload) : res.rawPayload;
      assert.equal(JSON.parse(body.toString()).schema.name, names[i]);
    });
    assert.equal((await read("three")).headers["content-encoding"], "gzip");
  } finally {
    await app.close();
  }
});

test("GET /projects/:name keeps to two compressions when the projects are saved meanwhile", async () => {
  const db = createMemoryDb();
  const app = await makeApp(5_000_000, "public", db);
  const read = (name: string) =>
    app.inject({ method: "GET", url: `/projects/${name}`, headers: { "accept-encoding": "gzip" } });
  try {
    const names = ["one", "two"];
    const large = randomBytes(3_000_000).toString("hex");
    for (const name of names) db.upsertProject(name, JSON.stringify(validSchema(name, { note: large })));
    const beingCompressed = Promise.all(names.map(read));

    const note = "changed ".repeat(5_000);
    for (const name of names) {
      const put = await app.inject({
        method: "PUT",
        url: `/projects/${name}`,
        headers: EDITOR_HEADERS,
        payload: { schema: validSchema(name, { note }) },
      });
      assert.equal(put.statusCode, 200);
    }
    for (const res of await Promise.all(names.map(read))) {
      assert.equal(res.headers["content-encoding"], undefined);
      assert.equal(res.json().schema.note, note);
    }

    for (const res of await beingCompressed) {
      assert.equal(res.headers["content-encoding"], "gzip");
      assert.ok(JSON.parse(gunzipSync(res.rawPayload).toString()).schema.note === large);
    }
    for (const name of names) assert.equal((await read(name)).headers["content-encoding"], "gzip");
  } finally {
    await app.close();
  }
});

test("GET /projects/:name is limited per address for readers, not for editors", async () => {
  const app = await makeApp(5_000_000, "public", createMemoryDb(), { maxAnonymousReads: 2 });
  const read = (remoteAddress: string, headers: Record<string, string> = {}) =>
    app.inject({ method: "GET", url: "/projects/shop", remoteAddress, headers });
  try {
    const put = await app.inject({
      method: "PUT",
      url: "/projects/shop",
      headers: EDITOR_HEADERS,
      payload: { schema: validSchema("shop") },
    });
    assert.equal(put.statusCode, 200);

    assert.equal((await read("203.0.113.5")).statusCode, 200);
    assert.equal((await read("203.0.113.5")).statusCode, 200);
    const refused = await read("203.0.113.5");
    assert.equal(refused.statusCode, 429);
    assert.equal(refused.headers["retry-after"], "60");
    assert.equal((await read("203.0.113.6")).statusCode, 200);
    for (let i = 0; i < 4; i++) {
      assert.equal((await read("203.0.113.5", { cookie: EDITOR_HEADERS.cookie })).statusCode, 200);
    }
  } finally {
    await app.close();
  }
});

test("GET /projects/:name answers 304 while the reader has the stored version", async () => {
  const app = await makeApp(5_000_000, "public", createMemoryDb(), { maxAnonymousReads: 1 });
  const save = (headers: Record<string, string>, extra = {}) =>
    app.inject({ method: "PUT", url: "/projects/shop", headers: { ...EDITOR_HEADERS, ...headers }, payload: { schema: validSchema("shop", extra) } });
  const read = (known: string) => app.inject({ method: "GET", url: "/projects/shop", headers: { "if-none-match": known } });
  try {
    const first = String((await save({})).headers.etag);
    // More often than a reader without a password can open projects.
    for (const known of [first, first, `W/${first}`, `"other", ${first}`]) {
      const res = await read(known);
      assert.equal(res.statusCode, 304);
      assert.equal(res.headers.etag, first);
      assert.equal(res.body, "");
    }

    const second = String((await save({ "if-match": first }, { note: "changed" })).headers.etag);
    const changed = await read(first);
    assert.equal(changed.statusCode, 200);
    assert.equal(changed.headers.etag, second);
    assert.equal(changed.json().schema.note, "changed");
    // Anything but the stored version counts as opening the project, also a header that makes no sense.
    assert.equal((await read(first)).statusCode, 429);
    assert.equal((await read('"broken')).statusCode, 429);
    assert.equal((await read(second)).statusCode, 304);
  } finally {
    await app.close();
  }
});

test("GET and PUT /projects/:name say which project it is, also after another one took its name", async (t) => {
  const db = initDb(":memory:");
  const app = await makeApp(5_000_000, "private", db);
  t.after(async () => {
    await app.close();
    db.close();
  });
  const ask = (method: "GET" | "PUT" | "DELETE", headers = {}) => app.inject({
    method, url: "/projects/shop", headers: { ...EDITOR_HEADERS, ...headers }, ...(method === "PUT" && { payload: { schema: validSchema("shop") } }),
  });

  const created = await ask("PUT");
  const { uid } = created.json();
  assert.match(uid, /^[0-9a-f]{32}$/);
  assert.deepEqual(Object.keys(created.json()), ["ok", "updatedAt", "version", "uid"]);
  const read = await ask("GET");
  assert.deepEqual(Object.keys(read.json()), ["schema", "updatedAt", "version", "uid"]);
  assert.equal(read.json().uid, uid);
  const saved = await ask("PUT", { "if-match": created.headers.etag });
  assert.equal(saved.json().uid, uid);

  const conflict = await ask("PUT", { "if-match": created.headers.etag });
  assert.deepEqual(Object.keys(conflict.json()), ["ok", "error", "currentUpdatedAt", "currentVersion"]);
  const list = await app.inject({ method: "GET", url: "/projects", headers: EDITOR_HEADERS });
  assert.deepEqual(Object.keys(list.json().projects[0]), ["name", "updatedAt", "version"]);

  assert.equal((await ask("DELETE", { "if-match": saved.headers.etag })).statusCode, 200);
  const next = (await ask("PUT")).json();
  assert.equal(next.version, 1);
  assert.match(next.uid, /^[0-9a-f]{32}$/);
  assert.notEqual(next.uid, uid);
  assert.equal((await ask("GET")).json().uid, next.uid);
});

test("GET /projects/:name does not tell a stranger whether a private project has changed", async () => {
  const app = await makeApp(5_000_000, "private");
  try {
    const put = await app.inject({ method: "PUT", url: "/projects/shop", headers: EDITOR_HEADERS, payload: { schema: validSchema("shop") } });
    const headers = { "if-none-match": String(put.headers.etag) };
    assert.equal((await app.inject({ method: "GET", url: "/projects/shop", headers })).statusCode, 401);
  } finally {
    await app.close();
  }
});

test("GET /projects/:name shows changes that leave updated_at and version as they were", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "erd-projects-test-"));
  const path = join(dir, "erd.db");
  const db = initDb(path);
  // Every save happens at the same moment.
  const app = await makeApp(5_000_000, "public", {
    ...db,
    getProjectMeta: (name) => db.hasProject(name) ? { name, updatedAt: "2026-01-01T00:00:00.000Z", version: 1 } : null,
    getProjectContent(name) {
      const row = db.getProjectContent(name);
      return row && { ...row, updatedAt: "2026-01-01T00:00:00.000Z", version: 1 };
    },
  });
  t.after(async () => {
    await app.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const read = (headers = {}) => app.inject({ method: "GET", url: "/projects/shop", headers });
  const readNote = async () => (await read()).json().schema.note;
  const put = (note: string) => app.inject({
    method: "PUT",
    url: "/projects/shop",
    headers: EDITOR_HEADERS,
    payload: { schema: validSchema("shop", { note }) },
  });

  const first = randomBytes(1_000_000).toString("hex");
  const changes = [
    async () => assert.equal((await put("second")).statusCode, 200),
    async () => {
      const saved = db.getProjectMeta("shop");
      const deleted = await app.inject({
        method: "DELETE",
        url: "/projects/shop",
        headers: { ...EDITOR_HEADERS, "if-match": `"${saved?.updatedAt}:${saved?.version}"` },
      });
      assert.equal(deleted.statusCode, 200);
      // Not saved through the server, which would hide a delete that leaves the old answer behind.
      assert.ok(db.upsertProject("shop", JSON.stringify(validSchema("shop", { note: "second" }))).ok);
    },
  ];
  for (const change of changes) {
    assert.equal((await put(first)).statusCode, 200);
    assert.ok(await readNote() === first);
    // This one is still being compressed when the project changes.
    const beingCompressed = read({ "accept-encoding": "gzip" }).then((res) =>
      JSON.parse(gunzipSync(res.rawPayload).toString()).schema.note
    );
    await change();
    assert.equal((await read({ "accept-encoding": "gzip" })).json().schema.note, "second");
    assert.ok(await beingCompressed === first);
  }

  const sqlite3 = new Database(path);
  sqlite3.prepare("UPDATE projects SET schema_json = ?").run(JSON.stringify(validSchema("shop", { note: "repaired" })));
  sqlite3.close();
  assert.equal(await readNote(), "repaired");
});

test("GET /projects/:name opens a project that is nested deeper than SQLite's JSON functions take", async () => {
  const db = initDb(":memory:");
  const app = await makeApp(5_000_000, "public", db);
  try {
    let nested: unknown = 1;
    for (let i = 0; i < 1_500; i++) nested = [nested];
    db.upsertProject("deep", JSON.stringify(validSchema("deep", { nested })));
    assert.equal(db.getProjectContent("deep")?.isValidJson, false);
    const res = await app.inject({ method: "GET", url: "/projects/deep" });
    assert.equal(res.statusCode, 200);
    assert.equal(JSON.stringify(res.json().schema.nested), JSON.stringify(nested));
  } finally {
    await app.close();
    db.close();
  }
});
