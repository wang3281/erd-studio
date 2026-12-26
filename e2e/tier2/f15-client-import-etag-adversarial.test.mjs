import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { render } from "../../client/src/canvas/renderer.ts";
import { exportToImage } from "../../client/src/core/export/image.ts";
import { generateDBML } from "../../client/src/core/generator/dbml.ts";
import { generateDDL } from "../../client/src/core/generator/ddl.ts";
import { generateMermaid } from "../../client/src/core/generator/mermaid.ts";
import { createColumn, createEntity, createSchema } from "../../client/src/core/model/factory.ts";
import {
  importFromJSON,
  loadProject,
  saveProject,
  StorageConflictError,
} from "../../client/src/core/storage/index.ts";
import { startBrowserApp } from "../helpers/browser-harness.mjs";
import { createMockCanvasContext, installMockCanvasEnv } from "../helpers/dom-mock.mjs";
import { createClientFetchAdapter } from "../helpers/mock-http.mjs";

test("T2-F15-01: importFromJSON and loadProject reject viewport: null and invalid viewports cleanly without TypeError", async () => {
  const badViewports = [null, "bad", [], { x: 0, y: 0, zoom: 0 }, { x: 0, y: 0, zoom: -1 }];
  for (const vp of badViewports) {
    const raw = JSON.stringify({ version: 1, name: "vp-bad", entities: [], relations: [], viewport: vp });
    const res = importFromJSON(raw);
    assert.ok(res.error, `Expected error for viewport=${JSON.stringify(vp)}`);
    assert.match(res.error, /viewport/i, `Expected viewport-specific error message, got "${res.error}"`);
    assert.doesNotMatch(res.error, /^Invalid JSON$/i, "Valid JSON with bad viewport must not report 'Invalid JSON'");
  }

  // Server returning viewport: null via loadProject must throw schema error, NOT uncaught TypeError
  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        schema: { version: 1, name: "null-vp", entities: [], relations: [], viewport: null },
        updatedAt: "2026-01-01T00:00:00.000Z",
        version: 1,
      }),
    );
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address();
  const adapter = createClientFetchAdapter(`http://127.0.0.1:${port}`);
  const restoreFetch = adapter.install();
  try {
    await assert.rejects(
      () => loadProject("null-vp"),
      (err) => {
        assert.ok(!(err instanceof TypeError), `loadProject must not leak TypeError: ${err}`);
        assert.match(err.message, /Invalid project schema|viewport/i);
        return true;
      },
    );
  } finally {
    restoreFetch();
    await new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); });
  }
});

test("T2-F15-02: importFromJSON sanitizes type-confused fields so downstream exporters, PNG export, and render never throw", async () => {
  const dom = installMockCanvasEnv();
  try {
    const hostile = {
      version: 1,
      name: "type-confused",
      entities: [
        {
          id: "e1",
          name: "users",
          comment: 12345,
          headerColor: 999,
          status: 777,
          position: { x: 80, y: 80 },
          width: 220,
          height: 100,
          columns: [
            {
              id: "c1",
              name: "id",
              type: "INT",
              nullable: "false",
              isPrimaryKey: 1,
              isForeignKey: "true",
              isUnique: "yes",
              isAutoIncrement: 42,
              defaultValue: ["array-default"],
              comment: { nested: true },
            },
          ],
        },
      ],
      relations: [
        {
          id: "r1",
          sourceEntityId: "e1",
          sourceColumnId: "c1",
          targetEntityId: "e1",
          targetColumnId: "c1",
          cardinality: "N:1",
          source: "manual",
          name: 99999,
        },
      ],
      viewport: { x: 0, y: 0, zoom: 1 },
    };

    const { schema, error } = importFromJSON(JSON.stringify(hostile));
    assert.equal(error, null);

    const ent = schema.entities[0];
    const col = ent.columns[0];
    assert.equal(ent.comment, undefined, "Non-string entity.comment must be stripped");
    assert.equal(col.comment, undefined, "Non-string column.comment must be stripped");
    assert.equal(col.defaultValue, undefined, "Non-string column.defaultValue must be stripped");
    assert.equal(typeof col.nullable, "boolean");
    assert.equal(typeof col.isPrimaryKey, "boolean");
    assert.equal(typeof col.isForeignKey, "boolean");
    assert.equal(schema.relations[0].name, undefined, "Non-string relation.name must be stripped");

    // Downstream pipeline must execute cleanly without TypeError
    assert.equal(typeof generateDDL(schema, { dialect: "postgresql" }), "string");
    assert.equal(typeof generateDDL(schema, { dialect: "mysql" }), "string");
    assert.equal(typeof generateDBML(schema), "string");
    assert.equal(typeof generateMermaid(schema), "string");
    assert.ok((await exportToImage(schema, "light")) instanceof Blob);
    const { ctx, metrics } = createMockCanvasContext();
    render(ctx, schema, { offsetX: 0, offsetY: 0, zoom: 1 }, { type: "none" }, 800, 600);
    assert.equal(metrics.saveCount, metrics.restoreCount);
  } finally {
    dom.restore();
  }
});

