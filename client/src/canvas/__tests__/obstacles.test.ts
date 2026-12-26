import { describe, expect, it } from "vitest";
import { createColumn, createEntity, createRelation, createSchema } from "../../core/model/factory";
import type { ERDSchema, Entity } from "../../core/model/types";
import { createObstacles } from "../obstacles";
import { getAllRelationRoutes, getConnectionPoint, getRelationRoute } from "../routing";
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
      const start = { x: at(), y: at() };
      const end = i % 2 === 0 ? { x: at(), y: start.y } : { x: start.x, y: at() };
      const expected = hitsAnyTable(entities, start, end, source.id, target.id);
      expect(obstacles.blocks([start, end], source.id, target.id)).toBe(expected);
      if (expected) blocked++;
    }
    expect(blocked).toBeGreaterThan(0);
    expect(blocked).toBeLessThan(2_000);
  });

  it("treats a line that touches a table like comparing every table does", () => {
    const random = createRandom(11);
    // On a coarse grid, so that lines often end exactly where a table starts or ends.
    const at = () => Math.floor(random() * 300) * PADDING;
    const size = () => (1 + Math.floor(random() * 20)) * PADDING;
    const entities = Array.from({ length: 300 }, (_, i) => placeEntity(`t${i}`, at(), at(), size(), size()));
    const obstacles = createObstacles(entities);

    const differences: string[] = [];
    let blocked = 0;
    const count = 40_000;
    for (let i = 0; i < count; i++) {
      const [across, from, length] = [at(), at(), (Math.floor(random() * 41) - 20) * PADDING];
      const line: [Point, Point] = i % 2 === 0
        ? [{ x: from, y: across }, { x: from + length, y: across }]
        : [{ x: across, y: from }, { x: across, y: from + length }];
      const [source, target] = [entities[i % 300], entities[(i * 7 + 1) % 300]];
      const expected = hitsAnyTable(entities, ...line, source.id, target.id);
      if (obstacles.blocks(line, source.id, target.id) !== expected) differences.push(JSON.stringify(line));
      if (expected) blocked++;
    }
    expect(differences).toEqual([]);
    expect(blocked).toBeGreaterThan(count / 10);
    expect(blocked).toBeLessThan(count * 0.9);
  });

  it("sees a table behind both of those that a line connects", () => {
    const [first, second, behind] = [300, 600, 900].map((x) => placeEntity(`at ${x}`, x, 0));
    const obstacles = createObstacles([first, second, behind]);
    const pairs = [[first, second], [second, first]];
    for (const [source, target] of pairs) {
      expect(obstacles.blocks([{ x: 0, y: 60 }, { x: 880, y: 60 }], source.id, target.id)).toBe(false);
      expect(obstacles.blocks([{ x: 0, y: 60 }, { x: 1_000, y: 60 }], source.id, target.id)).toBe(true);
    }
    for (const [source, target] of [[second, behind], [behind, second]]) {
      expect(obstacles.blocks([{ x: 1_500, y: 60 }, { x: 560, y: 60 }], source.id, target.id)).toBe(false);
      expect(obstacles.blocks([{ x: 1_500, y: 60 }, { x: 400, y: 60 }], source.id, target.id)).toBe(true);
    }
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

  it("offers the lanes that both ends can reach straight, the shortest way round first", () => {
    // Each lane is halfway between two table edges, inside a table or not, or next to all of them:
    // -36, 60, 260, 460, 710, 960 and 1,056 from top to bottom.
    const source = placeEntity("source", 0, 0);
    const middle = placeEntity("middle", 600, 400);
    const target = placeEntity("target", 0, 900);
    const obstacles = createObstacles([source, middle, target]);
    const lanes = (corners: [Point, Point]) => [...obstacles.lanes("y", corners, source.id, target.id)];

    // Every lane between the two ends is as long as the others.
    expect(lanes([{ x: 300, y: 60 }, { x: 300, y: 960 }])).toEqual([60, 260, 460, 710, 960, -36, 1_056]);
    expect(lanes([{ x: 300, y: 960 }, { x: 300, y: 60 }])).toEqual([710, 460, 260, 60, 960, -36, 1_056]);
    // From the second corner, "middle" is in the way of everything below it, then above it.
    expect(lanes([{ x: 300, y: 60 }, { x: 700, y: 60 }])).toEqual([60, -36, 260]);
    expect(lanes([{ x: 300, y: 60 }, { x: 700, y: 960 }])).toEqual([710, 960, 1_056]);
    expect(lanes([{ x: 300, y: 960 }, { x: 700, y: 60 }])).toEqual([260, 60, -36]);
    // A corner inside another table reaches nothing. The two connected tables are never in the way.
    expect(lanes([{ x: 300, y: 60 }, { x: 700, y: 460 }])).toEqual([]);
    expect(lanes([{ x: 100, y: 60 }, { x: 100, y: 960 }])).toHaveLength(7);
    expect([...obstacles.lanes("x", [{ x: 100, y: 260 }, { x: 100, y: 710 }], source.id, target.id)])
      .toEqual([120, -36, 420, 720, 876]);
  });
});

