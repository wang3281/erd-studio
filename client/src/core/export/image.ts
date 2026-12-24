import type { ERDSchema } from "../model/types";
import { createPrintView, render } from "../../canvas/renderer";
import { getAllRelationRoutes } from "../../canvas/routing";
import { resolveDomains } from "../model/domains";
import type { RelationNotation } from "../share/viewUrl";
import type { Theme } from "../../canvas/constants";
import { getColors } from "../../canvas/constants";

const PADDING = 40;
const BASE_SCALE = 2; // 2x for crisp export
export const MAX_EXPORT_AXIS = 16_384;
export const MAX_EXPORT_PIXELS = 64_000_000;

/**
 * Render the full ERD schema to a PNG blob using an offscreen canvas.
 * Returns null if the schema has no entities or contains non-finite geometry.
 */
export async function exportToImage(
  schema: ERDSchema,
  theme: Theme = "light",
  notation: RelationNotation = "arrow",
): Promise<Blob | null> {
  if (schema.entities.length === 0) return null;

  // Calculate bounding box of all entities
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const e of schema.entities) {
    const { x, y } = e.position;
    const { width, height } = e;
    if (
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      !Number.isFinite(width) ||
      !Number.isFinite(height)
    ) {
      return null;
    }
    const safeW = Math.max(0, width);
    const safeH = Math.max(0, height);
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x + safeW);
    maxY = Math.max(maxY, y + safeH);
  }

  // Lines and the badges on them run around the tables, not only between them.
  const routes = getAllRelationRoutes(schema);
  for (const { points } of routes.values()) {
    for (const { x, y } of points) {
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
  }

  const contentW = maxX - minX + PADDING * 2;
  const contentH = maxY - minY + PADDING * 2;
  if (
    !Number.isFinite(contentW) ||
    !Number.isFinite(contentH) ||
    contentW <= 0 ||
    contentH <= 0
  ) {
    return null;
  }

  // Two-phase overflow-free dynamic scaling: clamp axes first so scaledArea is
  // guaranteed <= MAX_EXPORT_AXIS^2 (no IEEE-754 overflow on extreme extents).
  let scale = Math.min(BASE_SCALE, MAX_EXPORT_AXIS / contentW, MAX_EXPORT_AXIS / contentH);
  const scaledArea = (contentW * scale) * (contentH * scale);
  if (scaledArea > MAX_EXPORT_PIXELS) {
    scale *= Math.sqrt(MAX_EXPORT_PIXELS / scaledArea);
  }
  if (!Number.isFinite(scale) || scale <= 0) return null;

  const canvasW = Math.min(MAX_EXPORT_AXIS, Math.max(1, Math.floor(contentW * scale)));
  const canvasH = Math.min(MAX_EXPORT_AXIS, Math.max(1, Math.floor(contentH * scale)));

  // Build a viewport that frames all entities with padding
  const viewport = {
    offsetX: (-minX + PADDING) * scale,
    offsetY: (-minY + PADDING) * scale,
    zoom: scale,
  };
  if (!Number.isFinite(viewport.offsetX) || !Number.isFinite(viewport.offsetY)) {
    return null;
  }

  const canvas = document.createElement("canvas");
  canvas.width = canvasW;
  canvas.height = canvasH;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  const noSelection = { type: "none" as const };

  const view = createPrintView(scale, {
    // A picture has no zoom to reveal more, so it always carries every column it can.
    level: scale < 0.5 ? "overview" : "full",
    notation,
    domains: resolveDomains(schema.entities),
    theme,
  });
  render(ctx, schema, viewport, noSelection, canvasW, canvasH, getColors(theme), true, undefined, routes, view);

  return new Promise<Blob | null>((resolve) => {
    canvas.toBlob((blob) => resolve(blob), "image/png");
  });
}
