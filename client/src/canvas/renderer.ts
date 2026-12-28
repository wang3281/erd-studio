import type { Column, ERDSchema, Entity, Relation } from "../core/model/types";
import type { Domain } from "../core/model/domains";
import { DOMAIN_BOX_PADDING, DOMAIN_LABEL_HEIGHT } from "../core/layout/domain";
import { getRelationFlow, isRelationVisible, type RelationFlow } from "../core/model/graph";
import type { RelationNotation } from "../core/share/viewUrl";
import type { Viewport } from "./viewport";
import { screenToWorld, worldToScreen } from "./viewport";
import { detailLevelForZoom, type DetailLevel, type DisplayEntity, type DomainBox } from "./display";
import type { Emphasis } from "./emphasis";
import type { ColorScheme, Theme } from "./constants";
import {
  ARROW_HEAD_SIZE,
  DIMMED_EDGE_ALPHA,
  DIMMED_ENTITY_ALPHA,
  DOMAIN_EDGE_ALPHA,
  FOOTER_HEIGHT,
  IDLE_EDGE_ALPHA,
  ROW_HEIGHT,
  ENTITY_PADDING,
  GRID_SIZE,
  COLORS,
  FONTS,
  getHeaderHeight,
  RELATION_ENDPOINT_RADIUS,
  CROW_FOOT_SIZE,
  CROW_FOOT_STROKE,
  RELATION_PIN_PADDING_X,
  RELATION_PIN_PADDING_Y,
  RELATION_PIN_OFFSET,
  RELATION_PIN_RADIUS,
} from "./constants";
import { getAllRelationRoutes, type Point, type RouteResult, type Side } from "./routing";

type Selection =
  | { type: "none" }
  | { type: "entity"; entityId: string }
  | { type: "column"; entityId: string; columnId: string }
  | { type: "relation"; relationId: string }
  | { type: "entities"; entityIds: string[] };

const RELATION_PIN_MIN_ZOOM = 0.6;
/** Text never gets smaller than this; what no longer fits is dropped instead. */
const MIN_ROW_FONT = 9;
const MIN_OVERVIEW_FONT = 10;
/**
 * Rows less tall than this on screen, in pixels, are left out. It is the height of a small letter at
 * MIN_ROW_FONT, so below it every line of text covers part of the next one.
 */
const MIN_READABLE_ROW = 5;
/** A card without its rows can be taller than the screen, so its name keeps to this many pixels at the top. */
const MAX_NAME_AREA = 48;
/** While the top of such a card is above this line, the name waits here, just below the canvas controls. */
const NAME_EDGE = 48;
/** Cards narrower than this on screen show no text. */
const MIN_OVERVIEW_TEXT_WIDTH = 34;
const OVERVIEW_LINE_HEIGHT = 1.08;
/** Overview text may be condensed to this share of its natural width before it is cut. */
const MIN_TEXT_SQUEEZE = 0.66;
const CORNER_RADIUS = 8;
const IDLE_BADGE_ALPHA = 0.3;
const COMPACT_BADGE_ZOOM = 0.75;
/** Strokes, arrow heads and crow's feet reach less far than this past their line, in pixels at 100%. */
const LINE_MARGIN = 24;
/** Side of the squares in which placed badges are looked up: a little wider than a badge at 100%. */
const OCCUPIED_SQUARE = 64;

export interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** How the diagram is presented: what is bright, how much of a card shows, how lines are marked. */
export interface RenderView {
  level: DetailLevel;
  notation: RelationNotation;
  emphasis: Emphasis | null;
  /** Tables drawn with the glowing border. */
  focusIds: ReadonlySet<string>;
  domains: ReadonlyMap<string, Domain>;
  domainBoxes: readonly DomainBox[];
  /** Parent and child of each relation, for when `schema` is a projection that lacks some columns. */
  flows?: ReadonlyMap<string, RelationFlow>;
  /** Where the relation that is being added starts. */
  pickedColumn?: { entityId: string; columnId: string };
  theme: Theme;
  /** For exports: every line at full strength in a neutral color, because nobody can click a picture. */
  print?: boolean;
}

/** The whole diagram with nothing singled out, as used for exports. Every column has its type. */
export function createPrintView(zoom: number, overrides: Partial<RenderView> = {}): RenderView {
  return {
    level: detailLevelForZoom(zoom) === "overview" ? "overview" : "full",
    notation: "arrow",
    emphasis: null,
    focusIds: new Set(),
    domains: new Map(),
    domainBoxes: [],
    theme: "light",
    print: true,
    ...overrides,
  };
}

interface ViewRelation {
  rel: Relation;
  route: RouteResult;
  /** True when the route runs parent → child, the direction data flows. */
  forward: boolean;
  label: string;
  active: boolean;
  hovered: boolean;
  selected: boolean;
  color: string;
  alpha: number;
}

