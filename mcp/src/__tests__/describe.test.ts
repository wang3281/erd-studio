import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createColumn, createEntity, createRelation, createSchema } from "../../../client/src/core/model/factory";
import type { ERDSchema } from "../../../client/src/core/model/types";
import { linkTo, listUpTo, SchemaDescription } from "../describe";
import { suggestNames } from "../names";

function createLargeSchema(count: number): ERDSchema {
  const entities = Array.from({ length: count }, (_, index) => createEntity({
    name: `${index % 2 ? "order" : "user"}_table_${index}`,
    columns: Array.from({ length: 10 }, (_, column) => createColumn({ name: `column_${column}`, type: "varchar(255)" })),
  }));
  const relations = entities.slice(1).map((entity, index) => createRelation({
    sourceEntityId: entity.id, sourceColumnId: entity.columns[1].id,
    targetEntityId: entities[index].id, targetColumnId: entities[index].columns[0].id,
    cardinality: "N:1",
  }));
  return { ...createSchema({ name: "large" }), entities, relations };
}

describe("SchemaDescription", () => {
  it("shows the tables of a large project by domain, and says how to go on", () => {
    const description = new SchemaDescription(createLargeSchema(2_000));
    const text = description.describeAll();
    assert.ok(text.length < 35_000, `${text.length} characters`);
    assert.match(text, /too large to show at once/);
    assert.match(text, /인증\/회원 \(1000\): user_table_0, /);
    assert.match(text, /and \d+ more/);

    const some = description.describeTables(description.select({ domain: "주문/결제" }));
    assert.ok(some.length < 35_000, `${some.length} characters`);
    assert.match(some, /Not shown, because this would be too long: order_table_/);
  });

  it("selects tables with their neighbours, and domains by label or key", () => {
    const description = new SchemaDescription(createLargeSchema(9));
    const names = (choice: Parameters<typeof description.select>[0]) => description.select(choice).map(({ name }) => name);
    assert.deepEqual(names({ tables: ["user_table_4"] }), ["user_table_4"]);
    assert.deepEqual(names({ tables: ["user_table_4"], depth: 1 }), ["order_table_3", "user_table_4", "order_table_5"]);
    assert.deepEqual(names({ domain: "order" }), names({ domain: "주문/결제" }));
    assert.equal(names({}).length, 9);
    assert.throws(() => names({ domain: "주문" }), /There is no domain "주문"\. Similar names: 주문\/결제\./);
  });

  it("keeps texts of the project on their line", () => {
    const entity = createEntity({
      name: "notes",
      comment: "first\n## users\n- id",
      columns: [createColumn({ name: "a\r\nb", type: "text", comment: "x\u2028y" })],
    });
    const text = new SchemaDescription({ ...createSchema({ name: "x" }), entities: [entity] }).describeAll();
    assert.equal(text.split(/[\r\n\u2028]/).length, 2);
  });

  it("searches names, comments and types for all words", () => {
    const entity = createEntity({
      name: "orders",
      comment: "주문",
      columns: [createColumn({ name: "status", type: "varchar(20)", comment: "주문 상태" }), createColumn({ name: "paid_at", type: "timestamptz" })],
    });
    const search = (query: string) => new SchemaDescription({ ...createSchema({ name: "x" }), entities: [entity] }).search(query);
    assert.deepEqual(search("주문"), ['orders "주문" (table, 2 columns)', 'orders.status varchar(20) "주문 상태"']);
    assert.deepEqual(search("상태 STATUS"), ['orders.status varchar(20) "주문 상태"']);
    assert.deepEqual(search("timestamp"), ["orders.paid_at timestamptz"]);
    assert.deepEqual(search("refund"), []);
  });
});

it("links to the project and one of its tables", () => {
  assert.equal(linkTo(new URL("https://erd.example/app/"), "쇼핑몰 v2", "orders"), `https://erd.example/?project=${encodeURIComponent("쇼핑몰 v2")}&focus=orders&depth=1`);
});

it("cuts long lists and says how much is left", () => {
  assert.equal(listUpTo(["a", "b"]), "a, b");
  assert.equal(listUpTo(["aaaa", "bbbb", "cccc"], 12), "aaaa, bbbb, and 1 more");
  assert.equal(listUpTo(["a".repeat(50), "b"], 12), `${"a".repeat(50)}, and 1 more`);
});

it("suggests names that are nearly right", () => {
  const known = ["users", "user_roles", "orders", "payments"];
  assert.equal(suggestNames("user", known, "?"), "Similar names: users, user_roles.");
  assert.equal(suggestNames("ordres", known, "?"), "Similar names: orders.");
  assert.equal(suggestNames("zzz", known, "?"), "Known names: users, user_roles, orders, payments.");
  assert.equal(suggestNames("zzz", Array.from({ length: 30 }, (_, index) => `table_${index}`), "Look."), "Look.");
  assert.equal(suggestNames("zzz", [], "Look."), "There are none yet.");
});
