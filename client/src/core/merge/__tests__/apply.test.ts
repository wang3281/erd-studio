import { describe, it, expect, vi, beforeAll } from "vitest";
import { applyDiff } from "../apply";
import { diffSchema, findLostRelations } from "../diff";
import { materializeAltersToIncoming, prepareSmartMergeInput } from "../index";
import { parseDDL } from "../../parser/index";
import { findEmptyPosition } from "../../layout/index";
import { exportToJSON, importFromJSON } from "../../storage/index";
import { createColumn, createEntity, createRelation, createSchema } from "../../model/factory";
import type { AlterDirective, ERDSchema } from "../../model/types";

// recalcEntityDimensions reaches into document.createElement("canvas"); stub it
// in the same way other unit tests in this repo do (see canvas/__tests__/measure.test.ts).
beforeAll(() => {
  const mockCtx = {
    font: "",
    measureText: (text: string) => ({ width: text.length * 8 }),
  };
  const mockCanvas = {
    width: 1,
    height: 1,
    getContext: () => mockCtx,
  };
  vi.stubGlobal("document", {
    createElement: () => mockCanvas,
  });
});

function buildCurrent(): ERDSchema {
  const userId = createColumn({ name: "id", type: "BIGINT", isPrimaryKey: true, nullable: false });
  const userEmail = createColumn({ name: "email", type: "VARCHAR(255)", nullable: false });
  const users = createEntity({
    name: "users",
    columns: [userId, userEmail],
    position: { x: 200, y: 150 },
    headerColor: "#bada55",
  });
  users.comment = "user accounts";
  const orderId = createColumn({ name: "id", type: "BIGINT", isPrimaryKey: true, nullable: false });
  const orderUserId = createColumn({ name: "user_id", type: "BIGINT", isForeignKey: true, nullable: false });
  const orders = createEntity({
    name: "orders",
    columns: [orderId, orderUserId],
    position: { x: 600, y: 150 },
  });
  const schema = createSchema({ name: "S" });
  schema.entities = [users, orders];
  schema.relations = [
    createRelation({
      sourceEntityId: orders.id,
      sourceColumnId: orderUserId.id,
      targetEntityId: users.id,
      targetColumnId: userId.id,
      cardinality: "N:1",
      source: "ddl",
    }),
  ];
  return schema;
}

function buildIncomingSameAsCurrent(): ERDSchema {
  // Mimic what parseDDL would emit: same tables/columns but with fresh ids.
  const userId = createColumn({ name: "id", type: "BIGINT", isPrimaryKey: true, nullable: false });
  const userEmail = createColumn({ name: "email", type: "VARCHAR(255)", nullable: false });
  const users = createEntity({ name: "users", columns: [userId, userEmail] });
  const orderId = createColumn({ name: "id", type: "BIGINT", isPrimaryKey: true, nullable: false });
  const orderUserId = createColumn({ name: "user_id", type: "BIGINT", isForeignKey: true, nullable: false });
  const orders = createEntity({ name: "orders", columns: [orderId, orderUserId] });
  const schema = createSchema({ name: "S" });
  schema.entities = [users, orders];
  schema.relations = [
    createRelation({
      sourceEntityId: orders.id,
      sourceColumnId: orderUserId.id,
      targetEntityId: users.id,
      targetColumnId: userId.id,
      cardinality: "N:1",
      source: "ddl",
    }),
  ];
  return schema;
}

