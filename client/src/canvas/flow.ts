import type { ERDSchema } from "../core/model/types";
import { getRelationFlow, type RelationFlow } from "../core/model/graph";
import type { Point, RouteResult } from "./routing";
import { worldToScreen, type Viewport } from "./viewport";
import { flowsAlongRoute, getRouteCornerRadius, traceRoute, type Bounds } from "./renderer";
import type { ColorScheme } from "./constants";

const DASH_LENGTH = 5;
const DASH_GAP = 13;
const PIXELS_PER_SECOND = 36;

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

/** Dashes are drawn over the diagram, so `keepClear` (screen boxes) is wiped to keep text readable. */
export function drawFlow(
  ctx: CanvasRenderingContext2D,
  paths: readonly Point[][],
  zoom: number,
  timeMs: number,
  colors: ColorScheme,
  keepClear: readonly Bounds[] = [],
): void {
  ctx.save();
  ctx.strokeStyle = colors.flowDash;
  ctx.lineWidth = Math.max(1.5, 2 * zoom);
  ctx.lineCap = "round";
  ctx.setLineDash([DASH_LENGTH, DASH_GAP]);
  ctx.lineDashOffset = -((timeMs / 1000) * PIXELS_PER_SECOND) % (DASH_LENGTH + DASH_GAP);
  for (const points of paths) {
    traceRoute(ctx, points, getRouteCornerRadius(zoom));
    ctx.stroke();
  }
  ctx.restore();
  for (const box of keepClear) ctx.clearRect(box.x, box.y, box.width, box.height);
}