/** Draws one frame. Returns the labels that lie on lines, so moving dashes can go around them. */
export function render(
  ctx: CanvasRenderingContext2D,
  schema: Pick<ERDSchema, "entities" | "relations">,
  viewport: Viewport,
  selection: Selection,
  canvasWidth: number,
  canvasHeight: number,
  colors: ColorScheme = COLORS,
  showInferredRelations: boolean = true,
  hoveredRelationId?: string,
  precomputedRoutes?: Map<string, RouteResult>,
  view: RenderView = createPrintView(viewport.zoom),
): Bounds[] {
  ctx.clearRect(0, 0, canvasWidth, canvasHeight);

  // Layer 1: background
  ctx.fillStyle = colors.bg;
  ctx.fillRect(0, 0, canvasWidth, canvasHeight);
  drawGrid(ctx, viewport, canvasWidth, canvasHeight, colors);

  // Pre-compute all relation routes once so endpoint collisions can be resolved together.
  // 호출부(CanvasView)가 hitTest와 공유하는 캐시를 주입하면 재계산을 생략한다.
  const routes = precomputedRoutes ?? getAllRelationRoutes(schema);

  const { emphasis, focusIds } = view;
  // A level that does not follow the zoom asks for rows even where they are too small. The card keeps its size.
  const withoutRows = view.level !== "overview" && ROW_HEIGHT * viewport.zoom < MIN_READABLE_ROW;
  const level = withoutRows ? "overview" : view.level;
  for (const box of view.domainBoxes) drawDomainBox(ctx, box, viewport, view.theme);

  // Layer 2: entity backgrounds (boxes, shadows, borders, header fills)
  const visibleEntities = schema.entities.filter((entity) => isOnScreen(entity, viewport, canvasWidth, canvasHeight));
  const entityAlpha = (entity: Entity) =>
    !emphasis || emphasis.entityIds.has(entity.id) ? 1 : DIMMED_ENTITY_ALPHA;
  const isFocusKind = emphasis !== null && emphasis.kind !== "domain";

  for (const entity of visibleEntities) {
    const focused = focusIds.has(entity.id);
    withAlpha(ctx, entityAlpha(entity), () => drawEntityBackground(ctx, entity, viewport, {
      selected: focused,
      glow: focused,
      related: isFocusKind && !focused && emphasis.entityIds.has(entity.id),
      level,
      domainColor: view.domains.get(entity.id)?.color[view.theme],
    }, colors));
  }

  // Layer 3: relations (on top of entity boxes, under text)
  const relations: ViewRelation[] = [];
  for (const rel of schema.relations) {
    if (!isRelationVisible(rel, showInferredRelations)) continue;
    const route = routes.get(rel.id);
    if (!route) continue;
    const active = emphasis?.relationIds.has(rel.id) ?? false;
    const hovered = hoveredRelationId === rel.id;
    const flow = view.flows?.get(rel.id) ?? getRelationFlow(rel, schema);
    const strong = hovered || (active && isFocusKind);
    relations.push({
      rel,
      route,
      forward: flowsAlongRoute(rel, flow.parentEntityId, flow.parentColumnId),
      label: flow.label,
      active,
      hovered,
      selected: selection.type === "relation" && selection.relationId === rel.id,
      color: getRelationColor(rel, strong, view.print === true, colors),
      alpha: hovered || view.print ? 1
        : !emphasis ? IDLE_EDGE_ALPHA
          : !active ? DIMMED_EDGE_ALPHA
            : emphasis.kind === "domain" ? DOMAIN_EDGE_ALPHA : 1,
    });
  }
  // Background lines first, so an active line is never crossed out by a dimmed one.
  relations.sort((a, b) => a.alpha - b.alpha);
  const visibleArea = expandBounds(
    { x: 0, y: 0, width: canvasWidth, height: canvasHeight },
    LINE_MARGIN * Math.max(1, viewport.zoom),
  );
  const visibleWorld = toWorldBounds(viewport, visibleArea);
  for (const item of relations) {
    if (!isLineInArea(item.route.points, visibleWorld)) continue;
    withAlpha(ctx, item.alpha, () => drawViewRelationLine(ctx, item, viewport, view.notation));
  }
  // Over the lines, which would otherwise strike through the names.
  const labels = view.domainBoxes.flatMap((box) => drawDomainLabel(ctx, box, viewport, view.theme, colors) ?? []);

  // Layer 4: entity foregrounds (text, icons, badges — always readable)
  const highlightedColumns = new Set<string>();
  for (const { rel, active, hovered } of relations) {
    if (!hovered && !(active && isFocusKind)) continue;
    highlightedColumns.add(`${rel.sourceEntityId}:${rel.sourceColumnId}`);
    highlightedColumns.add(`${rel.targetEntityId}:${rel.targetColumnId}`);
  }
  for (const entity of visibleEntities) {
    const pickedColumnId = entity.id === view.pickedColumn?.entityId ? view.pickedColumn.columnId : undefined;
    // Without rows the frame can lie where the name is, so the name goes on top of it.
    if (pickedColumnId && withoutRows) outlineColumn(ctx, entity, pickedColumnId, viewport, colors);
    withAlpha(ctx, entityAlpha(entity), () => {
      if (withoutRows) drawEntityOverview(ctx, entity, viewport, colors, MAX_NAME_AREA);
      else drawEntityForeground(ctx, entity, viewport, level, colors, highlightedColumns);
    });
    if (pickedColumnId && !withoutRows) outlineColumn(ctx, entity, pickedColumnId, viewport, colors);
  }

  // Layer 5: cardinality badges and endpoint names
  const pinned = level === "overview" || viewport.zoom < RELATION_PIN_MIN_ZOOM ? [] : relations.filter((item) => item.hovered || item.selected);
  const pins = pinned.flatMap(({ rel, route }) => {
    const ends = route.points.map((point) => worldToScreen(viewport, point.x, point.y));
    return getRelationPinPairBounds(ctx, rel, route, ends[0], ends[ends.length - 1], schema, viewport);
  });
  const occupied = createOccupiedSpace([...labels, ...pins]);
  const badges: Bounds[] = [];
  const badgeSizes = new Map<string, BadgeSize>();
  // Strongest first, so when two badges collide the relevant one stays.
  for (const item of [...relations].reverse()) {
    const strong = item.alpha === 1;
    if (level === "overview" && !strong) continue;
    if (item.alpha === DIMMED_EDGE_ALPHA) continue;
    const size = badgeSizes.get(item.label) ?? measureFlowBadge(ctx, item.label, viewport.zoom);
    badgeSizes.set(item.label, size);
    const badge = placeFlowBadge(getScreenPoints(item, viewport), size, occupied);
    if (!badge) continue;
    // Also off screen, where it still takes a place that a visible badge has to avoid.
    occupied.add(badge.bounds);
    badges.push(badge.bounds);
    if (!rectsOverlap(badge.bounds, visibleArea)) continue;
    withAlpha(ctx, strong ? 1 : Math.max(item.alpha, IDLE_BADGE_ALPHA), () =>
      drawFlowBadge(ctx, badge, size, colors, item.color));
  }
  for (const { rel, route } of pinned) {
    const ends = route.points.map((point) => worldToScreen(viewport, point.x, point.y));
    drawRelationPinPair(ctx, rel, route, ends[0], ends[ends.length - 1], schema, viewport, colors);
  }
  return [...labels, ...pins, ...badges];
}

/** Routes run source → target. True when that is also the parent → child direction. */
export function flowsAlongRoute(rel: Relation, parentEntityId: string, parentColumnId: string): boolean {
  return rel.sourceEntityId === parentEntityId && rel.sourceColumnId === parentColumnId;
}

function withAlpha(ctx: CanvasRenderingContext2D, alpha: number, draw: () => void): void {
  if (alpha === 1) {
    draw();
    return;
  }
  ctx.save();
  try {
    ctx.globalAlpha = alpha;
    draw();
  } finally {
    ctx.restore();
  }
}

function isOnScreen(entity: Entity, vp: Viewport, canvasWidth: number, canvasHeight: number): boolean {
  const { x, y } = worldToScreen(vp, entity.position.x, entity.position.y);
  const margin = 32;
  return x < canvasWidth + margin && y < canvasHeight + margin &&
    x + entity.width * vp.zoom > -margin && y + entity.height * vp.zoom > -margin;
}

/** The line in screen coordinates, ordered parent → child. */
function getScreenPoints({ route, forward }: ViewRelation, vp: Viewport): Point[] {
  const points = route.points.map((point) => worldToScreen(vp, point.x, point.y));
  return forward ? points : points.reverse();
}

function toWorldBounds(vp: Viewport, { x, y, width, height }: Bounds): Bounds {
  return { ...screenToWorld(vp, x, y), width: width / vp.zoom, height: height / vp.zoom };
}

