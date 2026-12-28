import { describe, expect, it } from "vitest";
import { createEcommerceSample } from "../../samples/ecommerce";
import { createColumn, createEntity, createRelation } from "../factory";
import type { Cardinality, Entity, Relation } from "../types";
import { findJoinPath, getNeighborhood, getRelationFlow, getTableLinks } from "../graph";

const sample = createEcommerceSample();
const id = (name: string) => sample.entities.find((entity) => entity.name === name)!.id;
const names = (ids: Iterable<string>) =>
  [...ids].map((entityId) => sample.entities.find((entity) => entity.id === entityId)!.name);

function pair(cardinality: Cardinality, foreignKeyOn: "source" | "target") {
  const make = (name: string, isForeignKey: boolean) =>
    createEntity({ name, columns: [createColumn({ name: "id", type: "INT", isForeignKey })] });
  const source = make("source", foreignKeyOn === "source");
  const target = make("target", foreignKeyOn === "target");
  const relation = createRelation({
    sourceEntityId: source.id,
    sourceColumnId: source.columns[0].id,
    targetEntityId: target.id,
    targetColumnId: target.columns[0].id,
    cardinality,
    source: "manual",
  });
  return { schema: { entities: [source, target], relations: [relation] }, source, target, relation };
}

describe("getRelationFlow", () => {
  it.each([
    ["N:1", "source", "target", "1 : N"],
    ["1:N", "target", "source", "1 : N"],
    ["1:1", "source", "target", "1 : 1"],
    ["1:1", "target", "source", "1 : 1"],
    ["N:M", "source", "target", "N : M"],
  ] as const)("%s with the FK on %s has %s as the parent", (cardinality, foreignKeyOn, parent, label) => {
    const { schema, relation, source, target } = pair(cardinality, foreignKeyOn);
    const flow = getRelationFlow(relation, schema);
    expect(flow.parentEntityId).toBe(parent === "source" ? source.id : target.id);
    expect(flow.label).toBe(label);
  });

  it("takes the primary key as the parent of a 1:1 relation without a FK mark", () => {
    const { schema, relation, source, target } = pair("1:1", "source");
    source.columns[0].isForeignKey = false;
    source.columns[0].isPrimaryKey = true;
    expect(getRelationFlow(relation, schema).parentEntityId).toBe(source.id);
    target.columns[0].isPrimaryKey = true;
    expect(getRelationFlow(relation, schema).parentEntityId).toBe(target.id);
  });

  it.each(["ddl", "ai", "inferred"] as const)("keeps the source of a 1:1 relation from %s as the child", (origin) => {
    const { schema, relation, source, target } = pair("1:1", "target");
    relation.source = origin;
    source.columns[0].isPrimaryKey = true;
    expect(getRelationFlow(relation, schema).parentEntityId).toBe(target.id);
  });

  it("does not search the list of tables for every 1:1 relation", () => {
    const pairs = Array.from({ length: 50 }, () => pair("1:1", "target"));
    let reads = 0;
    const entities = pairs.flatMap(({ schema }) => schema.entities)
      .map(({ id: entityId, ...entity }) => ({ ...entity, get id() { reads++; return entityId; } }));
    const relations = pairs.map(({ relation }) => relation);

    expect(relations.map((relation) => getRelationFlow(relation, { entities, relations }).parentEntityId))
      .toEqual(pairs.map(({ source }) => source.id));
    expect(reads).toBe(entities.length);
  });
});

describe("getTableLinks", () => {
  it("lists parents and children of orders", () => {
    const { upstream, downstream } = getTableLinks(sample, id("orders"));
    expect(names(upstream.map((link) => link.entityId))).toEqual(["users", "shipping_addresses"]);
    expect(names(downstream.map((link) => link.entityId))).toEqual(["order_items", "payments"]);
  });

  it("leaves out inferred relations when they are switched off", () => {
    const inferred = { ...sample, relations: sample.relations.map((relation): Relation => ({ ...relation, source: "inferred" })) };
    expect(getTableLinks(inferred, id("orders"), { showInferredRelations: false }))
      .toEqual({ upstream: [], downstream: [] });
  });
});

describe("getNeighborhood", () => {
  it("grows with depth", () => {
    expect(names(getNeighborhood(sample, id("orders"), 1).entityIds).sort())
      .toEqual(["order_items", "orders", "payments", "shipping_addresses", "users"]);
    expect(getNeighborhood(sample, id("orders"), 2).entityIds.size).toBe(7);
  });

  it("handles a self reference", () => {
    const table = createEntity({ name: "categories", columns: [createColumn({ name: "id", type: "INT" })] });
    const relation = createRelation({
      sourceEntityId: table.id, sourceColumnId: table.columns[0].id,
      targetEntityId: table.id, targetColumnId: table.columns[0].id,
      cardinality: "N:1", source: "ddl",
    });
    const result = getNeighborhood({ entities: [table], relations: [relation] }, table.id, 3);
    expect([...result.entityIds]).toEqual([table.id]);
    expect([...result.relationIds]).toEqual([relation.id]);
  });
});

describe("findJoinPath", () => {
  it("finds users → discount_coupons through the bridge tables, in both directions", () => {
    const path = findJoinPath(sample, id("users"), id("discount_coupons"))!;
    expect(names(path.order)).toEqual(["users", "orders", "order_items", "discount_coupons"]);
    expect(path.relationIds.size).toBe(3);
    expect(names(findJoinPath(sample, id("discount_coupons"), id("users"))!.order))
      .toEqual(["discount_coupons", "order_items", "orders", "users"]);
  });

  it("returns null for unconnected or unknown tables", () => {
    const island: Entity = createEntity({ name: "island" });
    const schema = { ...sample, entities: [...sample.entities, island] };
    expect(findJoinPath(schema, id("users"), island.id)).toBeNull();
    expect(findJoinPath(schema, id("users"), "nope")).toBeNull();
  });

  it("stays fast on a large chain", () => {
    const entities = Array.from({ length: 2_000 }, (_, index) =>
      createEntity({ name: `t${index}`, columns: [createColumn({ name: "id", type: "INT" })] }));
    const relations = entities.slice(1).map((entity, index) => createRelation({
      sourceEntityId: entity.id, sourceColumnId: entity.columns[0].id,
      targetEntityId: entities[index].id, targetColumnId: entities[index].columns[0].id,
      cardinality: "N:1", source: "ddl",
    }));
    expect(findJoinPath({ entities, relations }, entities[0].id, entities[1_999].id)!.order).toHaveLength(2_000);
  });
});
