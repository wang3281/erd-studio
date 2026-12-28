import type { ERDSchema, Entity, Relation } from "../core/model/types";
import { ROW_HEIGHT, getHeaderHeight } from "./constants";
import { countBelow, countUpTo, createObstacles, type Obstacles } from "./obstacles";

/** The parts of a schema that geometry needs; also satisfied by a display projection. */
type DiagramSchema = Pick<ERDSchema, "entities" | "relations">;

export const STUB_LENGTH = 24;
export const ENDPOINT_OFFSET_STEP = 8;
export const EDGE_LANE_GAP = 8;
export const LANE_OCCUPANCY_PENALTY = 60;

/** After this many blocked lanes, the tables in the way are looked up for all lanes at once. */
const MAX_LANE_CHECKS = 24;

const SELF_LOOP_SIZE = 48;
const MAX_ENDPOINT_SPREAD = ROW_HEIGHT - 8;

const SIDES = ["left", "right", "top", "bottom"] as const;

export type Side = (typeof SIDES)[number];

/** Which way a line leaves a table on each side. */
const OUTWARD: Record<Side, 1 | -1> = { left: -1, right: 1, top: -1, bottom: 1 };

export interface Point {
  x: number;
  y: number;
}

export interface RouteResult {
  srcSide: Side;
  tgtSide: Side;
  points: Point[];
}

/** Where a line ends: a table, its index in the schema and the row of the column, or -1. */
interface Port {
  entity: Entity;
  table: number;
  row: number;
}

/** A relation whose tables both exist. */
interface Connection {
  relId: string;
  source: Port;
  target: Port;
}

/** How many lines already run in each lane, by lane number. */
type OccupiedLanes = Record<MiddleSegment["orientation"], Map<number, number>>;

function createOccupiedLanes(): OccupiedLanes {
  return { horizontal: new Map(), vertical: new Map() };
}

export function chooseSides(srcEntity: Entity, tgtEntity: Entity): { srcSide: Side; tgtSide: Side } {
  const srcCx = srcEntity.position.x + srcEntity.width / 2;
  const srcCy = srcEntity.position.y + srcEntity.height / 2;
  const tgtCx = tgtEntity.position.x + tgtEntity.width / 2;
  const tgtCy = tgtEntity.position.y + tgtEntity.height / 2;

  const dx = Math.abs(tgtCx - srcCx);
  const dy = Math.abs(tgtCy - srcCy);
  const xOverlap = srcEntity.position.x < tgtEntity.position.x + tgtEntity.width &&
    tgtEntity.position.x < srcEntity.position.x + srcEntity.width;

  if (xOverlap || dy > dx) {
    return srcCy < tgtCy
      ? { srcSide: "bottom", tgtSide: "top" }
      : { srcSide: "top", tgtSide: "bottom" };
  }

  return srcCx < tgtCx
    ? { srcSide: "right", tgtSide: "left" }
    : { srcSide: "left", tgtSide: "right" };
}

export function getConnectionPoint(entity: Entity, colIdx: number, side: Side): Point {
  const colY = entity.position.y + getHeaderHeight(!!entity.comment) + (colIdx >= 0 ? colIdx : 0) * ROW_HEIGHT + ROW_HEIGHT / 2;

  switch (side) {
    case "right":
      return { x: entity.position.x + entity.width, y: colY };
    case "left":
      return { x: entity.position.x, y: colY };
    case "bottom":
      return { x: entity.position.x + entity.width / 2, y: entity.position.y + entity.height };
    case "top":
      return { x: entity.position.x + entity.width / 2, y: entity.position.y };
  }
}

export function getAllRelationRoutes(schema: DiagramSchema): Map<string, RouteResult> {
  const routes = new Map<string, RouteResult>();
  const occupiedLanes = createOccupiedLanes();
  const obstacles = createObstacles(schema.entities);
  const connections = findConnections(schema, obstacles);
  for (const connection of connections) {
    const route = getConnectionRoute(connection, occupiedLanes, obstacles);
    routes.set(connection.relId, route);
    recordRouteLanes(route.points, occupiedLanes);
  }
  // Lines that share a row or a lane are placed next to each other in this order.
  connections.sort(compareIds);
  applyEndpointOffsets(routes, schema, connections);
  nudgeOverlappingMidSegments(routes, connections, obstacles);
  return routes;
}

