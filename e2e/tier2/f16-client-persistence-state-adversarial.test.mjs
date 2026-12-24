import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { createEntity, createSchema } from "../../client/src/core/model/factory.ts";
import {
  listProjects,
  loadProject,
  saveProject,
  StorageConflictError,
} from "../../client/src/core/storage/index.ts";
import { withHistory } from "../../client/src/state/history.ts";
import { createInitialState, reducer } from "../../client/src/state/reducer.ts";
import { startBrowserApp } from "../helpers/browser-harness.mjs";
import { installMockCanvasEnv } from "../helpers/dom-mock.mjs";
import { createClientFetchAdapter } from "../helpers/mock-http.mjs";

async function startConflictCheckingApi(initialProjects) {
  const store = new Map(Object.entries(initialProjects));
  const requests = [];

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    await new Promise((r) => req.on("end", r));
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null;
    requests.push({ method: req.method, url: req.url, headers: { ...req.headers }, body });

    const u = new URL(req.url, "http://127.0.0.1");
    if (req.method === "GET" && u.pathname === "/api/projects") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          projects: [...store.entries()].map(([name, rec]) => ({
            name,
            updatedAt: rec.updatedAt,
            version: rec.version,
          })),
        }),
      );
      return;
    }

    const name = decodeURIComponent(u.pathname.replace(/^\/api\/projects\//, ""));
    const existing = store.get(name);
    if (req.method === "GET") {
      if (!existing) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      res.writeHead(200, {
        "Content-Type": "application/json",
        ETag: `"${existing.updatedAt}:${existing.version}"`,
      });
      res.end(JSON.stringify({ schema: existing.schema, updatedAt: existing.updatedAt, version: existing.version }));
      return;
    }

    if (req.method === "PUT") {
      if (req.headers["if-none-match"] === "*" && existing) {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "conflict", currentUpdatedAt: existing.updatedAt }));
        return;
      }
      if (req.headers["if-match"] && (!existing || req.headers["if-match"] !== `"${existing.updatedAt}:${existing.version}"`)) {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "conflict", currentUpdatedAt: existing?.updatedAt ?? null }));
        return;
      }
      const version = existing ? existing.version + 1 : 1;
      const updatedAt = new Date(Date.now() + version * 1000).toISOString();
      store.set(name, { schema: body.schema, updatedAt, version });
      res.writeHead(200, { "Content-Type": "application/json", ETag: `"${updatedAt}:${version}"` });
      res.end(JSON.stringify({ ok: true, updatedAt, version }));
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    store,
    requests,
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
  };
}

test("T2-F16-01 (BUG-01): listProjects() then saveProject() on unloaded existing project sends If-None-Match: * and rejects with StorageConflictError", async () => {
  const projName = `prod-erd-unloaded-${Date.now()}`;
  const original = createSchema({ name: projName });
  original.entities.push(createEntity({ name: "critical_prod_table" }));

  const api = await startConflictCheckingApi({
    [projName]: { schema: original, updatedAt: "2026-01-01T00:00:00.000Z", version: 3 },
  });
  const adapter = createClientFetchAdapter(api.url);
  const restoreFetch = adapter.install();

  try {
    const listed = await listProjects();
    assert.ok(listed.some((p) => p.name === projName));

    // Never called loadProject(projName) — attempting to save a new schema with the same name must NOT overwrite!
    const replacement = createSchema({ name: projName });
    replacement.entities.push(createEntity({ name: "accidental_overwrite" }));

    await assert.rejects(() => saveProject(replacement), StorageConflictError);

    const putReq = api.requests.find((r) => r.method === "PUT");
    assert.equal(putReq.headers["if-none-match"], "*", "Unloaded existing project must send If-None-Match: *");
    assert.equal(
      api.store.get(projName).schema.entities[0].name,
      "critical_prod_table",
      "Server project must remain untouched after conflict",
    );
  } finally {
    restoreFetch();
    await api.close();
  }
});

