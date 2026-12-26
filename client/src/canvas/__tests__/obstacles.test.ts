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

/** The plain comparison with every table that the prepared lookup has to agree with. */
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
    ["with some very large tables", 20_000, 9_000],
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

  it("ignores tables whose position or size is not a usable number", () => {
    const entities = [
      placeEntity("nan", Number.NaN, 0),
      placeEntity("backwards", 500, 500, -300, -300),
      placeEntity("plain", 0, 0),
    ];
    const obstacles = createObstacles(entities);
    expect(obstacles.blocks([{ x: -100, y: 50 }, { x: 1e300, y: 50 }], "", "")).toBe(true);
    expect(obstacles.blocks([{ x: -100, y: 5_000 }, { x: 1e300, y: 5_000 }], "", "")).toBe(false);
    expect(obstacles.blocks([{ x: 300, y: 400 }, { x: 900, y: 400 }], "", "")).toBe(false);
  });

  it("offers the lanes between tables that both ends can reach straight", () => {
    // Each lane is halfway between two table edges, inside a table or not, or next to all of them.
    const all = [-36, 60, 260, 460, 710, 960, 1_056];
    const source = placeEntity("source", 0, 0);
    const middle = placeEntity("middle", 600, 400);
    const target = placeEntity("target", 0, 900);
    const obstacles = createObstacles([source, middle, target]);
    const lanes = (corners: [Point, Point]) => obstacles.lanes("y", corners, source.id, target.id);

    expect(lanes([{ x: 300, y: 60 }, { x: 300, y: 960 }])).toEqual(all);
    // From the second corner, "middle" is in the way of everything below it, then above it.
    expect(lanes([{ x: 300, y: 60 }, { x: 700, y: 60 }])).toEqual([-36, 60, 260]);
    expect(lanes([{ x: 300, y: 60 }, { x: 700, y: 960 }])).toEqual([710, 960, 1_056]);
    // A corner inside another table reaches nothing. The two connected tables are never in the way.
    expect(lanes([{ x: 300, y: 60 }, { x: 700, y: 460 }])).toEqual([]);
    expect(lanes([{ x: 100, y: 60 }, { x: 100, y: 960 }])).toEqual(all);
    expect(obstacles.lanes("x", [{ x: 100, y: 260 }, { x: 100, y: 710 }], source.id, target.id)).toEqual([-36, 120, 420, 720, 876]);
  });
});

/** Tables of different heights in rows of `perRow`, each pointing at two earlier ones. */
function createLargeSchema(count: number, perRow: number): ERDSchema {
  const random = createRandom(3);
  const entities = Array.from({ length: count }, (_, i) => ({
    ...createEntity({
      name: `t${i}`,
      columns: Array.from({ length: 8 }, (_, c) => createColumn({ name: `c${c}`, type: "INT", isPrimaryKey: c === 0 })),
    }),
    position: { x: (i % perRow) * 340 + (i % 7) * 4, y: Math.floor(i / perRow) * 420 + (i % 3) * 20 },
    width: 260,
    height: 150 + (i % 5) * 40,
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
  it("runs the lines where they have always run", async () => {
    const routes = [...getAllRelationRoutes(createLargeSchema(200, 20)).values()];
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(routes)));
    const digest = [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    // From the version that compared every line with every table. A change that
    // is meant to move lines needs a new value.
    expect(digest).toBe("8898a3bbda74ab629a81cb13496dbe3cb73a002eaa4f95bdcbe2a1d25dfcde94");
  });

  it("draws every line of 1,000 tables in a fraction of a second", () => {
    const schema = createLargeSchema(1_000, 30);
    const startedAt = performance.now();
    const routes = getAllRelationRoutes(schema);
    const elapsed = performance.now() - startedAt;
    expect(routes.size).toBe(schema.relations.length);
    // About 0.05 s where this was written, against several seconds before.
    expect(elapsed).toBeLessThan(1_500);
  });
});
