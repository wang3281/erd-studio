import type { ERDSchema } from "../core/model/types";
import type { Viewport } from "../canvas/viewport";
import {
  clampZoom,
  createViewportCenteredOn,
  createViewportToFit,
  screenToWorld,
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
  /** Center a table only when it is not already in view. */
  | { kind: "reveal"; entityId: string }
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
}

const READABLE_ZOOM = 0.75;
const MAX_FIT_ZOOM = 1;
const FIT_PADDING = 16;
/** Floating buttons cover this much of the top of the canvas. */
const CONTROLS_HEIGHT = 48;
const REVEAL_MARGIN = 24;

function displayedAt(context: CameraContext, zoom: number) {
  const { schema, detail, hiddenEntityIds } = context;
  return buildDisplaySchema(schema.entities, schema.relations, resolveDetailLevel(detail, zoom), hiddenEntityIds).entities;
}

export function resolveCameraMove(move: CameraMove, context: CameraContext): Viewport | null {
  const { viewport, width, height } = context;
  if (width <= 0 || height <= 0) return null;

  switch (move.kind) {
    case "entity": {
      const zoom = clampZoom(move.zoom ?? Math.max(viewport.zoom, READABLE_ZOOM));
      const entity = displayedAt(context, zoom).find((item) => item.id === move.entityId);
      return entity ? createViewportCenteredOn(entity, width, height, zoom, 0) : null;
    }

    case "reveal": {
      const entity = displayedAt(context, viewport.zoom).find((item) => item.id === move.entityId);
      if (!entity) return null;
      const left = entity.position.x * viewport.zoom + viewport.offsetX;
      const top = entity.position.y * viewport.zoom + viewport.offsetY;
      const right = left + entity.width * viewport.zoom;
      const bottom = top + entity.height * viewport.zoom;
      let dx = 0;
      let dy = 0;
      if (right > width - REVEAL_MARGIN) dx = width - REVEAL_MARGIN - right;
      if (left + dx < REVEAL_MARGIN) dx = REVEAL_MARGIN - left;
      if (bottom > height - REVEAL_MARGIN) dy = height - REVEAL_MARGIN - bottom;
      if (top + dy < REVEAL_MARGIN) dy = REVEAL_MARGIN - top;
      if (dx === 0 && dy === 0) return null;
      return { ...viewport, offsetX: viewport.offsetX + dx, offsetY: viewport.offsetY + dy };
    }

    case "fit": {
      const wanted = move.entityIds ? new Set(move.entityIds) : null;
      const pick = (zoom: number) => displayedAt(context, zoom).filter((item) => !wanted || wanted.has(item.id));
      const fitted = (items: ReturnType<typeof pick>) => {
        if (items.length === 0) return null;
        // Leave room for the domain label above the topmost table.
        const framed = items.map((item) => ({
          position: { x: item.position.x - DOMAIN_BOX_PADDING, y: item.position.y - DOMAIN_BOX_PADDING - DOMAIN_LABEL_HEIGHT },
          width: item.width + DOMAIN_BOX_PADDING * 2,
          height: item.height + DOMAIN_BOX_PADDING * 2 + DOMAIN_LABEL_HEIGHT,
        }));
        const freeHeight = height - CONTROLS_HEIGHT;
        const fit = createViewportToFit(framed, width, freeHeight, FIT_PADDING);
        const zoom = clampZoom(move.zoom ?? Math.min(fit.zoom, MAX_FIT_ZOOM));
        const center = screenToWorld(fit, width / 2, freeHeight / 2);
        const centered = viewportAt(center.x, center.y, zoom, width, freeHeight);
        return { ...centered, offsetY: centered.offsetY + CONTROLS_HEIGHT };
      };
      // Cards get shorter as detail drops, so the zoom that fits full cards can
      // land in a level with shorter ones. Refit once at the level it landed in.
      const first = fitted(pick(1.5));
      return first && fitted(pick(first.zoom));
    }

    case "point":
      return viewportAt(move.x, move.y, clampZoom(move.zoom), width, height);

    case "zoom": {
      const center = screenToWorld(viewport, width / 2, height / 2);
      return viewportAt(center.x, center.y, clampZoom(move.zoom), width, height);
    }
  }
}

function viewportAt(x: number, y: number, zoom: number, width: number, height: number): Viewport {
  return { offsetX: width / 2 - x * zoom, offsetY: height / 2 - y * zoom, zoom };
}
