import type { ERDSchema } from "../model/types";
import { createPrintView, render } from "../../canvas/renderer";
import { getAllRelationRoutes } from "../../canvas/routing";
import { resolveDomains } from "../model/domains";
import type { RelationNotation } from "../share/viewUrl";
import type { Theme } from "../../canvas/constants";
import { FONTS, getColors } from "../../canvas/constants";

const PADDING = 40;
const BASE_SCALE = 2; // 2x for crisp export
export const MAX_EXPORT_AXIS = 16_384;
export const MAX_EXPORT_PIXELS = 64_000_000;

/** The files of the worker come from the server, which may never answer. Drawing takes as long as it needs. */
const WORKER_LOAD_LIMIT_MS = 10_000;

type Diagram = Pick<ERDSchema, "entities" | "relations">;

export interface ImageRequest {
  schema: Diagram;
  theme: Theme;
  notation: RelationNotation;
  /** The web fonts of the page, which do not exist in a worker, as arguments of the FontFace constructor. */
  fonts: Array<[family: string, source: string, descriptors: FontFaceDescriptors]>;
  /** What measureFonts() returns on the page. */
  fontWidth: number;
}

/** "loaded" when the worker has its files, then the picture, or null if it cannot draw it. */
export type ImageResponse = "loaded" | Blob | null;

/**
 * Render the full ERD schema to a PNG blob using an offscreen canvas, in a worker if the browser can.
 * Returns null if the schema has no entities or contains non-finite geometry.
 */
export async function exportToImage(
  schema: ERDSchema,
  theme: Theme = "light",
  notation: RelationNotation = "arrow",
): Promise<Blob | null> {
  if (schema.entities.length === 0) return null;

  if (typeof Worker === "function" && typeof OffscreenCanvas === "function") {
    try {
      const { entities, relations } = schema;
      const blob = await drawInWorker({
        schema: { entities, relations },
        theme,
        notation,
        fonts: getWebFonts(),
        fontWidth: measureFonts(document.createElement("canvas")),
      });
      if (blob) return blob;
    } catch {
      // The page can draw the same picture. It only stands still meanwhile.
    }
  }

  const canvas = drawImage(schema, theme, notation, (width, height) =>
    Object.assign(document.createElement("canvas"), { width, height }));
  return new Promise<Blob | null>((resolve) => {
    if (canvas) canvas.toBlob((blob) => resolve(blob), "image/png");
    else resolve(null);
  });
}

function drawInWorker(request: ImageRequest): Promise<Blob | null> {
  const worker = new Worker(new URL("./image.worker.ts", import.meta.url), { type: "module" });
  return new Promise<Blob | null>((resolve, reject) => {
    const timer = setTimeout(reject, WORKER_LOAD_LIMIT_MS);
    worker.onmessage = ({ data }: MessageEvent<ImageResponse>) => {
      clearTimeout(timer);
      if (data !== "loaded") resolve(data);
    };
    worker.onerror = reject;
    worker.addEventListener("messageerror", reject); // Chromium has no onmessageerror here.
    worker.postMessage(request);
  }).finally(() => worker.terminate());
}

function getWebFonts(): ImageRequest["fonts"] {
  const rules = [...document.styleSheets].flatMap((sheet) => {
    try {
      return [...sheet.cssRules];
    } catch {
      return []; // a sheet of another origin, such as one from a browser extension
    }
  });
  return rules.filter((rule) => rule instanceof CSSFontFaceRule).map(({ style }) => {
    const get = (name: string) => style.getPropertyValue(name);
    return [get("font-family").replace(/["']/g, ""), get("src"), {
      weight: get("font-weight") || "normal",
      style: get("font-style") || "normal",
      unicodeRange: get("unicode-range") || "U+0-10FFFF",
    }];
  });
}

/** A number that differs between two places where the browser draws text with different fonts. */
export function measureFonts(canvas: HTMLCanvasElement | OffscreenCanvas): number {
  const ctx = canvas.getContext("2d") as CanvasRenderingContext2D;
  return Object.values(FONTS).reduce((sum, font) => {
    ctx.font = font;
    return sum + ctx.measureText("Ag").width;
  }, 0);
}

/** Draws the full schema on a new canvas. Returns null if there is no canvas or the geometry is not finite. */
export function drawImage<C extends HTMLCanvasElement | OffscreenCanvas>(
  schema: Diagram,
  theme: Theme,
  notation: RelationNotation,
  createCanvas: (width: number, height: number) => C,
): C | null {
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

  const canvas = createCanvas(canvasW, canvasH);
  const ctx = canvas.getContext("2d") as CanvasRenderingContext2D | null;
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

  return canvas;
}
