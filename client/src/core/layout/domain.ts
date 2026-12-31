import type { Entity, Relation } from "../model/types";
import { groupByDomain, resolveDomains, type Domain } from "../model/domains";
import { autoLayout } from "./index";

/** Space kept around the tables of a domain so its box never touches a neighbour. World units. */
export const DOMAIN_BOX_PADDING = 28;
export const DOMAIN_LABEL_HEIGHT = 56;

/** Space between the tables of a domain. */
export const CARD_GAP_X = 80;
export const CARD_GAP_Y = 72;
const START = 80;
const GROUP_GAP = 64;
/** Typical canvas width ÷ height with the sidebar open, and sometimes the drawer. */
export const TARGET_ASPECT = 1.3;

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
  const innerRelations = groups.map((): Relation[] => []);
  for (const relation of relations) {
    const cluster = clusterOf.get(relation.sourceEntityId);
    if (cluster !== undefined && cluster === clusterOf.get(relation.targetEntityId)) innerRelations[cluster].push(relation);
  }
  const clusters = groups.map((group, index) => layoutCluster(group.entities, innerRelations[index]));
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
  const widest = boxes.reduce((width, box) => Math.max(width, box.width), -Infinity);
  let rowWidth = 0;
  for (const candidate of boxes) {
    rowWidth += candidate.width;
    const limit = Math.max(widest, rowWidth);
    const corners: Array<{ x: number; y: number }> = [];
    let x = 0;
    let y = 0;
    let shelfHeight = 0;
    let usedWidth = 0;
    let size = 0;
    for (const box of boxes) {
      if (x > 0 && x + box.width > limit) {
        x = 0;
        y += shelfHeight + GROUP_GAP;
        shelfHeight = 0;
      }
      corners.push({ x, y });
      usedWidth = Math.max(usedWidth, x + box.width);
      shelfHeight = Math.max(shelfHeight, box.height);
      size = Math.max(usedWidth / TARGET_ASPECT, y + shelfHeight);
      // More boxes never make it smaller, so this width has already lost.
      if (size >= bestSize) break;
      x += box.width + GROUP_GAP;
    }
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
    height: columns.reduce((height, column) => Math.max(height, column.height), -Infinity) - CARD_GAP_Y,
  };
}

/** Start from the most connected cluster, then keep adding the one most linked to those already placed. */
function orderByAffinity(
  count: number,
  relations: Relation[],
  clusterOf: ReadonlyMap<string, number>,
): number[] {
  /** For each cluster, the one at the other end of each of its links. */
  const links = Array.from({ length: count }, (): number[] => []);
  for (const relation of relations) {
    const a = clusterOf.get(relation.sourceEntityId);
    const b = clusterOf.get(relation.targetEntityId);
    if (a === undefined || b === undefined || a === b) continue;
    links[a].push(b);
    links[b].push(a);
  }

  const remaining = new Set(links.keys());
  const order: number[] = [];
  const score = links.map((others) => others.length);
  while (remaining.size > 0) {
    let best = -1;
    for (const index of remaining) {
      if (best === -1 || score[index] > score[best]) best = index;
    }
    remaining.delete(best);
    // All links count for the first cluster, only those to placed clusters for the others.
    if (order.length === 0) score.fill(0);
    order.push(best);
    for (const index of links[best]) score[index] += 1;
  }
  return order;
}