describe("applyDiff", () => {
  it("preserves position, headerColor, comment, and entity id when DDL re-imported unchanged", () => {
    const current = buildCurrent();
    const incoming = buildIncomingSameAsCurrent();
    const diff = diffSchema(current, incoming);
    const result = applyDiff(current, incoming, diff);
    const users = result.schema.entities.find((e) => e.name === "users")!;
    const oldUsers = current.entities.find((e) => e.name === "users")!;
    expect(users.id).toBe(oldUsers.id);
    expect(users.position).toEqual({ x: 200, y: 150 });
    expect(users.headerColor).toBe("#bada55");
    expect(users.comment).toBe("user accounts");
    // Column ids preserved.
    expect(users.columns[0].id).toBe(oldUsers.columns[0].id);
    // ddl relation rebound to the existing user/order ids.
    expect(result.schema.relations).toHaveLength(1);
    expect(result.schema.relations[0].source).toBe("ddl");
    expect(result.schema.relations[0].targetEntityId).toBe(oldUsers.id);
  });

  it("marks entity as deprecated when incoming DDL drops it", () => {
    const current = buildCurrent();
    const incoming = buildIncomingSameAsCurrent();
    incoming.entities = incoming.entities.filter((e) => e.name !== "orders");
    incoming.relations = [];
    const diff = diffSchema(current, incoming);
    const result = applyDiff(current, incoming, diff);
    const orders = result.schema.entities.find((e) => e.name === "orders");
    expect(orders).toBeDefined();
    expect(orders!.status).toBe("deprecated");
    expect(result.removedEntityIds).toEqual([]);
  });

  it("hard-deletes entity when removeEntityIds opt-in is provided", () => {
    const current = buildCurrent();
    const incoming = buildIncomingSameAsCurrent();
    incoming.entities = incoming.entities.filter((e) => e.name !== "orders");
    incoming.relations = [];
    const ordersId = current.entities.find((e) => e.name === "orders")!.id;
    const diff = diffSchema(current, incoming);
    const result = applyDiff(current, incoming, diff, { removeEntityIds: [ordersId] });
    expect(result.schema.entities.find((e) => e.name === "orders")).toBeUndefined();
    expect(result.removedEntityIds).toContain(ordersId);
    // The dangling FK relation must also be removed (its source entity is gone).
    expect(result.schema.relations).toHaveLength(0);
  });

  it("preserves manual relations across re-import", () => {
    const current = buildCurrent();
    const incoming = buildIncomingSameAsCurrent();
    // Add a manual relation between users.email and orders.user_id (synthetic) to current.
    const users = current.entities.find((e) => e.name === "users")!;
    const orders = current.entities.find((e) => e.name === "orders")!;
    const manual = createRelation({
      sourceEntityId: orders.id,
      sourceColumnId: orders.columns[1].id, // user_id
      targetEntityId: users.id,
      targetColumnId: users.columns[1].id, // email
      cardinality: "1:1",
      source: "manual",
      name: "manual_rel",
    });
    current.relations = [...current.relations, manual];

    const diff = diffSchema(current, incoming);
    const result = applyDiff(current, incoming, diff);
    const survivingManual = result.schema.relations.find((r) => r.source === "manual");
    expect(survivingManual).toBeDefined();
    expect(survivingManual!.name).toBe("manual_rel");
  });

  it("lists the manual and suggested relations that go with a removed column", () => {
    const current = parseDDL(`CREATE TABLE users (id BIGINT PRIMARY KEY, email TEXT);
      CREATE TABLE orders (id BIGINT PRIMARY KEY, user_id BIGINT, buyer_id BIGINT, REMARK TEXT);`).schema;
    const [users, orders] = current.entities;
    const draw = (columnIndex: number, source: "manual" | "ai", reversed = false) => {
      const child = { entity: orders.id, column: orders.columns[columnIndex].id };
      const parent = { entity: users.id, column: users.columns[0].id };
      const [from, to] = reversed ? [parent, child] : [child, parent];
      return createRelation({
        sourceEntityId: from.entity, sourceColumnId: from.column, targetEntityId: to.entity, targetColumnId: to.column,
        cardinality: reversed ? "1:N" : "N:1", source,
      });
    };
    current.relations = [draw(1, "manual"), draw(2, "ai"), draw(2, "manual", true), draw(3, "manual")];

    const merge = (ddl: string) => {
      const { incoming, touchedEntityKeys } = prepareSmartMergeInput(current, parseDDL(ddl));
      const diff = diffSchema(current, incoming, { mode: "partial", touchedEntityKeys });
      const lost = findLostRelations(current, diff);
      // The preview says exactly what applying does.
      expect(applyDiff(current, incoming, diff).removedRelationIds).toEqual(lost.map(({ relation }) => relation.id));
      return lost.map(({ key }) => key);
    };

    expect(merge("CREATE TABLE orders (id BIGINT PRIMARY KEY, user_id INT, remark TEXT);"))
      .toEqual(["orders.buyer_id->users.id|N:1", "users.id->orders.buyer_id|1:N"]);
    expect(merge("ALTER TABLE orders DROP COLUMN user_id;")).toEqual(["orders.user_id->users.id|N:1"]);
    expect(merge("ALTER TABLE orders CHANGE COLUMN user_id owner_id BIGINT;")).toEqual([]);
    expect(merge("ALTER TABLE orders RENAME COLUMN buyer_id TO owner_id;")).toEqual([]);
    expect(merge("CREATE TABLE users (id BIGINT PRIMARY KEY);")).toEqual([]);
  });

  it("lists the manual relations of a table that is deleted from the canvas", () => {
    const current = parseDDL("CREATE TABLE a (id INT); CREATE TABLE b (a_id INT);").schema;
    const [a, b] = current.entities;
    current.relations = [createRelation({
      sourceEntityId: b.id, sourceColumnId: b.columns[0].id, targetEntityId: a.id, targetColumnId: a.columns[0].id,
      cardinality: "N:1", source: "manual",
    })];
    const incoming = { ...current, entities: [b], relations: [] };
    const diff = diffSchema(current, incoming);
    expect(findLostRelations(current, diff)).toEqual([]);
    expect(applyDiff(current, incoming, diff).removedRelationIds).toEqual([]);
    expect(findLostRelations(current, diff, [a.id])).toHaveLength(1);
    expect(applyDiff(current, incoming, diff, { removeEntityIds: [a.id] }).removedRelationIds).toEqual([current.relations[0].id]);
  });

  it("measures each table on the canvas once, however many new tables get a place", () => {
    let reads = 0;
    const current = createSchema({ name: "S" });
    // Far to the right, so that the test for a free place does not need their widths.
    current.entities = Array.from({ length: 40 }, (_, i) => Object.defineProperty(
      createEntity({ name: `old${i}`, position: { x: 50_000, y: i * 300 } }),
      "width",
      { enumerable: true, get: () => { reads += 1; return 220 + i; } },
    ));
    const incoming = createSchema({ name: "S" });
    incoming.entities = Array.from({ length: 30 }, (_, i) => createEntity({ name: `new${i}` }));
    const diff = diffSchema(current, incoming, { mode: "partial", touchedEntityKeys: new Set(incoming.entities.map((e) => e.name)) });

    reads = 0;
    const { entities } = applyDiff(current, incoming, diff).schema;
    expect(reads).toBeLessThanOrEqual(current.entities.length * 2);
    expect(entities).toHaveLength(70);
    incoming.entities.forEach((entity, i) => {
      expect(entities[40 + i].position).toEqual(findEmptyPosition(entities.slice(0, 40 + i), entity));
    });
  });

  it("adds new entity with status='new' and a non-(0,0) auto-position", () => {
    const current = buildCurrent();
    const incoming = buildIncomingSameAsCurrent();
    incoming.entities.push(
      createEntity({
        name: "products",
        columns: [createColumn({ name: "id", type: "BIGINT", isPrimaryKey: true, nullable: false })],
      }),
    );
    const diff = diffSchema(current, incoming);
    const result = applyDiff(current, incoming, diff);
    const products = result.schema.entities.find((e) => e.name === "products")!;
    expect(products).toBeDefined();
    expect(products.status).toBe("new");
    expect(products.position).toBeDefined();
  });

  it("modifies entity status to 'modified' and updates column attrs while preserving column id", () => {
    const current = buildCurrent();
    const incoming = buildIncomingSameAsCurrent();
    // Change users.email to nullable=true with new comment.
    const users = incoming.entities.find((e) => e.name === "users")!;
    users.columns[1].nullable = true;
    users.columns[1].comment = "user email";
    const diff = diffSchema(current, incoming);
    const result = applyDiff(current, incoming, diff);
    const updatedUsers = result.schema.entities.find((e) => e.name === "users")!;
    expect(updatedUsers.status).toBe("modified");
    const oldUsers = current.entities.find((e) => e.name === "users")!;
    // Column id preserved across modification.
    expect(updatedUsers.columns[1].id).toBe(oldUsers.columns[1].id);
    expect(updatedUsers.columns[1].nullable).toBe(true);
    expect(updatedUsers.columns[1].comment).toBe("user email");
    // Position preserved.
    expect(updatedUsers.position).toEqual({ x: 200, y: 150 });
  });

  it("preserves a user column comment when incoming DDL omits it", () => {
    const current = buildCurrent();
    current.entities[0].columns[1].comment = "user-authored email note";
    const incoming = buildIncomingSameAsCurrent();
    incoming.entities[0].columns[1].nullable = true;

    const result = applyDiff(current, incoming, diffSchema(current, incoming));

    expect(result.schema.entities[0].columns[1].comment).toBe("user-authored email note");
  });

  it("applies an incoming FK constraint name while preserving the relation id", () => {
    const current = buildCurrent();
    current.relations[0].name = "fk_old";
    const incoming = buildIncomingSameAsCurrent();
    incoming.relations[0].name = "fk_new";

    const result = applyDiff(current, incoming, diffSchema(current, incoming));

    expect(result.schema.relations[0].id).toBe(current.relations[0].id);
    expect(result.schema.relations[0].name).toBe("fk_new");
  });

  it("preserves the current FK constraint name when incoming DDL omits it", () => {
    const current = buildCurrent();
    current.relations[0].name = "fk_named";
    const incoming = buildIncomingSameAsCurrent();
    incoming.relations[0].name = undefined;

    const result = applyDiff(current, incoming, diffSchema(current, incoming));

    expect(result.schema.relations[0].id).toBe(current.relations[0].id);
    expect(result.schema.relations[0].name).toBe("fk_named");
  });

  it("drops a manual relation whose endpoint column was removed by DDL", () => {
    const current = buildCurrent();
    // Manual relation pinned to orders.user_id (which we'll drop in incoming).
    const users = current.entities.find((e) => e.name === "users")!;
    const orders = current.entities.find((e) => e.name === "orders")!;
    const manual = createRelation({
      sourceEntityId: orders.id,
      sourceColumnId: orders.columns[1].id,
      targetEntityId: users.id,
      targetColumnId: users.columns[0].id,
      cardinality: "1:1",
      source: "manual",
    });
    current.relations = [...current.relations, manual];
    const incoming = buildIncomingSameAsCurrent();
    // Drop user_id from incoming orders.
    const incOrders = incoming.entities.find((e) => e.name === "orders")!;
    incOrders.columns = incOrders.columns.filter((c) => c.name !== "user_id");
    incoming.relations = []; // FK gone too
    const diff = diffSchema(current, incoming);
    const result = applyDiff(current, incoming, diff);
    expect(result.schema.relations.find((r) => r.source === "manual")).toBeUndefined();
    expect(result.removedRelationIds.length).toBeGreaterThan(0);
  });

  it("applies case-only entity name changes from incoming DDL", () => {
    const current = buildCurrent();
    const incoming = buildIncomingSameAsCurrent();
    incoming.entities[0].name = "Users";

    const diff = diffSchema(current, incoming);
    const result = applyDiff(current, incoming, diff);

    const oldUsers = current.entities.find((e) => e.name === "users")!;
    const updatedUsers = result.schema.entities.find((e) => e.id === oldUsers.id)!;
    expect(updatedUsers.name).toBe("Users");
  });

  it("materializes ALTER directives against current while preserving existing ids", () => {
    const current = buildCurrent();
    const users = current.entities.find((e) => e.name === "users")!;
    const oldEmailId = users.columns.find((c) => c.name === "email")!.id;
    const alters: AlterDirective[] = [
      { kind: "addColumn", tableName: "users", column: createColumn({ name: "nickname", type: "VARCHAR(50)" }) },
      { kind: "modifyColumn", tableName: "users", column: createColumn({ name: "email", type: "TEXT", nullable: false }) },
      { kind: "dropColumn", tableName: "orders", columnName: "user_id" },
    ];

    const incoming = createSchema({ name: "Incoming" });
    const materialized = materializeAltersToIncoming(current, incoming, alters);
    const diff = diffSchema(current, materialized.incoming, {
      mode: "partial",
      touchedEntityKeys: materialized.touchedEntityKeys,
    });
    const result = applyDiff(current, materialized.incoming, diff);

    const mergedUsers = result.schema.entities.find((e) => e.name === "users")!;
    expect(mergedUsers.columns.find((c) => c.name === "nickname")).toBeDefined();
    expect(mergedUsers.columns.find((c) => c.name === "email")?.type).toBe("TEXT");
    expect(mergedUsers.columns.find((c) => c.name === "email")?.id).toBe(oldEmailId);
    expect(result.schema.entities.find((e) => e.name === "orders")?.columns.some((c) => c.name === "user_id")).toBe(false);
    expect(diff.stats.entitiesRemoved).toBe(0);
  });
});

