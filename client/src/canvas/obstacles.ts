import type { Entity } from "../core/model/types";
import type { Point } from "./routing";

const ROUTE_MARGIN = 24;
const COLLISION_PADDING = 12;
/** Neighbouring strips share a first, coarse selection of tables. */
const EDGES_PER_GROUP = 16;

/**
 * The tables that lines have to go around, prepared once for a whole set of
 * routes. Every line used to be compared with every table, which took seconds
 * from about 1,000 tables.
 *
 * Tables go by their index in the list of entities. The two that a line
 * connects are never in its way.
 */
export interface Obstacles {
  /** The first table with this id, or -1. */
  indexOf(entityId: string): number;
  /** Whether a line runs into a table other than the two it connects. */
  blocks(points: readonly Point[], source: number, target: number): boolean;
  /** What the horizontal parts of lines meet. */
  alongX: Sight;
  /** What the vertical parts of lines meet. */
  alongY: Sight;
}

/**
 * What lines in one direction meet. In the strip between two neighbouring table
 * edges that is the same for all of them, so it is looked up once for a strip.
 */
export interface Sight {
  /** Free stretches between tables where a long line could run, in ascending order. */
  lanes: Float64Array;
  getStrip(position: number): Strip;
  isBlocked(strip: Strip, from: number, to: number, source: number, target: number): boolean;
  findReach(strip: Strip, from: number, source: number, target: number): Reach;
  /** Whether a line in this lane, by its index, runs into a table. */
  isLaneBlocked(lane: number, from: number, to: number, source: number, target: number): boolean;
  /** The same for all lanes at once: how many tables are in the way in each. */
  countInLanes(from: number, to: number, source: number, target: number): Int32Array;
}

/** The tables that lines in one strip meet, by where they start. */
interface Strip {
  tables: readonly number[];
  /** For each of them, the one that ends last among those up to it. */
  longest: readonly number[];
  /** The same for the three that end last, looked up once a line connects the longest one. */
  lastThree?: Int32Array;
}

/** How far a line can go both ways before it runs into a table. Neither end is part of it. */
export interface Reach {
  min: number;
  max: number;
}

/** Tables as lines in one direction see them: `low` to `high` across the line, `start` to `end` along it. */
interface Spans {
  low: Float64Array;
  high: Float64Array;
  start: Float64Array;
  end: Float64Array;
  /** The first table with the same id. */
  owner: Int32Array;
}

export function createObstacles(entities: readonly Entity[]): Obstacles {
  const count = entities.length;
  const indexes = new Map<string, number>();
  const owner = new Int32Array(count);
  const left = new Float64Array(count);
  const right = new Float64Array(count);
  const top = new Float64Array(count);
  const bottom = new Float64Array(count);
  entities.forEach(({ id, position, width, height }, i) => {
    if (!indexes.has(id)) indexes.set(id, i);
    owner[i] = indexes.get(id)!;
    left[i] = position.x - COLLISION_PADDING;
    right[i] = position.x + width + COLLISION_PADDING;
    top[i] = position.y - COLLISION_PADDING;
    bottom[i] = position.y + height + COLLISION_PADDING;
  });
  const alongX = createSight({ low: top, high: bottom, start: left, end: right, owner });
  const alongY = createSight({ low: left, high: right, start: top, end: bottom, owner });

  return {
    indexOf: (entityId) => indexes.get(entityId) ?? -1,
    alongX,
    alongY,
    blocks(points, source, target) {
      for (let i = 0; i < points.length - 1; i++) {
        const a = points[i];
        const b = points[i + 1];
        if (a.y === b.y) {
          if (alongX.isBlocked(alongX.getStrip(a.y), a.x, b.x, source, target)) return true;
        } else if (a.x === b.x) {
          if (alongY.isBlocked(alongY.getStrip(a.x), a.y, b.y, source, target)) return true;
        }
      }
      return false;
    },
  };
}