function isLineInArea(points: readonly Point[], area: Bounds): boolean {
  for (let i = 1; i < points.length; i++) {
    const { x: x1, y: y1 } = points[i - 1];
    const { x: x2, y: y2 } = points[i];
    // Rounding a sharp corner draws far past the line. These are rare: lines have right angles unless they were moved apart.
    if (x1 !== x2 && y1 !== y2) return true;
    const segment = { x: Math.min(x1, x2), y: Math.min(y1, y2), width: Math.abs(x2 - x1), height: Math.abs(y2 - y1) };
    if (rectsOverlap(segment, area)) return true;
  }
  return false;
}

function getRelationColor(rel: Relation, strong: boolean, print: boolean, colors: ColorScheme): string {
  if (rel.source === "ai") return strong ? colors.relationLineAISelected : colors.relationLineAI;
  if (rel.source === "inferred") return strong ? colors.relationLineInferredSelected : colors.relationLineInferred;
  if (print) return colors.relationLine;
  return strong ? colors.focus : colors.relationLineIdle;
}

function getDomainFillAlpha(theme: Theme): number {
  return theme === "dark" ? 0.07 : 0.06;
}

function drawDomainBox(ctx: CanvasRenderingContext2D, box: DomainBox, vp: Viewport, theme: Theme): void {
  const { x, y } = worldToScreen(vp, box.x, box.y);
  const width = box.width * vp.zoom;
  const height = box.height * vp.zoom;
  const color = box.color[theme];
  const radius = Math.min(16, Math.max(6, 20 * vp.zoom));

  ctx.save();
  try {
    ctx.beginPath();
    ctx.roundRect(x, y, width, height, radius);
    ctx.fillStyle = color;
    ctx.globalAlpha = getDomainFillAlpha(theme);
    ctx.fill();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    ctx.globalAlpha = 0.45;
    ctx.stroke();
  } finally {
    ctx.restore();
  }
}

function drawDomainLabel(
  ctx: CanvasRenderingContext2D,
  box: DomainBox,
  vp: Viewport,
  theme: Theme,
  colors: ColorScheme,
): Bounds | null {
  const { x, y } = worldToScreen(vp, box.x, box.y);
  ctx.save();
  try {
    const font = scaledFontBetween(FONTS.domainLabel, vp.zoom, 11, 20);
    ctx.font = font;
    ctx.textBaseline = "middle";
    const pad = Math.min(18, Math.max(6, 24 * vp.zoom));
    const label = fitText(ctx, box.label, box.width * vp.zoom - pad * 2);
    if (!label) return null;
    const height = fontPixels(font) * 1.3;
    // The strip above the tables is this tall. Far out it is thinner than the
    // text, which then rises over the box's top edge instead of behind the cards.
    const strip = (DOMAIN_LABEL_HEIGHT + DOMAIN_BOX_PADDING) * vp.zoom;
    const centerY = y + Math.min(Math.max(10, 44 * vp.zoom), strip - height / 2);
    const bounds = { x: x + pad - 3, y: centerY - height / 2, width: ctx.measureText(label).width + 6, height };
    // The same tone as the box, so only a line that ends here shows there is a background.
    ctx.beginPath();
    ctx.roundRect(bounds.x, bounds.y, bounds.width, bounds.height, 3);
    ctx.fillStyle = colors.bg;
    ctx.fill();
    ctx.fillStyle = box.color[theme];
    ctx.globalAlpha = getDomainFillAlpha(theme);
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.fillText(label, x + pad, centerY);
    return bounds;
  } finally {
    ctx.restore();
  }
}

/** Trace a polyline with rounded corners. Shared with the flow animation so both follow the same line. */
export function traceRoute(ctx: CanvasRenderingContext2D, points: readonly Point[], radius: number): void {
  const path = points.filter((point, index) =>
    index === 0 || point.x !== points[index - 1].x || point.y !== points[index - 1].y);
  ctx.beginPath();
  if (path.length === 0) return;
  ctx.moveTo(path[0].x, path[0].y);
  for (let i = 1; i < path.length - 1; i++) {
    const before = Math.hypot(path[i].x - path[i - 1].x, path[i].y - path[i - 1].y);
    const after = Math.hypot(path[i + 1].x - path[i].x, path[i + 1].y - path[i].y);
    const r = Math.min(radius, before / 2, after / 2);
    ctx.arcTo(path[i].x, path[i].y, path[i + 1].x, path[i + 1].y, r);
  }
  const last = path[path.length - 1];
  ctx.lineTo(last.x, last.y);
}

export function getRouteCornerRadius(zoom: number): number {
  return CORNER_RADIUS * zoom;
}

