import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { render } from "../../client/src/canvas/renderer.ts";
import { inferRelationsWithAI } from "../../client/src/core/ai/client.ts";
import {
  buildPromptMessages,
  serializeSchemaForPrompt,
} from "../../client/src/core/ai/prompt.ts";
import { resolveAISuggestions } from "../../client/src/core/ai/resolve.ts";
import {
  getSessionGeneration,
  getSessionInfo,
  login,
  logoutEditorSession,
  logoutSession,
} from "../../client/src/core/auth/index.ts";
import {
  createColumn,
  createEntity,
  createRelation,
  createSchema,
} from "../../client/src/core/model/factory.ts";
import { createInitialState, reducer } from "../../client/src/state/reducer.ts";
import { startBrowserApp } from "../helpers/browser-harness.mjs";
import { createMockCanvasContext, installMockCanvasEnv } from "../helpers/dom-mock.mjs";
import { createClientFetchAdapter, defaultCompletionPayload } from "../helpers/mock-http.mjs";

test("T1-F17-01: canvas render() draws entities/badges/relations with balanced save() === restore()", () => {
  const dom = installMockCanvasEnv();
  try {
    const schema = createSchema({ name: "render-basic" });
    const uId = createColumn({ name: "id", type: "INT", isPrimaryKey: true, nullable: false });
    const uEmail = createColumn({ name: "email", type: "VARCHAR(255)", isUnique: true, nullable: false });
    const oId = createColumn({ name: "id", type: "INT", isPrimaryKey: true, nullable: false });
    const oUid = createColumn({ name: "user_id", type: "INT", isForeignKey: true });

    const users = createEntity({ name: "users", status: "new", position: { x: 80, y: 80 }, columns: [uId, uEmail] });
    const orders = createEntity({ name: "orders", position: { x: 480, y: 80 }, columns: [oId, oUid] });
    schema.entities.push(users, orders);
    schema.relations.push(
      createRelation({
        sourceEntityId: orders.id,
        sourceColumnId: oUid.id,
        targetEntityId: users.id,
        targetColumnId: uId.id,
        cardinality: "N:1",
      }),
    );

    const { ctx, metrics } = createMockCanvasContext();
    render(ctx, schema, { offsetX: 0, offsetY: 0, zoom: 1 }, { type: "none" }, 1280, 800);

    assert.ok(metrics.saveCount > 0, "Expected render() to push canvas state");
    assert.equal(metrics.saveCount, metrics.restoreCount, "ctx.save() and ctx.restore() counts must balance");
    assert.equal(metrics.depth, 0);
    assert.equal(metrics.minDepth, 0, "ctx.restore() must never underflow stack");
    assert.ok(metrics.fillTextCalls.includes("users"));
    assert.ok(metrics.fillTextCalls.includes("orders"));
  } finally {
    dom.restore();
  }
});

test("T1-F17-02: auth client login(), getSessionInfo(), logoutEditorSession(), logoutSession() update generation", async () => {
  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    await new Promise((r) => req.on("end", r));
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};

    if (req.method === "POST" && req.url === "/api/auth/login") {
      const role = body.password === "admin-pw" ? "admin" : "editor";
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, role }));
      return;
    }
    if (req.method === "GET" && req.url === "/api/auth/me") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        ok: true,
        user: null,
        aiAccessGrant: null,
        canUseAI: true,
        canEdit: true,
        editorRole: "admin",
      }));
      return;
    }
    if (req.method === "POST" && (req.url === "/api/auth/editor/logout" || req.url === "/api/auth/logout")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address();
  const adapter = createClientFetchAdapter(`http://127.0.0.1:${port}`);
  const restoreFetch = adapter.install();

  try {
    const loginRes = await login("admin-pw");
    assert.equal(loginRes.ok, true);
    assert.equal(loginRes.role, "admin");

    const info = await getSessionInfo();
    assert.equal(info.serverReachable, true);
    assert.equal(info.canEdit, true);
    assert.equal(info.canUseAI, true);
    assert.equal(info.editorRole, "admin");

    const gen0 = getSessionGeneration();
    assert.equal(await logoutEditorSession(), true);
    const gen1 = getSessionGeneration();
    assert.ok(gen1 > gen0, "logoutEditorSession must increment session generation");

    assert.equal(await logoutSession(), true);
    assert.ok(getSessionGeneration() > gen1, "logoutSession must increment session generation");
  } finally {
    restoreFetch();
    await new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); });
  }
});

test("T1-F17-03: reducer preserves active OAuth AI access across SET_AUTH lock/unlock transitions", () => {
  const dom = installMockCanvasEnv();
  try {
    let state = createInitialState();
    state = reducer(state, {
      type: "SET_AI_ACCESS",
      canUseAI: true,
      authUserEmail: "dev@example.com",
      aiAccessStatus: "enabled",
    });
    assert.equal(state.canUseAI, true);

    state = reducer(state, { type: "SET_AUTH", isEditor: false, isAdmin: false });
    assert.equal(state.canUseAI, true, "Active OAuth AI grant must remain active when editor locks");
  } finally {
    dom.restore();
  }
});