test("T2-F15-03: importFromJSON strips unknown extra properties on schema, entity, column, relation, and viewport", () => {
  const payload = {
    version: 1,
    name: "strip-extras",
    __extraRoot: "evil",
    admin: true,
    entities: [
      {
        id: "e1",
        name: "users",
        injectedEntityProp: "bad",
        position: { x: 10, y: 20, z: 999 },
        width: 220,
        height: 80,
        columns: [
          {
            id: "c1",
            name: "id",
            type: "INT",
            nullable: false,
            isPrimaryKey: true,
            isForeignKey: false,
            injectedColProp: "bad",
          },
        ],
      },
    ],
    relations: [
      {
        id: "r1",
        sourceEntityId: "e1",
        sourceColumnId: "c1",
        targetEntityId: "e1",
        targetColumnId: "c1",
        cardinality: "1:1",
        source: "manual",
        injectedRelProp: "bad",
      },
    ],
    viewport: { x: 0, y: 0, zoom: 1, injectedVpProp: "bad" },
  };

  const { schema, error } = importFromJSON(JSON.stringify(payload));
  assert.equal(error, null);
  assert.equal(Object.prototype.hasOwnProperty.call(schema, "__extraRoot"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(schema, "admin"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(schema.entities[0], "injectedEntityProp"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(schema.entities[0].position, "z"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(schema.entities[0].columns[0], "injectedColProp"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(schema.relations[0], "injectedRelProp"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(schema.viewport, "injectedVpProp"), false);
});

test("T2-F15-04: importFromJSON rejects or clamps extreme coordinates and dimensions safely", async () => {
  const dom = installMockCanvasEnv();
  try {
    const raw = JSON.stringify({
      version: 1,
      name: "extreme-coords",
      entities: [
        {
          id: "e1",
          name: "far_away",
          position: { x: 1e308, y: -1e308 },
          width: 1e12,
          height: 1e12,
          columns: [],
        },
      ],
      relations: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    });

    const res = importFromJSON(raw);
    if (!res.error) {
      const e = res.schema.entities[0];
      assert.ok(Math.abs(e.position.x) <= 1_000_000, `Extreme x coordinate was not clamped: ${e.position.x}`);
      assert.ok(Math.abs(e.position.y) <= 1_000_000, `Extreme y coordinate was not clamped: ${e.position.y}`);
      assert.ok(e.width <= 100_000, `Extreme width was not clamped: ${e.width}`);
      assert.ok(e.height <= 100_000, `Extreme height was not clamped: ${e.height}`);
      assert.ok((await exportToImage(res.schema, "light")) instanceof Blob);
    } else {
      assert.equal(typeof res.error, "string");
    }
  } finally {
    dom.restore();
  }
});

test("T2-F15-05: proxy-stripped ETag fallback updates validator to v2 and still surfaces 409 on third-party bump", async () => {
  let serverVersion = 1;
  let serverUpdatedAt = "2026-01-01T00:00:00.000Z";
  const projectName = `t2-f15-noetag-conf-${Date.now()}`;

  const srv = http.createServer(async (req, res) => {
    req.resume();
    await new Promise((r) => req.on("end", r));
    if (req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" }); // ETag intentionally stripped
      res.end(
        JSON.stringify({
          schema: createSchema({ name: projectName }),
          updatedAt: serverUpdatedAt,
          version: serverVersion,
        }),
      );
      return;
    }
    if (req.method === "PUT") {
      const expected = `"${serverUpdatedAt}:${serverVersion}"`;
      if (req.headers["if-match"] !== expected) {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "conflict", currentUpdatedAt: serverUpdatedAt }));
        return;
      }
      serverVersion += 1;
      serverUpdatedAt = `2026-01-01T00:00:0${serverVersion}.000Z`;
      res.writeHead(200, { "Content-Type": "application/json" }); // ETag intentionally stripped
      res.end(JSON.stringify({ ok: true, updatedAt: serverUpdatedAt, version: serverVersion }));
    }
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address();
  const adapter = createClientFetchAdapter(`http://127.0.0.1:${port}`);
  const restoreFetch = adapter.install();

  try {
    const loaded = await loadProject(projectName);
    assert.ok(loaded);

    // Save v2 succeeds via fallback validator
    await saveProject(loaded);
    assert.equal(serverVersion, 2);

    // Simulate external third-party edit bumping server to v3
    serverVersion = 3;
    serverUpdatedAt = "2026-01-01T00:00:09.000Z";

    // Client's next save sends v2 validator -> must throw StorageConflictError!
    await assert.rejects(() => saveProject(loaded), StorageConflictError);
  } finally {
    restoreFetch();
    await new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); });
  }
});

test("T2-F15-06 (Headless Chrome UI): Toolbar Import rejects >25 MB JSON file and catches file.text() errors cleanly", async () => {
  const app = await startBrowserApp();
  try {
    await app.gotoApp();
    await app.unlockEditor();

    const dialogs = [];
    app.page.on("dialog", async (dialog) => {
      dialogs.push(dialog.message());
      await dialog.dismiss();
    });

    // 1. > 25 MB VALID ERDSchema JSON file must be rejected by the 25 MB size guard (unpatched imports Entities: 1)
    const oversizedSchema = createSchema({ name: "too-big-valid" });
    oversizedSchema.entities.push(
      createEntity({
        name: "oversized_entity",
        comment: "X".repeat(25 * 1024 * 1024 + 100_000),
        columns: [createColumn({ name: "id", type: "INT", isPrimaryKey: true, nullable: false })],
      }),
    );

    const chooserPromise1 = app.page.waitForEvent("filechooser");
    await app.page.getByRole("button", { name: "Import", exact: true }).click();
    const chooser1 = await chooserPromise1;
    await chooser1.setFiles({
      name: "too-big.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(oversizedSchema)),
    });

    await app.page.waitForTimeout(400);
    const statusText1 = await app.page.locator(".statusbar").textContent();
    assert.match(statusText1 ?? "", /Entities:\s*0/, `>25 MB valid JSON must NOT be imported (got: ${statusText1})`);
    const alertLoc1 = app.page.locator('[role="alert"]');
    const alertText1 = (await alertLoc1.first().isVisible().catch(() => false))
      ? ((await alertLoc1.first().textContent()) ?? "")
      : "";
    const feedback1 = [...dialogs, ...(alertText1 ? [alertText1] : [])];
    assert.ok(
      feedback1.length >= 1,
      "Expected user-visible error (dialog or [role=\"alert\"]) when importing >25 MB JSON file",
    );
    assert.ok(
      feedback1.some((m) => /25\s*MB|too large|size|limit/i.test(m)),
      `Expected 25 MB size-limit message, saw: ${JSON.stringify(feedback1)}`,
    );

    // 2. Failing file.text() must be caught gracefully with zero unhandled pageerror
    const prevDialogCount = dialogs.length;
    await app.page.evaluate(() => {
      File.prototype.text = () => Promise.reject(new Error("simulated disk read failure"));
    });
    const chooserPromise2 = app.page.waitForEvent("filechooser");
    await app.page.getByRole("button", { name: "Import", exact: true }).click();
    const chooser2 = await chooserPromise2;
    await chooser2.setFiles({
      name: "broken-read.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(createSchema({ name: "small" }))),
    });

    await app.page.waitForTimeout(300);
    assert.deepEqual(
      app.pageErrors,
      [],
      `Toolbar Import must catch file.text() rejection without unhandled pageerror: ${app.pageErrors}`,
    );
    const alertVisible2 = await app.page.locator('[role="alert"]').isVisible().catch(() => false);
    assert.ok(
      dialogs.length > prevDialogCount || alertVisible2,
      "Expected user-visible error feedback when file.text() rejects",
    );
  } finally {
    await app.close();
  }
});
