import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type * as z from "zod/v4";
import { createSchema } from "../../../client/src/core/model/factory";
import { getRelationFlow } from "../../../client/src/core/model/graph";
import { getPrimaryKeyColumns } from "../../../client/src/core/model/keys";
import type { ERDSchema, Relation } from "../../../client/src/core/model/types";
import { SchemaDescription } from "../describe";
import { applyOperations, operationSchema } from "../edit";

type Operation = z.input<typeof operationSchema>;
const edit = (schema: ERDSchema, ...operations: Operation[]) =>
  applyOperations(schema, operations.map((operation) => operationSchema.parse(operation))).schema;
const id = { name: "id", type: "bigint", primary_key: true } as const;

const shop = edit(
  createSchema({ name: "shop" }),
  { op: "add_table", table: "users", columns: [id, { name: "email", type: "varchar(255)", nullable: false, unique: true }] },
  { op: "add_table", table: "orders", columns: [id, { name: "user_id", type: "bigint", nullable: false }, { name: "total", type: "int", default: "0" }] },
  { op: "add_relation", table: "orders", column: "user_id", to_table: "users", on_delete: "CASCADE" },
);
const table = (schema: ERDSchema, name: string) => {
  const found = schema.entities.find((entity) => entity.name === name);
  assert.ok(found, `table ${name}`);
  return found;
};
const column = (schema: ERDSchema, tableName: string, name: string) => {
  const found = table(schema, tableName).columns.find((candidate) => candidate.name === name);
  assert.ok(found, `column ${tableName}.${name}`);
  return found;
};
const columnNames = (schema: ERDSchema, name: string) => table(schema, name).columns.map((candidate) => candidate.name);
const keyNames = (schema: ERDSchema, name: string) => getPrimaryKeyColumns(table(schema, name).columns).map((candidate) => candidate.name);
const describeAll = (schema: ERDSchema) => new SchemaDescription(schema).describeAll();

