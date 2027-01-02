import { describe, expect, it } from "vitest";
import { createEcommerceSample } from "../../samples/ecommerce";
import { createColumn, createEntity, createRelation } from "../factory";
import type { Cardinality, Entity, Relation } from "../types";
import { findJoinPath, getNeighborhood, getRelationFlow, getTableLinks, listJoinPaths } from "../graph";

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

describe("listJoinPaths", () => {
  const line = (from: string, to: string, source: Relation["source"] = "ddl") => createRelation({
    sourceEntityId: from, sourceColumnId: `${from}.${to}`, targetEntityId: to, targetColumnId: `${to}.id`, cardinality: "N:1", source,
  });
  const graph = (relations: Relation[]) => ({
    entities: [...new Set(relations.flatMap(({ sourceEntityId, targetEntityId }) => [sourceEntityId, targetEntityId]))].map((entityId) => ({ id: entityId })),
    relations,
  });

  it("lists every path that is as short as the first, once each", () => {
    const schema = graph([
      line("loans", "members"), line("loans", "books"), line("loans", "books"), line("reservations", "members"), line("reservations", "books"),
      // A longer way round.
      line("loans", "branches"), line("cities", "branches"), line("reservations", "cities"),
      line("loans", "loans"),
    ]);
    expect(listJoinPaths(schema, "loans", "reservations", 10)).toEqual([["loans", "members", "reservations"], ["loans", "books", "reservations"]]);
    expect(listJoinPaths(schema, "loans", "reservations", 1)).toEqual([["loans", "members", "reservations"]]);
    expect(listJoinPaths(schema, "loans", "loans", 10)).toEqual([["loans"]]);
  });

  it("leaves suggestions out if asked to", () => {
    const schema = graph([line("a", "b"), line("b", "d"), line("a", "c", "inferred"), line("c", "d")]);
    expect(listJoinPaths(schema, "a", "d", 10)).toHaveLength(2);
    expect(listJoinPaths(schema, "a", "d", 10, { showInferredRelations: false })).toEqual([["a", "b", "d"]]);
  });

  it("matches the first path across tied routes, shuffled relations and parallel edges", () => {
    const edges = [line("a", "b"), line("a", "c"), line("a", "b"), line("b", "d"), line("c", "e"), line("d", "f"), line("e", "f")];
    for (const indices of [[0, 1, 2, 3, 4, 5, 6], [4, 1, 6, 2, 5, 3, 0], [2, 6, 1, 3, 5, 0, 4]]) {
      const schema = graph(indices.map((index) => edges[index]));
      for (const [from, to] of [["a", "f"], ["f", "a"]]) {
        const paths = listJoinPaths(schema, from, to, 3);
        expect(paths).toHaveLength(2);
        expect(paths[0]).toEqual(findJoinPath(schema, from, to)?.order);
        expect(listJoinPaths(schema, from, to, 1)).toEqual([paths[0]]);
      }
    }
  });

  it("returns no paths for unknown endpoints or non-positive limits", () => {
    const schema = graph([line("a", "b"), line("a", "c"), line("c", "d"), line("b", "d")]);
    const missing = { ...schema, entities: schema.entities.filter(({ id }) => id !== "a") };
    expect(listJoinPaths(missing, "a", "b", 2)).toEqual([]);
    expect(listJoinPaths(missing, "b", "a", 2)).toEqual([]);
    expect(listJoinPaths(missing, "a", "a", 2)).toEqual([]);
    for (const limit of [0, -1]) {
      expect(listJoinPaths(schema, "a", "a", limit)).toEqual([]);
      expect(listJoinPaths(schema, "a", "d", limit)).toEqual([]);
    }
  });

  it("starts with the path that the app shows, for all tables of the sample", () => {
    for (const from of sample.entities) {
      for (const to of sample.entities) {
        expect(listJoinPaths(sample, from.id, to.id, 3)[0]).toEqual(findJoinPath(sample, from.id, to.id)?.order);
      }
    }
  });

  it("stays fast where the number of paths explodes", () => {
    // 2^40 paths: from every table to both tables of the next pair.
    const relations = Array.from({ length: 40 }, (_, index) => ["x", "y"].flatMap((from) => ["x", "y"].map((to) => line(`${from}${index}`, `${to}${index + 1}`)))).flat();
    const schema = graph([...relations, line("x40", "end"), line("y40", "end")]);
    expect(listJoinPaths(schema, "x0", "end", 5)).toHaveLength(5);
    expect(listJoinPaths(graph([line("a", "b"), line("c", "d")]), "a", "d", 5)).toEqual([]);
  });
});

it("agrees with breadth-first enumeration on small random multigraphs", () => {
  let seed = 47;
  const random = (n: number) => Math.floor(((seed = (1664525 * seed + 1013904223) >>> 0) / 2 ** 32) * n);
  for (let trial = 0; trial < 300; trial++) {
    const entities = Array.from({ length: 2 + random(6) }, (_, i) => ({ id: String(i) }));
    const pick = () => entities[random(entities.length)].id;
    const relations = Array.from({ length: random(18) }, () => createRelation({
      sourceEntityId: pick(), targetEntityId: pick(), sourceColumnId: "a", targetColumnId: "b",
      cardinality: "N:1", source: random(2) ? "manual" : "inferred",
    }));
    const from = pick(), to = pick(), limit = 1 + random(5);
    const showInferredRelations = Boolean(random(2));
    let paths = [[from]];
    while (paths.length && !paths.some((path) => path.at(-1) === to)) {
      paths = paths.flatMap((path) => {
        const next = new Set<string>();
        for (const edge of relations) {
          if (!showInferredRelations && edge.source === "inferred") continue;
          const ends = [edge.sourceEntityId, edge.targetEntityId];
          if (ends.includes(path.at(-1)!)) for (const end of ends) if (!path.includes(end)) next.add(end);
        }
        return [...next].map((end) => [...path, end]);
      });
    }
    const expected = paths.filter((path) => path.at(-1) === to).slice(0, limit);
    const schema = { entities, relations };
    expect(listJoinPaths(schema, from, to, limit, { showInferredRelations })).toEqual(expected);
    expect(findJoinPath(schema, from, to, { showInferredRelations })?.order).toEqual(expected[0]);
  }
});
