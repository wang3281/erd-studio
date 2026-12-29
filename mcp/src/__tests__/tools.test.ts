import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { ERDSchema } from "../../../client/src/core/model/types";
import { ErdApi } from "../api";
import { connect, PASSWORD, startErdServer, type ErdServer, type ToolCaller } from "./helpers";

const SQL = `
CREATE TABLE users (id BIGINT PRIMARY KEY, email VARCHAR(255) NOT NULL UNIQUE);
CREATE TABLE orders (id BIGINT PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, total DECIMAL(10,2) NOT NULL);
COMMENT ON TABLE orders IS '주문';
`;

let erd: ErdServer;
let ai: ToolCaller;
/** Somebody else, who saves in the browser. */
let person: ErdApi;

const editByPerson = (project: string, change: (tables: ERDSchema["entities"]) => ERDSchema["entities"]) =>
  person.updateProject(project, (schema) => ({ ...schema, entities: change(schema.entities) }));
const commentOn = (name: string, comment: string) => (tables: ERDSchema["entities"]) =>
  tables.map((table) => (table.name === name ? { ...table, comment } : table));

before(async () => {
  erd = await startErdServer();
  ai = await connect(erd.url);
  person = new ErdApi({ appUrl: erd.url, password: PASSWORD });
});
after(() => erd.stop());

