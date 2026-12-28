import assert from "node:assert/strict";
import { test } from "node:test";
import { login, logoutEditorSession } from "../../client/src/core/auth/index.ts";
import { createColumn, createEntity, createRelation, createSchema } from "../../client/src/core/model/factory.ts";
import {
  loadProject,
  saveProject,
  StorageAuthError,
  StorageConflictError,
} from "../../client/src/core/storage/index.ts";
import { withHistory } from "../../client/src/state/history.ts";
import { createInitialState, reducer } from "../../client/src/state/reducer.ts";
import { installMockCanvasEnv } from "../helpers/dom-mock.mjs";
import { createClientFetchAdapter } from "../helpers/mock-http.mjs";
import { startTestServer } from "../helpers/server-harness.mjs";

const TABLES = 30;

function createLargeSchema(name) {
  const entities = Array.from({ length: TABLES }, (_, i) => createEntity({
    name: `table_${i}`,
    columns: Array.from({ length: 30 }, (_, j) => createColumn({ name: `column_${j}`, type: "varchar(255)" })),
    position: { x: i * 10, y: 0 },
  }));
  return { ...createSchema({ name }), entities, relations: entities.slice(1).map((e, i) => relate(e, entities[i])) };
}

function relate(source, target) {
  return createRelation({
    sourceEntityId: source.id,
    sourceColumnId: source.columns[0].id,
    targetEntityId: target.id,
    targetColumnId: target.columns[0].id,
    cardinality: "N:1",
  });
}

/** The same sequence of numbers in every run. */
function createRandom(seed) {
  let state = seed;
  return (limit) => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return Math.floor((state / 2_147_483_648) * limit);
  };
}

async function withEditor(run) {
  const dom = installMockCanvasEnv();
  const srv = await startTestServer();
  const adapter = createClientFetchAdapter(srv.url);
  const restoreFetch = adapter.install();
  try {
    assert.equal((await login(srv.editPassword)).ok, true);
    await run({
      srv,
      adapter,
      methods: () => adapter.calls.map(({ method }) => method).filter((method) => method === "PUT" || method === "PATCH"),
      readStoredJson: async (name) => {
        const text = await (await fetch(`/api/projects/${name}`)).text();
        return text.slice('{"schema":'.length, text.lastIndexOf(',"updatedAt":'));
      },
    });
  } finally {
    restoreFetch();
    await srv.stop();
    dom.restore();
  }
}

test("T3-25 (F10+F15+F16): saving only what changed stores the same text as saving everything", async () => {
  await withEditor(async ({ methods, readStoredJson }) => {
    const random = createRandom(7);
    const reduce = withHistory(reducer);
    for (let round = 0; round < 4; round++) {
      const name = `partial-${round}`;
      await saveProject(createLargeSchema(name), { createOnly: true });
      let state = reduce(createInitialState(), { type: "LOAD_SCHEMA", schema: await loadProject(name) });
      const act = (action) => { state = reduce(state, action); };
      const anyTable = () => state.schema.entities[random(state.schema.entities.length)];
      const anyRelation = () => state.schema.relations[random(state.schema.relations.length)];
      const edits = [
        () => act({ type: "MOVE_ENTITY", entityId: anyTable().id, position: { x: random(9_000) / 7, y: -random(900) } }),
        () => act({ type: "DELETE_ENTITY", entityId: anyTable().id }),
        () => act({ type: "ADD_ENTITY", entity: createEntity({ name: "__proto__", comment: "주문 \u2028\ud800\"" }) }),
        () => act({ type: "UPDATE_ENTITY", entityId: anyTable().id, changes: { comment: random(2) ? "메모" : undefined } }),
        () => act({ type: "ADD_COLUMN", entityId: anyTable().id, column: createColumn({ name: "added", type: "int" }) }),
        () => act({ type: "DELETE_RELATION", relationId: anyRelation().id }),
        () => act({ type: "UPDATE_RELATION", relationId: anyRelation().id, changes: { cardinality: "1:1" } }),
        () => act({ type: "ADD_RELATION", relation: relate(state.schema.entities[0], state.schema.entities[1]) }),
        () => act({ type: "UNDO" }),
        () => act({ type: "UNDO" }),
        () => act({ type: "REDO" }),
        () => act({ type: "AUTO_LAYOUT" }),
        () => act({ type: "SET_VIEWPORT", viewport: { offsetX: random(99), offsetY: 0, zoom: 0.5 } }),
      ];
      for (let saves = 0; saves < 12; saves++) {
        for (let count = random(4); count >= 0; count--) edits[random(edits.length)]();
        const before = methods().length;
        await saveProject(state.schema);
        assert.deepEqual(methods().slice(before), ["PATCH"]);
        assert.equal(await readStoredJson(name), JSON.stringify(state.schema));
        act({ type: "MARK_SAVED", savedSchema: state.schema });
      }
    }
  });
});

test("T3-26 (F09+F10+F15): conflicts, logout and tables changed in place with a partial save", async () => {
  await withEditor(async ({ srv, methods, readStoredJson }) => {
    const name = "partial-conflict";
    await saveProject(createLargeSchema(name), { createOnly: true });
    const opened = await loadProject(name);
    const moved = { ...opened, entities: opened.entities.map((e, i) => (i === 3 ? { ...e, position: { x: 1, y: 2 } } : e)) };

    // Another editor saves first.
    const other = await srv.loginAs(srv.editPassword);
    const byOther = JSON.stringify({ ...opened, viewport: { x: 9, y: 9, zoom: 1 } });
    const put = await fetch(`${srv.url}/api/projects/${name}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Origin: srv.url, Cookie: other.cookieHeader },
      body: `{"schema":${byOther}}`,
    });
    assert.equal(put.status, 200);
    const start = methods().length;
    await assert.rejects(() => saveProject(moved), StorageConflictError);
    await assert.rejects(() => saveProject(moved), StorageConflictError);
    assert.equal(await readStoredJson(name), byOther);
    assert.deepEqual(methods().slice(start), ["PATCH", "PUT"]);

    // The app never does this. The checksum notices it, and the whole project is sent.
    const reopened = await loadProject(name);
    reopened.entities[5].columns[0].name = "changed in place";
    await saveProject(reopened);
    assert.deepEqual(methods().slice(start + 2), ["PATCH", "PUT"]);
    assert.equal(await readStoredJson(name), JSON.stringify(reopened));

    assert.equal(await logoutEditorSession(), true);
    await assert.rejects(() => saveProject({ ...reopened, viewport: { x: 1, y: 1, zoom: 1 } }), StorageAuthError);
    assert.deepEqual(methods().slice(start + 4), ["PATCH"]);
  });
});
