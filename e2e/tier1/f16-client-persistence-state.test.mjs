import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { createEntity, createSchema } from "../../client/src/core/model/factory.ts";
import { saveProject } from "../../client/src/core/storage/index.ts";
import { withHistory } from "../../client/src/state/history.ts";
import { createInitialState, reducer } from "../../client/src/state/reducer.ts";
import { installMockCanvasEnv } from "../helpers/dom-mock.mjs";
import { createClientFetchAdapter } from "../helpers/mock-http.mjs";

test("T1-F16-01: saveProject(newSchema, { createOnly: true }) sends If-None-Match: * and creates new project", async () => {
  const seenHeaders = [];
  const server = http.createServer(async (req, res) => {
    req.resume();
    await new Promise((r) => req.on("end", r));
    seenHeaders.push({ method: req.method, headers: { ...req.headers } });
    const updatedAt = "2026-06-01T00:00:00.000Z";
    res.writeHead(200, {
      "Content-Type": "application/json",
      ETag: `"${updatedAt}:1"`,
    });
    res.end(JSON.stringify({ ok: true, updatedAt, version: 1 }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const adapter = createClientFetchAdapter(`http://127.0.0.1:${port}`);
  const restoreFetch = adapter.install();

  try {
    const schema = createSchema({ name: `t1-f16-new-${Date.now()}` });
    await saveProject(schema, { createOnly: true });
    assert.equal(seenHeaders.length, 1);
    assert.equal(seenHeaders[0].headers["if-none-match"], "*");
  } finally {
    restoreFetch();
    await new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); });
  }
});

test("T1-F16-02: LOAD_SCHEMA marks hasPersistedProject=true, dirty=false, saveState='saved' and clears history", () => {
  const dom = installMockCanvasEnv();
  try {
    const r = withHistory(reducer);
    let state = createInitialState();
    state = r(state, { type: "ADD_ENTITY", entity: createEntity({ name: "temp" }) });
    assert.equal(state.history.length, 1);

    const loaded = createSchema({ name: "server-proj" });
    loaded.entities.push(createEntity({ name: "accounts" }));
    state = r(state, { type: "LOAD_SCHEMA", schema: loaded });

    assert.equal(state.persistence.hasPersistedProject, true);
    assert.equal(state.persistence.dirty, false);
    assert.equal(state.persistence.saveState, "saved");
    assert.equal(state.history.length, 0);
    assert.equal(state.future.length, 0);
  } finally {
    dom.restore();
  }
});

test("T1-F16-03: LOAD_SCHEMA followed by IMPORT_SCHEMA resets hasPersistedProject=false, dirty=true, saveState='idle'", () => {
  const dom = installMockCanvasEnv();
  try {
    let state = createInitialState();
    state = reducer(state, { type: "LOAD_SCHEMA", schema: createSchema({ name: "existing-server-proj" }) });
    assert.equal(state.persistence.hasPersistedProject, true);

    const imported = createSchema({ name: "Imported" });
    imported.entities.push(createEntity({ name: "new_tbl" }));
    state = reducer(state, { type: "IMPORT_SCHEMA", schema: imported });

    assert.equal(
      state.persistence.hasPersistedProject,
      false,
      "BUG-02: IMPORT_SCHEMA must reset hasPersistedProject to false so plain Save cannot overwrite prior project",
    );
    assert.equal(state.persistence.dirty, true);
    assert.equal(state.persistence.saveState, "idle");
  } finally {
    dom.restore();
  }
});

test("T1-F16-04: withHistory(reducer) UNDO after MARK_SAVED sets dirty=true and saveState='idle'", () => {
  const dom = installMockCanvasEnv();
  try {
    const r = withHistory(reducer);
    let state = createInitialState();
    state = r(state, { type: "ADD_ENTITY", entity: createEntity({ name: "e1" }) });
    state = r(state, { type: "MARK_SAVED", savedSchema: state.schema });
    assert.equal(state.persistence.dirty, false);
    assert.equal(state.persistence.saveState, "saved");

    state = r(state, { type: "UNDO" });
    assert.equal(state.schema.entities.length, 0);
    assert.equal(state.persistence.dirty, true, "BUG-03: UNDO must mark schema dirty");
    assert.equal(state.persistence.saveState, "idle", "BUG-03: UNDO must reset saveState to idle");
  } finally {
    dom.restore();
  }
});

test("T1-F16-05: withHistory(reducer) REDO after MARK_SAVED sets dirty=true and saveState='idle'", () => {
  const dom = installMockCanvasEnv();
  try {
    const r = withHistory(reducer);
    let state = createInitialState();
    state = r(state, { type: "ADD_ENTITY", entity: createEntity({ name: "e1" }) });
    state = r(state, { type: "UNDO" });
    state = r(state, { type: "MARK_SAVED", savedSchema: state.schema });
    assert.equal(state.persistence.dirty, false);

    state = r(state, { type: "REDO" });
    assert.equal(state.schema.entities.length, 1);
    assert.equal(state.persistence.dirty, true, "BUG-03: REDO must mark schema dirty");
    assert.equal(state.persistence.saveState, "idle", "BUG-03: REDO must reset saveState to idle");
  } finally {
    dom.restore();
  }
});

test("T1-F16-06: MARK_SAVED with matching savedSchema transitions cleanly to saved state", () => {
  const dom = installMockCanvasEnv();
  try {
    let s1 = createInitialState();
    s1 = reducer(s1, { type: "ADD_ENTITY", entity: createEntity({ name: "e1" }) });
    const afterMatching = reducer(s1, { type: "MARK_SAVED", savedSchema: s1.schema });
    assert.equal(afterMatching.persistence.dirty, false);
    assert.equal(afterMatching.persistence.hasPersistedProject, true);
    assert.equal(afterMatching.persistence.saveState, "saved");
  } finally {
    dom.restore();
  }
});