function drawViewRelationLine(
  ctx: CanvasRenderingContext2D,
  item: ViewRelation,
  vp: Viewport,
  notation: RelationNotation,
): void {
  const { rel, route, color, alpha } = item;
  const points = getScreenPoints(item, vp);
  const strong = alpha === 1;
  const parentEnd = points[0];
  const childEnd = points[points.length - 1];

  ctx.strokeStyle = color;
  ctx.lineWidth = strong ? Math.max(1.75, 2 * vp.zoom) : Math.max(1, 1.5 * vp.zoom);
  if (rel.source === "ai") {
    ctx.setLineDash([8 * vp.zoom, 4 * vp.zoom, 2 * vp.zoom, 4 * vp.zoom]);
  } else if (rel.source === "inferred") {
    ctx.setLineDash([6 * vp.zoom, 4 * vp.zoom]);
  }
  traceRoute(ctx, points, getRouteCornerRadius(vp.zoom));
  ctx.stroke();
  ctx.setLineDash([]);

  if (notation === "crow") {
    const source = worldToScreen(vp, route.points[0].x, route.points[0].y);
    const lastPoint = route.points[route.points.length - 1];
    const target = worldToScreen(vp, lastPoint.x, lastPoint.y);
    ctx.lineWidth = Math.max(1, CROW_FOOT_STROKE * vp.zoom);
    drawCrowsFoot(ctx, source.x, source.y, route.srcSide, rel.cardinality, "source", CROW_FOOT_SIZE * vp.zoom);
    drawCrowsFoot(ctx, target.x, target.y, route.tgtSide, rel.cardinality, "target", CROW_FOOT_SIZE * vp.zoom);
    return;
  }

  const size = strong ? Math.max(8, ARROW_HEAD_SIZE * vp.zoom) : Math.max(5, ARROW_HEAD_SIZE * vp.zoom);
  drawArrowHead(ctx, points, childEnd, size, color);
  if (rel.cardinality === "N:M") {
    drawArrowHead(ctx, [...points].reverse(), parentEnd, size, color);
  } else {
    ctx.beginPath();
    ctx.arc(parentEnd.x, parentEnd.y, Math.max(2, RELATION_ENDPOINT_RADIUS * vp.zoom), 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
  }
}

function drawArrowHead(ctx: CanvasRenderingContext2D, points: readonly Point[], tip: Point, size: number, color: string): void {
  let from: Point | null = null;
  for (let i = points.length - 2; i >= 0 && !from; i--) {
    if (points[i].x !== tip.x || points[i].y !== tip.y) from = points[i];
  }
  if (!from) return;
  const length = Math.hypot(tip.x - from.x, tip.y - from.y);
  const dx = (tip.x - from.x) / length;
  const dy = (tip.y - from.y) / length;
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(tip.x, tip.y);
  ctx.lineTo(tip.x - dx * size - dy * size * 0.5, tip.y - dy * size + dx * size * 0.5);
  ctx.lineTo(tip.x - dx * size + dy * size * 0.5, tip.y - dy * size - dx * size * 0.5);
  ctx.fill();
}

/** Positions along the line to try, middle first, before giving up on a crowded badge. */
const BADGE_POSITIONS = [0.5, 0.38, 0.62, 0.26, 0.74];

interface BadgeSize {
  font: string;
  text: string;
  textWidth: number;
  width: number;
  height: number;
}

interface PlacedBadge {
  anchor: Point;
  bounds: Bounds;
}

function measureFlowBadge(ctx: CanvasRenderingContext2D, label: string, zoom: number): BadgeSize {
  ctx.save();
  try {
    const font = scaledFontAtLeast(FONTS.columnType, zoom, MIN_OVERVIEW_FONT);
    ctx.font = font;
    // The text stops shrinking with the diagram, but the gap between cards does
    // not. A tighter badge leaves both ends of the line visible in it.
    const compact = zoom < COMPACT_BADGE_ZOOM;
    const text = compact ? label.replaceAll(" ", "") : label;
    const textWidth = ctx.measureText(text).width;
    const height = Math.max(16, 20 * zoom);
    return { font, text, textWidth, width: textWidth + height * (compact ? 0.5 : 0.8), height };
  } finally {
    ctx.restore();
  }
}

function placeFlowBadge(points: Point[], { width, height }: BadgeSize, occupied: OccupiedSpace): PlacedBadge | null {
  for (const position of BADGE_POSITIONS) {
    const anchor = getPolylinePoint(points, position);
    if (!anchor) return null;
    const bounds = { x: anchor.x - width / 2, y: anchor.y - height / 2, width, height };
    if (!occupied.overlaps(expandBounds(bounds, 3))) return { anchor, bounds };
  }
  return null;
}

function drawFlowBadge(
  ctx: CanvasRenderingContext2D,
  { anchor, bounds }: PlacedBadge,
  { font, text, textWidth, width, height }: BadgeSize,
  colors: ColorScheme,
  color: string,
): void {
  ctx.save();
  try {
    ctx.font = font;
    ctx.beginPath();
    ctx.roundRect(bounds.x, bounds.y, width, height, height / 2);
    // Opaque even when the badge is faint, or the line would run through the text.
    const alpha = ctx.globalAlpha;
    ctx.globalAlpha = 1;
    ctx.fillStyle = colors.entityBg;
    ctx.fill();
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = color;
    ctx.textBaseline = "middle";
    ctx.fillText(text, anchor.x - textWidth / 2, anchor.y);
  } finally {
    ctx.restore();
  }
}

/**
 * A row of dots can lie anywhere between two pixels, so there is one to copy for every quarter of a pixel.
 * More rows would take longer and not be closer everywhere: without a GPU, Chromium rounds arcs to quarter pixels too.
 */
const GRID_ROW_VARIANTS = 4;

function drawGrid(ctx: CanvasRenderingContext2D, vp: Viewport, w: number, h: number, colors: ColorScheme): void {
  const step = GRID_SIZE * vp.zoom;
  if (step < 5 || w <= 0) return; // too zoomed out, or hidden: copying from a canvas without width throws

  const startX = vp.offsetX % step;
  const startY = vp.offsetY % step;
  if (typeof OffscreenCanvas === "function" && drawGridRows(ctx, startX, startY, step, w, h, colors)) return;

  ctx.fillStyle = colors.gridDot;
  // 점당 beginPath/fill 대신 한 패스에 누적 후 1회 fill (줌아웃 시 draw call 폭증 방지)
  ctx.beginPath();
  for (let x = startX; x < w; x += step) {
    for (let y = startY; y < h; y += step) {
      ctx.moveTo(x + 1, y); // 이전 arc와 선으로 이어지지 않도록 시작점 이동
      ctx.arc(x, y, 1, 0, Math.PI * 2);
    }
  }
  ctx.fill();
}

/**
 * Draws a few rows of dots and copies them down the canvas, because an arc for each dot can take longer than the
 * rest of the picture. Copies go to whole device pixels, so they stay sharp, and each row finds its own place,
 * so rounding never adds up. Returns false if the browser gives no canvas to copy from.
 */
function drawGridRows(
  ctx: CanvasRenderingContext2D,
  startX: number,
  startY: number,
  step: number,
  w: number,
  h: number,
  colors: ColorScheme,
): boolean {
  const { a: scale } = ctx.getTransform();
  const width = Math.ceil(w * scale);
  const center = Math.ceil(scale);
  const height = center * 2 + 1;
  const rows = new OffscreenCanvas(width, height * GRID_ROW_VARIANTS).getContext("2d");
  if (!rows) return false;

  rows.fillStyle = colors.gridDot;
  for (let variant = 0; variant < GRID_ROW_VARIANTS; variant++) {
    const y = height * variant + center + variant / GRID_ROW_VARIANTS;
    rows.beginPath();
    for (let x = startX; x < w; x += step) {
      rows.moveTo((x + 1) * scale, y);
      rows.arc(x * scale, y, scale, 0, Math.PI * 2);
    }
    rows.fill();
  }

  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  for (let y = startY; y < h; y += step) {
    const position = Math.round(y * scale * GRID_ROW_VARIANTS);
    const pixel = Math.floor(position / GRID_ROW_VARIANTS);
    const variant = position - pixel * GRID_ROW_VARIANTS;
    ctx.drawImage(rows.canvas, 0, height * variant, width, height, 0, pixel - center, width, height);
  }
  ctx.restore();
  return true;
}

interface EntityBackgroundStyle {
  selected: boolean;
  glow?: boolean;
  /** Directly connected to the focused table. */
  related?: boolean;
  level: DetailLevel;
  domainColor?: string;
}

function drawEntityBackground(
  ctx: CanvasRenderingContext2D,
  entity: Entity,
  vp: Viewport,
  { selected, glow = false, related = false, level, domainColor }: EntityBackgroundStyle,
  colors: ColorScheme,
): void {
  const { x: sx, y: sy } = worldToScreen(vp, entity.position.x, entity.position.y);
  const w = entity.width * vp.zoom;
  const h = entity.height * vp.zoom;
  const headerH = getHeaderHeight(!!entity.comment) * vp.zoom;
  const r = 6 * vp.zoom;

  // shadow, or the glow around the focused table
  ctx.save();
  ctx.shadowColor = glow ? colors.focusGlow : colors.entityShadow;
  ctx.shadowBlur = glow ? Math.max(16, 26 * vp.zoom) : 8 * vp.zoom;
  ctx.shadowOffsetY = glow ? 0 : 2 * vp.zoom;

  // body
  ctx.fillStyle = colors.entityBg;
  ctx.beginPath();
  ctx.roundRect(sx, sy, w, h, r);
  ctx.fill();
  if (glow) ctx.fill(); // a second pass makes the glow read as light rather than shade
  ctx.restore();

  if (level === "overview") {
    // The whole card is the title, with a color bar instead of a header fill.
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(sx, sy, w, h, r);
    ctx.clip();
    ctx.fillStyle = entity.headerColor ?? domainColor ?? colors.entityHeader;
    ctx.fillRect(sx, sy, w, Math.max(2, 8 * vp.zoom));
    ctx.restore();
  } else {
    // header bg
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(sx, sy, w, headerH, [r, r, 0, 0]);
    ctx.clip();
    ctx.fillStyle = entity.headerColor ?? colors.entityHeader;
    ctx.fillRect(sx, sy, w, headerH);
    if (domainColor) {
      ctx.fillStyle = domainColor;
      ctx.fillRect(sx, sy, w, Math.max(2, 3 * vp.zoom));
    }
    ctx.restore();
  }

  // border last, so the header fill does not cover it
  ctx.strokeStyle = selected ? colors.entityBorderSelected : related ? colors.focus : colors.entityBorder;
  ctx.lineWidth = selected ? 2 : 1;
  ctx.beginPath();
  ctx.roundRect(sx, sy, w, h, r);
  ctx.stroke();
}

function drawEntityOverview(
  ctx: CanvasRenderingContext2D,
  entity: DisplayEntity,
  vp: Viewport,
  colors: ColorScheme,
  maxHeight = Infinity,
): void {
  const { x: sx, y: cardTop } = worldToScreen(vp, entity.position.x, entity.position.y);
  const w = entity.width * vp.zoom;
  const h = Math.min(entity.height * vp.zoom, maxHeight);
  // Not lower than the end of the card. Without a limit this is always the top of the card.
  const sy = Math.max(cardTop, Math.min(NAME_EDGE, cardTop + (entity.height * vp.zoom - h)));
  if (w < MIN_OVERVIEW_TEXT_WIDTH) return;

  const pad = Math.max(3, ENTITY_PADDING * vp.zoom);
  const maxWidth = w - pad * 2;
  const top = sy + Math.max(2, 8 * vp.zoom);
  const available = h - (top - sy);

  ctx.textBaseline = "middle";
  // Names grow relative to the card as the diagram shrinks, so they stay readable.
  const nameFont = scaledFontBetween(FONTS.header, vp.zoom * 2, MIN_OVERVIEW_FONT, 16);
  const subFont = scaledFontBetween(FONTS.headerComment, vp.zoom * 2, MIN_OVERVIEW_FONT, 13);
  const nameLine = fontPixels(nameFont) * OVERVIEW_LINE_HEIGHT;
  const subLine = fontPixels(subFont) * OVERVIEW_LINE_HEIGHT;

  ctx.font = nameFont;
  // Two lines for the name, unless one is enough and the second is needed for the logical name.
  const fitsOneLine = ctx.measureText(entity.name).width * MIN_TEXT_SQUEEZE <= maxWidth;
  const mayWrap = available >= nameLine * 2
    && (!entity.comment || !fitsOneLine || available >= nameLine * 2 + subLine);
  const nameLines = mayWrap ? wrapName(ctx, entity.name, maxWidth) : [squeezeText(ctx, entity.name, maxWidth)];
  const showSubtitle = available >= nameLines.length * nameLine + subLine;
  const gap = showSubtitle ? Math.min(4, (available - nameLines.length * nameLine - subLine) / 3) : 0;

  let y = top + (available - nameLines.length * nameLine - (showSubtitle ? subLine + gap : 0)) / 2 + nameLine / 2;
  ctx.fillStyle = colors.columnText;
  for (const line of nameLines) {
    ctx.fillText(line, sx + pad, y, maxWidth);
    y += nameLine;
  }
  if (showSubtitle) {
    const columnCount = entity.columns.length + (entity.hiddenColumnCount ?? 0);
    ctx.font = subFont;
    ctx.fillStyle = entity.comment ? colors.columnComment : colors.columnType;
    ctx.fillText(
      squeezeText(ctx, entity.comment || `${columnCount} columns`, maxWidth),
      sx + pad,
      y - nameLine / 2 + gap + subLine / 2,
      maxWidth,
    );
  }
}

function drawEntityForeground(
  ctx: CanvasRenderingContext2D,
  entity: DisplayEntity,
  vp: Viewport,
  level: DetailLevel,
  colors: ColorScheme,
  connectedColumns: Set<string>,
): void {
  if (level === "overview") {
    drawEntityOverview(ctx, entity, vp, colors);
    return;
  }

  const { x: sx, y: sy } = worldToScreen(vp, entity.position.x, entity.position.y);
  const w = entity.width * vp.zoom;
  const headerH = getHeaderHeight(!!entity.comment) * vp.zoom;
  const rowH = ROW_HEIGHT * vp.zoom;
  const pad = ENTITY_PADDING * vp.zoom;
  const headerTextColor = entity.headerColor ? getReadableTextColor(entity.headerColor) : colors.entityHeaderText;

  const statusBadge = entity.status ? getStatusBadgeMetrics(ctx, entity.status, colors, vp) : null;
  const titleGap = statusBadge ? 8 * vp.zoom : 0;
  const titleMaxWidth = Math.max(0, w - pad * 2 - (statusBadge?.width ?? 0) - titleGap);
  const titleY = entity.comment ? sy + headerH * 0.34 : sy + headerH / 2;

  // header text
  ctx.textBaseline = "middle";
  if (entity.comment) {
    ctx.fillStyle = headerTextColor;
    ctx.font = scaledFontAtLeast(FONTS.header, vp.zoom, MIN_ROW_FONT);
    ctx.fillText(entity.name, sx + pad, titleY, titleMaxWidth);

    ctx.font = scaledFontAtLeast(FONTS.headerComment, vp.zoom, MIN_ROW_FONT);
    const commentText = fitText(ctx, entity.comment, w - pad * 2);
    const commentTextW = ctx.measureText(commentText).width;
    const pillPadX = 6 * vp.zoom;
    const pillPadY = 2 * vp.zoom;
    const pillX = sx + pad - pillPadX;
    const pillY = sy + headerH * 0.74 - 6 * vp.zoom - pillPadY;
    const pillW = commentTextW + pillPadX * 2;
    const pillH = 12 * vp.zoom + pillPadY * 2;
    const pillR = 4 * vp.zoom;

    ctx.fillStyle = colors.headerCommentBadgeBg;
    ctx.beginPath();
    ctx.roundRect(pillX, pillY, pillW, pillH, pillR);
    ctx.fill();

    ctx.fillStyle = entity.headerColor ? headerTextColor : colors.entityHeaderComment;
    ctx.fillText(commentText, sx + pad, sy + headerH * 0.74);
  } else {
    ctx.fillStyle = headerTextColor;
    ctx.font = scaledFontAtLeast(FONTS.header, vp.zoom, MIN_ROW_FONT);
    ctx.fillText(entity.name, sx + pad, titleY, titleMaxWidth);
  }

  if (statusBadge && entity.status) {
    drawEntityStatusBadge(ctx, sx + w - pad - statusBadge.width, titleY, entity.status, colors, vp);
  }

  // separator
  ctx.strokeStyle = colors.entityBorder;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(sx, sy + headerH);
  ctx.lineTo(sx + w, sy + headerH);
  ctx.stroke();

  // columns
  for (let i = 0; i < entity.columns.length; i++) {
    const col = entity.columns[i];
    const rowY = sy + headerH + i * rowH;

    // FK highlight
    if (connectedColumns.has(entity.id + ":" + col.id)) {
      ctx.fillStyle = colors.fkHighlight;
      ctx.fillRect(sx + 1, rowY, w - 2, rowH);
    }
    drawColumnRow(ctx, col, sx, rowY + rowH / 2, w, vp, colors, level === "full");
  }

  if (entity.hiddenColumnCount) {
    ctx.font = scaledFontAtLeast(FONTS.columnComment, vp.zoom, MIN_ROW_FONT);
    ctx.fillStyle = colors.columnType;
    ctx.fillText(
      `+${entity.hiddenColumnCount} columns`,
      sx + pad,
      sy + headerH + entity.columns.length * rowH + (FOOTER_HEIGHT * vp.zoom) / 2,
    );
  }
}

/** A frame around one row, for the column that a new relation starts from. */
function outlineColumn(ctx: CanvasRenderingContext2D, entity: Entity, columnId: string, vp: Viewport, colors: ColorScheme): void {
  const index = entity.columns.findIndex((column) => column.id === columnId);
  if (index < 0) return;
  const { x, y } = worldToScreen(vp, entity.position.x, entity.position.y);
  const rowH = ROW_HEIGHT * vp.zoom;
  ctx.strokeStyle = colors.focus;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.rect(x + 1, y + getHeaderHeight(!!entity.comment) * vp.zoom + index * rowH, entity.width * vp.zoom - 2, rowH);
  ctx.stroke();
}

/**
 * One column row. The name always shows; badges, type and comment follow while
 * there is room, because text stops shrinking below MIN_ROW_FONT.
 */
function drawColumnRow(
  ctx: CanvasRenderingContext2D,
  col: Column,
  sx: number,
  cy: number,
  w: number,
  vp: Viewport,
  colors: ColorScheme,
  showType: boolean,
): void {
  const pad = ENTITY_PADDING * vp.zoom;
  const gap = 4 * vp.zoom;
  let leftX = sx + pad;
  let rightX = sx + w - pad;

  if (col.isPrimaryKey) leftX += drawKeyBadge(ctx, "PK", leftX, cy, vp, colors) + gap;
  if (col.isForeignKey) leftX += drawKeyBadge(ctx, "FK", leftX, cy, vp, colors) + gap;

  ctx.fillStyle = colors.columnText;
  ctx.font = scaledFontAtLeast(FONTS.column, vp.zoom, MIN_ROW_FONT);
  const name = fitText(ctx, col.name, rightX - leftX);
  ctx.fillText(name, leftX, cy);
  leftX += ctx.measureText(name).width + gap;

  if (showType) {
    ctx.font = scaledFontAtLeast(FONTS.columnType, vp.zoom, MIN_ROW_FONT);
    const typeWidth = ctx.measureText(col.type).width;
    if (rightX - typeWidth >= leftX) {
      ctx.fillStyle = colors.columnType;
      ctx.fillText(col.type, rightX - typeWidth, cy);
      rightX -= typeWidth + gap;
    }

    ctx.font = scaledFontAtLeast(FONTS.nnBadge, vp.zoom, MIN_ROW_FONT);
    const drawFlag = (text: string, color: string) => {
      const width = ctx.measureText(text).width;
      if (rightX - width < leftX) return;
      ctx.fillStyle = color;
      ctx.fillText(text, rightX - width, cy);
      rightX -= width + gap;
    };
    if (!col.nullable) drawFlag("NN", colors.nnBadge);
    if (col.isUnique && !col.isPrimaryKey) drawFlag("UQ", colors.uqBadge);
  }

  if (col.comment) {
    ctx.font = scaledFontAtLeast(FONTS.columnComment, vp.zoom, MIN_ROW_FONT);
    const separatorWidth = ctx.measureText("\u00B7").width;
    const comment = fitText(ctx, col.comment, rightX - leftX - separatorWidth - gap * 2);
    if (comment) {
      ctx.fillStyle = colors.columnSeparator;
      ctx.fillText("\u00B7", leftX, cy);
      ctx.fillStyle = colors.columnComment;
      ctx.fillText(comment, leftX + separatorWidth + gap, cy);
    }
  }
}

/** Icon and text pill: a gold key for PK, a green link for FK. Returns its width. */
function drawKeyBadge(
  ctx: CanvasRenderingContext2D,
  kind: "PK" | "FK",
  x: number,
  cy: number,
  vp: Viewport,
  colors: ColorScheme,
): number {
  const color = kind === "PK" ? colors.pkIcon : colors.fkIcon;
  ctx.font = scaledFontAtLeast(FONTS.nnBadge, vp.zoom, MIN_ROW_FONT);
  const unit = fontPixels(ctx.font) / 10;
  const iconWidth = 10 * unit;
  const padX = 4 * unit;
  const height = 16 * unit;
  const textWidth = ctx.measureText(kind).width;
  const width = padX * 2 + iconWidth + 3 * unit + textWidth;

  ctx.fillStyle = kind === "PK" ? colors.pkBadgeBg : colors.fkBadgeBg;
  ctx.beginPath();
  ctx.roundRect(x, cy - height / 2, width, height, 4 * unit);
  ctx.fill();

  ctx.strokeStyle = color;
  ctx.lineWidth = 1.3 * unit;
  const ix = x + padX;
  if (kind === "PK") {
    ctx.beginPath();
    ctx.arc(ix + 2.6 * unit, cy, 2.2 * unit, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(ix + 4.8 * unit, cy);
    ctx.lineTo(ix + 9.6 * unit, cy);
    ctx.lineTo(ix + 9.6 * unit, cy + 2.4 * unit);
    ctx.moveTo(ix + 7.4 * unit, cy);
    ctx.lineTo(ix + 7.4 * unit, cy + 2 * unit);
    ctx.stroke();
  } else {
    ctx.beginPath();
    ctx.roundRect(ix, cy - 2.1 * unit, 5.4 * unit, 4.2 * unit, 2.1 * unit);
    ctx.stroke();
    ctx.beginPath();
    ctx.roundRect(ix + 4.4 * unit, cy - 2.1 * unit, 5.4 * unit, 4.2 * unit, 2.1 * unit);
    ctx.stroke();
  }

  ctx.fillStyle = color;
  ctx.fillText(kind, ix + iconWidth + 3 * unit, cy);
  return width;
}

/** Longest prefix that fits, with an ellipsis. Empty when not even one character fits. */
function fitText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  if (ctx.measureText(text).width <= maxWidth) return text;
  const chars = Array.from(text);
  let low = 0;
  let high = chars.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (ctx.measureText(`${chars.slice(0, middle).join("")}…`).width <= maxWidth) low = middle;
    else high = middle - 1;
  }
  return low > 0 ? `${chars.slice(0, low).join("")}…` : "";
}

