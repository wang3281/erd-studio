import { describe, expect, it, vi } from "vitest";
import { createColumn, createEntity, createRelation } from "../../core/model/factory";
import { getRelationFlow } from "../../core/model/graph";
import { COLORS } from "../constants";
import { drawFlow, getFlowPaths, getPaintInterval, getVisibleCards, getVisibleRuns, type FlowRun } from "../flow";

const viewport = { offsetX: 10, offsetY: 0, zoom: 2 };

function pair(cardinality: "N:1" | "1:N") {
  const source = createEntity({ name: "a", columns: [createColumn({ name: "id", type: "INT" })] });
  const target = createEntity({ name: "b", columns: [createColumn({ name: "id", type: "INT" })] });
  const relation = createRelation({
    sourceEntityId: source.id, sourceColumnId: source.columns[0].id,
    targetEntityId: target.id, targetColumnId: target.columns[0].id,
    cardinality, source: "ddl",
  });
  const routes = new Map([[relation.id, {
    srcSide: "right" as const, tgtSide: "left" as const, points: [{ x: 0, y: 0 }, { x: 100, y: 0 }],
  }]]);
  return { schema: { entities: [source, target], relations: [relation] }, relation, routes };
}

describe("getFlowPaths", () => {
  it("runs from parent to child on screen, whichever end the line starts at", () => {
    const manyToOne = pair("N:1");
    expect(getFlowPaths(manyToOne.schema, manyToOne.routes, new Set([manyToOne.relation.id]), viewport))
      .toEqual([[{ x: 210, y: 0 }, { x: 10, y: 0 }]]);
    const oneToMany = pair("1:N");
    expect(getFlowPaths(oneToMany.schema, oneToMany.routes, new Set([oneToMany.relation.id]), viewport))
      .toEqual([[{ x: 10, y: 0 }, { x: 210, y: 0 }]]);
  });

  it("keeps the direction of the full model when the projection has lost the columns", () => {
    const { schema, relation, routes } = pair("N:1");
    relation.cardinality = "1:1";
    relation.source = "manual";
    schema.entities[1].columns[0].isForeignKey = true;
    const flows = new Map([[relation.id, getRelationFlow(relation, schema)]]);
    const overview = { ...schema, entities: schema.entities.map((entity) => ({ ...entity, columns: [] })) };
    const active = new Set([relation.id]);
    expect(getFlowPaths(overview, routes, active, viewport, flows)).toEqual(getFlowPaths(schema, routes, active, viewport));
    expect(getFlowPaths(overview, routes, active, viewport)).not.toEqual(getFlowPaths(schema, routes, active, viewport));
  });

  it("skips lines that are not active", () => {
    const { schema, routes } = pair("N:1");
    expect(getFlowPaths(schema, routes, new Set(), viewport)).toEqual([]);
  });
});

const WIDTH = 800;
const HEIGHT = 600;
const RADIUS = 8; // of a corner at 100%
const visibleRuns = (...line: Array<[number, number]>) =>
  getVisibleRuns(line.map(([x, y]) => ({ x, y })), 1, WIDTH, HEIGHT);
const lengthOf = (runs: readonly FlowRun[]) => runs.reduce((sum, { points }) =>
  sum + points.slice(1).reduce((length, point, i) => length + Math.hypot(point.x - points[i].x, point.y - points[i].y), 0), 0);

