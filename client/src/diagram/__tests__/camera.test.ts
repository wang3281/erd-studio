import "../../test/stubDocument";
import { describe, expect, it } from "vitest";
import { recalcEntityDimensions } from "../../canvas/measure";
import { buildDisplaySchema, resolveDetailLevel } from "../../canvas/display";
import { screenToWorld, worldToScreen, type Viewport } from "../../canvas/viewport";
import { createColumn, createEntity } from "../../core/model/factory";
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
  topInset: 48,
};

/** Cards as drawn at the resulting zoom, in screen pixels. */
function drawnCards(viewport: Viewport, from: CameraContext) {
  return buildDisplaySchema(from.schema.entities, from.schema.relations, resolveDetailLevel(from.detail, viewport.zoom))
    .entities.map((entity) => ({
      id: entity.id,
      left: entity.position.x * viewport.zoom + viewport.offsetX,
      top: entity.position.y * viewport.zoom + viewport.offsetY,
      right: (entity.position.x + entity.width) * viewport.zoom + viewport.offsetX,
      bottom: (entity.position.y + entity.height) * viewport.zoom + viewport.offsetY,
    }));
}

describe("resolveCameraMove", () => {
  it("fits every table below the floating controls", () => {
    const viewport = resolveCameraMove({ kind: "fit" }, context)!;
    for (const card of drawnCards(viewport, context)) {
      expect(card.left).toBeGreaterThanOrEqual(0);
      expect(card.top).toBeGreaterThanOrEqual(48);
      expect(card.right).toBeLessThanOrEqual(context.width);
      expect(card.bottom).toBeLessThanOrEqual(context.height);
    }
  });

  it("measures the cards of the level it ends up in", () => {
    // Full cards fit at under 50%, name-only cards at over 50%, key columns in between.
    const table = (name: string, x: number, y: number, keys: number) => recalcEntityDimensions({
      ...createEntity({ name }),
      position: { x, y },
      columns: Array.from({ length: 24 }, (_, index) => createColumn({ name: `c${index}`, type: "bigint", isForeignKey: index < keys })),
    });
    const tall = { entities: [table("a", 0, 0, 2), table("facts", 300, 720, 16)], relations: [] };
    for (let height = 400; height <= 1000; height += 20) {
      const small = { ...context, schema: tall, height };
      const viewport = resolveCameraMove({ kind: "fit" }, small)!;
      for (const card of drawnCards(viewport, small)) expect(card.bottom).toBeLessThanOrEqual(height);
    }
  });

  it("keeps fitted tables out from under the minimap", () => {
    for (const [width, height] of [[1440, 780], [1180, 780], [1000, 700], [820, 640]]) {
      const minimap = { x: width - 210, y: height - 174, width: 202, height: 166 };
      const covered = { ...context, width, height, minimap };
      const viewport = resolveCameraMove({ kind: "fit" }, covered)!;
      for (const card of drawnCards(viewport, covered)) {
        expect(card.right <= minimap.x || card.bottom <= minimap.y).toBe(true);
        expect(card.left).toBeGreaterThanOrEqual(0);
        expect(card.top).toBeGreaterThanOrEqual(48);
      }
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

  it("reveals a table beside the minimap and below the controls", () => {
    const minimap = { x: 790, y: 526, width: 202, height: 166 };
    const at = (x: number, y: number) => ({ offsetX: x - orders.position.x, offsetY: y - orders.position.y, zoom: 1 });
    const move = { kind: "reveal", entityId: orders.id } as const;

    const beside = resolveCameraMove(move, { ...context, minimap, viewport: at(740, 500) })!;
    expect(drawnCards(beside, context).find((card) => card.id === orders.id)!.right).toBeLessThanOrEqual(minimap.x);

    // Jumping there from the search centers the table, but keeps clear in the same way.
    const jumped = resolveCameraMove({ kind: "entity", entityId: orders.id, zoom: 1.5 }, { ...context, minimap })!;
    const card = drawnCards(jumped, context).find((item) => item.id === orders.id)!;
    expect(card.right <= minimap.x || card.bottom <= minimap.y).toBe(true);

    const below = resolveCameraMove(move, { ...context, minimap, viewport: at(300, 20) })!;
    expect(orders.position.y + below.offsetY).toBeGreaterThanOrEqual(48);
    expect(below.offsetX).toBe(at(300, 20).offsetX);
  });

  it("stays put when a visible part of an oversized table is clicked", () => {
    const long = recalcEntityDimensions({
      ...createEntity({ name: "long" }),
      columns: Array.from({ length: 60 }, (_, index) => createColumn({ name: `c${index}`, type: "int" })),
    });
    const tall: CameraContext = {
      ...context,
      schema: { entities: [long], relations: [] },
      detail: "full",
      viewport: { offsetX: 200, offsetY: -800, zoom: 1 },
    };
    const click = (screenY: number) =>
      resolveCameraMove({ kind: "reveal", entityId: long.id, point: { x: 50, y: screenY + 800 } }, tall);
    expect(click(300)).toBeNull();
    // Now covered by the drawer that opened below, so only that row moves up.
    expect(click(690)?.offsetY).toBe(-800 - 14);
  });

  it("starts at the name when jumping to a table taller than the canvas", () => {
    const viewport = resolveCameraMove(
      { kind: "entity", entityId: orders.id, zoom: 3 },
      { ...context, detail: "full", height: 300 },
    )!;
    expect(worldToScreen(viewport, 0, orders.position.y).y).toBeCloseTo(64);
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