describe("applyOperations", () => {
  it("builds tables and relations as people would in the app", () => {
    assert.equal(describeAll(shop), [
      "## users [인증/회원]",
      "- id bigint PK",
      "- email varchar(255) NOT NULL UNIQUE",
      "Referenced by orders.user_id -> id",
      "",
      "## orders [주문/결제]",
      "- id bigint PK",
      "- user_id bigint NOT NULL -> users.id (N:1, ON DELETE CASCADE)",
      "- total int DEFAULT 0",
    ].join("\n"));
    assert.equal(shop.relations[0].source, "manual");
    assert.equal(column(shop, "orders", "user_id").isForeignKey, true);
    assert.equal(column(shop, "users", "id").nullable, false);
    const [users, orders] = shop.entities;
    const isApart = users.position.x + users.width <= orders.position.x || orders.position.x + orders.width <= users.position.x ||
      users.position.y + users.height <= orders.position.y || orders.position.y + orders.height <= users.position.y;
    assert.ok(isApart, "tables of a new diagram must not lie on each other");
  });

  it("leaves everything else alone, and the project that it was given", () => {
    const before = structuredClone(shop);
    const after = edit(shop, { op: "add_table", table: "coupons", columns: [id] }, { op: "update_column", table: "orders", column: "total", type: "bigint" });
    assert.deepEqual(shop, before);
    assert.equal(table(after, "users"), table(shop, "users"));
    assert.deepEqual(table(after, "orders").position, table(shop, "orders").position);
    assert.equal(column(after, "orders", "total").id, column(shop, "orders", "total").id);
    assert.equal(after.relations, shop.relations);
  });

  it("sets, keeps and clears the properties of a table", () => {
    const styled = edit(shop, { op: "update_table", table: "orders", comment: "주문", domain: "판매", color: "#1d4ed8", status: "deprecated" });
    assert.deepEqual(
      (({ comment, domain, headerColor, status }) => ({ comment, domain, headerColor, status }))(table(styled, "orders")),
      { comment: "주문", domain: "판매", headerColor: "#1d4ed8", status: "deprecated" },
    );
    const cleared = table(edit(styled, { op: "update_table", table: "orders", new_name: "purchases", comment: "", domain: "", color: "", status: "none" }), "purchases");
    assert.equal(cleared.comment ?? cleared.domain ?? cleared.headerColor ?? cleared.status, undefined);
    assert.equal(edit(styled, { op: "update_table", table: "orders", new_name: "purchases" }).relations.length, 1);
  });

  it("puts columns where they are wanted", () => {
    const text = { op: "add_column", table: "orders", type: "text" } as const;
    assert.deepEqual(columnNames(edit(shop, { ...text, column: "note" }), "orders"), ["id", "user_id", "total", "note"]);
    assert.deepEqual(columnNames(edit(shop, { ...text, column: "note", after: "id" }), "orders"), ["id", "note", "user_id", "total"]);
    assert.deepEqual(columnNames(edit(shop, { ...text, column: "note", after: "" }), "orders"), ["note", "id", "user_id", "total"]);
    assert.deepEqual(columnNames(edit(shop, { op: "update_column", table: "orders", column: "id", after: "total" }), "orders"), ["user_id", "total", "id"]);
  });

  it("sets, keeps and clears the properties of a column", () => {
    const marks = ({ nullable, isUnique, isAutoIncrement, defaultValue, comment }: ReturnType<typeof column>) =>
      [nullable, isUnique ?? false, isAutoIncrement ?? false, defaultValue, comment];
    const all = { nullable: false, unique: true, auto_increment: true, default: "7", comment: "순번" } as const;
    const none = { nullable: true, unique: false, auto_increment: false, default: "", comment: "" } as const;
    const set = edit(shop, { op: "update_column", table: "orders", column: "total", ...all });
    assert.deepEqual(marks(column(set, "orders", "total")), [false, true, true, "7", "순번"]);
    assert.deepEqual(marks(column(edit(set, { op: "update_column", table: "orders", column: "total", type: "bigint" }), "orders", "total")), [false, true, true, "7", "순번"]);
    assert.deepEqual(marks(column(edit(set, { op: "update_column", table: "orders", column: "total", ...none }), "orders", "total")), [true, false, false, undefined, undefined]);
    const added = edit(
      shop,
      { op: "add_column", table: "orders", column: "number", type: "int", ...all },
      { op: "add_table", table: "counters", columns: [{ name: "number", type: "int", ...all }, { name: "plain", type: "int" }] },
    );
    assert.deepEqual(marks(column(added, "orders", "number")), [false, true, true, "7", "순번"]);
    assert.deepEqual(marks(column(added, "counters", "number")), [false, true, true, "7", "순번"]);
    assert.deepEqual(marks(column(added, "counters", "plain")), [true, false, false, undefined, undefined]);
  });

  it("keeps the primary key in order", () => {
    const links = edit(shop, {
      op: "add_table",
      table: "links",
      columns: [{ name: "a", type: "int", primary_key: true }, { name: "b", type: "int" }, { name: "c", type: "int", primary_key: true }],
    });
    assert.deepEqual(keyNames(links, "links"), ["a", "c"]);
    assert.deepEqual(keyNames(edit(links, { op: "update_column", table: "links", column: "b", primary_key: true }), "links"), ["a", "b", "c"]);
    assert.deepEqual(keyNames(edit(links, { op: "update_column", table: "links", column: "a", primary_key: false }), "links"), ["c"]);
    assert.deepEqual(keyNames(edit(links, { op: "delete_column", table: "links", column: "a" }), "links"), ["c"]);
    // Moving a column in the table does not change the key.
    const moved = edit(links, { op: "update_column", table: "links", column: "a", after: "c" });
    assert.deepEqual(columnNames(moved, "links"), ["b", "c", "a"]);
    assert.deepEqual(keyNames(moved, "links"), ["a", "c"]);
    assert.deepEqual(keyNames(edit(moved, { op: "update_column", table: "links", column: "b", primary_key: true }), "links"), ["a", "c", "b"]);
  });

  it("changes relations in place, and their direction with the cardinality", () => {
    const ends = { table: "orders", column: "user_id", to_table: "users" } as const;
    const changed = edit(shop, { op: "update_relation", ...ends, on_delete: "NONE", on_update: "CASCADE" }).relations;
    assert.equal(changed.length, 1);
    assert.equal(changed[0].id, shop.relations[0].id);
    assert.deepEqual([changed[0].onDelete, changed[0].onUpdate], [undefined, "CASCADE"]);

    // As the app stores a relation that is drawn from the parent to the child.
    const { sourceEntityId, sourceColumnId, targetEntityId, targetColumnId } = shop.relations[0];
    const drawnBackwards: ERDSchema = {
      ...shop,
      relations: [{
        ...shop.relations[0], cardinality: "1:N",
        sourceEntityId: targetEntityId, sourceColumnId: targetColumnId, targetEntityId: sourceEntityId, targetColumnId: sourceColumnId,
      }],
    };
    assert.equal(describeAll(drawnBackwards), describeAll(shop));
    const oneToOne = edit(drawnBackwards, { op: "update_relation", ...ends, cardinality: "1:1" });
    assert.equal(getRelationFlow(oneToOne.relations[0], oneToOne).childEntityId, table(shop, "orders").id);
    assert.equal(oneToOne.relations[0].onDelete, "CASCADE");
    assert.equal(edit(drawnBackwards, { op: "delete_relation", ...ends }).relations.length, 0);
  });

  describe("1:1 relations", () => {
    const flowOf = (schema: ERDSchema, relation = schema.relations[0]) => {
      const { childEntityId, parentEntityId } = getRelationFlow(relation, schema);
      const nameOf = (tableId: string) => schema.entities.find(({ id: candidate }) => candidate === tableId)?.name;
      return `${nameOf(childEntityId)} -> ${nameOf(parentEntityId)}`;
    };
    const people = edit(shop, { op: "add_table", table: "profiles", columns: [id, { name: "user_id", type: "bigint" }] });
    const ends = { table: "profiles", column: "user_id", to_table: "users" } as const;
    const link = (schema: ERDSchema) => schema.relations.at(-1)!;

    it("point where the operation says, whatever their columns look like", () => {
      const linked = edit(people, { op: "add_relation", ...ends, cardinality: "1:1" });
      assert.equal(flowOf(linked, link(linked)), "profiles -> users");
      assert.equal(link(linked).source, "manual");
      // Both ends are primary keys. The app would take the first for the parent.
      const shared = edit(people, { op: "add_relation", table: "profiles", column: "id", to_table: "users", cardinality: "1:1" });
      assert.equal(flowOf(shared, link(shared)), "profiles -> users");
      assert.match(describeAll(shared), /## profiles[^]*- id bigint PK -> users\.id \(1:1\)/);
      const other = edit(people, { op: "add_relation", table: "users", column: "id", to_table: "profiles", cardinality: "1:1" });
      assert.equal(flowOf(other, link(other)), "users -> profiles");
    });

    it("do not turn when the keys of their tables change", () => {
      const linked = edit(people, { op: "add_relation", ...ends, cardinality: "1:1" });
      const changed = edit(linked, { op: "update_column", table: "profiles", column: "user_id", primary_key: true }, { op: "update_column", table: "profiles", column: "id", primary_key: false });
      assert.equal(flowOf(changed, link(changed)), "profiles -> users");
      assert.equal(link(changed).id, link(linked).id);
      // Drawn by hand from the parent. It has to stay drawn by hand, because an import takes away what is not in the SQL otherwise.
      const { sourceEntityId, sourceColumnId, targetEntityId, targetColumnId, ...rest } = link(linked);
      const drawn: ERDSchema = {
        ...people,
        relations: [{ ...rest, sourceEntityId: targetEntityId, sourceColumnId: targetColumnId, targetEntityId: sourceEntityId, targetColumnId: sourceColumnId }],
      };
      assert.equal(flowOf(drawn), "profiles -> users");
      const turned = edit(drawn, { op: "update_column", table: "profiles", column: "user_id", primary_key: true });
      assert.equal(flowOf(turned), "profiles -> users");
      assert.equal(turned.relations[0].source, "manual");
    });
  });

  it("keeps what an update of a relation does not name", () => {
    const named: ERDSchema = { ...shop, relations: shop.relations.map((relation): Relation => ({ ...relation, name: "fk_orders_user", source: "ddl" })) };
    const more = edit(named, { op: "add_column", table: "orders", column: "parent_id", type: "bigint" }, { op: "add_relation", table: "orders", column: "parent_id", to_table: "orders" });
    const ends = { table: "orders", column: "user_id", to_table: "users" } as const;
    for (const change of [{ on_delete: "RESTRICT" }, { cardinality: "1:1" }, { cardinality: "N:M" }] as const) {
      const [changed, last] = edit(more, { op: "update_relation", ...ends, ...change }).relations;
      assert.deepEqual([changed.id, changed.name, changed.source], [shop.relations[0].id, "fk_orders_user", "ddl"], JSON.stringify(change));
      assert.equal(last, more.relations[1]);
    }
    assert.equal(edit(more, { op: "update_relation", ...ends, cardinality: "1:1" }).relations[0].onDelete, "CASCADE");
  });

  it("marks foreign key columns of 1:1 and N:1 relations, but not of N:M", () => {
    const ends = { table: "orders", column: "user_id", to_table: "users" } as const;
    const isMarked = (schema: ERDSchema) => column(schema, "orders", "user_id").isForeignKey;
    const many = edit(shop, { op: "update_relation", ...ends, cardinality: "N:M" });
    assert.equal(isMarked(many), false);
    assert.equal(isMarked(edit(many, { op: "update_relation", ...ends, cardinality: "N:1" })), true);
    assert.equal(isMarked(edit(many, { op: "update_relation", ...ends, cardinality: "1:1" })), true);
    const suggested: ERDSchema = {
      ...shop,
      entities: many.entities,
      relations: shop.relations.map((relation) => ({ ...relation, onDelete: undefined, source: "inferred" })),
    };
    const confirmed = edit(suggested, { op: "update_relation", ...ends, on_delete: "SET NULL" });
    assert.equal(isMarked(confirmed), true);
    assert.equal(confirmed.relations[0].source, "manual");
  });

  it("takes relations and their foreign key marks away with a table, a column or a relation", () => {
    for (const operation of [
      { op: "delete_table", table: "users" },
      { op: "delete_relation", table: "orders", column: "user_id", to_table: "users", to_column: "id" },
    ] as const) {
      const after = edit(shop, operation);
      assert.deepEqual(after.relations, []);
      assert.equal(column(after, "orders", "user_id").isForeignKey, false);
    }
    const { schema, notes } = applyOperations(shop, [{ op: "delete_column", table: "orders", column: "user_id" }]);
    assert.deepEqual(columnNames(schema, "orders"), ["id", "total"]);
    assert.deepEqual(notes, ['The relation orders.user_id -> users.id went with the column "orders.user_id".']);

    const twice = edit(shop, { op: "add_table", table: "people", columns: [id] }, { op: "add_relation", table: "orders", column: "user_id", to_table: "people" });
    assert.equal(column(edit(twice, { op: "delete_table", table: "people" }), "orders", "user_id").isForeignKey, true);
  });

  it("confirms what the app only suggested", () => {
    for (const source of ["inferred", "ai"] as const) {
      const suggested: ERDSchema = { ...shop, relations: shop.relations.map((relation) => ({ ...relation, onDelete: undefined, source })) };
      assert.match(describeAll(suggested), /users\.id \(N:1, suggestion, not confirmed\)/);
      const { relations } = edit(suggested, { op: "add_relation", table: "orders", column: "user_id", to_table: "users" });
      assert.deepEqual(relations.map((relation) => relation.source), ["manual"]);
    }
  });

  it("confirms a suggestion with what it says", () => {
    const ends = { table: "orders", column: "user_id", to_table: "users" } as const;
    const suggest = (changes: Partial<Relation>): ERDSchema => ({ ...shop, relations: [{ ...shop.relations[0], source: "ai", ...changes }] });
    const [confirmed] = edit(suggest({ cardinality: "1:1" }), { op: "add_relation", ...ends }).relations;
    assert.deepEqual([confirmed.id, confirmed.source, confirmed.cardinality, confirmed.onDelete], [shop.relations[0].id, "manual", "1:1", "CASCADE"]);
    const [changed] = edit(suggest({ cardinality: "1:1" }), { op: "add_relation", ...ends, cardinality: "N:1", on_delete: "NONE" }).relations;
    assert.deepEqual([changed.cardinality, changed.onDelete], ["N:1", undefined]);

    const { sourceEntityId, sourceColumnId, targetEntityId, targetColumnId } = shop.relations[0];
    const fromParent = suggest({ cardinality: "1:N", sourceEntityId: targetEntityId, sourceColumnId: targetColumnId, targetEntityId: sourceEntityId, targetColumnId: sourceColumnId });
    assert.equal(describeAll(edit(fromParent, { op: "add_relation", ...ends })), describeAll(shop));
  });

  it("changes the confirmed relation, where an older version has left a guess next to it", () => {
    const [relation] = shop.relations;
    const leftover: ERDSchema = { ...shop, relations: [{ ...relation, id: "guess", source: "inferred", onDelete: undefined }, { ...relation, name: "fk_mine", cardinality: "1:1" }] };
    const [changed, ...others] = edit(leftover, { op: "update_relation", table: "orders", column: "user_id", to_table: "users", on_update: "CASCADE" }).relations;
    assert.deepEqual(others, []);
    assert.deepEqual(changed, { ...relation, name: "fk_mine", cardinality: "1:1", onUpdate: "CASCADE" });
  });

  it("refuses what does not fit, and says why", () => {
    const refused: Array<[Operation, RegExp]> = [
      [{ op: "add_table", table: "Users" }, /already a table "users"/],
      [{ op: "add_table", table: "x", columns: [id, { ...id, name: "ID" }] }, /already a column "id"/],
      [{ op: "add_table" }, /operations\[0\] \(add_table\): needs table/],
      [{ op: "delete_table", table: "users", column: "id" }, /does not take column\. It takes table$/],
      [{ op: "update_table", table: "users" }, /changes nothing\. Give at least one of new_name/],
      [{ op: "update_relation", table: "orders", column: "user_id", to_table: "users", to_column: "id" }, /changes nothing/],
      [{ op: "add_column", table: "order", column: "x", type: "int" }, /no table "order"\. Similar names: orders\./],
      [{ op: "add_column", table: "orders", column: "TOTAL", type: "int" }, /already a column "total"/],
      [{ op: "add_column", table: "orders", column: "x", type: "int", after: "y" }, /"orders" has no column "y"/],
      [{ op: "update_column", table: "orders", column: "user", new_name: "x" }, /Similar names: user_id\./],
      [{ op: "update_column", table: "orders", column: "id", nullable: true }, /cannot be nullable/],
      [{ op: "update_column", table: "orders", column: "id", new_name: "total" }, /already a column "total"/],
      [{ op: "add_relation", table: "orders", column: "user_id", to_table: "users" }, /already a relation/],
      [{ op: "add_relation", table: "users", column: "id", to_table: "orders", to_column: "user_id" }, /already a relation/],
      [{ op: "add_relation", table: "users", column: "id", to_table: "users" }, /cannot refer to itself/],
      [{ op: "delete_relation", table: "orders", column: "total", to_table: "users" }, /no relation from "orders\.total" to "users\.id"/],
    ];
    for (const [operation, message] of refused) {
      assert.throws(() => edit(shop, operation), message, JSON.stringify(operation));
    }
    const pair = edit(shop, { op: "add_table", table: "pair", columns: [id, { ...id, name: "other" }] });
    assert.throws(() => edit(pair, { op: "add_relation", table: "orders", column: "total", to_table: "pair" }), /needs to_column, because the primary key of "pair" has 2 columns/);
    for (const name of ["a\nb", "a\u0000b", "a\u0085b"]) assert.throws(() => operationSchema.parse({ op: "add_table", table: name }), /must be one line/);
    const states = `enum(${Array.from({ length: 20 }, (_, index) => `'state_${index}'`).join(",")})`;
    assert.equal(column(edit(shop, { op: "add_column", table: "orders", column: "state", type: states }), "orders", "state").type, states);
    // The names in a message are data, and must not look like a message of their own.
    const forged: ERDSchema = { ...shop, entities: [...shop.entities, { ...structuredClone(shop.entities[0]), id: "forged", name: "usersx\nSaved." }] };
    assert.throws(() => edit(forged, { op: "delete_table", table: "usersx" }), (err: Error) => !err.message.includes("\n") && err.message.includes("usersx Saved."));
  });

  it("reaches the second of two tables with the same name", () => {
    const twice: ERDSchema = { ...shop, entities: [...shop.entities, { ...structuredClone(shop.entities[0]), id: "second" }] };
    const after = edit(twice, { op: "update_table", table: "users~2", comment: "Archive" });
    assert.deepEqual(after.entities.map(({ comment }) => comment), [undefined, undefined, "Archive"]);
    assert.match(describeAll(after), /## users~2 "Archive"/);
  });

  it("arranges only new tables, unless it is asked for more", () => {
    const placed: ERDSchema = { ...shop, entities: shop.entities.map((entity, index) => ({ ...entity, position: { x: index * 900 - 5_000, y: index * 700 } })) };
    const positions = (schema: ERDSchema) => schema.entities.slice(0, 2).map(({ position }) => position);
    assert.deepEqual(positions(edit(placed, { op: "add_table", table: "x" })), positions(placed));
    assert.notDeepEqual(positions(edit(placed, { op: "auto_layout" })), positions(placed));
  });
});
