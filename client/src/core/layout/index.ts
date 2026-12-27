import type { Entity, Relation } from "../model/types";

export interface LayoutOptions {
  startX: number;
  startY: number;
  gapX: number;
  gapY: number;
  maxColumnsPerRow: number;
}

/** Leaves room for the box and the label of another domain, with the same gap as between two domains. */
const GAP_BELOW_DIAGRAM = 176;

const DEFAULT_OPTIONS: LayoutOptions = {
  startX: 80,
  startY: 80,
  gapX: 120,
  gapY: 80,
  maxColumnsPerRow: 4,
};

const MAX_SCAN_ROWS = 500;

export function layoutGrid(entities: Entity[], options?: Partial<LayoutOptions>): Entity[] {
  const merged = { ...DEFAULT_OPTIONS, ...options };
  const maxColumnsPerRow =
    Number.isFinite(merged.maxColumnsPerRow) && merged.maxColumnsPerRow >= 1
      ? Math.floor(merged.maxColumnsPerRow)
      : DEFAULT_OPTIONS.maxColumnsPerRow;
  const opts = { ...merged, maxColumnsPerRow };
  const colWidths = computeColumnWidths(entities, opts.maxColumnsPerRow);
  const rowHeights = computeRowHeights(entities, opts.maxColumnsPerRow);
  const colOffsets = computeOffsets(colWidths, opts.startX, opts.gapX);
  const rowOffsets = computeOffsets(rowHeights, opts.startY, opts.gapY);

  return entities.map((entity, index) => {
    const col = index % opts.maxColumnsPerRow;
    const row = Math.floor(index / opts.maxColumnsPerRow);
    const x = colOffsets[col] ?? opts.startX;
    const y = rowOffsets[row] ?? opts.startY;

    return { ...entity, position: { x, y } };
  });
}

/** What the place of the next table depends on, summed up over the first `count` tables. */
export function createMeasuredTables() {
  return {
    count: 0,
    colWidths: new Array<number>(DEFAULT_OPTIONS.maxColumnsPerRow).fill(0),
    /** Top of the grid row that the next table belongs to, and the greatest height in it so far. */
    rowTop: DEFAULT_OPTIONS.startY,
    rowHeight: 0,
    maxBottom: -Infinity,
    maxRight: -Infinity,
    minLeft: Infinity,
  };
}

function measureTable(measured: ReturnType<typeof createMeasuredTables>, { position, width, height }: Entity): void {
  const col = measured.count % DEFAULT_OPTIONS.maxColumnsPerRow;
  measured.count += 1;
  measured.colWidths[col] = Math.max(measured.colWidths[col], width);
  measured.rowHeight = Math.max(measured.rowHeight, height);
  if (col === DEFAULT_OPTIONS.maxColumnsPerRow - 1) {
    measured.rowTop += measured.rowHeight + DEFAULT_OPTIONS.gapY;
    measured.rowHeight = 0;
  }
  const bottom = position.y + height;
  const right = position.x + width;
  if (Number.isFinite(bottom) && bottom > measured.maxBottom) measured.maxBottom = bottom;
  if (Number.isFinite(right) && right > measured.maxRight) measured.maxRight = right;
  if (Number.isFinite(position.x) && position.x < measured.minLeft) measured.minLeft = position.x;
}

/**
 * A caller that keeps adding tables to the end of one list passes the same
 * `measured` each time, so that each table is measured only once.
 */
