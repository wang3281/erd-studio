import { describe, expect, it } from "vitest";
import { createColumn, createEntity, createRelation, createSchema } from "../../core/model/factory";
import type { ERDSchema, Entity } from "../../core/model/types";
import { createObstacles } from "../obstacles";
import { getAllRelationRoutes } from "../routing";
import type { Point } from "../routing";

const PADDING = 12;

/** Numbers in [0, 1) that are the same on every run. */
function createRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648;
  };
}

function placeEntity(name: string, x: number, y: number, width = 240, height = 120): Entity {
  return { ...createEntity({ name }), position: { x, y }, width, height };
}

/** The plain comparison with every table that the grid has to agree with. */
function hitsAnyTable(entities: Entity[], a: Point, b: Point, sourceId: string, targetId: string): boolean {
  return entities.some((entity) =>
    entity.id !== sourceId && entity.id !== targetId &&
    Math.max(a.x, b.x) >= entity.position.x - PADDING &&
    Math.min(a.x, b.x) <= entity.position.x + entity.width + PADDING &&
    Math.max(a.y, b.y) >= entity.position.y - PADDING &&
    Math.min(a.y, b.y) <= entity.position.y + entity.height + PADDING);
}

describe("createObstacles", () => {
  it.each([
    ["close together", 3_000, 240],
    ["spread out to the coordinate limit", 1_000_000, 240],
    ["with tables larger than many grid cells", 20_000, 9_000],
  ])("finds the same blocked lines as comparing every table: %s", (_, spread, maxSize) => {
    const random = createRandom(7);
    const at = () => Math.round((random() - 0.5) * 2 * spread);
    const entities = Array.from({ length: 60 }, (_, i) =>
      placeEntity(`t${i}`, at(), at(), 80 + Math.round(random() * maxSize), 40 + Math.round(random() * maxSize)));
    const obstacles = createObstacles(entities);

    let blocked = 0;
    for (let i = 0; i < 2_000; i++) {
      const [source, target] = [entities[i % 60], entities[(i * 7 + 1) % 60]];
      // Start on the edge of a table now and then, where rounding would show.
      const start = i % 3 === 0
        ? { x: source.position.x + source.width + PADDING, y: source.position.y - PADDING }
        : { x: at(), y: at() };
      const end = i % 2 === 0 ? { x: at(), y: start.y } : { x: start.x, y: at() };
      const expected = hitsAnyTable(entities, start, end, source.id, target.id);
      expect(obstacles.blocks([start, end], source.id, target.id)).toBe(expected);
      if (expected) blocked++;
    }
    expect(blocked).toBeGreaterThan(0);
    expect(blocked).toBeLessThan(2_000);
  });

  it("checks every part of a line and leaves out the two tables it connects", () => {
    const source = placeEntity("source", 0, 0);
    const blocker = placeEntity("blocker", 1_000, 1_000);
    const target = placeEntity("target", 2_000, 0);
    const obstacles = createObstacles([source, blocker, target]);
    const straight = [{ x: 240, y: 60 }, { x: 2_000, y: 60 }];
    const detour = [{ x: 240, y: 60 }, { x: 500, y: 60 }, { x: 500, y: 1_050 }, { x: 2_100, y: 1_050 }, { x: 2_100, y: 120 }];

    expect(obstacles.blocks(straight, source.id, target.id)).toBe(false);
    expect(obstacles.blocks(straight, source.id, blocker.id)).toBe(true);
    expect(obstacles.blocks(detour, source.id, target.id)).toBe(true);
    expect(obstacles.blocks(detour, source.id, blocker.id)).toBe(true);
    expect(obstacles.blocks(detour.slice(0, 4), source.id, blocker.id)).toBe(false);
  });

  it("takes the first of two tables with the same id", () => {
    const first = placeEntity("first", 0, 0);
    const second = { ...placeEntity("second", 500, 0), id: first.id };
    const obstacles = createObstacles([first, second]);
    expect(obstacles.find(first.id)).toBe(first);
    expect(obstacles.find("missing")).toBeUndefined();
  });

  it("still finishes when positions and sizes are not usable numbers", () => {
    const entities = [
      placeEntity("infinite", Infinity, -Infinity),
      placeEntity("nan", Number.NaN, 0),
      placeEntity("far", 1e19, -1e19),
      placeEntity("backwards", 500, 500, -300, -300),
      placeEntity("plain", 0, 0),
    ];
    const obstacles = createObstacles(entities);
    expect(obstacles.blocks([{ x: -100, y: 50 }, { x: 1e300, y: 50 }], "", "")).toBe(true);
    expect(obstacles.blocks([{ x: 0, y: 5_000 }, { x: 900, y: 5_000 }], "", "")).toBe(false);
  });
});

/** Tables in rows of `perRow`, each pointing at two or so earlier ones. */
function createLargeSchema(count: number, perRow: number): ERDSchema {
  const random = createRandom(3);
  const entities = Array.from({ length: count }, (_, i) => ({
    ...createEntity({
      name: `t${i}`,
      columns: Array.from({ length: 8 }, (_, c) => createColumn({ name: `c${c}`, type: "INT", isPrimaryKey: c === 0 })),
    }),
    position: { x: (i % perRow) * 340, y: Math.floor(i / perRow) * 330 },
    width: 260,
    height: 250,
  }));
  const relations = entities.slice(1).flatMap((source, i) => [1, 2].map((c) => {
    const target = entities[Math.floor(random() * (i + 1))];
    return createRelation({
      sourceEntityId: source.id,
      sourceColumnId: source.columns[c].id,
      targetEntityId: target.id,
      targetColumnId: target.columns[0].id,
      cardinality: "N:1",
      source: "ddl",
    });
  }));
  return { ...createSchema({ name: "large" }), entities, relations };
}

describe("getAllRelationRoutes with many tables", () => {
  it("draws every line of 1,000 tables in a fraction of a second", () => {
    const schema = createLargeSchema(1_000, 30);
    const startedAt = performance.now();
    const routes = getAllRelationRoutes(schema);
    const elapsed = performance.now() - startedAt;
    expect(routes.size).toBe(schema.relations.length);
    // About 0.1 s where this was written, against several seconds before.
    expect(elapsed).toBeLessThan(1_500);
  });
});
