import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServerApp, type ServerAppOptions } from "../../index.js";

const ORIGIN = "http://localhost:3001";
const HEADERS = { host: "localhost:3001", origin: ORIGIN };

type Json = Record<string, unknown>;

function sha256(schema: unknown): string {
  return createHash("sha256").update(JSON.stringify(schema)).digest("hex");
}

function table(id: string, extra: Json = {}): Json {
  return { id, name: id, columns: [{ id: `${id}-1`, name: "id", type: "int" }], x: 0, ...extra };
}

const STORED = {
  version: 1,
  name: "shop",
  entities: [table("a"), table("b", { comment: "주문" }), table("c")],
  relations: [{ id: "r1" }, { id: "r2" }],
  viewport: { x: 0, y: 0, zoom: 1 },
};
/** Table b moved, table c in front of it, table a and relation r1 gone, table d new. */
const EDITED = {
  version: 1,
  name: "shop",
  entities: [table("c"), table("b", { x: 50, comment: "주문" }), table("d")],
  relations: [{ id: "r2" }],
  viewport: { x: 5, y: 6, zoom: 2 },
};
const CHANGE = {
  ...EDITED,
  entities: [[2, 1], { ...EDITED.entities[1], columns: 1 }, EDITED.entities[2]],
  relations: [[1, 1]],
};

/** A server with the project "shop" and a way to send a change to it. */
async function withShop(
  options: Partial<ServerAppOptions>,
  run: (shop: {
    app: Awaited<ReturnType<typeof createServerApp>>["app"];
    db: Awaited<ReturnType<typeof createServerApp>>["db"];
    etag: string;
    cookie: string;
    patch: (payload: unknown, headers?: Record<string, string | undefined>, name?: string) => Promise<{
      statusCode: number;
      headers: Record<string, unknown>;
      json: () => Json;
    }>;
  }) => Promise<void>,
): Promise<void> {
  const { app, db } = await createServerApp({
    dbPath: ":memory:", editPassword: "edit-password", logger: false, ...options,
  });
  try {
    const saved = db.upsertProject("shop", JSON.stringify(STORED));
    const etag = `"${saved.ok ? saved.updatedAt : ""}:1"`;
    const login = await app.inject({
      method: "POST", url: "/api/auth/login", headers: HEADERS, payload: { password: "edit-password" },
    });
    assert.equal(login.statusCode, 200);
    const cookie = String(login.headers["set-cookie"]).split(";")[0]!;
    await run({
      app, db, etag, cookie,
      patch: (payload, headers = {}, name = "shop") => app.inject({
        method: "PATCH",
        url: `/api/projects/${encodeURIComponent(name)}`,
        headers: Object.fromEntries(
          Object.entries({ ...HEADERS, "content-type": "application/json", cookie, "if-match": etag, ...headers })
            .filter(([, value]) => value !== undefined),
        ),
        payload: JSON.stringify(payload),
      }),
    });
  } finally {
    await app.close();
    db.close();
  }
}

test("PATCH stores exactly what a PUT of the whole project stores", async () => {
  await withShop({}, async ({ app, db, etag, cookie, patch }) => {
    const read = () => app.inject({ method: "GET", url: "/api/projects/shop", headers: { cookie } });
    assert.deepEqual((await read()).json().schema, STORED);

    const res = await patch({ change: CHANGE, sha256: sha256(EDITED) });
    assert.equal(res.statusCode, 200);
    const row = db.getProject("shop")!;
    const { uid } = db.getProjectContent("shop")!;
    assert.match(uid, /^[0-9a-f]{32}$/);
    assert.equal(JSON.stringify(res.json()), JSON.stringify({ ok: true, updatedAt: row.updatedAt, version: 2, uid }));
    assert.equal(res.headers.etag, `"${row.updatedAt}:2"`);
    assert.equal(row.schemaJson, JSON.stringify(EDITED));
    assert.deepEqual((await read()).json().schema, EDITED);

    const again = { ...EDITED, relations: [] };
    const next = await patch(
      { change: { ...again, entities: [[0, 3]] }, sha256: sha256(again) },
      { "if-match": `W/"other", ${String(res.headers.etag)}` },
    );
    assert.equal(next.statusCode, 200);
    assert.equal(db.getProject("shop")!.schemaJson, JSON.stringify(again));

    assert.equal((await patch({ change: CHANGE, sha256: sha256(EDITED) }, { "if-match": etag })).statusCode, 409);
  });
});