function findConnections(schema: DiagramSchema, obstacles: Obstacles): Connection[] {
  const connections: Connection[] = [];
  for (const rel of schema.relations) {
    const source = findPort(schema, obstacles, rel.sourceEntityId, rel.sourceColumnId);
    const target = findPort(schema, obstacles, rel.targetEntityId, rel.targetColumnId);
    if (source && target) connections.push({ relId: rel.id, source, target });
  }
  return connections;
}

function findPort({ entities }: DiagramSchema, obstacles: Obstacles, entityId: string, columnId: string): Port | null {
  const table = obstacles.indexOf(entityId);
  if (table < 0) return null;
  const entity = entities[table];
  return { entity, table, row: findRow(entity, columnId) };
}

function findRow({ columns }: Entity, columnId: string): number {
  for (let i = 0; i < columns.length; i++) if (columns[i].id === columnId) return i;
  return -1;
}

function compareIds(a: Connection, b: Connection): number {
  return a.relId.localeCompare(b.relId);
}

interface EndpointRef {
  route: RouteResult;
  which: "src" | "tgt";
}

export function applyEndpointOffsets(
  routes: Map<string, RouteResult>,
  schema: DiagramSchema,
  connections: readonly Connection[] = findConnections(schema, createObstacles(schema.entities)).sort(compareIds),
): void {
  const groups = new Map<number, EndpointRef[]>();
  const getKey = ({ table, row }: Port, side: Side) =>
    ((row + 1) * SIDES.length + SIDES.indexOf(side)) * schema.entities.length + table;

  for (const { relId, source, target } of connections) {
    const route = routes.get(relId);
    if (!route) continue;
    pushGroup(groups, getKey(source, route.srcSide), { route, which: "src" });
    pushGroup(groups, getKey(target, route.tgtSide), { route, which: "tgt" });
  }

  for (const refs of groups.values()) {
    if (refs.length < 2) continue;
    const n = refs.length;
    for (let i = 0; i < n; i++) {
      const rawOffset = ENDPOINT_OFFSET_STEP * (2 * i - (n - 1));
      const rawSpread = ENDPOINT_OFFSET_STEP * 2 * (n - 1);
      const offset = rawSpread > MAX_ENDPOINT_SPREAD
        ? rawOffset * (MAX_ENDPOINT_SPREAD / rawSpread)
        : rawOffset;
      if (offset === 0) continue;
      shiftEndpoint(refs[i].route, refs[i].which, offset);
    }
  }
}

function nudgeOverlappingMidSegments(
  routes: Map<string, RouteResult>,
  connections: readonly Connection[],
  obstacles: Obstacles,
): void {
  const groups = { horizontal: new Map<number, Connection[]>(), vertical: new Map<number, Connection[]>() };

  for (const connection of connections) {
    if (connection.source.table === connection.target.table) continue;
    const route = routes.get(connection.relId);
    if (!route) continue;
    const segment = getMiddleSegment(route.points);
    if (segment) pushGroup(groups[segment.orientation], Math.round(segment.position), connection);
  }

  for (const group of [...groups.horizontal.values(), ...groups.vertical.values()]) {
    if (group.length < 2) continue;
    const midpoint = (group.length - 1) / 2;

    for (let i = 0; i < group.length; i++) {
      const { relId, source, target } = group[i];
      const offset = (i - midpoint) * EDGE_LANE_GAP;
      if (offset === 0) continue;
      const { points } = routes.get(relId)!;
      const { orientation, position } = getMiddleSegment(points)!;
      moveMiddleSegment(points, orientation, position + offset);
      if (obstacles.blocks(points, source.table, target.table)) moveMiddleSegment(points, orientation, position);
    }
  }
}

function pushGroup<T>(map: Map<number, T[]>, key: number, item: T): void {
  const list = map.get(key);
  if (list) list.push(item);
  else map.set(key, [item]);
}

function shiftEndpoint({ points, srcSide, tgtSide }: RouteResult, which: "src" | "tgt", offset: number): void {
  if (points.length < 2) return;
  const isSource = which === "src";
  const end = points[isSource ? 0 : points.length - 1];
  const stub = points[isSource ? 1 : points.length - 2];
  const bend = points[isSource ? 2 : points.length - 3];
  const side = isSource ? srcSide : tgtSide;
  if (side === "left" || side === "right") {
    if (bend && bend.y === stub.y) bend.y += offset;
    end.y += offset;
    stub.y += offset;
  } else {
    if (bend && bend.x === stub.x) bend.x += offset;
    end.x += offset;
    stub.x += offset;
  }
}