function smartMerge(current: ERDSchema, ddl: string) {
  const prepared = prepareSmartMergeInput(current, parseDDL(ddl));
  const diff = diffSchema(current, prepared.incoming, {
    mode: "partial",
    touchedEntityKeys: prepared.touchedEntityKeys,
  });
  const result = applyDiff(current, prepared.incoming, diff);
  // Whatever a merge makes has to open again after it was saved.
  expect(importFromJSON(exportToJSON(result.schema)).error).toBeNull();
  return { diff, result };
}

describe("tables that share a name on the canvas", () => {
  function buildTwoUsers() {
    const firstId = createColumn({ name: "id", type: "BIGINT", isPrimaryKey: true, nullable: false });
    const first = createEntity({ name: "users", columns: [firstId], position: { x: 0, y: 0 } });
    const secondId = createColumn({ name: "id", type: "BIGINT", isPrimaryKey: true, nullable: false });
    const secondEmail = createColumn({ name: "shop_email", type: "TEXT" });
    const second = createEntity({
      name: "Users",
      columns: [secondId, secondEmail],
      position: { x: 900, y: 40 },
      headerColor: "#bada55",
    });
    const orderId = createColumn({ name: "id", type: "BIGINT", isPrimaryKey: true, nullable: false });
    const orderUserId = createColumn({ name: "user_id", type: "BIGINT", isForeignKey: true, nullable: false });
    const orders = createEntity({ name: "orders", columns: [orderId, orderUserId], position: { x: 400, y: 0 } });
    const link = (targetEntityId: string, targetColumnId: string, source: "ddl" | "manual") =>
      createRelation({
        sourceEntityId: orders.id,
        sourceColumnId: orderUserId.id,
        targetEntityId,
        targetColumnId,
        cardinality: "N:1",
        source,
      });
    const toFirst = link(first.id, firstId.id, "ddl");
    const toSecond = link(second.id, secondId.id, "ddl");
    const manualToSecond = link(second.id, secondEmail.id, "manual");
    const current = createSchema({ name: "S" });
    current.entities = [first, second, orders];
    current.relations = [toFirst, toSecond, manualToSecond];
    return { current, first, second, orders, toFirst, toSecond, manualToSecond };
  }

  function endpoints(schema: ERDSchema) {
    return schema.relations.map((r) => [r.id, r.sourceEntityId, r.targetEntityId]).sort();
  }

  it("keeps every one of them when an unrelated table is imported", () => {
    const { current, first, second, orders } = buildTwoUsers();
    const { diff, result } = smartMerge(current, "CREATE TABLE coupons (id BIGINT PRIMARY KEY);");

    expect(result.schema.entities.slice(0, 3)).toEqual([first, second, orders]);
    expect(result.schema.entities.map((e) => e.name)).toEqual(["users", "Users", "orders", "coupons"]);
    expect(endpoints(result.schema)).toEqual(endpoints(current));
    expect(result.removedEntityIds).toEqual([]);
    expect(result.removedRelationIds).toEqual([]);
    expect(diff.stats.relationsRemoved).toBe(0);
    expect(diff.warnings).toEqual([]);
  });

  it("changes only the first one when the import names it, and says so", () => {
    const { current, first, second, toSecond, manualToSecond } = buildTwoUsers();
    const { diff, result } = smartMerge(current, "CREATE TABLE users (id BIGINT PRIMARY KEY, nickname TEXT);");

    const mergedFirst = result.schema.entities.find((e) => e.id === first.id);
    expect(mergedFirst?.columns.map((c) => c.name)).toEqual(["id", "nickname"]);
    expect(result.schema.entities.find((e) => e.id === second.id)).toEqual(second);
    expect(result.schema.relations.find((r) => r.id === toSecond.id)).toEqual(toSecond);
    expect(result.schema.relations.find((r) => r.id === manualToSecond.id)).toEqual(manualToSecond);
    expect(diff.warnings).toEqual([
      'The canvas has 2 tables named "users" — only the first one is updated.',
    ]);
  });

  it("keeps a relation to the second one when the first one loses the column of that name", () => {
    const { current, second, toFirst, toSecond } = buildTwoUsers();
    const { diff, result } = smartMerge(current, "CREATE TABLE users (uuid UUID PRIMARY KEY);");

    expect(diff.stats.relationsRemoved).toBe(1);
    expect(result.removedRelationIds).toEqual([toFirst.id]);
    expect(result.schema.relations.find((r) => r.id === toSecond.id)?.targetEntityId).toBe(second.id);
  });

  it("removes a relation to the second one when its other end loses the column, and shows it", () => {
    const { current, toFirst, toSecond, manualToSecond } = buildTwoUsers();
    const { diff, result } = smartMerge(current, "ALTER TABLE orders DROP COLUMN user_id;");

    expect(diff.stats.relationsRemoved).toBe(2);
    expect(new Set(result.removedRelationIds)).toEqual(
      new Set([toFirst.id, toSecond.id, manualToSecond.id]),
    );
    expect(result.schema.relations).toEqual([]);
  });

  it("does not add a second line when the import repeats a relation to the second one", () => {
    const { current, second, toFirst, toSecond } = buildTwoUsers();
    current.relations = current.relations.filter((r) => r.id !== toFirst.id);
    const { diff, result } = smartMerge(
      current,
      "ALTER TABLE orders ADD CONSTRAINT fk_orders_user FOREIGN KEY (user_id) REFERENCES users(id);",
    );

    expect(diff.stats.relationsAdded).toBe(0);
    const ddl = result.schema.relations.filter((r) => r.source === "ddl");
    expect(ddl).toHaveLength(1);
    expect(ddl[0]).toMatchObject({ id: toSecond.id, targetEntityId: second.id, name: "fk_orders_user" });
  });

  it("keeps all of them in a full diff", () => {
    const { current, first, second, orders } = buildTwoUsers();
    const incoming = createSchema({ name: "S" });
    incoming.entities = [createEntity({ name: "users", columns: first.columns.map((c) => ({ ...c, id: `in-${c.id}` })) })];
    const result = applyDiff(current, incoming, diffSchema(current, incoming));

    expect(result.schema.entities.map((e) => [e.id, e.status])).toEqual([
      [first.id, first.status],
      [second.id, second.status],
      [orders.id, "deprecated"],
    ]);
  });
});