function createSight({ low, high, start, end, owner }: Spans): Sight {
  const sorted = new Float64Array(owner.length * 2);
  sorted.set(low);
  sorted.set(high, owner.length);
  sorted.sort();
  // Those that are not a number come last.
  const edges = sorted.subarray(0, countUpTo(sorted, Infinity));
  const lanes = findLanes(edges);
  const laneStrips = new Array<Strip | undefined>(lanes.length);

  const usable: number[] = [];
  for (let table = 0; table < owner.length; table++) {
    // Nothing runs into a table without a usable position and size.
    if (low[table] <= high[table] && start[table] <= end[table]) usable.push(table);
  }
  usable.sort((a, b) => start[a] - start[b]);

  const getGroup = (passed: number) => Math.floor(passed / EDGES_PER_GROUP);
  const groups: number[][] = Array.from({ length: getGroup(edges.length) + 1 }, () => []);
  for (const table of usable) {
    const last = getGroup(countUpTo(edges, high[table]));
    for (let group = getGroup(countUpTo(edges, low[table])); group <= last; group++) groups[group].push(table);
  }
  const strips = new Array<Strip | undefined>(edges.length * 2 + 1);

  const isOther = (table: number, source: number, target: number) => owner[table] !== source && owner[table] !== target;

  const createStrip = (group: readonly number[], position: number): Strip => {
    const tables: number[] = [];
    const longest: number[] = [];
    let last = -1;
    for (const table of group) {
      if (!(low[table] <= position && high[table] >= position)) continue;
      if (last < 0 || end[table] > end[last]) last = table;
      tables.push(table);
      longest.push(last);
    }
    return { tables, longest };
  };

  const getStrip = (position: number) => {
    const passed = countUpTo(edges, position);
    // A line exactly on an edge also meets the tables that end there.
    const index = passed > 0 && edges[passed - 1] === position ? passed * 2 - 1 : passed * 2;
    return (strips[index] ??= createStrip(groups[getGroup(passed)], position));
  };

  /** How many of these tables start at or before this position. */
  const countStarted = (tables: readonly number[], position: number) => {
    let low = 0;
    let high = tables.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (start[tables[middle]] <= position) low = middle + 1;
      else high = middle;
    }
    return low;
  };

  /** Where the last of the first `count` tables ends, without the two that a line connects. */
  const findEnd = (strip: Strip, count: number, source: number, target: number) => {
    const { tables, longest } = strip;
    let i = count - 1;
    // Where no tables lie on each other, leaving out connected ones at the end is all there is to do.
    while (i >= 0 && !isOther(tables[i], source, target)) i--;
    if (i < 0) return -Infinity;
    if (isOther(longest[i], source, target)) return end[longest[i]];
    // A connected table reaches past others that start after it. There can be thousands, so do not go through them.
    const lastThree = (strip.lastThree ??= findLastThree(tables, end, owner));
    for (let k = i * 3; k < i * 3 + 3 && lastThree[k] >= 0; k++) {
      if (isOther(lastThree[k], source, target)) return end[lastThree[k]];
    }
    return -Infinity;
  };

  const isBlocked = (strip: Strip, a: number, b: number, source: number, target: number) =>
    findEnd(strip, countStarted(strip.tables, a < b ? b : a), source, target) >= (a < b ? a : b);

  /** The first lane that each usable table covers, and the first one after it. */
  let covered: Array<[number, number]> | undefined;

  return {
    lanes,
    getStrip,
    isBlocked,
    findReach(strip, from, source, target) {
      const { tables } = strip;
      let next = countStarted(tables, from);
      const min = findEnd(strip, next, source, target);
      if (min >= from) return { min: from, max: from };
      while (next < tables.length && !isOther(tables[next], source, target)) next++;
      return { min, max: next < tables.length ? start[tables[next]] : Infinity };
    },
    isLaneBlocked: (lane, from, to, source, target) =>
      isBlocked((laneStrips[lane] ??= getStrip(lanes[lane])), from, to, source, target),
    countInLanes(a, b, source, target) {
      const from = a < b ? a : b;
      const to = a < b ? b : a;
      covered ??= usable.map((table) => [countBelow(lanes, low[table]), countUpTo(lanes, high[table])]);
      const counts = new Int32Array(lanes.length + 1);
      for (let i = 0; i < usable.length && start[usable[i]] <= to; i++) {
        if (end[usable[i]] < from || !isOther(usable[i], source, target)) continue;
        counts[covered[i][0]]++;
        counts[covered[i][1]]--;
      }
      for (let lane = 1; lane < counts.length; lane++) counts[lane] += counts[lane - 1];
      return counts;
    },
  };
}

/**
 * For each table of a strip, the three that end last among those up to it, with
 * different ids, or -1. A line connects two tables, so the first of the three
 * that it does not connect is the last one that can be in its way.
 */
function findLastThree(tables: readonly number[], end: Float64Array, owner: Int32Array): Int32Array {
  const result = new Int32Array(tables.length * 3);
  const best = [-1, -1, -1];
  tables.forEach((table, i) => {
    // It takes the place of the one with its id, a free one or the last one, and moves up from there.
    let place = 0;
    while (place < 2 && best[place] >= 0 && owner[best[place]] !== owner[table]) place++;
    if (best[place] < 0 || end[table] > end[best[place]]) {
      for (; place > 0 && end[table] > end[best[place - 1]]; place--) best[place] = best[place - 1];
      best[place] = table;
    }
    for (let k = 0; k < 3; k++) result[i * 3 + k] = best[k];
  });
  return result;
}

/** How many numbers of a sorted list are at most `limit`. */
export function countUpTo(sorted: Float64Array, limit: number): number {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (sorted[middle] <= limit) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** How many numbers of a sorted list are less than `limit`. */
export function countBelow(sorted: Float64Array, limit: number): number {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (sorted[middle] < limit) low = middle + 1;
    else high = middle;
  }
  return low;
}

function findLanes(edges: Float64Array): Float64Array {
  if (edges.length === 0) return edges;

  const candidates = [edges[0] - ROUTE_MARGIN];
  for (let i = 0; i < edges.length - 1; i++) {
    if (edges[i + 1] - edges[i] > ROUTE_MARGIN * 2) {
      candidates.push((edges[i] + edges[i + 1]) / 2);
    }
  }
  candidates.push(edges[edges.length - 1] + ROUTE_MARGIN);

  return Float64Array.from(candidates.filter((candidate, index) =>
    index === 0 || candidate !== candidates[index - 1]));
}
