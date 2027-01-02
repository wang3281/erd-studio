import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import {
  createColumn,
  createEntity,
  createRelation,
  createSchema,
} from "../../client/src/core/model/factory.ts";
import {
  createDraftKey,
  deleteBrowserDraft,
  isBrowserDraftStorageAvailable,
  loadBrowserDrafts,
  saveBrowserDraft,
  setDraftStorageFactory,
} from "../../client/src/core/storage/draft.ts";
import {
  deleteProject,
  exportToJSON,
  importFromJSON,
  listProjects,
  loadProject,
  saveProject,
} from "../../client/src/core/storage/index.ts";
import { createMemoryIDBFactory } from "../helpers/dom-mock.mjs";
import { createClientFetchAdapter } from "../helpers/mock-http.mjs";

async function startMockProjectsApi({ stripEtag = false, overrideReturnedName = null } = {}) {
  const store = new Map();
  const requests = [];

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    await new Promise((r) => req.on("end", r));
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const parsed = rawBody ? JSON.parse(rawBody) : null;
    requests.push({ method: req.method, url: req.url, headers: { ...req.headers }, body: parsed });

    const u = new URL(req.url, "http://127.0.0.1");
    if (req.method === "GET" && u.pathname === "/api/projects") {
      const projects = [...store.entries()].map(([name, rec]) => ({
        name,
        updatedAt: rec.updatedAt,
        version: rec.version,
      }));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ projects }));
      return;
    }

    const match = u.pathname.match(/^\/api\/projects\/(.+)$/);
    if (!match) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
      return;
    }
    const name = decodeURIComponent(match[1]);

    if (req.method === "GET") {
      const rec = store.get(name);
      if (!rec) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      const headers = { "Content-Type": "application/json" };
      if (!stripEtag) headers.ETag = `"${rec.updatedAt}:${rec.version}"`;
      const schemaToReturn = overrideReturnedName ? { ...rec.schema, name: overrideReturnedName } : rec.schema;
      res.writeHead(200, headers);
      res.end(JSON.stringify({ schema: schemaToReturn, updatedAt: rec.updatedAt, version: rec.version }));
      return;
    }

    if (req.method === "PUT") {
      const existing = store.get(name);
      const ifNoneMatch = req.headers["if-none-match"];
      const ifMatch = req.headers["if-match"];

      if (ifNoneMatch === "*" && existing) {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "conflict", currentUpdatedAt: existing.updatedAt, currentVersion: existing.version }));
        return;
      }
      if (ifMatch) {
        const expected = existing ? `"${existing.updatedAt}:${existing.version}"` : null;
        if (!existing || (ifMatch !== "*" && ifMatch !== expected)) {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "conflict", currentUpdatedAt: existing?.updatedAt ?? null }));
          return;
        }
      }

      const nextVersion = existing ? existing.version + 1 : 1;
      const updatedAt = new Date(Date.now() + nextVersion * 1000).toISOString();
      store.set(name, { schema: parsed.schema, updatedAt, version: nextVersion });
      const headers = { "Content-Type": "application/json" };
      if (!stripEtag) headers.ETag = `"${updatedAt}:${nextVersion}"`;
      res.writeHead(200, headers);
      res.end(JSON.stringify({ ok: true, updatedAt, version: nextVersion }));
      return;
    }

    if (req.method === "DELETE") {
      const existing = store.get(name);
      if (!existing) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      const ifMatch = req.headers["if-match"];
      const expected = `"${existing.updatedAt}:${existing.version}"`;
      if (!ifMatch || ifMatch === "*") {
        res.writeHead(428, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "precondition required" }));
        return;
      }
      if (ifMatch !== expected) {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "conflict", currentUpdatedAt: existing.updatedAt }));
        return;
      }
      store.delete(name);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    }
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    store,
    requests,
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
  };
}

test("T1-F15-01: exportToJSON -> importFromJSON round-trips full schema cleanly", () => {
  const schema = createSchema({ name: "full-rt" });
  const c1 = createColumn({ name: "id", type: "BIGINT", isPrimaryKey: true, isAutoIncrement: true, nullable: false });
  const c2 = createColumn({ name: "code", type: "VARCHAR(32)", isUnique: true, defaultValue: "'A'", comment: "Code" });
  const c3 = createColumn({ name: "user_id", type: "BIGINT", isForeignKey: true, nullable: false });
  const e1 = createEntity({ name: "users", comment: "Users", headerColor: "#2563EB", status: "new", columns: [c1, c2] });
  const e2 = createEntity({ name: "orders", columns: [c3] });
  schema.entities.push(e1, e2);
  schema.relations.push(
    createRelation({
      sourceEntityId: e2.id,
      sourceColumnId: c3.id,
      targetEntityId: e1.id,
      targetColumnId: c1.id,
      cardinality: "N:1",
      source: "ddl",
      name: "fk_orders_user",
    }),
  );

  const json = exportToJSON(schema);
  const { schema: imported, error } = importFromJSON(json);
  assert.equal(error, null);
  assert.equal(imported.name, "full-rt");
  assert.equal(imported.entities.length, 2);
  assert.equal(imported.entities[0].headerColor, "#2563EB");
  assert.equal(imported.entities[0].status, "new");
  assert.equal(imported.entities[0].columns[0].isAutoIncrement, true);
  assert.equal(imported.entities[0].columns[1].isUnique, true);
  assert.equal(imported.relations.length, 1);
  assert.equal(imported.relations[0].name, "fk_orders_user");
});

