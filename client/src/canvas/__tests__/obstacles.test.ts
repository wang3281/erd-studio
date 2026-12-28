import { describe, expect, it } from "vitest";
import { createColumn, createEntity, createRelation, createSchema } from "../../core/model/factory";
import type { ERDSchema, Entity, Relation } from "../../core/model/types";
import { createObstacles, type Obstacles, type Reach } from "../obstacles";
import {
  EDGE_LANE_GAP, LANE_OCCUPANCY_PENALTY, STUB_LENGTH, chooseSides, getAllRelationRoutes, getConnectionPoint, getRelationRoute,
} from "../routing";
import type { Point, Side } from "../routing";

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

/** The same for how far a horizontal line can go both ways. */
function findPlainReach(entities: Entity[], { x, y }: Point, sourceId: string, targetId: string): Reach {
  if (hitsAnyTable(entities, { x, y }, { x, y }, sourceId, targetId)) return { min: x, max: x };
  const inTheWay = entities.filter((entity) =>
    hitsAnyTable([entity], { x: -Infinity, y }, { x: Infinity, y }, sourceId, targetId));
  const ends = inTheWay.map(({ position, width }) => position.x + width + PADDING).filter((end) => end < x);
  const starts = inTheWay.map(({ position }) => position.x - PADDING).filter((start) => start > x);
  return { min: Math.max(-Infinity, ...ends), max: Math.min(Infinity, ...starts) };
}