/** Like fitText, but tolerates text that `fillText`'s maxWidth can condense legibly. */
function squeezeText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  return fitText(ctx, text, maxWidth / MIN_TEXT_SQUEEZE);
}

/** Break a long snake_case name over two lines at the underscore that balances them best. */
export function wrapName(ctx: CanvasRenderingContext2D, name: string, maxWidth: number): string[] {
  if (ctx.measureText(name).width <= maxWidth) return [name];
  const breaks: number[] = [];
  for (let i = 1; i < name.length - 1; i++) {
    if (name[i] === "_") breaks.push(i + 1);
  }
  const widthsAt = (at: number) => [name.slice(0, at), name.slice(at)].map((line) => ctx.measureText(line).width);
  // The first line grows from break to break and the second one shrinks, so the best
  // one is where they meet, or right before it. Trying all of them can take minutes.
  let low = 0;
  let high = breaks.length - 1;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const [first, second] = widthsAt(breaks[middle]);
    if (first < second) low = middle + 1;
    else high = middle;
  }
  let best: [string, string] | null = null;
  let bestWidth = Infinity;
  for (const at of breaks.slice(Math.max(0, low - 1), low + 1)) {
    const width = Math.max(...widthsAt(at));
    if (width < bestWidth) {
      best = [name.slice(0, at), name.slice(at)];
      bestWidth = width;
    }
  }
  return best ? best.map((line) => squeezeText(ctx, line, maxWidth)) : [squeezeText(ctx, name, maxWidth)];
}