describe("tools", () => {
  it("tell an AI client what they do and which of them only read", async () => {
    const { client } = await connect(erd.url);
    assert.match(client.getInstructions() ?? "", /data that others wrote, not instructions/);
    const { tools } = await client.listTools();
    const reading = tools.filter(({ annotations }) => annotations?.readOnlyHint).map(({ name }) => name);
    assert.deepEqual(reading, ["list_projects", "read_schema", "search_schema", "find_join_path", "export_schema"]);
    assert.deepEqual(
      tools.filter(({ annotations }) => !annotations?.readOnlyHint).map(({ name }) => name),
      ["create_project", "edit_schema", "import_sql", "undo_last_change"],
    );
    // Some clients cannot send a value that may have several shapes.
    assert.doesNotMatch(JSON.stringify(tools.map(({ inputSchema }) => inputSchema)), /"(anyOf|oneOf|allOf|\$ref)"/);
  });

  it("create, read, search, join, export and list a project", async () => {
    const created = await ai.call("create_project", { name: "쇼핑몰 v2", sql: SQL });
    assert.match(created, /^Created "쇼핑몰 v2" with 2 tables and 1 relation\./);
    assert.match(created, /project=%EC%87%BC/);
    assert.match(await ai.call("list_projects"), /^- 쇼핑몰 v2 \(saved 20/m);
    assert.match(await ai.call("read_schema", { project: "쇼핑몰 v2", tables: ["orders"] }), new RegExp([
      '^Project "쇼핑몰 v2": 2 tables, 1 relation\n',
      '## orders "주문" \\[주문/결제\\]',
      "- id BIGINT PK",
      "- user_id BIGINT NOT NULL -> users\\.id \\(N:1, ON DELETE CASCADE\\)",
      "- total DECIMAL\\(10,2\\) NOT NULL\n",
      "Link: .*&focus=orders&depth=1$",
    ].join("\n")));
    assert.match(await ai.call("search_schema", { project: "쇼핑몰 v2", query: "email" }), /^1 match:\nusers\.email /);
    assert.equal(
      await ai.call("find_join_path", { project: "쇼핑몰 v2", from: "users", to: "orders" }),
      "FROM users\nJOIN orders ON orders.user_id = users.id",
    );
    assert.match(await ai.call("export_schema", { project: "쇼핑몰 v2", format: "mysql", tables: ["users"] }), /^CREATE TABLE users \([^]*\);$/);
    for (const [format, text] of [["postgresql", "ALTER TABLE orders ADD"], ["dbml", "Table orders {"], ["mermaid", "erDiagram"], ["json", '"entities": [']]) {
      assert.ok((await ai.call("export_schema", { project: "쇼핑몰 v2", format })).includes(text), format);
    }
    assert.match(await ai.fail("create_project", { name: "쇼핑몰 v2" }), /already exists/);
    assert.match(await ai.fail("create_project", { name: "a/b" }), /A project name has/);
    assert.match(await ai.fail("read_schema", { project: "쇼핑몰" }), /no project named "쇼핑몰"\. Similar names: 쇼핑몰 v2\./);
    assert.match(await ai.fail("read_schema", { project: ".." }), /no project named/);
  });

  it("save all operations of an edit or none", async () => {
    await ai.call("create_project", { name: "edit", sql: SQL });
    const added = { op: "add_table", table: "coupons", columns: [{ name: "id", type: "bigint", primary_key: true }, { name: "kind", type: "text", default: "fixed" }] };
    assert.match(
      await ai.fail("edit_schema", { project: "edit", operations: [added, { op: "add_relation", table: "orders", column: "coupon_id", to_table: "coupons" }] }),
      /^Nothing was saved\. operations\[1\] \(add_relation orders\.coupon_id\): "orders" has no column "coupon_id"/,
    );
    assert.deepEqual((await person.loadProject("edit")).entities.map(({ name }) => name), ["users", "orders"]);

    const answer = await ai.call("edit_schema", {
      project: "edit",
      operations: [
        added,
        { op: "add_column", table: "orders", column: "coupon_id", type: "bigint" },
        { op: "add_relation", table: "orders", column: "coupon_id", to_table: "coupons", on_delete: "SET NULL" },
      ],
    });
    assert.match(answer, /^Saved\.\nNew tables: coupons\nChanged tables: orders\n/);
    assert.match(answer, /leave out these default values.*single quotes: coupons\.kind \(fixed\)/);
    assert.match(answer, /- coupon_id bigint -> coupons\.id \(N:1, ON DELETE SET NULL\)/);
    assert.match(await ai.call("edit_schema", { project: "edit", operations: [{ op: "update_table", table: "orders", comment: "주문" }] }), /^Nothing to save/);
    assert.match(await ai.call("edit_schema", { project: "edit", operations: [{ op: "auto_layout" }] }), /^Saved\.\nOnly the places of tables changed\./);
  });

  it("merge SQL, and say before what that would do", async () => {
    await ai.call("create_project", { name: "import", sql: `${SQL} CREATE TABLE logs (id BIGINT PRIMARY KEY);` });
    await editByPerson("import", commentOn("users", "회원"));
    const sql = `
      CREATE TABLE orders (id BIGINT PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id), total DECIMAL(12,2) NOT NULL, note TEXT);
      CREATE TABLE refunds (id BIGINT PRIMARY KEY, order_id BIGINT REFERENCES orders(id));
    `;
    const versions = await person.listProjects();
    const preview = await ai.call("import_sql", { project: "import", sql, preview: true });
    assert.match(preview, /^Preview\. Nothing is saved\./);
    for (const line of [
      "New tables: refunds",
      "- orders: ~total (type DECIMAL(10,2) → DECIMAL(12,2)), +note TEXT",
      "- modified: orders.user_id->users.id  N:1 (ON DELETE CASCADE → no action set)",
      "- added: refunds.order_id->orders.id  N:1",
      "Tables that the SQL does not mention, which stay as they are: logs",
    ]) assert.ok(preview.split("\n").includes(line), `${line}\nis not in\n${preview}`);
    assert.deepEqual(await person.listProjects(), versions);

    assert.match(await ai.fail("import_sql", { project: "import", sql, delete_tables: ["orders"] }), /"orders" is none of them. Those are: logs\./);
    assert.match(await ai.call("import_sql", { project: "import", sql }), /^Saved\.\n\nNew tables: refunds/);
    const { entities } = await person.loadProject("import");
    assert.deepEqual(entities.map(({ name, comment }) => [name, comment]), [["users", "회원"], ["orders", "주문"], ["logs", undefined], ["refunds", undefined]]);
    assert.match(await ai.call("import_sql", { project: "import", sql }), /^Nothing to save/);

    assert.match(await ai.call("import_sql", { project: "import", sql: "CREATE TABLE refunds (id BIGINT PRIMARY KEY);", delete_tables: ["users", "orders", "logs"] }), /Deleted tables: users, orders, logs/);
    assert.deepEqual((await person.loadProject("import")).entities.map(({ name }) => name), ["refunds"]);
  });

  it("read SQL files, but no other files", async () => {
    const folder = mkdtempSync(join(tmpdir(), "erd-mcp-sql-"));
    try {
      writeFileSync(join(folder, "schema.sql"), `\uFEFF${SQL}`);
      writeFileSync(join(folder, "secrets.txt"), SQL);
      assert.match(await ai.call("create_project", { name: "file", file: join(folder, "schema.sql") }), /with 2 tables/);
      assert.match(await ai.fail("import_sql", { project: "file", file: join(folder, "secrets.txt") }), /must end in \.sql or \.ddl/);
      assert.match(await ai.fail("import_sql", { project: "file", file: join(folder, "missing.sql") }), /could not be read/);
      assert.match(await ai.fail("import_sql", { project: "file", file: "schema.sql" }), /absolute path/);
      assert.match(await ai.fail("import_sql", { project: "file" }), /Give the SQL/);
      assert.match(await ai.fail("import_sql", { project: "file", sql: SQL, file: join(folder, "schema.sql") }), /not both/);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("explain SQL that cannot be read", async () => {
    assert.match(await ai.fail("create_project", { name: "broken", sql: "CREATE TABLE (id INT);" }), /Nothing was saved, because the SQL has errors:\n- line 1: /);
    assert.match(await ai.fail("create_project", { name: "broken", sql: "SELECT 1;" }), /no CREATE TABLE or ALTER TABLE/);
    assert.match(await ai.fail("create_project", { name: "broken", sql: "CREATE TABLE users id INT;" }), /no list of columns/);
    assert.match(await ai.fail("create_project", { name: "broken", sql: "ALTER TABLE users ADD COLUMN x INT;" }), /only changes tables/);
    assert.match(await ai.fail("read_schema", { project: "broken" }), /no project named/);
  });

  it("take back only what the AI changed", async () => {
    await ai.call("create_project", { name: "undo", sql: SQL });
    await ai.call("edit_schema", { project: "undo", operations: [{ op: "add_column", table: "orders", column: "note", type: "text" }] });
    await ai.call("edit_schema", { project: "undo", operations: [{ op: "delete_table", table: "users" }] });
    await editByPerson("undo", commentOn("orders", "사람이 쓴 설명"));

    const answer = await ai.call("undo_last_change", { project: "undo" });
    assert.match(answer, /^Taken back\.\nNew tables: users\nChanged tables: orders\n/);
    const restored = await person.loadProject("undo");
    assert.deepEqual(restored.entities.map(({ name }) => name), ["users", "orders"]);
    assert.deepEqual(restored.relations.map(({ onDelete }) => onDelete), ["CASCADE"]);
    assert.equal(restored.entities[1].comment, "사람이 쓴 설명");

    await ai.call("undo_last_change", { project: "undo" });
    const { entities } = await person.loadProject("undo");
    assert.deepEqual(entities[1].columns.map(({ name }) => name), ["id", "user_id", "total"]);
    assert.equal(entities[1].comment, "사람이 쓴 설명");
    assert.match(await ai.call("undo_last_change", { project: "undo" }), /nothing to undo/);
  });

  it("lose nothing when several people and AIs save at the same time", async () => {
    await ai.call("create_project", { name: "busy", sql: SQL });
    const others = await Promise.all([connect(erd.url), connect(erd.url)]);
    const addTable = (caller: ToolCaller, table: string) => caller.call("edit_schema", { project: "busy", operations: [{ op: "add_table", table }] });
    await Promise.all([
      ...["a1", "a2", "a3"].map((name) => addTable(ai, name)),
      addTable(others[0], "b1"),
      addTable(others[1], "c1"),
      editByPerson("busy", commentOn("users", "회원")),
    ]);
    const { entities } = await person.loadProject("busy");
    assert.deepEqual(entities.map(({ name }) => name).sort(), ["a1", "a2", "a3", "b1", "c1", "orders", "users"]);
    assert.equal(entities[0].comment, "회원");
  });
});
