import type { Entity } from "../core/model/types";
import type { Point } from "./routing";

const ROUTE_MARGIN = 24;
const COLLISION_PADDING = 12;
/** Neighbouring strips share a first, coarse selection of tables. */
const EDGES_PER_GROUP = 64;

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
  /**
   * Free stretches between tables where a long line could run, the shortest way
   * round first. Only those that can be reached straight from both corners.
   */
  lanes(axis: "x" | "y", corners: readonly [Point, Point], sourceId: string, targetId: string): Iterable<number>;
}

/** A table as seen by lines in one direction: `low` to `high` across them, `start` to `end` along them. */
interface Span {
  id: string;
  low: number;
  high: number;
  start: number;
  end: number;
}

/** How far a line can go both ways before it runs into a table. Neither end is part of it. */
interface Reach {
  min: number;
  max: number;
}

type FindReach = (position: number, from: number, sourceId: string, targetId: string) => Reach;

export function createObstacles(entities: readonly Entity[]): Obstacles {
  const byId = new Map<string, Entity>();
  for (const entity of entities) {
    if (!byId.has(entity.id)) byId.set(entity.id, entity);
  }

  const alongX: Span[] = [];
  const alongY: Span[] = [];
  for (const { id, position, width, height } of entities) {
    const left = position.x - COLLISION_PADDING;
    const right = position.x + width + COLLISION_PADDING;
    const top = position.y - COLLISION_PADDING;
    const bottom = position.y + height + COLLISION_PADDING;
    // Nothing runs into a table without a usable position and size.
    if (!(left <= right && top <= bottom)) continue;
    alongX.push({ id, low: top, high: bottom, start: left, end: right });
    alongY.push({ id, low: left, high: right, start: top, end: bottom });
  }
  const findReachX = createReachFinder(alongX);
  const findReachY = createReachFinder(alongY);
  const allLanes = { x: findLanes(entities, "x"), y: findLanes(entities, "y") };

  return {
    find: (entityId) => byId.get(entityId),
    blocks(points, sourceId, targetId) {
      for (let i = 0; i < points.length - 1; i++) {
        const a = points[i];
        const b = points[i + 1];
        if (a.y === b.y) {
          const { min, max } = findReachX(a.y, a.x, sourceId, targetId);
          if (b.x <= min || b.x >= max) return true;
        } else if (a.x === b.x) {
          const { min, max } = findReachY(a.x, a.y, sourceId, targetId);
          if (b.y <= min || b.y >= max) return true;
        }
      }
      return false;
    },
    *lanes(axis, corners, sourceId, targetId) {
      const [first, second] = corners.map(({ x, y }) => axis === "x"
        ? findReachX(y, x, sourceId, targetId)
        : findReachY(x, y, sourceId, targetId));
      const min = Math.max(first.min, second.min);
      const max = Math.min(first.max, second.max);
      const lanes = allLanes[axis];
      const start = countWhile(lanes, (lane) => lane <= min);
      const end = countWhile(lanes, (lane) => lane < max);

      // Away from a corner the way round only gets longer, so take the nearer side each time.
      const [from, to] = [corners[0][axis], corners[1][axis]];
      const distance = (lane: number) => Math.abs(lane - from) + Math.abs(lane - to);
      let above = Math.min(Math.max(countWhile(lanes, (lane) => lane < from), start), end);
      let below = above - 1;
      while (below >= start || above < end) {
        const isAboveNearer = below < start || (above < end && distance(lanes[above]) < distance(lanes[below]));
        yield isAboveNearer ? lanes[above++] : lanes[below--];
      }
    },
  };
}

/** The same tables twice, by where they start and by where they end. */
interface Crossed {
  byStart: readonly Span[];
  byEnd: readonly Span[];
}

/**
 * In the strip between two neighbouring table edges every line meets the same
 * tables. They are looked up once for a strip and kept in order.
 */
function createReachFinder(spans: readonly Span[]): FindReach {
  const edges = [...new Set(spans.flatMap(({ low, high }) => [low, high]))].sort((a, b) => a - b);
  const all: Crossed = {
    byStart: [...spans].sort((a, b) => a.start - b.start),
    byEnd: [...spans].sort((a, b) => a.end - b.end),
  };
  const groups = new Map<number, Crossed>();
  const strips = new Map<number, Crossed>();

  const getStrip = (position: number): Crossed => {
    const passed = countWhile(edges, (edge) => edge <= position);
    // A line exactly on an edge also meets the tables that end there.
    const stripIndex = edges[passed - 1] === position ? passed * 2 - 1 : passed * 2;
    let strip = strips.get(stripIndex);
    if (!strip) {
      const groupIndex = Math.floor(passed / EDGES_PER_GROUP);
      let group = groups.get(groupIndex);
      if (!group) {
        const first = groupIndex * EDGES_PER_GROUP;
        group = selectCrossed(all, edges[first - 1] ?? -Infinity, edges[first + EDGES_PER_GROUP] ?? Infinity);
        groups.set(groupIndex, group);
      }
      strip = selectCrossed(group, position, position);
      strips.set(stripIndex, strip);
    }
    return strip;
  };

  return (position, from, sourceId, targetId) => {
    const { byStart, byEnd } = getStrip(position);
    const isOther = ({ id }: Span) => id !== sourceId && id !== targetId;
    let next = countWhile(byStart, ({ start }) => start <= from);
    let previous = countWhile(byEnd, ({ end }) => end < from) - 1;
    const isInTables = next > previous + 1;
    if (isInTables && byStart.some((span) => span.start <= from && span.end >= from && isOther(span))) {
      return { min: from, max: from };
    }
    while (next < byStart.length && !isOther(byStart[next])) next++;
    while (previous >= 0 && !isOther(byEnd[previous])) previous--;
    return { min: byEnd[previous]?.end ?? -Infinity, max: byStart[next]?.start ?? Infinity };
  };
}

function selectCrossed({ byStart, byEnd }: Crossed, from: number, to: number): Crossed {
  const isCrossed = ({ low, high }: Span) => low <= to && high >= from;
  return { byStart: byStart.filter(isCrossed), byEnd: byEnd.filter(isCrossed) };
}

/** How many items at the start of a list fit, when all that fit come first. */
function countWhile<T>(items: readonly T[], fits: (item: T) => boolean): number {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (fits(items[middle])) low = middle + 1;
    else high = middle;
  }
  return low;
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