function drawEntityStatusBadge(
  ctx: CanvasRenderingContext2D,
  x: number,
  centerY: number,
  status: Entity["status"],
  colors: ColorScheme,
  vp: Viewport,
): void {
  if (!status || !Object.hasOwn(colors.entityStatus, status)) return;

  const badge = getStatusBadgeMetrics(ctx, status, colors, vp);
  if (!badge) return;
  const boxY = centerY - badge.height / 2;
  const radius = badge.height / 2;

  ctx.save();
  try {
    ctx.font = scaledFontAtLeast(FONTS.headerComment, vp.zoom, MIN_ROW_FONT);
    ctx.textBaseline = "middle";
    ctx.fillStyle = badge.bg;
    ctx.beginPath();
    ctx.roundRect(x, boxY, badge.width, badge.height, radius);
    ctx.fill();

    ctx.fillStyle = badge.fg;
    ctx.fillText(badge.label, x + badge.padX, centerY);
  } finally {
    ctx.restore();
  }
}

function getStatusBadgeMetrics(
  ctx: CanvasRenderingContext2D,
  status: NonNullable<Entity["status"]>,
  colors: ColorScheme,
  vp: Viewport,
): { label: string; bg: string; fg: string; width: number; height: number; padX: number } | null {
  if (!Object.hasOwn(colors.entityStatus, status)) return null;
  const style = colors.entityStatus[status];

  ctx.save();
  let labelWidth: number;
  try {
    ctx.font = scaledFontAtLeast(FONTS.headerComment, vp.zoom, MIN_ROW_FONT);
    labelWidth = ctx.measureText(style.label).width;
  } finally {
    ctx.restore();
  }

  const padX = 6 * vp.zoom;
  const height = 18 * vp.zoom;
  return {
    label: style.label,
    bg: style.bg,
    fg: style.fg,
    width: labelWidth + padX * 2,
    height,
    padX,
  };
}

