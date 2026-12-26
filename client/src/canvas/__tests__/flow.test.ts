import { describe, expect, it, vi } from "vitest";
import { createColumn, createEntity, createRelation } from "../../core/model/factory";
import { getRelationFlow } from "../../core/model/graph";
import { COLORS } from "../constants";
import { drawFlow, getFlowPaths } from "../flow";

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

describe("drawFlow", () => {
  it("moves the dashes with time and wipes them off badges and cards", () => {
    const ctx = {
      save: vi.fn(), restore: vi.fn(), setLineDash: vi.fn(), beginPath: vi.fn(), moveTo: vi.fn(),
      lineTo: vi.fn(), arcTo: vi.fn(), stroke: vi.fn(), clearRect: vi.fn(), lineDashOffset: 0,
    };
    const paint = (time: number) => {
      drawFlow(ctx as unknown as CanvasRenderingContext2D, [[{ x: 0, y: 0 }, { x: 9, y: 0 }]], 1, time, COLORS, [
        { x: 1, y: 2, width: 3, height: 4 },
      ]);
      return ctx.lineDashOffset;
    };
    expect(paint(0)).not.toBe(paint(100));
    expect(ctx.clearRect).toHaveBeenCalledWith(1, 2, 3, 4);
    expect(ctx.clearRect.mock.invocationCallOrder[0]).toBeGreaterThan(ctx.stroke.mock.invocationCallOrder[0]);
  });
});