test("T1-F17-04: serializeSchemaForPrompt and buildPromptMessages wrap schema inside <schema_data> delimiters", () => {
  const uId = createColumn({ name: "id", type: "INT", isPrimaryKey: true, nullable: false });
  const oUid = createColumn({ name: "user_id", type: "INT", isForeignKey: true });
  const users = createEntity({ name: "users", comment: "Accounts", columns: [uId] });
  const orders = createEntity({ name: "orders", columns: [oUid] });
  const rel = createRelation({
    sourceEntityId: orders.id,
    sourceColumnId: oUid.id,
    targetEntityId: users.id,
    targetColumnId: uId.id,
    cardinality: "N:1",
  });

  const serialized = serializeSchemaForPrompt([users, orders], [rel]);
  assert.match(serialized, /TABLE users \(id INT PK NOT NULL\) -- Accounts/);
  assert.match(serialized, /orders\.user_id -> users\.id \(N:1\)/);

  const messages = buildPromptMessages(serialized);
  assert.equal(messages.length, 2);
  assert.equal(messages[0].role, "system");
  assert.equal(messages[1].role, "user");
  assert.ok(
    messages[1].content.includes("<schema_data>") && messages[1].content.includes("</schema_data>"),
    "SEC-10: buildPromptMessages must delimit untrusted schema inside <schema_data>...</schema_data>",
  );
});

test("T1-F17-05: inferRelationsWithAI parses OpenAI JSON responses and resolveAISuggestions marks duplicates", async () => {
  const uId = createColumn({ name: "id", type: "INT", isPrimaryKey: true, nullable: false });
  const oUid = createColumn({ name: "user_id", type: "INT" });
  const oAlt = createColumn({ name: "creator_id", type: "INT" });
  const users = createEntity({ name: "users", columns: [uId] });
  const orders = createEntity({ name: "orders", columns: [oUid, oAlt] });
  const existingRel = createRelation({
    sourceEntityId: orders.id,
    sourceColumnId: oUid.id,
    targetEntityId: users.id,
    targetColumnId: uId.id,
    cardinality: "N:1",
  });

  const srv = http.createServer(async (req, res) => {
    req.resume();
    await new Promise((r) => req.on("end", r));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify(
        defaultCompletionPayload(
          [
            {
              sourceEntityName: "orders",
              sourceColumnName: "user_id",
              targetEntityName: "users",
              targetColumnName: "id",
              cardinality: "N:1",
              reasoning: "Already exists",
              confidence: "high",
            },
            {
              sourceEntityName: "orders",
              sourceColumnName: "creator_id",
              targetEntityName: "users",
              targetColumnName: "id",
              cardinality: "N:1",
              reasoning: "Creator FK",
              confidence: "medium",
            },
          ],
          "2 suggestions",
        ),
      ),
    );
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address();
  const adapter = createClientFetchAdapter(`http://127.0.0.1:${port}`);
  const restoreFetch = adapter.install();

  try {
    const aiRes = await inferRelationsWithAI(
      { apiUrl: "/api/ai", model: "gpt-4o-mini", apiKey: "should-not-be-sent" },
      [users, orders],
      [existingRel],
    );
    assert.equal(aiRes.summary, "2 suggestions");
    assert.equal(aiRes.suggestions.length, 2);
    assert.equal(
      adapter.calls[0].requestHeaders.authorization,
      undefined,
      "Client must never send Authorization header to /api/ai proxy",
    );

    const resolved = resolveAISuggestions(aiRes.suggestions, [users, orders], [existingRel]);
    assert.equal(resolved[0].duplicate, true);
    assert.equal(resolved[0].unresolvable, false);
    assert.equal(resolved[1].duplicate, false);
    assert.equal(resolved[1].sourceColumnId, oAlt.id);
    assert.equal(resolved[1].targetColumnId, uId.id);
  } finally {
    restoreFetch();
    await new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); });
  }
});

test("T1-F17-06: ShortcutsPanel renders Cmd/Ctrl + K alongside core shortcuts in Headless Chrome", async () => {
  const app = await startBrowserApp();
  try {
    await app.gotoApp();
    await app.page.keyboard.press("?");

    const dialog = app.page.locator('[role="dialog"]');
    await dialog.waitFor({ state: "visible", timeout: 5_000 });
    const kbdTexts = await dialog.locator("kbd").allTextContents();
    const fullText = await dialog.textContent();

    assert.ok(
      kbdTexts.some((t) => /Cmd\/Ctrl\s*\+\s*K/i.test(t)),
      `Expected ShortcutsPanel to document "Cmd/Ctrl + K", found keys: ${JSON.stringify(kbdTexts)}`,
    );
    assert.ok(kbdTexts.some((t) => /Cmd\/Ctrl\s*\+\s*S/i.test(t)));
    assert.ok(kbdTexts.some((t) => /Cmd\/Ctrl\s*\+\s*Z/i.test(t)));
    assert.match(fullText ?? "", /Find|Search|Navigat|Jump|Entity|Table/i);
    assert.deepEqual(app.pageErrors, []);
  } finally {
    await app.close();
  }
});
