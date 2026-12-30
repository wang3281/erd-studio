import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { it } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { createToolCaller, PASSWORD, startErdServer } from "./helpers";

/** What people register in their AI client. `npm test` builds it first. */
const PROGRAM = fileURLToPath(new URL("../../dist/index.js", import.meta.url));

it("works as a program for AI clients of the old and the new protocol", async () => {
  const erd = await startErdServer();
  try {
    for (const [mode, era] of [["legacy", "legacy"], ["auto", "modern"]] as const) {
      const client = new Client({ name: "test", version: "1.0.0" }, { versionNegotiation: { mode } });
      await client.connect(new StdioClientTransport({
        command: process.execPath,
        args: [PROGRAM],
        env: { APP_BASE_URL: erd.url.origin, EDIT_PASSWORD: PASSWORD },
        stderr: "ignore",
      }));
      assert.equal(client.getProtocolEra(), era);
      const { call } = createToolCaller(client);
      await call("create_project", { name: mode, sql: "CREATE TABLE users (id INT PRIMARY KEY);" });
      await call("edit_schema", { project: mode, operations: [{ op: "add_table", table: "orders" }] });
      assert.match(await call("undo_last_change", { project: mode }), /Deleted tables: orders/);
      await client.close();
    }
  } finally {
    await erd.stop();
  }
});

it("does not start with an address that cannot be one", () => {
  const { status, stdout, stderr } = spawnSync(process.execPath, [PROGRAM], { env: { APP_BASE_URL: "erd" }, encoding: "utf8" });
  assert.equal(status, 1);
  assert.equal(stdout, "");
  assert.match(stderr, /APP_BASE_URL must be the address/);
});
