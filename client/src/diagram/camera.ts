import type { ERDSchema } from "../core/model/types";
import type { Viewport } from "../canvas/viewport";
import {
  clampZoom,
  createViewportCenteredOn,
  createViewportToFit,
  screenToWorld,
  worldToScreen,
} from "../canvas/viewport";
import { buildDisplaySchema, resolveDetailLevel, type DetailMode } from "../canvas/display";
import { DOMAIN_BOX_PADDING, DOMAIN_LABEL_HEIGHT } from "../core/layout/domain";

/**
 * A camera move, resolved by the canvas once it knows its own size. Opening the
 * drawer and jumping to a table happen together, and the target has to be
 * centered in what is left after the drawer has opened.
 */
export type CameraMove =
  /** Center a table, at `zoom` or else at the current zoom raised to a readable level. */
  | { kind: "entity"; entityId: string; zoom?: number }
  /**
   * Bring a table into view with the smallest move, or none. `point` (world) is
   * what was clicked: for a card larger than the canvas only that stays visible.
   */
  | { kind: "reveal"; entityId: string; point?: { x: number; y: number } }
  /** Show the given tables, or all of them, at `zoom` or else as large as fits. */
  | { kind: "fit"; entityIds?: readonly string[]; zoom?: number }
  /** Put a world point in the middle. */
  | { kind: "point"; x: number; y: number; zoom: number }
  /** Zoom around the middle of the canvas. */
  | { kind: "zoom"; zoom: number };

export interface CameraContext {
  schema: Pick<ERDSchema, "entities" | "relations">;
  hiddenEntityIds: ReadonlySet<string>;
  detail: DetailMode;
  viewport: Viewport;
  width: number;
  height: number;
  /** Height taken by the floating buttons and the join path at the top of the canvas. */
  topInset?: number;
  /** Where the minimap covers the canvas, in canvas pixels. */
  minimap?: ScreenBox | null;
}

const READABLE_ZOOM = 0.75;
const MAX_FIT_ZOOM = 1;
const FIT_PADDING = 16;
const REVEAL_MARGIN = 24;
/** How much smaller a fitted view may get to keep clear of the minimap. */
const MIN_SHRINK = 0.6;
/** Smallest gap between a card and the minimap. */
const MINIMAP_GAP = 8;

interface ScreenBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

function toScreenBox(item: { position: { x: number; y: number }; width: number; height: number }, viewport: Viewport): ScreenBox {
  return {
    x: item.position.x * viewport.zoom + viewport.offsetX,
    y: item.position.y * viewport.zoom + viewport.offsetY,
    width: item.width * viewport.zoom,
    height: item.height * viewport.zoom,
  };
}

function overlaps(box: ScreenBox, other: ScreenBox): boolean {
  return box.x < other.x + other.width && box.x + box.width > other.x
    && box.y < other.y + other.height && box.y + box.height > other.y;
}

/** The move that takes a box out from under the minimap: to the left, or else up. */
function clearOfMinimap(box: ScreenBox, minimap: ScreenBox | null, minTop: number): { dx: number; dy: number } {
  if (minimap && overlaps(box, minimap)) {
    const dx = minimap.x - MINIMAP_GAP - (box.x + box.width);
    const dy = minimap.y - MINIMAP_GAP - (box.y + box.height);
    if (box.x + dx >= REVEAL_MARGIN) return { dx, dy: 0 };
    if (box.y + dy >= minTop) return { dx: 0, dy };
  }
  return { dx: 0, dy: 0 };
}

/** How far to move the span [start, end] so that it, or else `anchor`, lies within [min, max]. */
function shiftIntoRange(start: number, end: number, min: number, max: number, anchor?: number): number {
  if (end - start > max - min) {
    if (anchor === undefined) return min - start;
    start = anchor;
    end = anchor;
  }
  if (start < min) return min - start;
  return end > max ? max - end : 0;
}

function displayedAt(context: CameraContext, zoom: number) {
  const { schema, detail, hiddenEntityIds } = context;
  return buildDisplaySchema(schema.entities, schema.relations, resolveDetailLevel(detail, zoom), hiddenEntityIds).entities;
}

