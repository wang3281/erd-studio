import type { ERDSchema, Entity } from "../core/model/types";
import { getRelationFlow, type RelationFlow } from "../core/model/graph";
import type { Point, RouteResult } from "./routing";
import { worldToScreen, type Viewport } from "./viewport";
import { flowsAlongRoute, getRouteCornerRadius, traceRoute, type Bounds } from "./renderer";
import type { ColorScheme } from "./constants";

const DASH_LENGTH = 5;
const DASH_GAP = 13;
const DASH_PERIOD = DASH_LENGTH + DASH_GAP;
const PIXELS_PER_SECOND = 36;
const FRAME_MS = 1000 / 60;
/** The dashes move 1.2 pixels in two frames. A paint on every frame would cost twice as much for steps of 0.6. */
const MIN_FRAMES_PER_PAINT = 2;
/** The dashes move a third of their spacing in ten frames. From half of it on they would seem to run backwards. */
const MAX_FRAMES_PER_PAINT = 10;
/**
 * Without a GPU a dash takes about 2 µs to paint, and nearly twice that at a pixel ratio of 2.
 * This many per frame keep the browser busy for a third to half of the time. Beyond
 * MAX_FRAMES_PER_PAINT times as many it is busier, because the steps grow no further.
 */
const DASHES_PER_FRAME = 3_000;

/** A stretch of a line, and how far along the whole line it starts, so its dashes stay where they were. */
export interface FlowRun {
  points: Point[];
  start: number;
}

/** Active lines as screen polylines, ordered parent → child so dashes move the way data is referenced. */
export function getFlowPaths(
  schema: Pick<ERDSchema, "entities" | "relations">,
  routes: ReadonlyMap<string, RouteResult>,
  activeRelationIds: ReadonlySet<string>,
  viewport: Viewport,
  flows?: ReadonlyMap<string, RelationFlow>,
): Point[][] {
  const paths: Point[][] = [];
  for (const relation of schema.relations) {
    if (!activeRelationIds.has(relation.id)) continue;
    const route = routes.get(relation.id);
    if (!route) continue;
    const { parentEntityId, parentColumnId } = flows?.get(relation.id) ?? getRelationFlow(relation, schema);
    const points = route.points.map((point) => worldToScreen(viewport, point.x, point.y));
    paths.push(flowsAlongRoute(relation, parentEntityId, parentColumnId) ? points : points.reverse());
  }
  return paths;
}

/**
 * The stretches of a line that can be seen. The browser works out every dash it
 * is given on every paint, and a line between two far tables has thousands.
 *
 * Exact for corners up to a right angle and for lines that turn straight back,
 * as routes have. The arc of a sharper corner can reach further.
 */
export function getVisibleRuns(line: readonly Point[], zoom: number, width: number, height: number): FlowRun[] {
  const points = line.filter((point, index) =>
    index === 0 || point.x !== line[index - 1].x || point.y !== line[index - 1].y);
  const radius = getRouteCornerRadius(zoom);
  const margin = radius * 2 + getDashWidth(zoom);
  const runs: FlowRun[] = [];
  let run: FlowRun | null = null;
  let travelled = 0;
  for (let i = 0; i + 1 < points.length; i++) {
    const [from, to, next] = [points[i], points[i + 1], points.at(i + 2)];
    const length = getDistance(from, to);
    const [enter, leave] = clipSegment(from, to, margin, width, height);
    const isVisible = enter <= leave;
    if (isVisible) {
      // A corner takes up to a radius from both of its segments. With two radii
      // more than what is visible, traceRoute rounds it like on the whole line.
      const first = Math.max(0, enter - (radius * 2) / length);
      const last = Math.min(1, leave + (radius * 2) / length);
      if (!run) {
        run = { points: [getPointBetween(from, to, first)], start: travelled + first * length };
        runs.push(run);
      }
      run.points.push(getPointBetween(from, to, last));
    }
    if (!isVisible || leave < 1) run = null;
    travelled += length;
    if (next) {
      const corner = Math.min(radius, length / 2, getDistance(to, next) / 2);
      const turn = getTurn(from, to, next);
      travelled -= corner * (2 * Math.tan(turn / 2) - turn);
    }
  }
  return runs;
}