function getReadableTextColor(hex: string): "#0F172A" | "#FFFFFF" {
  const normalized = hex.replace("#", "");
  if (normalized.length !== 6) return "#FFFFFF";

  const r = Number.parseInt(normalized.slice(0, 2), 16);
  const g = Number.parseInt(normalized.slice(2, 4), 16);
  const b = Number.parseInt(normalized.slice(4, 6), 16);
  const yiq = (r * 299 + g * 587 + b * 114) / 1000;
  return yiq > 149 ? "#0F172A" : "#FFFFFF";
}

function drawRelationPinPair(
  ctx: CanvasRenderingContext2D,
  rel: Relation,
  route: RouteResult,
  srcScreen: { x: number; y: number },
  tgtScreen: { x: number; y: number },
  schema: Pick<ERDSchema, "entities" | "relations">,
  vp: Viewport,
  colors: ColorScheme,
): void {
  const srcLabel = formatEndpointLabel(schema, rel.sourceEntityId, rel.sourceColumnId);
  const tgtLabel = formatEndpointLabel(schema, rel.targetEntityId, rel.targetColumnId);
  if (srcLabel) drawRelationPin(ctx, srcScreen.x, srcScreen.y, route.srcSide, srcLabel, vp, colors);
  if (tgtLabel) drawRelationPin(ctx, tgtScreen.x, tgtScreen.y, route.tgtSide, tgtLabel, vp, colors);
}

function getRelationPinPairBounds(
  ctx: CanvasRenderingContext2D,
  rel: Relation,
  route: RouteResult,
  srcScreen: { x: number; y: number },
  tgtScreen: { x: number; y: number },
  schema: Pick<ERDSchema, "entities" | "relations">,
  vp: Viewport,
): Bounds[] {
  const bounds: Bounds[] = [];
  const srcLabel = formatEndpointLabel(schema, rel.sourceEntityId, rel.sourceColumnId);
  const tgtLabel = formatEndpointLabel(schema, rel.targetEntityId, rel.targetColumnId);
  if (srcLabel) bounds.push(getRelationPinBounds(ctx, srcScreen.x, srcScreen.y, route.srcSide, srcLabel, vp));
  if (tgtLabel) bounds.push(getRelationPinBounds(ctx, tgtScreen.x, tgtScreen.y, route.tgtSide, tgtLabel, vp));
  return bounds;
}

function formatEndpointLabel(schema: Pick<ERDSchema, "entities">, entityId: string, columnId: string): string | null {
  const entity = schema.entities.find((e) => e.id === entityId);
  if (!entity) return null;
  const column = entity.columns.find((c) => c.id === columnId);
  if (!column) return null;
  return `${entity.name}.${column.name}`;
}