describe("getRelationRoute around a table", () => {
  const columns = [createColumn({ name: "id", type: "INT" })];
  const portY = getConnectionPoint({ ...createEntity({ name: "port", columns }), position: { x: 0, y: 0 } }, 0, "right").y;
  const getRoute = (height: number, horizontal: Array<[number, number]> = [], between?: Entity) => {
    const [source, middle, target] = [0, 500, 1_000].map((x) => ({
      ...createEntity({ name: `at ${x}`, columns }), position: { x, y: 0 }, width: 240, height,
    }));
    const relation = createRelation({
      sourceEntityId: source.id,
      sourceColumnId: columns[0].id,
      targetEntityId: target.id,
      targetColumnId: columns[0].id,
      cardinality: "N:1",
    });
    const schema = { entities: [source, between ?? middle, target], relations: [relation] };
    return getRelationRoute(relation, schema, { horizontal: new Map(horizontal), vertical: new Map() })!;
  };
  const getLane = (...args: Parameters<typeof getRoute>) => getRoute(...args).points[2].y;
  const above = -36;

  it("takes the shorter way, or the upper one of two that are as long", () => {
    expect(getLane(portY * 2 + 10)).toBe(above);
    expect(getLane(portY * 2)).toBe(above);
    expect(getLane(portY * 2 - 10)).toBe(portY * 2 - 10 + 36);
  });

  it("goes the other way round when lines already run in the lane or next to it", () => {
    const below = portY * 2 + 10 + 36;
    const lane = Math.round(above / 8);
    const routes = [-2, -1, 0, 1, 2].map((offset) => getLane(portY * 2 + 10, [[lane + offset, 1]]));
    expect(routes).toEqual([above, below, below, below, above]);
  });

  it("uses other sides when a table lies over the end of the line", () => {
    const placeSmall = (x: number) => placeEntity("small", x, portY - 10, 40, 20);
    expect(getRoute(200)).toMatchObject({ srcSide: "right", tgtSide: "left" });
    // Over the right side of the first table or the left side of the last, but not over the corner next to it.
    for (const x of [205, 995]) {
      const { srcSide, tgtSide } = getRoute(200, [], placeSmall(x));
      expect([srcSide, tgtSide]).toEqual(["top", "bottom"]);
    }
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

/** The same tables from top left to bottom right, each pointing at some of the 20 before it. */
function placeOnDiagonal(schema: ERDSchema): ERDSchema {
  const entities = schema.entities.map((entity, i) => ({ ...entity, position: { x: i * 320, y: i * 380 } }));
  const relations = schema.relations.map((relation, i) => {
    const target = entities[Math.max(0, Math.floor(i / 2) - (i * 7) % 20)];
    return { ...relation, targetEntityId: target.id, targetColumnId: target.columns[0].id };
  });
  return { ...schema, entities, relations };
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

  it.each([
    ["in rows", createLargeSchema(1_000, 30)],
    // Hundreds of lanes, of which only the nearest are worth a try.
    ["on a diagonal", placeOnDiagonal(createLargeSchema(1_000, 30))],
  ])("draws every line of 1,000 tables %s in a fraction of a second", (_, schema) => {
    const startedAt = performance.now();
    const routes = getAllRelationRoutes(schema);
    const elapsed = performance.now() - startedAt;
    expect(routes.size).toBe(schema.relations.length);
    // About 0.05 s and 0.1 s where this was written, against several seconds before.
    expect(elapsed).toBeLessThan(1_500);
  });
});
