import type { Entity, Relation } from "../model/types";
import { groupByDomain, resolveDomains, type Domain } from "../model/domains";
import { autoLayout } from "./index";

/** Space kept around the tables of a domain so its box never touches a neighbour. World units. */
export const DOMAIN_BOX_PADDING = 28;
export const DOMAIN_LABEL_HEIGHT = 56;

const START = 80;
const CARD_GAP_X = 80;
const CARD_GAP_Y = 72;
const GROUP_GAP = 64;
/** Typical canvas width ÷ height with the sidebar open, and sometimes the drawer. */
const TARGET_ASPECT = 1.3;

interface Cluster {
  entities: Entity[];
  width: number;
  height: number;
}

/**
 * Arrange tables in one cluster per domain. Parents come before children
 * inside a cluster, and clusters that share relations are placed near each other.
 */
export function layoutByDomain(
  entities: Entity[],
  relations: Relation[],
  domains: ReadonlyMap<string, Domain> = resolveDomains(entities),
): Entity[] {
  if (entities.length === 0) return entities;

  const groups = groupByDomain(entities, domains);
  const clusterOf = new Map<string, number>();
  groups.forEach((group, index) => {
    for (const entity of group.entities) clusterOf.set(entity.id, index);
  });
  const clusters = groups.map((group) => layoutCluster(group.entities, relations));
  const placed = new Map<string, { x: number; y: number }>();

  const framed = clusters.map((cluster) => ({
    width: cluster.width + DOMAIN_BOX_PADDING * 2,
    height: cluster.height + DOMAIN_BOX_PADDING * 2 + DOMAIN_LABEL_HEIGHT,
  }));
  const order = orderByAffinity(clusters.length, relations, clusterOf);
  const corners = packShelves(order.map((index) => framed[index]));
  order.forEach((index, slot) => {
    for (const entity of clusters[index].entities) {
      placed.set(entity.id, {
        x: START + corners[slot].x + DOMAIN_BOX_PADDING + entity.position.x,
        y: START + corners[slot].y + DOMAIN_BOX_PADDING + DOMAIN_LABEL_HEIGHT + entity.position.y,
      });
    }
  });

  return entities.map((entity) => ({ ...entity, position: placed.get(entity.id) ?? entity.position }));
}

/**
 * Fill rows from left to right, trying each point where the first row could
 * end, and keep the arrangement that shows largest when fitted on screen.
 */
function packShelves(boxes: ReadonlyArray<{ width: number; height: number }>): Array<{ x: number; y: number }> {
  let best: Array<{ x: number; y: number }> = [];
  let bestSize = Infinity;
  const widest = Math.max(...boxes.map((box) => box.width));
  let rowWidth = 0;
  for (const candidate of boxes) {
    rowWidth += candidate.width;
    const limit = Math.max(widest, rowWidth);
    const corners: Array<{ x: number; y: number }> = [];
    let x = 0;
    let y = 0;
    let shelfHeight = 0;
    let usedWidth = 0;
    for (const box of boxes) {
      if (x > 0 && x + box.width > limit) {
        x = 0;
        y += shelfHeight + GROUP_GAP;
        shelfHeight = 0;
      }
      corners.push({ x, y });
      usedWidth = Math.max(usedWidth, x + box.width);
      shelfHeight = Math.max(shelfHeight, box.height);
      x += box.width + GROUP_GAP;
    }
    const size = Math.max(usedWidth / TARGET_ASPECT, y + shelfHeight);
    if (size < bestSize) {
      best = corners;
      bestSize = size;
    }
    rowWidth += GROUP_GAP;
  }
  return best;
}

/** Masonry columns: each table goes to the shortest column, parents first. */
function layoutCluster(entities: Entity[], relations: Relation[]): Cluster {
  const ranked = autoLayout(entities, relations)
    .map((entity, index) => ({ entity, index }))
    .sort((a, b) =>
      a.entity.position.y - b.entity.position.y ||
      a.entity.position.x - b.entity.position.x ||
      a.index - b.index)
    .map(({ entity }) => entity);

  const columnCount = Math.max(1, Math.ceil(Math.sqrt(ranked.length)));
  const columns = Array.from({ length: columnCount }, () => ({ items: [] as Entity[], width: 0, height: 0 }));
  for (const entity of ranked) {
    const target = columns.reduce((best, column) => (column.height < best.height ? column : best));
    target.items.push(entity);
    target.width = Math.max(target.width, entity.width);
    target.height += entity.height + CARD_GAP_Y;
  }

  const positioned: Entity[] = [];
  let x = 0;
  for (const column of columns) {
    let y = 0;
    for (const entity of column.items) {
      positioned.push({ ...entity, position: { x, y } });
      y += entity.height + CARD_GAP_Y;
    }
    x += column.width + CARD_GAP_X;
  }
  return {
    entities: positioned,
    width: x - CARD_GAP_X,
    height: Math.max(...columns.map((column) => column.height)) - CARD_GAP_Y,
  };
}

/** Start from the most connected cluster, then keep adding the one most linked to those already placed. */
function orderByAffinity(
  count: number,
  relations: Relation[],
  clusterOf: ReadonlyMap<string, number>,
): number[] {
  const links = Array.from({ length: count }, () => new Array<number>(count).fill(0));
  for (const relation of relations) {
    const a = clusterOf.get(relation.sourceEntityId);
    const b = clusterOf.get(relation.targetEntityId);
    if (a === undefined || b === undefined || a === b) continue;
    links[a][b] += 1;
    links[b][a] += 1;
  }

  const remaining = new Set(Array.from({ length: count }, (_, index) => index));
  const order: number[] = [];
  const score = links.map((row) => row.reduce((sum, value) => sum + value, 0));
  while (remaining.size > 0) {
    let best = -1;
    for (const index of remaining) {
      if (best === -1 || score[index] > score[best]) best = index;
    }
    remaining.delete(best);
    order.push(best);
    for (const index of remaining) {
      score[index] = order.reduce((sum, placedIndex) => sum + links[index][placedIndex], 0);
    }
  }
  return order;
}