test("PATCH needs an editor session and the same origin", async () => {
  const payload = { change: CHANGE, sha256: sha256(EDITED) };
  for (const projectReadAccess of ["private", "public"] as const) {
    await withShop({ projectReadAccess }, async ({ app, db, cookie, patch }) => {
      const refused = [
        [401, { cookie: undefined }],
        [401, { cookie: "erd-editor-session=made-up" }],
        [403, { origin: "https://elsewhere.example" }],
        [403, { origin: undefined }],
      ] as const;
      for (const [status, headers] of refused) {
        assert.equal((await patch(payload, headers)).statusCode, status, JSON.stringify(headers));
      }
      const logout = await app.inject({ method: "POST", url: "/api/auth/editor/logout", headers: { ...HEADERS, cookie } });
      assert.equal(logout.statusCode, 200);
      assert.equal((await patch(payload)).statusCode, 401);
      assert.equal(db.getProject("shop")!.schemaJson, JSON.stringify(STORED));
    });
  }

  await withShop({ editorSessionTtlMs: 1 }, async ({ db, patch }) => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal((await patch(payload)).statusCode, 401);
    assert.equal(db.getProject("shop")!.schemaJson, JSON.stringify(STORED));
  });
});

test("PATCH answers a conflict as PUT does", async () => {
  await withShop({}, async ({ app, db, etag, cookie, patch }) => {
    const put = (name: string) => app.inject({
      method: "PUT",
      url: `/api/projects/${name}`,
      headers: { ...HEADERS, cookie, "if-match": etag },
      payload: { schema: { ...STORED, name } },
    });
    const payload = { change: CHANGE, sha256: sha256(EDITED) };

    assert.equal((await put("shop")).statusCode, 200); // by another editor
    const changed = [await patch(payload), await put("shop")];
    const missing = [await patch(payload, {}, "gone"), await put("gone")];
    for (const [byPatch, byPut] of [changed, missing]) {
      assert.equal(byPatch!.statusCode, 409);
      assert.equal(byPut!.statusCode, 409);
      assert.deepEqual(byPatch!.json(), byPut!.json());
    }
    assert.equal(db.getProject("shop")!.schemaJson, JSON.stringify(STORED));

    // Two at the same moment: only one of them can build on the stored version.
    const current = `"${db.getProjectMeta("shop")!.updatedAt}:2"`;
    const together = await Promise.all([1, 2].map(() => patch(payload, { "if-match": current })));
    assert.deepEqual(together.map((res) => res.statusCode).sort(), [200, 409]);
    assert.equal(db.getProjectMeta("shop")!.version, 3);

    // Deleted and created again under the same name.
    db.deleteProject("shop");
    await new Promise((resolve) => setTimeout(resolve, 2));
    db.upsertProject("shop", JSON.stringify(STORED));
    assert.equal((await patch(payload)).statusCode, 409);
  });
});