export function findEmptyPosition(
  entities: Entity[],
  candidate?: Pick<Entity, "width" | "height">,
  measured = createMeasuredTables(),
): { x: number; y: number } {
  const opts = DEFAULT_OPTIONS;
  if (entities.length === 0) return { x: opts.startX, y: opts.startY };

  while (measured.count < entities.length) measureTable(measured, entities[measured.count]);
  const { maxBottom, maxRight, minLeft } = measured;
  const preferred = {
    x: computeNextOffset(measured.colWidths, entities.length % opts.maxColumnsPerRow, opts.startX, opts.gapX),
    y: measured.rowTop,
  };
  const width =
    candidate?.width !== undefined && Number.isFinite(candidate.width) && candidate.width > 0
      ? candidate.width
      : 220;
  const height =
    candidate?.height !== undefined && Number.isFinite(candidate.height) && candidate.height > 0
      ? candidate.height
      : 40;
  const isFree = (position: { x: number; y: number }) => {
    // A plain loop, because the scan below calls this thousands of times. With a
    // callback, V8 at times did not inline it, and a merge took twice as long.
    for (const entity of entities) {
      if (
        entity.position.x < position.x + width && entity.position.x + entity.width > position.x &&
        entity.position.y < position.y + height && entity.position.y + entity.height > position.y
      ) return false;
    }
    return true;
  };

  if (Number.isFinite(preferred.x) && Number.isFinite(preferred.y)) {
    // The next place in a grid is never lower than the first row below it. Where
    // tables are arranged in another way, as by domain, it can be far below them all.
    if (preferred.y > maxBottom + opts.gapY) {
      return continueLastRow(entities, width, maxRight, isFree) ?? { x: minLeft, y: maxBottom + GAP_BELOW_DIAGRAM };
    }
    if (isFree(preferred)) return preferred;
  }
  if (!Number.isFinite(maxBottom)) {
    return { x: opts.startX, y: opts.startY };
  }

  const colStep = width + opts.gapX;
  const rowStep = height + opts.gapY;
  const rawRowLimit =
    Number.isFinite(rowStep) && rowStep > 0
      ? Math.ceil((maxBottom - opts.startY) / rowStep) + 2
      : 0;
  const rowLimit = Number.isFinite(rawRowLimit)
    ? Math.max(0, Math.min(MAX_SCAN_ROWS, rawRowLimit))
    : rawRowLimit > 0
      ? MAX_SCAN_ROWS
      : 0;
  for (let scanRow = 0; scanRow <= rowLimit; scanRow++) {
    const y = scanRow === 0 ? opts.startY : opts.startY + scanRow * rowStep;
    if (!Number.isFinite(y)) break;
    for (let scanCol = 0; scanCol < opts.maxColumnsPerRow; scanCol++) {
      const x = scanCol === 0 ? opts.startX : opts.startX + scanCol * colStep;
      if (!Number.isFinite(x)) break;
      const position = { x, y };
      if (isFree(position)) return position;
    }
  }
  const fallbackY = maxBottom + opts.gapY;
  return { x: opts.startX, y: Number.isFinite(fallbackY) ? fallbackY : opts.startY };
}

/**
 * The place to the right of the last table, if that table is in a row of its own
 * below all others and there is room up to the right edge of the diagram.
 */
function continueLastRow(
  entities: Entity[],
  width: number,
  maxRight: number,
  isFree: (position: { x: number; y: number }) => boolean,
): { x: number; y: number } | null {
  const last = entities[entities.length - 1];
  const { y } = last.position;
  const x = last.position.x + last.width + DEFAULT_OPTIONS.gapX;
  const isLastRow = entities.every((entity) => entity.position.y === y || entity.position.y + entity.height < y);
  return isLastRow && x + width <= maxRight && isFree({ x, y }) ? { x, y } : null;
}

function computeColumnWidths(entities: Entity[], maxColumnsPerRow: number): number[] {
  const columnCount = Math.min(maxColumnsPerRow, entities.length);
  const widths = Array.from({ length: columnCount }, () => 0);

  for (let index = 0; index < entities.length; index++) {
    const col = index % maxColumnsPerRow;
    widths[col] = Math.max(widths[col] ?? 0, entities[index].width);
  }

  return widths;
}

function computeRowHeights(entities: Entity[], maxColumnsPerRow: number): number[] {
  const rowCount = Math.ceil(entities.length / maxColumnsPerRow);
  const heights = Array.from({ length: rowCount }, () => 0);

  for (let index = 0; index < entities.length; index++) {
    const row = Math.floor(index / maxColumnsPerRow);
    heights[row] = Math.max(heights[row] ?? 0, entities[index].height);
  }

  return heights;
}

function computeOffsets(sizes: number[], start: number, gap: number): number[] {
  const offsets: number[] = [];
  let cursor = start;

  for (let i = 0; i < sizes.length; i++) {
    offsets.push(cursor);
    cursor += sizes[i] + gap;
  }

  return offsets;
}

function computeNextOffset(sizes: number[], index: number, start: number, gap: number): number {
  let cursor = start;

  for (let i = 0; i < index; i++) {
    cursor += (sizes[i] ?? 0) + gap;
  }

  return cursor;
}