test("T1-F15-02: importFromJSON preserves valid styling/booleans and drops dangling relations", () => {
  const schema = createSchema({ name: "prune-dangling" });
  const c1 = createColumn({ name: "id", type: "INT", isPrimaryKey: true, nullable: false });
  const e1 = createEntity({ name: "t1", headerColor: "#10B981", status: "modified", columns: [c1] });
  schema.entities.push(e1);
  schema.relations.push(
    createRelation({
      sourceEntityId: e1.id,
      sourceColumnId: c1.id,
      targetEntityId: "missing-ent",
      targetColumnId: "missing-col",
      cardinality: "1:N",
    }),
  );

  const { schema: imported, error } = importFromJSON(JSON.stringify(schema));
  assert.equal(error, null);
  assert.equal(imported.entities[0].headerColor, "#10B981");
  assert.equal(imported.entities[0].status, "modified");
  assert.equal(imported.relations.length, 0, "Dangling relations must be dropped during import");
});

test("T1-F15-03: saveProject -> loadProject -> listProjects -> deleteProject CRUD lifecycle works with ETag matching", async () => {
  const api = await startMockProjectsApi();
  const adapter = createClientFetchAdapter(api.url);
  const restoreFetch = adapter.install();
  try {
    const projectName = `t1-f15-crud-${Date.now()}`;
    const schema = createSchema({ name: projectName });
    schema.entities.push(createEntity({ name: "users" }));

    await saveProject(schema);
    const list = await listProjects();
    assert.ok(list.some((p) => p.name === projectName));

    const loaded = await loadProject(projectName);
    assert.ok(loaded);
    assert.equal(loaded.entities[0].name, "users");

    loaded.entities.push(createEntity({ name: "orders" }));
    await saveProject(loaded);
    assert.equal(api.store.get(projectName).version, 2);

    await deleteProject((await listProjects()).find((p) => p.name === projectName));
    assert.equal(await loadProject(projectName), null);
  } finally {
    restoreFetch();
    await api.close();
  }
});

test("T1-F15-04: loadProject and saveProject preserve updatedAt:version validator when proxy strips ETag header", async () => {
  const api = await startMockProjectsApi({ stripEtag: true });
  const adapter = createClientFetchAdapter(api.url);
  const restoreFetch = adapter.install();
  try {
    const projectName = `t1-f15-noetag-${Date.now()}`;
    const schema = createSchema({ name: projectName });
    schema.entities.push(createEntity({ name: "v1_entity" }));

    // Save v1 (no ETag header returned — client must fall back to `${updatedAt}:${version}`)
    await saveProject(schema);
    const loaded = await loadProject(projectName);
    assert.ok(loaded);

    // Consecutive saves must send If-Match: "<updatedAt>:<version>" and succeed without 409!
    loaded.entities.push(createEntity({ name: "v2_entity" }));
    await saveProject(loaded);
    assert.equal(api.store.get(projectName).version, 2);

    loaded.entities.push(createEntity({ name: "v3_entity" }));
    await saveProject(loaded);
    assert.equal(api.store.get(projectName).version, 3);
  } finally {
    restoreFetch();
    await api.close();
  }
});

test("T1-F15-05: loadProject(requestedName) caches validator under requestedName even if returned schema.name differs", async () => {
  const requestedName = `t1-f15-alias-${Date.now()}`;
  const api = await startMockProjectsApi({ overrideReturnedName: "Legacy Display Name" });
  api.store.set(requestedName, {
    schema: createSchema({ name: "Legacy Display Name" }),
    updatedAt: "2026-01-01T00:00:00.000Z",
    version: 4,
  });

  const adapter = createClientFetchAdapter(api.url);
  const restoreFetch = adapter.install();
  try {
    const loaded = await loadProject(requestedName);
    assert.ok(loaded);

    // Saving back under requestedName must send the loaded If-Match validator instead of If-None-Match: *
    await saveProject({ ...loaded, name: requestedName });
    const putReq = api.requests.find((r) => r.method === "PUT");
    assert.equal(putReq.headers["if-match"], '"2026-01-01T00:00:00.000Z:4"');
  } finally {
    restoreFetch();
    await api.close();
  }
});

test("T1-F15-06: browser draft save -> load -> delete round-trip persists and clears cleanly", async () => {
  setDraftStorageFactory(createMemoryIDBFactory());
  try {
    assert.equal(await isBrowserDraftStorageAvailable(), true);
    const schema = createSchema({ name: "draft-proj" });
    schema.entities.push(createEntity({ name: "draft_table" }));

    const key = createDraftKey();
    const saved = await saveBrowserDraft(key, schema, {
      fromServerProject: true,
      now: new Date("2026-06-01T12:00:00.000Z"),
    });
    assert.equal(saved, true);

    const [loaded, ...others] = await loadBrowserDrafts();
    assert.ok(loaded);
    assert.equal(others.length, 0);
    assert.equal(loaded.key, key);
    assert.equal(loaded.schema.name, "draft-proj");
    assert.equal(loaded.schema.entities[0].name, "draft_table");
    assert.equal(loaded.fromServerProject, true);
    assert.equal(loaded.savedAt, "2026-06-01T12:00:00.000Z");

    assert.equal(await deleteBrowserDraft(key), true);
    assert.deepEqual(await loadBrowserDrafts(), []);
  } finally {
    setDraftStorageFactory(undefined);
  }
});