export function getRelationRoute(
  rel: Relation,
  schema: DiagramSchema,
  occupiedLanes: OccupiedLanes = createOccupiedLanes(),
  obstacles: Obstacles = createObstacles(schema.entities),
): RouteResult | null {
  const [connection] = findConnections({ ...schema, relations: [rel] }, obstacles);
  return connection ? getConnectionRoute(connection, occupiedLanes, obstacles) : null;
}

function getConnectionRoute(
  { source, target }: Connection,
  occupiedLanes: OccupiedLanes,
  obstacles: Obstacles,
): RouteResult {
  if (source.table === target.table) {
    return buildSelfRelationRoute(source.entity, source.row, target.row);
  }

  const primarySides = chooseSides(source.entity, target.entity);
  const primary = tryRouteWithSides(source, target, primarySides, occupiedLanes, obstacles);
  if (primary) {
    return { ...primarySides, points: primary };
  }

  const secondarySides = flipSides(source.entity, target.entity, primarySides.srcSide);
  const secondary = tryRouteWithSides(source, target, secondarySides, occupiedLanes, obstacles);
  if (secondary) {
    return { ...secondarySides, points: secondary };
  }

  const srcPt = getConnectionPoint(source.entity, source.row, primarySides.srcSide);
  const tgtPt = getConnectionPoint(target.entity, target.row, primarySides.tgtSide);
  return {
    ...primarySides,
    points: buildDirectRoute(srcPt, tgtPt, primarySides.srcSide, primarySides.tgtSide),
  };
}

function tryRouteWithSides(
  { entity: srcEntity, table: src, row: srcRow }: Port,
  { entity: tgtEntity, table: tgt, row: tgtRow }: Port,
  { srcSide, tgtSide }: { srcSide: Side; tgtSide: Side },
  occupiedLanes: OccupiedLanes,
  obstacles: Obstacles,
): Point[] | null {
  const srcPt = getConnectionPoint(srcEntity, srcRow, srcSide);
  const tgtPt = getConnectionPoint(tgtEntity, tgtRow, tgtSide);
  const isHorizontal = srcSide === "left" || srcSide === "right";

  // `u` runs along the parts of the line that leave and arrive, `v` across them.
  const along = isHorizontal ? obstacles.alongX : obstacles.alongY;
  const across = isHorizontal ? obstacles.alongY : obstacles.alongX;
  const srcU = isHorizontal ? srcPt.x : srcPt.y;
  const srcV = isHorizontal ? srcPt.y : srcPt.x;
  const tgtU = isHorizontal ? tgtPt.x : tgtPt.y;
  const tgtV = isHorizontal ? tgtPt.y : tgtPt.x;
  const leaveU = srcU + OUTWARD[srcSide] * STUB_LENGTH;
  const arriveU = tgtU + OUTWARD[tgtSide] * STUB_LENGTH;
  const middleU = (leaveU + arriveU) / 2;

  // A detour leaves and arrives like the direct route.
  const srcStrip = along.getStrip(srcV);
  const tgtStrip = along.getStrip(tgtV);
  if (along.isBlocked(srcStrip, srcU, leaveU, src, tgt) || along.isBlocked(tgtStrip, arriveU, tgtU, src, tgt)) {
    return null;
  }
  if (
    !along.isBlocked(srcStrip, leaveU, middleU, src, tgt) &&
    !along.isBlocked(tgtStrip, middleU, arriveU, src, tgt) &&
    !across.isBlocked(across.getStrip(middleU), srcV, tgtV, src, tgt)
  ) {
    return buildDirectRoute(srcPt, tgtPt, srcSide, tgtSide);
  }

  // It runs along a lane that both of its corners reach straight.
  const { lanes } = along;
  const fromSrc = across.findReach(across.getStrip(leaveU), srcV, src, tgt);
  const fromTgt = across.findReach(across.getStrip(arriveU), tgtV, src, tgt);
  const first = countUpTo(lanes, Math.max(fromSrc.min, fromTgt.min));
  const last = countBelow(lanes, Math.min(fromSrc.max, fromTgt.max)) - 1;

  const leaving = Math.abs(leaveU - srcU);
  const alongLane = Math.abs(arriveU - leaveU);
  const arriving = Math.abs(tgtU - arriveU);
  const occupied = isHorizontal ? occupiedLanes.horizontal : occupiedLanes.vertical;

  let best = -1;
  let bestCost = Infinity;
  let blockedLanes = 0;
  let tablesInLanes: Int32Array | null = null;
  const wayRound = (lane: number) => Math.abs(lanes[lane] - srcV) + Math.abs(lanes[lane] - tgtV);
  let above = Math.min(Math.max(countBelow(lanes, srcV), first), last + 1);
  let below = above - 1;
  for (;;) {
    while (below >= first && tablesInLanes?.[below]) below--;
    while (above <= last && tablesInLanes?.[above]) above++;
    if (below < first && above > last) break;
    // Away from a corner the way round only gets longer, so take the nearer side each time.
    const isAboveNearer = below < first || (above <= last && wayRound(above) < wayRound(below));
    const lane = isAboveNearer ? above++ : below--;
    const laneV = lanes[lane];
    // Added up from end to end, because rounding can decide between two lanes.
    const length = leaving + Math.abs(laneV - srcV) + alongLane + Math.abs(tgtV - laneV) + arriving;
    // The lanes that follow are at least as long, apart from rounding.
    if (length > bestCost + 1) break;
    const cost = length + LANE_OCCUPANCY_PENALTY * countLinesNear(laneV, occupied);
    // Of several that cost the same, the topmost or leftmost lane is used.
    if (cost > bestCost || (cost === bestCost && lane > best)) continue;
    // Both corners reach every lane, so only the part along the lane can be blocked.
    if (!along.isLaneBlocked(lane, leaveU, arriveU, src, tgt)) {
      best = lane;
      bestCost = cost;
    } else if (++blockedLanes === MAX_LANE_CHECKS) {
      tablesInLanes = along.countInLanes(leaveU, arriveU, src, tgt);
    }
  }
  if (best < 0) return null;
  return isHorizontal
    ? buildHorizontalDetour(srcPt, tgtPt, srcSide, tgtSide, lanes[best])
    : buildVerticalDetour(srcPt, tgtPt, srcSide, tgtSide, lanes[best]);
}

