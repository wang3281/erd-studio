import assert from "node:assert/strict";
import { test } from "node:test";
import { startBrowserApp } from "../helpers/browser-harness.mjs";
import { startMcpClient } from "../helpers/mcp-client.mjs";

test("T4-13 (AI Assistant Persona): an AI edits over MCP what a person has open, and neither loses work", async () => {
  const app = await startBrowserApp();
  let ai;
  try {
    ai = await startMcpClient({ appUrl: app.url, editPassword: app.server.editPassword });
    const answer = await ai.callTool("create_project", {
      name: "쇼핑몰",
      sql: "CREATE TABLE users (id BIGINT PRIMARY KEY, email TEXT); CREATE TABLE orders (id BIGINT PRIMARY KEY, user_id BIGINT REFERENCES users(id));",
    });

    // The person opens the link that the AI gives them.
    const { page } = app;
    const link = new URL(/^Link: (.*)$/m.exec(answer)[1]);
    assert.equal(link.origin, app.url);
    await app.gotoApp("/");
    await app.unlockEditor();
    await app.gotoApp(`${link.pathname}${link.search}`);
    const statusbar = page.locator(".statusbar");
    await statusbar.filter({ hasText: "Entities: 2" }).waitFor({ timeout: 5_000 });

    // Both work on the same table. The person has not saved yet.
    await page.locator(".tree-table button", { hasText: "orders" }).click();
    await page.getByRole("tab", { name: "편집", exact: true }).click();
    await page.getByLabel(/^Comment/).first().fill("주문");
    await ai.callTool("edit_schema", {
      project: "쇼핑몰",
      operations: [
        { op: "add_table", table: "coupons", columns: [{ name: "id", type: "bigint", primary_key: true }] },
        { op: "add_column", table: "orders", column: "coupon_id", type: "bigint" },
        { op: "add_relation", table: "orders", column: "coupon_id", to_table: "coupons" },
      ],
    });
    await statusbar.filter({ hasText: "Entities: 3Relations: 2" }).waitFor({ timeout: 10_000 });
    await page.locator(".toast").filter({ hasText: "추가 coupons · 변경 orders" }).waitFor({ timeout: 1_000 });
    assert.equal(await page.getByLabel(/^Comment/).first().inputValue(), "주문");
    await page.getByLabel("coupon_id type", { exact: true }).waitFor({ timeout: 1_000 });

    // The save keeps both, and the AI reads what the person wrote.
    await page.locator(".toolbar").getByRole("button", { name: "Save", exact: true }).click();
    await statusbar.filter({ hasText: "Saved" }).waitFor({ timeout: 5_000 });
    assert.match(await ai.callTool("read_schema", { project: "쇼핑몰", tables: ["orders"] }), /## orders "주문"[^]*- coupon_id bigint -> coupons\.id/);

    // The person takes the change of the AI back. The AI sees that too.
    await page.locator(".toolbar").getByRole("button", { name: "Undo" }).click();
    await statusbar.filter({ hasText: "Entities: 2" }).waitFor({ timeout: 2_000 });
    await page.locator(".toolbar").getByRole("button", { name: "Save", exact: true }).click();
    await statusbar.filter({ hasText: "Saved" }).waitFor({ timeout: 5_000 });
    const schema = await ai.callTool("read_schema", { project: "쇼핑몰" });
    assert.match(schema, /2 tables, 1 relation/);
    assert.match(schema, /## orders "주문"/);
    assert.deepEqual(app.pageErrors, []);
  } finally {
    await ai?.stop();
    await app.close();
  }
});
