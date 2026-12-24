import "../../test/stubDocument";
import { describe, expect, it } from "vitest";
import { recalcEntityDimensions } from "../../canvas/measure";
import { screenToWorld, worldToScreen } from "../../canvas/viewport";
import { layoutByDomain } from "../../core/layout/domain";
import { createEcommerceSample } from "../../core/samples/ecommerce";
import { resolveCameraMove, type CameraContext } from "../camera";

const sample = createEcommerceSample();
const entities = layoutByDomain(sample.entities.map(recalcEntityDimensions), sample.relations);
const orders = entities.find((entity) => entity.name === "orders")!;
const context: CameraContext = {
  schema: { entities, relations: sample.relations },
  hiddenEntityIds: new Set(),
  detail: "auto",
  viewport: { offsetX: 0, offsetY: 0, zoom: 1 },
  width: 1000,
  height: 700,
};

describe("resolveCameraMove", () => {
  it("fits every table below the floating controls", () => {
    const viewport = resolveCameraMove({ kind: "fit" }, context)!;
    for (const entity of entities) {
      const topLeft = worldToScreen(viewport, entity.position.x, entity.position.y);
      expect(topLeft.x).toBeGreaterThanOrEqual(0);
      expect(topLeft.y).toBeGreaterThanOrEqual(48);
      expect(topLeft.x + entity.width * viewport.zoom).toBeLessThanOrEqual(context.width);
    }
  });

  it("raises a far-away zoom to a readable one when jumping to a table", () => {
    const viewport = resolveCameraMove(
      { kind: "entity", entityId: orders.id },
      { ...context, viewport: { offsetX: 0, offsetY: 0, zoom: 0.3 } },
    )!;
    expect(viewport.zoom).toBe(0.75);
    expect(screenToWorld(viewport, 500, 350).x).toBeCloseTo(orders.position.x + orders.width / 2);
  });

  it("moves only as far as needed to reveal a table", () => {
    expect(resolveCameraMove({ kind: "reveal", entityId: orders.id }, context)).toBeNull();
    const viewport = resolveCameraMove(
      { kind: "reveal", entityId: orders.id },
      { ...context, viewport: { offsetX: -orders.position.x - 50, offsetY: 0, zoom: 1 } },
    )!;
    expect(orders.position.x + viewport.offsetX).toBe(24);
    expect(viewport.offsetY).toBe(0);
  });

  it("zooms around the middle", () => {
    const viewport = resolveCameraMove({ kind: "zoom", zoom: 2 }, context)!;
    expect(screenToWorld(viewport, 500, 350)).toEqual(screenToWorld(context.viewport, 500, 350));
  });

  it("does nothing before the canvas has a size, or for a table that is hidden", () => {
    expect(resolveCameraMove({ kind: "fit" }, { ...context, width: 0 })).toBeNull();
    expect(resolveCameraMove(
      { kind: "entity", entityId: orders.id },
      { ...context, hiddenEntityIds: new Set([orders.id]) },
    )).toBeNull();
  });
});