function blocks(obstacles: Obstacles, points: Point[], sourceId: string, targetId: string): boolean {
  return obstacles.blocks(points, obstacles.indexOf(sourceId), obstacles.indexOf(targetId));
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
      expect(blocks(obstacles, [start, end], source.id, target.id)).toBe(expected);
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
      if (blocks(obstacles, line, source.id, target.id) !== expected) differences.push(JSON.stringify(line));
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
      expect(blocks(obstacles, [{ x: 0, y: 60 }, { x: 880, y: 60 }], source.id, target.id)).toBe(false);
      expect(blocks(obstacles, [{ x: 0, y: 60 }, { x: 1_000, y: 60 }], source.id, target.id)).toBe(true);
    }
    for (const [source, target] of [[second, behind], [behind, second]]) {
      expect(blocks(obstacles, [{ x: 1_500, y: 60 }, { x: 560, y: 60 }], source.id, target.id)).toBe(false);
      expect(blocks(obstacles, [{ x: 1_500, y: 60 }, { x: 400, y: 60 }], source.id, target.id)).toBe(true);
    }
  });

  it("checks every part of a line and leaves out the two tables it connects", () => {
    const source = placeEntity("source", 0, 0);
    const blocker = placeEntity("blocker", 1_000, 1_000);
    const target = placeEntity("target", 2_000, 0);
    const obstacles = createObstacles([source, blocker, target]);
    const straight = [{ x: 240, y: 60 }, { x: 2_000, y: 60 }];
    const detour = [{ x: 240, y: 60 }, { x: 500, y: 60 }, { x: 500, y: 1_050 }, { x: 2_100, y: 1_050 }, { x: 2_100, y: 120 }];

    expect(blocks(obstacles, straight, source.id, target.id)).toBe(false);
    expect(blocks(obstacles, straight, source.id, blocker.id)).toBe(true);
    expect(blocks(obstacles, detour, source.id, target.id)).toBe(true);
    expect(blocks(obstacles, detour, source.id, blocker.id)).toBe(true);
    expect(blocks(obstacles, detour.slice(0, 4), source.id, blocker.id)).toBe(false);
  });

  it("takes the first of two tables with the same id", () => {
    const first = placeEntity("first", 0, 0);
    const second = { ...placeEntity("second", 500, 0), id: first.id };
    const obstacles = createObstacles([first, second]);
    expect(obstacles.indexOf(first.id)).toBe(0);
    expect(obstacles.indexOf("missing")).toBe(-1);
  });

  it("ignores tables whose position or size is not a usable number", () => {
    const entities = [
      placeEntity("nan", Number.NaN, 0),
      placeEntity("backwards", 500, 500, -300, -300),
      placeEntity("plain", 0, 0),
    ];
    const obstacles = createObstacles(entities);
    expect(blocks(obstacles, [{ x: -100, y: 50 }, { x: 1e300, y: 50 }], "", "")).toBe(true);
    expect(blocks(obstacles, [{ x: -100, y: 5_000 }, { x: 1e300, y: 5_000 }], "", "")).toBe(false);
    expect(blocks(obstacles, [{ x: 300, y: 400 }, { x: 900, y: 400 }], "", "")).toBe(false);
    expect(obstacles.alongY.lanes).toEqual(createObstacles(entities.slice(1)).alongY.lanes);
  });

  it("lets a line reach the lanes that no table separates from its corner", () => {
    // Each lane is halfway between two table edges, inside a table or not, or next to all of them.
    const source = placeEntity("source", 0, 0);
    const middle = placeEntity("middle", 600, 400);
    const target = placeEntity("target", 0, 900);
    const { alongX, alongY } = createObstacles([source, middle, target]);
    expect([...alongX.lanes]).toEqual([-36, 60, 260, 460, 710, 960, 1_056]);
    expect([...alongY.lanes]).toEqual([-36, 120, 420, 720, 876]);

    const getReach = (x: number, y: number) => {
      const { min, max } = alongY.findReach(alongY.getStrip(x), y, 0, 2);
      return [...alongX.lanes].filter((lane) => lane > min && lane < max);
    };
    expect(getReach(700, 60)).toEqual([-36, 60, 260]);
    expect(getReach(700, 960)).toEqual([710, 960, 1_056]);
    // From inside another table it reaches nothing. The two connected tables are never in the way.
    expect(getReach(700, 460)).toEqual([]);
    expect(getReach(100, 60)).toHaveLength(7);
  });

  it("finds the same tables in all lanes at once as in one after the other", () => {
    const random = createRandom(5);
    const at = () => Math.floor(random() * 400) * PADDING;
    const entities = Array.from({ length: 80 }, (_, i) =>
      placeEntity(`t${i}`, at(), at(), PADDING * (i % 30 + 1), PADDING * (i % 9 + 1)));
    const { alongX } = createObstacles(entities);
    const [blocked, expected]: boolean[][] = [[], []];
    for (let i = 0; i < 200; i++) {
      const [from, to, source, target] = [at(), at(), i % 80, (i * 7 + 1) % 80];
      const counts = alongX.countInLanes(from, to, source, target);
      alongX.lanes.forEach((y, lane) => {
        const isHit = hitsAnyTable(entities, { x: from, y }, { x: to, y }, entities[source].id, entities[target].id);
        expected.push(isHit, isHit);
        blocked.push(counts[lane] > 0, alongX.isLaneBlocked(lane, from, to, source, target));
      });
    }
    expect(blocked).toEqual(expected);
    expect(new Set(expected).size).toBe(2);
  });

  it("knows how far a line can go between tables that lie on each other", () => {
    const random = createRandom(17);
    const at = () => Math.floor(random() * 60) * PADDING;
    const [reached, expected]: Reach[][] = [[], []];
    for (let i = 0; i < 300; i++) {
      // Some long, some short, and some with the id of another one.
      const entities = Array.from({ length: 9 }, (_, k) =>
        ({ ...placeEntity("t", at(), at(), PADDING * (1 + (at() * k) % 40), 400), id: `t${Math.floor(random() * 9)}` }));
      const { indexOf, alongX } = createObstacles(entities);
      for (let k = 0; k < 20; k++) {
        const [x, y, source, target] = [at(), at(), entities[k % 9].id, entities[(k * 7 + 1) % 9].id];
        reached.push(alongX.findReach(alongX.getStrip(y), x, indexOf(source), indexOf(target)));
        expected.push(findPlainReach(entities, { x, y }, source, target));
      }
    }
    expect(reached).toEqual(expected);
  });

  it.each([
    ["in a row with the line", 0, []],
    ["on a long one", 1, []],
    ["on a long one that the line connects", 1, [0]],
    ["on two long ones that the line connects", 2, [0, 1]],
  ])("looks at a few tables only, however many are %s", (_, longCount, [source = -1, target = -1]) => {
    const entities = Array.from({ length: 2_000 }, (_, i) => placeEntity(`t${i}`, i * 300, 0, i < longCount ? 700_000 : 240));
    const [sourceId, targetId] = [source, target].map((i) => entities[i]?.id ?? "");
    const { alongX } = createObstacles(entities);
    const strip = alongX.getStrip(60);
    let reads = 0;
    const count = (list: readonly number[]) => new Proxy(list, {
      get(numbers, key) {
        reads++;
        return Reflect.get(numbers, key);
      },
    });
    // In a gap between the small ones, behind them on the long ones, and behind all.
    for (const from of [300_255, 650_000, 800_000]) {
      const ask = (asked: typeof strip) => [
        alongX.findReach(asked, from, source, target),
        alongX.isBlocked(asked, from, from + 30, source, target),
        alongX.isBlocked(asked, from, from + 35, source, target),
      ];
      const expected = [
        findPlainReach(entities, { x: from, y: 60 }, sourceId, targetId),
        ...[30, 35].map((length) => hitsAnyTable(entities, { x: from, y: 60 }, { x: from + length, y: 60 }, sourceId, targetId)),
      ];
      expect(ask(strip)).toEqual(expected);
      expect(ask({ ...strip, tables: count(strip.tables), longest: count(strip.longest) })).toEqual(expected);
    }
    // Nine questions, each a search by halves. What is prepared for a strip is there from the first time.
    expect(reads).toBeLessThan(200);
  });

  it("leaves out every table that has the id of one that the line connects", () => {
    const [first, second, other] = [300, 600, 900].map((x) => placeEntity(`at ${x}`, x, 0));
    const obstacles = createObstacles([first, { ...second, id: first.id }, other]);
    const line = [{ x: 0, y: 60 }, { x: 860, y: 60 }];
    expect(blocks(obstacles, line, first.id, "")).toBe(false);
    expect(blocks(obstacles, line, other.id, "")).toBe(true);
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

/** The route by the rules alone: every lane, each compared with every table. */
function findPlainRoute(relation: Relation, entities: Entity[], occupied: Record<"horizontal" | "vertical", Map<number, number>>): Point[] {
  const source = entities.find(({ id }) => id === relation.sourceEntityId)!;
  const target = entities.find(({ id }) => id === relation.targetEntityId)!;
  const rowOf = ({ columns }: Entity, columnId: string) => columns.findIndex(({ id }) => id === columnId);

  const findBetween = (srcSide: Side, tgtSide: Side): { direct: Point[]; best: Point[] | undefined } => {
    const isHorizontal = srcSide === "left" || srcSide === "right";
    const [src, tgt] = [
      getConnectionPoint(source, rowOf(source, relation.sourceColumnId), srcSide),
      getConnectionPoint(target, rowOf(target, relation.targetColumnId), tgtSide),
    ];
    const at = (u: number, v: number): Point => (isHorizontal ? { x: u, y: v } : { x: v, y: u });
    const [srcU, srcV, tgtU, tgtV] = isHorizontal ? [src.x, src.y, tgt.x, tgt.y] : [src.y, src.x, tgt.y, tgt.x];
    const leave = srcU + (srcSide === "right" || srcSide === "bottom" ? STUB_LENGTH : -STUB_LENGTH);
    const arrive = tgtU + (tgtSide === "right" || tgtSide === "bottom" ? STUB_LENGTH : -STUB_LENGTH);
    const middle = (leave + arrive) / 2;
    const direct = [src, at(leave, srcV), at(middle, srcV), at(middle, tgtV), at(arrive, tgtV), tgt];
    const isFree = (points: Point[]) =>
      points.slice(1).every((point, i) => !hitsAnyTable(entities, points[i], point, source.id, target.id));
    if (isFree(direct)) return { direct, best: direct };

    const edges = entities.flatMap(({ position, width, height }) => isHorizontal
      ? [position.y - PADDING, position.y + height + PADDING]
      : [position.x - PADDING, position.x + width + PADDING]).sort((a, b) => a - b);
    const lanes = edges.slice(1).flatMap((edge, i) => (edge - edges[i] > 48 ? [(edge + edges[i]) / 2] : []));
    const detours = [edges[0] - 24, ...lanes, edges[edges.length - 1] + 24].map((v) => {
      const lines = isHorizontal ? occupied.horizontal : occupied.vertical;
      const lane = Math.round(v / EDGE_LANE_GAP);
      const count = [lane - 1, lane, lane + 1].reduce((sum, near) => sum + (lines.get(near) ?? 0), 0);
      const cost = Math.abs(v - srcV) + Math.abs(v - tgtV) + LANE_OCCUPANCY_PENALTY * count;
      return { cost, points: [src, at(leave, srcV), at(leave, v), at(arrive, v), at(arrive, tgtV), tgt] };
    });
    // Sorting keeps the order of equals, so the first lane wins.
    return { direct, best: detours.filter(({ points }) => isFree(points)).sort((a, b) => a.cost - b.cost)[0]?.points };
  };

  const isLeft = source.position.x + source.width / 2 < target.position.x + target.width / 2;
  const isAbove = source.position.y + source.height / 2 < target.position.y + target.height / 2;
  const { srcSide, tgtSide } = chooseSides(source, target);
  const first = findBetween(srcSide, tgtSide);
  const second = srcSide === "left" || srcSide === "right"
    ? findBetween(isAbove ? "bottom" : "top", isAbove ? "top" : "bottom")
    : findBetween(isLeft ? "right" : "left", isLeft ? "left" : "right");
  return first.best ?? second.best ?? first.direct;
}

/** Layouts on whole numbers, where lengths are exact: x, y, width and height of the table with this number. */
const HARD_LAYOUTS: Array<[string, (i: number, random: () => number) => [number, number, number, number]]> = [
  ["scattered", (_, random) => [random() * 6_000, random() * 6_000, 100 + random() * 200, 60 + random() * 300]],
  ["on top of each other", (_, random) => [random() * 900, random() * 900, 100 + random() * 200, 60 + random() * 300]],
  ["of very different sizes", (i, random) => [random() * 9_000, random() * 9_000, i % 6 ? 200 : 4_000, i % 7 ? 150 : 5_000]],
  ["in one row", (i) => [i * 300, 0, 200, 150 + (i % 3) * 40]],
  ["on a diagonal", (i) => [i * 260, i * 230, 200, 150]],
  // Two columns with one table in the way of each lane between them.
  ["behind a fence", (i) => [[0, 2_000 + (i % 7) * 400, 6_000][i % 3], Math.floor(i / 3) * 140, i % 3 === 1 ? 300 : 200, 80]],
];

function createHardSchema(getBox: (i: number, random: () => number) => [number, number, number, number], count: number): Pick<ERDSchema, "entities" | "relations"> {
  const random = createRandom(13);
  const columns = [0, 1, 2].map((i) => ({ ...createColumn({ name: `c${i}`, type: "INT" }), id: `c${i}` }));
  const entities = Array.from({ length: count }, (_, i) => {
    const [x, y, width, height] = getBox(i, random).map((value) => Math.round(value / 2) * 2);
    return { ...placeEntity(`t${i}`, x, y, width, height), id: `t${i}`, columns };
  });
  const relations = Array.from({ length: count * 3 }, (_, i) => {
    const source = Math.floor(random() * count);
    return {
      ...createRelation({
        sourceEntityId: `t${source}`,
        sourceColumnId: `c${i % 3}`,
        targetEntityId: `t${(source + 1 + Math.floor(random() * (count - 1))) % count}`,
        targetColumnId: "c0",
        cardinality: "N:1",
      }),
      id: `r${i}`,
    };
  });
  return { entities, relations };
}

describe("getRelationRoute among many tables", () => {
  it.each(HARD_LAYOUTS)("draws the line that trying every lane finds: tables %s", (_, getBox) => {
    const schema = createHardSchema(getBox, 90);
    const obstacles = createObstacles(schema.entities);
    const occupied = { horizontal: new Map<number, number>(), vertical: new Map<number, number>() };
    for (const relation of schema.relations) {
      const { points } = getRelationRoute(relation, schema, occupied, obstacles)!;
      expect(points).toEqual(findPlainRoute(relation, schema.entities, occupied));
      const [, , start, end] = points;
      const lanes = start.y === end.y ? occupied.horizontal : occupied.vertical;
      const lane = Math.round((start.y === end.y ? start.y : start.x) / EDGE_LANE_GAP);
      lanes.set(lane, (lanes.get(lane) ?? 0) + 1);
    }
  });

  it("does not try hundreds of blocked lanes one by one", () => {
    const [, getFence] = HARD_LAYOUTS[HARD_LAYOUTS.length - 1];
    const schema = createHardSchema(getFence, 1_200);
    const obstacles = createObstacles(schema.entities);
    let checks = 0;
    let sweeps = 0;
    const count = (sight: typeof obstacles.alongX): typeof obstacles.alongX => ({
      ...sight,
      isLaneBlocked: (...line) => {
        checks++;
        return sight.isLaneBlocked(...line);
      },
      countInLanes: (...line) => {
        sweeps++;
        return sight.countInLanes(...line);
      },
    });
    const counted = { ...obstacles, alongX: count(obstacles.alongX), alongY: count(obstacles.alongY) };
    const [relation] = schema.relations;
    const across = { ...relation, sourceEntityId: "t600", targetEntityId: "t602" };
    expect(obstacles.alongX.lanes.length).toBeGreaterThan(390);
    expect(getRelationRoute(across, schema, undefined, counted)).toEqual(getRelationRoute(across, schema));
    expect(sweeps).toBe(1);
    expect(checks).toBeLessThan(40);
  });
});