/** How many lines run in the lane at this position or right next to it. */
function countLinesNear(position: number, occupied: ReadonlyMap<number, number>): number {
  const lane = Math.round(position / EDGE_LANE_GAP);
  return (occupied.get(lane - 1) ?? 0) + (occupied.get(lane) ?? 0) + (occupied.get(lane + 1) ?? 0);
}

function recordRouteLanes(points: Point[], occupiedLanes: OccupiedLanes): void {
  const segment = getMiddleSegment(points);
  if (!segment) return;
  const lane = Math.round(segment.position / EDGE_LANE_GAP);
  const lanes = occupiedLanes[segment.orientation];
  lanes.set(lane, (lanes.get(lane) ?? 0) + 1);
}

interface MiddleSegment {
  orientation: "horizontal" | "vertical";
  /** Where it runs: its y when horizontal, its x when vertical. */
  position: number;
}

function getMiddleSegment(points: Point[]): MiddleSegment | null {
  if (points.length < 6) return null;
  const start = points[2];
  const end = points[3];
  if (start.y === end.y) return { orientation: "horizontal", position: start.y };
  if (start.x === end.x) return { orientation: "vertical", position: start.x };
  return null;
}

function moveMiddleSegment(points: Point[], orientation: MiddleSegment["orientation"], position: number): void {
  if (orientation === "horizontal") {
    points[2].y = position;
    points[3].y = position;
  } else {
    points[2].x = position;
    points[3].x = position;
  }
}

function flipSides(srcEntity: Entity, tgtEntity: Entity, srcSide: Side): { srcSide: Side; tgtSide: Side } {
  return srcSide === "left" || srcSide === "right"
    ? chooseVerticalSides(srcEntity, tgtEntity)
    : chooseHorizontalSides(srcEntity, tgtEntity);
}

function chooseHorizontalSides(srcEntity: Entity, tgtEntity: Entity): { srcSide: Side; tgtSide: Side } {
  const srcCx = srcEntity.position.x + srcEntity.width / 2;
  const tgtCx = tgtEntity.position.x + tgtEntity.width / 2;

  return srcCx < tgtCx
    ? { srcSide: "right", tgtSide: "left" }
    : { srcSide: "left", tgtSide: "right" };
}