describe("getVisibleRuns", () => {
  it("leaves out everything far from the canvas, however long the line is", () => {
    expect(lengthOf(visibleRuns([-1e6, 300], [1e6, 300]))).toBeLessThan(WIDTH + 100);
    expect(visibleRuns([-1e6, -500], [1e6, -500])).toEqual([]);
    expect(visibleRuns([-500, -1e6], [-500, 1e6], [1e6, 1e6])).toEqual([]);
  });

  it("keeps a line that is on the canvas as it is", () => {
    const line: Array<[number, number]> = [[10, 10], [10, 200], [400, 200], [400, 90]];
    expect(visibleRuns(...line)).toEqual([{ points: line.map(([x, y]) => ({ x, y })), start: 0 }]);
  });

  it("starts each stretch as far into the line as its dashes were, corners on the way included", () => {
    // Leaves on the right and comes back further down.
    const [there, back] = visibleRuns([-5000, 100], [3000, 100], [3000, 400], [-5000, 400]);
    expect(there.start).toBeCloseTo(5000 + there.points[0].x);
    const shortcut = 2 * RADIUS - (Math.PI / 2) * RADIUS;
    expect(back.points[0].y).toBe(400);
    expect(back.start).toBeCloseTo(8000 + 300 + (3000 - back.points[0].x) - 2 * shortcut);
  });

  it("does not count an arc where a line goes straight on or straight back", () => {
    const [on] = visibleRuns([-5000, 100], [-3000, 100], [5000, 100]);
    expect(on.start).toBeCloseTo(5000 + on.points[0].x);
    const [there, back] = visibleRuns([100, 100], [5000, 100], [-5000, 100]);
    expect(there).toMatchObject({ points: [{ x: 100 }, { x: expect.closeTo(WIDTH + 34) }], start: 0 });
    expect(back.start).toBeCloseTo(4900 + (5000 - back.points[0].x));
  });

  it("leaves room for the whole arc of a corner at the edge of the canvas and just outside", () => {
    // Otherwise the arc would be shorter, and the dashes behind it further along.
    for (const x of [WIDTH - 1, WIDTH + RADIUS, WIDTH + 2 * RADIUS]) {
      const line: Array<[number, number]> = [[5000, 100], [x, 100], [x, 300], [-5000, 300]];
      const [{ points }] = visibleRuns(...line);
      expect(points).toHaveLength(4);
      expect(points[0].x - x).toBeGreaterThanOrEqual(2 * RADIUS);
      const [{ points: reversed }] = visibleRuns(...line.reverse());
      expect(reversed).toHaveLength(4);
      expect(reversed[3].x - x).toBeGreaterThanOrEqual(2 * RADIUS);
    }
  });
});

describe("getPaintInterval", () => {
  const linesAcross = (count: number) =>
    Array.from({ length: count }, (): FlowRun => ({ points: [{ x: 0, y: 0 }, { x: 1800, y: 0 }], start: 0 }));

  it("moves the dashes by about a pixel, and less often the more of them there are", () => {
    expect(getPaintInterval([], 1)).toBeCloseTo(1000 / 30);
    expect(getPaintInterval(linesAcross(60), 1)).toBeCloseTo(1000 / 30);
    expect(getPaintInterval(linesAcross(61), 1)).toBeCloseTo(1000 / 20);
    expect(getPaintInterval(linesAcross(120), 1)).toBeCloseTo(1000 / 15);
    expect(getPaintInterval(linesAcross(60), 2)).toBeCloseTo(1000 / 15);
  });

  it("stays fast enough to show where the dashes are going", () => {
    const dashesMovePerPaint = (getPaintInterval(linesAcross(100_000), 2) / 1000) * 36;
    expect(dashesMovePerPaint).toBeLessThan(18 / 2);
  });
});

describe("getVisibleCards", () => {
  it("gives the screen boxes of the cards on the canvas only", () => {
    const at = (x: number, y: number) => ({ ...createEntity({ name: "t", columns: [] }), position: { x, y }, width: 50, height: 20 });
    expect(getVisibleCards([at(-50, 0), at(-56, 0), at(0, 299), at(0, 300)], viewport, WIDTH, HEIGHT)).toEqual([
      { x: -90, y: 0, width: 100, height: 40 },
      { x: 10, y: 598, width: 100, height: 40 },
    ]);
  });
});

describe("drawFlow", () => {
  it("moves the dashes with time and wipes them off badges and cards", () => {
    const ctx = {
      save: vi.fn(), restore: vi.fn(), setLineDash: vi.fn(), beginPath: vi.fn(), moveTo: vi.fn(),
      lineTo: vi.fn(), arcTo: vi.fn(), stroke: vi.fn(), clearRect: vi.fn(), lineDashOffset: 0,
    };
    const paint = (time: number, start = 0) => {
      const run = { points: [{ x: 0, y: 0 }, { x: 9, y: 0 }], start };
      drawFlow(ctx as unknown as CanvasRenderingContext2D, [run], 1, time, COLORS, [
        { x: 1, y: 2, width: 3, height: 4 },
      ]);
      return ctx.lineDashOffset;
    };
    expect(paint(0)).not.toBe(paint(100));
    expect(paint(0, 5)).toBe(paint(0) + 5);
    expect(ctx.clearRect).toHaveBeenCalledWith(1, 2, 3, 4);
    expect(ctx.clearRect.mock.invocationCallOrder[0]).toBeGreaterThan(ctx.stroke.mock.invocationCallOrder[0]);
  });
});