test("T2-F16-02 (BUG-01): saveProject(schema, { createOnly: true }) sends If-None-Match: * even AFTER loadProject()", async () => {
  const projName = `prod-erd-loaded-${Date.now()}`;
  const original = createSchema({ name: projName });
  original.entities.push(createEntity({ name: "existing_table" }));

  const api = await startConflictCheckingApi({
    [projName]: { schema: original, updatedAt: "2026-01-01T00:00:00.000Z", version: 2 },
  });
  const adapter = createClientFetchAdapter(api.url);
  const restoreFetch = adapter.install();

  try {
    const loaded = await loadProject(projName);
    assert.ok(loaded);

    await assert.rejects(
      () => saveProject(loaded, { createOnly: true }),
      StorageConflictError,
      "createOnly: true must reject with StorageConflictError even when project was loaded in session",
    );
    const putReq = api.requests.find((r) => r.method === "PUT");
    assert.equal(putReq.headers["if-none-match"], "*");
  } finally {
    restoreFetch();
    await api.close();
  }
});

test("T2-F16-03 (BUG-02): LOAD_SCHEMA followed by IMPORT_SCHEMA clears hasPersistedProject to prevent silent overwrite", () => {
  const dom = installMockCanvasEnv();
  try {
    let state = createInitialState();
    state = reducer(state, { type: "LOAD_SCHEMA", schema: createSchema({ name: "server-proj" }) });
    assert.equal(state.persistence.hasPersistedProject, true);

    const imported = createSchema({ name: "Imported" });
    imported.entities.push(createEntity({ name: "imported_tbl" }));
    state = reducer(state, { type: "IMPORT_SCHEMA", schema: imported });

    assert.equal(state.persistence.hasPersistedProject, false);
    assert.equal(state.persistence.dirty, true);
    assert.equal(state.persistence.saveState, "idle");
  } finally {
    dom.restore();
  }
});

test("T2-F16-04 (BUG-03): empty UNDO/REDO stays clean while real UNDO/REDO after save marks dirty=true and saveState='idle'", () => {
  const dom = installMockCanvasEnv();
  try {
    const r = withHistory(reducer);
    let state = createInitialState();
    state = r(state, { type: "LOAD_SCHEMA", schema: createSchema({ name: "clean-proj" }) });
    assert.equal(state.persistence.dirty, false);
    assert.equal(state.persistence.saveState, "saved");

    // Empty history UNDO/REDO must be no-op and NOT flip dirty to true
    state = r(state, { type: "UNDO" });
    assert.equal(state.persistence.dirty, false);
    assert.equal(state.persistence.saveState, "saved");
    state = r(state, { type: "REDO" });
    assert.equal(state.persistence.dirty, false);
    assert.equal(state.persistence.saveState, "saved");

    // Real edit -> save -> UNDO -> dirty: true, saveState: idle
    state = r(state, { type: "ADD_ENTITY", entity: createEntity({ name: "e1" }) });
    state = r(state, { type: "MARK_SAVED", savedSchema: state.schema });
    assert.equal(state.persistence.dirty, false);

    state = r(state, { type: "UNDO" });
    assert.equal(state.persistence.dirty, true);
    assert.equal(state.persistence.saveState, "idle");

    state = r(state, { type: "MARK_SAVED", savedSchema: state.schema });
    assert.equal(state.persistence.dirty, false);

    state = r(state, { type: "REDO" });
    assert.equal(state.persistence.dirty, true);
    assert.equal(state.persistence.saveState, "idle");
  } finally {
    dom.restore();
  }
});