/** Milliseconds from one paint to the next: the more dashes there are to paint, the longer. */
export function getPaintInterval(runs: readonly FlowRun[], pixelRatio: number): number {
  let length = 0;
  for (const { points } of runs) {
    for (let i = 1; i < points.length; i++) length += getDistance(points[i - 1], points[i]);
  }
  const work = (length / DASH_PERIOD) * Math.max(1, pixelRatio);
  const frames = Math.ceil(work / DASHES_PER_FRAME);
  return FRAME_MS * Math.min(MAX_FRAMES_PER_PAINT, Math.max(MIN_FRAMES_PER_PAINT, frames));
}

/** Screen boxes of the cards that can be seen. */
export function getVisibleCards(
  entities: readonly Entity[], viewport: Viewport, width: number, height: number,
): Bounds[] {
  const boxes: Bounds[] = [];
  for (const entity of entities) {
    const box = {
      ...worldToScreen(viewport, entity.position.x, entity.position.y),
      width: entity.width * viewport.zoom,
      height: entity.height * viewport.zoom,
    };
    if (box.x < width && box.y < height && box.x + box.width > 0 && box.y + box.height > 0) boxes.push(box);
  }
  return boxes;
}

/** The part of a segment inside the canvas plus a margin, as shares of its length. Nothing when `enter > leave`. */
function clipSegment(from: Point, to: Point, margin: number, width: number, height: number): [enter: number, leave: number] {
  let enter = 0;
  let leave = 1;
  for (const [start, end, size] of [[from.x, to.x, width], [from.y, to.y, height]]) {
    // A segment along the other axis divides by zero. Both are infinite then, with the same sign when it is outside.
    const a = (-margin - start) / (end - start);
    const b = (size + margin - start) / (end - start);
    enter = Math.max(enter, Math.min(a, b));
    leave = Math.min(leave, Math.max(a, b));
  }
  return [enter, leave];
}

/** How far a line turns at `corner`, in radians. A line that goes straight back has no arc, like one that goes on. */
function getTurn(from: Point, corner: Point, to: Point): number {
  const [ax, ay, bx, by] = [corner.x - from.x, corner.y - from.y, to.x - corner.x, to.y - corner.y];
  const turn = Math.abs(Math.atan2(ax * by - ay * bx, ax * bx + ay * by));
  return Math.PI - turn < 1e-3 ? 0 : turn;
}

function getDistance(a: Point, b: Point): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

function getPointBetween(a: Point, b: Point, share: number): Point {
  return { x: a.x + (b.x - a.x) * share, y: a.y + (b.y - a.y) * share };
}

function getDashWidth(zoom: number): number {
  return Math.max(1.5, 2 * zoom);
}

/** Dashes are drawn over the diagram, so `keepClear` (screen boxes) is wiped to keep text readable. */
export function drawFlow(
  ctx: CanvasRenderingContext2D,
  runs: readonly FlowRun[],
  zoom: number,
  timeMs: number,
  colors: ColorScheme,
  keepClear: readonly Bounds[] = [],
): void {
  ctx.save();
  ctx.strokeStyle = colors.flowDash;
  ctx.lineWidth = getDashWidth(zoom);
  ctx.lineCap = "round";
  ctx.setLineDash([DASH_LENGTH, DASH_GAP]);
  const moved = (timeMs / 1000) * PIXELS_PER_SECOND;
  for (const { points, start } of runs) {
    ctx.lineDashOffset = (start - moved) % DASH_PERIOD;
    traceRoute(ctx, points, getRouteCornerRadius(zoom));
    ctx.stroke();
  }
  ctx.restore();
  for (const box of keepClear) ctx.clearRect(box.x, box.y, box.width, box.height);
}
