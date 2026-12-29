import type { Entity } from "../core/model/types";
import { ENTITY_PADDING, FONTS, DEFAULT_WIDTH, ROW_HEIGHT, getHeaderHeight } from "./constants";

/** Icon, padding and trailing gap of a key badge (see drawKeyBadge in renderer.ts). */
const KEY_BADGE_CHROME = 26;

/** An import has at most 40,000 columns, so its texts fit even if none repeats. */
const MAX_TEXTS_PER_FONT = 50_000;

interface TextWidths {
  /** Keeps its font, because setting one takes about as long as measuring a text. */
  ctx: { measureText: (text: string) => { width: number } };
  widths: Map<string, number>;
}

const widthsByFont = new Map<string, TextWidths>();

/** The web fonts of the page whose arrival is noticed. */
let watchedFonts = new Set<FontFace>();

/** Web fonts that have arrived since the last measurement. */
let newFonts: FontFace[] = [];

function watchFonts(): void {
  watchedFonts = new Set(document.fonts);
  watchedFonts.forEach((font) => {
    // A font that fails changes nothing: its fallback was measured from the start.
    if (font.status !== "loaded") font.loaded.then(() => newFonts.push(font), () => {});
  });
}

/**
 * A stylesheet with a font that is added or removed later, for example by a browser
 * extension, can make the browser replace the objects of all web fonts of the page.
 */
function startOverWithOtherFonts(): void {
  if (Array.from(document.fonts).some((font) => !watchedFonts.has(font))) widthsByFont.clear();
}

// Listens from the start, to come before the listener that measures all cards again.
if (typeof document !== "undefined") document.fonts?.addEventListener("loadingdone", startOverWithOtherFonts);

/**
 * Line breaks are measured as spaces, and a letter with marks, or Hangul jamo,
 * may be measured as the one character they make up.
 */
const MEASURED_AS_OTHERS = "\\p{C}\\p{M}\\u1100-\\u11FF";

/** Web fonts arrive in pieces, each for certain characters. Only texts with one of them can have a new width. */
function forgetChangedWidths(): void {
  const ranges = newFonts.map((font) => font.unicodeRange).join().matchAll(/U\+([\dA-F]+)(?:-([\dA-F]+))?/gi);
  const characters = Array.from(ranges, ([, first, last = first]) => `\\u{${first}}-\\u{${last}}`).join("");
  const changed = new RegExp(`[${MEASURED_AS_OTHERS}${characters}]`, "u");
  // The main piece of a font has the space. For characters without a web font, macOS can choose another one by it.
  const isMainPiece = changed.test(" ");
  newFonts = [];
  for (const { widths } of widthsByFont.values()) {
    for (const text of widths.keys()) if (isMainPiece || changed.test(text)) widths.delete(text);
  }
}

function createCanvasContext(font: string): CanvasRenderingContext2D {
  if (widthsByFont.size === 0) watchFonts();
  const canvas = document.createElement("canvas");
  canvas.width = 1;
  canvas.height = 1;
  const ctx = canvas.getContext("2d")!;
  ctx.font = font;
  return ctx;
}

/**
 * For the MCP server, which has no canvas. The letters of the monospaced font are 0.6em
 * wide and Hangul at most 1em. The app measures every table again when it opens a project.
 */
function createEstimatingContext(font: string): TextWidths["ctx"] {
  const size = Number(/([\d.]+)px/.exec(font)?.[1]);
  return {
    measureText: (text) => ({
      width: Array.from(text).reduce((sum, character) => sum + (character < "\u1100" ? 0.6 : 1) * size, 0),
    }),
  };
}

function getWidths(font: string): TextWidths {
  let known = widthsByFont.get(font);
  if (!known) {
    const ctx = typeof document === "undefined" ? createEstimatingContext(font) : createCanvasContext(font);
    known = { ctx, widths: new Map() };
    widthsByFont.set(font, known);
  }
  return known;
}

function textW(font: string, text: string): number {
  const { ctx, widths } = getWidths(font);
  let width = widths.get(text);
  if (width === undefined) {
    width = ctx.measureText(text).width;
    if (widths.size >= MAX_TEXTS_PER_FONT) widths.clear();
    widths.set(text, width);
  }
  return width;
}

/** Measure the minimum width needed for an entity based on its content. */
export function calcEntityWidth(entity: Entity): number {
  if (newFonts.length > 0) forgetChangedWidths();
  const pad = ENTITY_PADDING;
  const gap = 24; // min gap between left (name+comment) and right (NN+type)

  // Header: name and comment
  let maxW = textW(FONTS.header, entity.name) + pad * 2;
  if (entity.comment) {
    maxW = Math.max(maxW, textW(FONTS.headerComment, entity.comment) + pad * 2 + 16);
  }

  // Each column row. A key badge is an icon plus two letters; a column can carry both.
  const badgeW = textW(FONTS.nnBadge, "PK") + KEY_BADGE_CHROME;
  for (const col of entity.columns) {
    const iconW = (col.isPrimaryKey ? badgeW : 0) + (col.isForeignKey ? badgeW : 0);
    const nameW = textW(FONTS.column, col.name);
    const commentW = col.comment ? textW(FONTS.columnComment, col.comment) + 16 : 0;
    const nnW = !col.nullable ? textW(FONTS.nnBadge, "NN") + 6 : 0;
    const uqW = col.isUnique && !col.isPrimaryKey ? textW(FONTS.nnBadge, "UQ") + 6 : 0;
    const typeW = textW(FONTS.columnType, col.type);
    const rowW = pad + iconW + nameW + commentW + gap + uqW + nnW + typeW + pad;
    maxW = Math.max(maxW, rowW);
  }

  return Math.max(DEFAULT_WIDTH, Math.ceil(maxW));
}

export function calcEntityHeight(columnCount: number, hasComment = false): number {
  return getHeaderHeight(hasComment) + ROW_HEIGHT * columnCount;
}

/** Return a new entity with recalculated width and height. */
export function recalcEntityDimensions(entity: Entity): Entity {
  const width = calcEntityWidth(entity);
  const height = calcEntityHeight(entity.columns.length, !!entity.comment);
  if (width === entity.width && height === entity.height) return entity;
  return { ...entity, width, height };
}