test("T2-F16-05 (BUG-04): stale MARK_SAVED after concurrent edit keeps dirty=true and saveState='idle'", () => {
  const dom = installMockCanvasEnv();
  try {
    let s1 = createInitialState();
    s1 = reducer(s1, { type: "ADD_ENTITY", entity: createEntity({ name: "e1" }) });
    const snapshotSaved = s1.schema;

    // Concurrent edit occurs while save of snapshotSaved is in flight
    const s2 = reducer(s1, { type: "ADD_ENTITY", entity: createEntity({ name: "e2_concurrent" }) });
    const s3 = reducer(s2, { type: "MARK_SAVED", savedSchema: snapshotSaved });

    assert.equal(s3.persistence.dirty, true, "BUG-04: concurrent edit must keep dirty=true");
    assert.equal(s3.persistence.saveState, "idle", "BUG-04: concurrent edit must leave saveState='idle' (not 'saved')");
    assert.equal(s3.persistence.hasPersistedProject, true);
  } finally {
    dom.restore();
  }
});

test("T2-F16-06 (BUG-04 Headless Chrome UI): overlapping saves deduplicate and concurrent edit preserves dirty state & IndexedDB draft", async () => {
  const app = await startBrowserApp();
  try {
    await app.gotoApp();
    await app.unlockEditor();

    const toolbarAddEntity = app.page.locator(".toolbar").getByRole("button", { name: "Add Entity" });

    // Create initial persisted project via Save As
    await toolbarAddEntity.click();
    await app.page.getByRole("button", { name: "Save As" }).click();
    await app.page.locator('input[placeholder="Untitled"]').fill("inflight-e2e");
    await app.page.getByRole("button", { name: "Save Copy" }).click();
    await app.page.locator(".statusbar").filter({ hasText: "Saved" }).waitFor({ timeout: 5_000 });

    // Delay PUT /api/projects/inflight-e2e by 450ms and count PUT requests
    let putCount = 0;
    let releasePut;
    const putStarted = new Promise((resolve) => {
      app.setApiHook(async ({ req, pathname }) => {
        if (req.method === "PUT" && pathname === "/api/projects/inflight-e2e") {
          putCount++;
          resolve();
          await new Promise((r) => {
            releasePut = r;
          });
        }
        return false; // forward to real server after delay
      });
    });

    // Make edit #1 (2nd entity)
    await toolbarAddEntity.click();
    await app.page.locator(".statusbar").filter({ hasText: "Unsaved changes" }).waitFor({ timeout: 3_000 });

    // Trigger Save twice rapidly while in-flight
    await app.page.keyboard.press("Control+s");
    await putStarted;
    await app.page.keyboard.press("Control+s");

    // Make concurrent edit #2 (3rd entity) while PUT is still in flight
    await toolbarAddEntity.click();
    await app.page.waitForTimeout(80);
    assert.equal(putCount, 1, `Expected inFlightSaveRef to deduplicate overlapping saves, saw ${putCount} PUTs`);

    // Release in-flight PUT
    releasePut();
    await app.page.waitForTimeout(1_400); // allow PUT response + 1000ms browser draft debounce

    const statusText = await app.page.locator(".statusbar").textContent();
    assert.match(
      statusText ?? "",
      /Unsaved changes/,
      `Concurrent edit during in-flight save must keep statusbar dirty ("Unsaved changes"), got: "${statusText}"`,
    );

    // Inspect IndexedDB directly in browser to confirm draft was NOT prematurely wiped!
    const storedDrafts = await app.page.evaluate(() => {
      return new Promise((resolve, reject) => {
        const req = indexedDB.open("erd-studio", 1);
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction("drafts", "readonly");
          const getReq = tx.objectStore("drafts").getAll();
          tx.oncomplete = () => resolve(getReq.result);
          tx.onerror = () => reject(tx.error);
        };
      });
    });

    assert.equal(storedDrafts.length, 1, "IndexedDB browser draft must remain populated after concurrent edit during save");
    const parsedDraft = JSON.parse(storedDrafts[0].schemaJSON);
    assert.equal(parsedDraft.entities.length, 3, "Preserved IndexedDB draft must include the 3rd concurrent entity");
    assert.deepEqual(app.pageErrors, []);
  } finally {
    await app.close();
  }
});