// ---------------------------------------------------------------------------
// Auto-layout: Hierarchical (Sugiyama-style) layer assignment
// ---------------------------------------------------------------------------

interface AutoLayoutOptions {
  direction: "LR" | "TB"; // left-to-right or top-to-bottom
  layerGap: number;       // gap between layers
  nodeGap: number;        // gap between nodes within a layer
  padding: number;        // canvas padding
}

const AUTO_LAYOUT_DEFAULTS: AutoLayoutOptions = {
  direction: "TB",
  layerGap: 160,
  nodeGap: 80,
  padding: 80,
};

/**
 * Auto-layout entities based on their FK relationships.
 * Uses BFS layer assignment with parent entities on the left, children on the right.
 */
export function autoLayout(
  entities: Entity[],
  relations: Relation[],
  options?: Partial<AutoLayoutOptions>,
): Entity[] {
  if (entities.length === 0) return entities;
  const opts = { ...AUTO_LAYOUT_DEFAULTS, ...options };
  if (entities.length === 1) {
    return [{ ...entities[0], position: { x: opts.padding, y: opts.padding } }];
  }

  const entityMap = new Map(entities.map((e) => [e.id, e]));

  // 1) Build directed graph: target (master/PK) → source (child/FK)
  //    In Relation model: sourceEntity = FK side (child), targetEntity = PK side (master)
  const children = new Map<string, Set<string>>();   // masterId → childIds
  const parents = new Map<string, Set<string>>();     // childId → masterIds
  for (const e of entities) {
    children.set(e.id, new Set());
    parents.set(e.id, new Set());
  }
  for (const rel of relations) {
    if (!entityMap.has(rel.sourceEntityId) || !entityMap.has(rel.targetEntityId)) continue;
    if (rel.sourceEntityId === rel.targetEntityId) continue; // self-ref
    // targetEntity = master (PK), sourceEntity = child (FK)
    children.get(rel.targetEntityId)!.add(rel.sourceEntityId);
    parents.get(rel.sourceEntityId)!.add(rel.targetEntityId);
  }

  // 2) Break cycles using iterative DFS (remove back-edges stored as tuples so
  //    entity IDs containing "->" or arbitrary delimiters cannot corrupt edges)
  const visited = new Set<string>();
  const inStack = new Set<string>();
  const backEdges: Array<[string, string]> = [];

  for (const id of children.keys()) {
    if (visited.has(id)) continue;
    visited.add(id);
    inStack.add(id);
    const stack: Array<{ nodeId: string; iter: Iterator<string> }> = [
      { nodeId: id, iter: children.get(id)!.values() },
    ];
    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      const next = frame.iter.next();
      if (next.done) {
        inStack.delete(frame.nodeId);
        stack.pop();
        continue;
      }
      const child = next.value;
      if (inStack.has(child)) {
        backEdges.push([frame.nodeId, child]);
      } else if (!visited.has(child)) {
        visited.add(child);
        inStack.add(child);
        stack.push({ nodeId: child, iter: children.get(child)!.values() });
      }
    }
  }

  // Remove back-edges from the graph
  for (const [src, tgt] of backEdges) {
    children.get(src)?.delete(tgt);
    parents.get(tgt)?.delete(src);
  }

  // 3) Assign layers via O(V + E) Kahn topological sort (longest path from roots)
  const layers = new Map<string, number>();
  const inDegree = new Map<string, number>();
  const queue: string[] = [];

  for (const id of children.keys()) {
    const deg = parents.get(id)!.size;
    inDegree.set(id, deg);
    if (deg === 0) {
      layers.set(id, 0);
      queue.push(id);
    }
  }

  let head = 0;
  while (head < queue.length) {
    const nodeId = queue[head++];
    const layer = layers.get(nodeId) ?? 0;
    for (const childId of children.get(nodeId)!) {
      const nextLayer = layer + 1;
      const existing = layers.get(childId);
      if (existing === undefined || existing < nextLayer) {
        layers.set(childId, nextLayer);
      }
      const remaining = (inDegree.get(childId) ?? 0) - 1;
      inDegree.set(childId, remaining);
      if (remaining === 0) {
        queue.push(childId);
      }
    }
  }

  // Handle disconnected or defensive fallback nodes
  for (const e of entities) {
    if (!layers.has(e.id)) {
      layers.set(e.id, 0);
    }
  }

  // 4) Group entities by layer
  let maxLayer = 0;
  for (const layer of layers.values()) {
    if (layer > maxLayer) maxLayer = layer;
  }
  const layerGroups: string[][] = Array.from({ length: maxLayer + 1 }, () => []);
  for (const e of entities) {
    layerGroups[layers.get(e.id)!].push(e.id);
  }

  // 5) Order within layers: sort by median position of connected nodes in prev layer
  for (let l = 1; l <= maxLayer; l++) {
    const group = layerGroups[l];
    const prevGroup = layerGroups[l - 1];
    const prevOrder = new Map(prevGroup.map((id, idx) => [id, idx]));

    group.sort((a, b) => {
      const aParents = [...(parents.get(a) ?? [])].filter((p) => prevOrder.has(p));
      const bParents = [...(parents.get(b) ?? [])].filter((p) => prevOrder.has(p));
      const aMedian = aParents.length > 0 ? median(aParents.map((p) => prevOrder.get(p)!)) : 0;
      const bMedian = bParents.length > 0 ? median(bParents.map((p) => prevOrder.get(p)!)) : 0;
      return aMedian - bMedian;
    });
  }

  // 6) Calculate positions
  const positions = new Map<string, { x: number; y: number }>();

  if (opts.direction === "LR") {
    // Layer = X axis, node order = Y axis
    let layerX = opts.padding;
    for (let l = 0; l <= maxLayer; l++) {
      const group = layerGroups[l];
      let maxWidth = 0;
      let nodeY = opts.padding;
      for (const id of group) {
        const entity = entityMap.get(id)!;
        positions.set(id, { x: layerX, y: nodeY });
        nodeY += entity.height + opts.nodeGap;
        maxWidth = Math.max(maxWidth, entity.width);
      }
      layerX += maxWidth + opts.layerGap;
    }
  } else {
    // TB: Layer = Y axis, node order = X axis
    let layerY = opts.padding;
    for (let l = 0; l <= maxLayer; l++) {
      const group = layerGroups[l];
      let maxHeight = 0;
      let nodeX = opts.padding;
      for (const id of group) {
        const entity = entityMap.get(id)!;
        positions.set(id, { x: nodeX, y: layerY });
        nodeX += entity.width + opts.nodeGap;
        maxHeight = Math.max(maxHeight, entity.height);
      }
      layerY += maxHeight + opts.layerGap;
    }
  }

  // 7) Center layers vertically (LR) or horizontally (TB) for balanced look
  if (opts.direction === "LR") {
    const groupHeights = layerGroups.map((group) =>
      group.length === 0
        ? 0
        : group.reduce((sum, id) => sum + entityMap.get(id)!.height + opts.nodeGap, 0) - opts.nodeGap,
    );
    let maxGroupHeight = 0;
    for (const height of groupHeights) {
      if (height > maxGroupHeight) maxGroupHeight = height;
    }
    for (let l = 0; l <= maxLayer; l++) {
      const group = layerGroups[l];
      const offset = (maxGroupHeight - groupHeights[l]) / 2;
      for (const id of group) {
        const pos = positions.get(id)!;
        positions.set(id, { x: pos.x, y: pos.y + offset });
      }
    }
  } else {
    const groupWidths = layerGroups.map((group) =>
      group.length === 0
        ? 0
        : group.reduce((sum, id) => sum + entityMap.get(id)!.width + opts.nodeGap, 0) - opts.nodeGap,
    );
    let maxGroupWidth = 0;
    for (const width of groupWidths) {
      if (width > maxGroupWidth) maxGroupWidth = width;
    }
    for (let l = 0; l <= maxLayer; l++) {
      const group = layerGroups[l];
      const offset = (maxGroupWidth - groupWidths[l]) / 2;
      for (const id of group) {
        const pos = positions.get(id)!;
        positions.set(id, { x: pos.x + offset, y: pos.y });
      }
    }
  }

  // 8) Apply positions
  return entities.map((e) => {
    const pos = positions.get(e.id);
    return pos ? { ...e, position: pos } : e;
  });
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 !== 0 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}
