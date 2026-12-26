import type { Entity } from "../core/model/types";
import type { Point } from "./routing";

const ROUTE_MARGIN = 24;
const COLLISION_PADDING = 12;
/** World units. About the size of a table card, so that a cell holds few of them. */
const CELL_SIZE = 400;
/** Tables that cover more cells than this are compared with every line instead. */
const MAX_CELLS_PER_TABLE = 64;
/** Cells are numbered up to this in each direction. Coordinates in a project stay far below it. */
const MAX_CELL = 2 ** 25;

interface Rect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/** Cell numbers a span covers, both included. */
interface CellRange {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
}

/**
 * The tables that lines have to go around, prepared once for a whole set of
 * routes. Every line used to be compared with every table, which took seconds
 * from about 1,000 tables.
 */
export interface Obstacles {
  /** The first table with this id. */
  find(entityId: string): Entity | undefined;
  /** Whether a line runs into a table other than the two it connects. */
  blocks(points: readonly Point[], sourceId: string, targetId: string): boolean;
  /** Free stretches between tables where a long line could run, in ascending order. */
  lanes(axis: "x" | "y"): readonly number[];
}

export function createObstacles(entities: readonly Entity[]): Obstacles {
  const byId = new Map<string, Entity>();
  for (const entity of entities) {
    if (!byId.has(entity.id)) byId.set(entity.id, entity);
  }

  const rects = entities.map(toExpandedRect);
  const cells = new Map<number, number[]>();
  const oversized: number[] = [];
  rects.forEach((rect, index) => {
    const range = getCellRange(rect.left, rect.right, rect.top, rect.bottom);
    if (countCells(range) > MAX_CELLS_PER_TABLE) {
      oversized.push(index);
      return;
    }
    for (let x = range.x0; x <= range.x1; x++) {
      for (let y = range.y0; y <= range.y1; y++) {
        const key = getCellKey(x, y);
        const cell = cells.get(key);
        if (cell) cell.push(index);
        else cells.set(key, [index]);
      }
    }
  });

  const isAnyHit = (candidates: Iterable<number>, a: Point, b: Point, sourceId: string, targetId: string): boolean => {
    for (const index of candidates) {
      if (!segmentIntersectsRect(a, b, rects[index])) continue;
      const { id } = entities[index];
      if (id !== sourceId && id !== targetId) return true;
    }
    return false;
  };

  const isSegmentBlocked = (a: Point, b: Point, sourceId: string, targetId: string): boolean => {
    const range = getCellRange(Math.min(a.x, b.x), Math.max(a.x, b.x), Math.min(a.y, b.y), Math.max(a.y, b.y));
    // A line across a very spread out diagram passes more cells than there are tables.
    if (countCells(range) > entities.length) return isAnyHit(rects.keys(), a, b, sourceId, targetId);
    for (let x = range.x0; x <= range.x1; x++) {
      for (let y = range.y0; y <= range.y1; y++) {
        const cell = cells.get(getCellKey(x, y));
        if (cell && isAnyHit(cell, a, b, sourceId, targetId)) return true;
      }
    }
    return isAnyHit(oversized, a, b, sourceId, targetId);
  };

  const lanes = new Map<"x" | "y", number[]>();
  return {
    find: (entityId) => byId.get(entityId),
    blocks(points, sourceId, targetId) {
      for (let i = 0; i < points.length - 1; i++) {
        if (isSegmentBlocked(points[i], points[i + 1], sourceId, targetId)) return true;
      }
      return false;
    },
    lanes(axis) {
      let found = lanes.get(axis);
      if (!found) {
        found = findLanes(entities, axis);
        lanes.set(axis, found);
      }
      return found;
    },
  };
}

function getCellRange(left: number, right: number, top: number, bottom: number): CellRange {
  return {
    x0: Math.floor(left / CELL_SIZE),
    x1: Math.floor(right / CELL_SIZE),
    y0: Math.floor(top / CELL_SIZE),
    y1: Math.floor(bottom / CELL_SIZE),
  };
}

/** Infinity for a span that is backwards, too far out, or has no numbers. */
function countCells({ x0, x1, y0, y1 }: CellRange): number {
  const isUsable = x0 <= x1 && y0 <= y1 && Math.max(-x0, x1, -y0, y1) < MAX_CELL;
  return isUsable ? (x1 - x0 + 1) * (y1 - y0 + 1) : Infinity;
}

function getCellKey(x: number, y: number): number {
  return (x + MAX_CELL) * (MAX_CELL * 2) + y + MAX_CELL;
}

function findLanes(entities: readonly Entity[], axis: "x" | "y"): number[] {
  if (entities.length === 0) {
    return [];
  }

  const edges = entities.flatMap((entity) => axis === "y"
    ? [entity.position.y - COLLISION_PADDING, entity.position.y + entity.height + COLLISION_PADDING]
    : [entity.position.x - COLLISION_PADDING, entity.position.x + entity.width + COLLISION_PADDING]);
  edges.sort((a, b) => a - b);

  const candidates = [edges[0] - ROUTE_MARGIN];
  for (let i = 0; i < edges.length - 1; i++) {
    if (edges[i + 1] - edges[i] > ROUTE_MARGIN * 2) {
      candidates.push((edges[i] + edges[i + 1]) / 2);
    }
  }
  candidates.push(edges[edges.length - 1] + ROUTE_MARGIN);

  return candidates.filter((candidate, index) =>
    index === 0 || candidate !== candidates[index - 1]);
}

function toExpandedRect(entity: Entity): Rect {
  return {
    left: entity.position.x - COLLISION_PADDING,
    right: entity.position.x + entity.width + COLLISION_PADDING,
    top: entity.position.y - COLLISION_PADDING,
    bottom: entity.position.y + entity.height + COLLISION_PADDING,
  };
}

function segmentIntersectsRect(a: Point, b: Point, rect: Rect): boolean {
  const minX = Math.min(a.x, b.x);
  const maxX = Math.max(a.x, b.x);
  const minY = Math.min(a.y, b.y);
  const maxY = Math.max(a.y, b.y);

  if (a.y === b.y) {
    return a.y >= rect.top && a.y <= rect.bottom && maxX >= rect.left && minX <= rect.right;
  }

  if (a.x === b.x) {
    return a.x >= rect.left && a.x <= rect.right && maxY >= rect.top && minY <= rect.bottom;
  }

  return false;
}