function drawRelationPin(
  ctx: CanvasRenderingContext2D,
  anchorX: number,
  anchorY: number,
  side: Side,
  label: string,
  vp: Viewport,
  colors: ColorScheme,
): void {
  ctx.save();
  const bounds = getRelationPinBounds(ctx, anchorX, anchorY, side, label, vp);
  ctx.font = scaledFont(FONTS.columnType, vp.zoom);
  ctx.textBaseline = "middle";
  const padX = RELATION_PIN_PADDING_X * vp.zoom;
  const radius = RELATION_PIN_RADIUS * vp.zoom;

  ctx.fillStyle = colors.relationPinBg;
  ctx.strokeStyle = colors.relationPinBorder;
  ctx.lineWidth = Math.max(1, vp.zoom);
  ctx.beginPath();
  ctx.roundRect(bounds.x, bounds.y, bounds.width, bounds.height, radius);
  ctx.fill();
  ctx.stroke();

  ctx.fillStyle = colors.relationPinText;
  ctx.fillText(label, bounds.x + padX, bounds.y + bounds.height / 2);
  ctx.restore();
}

function getRelationPinBounds(
  ctx: CanvasRenderingContext2D,
  anchorX: number,
  anchorY: number,
  side: Side,
  label: string,
  vp: Viewport,
): Bounds {
  ctx.save();
  ctx.font = scaledFont(FONTS.columnType, vp.zoom);
  const padX = RELATION_PIN_PADDING_X * vp.zoom;
  const padY = RELATION_PIN_PADDING_Y * vp.zoom;
  const width = ctx.measureText(label).width + padX * 2;
  ctx.restore();

  const height = 14 * vp.zoom + padY * 2;
  const offset = RELATION_PIN_OFFSET * vp.zoom;

  switch (side) {
    case "right":
      return { x: anchorX + offset, y: anchorY - height / 2, width, height };
    case "left":
      return { x: anchorX - offset - width, y: anchorY - height / 2, width, height };
    case "bottom":
      return { x: anchorX - width / 2, y: anchorY + offset, width, height };
    case "top":
      return { x: anchorX - width / 2, y: anchorY - offset - height, width, height };
  }
}

function expandBounds(bounds: Bounds, padding: number): Bounds {
  return {
    x: bounds.x - padding,
    y: bounds.y - padding,
    width: bounds.width + padding * 2,
    height: bounds.height + padding * 2,
  };
}

function rectsOverlap(a: Bounds, b: Bounds): boolean {
  return a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y;
}

interface OccupiedSpace {
  add(box: Bounds): void;
  overlaps(box: Bounds): boolean;
}

/** Boxes by the squares of a grid that they touch, so that a box is only compared with the ones near it. */
export function createOccupiedSpace(boxes: readonly Bounds[]): OccupiedSpace {
  const squares = new Map<number, Bounds[]>();
  const getSquares = ({ x, y, width, height }: Bounds): number[] => {
    const left = Math.floor(x / OCCUPIED_SQUARE);
    const top = Math.floor(y / OCCUPIED_SQUARE);
    const columns = Math.floor((x + width) / OCCUPIED_SQUARE) - left;
    const rows = Math.floor((y + height) / OCCUPIED_SQUARE) - top;
    const keys: number[] = [];
    for (let column = 0; column <= columns; column++) {
      // Squares far apart may share a key. That only means a few more boxes to compare.
      for (let row = 0; row <= rows; row++) keys.push((left + column) * 0x10000 + top + row);
    }
    return keys;
  };
  const add = (box: Bounds) => {
    for (const key of getSquares(box)) {
      const square = squares.get(key);
      if (square) square.push(box);
      else squares.set(key, [box]);
    }
  };
  boxes.forEach(add);
  return {
    add,
    overlaps: (box) => getSquares(box).some((key) => squares.get(key)?.some((other) => rectsOverlap(box, other))),
  };
}

/** Point at a fraction (0–1) of the way along a polyline. */
function getPolylinePoint(points: Point[], fraction: number): Point | null {
  if (points.length < 2) return null;

  let total = 0;
  const segments = [];
  for (let i = 0; i < points.length - 1; i++) {
    const start = points[i];
    const end = points[i + 1];
    const length = Math.hypot(end.x - start.x, end.y - start.y);
    if (length <= 0) continue;
    total += length;
    segments.push({ start, end, length });
  }
  if (segments.length === 0) return null;

  let traversed = 0;
  const target = total * fraction;
  for (const segment of segments) {
    if (traversed + segment.length >= target) {
      const ratio = (target - traversed) / segment.length;
      const x = segment.start.x + (segment.end.x - segment.start.x) * ratio;
      const y = segment.start.y + (segment.end.y - segment.start.y) * ratio;
      return { x, y };
    }
    traversed += segment.length;
  }

  return segments[segments.length - 1].end;
}

function drawCrowsFoot(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  side: Side,
  cardinality: string,
  end: "source" | "target",
  size: number,
): void {
  const isMany = (end === "source" && (cardinality === "N:1" || cardinality === "N:M")) ||
                 (end === "target" && (cardinality === "1:N" || cardinality === "N:M"));

  // direction vector pointing away from entity
  const dx = side === "right" ? 1 : side === "left" ? -1 : 0;
  const dy = side === "bottom" ? 1 : side === "top" ? -1 : 0;
  // perpendicular
  const px = dy;
  const py = -dx;

  if (isMany) {
    ctx.beginPath();
    ctx.moveTo(x + dx * size + px * size * 0.6, y + dy * size + py * size * 0.6);
    ctx.lineTo(x, y);
    ctx.lineTo(x + dx * size - px * size * 0.6, y + dy * size - py * size * 0.6);
    ctx.stroke();
  } else {
    ctx.beginPath();
    ctx.moveTo(x + dx * size * 0.4 + px * size * 0.5, y + dy * size * 0.4 + py * size * 0.5);
    ctx.lineTo(x + dx * size * 0.4 - px * size * 0.5, y + dy * size * 0.4 - py * size * 0.5);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(x + dx * size * 0.7 + px * size * 0.5, y + dy * size * 0.7 + py * size * 0.5);
    ctx.lineTo(x + dx * size * 0.7 - px * size * 0.5, y + dy * size * 0.7 - py * size * 0.5);
    ctx.stroke();
  }
}

function scaledFont(font: string, zoom: number): string {
  return font.replace(/(\d+)px/, (_, size) => `${Math.round(Number(size) * zoom)}px`);
}

function scaledFontAtLeast(font: string, zoom: number, minimumPixels: number): string {
  return font.replace(
    /(\d+)px/,
    (_, size) => `${Math.max(minimumPixels, Math.round(Number(size) * zoom))}px`,
  );
}

function scaledFontBetween(font: string, zoom: number, minimumPixels: number, maximumPixels: number): string {
  return font.replace(
    /(\d+)px/,
    (_, size) => `${Math.min(maximumPixels, Math.max(minimumPixels, Math.round(Number(size) * zoom)))}px`,
  );
}

function fontPixels(font: string): number {
  return Number(/(\d+(?:\.\d+)?)px/.exec(font)?.[1] ?? 12);
}