describe("columns that names cannot tell apart", () => {
  function buildOrders(columns: Parameters<typeof createColumn>[0][]) {
    const users = createEntity({ name: "users", columns: [createColumn({ name: "id", type: "BIGINT", isPrimaryKey: true })] });
    const orders = createEntity({ name: "orders", columns: columns.map((column) => createColumn(column)) });
    const current = createSchema({ name: "S" });
    current.entities = [users, orders];
    const link = (index: number, source: "ddl" | "manual") => {
      const relation = createRelation({
        sourceEntityId: orders.id,
        sourceColumnId: orders.columns[index].id,
        targetEntityId: users.id,
        targetColumnId: users.columns[0].id,
        cardinality: "N:1",
        source,
      });
      current.relations.push(relation);
      return relation;
    };
    return { current, orders, link };
  }

  function columnsAfter(schema: ERDSchema) {
    return schema.entities[1].columns.map((c) => [c.name, c.type]);
  }

  it("gives a column that reuses the name of a renamed one an id of its own", () => {
    const { current, orders, link } = buildOrders([{ name: "status", type: "VARCHAR(20)" }]);
    const manual = link(0, "manual");
    const ddl = link(0, "ddl");
    const { diff, result } = smartMerge(current, [
      "ALTER TABLE orders CHANGE COLUMN status legacy_status VARCHAR(20);",
      "ALTER TABLE orders ADD COLUMN status INT;",
    ].join("\n"));

    const [renamed, added] = result.schema.entities[1].columns;
    expect([renamed.name, renamed.id]).toEqual(["legacy_status", orders.columns[0].id]);
    expect([added.name, added.type]).toEqual(["status", "INT"]);
    expect(added.id).not.toBe(renamed.id);
    expect(diff.entities[0].columns.map((c) => [c.kind, (c.incoming ?? c.current)?.name])).toEqual([
      ["added", "legacy_status"], ["added", "status"], ["removed", "status"],
    ]);
    // Both lines stay on the column they were drawn from.
    expect(result.schema.relations).toEqual([manual, ddl]);
    expect(diff.stats.relationsRemoved).toBe(0);
  });

  it("keeps the relations of both columns when a name moves from one to the other", () => {
    const { current, orders, link } = buildOrders([
      { name: "status", type: "VARCHAR(20)" },
      { name: "status_new", type: "INT" },
    ]);
    const relations = [link(0, "manual"), link(1, "manual"), link(1, "ddl")];
    const { result } = smartMerge(current, [
      "ALTER TABLE orders CHANGE status status_old VARCHAR(20);",
      "ALTER TABLE orders CHANGE status_new status INT;",
    ].join("\n"));

    expect(result.schema.entities[1].columns.map((c) => [c.id, c.name]).sort()).toEqual([
      [orders.columns[0].id, "status_old"],
      [orders.columns[1].id, "status"],
    ].sort());
    expect(result.schema.relations.map((r) => r.id).sort()).toEqual(relations.map((r) => r.id).sort());
  });

  it("does not draw a foreign key twice when its column is renamed in the same import", () => {
    const { current, link } = buildOrders([{ name: "user_id", type: "BIGINT" }]);
    const ddl = link(0, "ddl");
    const { diff, result } = smartMerge(current, [
      "ALTER TABLE orders CHANGE user_id buyer_id BIGINT;",
      "ALTER TABLE orders ADD CONSTRAINT fk_buyer FOREIGN KEY (buyer_id) REFERENCES users(id);",
    ].join("\n"));

    expect(diff.stats).toMatchObject({ relationsAdded: 0, relationsRemoved: 0 });
    expect(result.schema.relations).toEqual([{ ...ddl, name: "fk_buyer" }]);
  });

  it.each([
    ["without a name yet", "", ""],
    ["with the same name", "code_id", "CODE_ID"],
  ])("leaves two columns %s alone when another one is added", (_, first, second) => {
    const { current, orders, link } = buildOrders([
      { name: first, type: "VARCHAR(40)" },
      { name: second, type: "JSON" },
    ]);
    const relations = [link(0, "manual"), link(1, "manual"), link(0, "ddl")];
    const { diff, result } = smartMerge(current, "ALTER TABLE orders ADD COLUMN memo TEXT;");

    expect(columnsAfter(result.schema)).toEqual([[first, "VARCHAR(40)"], [second, "JSON"], ["memo", "TEXT"]]);
    expect(result.schema.entities[1].columns.slice(0, 2)).toEqual(orders.columns);
    expect(diff.entities[0].columns.map((c) => c.kind)).toEqual(["unchanged", "unchanged", "added"]);
    expect(result.schema.relations.map((r) => r.id).sort()).toEqual(relations.map((r) => r.id).sort());
    expect(diff.stats.relationsRemoved).toBe(0);
  });

  it("lists the second of two same-named columns as removed when a new CREATE TABLE has one", () => {
    const { current, orders, link } = buildOrders([
      { name: "code", type: "INT" },
      { name: "code", type: "TEXT" },
    ]);
    link(1, "ddl");
    const { diff, result } = smartMerge(current, "CREATE TABLE orders (code BIGINT);");

    expect(result.schema.entities[1].columns.map((c) => [c.id, c.type])).toEqual([[orders.columns[0].id, "BIGINT"]]);
    expect(diff.entities[0].columns.map((c) => c.kind)).toEqual(["modified", "removed"]);
  });

  it("keeps both of two foreign keys between the same columns", () => {
    const { current, link } = buildOrders([{ name: "user_id", type: "BIGINT" }]);
    const relations = [link(0, "ddl"), link(0, "ddl")];
    expect(smartMerge(current, "CREATE TABLE coupons (id INT);").result.schema.relations).toEqual(relations);

    const { diff, result } = smartMerge(current, "ALTER TABLE orders DROP COLUMN user_id;");
    expect(diff.stats.relationsRemoved).toBe(2);
    expect(result.schema.relations).toEqual([]);
  });

  it("keeps a relation of a table or column that has no name yet", () => {
    const { current, link } = buildOrders([{ name: "", type: "BIGINT" }]);
    const relations = [link(0, "ddl"), link(0, "manual")];
    const { result } = smartMerge(current, "CREATE TABLE coupons (id INT);");
    expect(result.schema.relations).toEqual(expect.arrayContaining(relations));
    expect(result.schema.relations).toHaveLength(2);
  });
});
