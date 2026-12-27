import { describe, expect, it } from "vitest";
import { createColumn, createEntity, createRelation } from "../../model/factory";
import { selectCandidates, typeFamilies } from "../candidates";

const canShare = (a: string, b: string) => typeFamilies(a)?.some((family) => typeFamilies(b)?.includes(family));

describe("typeFamilies", () => {
  it.each([
    ["INT", "bigint(20) unsigned"], ["serial", "integer"], ["NUMBER(10)", "NUMBER(18, 0)"], ["int8", "bigserial"], ["TINYINT(4)", "INT"],
    ["VARCHAR(20)", "character varying(255)"], ["text", "varchar"], ["VARCHAR2(20 CHAR)", "NCHAR(5)"],
    ["uuid", "CHAR(36)"], ["uniqueidentifier", "BINARY(16)"], ["RAW(16)", "varchar(32)"], ["date", "DATE"],
  ])("lets %s refer to %s", (a, b) => {
    expect(canShare(a, b)).toBe(true);
    expect(canShare(b, a)).toBe(true);
  });

  it.each([
    ["INT", "VARCHAR(20)"], ["BIGINT", "DECIMAL(18,2)"], ["INT", "TINYINT(1)"], ["INT", "interval"], ["INT", "timestamp"],
    ["uuid", "VARCHAR(255)"], ["VARCHAR(20)", "JSON"], ["date", "timestamptz"], ["VARCHAR(20)", "enum('a','b')"],
  ])("keeps %s and %s apart", (a, b) => {
    expect(canShare(a, b)).toBe(false);
    expect(canShare(b, a)).toBe(false);
  });

  it("does not guess about a type that it does not know", () => {
    expect(typeFamilies("customer_no")).toBeUndefined();
    expect(typeFamilies("int4range")).toBeUndefined();
    expect(typeFamilies("")).toBeUndefined();
  });
});

describe("selectCandidates", () => {
  it("keeps the keys and the columns without a relation that can hold one", () => {
    const users = createEntity({ name: "users", columns: [
      createColumn({ name: "id", type: "INT", isPrimaryKey: true }),
      createColumn({ name: "code", type: "UUID", isUnique: true }),
      createColumn({ name: "created", type: "TIMESTAMP" }),
    ] });
    const orders = createEntity({ name: "orders", columns: [
      createColumn({ name: "id", type: "INT", isPrimaryKey: true }),
      createColumn({ name: "user_id", type: "INT" }),
      createColumn({ name: "editor_id", type: "INT" }),
      createColumn({ name: "payer_id", type: "BIGINT" }),
      createColumn({ name: "user_code", type: "CHAR(36)" }),
      createColumn({ name: "agent", type: "agent_no" }),
      createColumn({ name: "title", type: "VARCHAR(100)" }),
      createColumn({ name: "amount", type: "DECIMAL(18,2)" }),
    ] });
    const [userId] = users.columns;
    const relations = [
      createRelation({ sourceEntityId: orders.id, sourceColumnId: orders.columns[1].id, targetEntityId: users.id, targetColumnId: userId.id, cardinality: "N:1" }),
      createRelation({ sourceEntityId: users.id, sourceColumnId: userId.id, targetEntityId: orders.id, targetColumnId: orders.columns[2].id, cardinality: "1:N" }),
    ];

    const [first, second] = selectCandidates([users, orders], relations);

    expect(first.keys.map(({ name }) => name)).toEqual(["id", "code"]);
    expect(first.columns.map(({ name }) => name)).toEqual(["id", "code"]);
    expect(first.linked.size).toBe(0);
    expect(second.columns.map(({ name }) => name)).toEqual(["id", "payer_id", "user_code", "agent"]);
  });

  it("keeps a key that has a relation and marks it", () => {
    const users = createEntity({ name: "users", columns: [createColumn({ name: "id", type: "INT", isPrimaryKey: true })] });
    const profiles = createEntity({ name: "profiles", columns: [createColumn({ name: "user_id", type: "INT", isPrimaryKey: true })] });
    const relation = createRelation({
      sourceEntityId: profiles.id, sourceColumnId: profiles.columns[0].id,
      targetEntityId: users.id, targetColumnId: users.columns[0].id, cardinality: "1:1",
    });

    const [, table] = selectCandidates([users, profiles], [relation]);

    expect(table.columns).toEqual(profiles.columns);
    expect(table.linked.has(profiles.columns[0].id)).toBe(true);
  });
});