export function resolveCameraMove(move: CameraMove, context: CameraContext): Viewport | null {
  const { viewport, width, height, topInset = 0, minimap = null } = context;
  if (width <= 0 || height <= 0) return null;

  switch (move.kind) {
    case "entity": {
      const zoom = clampZoom(move.zoom ?? Math.max(viewport.zoom, READABLE_ZOOM));
      const entity = displayedAt(context, zoom).find((item) => item.id === move.entityId);
      if (!entity) return null;
      const centered = createViewportCenteredOn(entity, width, height - topInset, zoom, 0);
      // A card taller than the canvas starts at its name, not somewhere in its middle.
      const top = Math.max(FIT_PADDING, entity.position.y * zoom + centered.offsetY);
      const next = { ...centered, offsetY: topInset + top - entity.position.y * zoom };
      const { dx, dy } = clearOfMinimap(toScreenBox(entity, next), minimap, topInset + FIT_PADDING);
      return { ...next, offsetX: next.offsetX + dx, offsetY: next.offsetY + dy };
    }

    case "reveal": {
      const entity = displayedAt(context, viewport.zoom).find((item) => item.id === move.entityId);
      if (!entity) return null;
      const box = toScreenBox(entity, viewport);
      const anchor = move.point && worldToScreen(viewport, move.point.x, move.point.y);
      const minTop = Math.max(REVEAL_MARGIN, topInset + FIT_PADDING);
      const dx = shiftIntoRange(box.x, box.x + box.width, REVEAL_MARGIN, width - REVEAL_MARGIN, anchor?.x);
      const dy = shiftIntoRange(box.y, box.y + box.height, minTop, height - REVEAL_MARGIN, anchor?.y);
      const clear = clearOfMinimap({ ...box, x: box.x + dx, y: box.y + dy }, minimap, minTop);
      const moveX = dx + clear.dx;
      const moveY = dy + clear.dy;
      if (moveX === 0 && moveY === 0) return null;
      return { ...viewport, offsetX: viewport.offsetX + moveX, offsetY: viewport.offsetY + moveY };
    }

    case "fit": {
      const wanted = move.entityIds ? new Set(move.entityIds) : null;
      const pick = (zoom: number) => displayedAt(context, zoom).filter((item) => !wanted || wanted.has(item.id));
      if (pick(1).length === 0) return null;

      const fitInto = (areaWidth: number, areaHeight: number): Viewport => {
        const fitted = (items: ReturnType<typeof pick>): Viewport => {
          const fit = createViewportToFit(items.map(withDomainFrame), areaWidth, areaHeight, FIT_PADDING);
          const zoom = clampZoom(move.zoom ?? Math.min(fit.zoom, MAX_FIT_ZOOM));
          const center = screenToWorld(fit, areaWidth / 2, areaHeight / 2);
          const centered = viewportAt(center.x, center.y, zoom, areaWidth, areaHeight);
          return { ...centered, offsetY: centered.offsetY + topInset };
        };
        // Cards get shorter as detail drops, so the zoom that fits full cards can
        // land in a level with shorter ones, and refitting those can land one
        // level up again. After the third pass no card is taller than measured.
        const first = fitted(pick(1.5));
        const second = fitted(pick(first.zoom));
        return fitted(pick(second.zoom));
      };

      const freeHeight = height - topInset;
      const whole = fitInto(width, freeHeight);
      if (!minimap) return whole;
      const items = pick(whole.zoom);
      const covered = items.map((item) => toScreenBox(item, whole)).filter((box) => overlaps(box, minimap));
      if (covered.length === 0) return whole;

      // Often the content only has to move over within its own margins.
      const frames = items.map((item) => toScreenBox(withDomainFrame(item), whole));
      const beside = Math.max(...covered.map((box) => box.x + box.width)) + MINIMAP_GAP - minimap.x;
      const above = Math.max(...covered.map((box) => box.y + box.height)) + MINIMAP_GAP - minimap.y;
      const besideFits = beside <= Math.min(...frames.map((box) => box.x)) - FIT_PADDING;
      const aboveFits = above <= Math.min(...frames.map((box) => box.y)) - topInset - FIT_PADDING;
      if (besideFits && (!aboveFits || beside <= above)) return { ...whole, offsetX: whole.offsetX - beside };
      if (aboveFits) return { ...whole, offsetY: whole.offsetY - above };
      if (move.zoom !== undefined) return whole;

      const left = fitInto(minimap.x, freeHeight);
      const upper = fitInto(width, minimap.y - topInset);
      const smaller = left.zoom >= upper.zoom ? left : upper;
      // On a very small canvas, a little overlap is better than an unreadable diagram.
      return smaller.zoom >= whole.zoom * MIN_SHRINK ? smaller : whole;
    }

    case "point":
      return viewportAt(move.x, move.y, clampZoom(move.zoom), width, height);

    case "zoom": {
      const center = screenToWorld(viewport, width / 2, height / 2);
      return viewportAt(center.x, center.y, clampZoom(move.zoom), width, height);
    }
  }
}

/** A table with the padding and label of the domain box that may be drawn around it. */
function withDomainFrame(item: { position: { x: number; y: number }; width: number; height: number }) {
  return {
    position: { x: item.position.x - DOMAIN_BOX_PADDING, y: item.position.y - DOMAIN_BOX_PADDING - DOMAIN_LABEL_HEIGHT },
    width: item.width + DOMAIN_BOX_PADDING * 2,
    height: item.height + DOMAIN_BOX_PADDING * 2 + DOMAIN_LABEL_HEIGHT,
  };
}

function viewportAt(x: number, y: number, zoom: number, width: number, height: number): Viewport {
  return { offsetX: width / 2 - x * zoom, offsetY: height / 2 - y * zoom, zoom };
}