function chooseVerticalSides(srcEntity: Entity, tgtEntity: Entity): { srcSide: Side; tgtSide: Side } {
  const srcCy = srcEntity.position.y + srcEntity.height / 2;
  const tgtCy = tgtEntity.position.y + tgtEntity.height / 2;

  return srcCy < tgtCy
    ? { srcSide: "bottom", tgtSide: "top" }
    : { srcSide: "top", tgtSide: "bottom" };
}

function buildSelfRelationRoute(
  entity: Entity,
  srcColIdx: number,
  tgtColIdx: number,
): RouteResult {
  return buildSelfLoopOnSide(entity, srcColIdx, tgtColIdx, "right");
}

function buildDirectRoute(srcPt: Point, tgtPt: Point, srcSide: Side, tgtSide: Side): Point[] {
  const isHorizontal = srcSide === "left" || srcSide === "right";

  if (isHorizontal) {
    const srcDir = srcSide === "right" ? 1 : -1;
    const tgtDir = tgtSide === "left" ? -1 : 1;
    const sx = srcPt.x + srcDir * STUB_LENGTH;
    const tx = tgtPt.x + tgtDir * STUB_LENGTH;
    const midX = (sx + tx) / 2;

    return [
      srcPt,
      { x: sx, y: srcPt.y },
      { x: midX, y: srcPt.y },
      { x: midX, y: tgtPt.y },
      { x: tx, y: tgtPt.y },
      tgtPt,
    ];
  }

  const srcDir = srcSide === "bottom" ? 1 : -1;
  const tgtDir = tgtSide === "top" ? -1 : 1;
  const sy = srcPt.y + srcDir * STUB_LENGTH;
  const ty = tgtPt.y + tgtDir * STUB_LENGTH;
  const midY = (sy + ty) / 2;

  return [
    srcPt,
    { x: srcPt.x, y: sy },
    { x: srcPt.x, y: midY },
    { x: tgtPt.x, y: midY },
    { x: tgtPt.x, y: ty },
    tgtPt,
  ];
}

function buildSelfLoopOnSide(
  entity: Entity,
  srcColIdx: number,
  tgtColIdx: number,
  side: "left" | "right",
): RouteResult {
  const srcPt = getConnectionPoint(entity, srcColIdx, side);
  const tgtPt = getConnectionPoint(entity, tgtColIdx, side);
  const dir = side === "right" ? 1 : -1;
  const stubX = srcPt.x + dir * STUB_LENGTH;
  const loopX = srcPt.x + dir * (STUB_LENGTH + SELF_LOOP_SIZE);
  const upperY = entity.position.y - SELF_LOOP_SIZE;

  return {
    srcSide: side,
    tgtSide: side,
    points: [
      srcPt,
      { x: stubX, y: srcPt.y },
      { x: loopX, y: srcPt.y },
      { x: loopX, y: upperY },
      { x: stubX, y: upperY },
      { x: stubX, y: tgtPt.y },
      tgtPt,
    ],
  };
}

function buildHorizontalDetour(srcPt: Point, tgtPt: Point, srcSide: Side, tgtSide: Side, laneY: number): Point[] {
  const srcDir = srcSide === "right" ? 1 : -1;
  const tgtDir = tgtSide === "left" ? -1 : 1;
  const sx = srcPt.x + srcDir * STUB_LENGTH;
  const tx = tgtPt.x + tgtDir * STUB_LENGTH;

  return [
    srcPt,
    { x: sx, y: srcPt.y },
    { x: sx, y: laneY },
    { x: tx, y: laneY },
    { x: tx, y: tgtPt.y },
    tgtPt,
  ];
}

function buildVerticalDetour(srcPt: Point, tgtPt: Point, srcSide: Side, tgtSide: Side, laneX: number): Point[] {
  const srcDir = srcSide === "bottom" ? 1 : -1;
  const tgtDir = tgtSide === "top" ? -1 : 1;
  const sy = srcPt.y + srcDir * STUB_LENGTH;
  const ty = tgtPt.y + tgtDir * STUB_LENGTH;

  return [
    srcPt,
    { x: srcPt.x, y: sy },
    { x: laneX, y: sy },
    { x: laneX, y: ty },
    { x: tgtPt.x, y: ty },
    tgtPt,
  ];
}