test("PATCH stores nothing unless the result is the project that the client has", async () => {
  const sum = sha256(EDITED);
  const lists = (entities: unknown, relations: unknown = [[1, 1]]) => ({ change: { ...CHANGE, entities, relations }, sha256: sum });
  const cases: [status: number, payload: unknown, headers?: Record<string, string | undefined>, name?: string][] = [
    [400, null],
    [400, []],
    [400, { change: CHANGE }],
    [400, { change: { ...CHANGE, version: 2 }, sha256: sum }],
    [400, { change: { ...CHANGE, name: "other" }, sha256: sum }],
    [400, { change: { ...CHANGE, viewport: null }, sha256: sum }],
    [400, { change: CHANGE, sha256: sum }, {}, "sh/op"],
    [400, { change: CHANGE, sha256: sum }, { "if-match": '"open' }],
    [409, { change: CHANGE, sha256: sum }, { "if-match": '"*"' }],
    [428, { change: CHANGE, sha256: sum }, { "if-match": undefined }],
    [428, { change: CHANGE, sha256: sum }, { "if-match": "*" }],
    [422, { sha256: sum }],
    [422, { change: [], sha256: sum }],
    [422, { change: CHANGE, sha256: sha256(STORED) }],
    [422, { change: CHANGE, sha256: "" }],
    [422, lists(undefined)],
    [422, lists({})],
    [422, lists(CHANGE.entities, null)],
    [422, lists(CHANGE.entities, [[2, 1]])],
    [422, lists([1])],
    [422, lists([null])],
    [422, lists([[]])],
    [422, lists([["2", 1]])],
    [422, lists([[-1, 2]])],
    [422, lists([[0.5, 1]])],
    [422, lists([[0, 4]])],
    [422, lists([[0, Number.MAX_SAFE_INTEGER]])],
    [422, lists([{ ...table("b"), columns: 3 }])],
  ];
  await withShop({}, async ({ db, etag, patch }) => {
    for (const [status, payload, headers, name] of cases) {
      const res = await patch(payload, headers, name);
      assert.equal(res.statusCode, status, JSON.stringify([payload, headers, name]));
      assert.equal(res.json().ok ?? false, false);
    }
    assert.equal(`"${db.getProjectMeta("shop")!.updatedAt}:1"`, etag);

    // Changed outside the app, without a new version.
    const stored = db.getProject.bind(db);
    for (const schemaJson of ["{", "null", '{"entities":{}}', JSON.stringify({ ...STORED, entities: STORED.entities.slice(1) })]) {
      db.getProject = (name) => ({ ...stored(name)!, schemaJson });
      assert.equal((await patch({ change: CHANGE, sha256: sum })).statusCode, 422, schemaJson);
    }
    db.getProject = stored;
    assert.equal(stored("shop")!.schemaJson, JSON.stringify(STORED));
    assert.equal((await patch({ change: CHANGE, sha256: sum })).statusCode, 200);
  });
});

test("PATCH uses each stored table once, so that a small request cannot ask for a huge project", async () => {
  await withShop({}, async ({ patch }) => {
    const [a, b, c] = STORED.entities;
    const withColumnsOfB = { ...table("d"), columns: b!.columns };
    const cases = [
      { steps: [[0, 3], [0, 3]], entities: [a, b, c, a, b, c] },
      { steps: [[1, 1], { ...withColumnsOfB, columns: 1 }], entities: [b, withColumnsOfB] },
      { steps: Array(2).fill({ ...withColumnsOfB, columns: 1 }), entities: [withColumnsOfB, withColumnsOfB] },
    ];
    for (const { steps, entities } of cases) {
      // The checksum fits, so nothing else refuses it.
      const payload = { change: { ...CHANGE, entities: steps }, sha256: sha256({ ...EDITED, entities }) };
      assert.equal((await patch(payload)).statusCode, 422, JSON.stringify(steps));
    }
  });
});

test("PATCH limits the size of the whole project, not only of the change", async () => {
  await withShop({}, async ({ app, db, cookie }) => {
    const large = { ...STORED, name: "large", entities: [table("a", { comment: "x".repeat(15_990_000) })] };
    const saved = db.upsertProject("large", JSON.stringify(large));
    const edited = { ...large, entities: [...large.entities, table("b", { comment: "y".repeat(10_000) })] };
    const res = await app.inject({
      method: "PATCH",
      url: "/api/projects/large",
      headers: { ...HEADERS, cookie, "if-match": `"${saved.ok ? saved.updatedAt : ""}:1"` },
      payload: { change: { ...edited, entities: [[0, 1], edited.entities[1]], relations: [[0, 2]] }, sha256: sha256(edited) },
    });
    assert.equal(res.statusCode, 413);
    assert.equal(res.json().error, "schema too large");
    assert.equal(db.getProjectMeta("large")!.version, 1);
  });
});
