import type { Column, Entity, ERDSchema, Relation } from "./types";

/**
 * Direction and reachability over relations.
 *
 * The parent is the referenced table where a row is created (Upstream); the
 * child holds the foreign key and refers to it (Downstream). Data therefore
 * flows parent → child.
 */
export interface RelationFlow {
  parentEntityId: string;
  parentColumnId: string;
  childEntityId: string;
  childColumnId: string;
  /** Read from parent to child. */
  label: "1 : N" | "1 : 1" | "N : M";
}

type GraphSchema = Pick<ERDSchema, "entities" | "relations">;

/** Enough to walk from table to table, which does not look at the direction of a relation. */
export interface TableGraph {
  entities: readonly Pick<Entity, "id">[];
  relations: Relation[];
}

export interface RelationVisibility {
  showInferredRelations?: boolean;
}

/** Suggested by the app or an AI. A foreign key in the DDL confirms it. */
export function isSuggestion({ source }: Relation): boolean {
  return source === "ai" || source === "inferred";
}

export function isRelationVisible(relation: Relation, showInferredRelations: boolean): boolean {
  return showInferredRelations || !isSuggestion(relation);
}

/** The app made this relation from two equal column names, and nobody has drawn, edited or chosen it. */
export function isGuess({ source, cardinality, onDelete, onUpdate }: Relation): boolean {
  return source === "inferred" && cardinality === "N:1" && !onDelete && !onUpdate;
}

type RelationEnds = Pick<Relation, "sourceEntityId" | "sourceColumnId" | "targetEntityId" | "targetColumnId">;

/** The two columns that a relation joins, in either direction. An id can be any text, so it is quoted. */
export function getColumnPair({ sourceEntityId, sourceColumnId, targetEntityId, targetColumnId }: RelationEnds): string {
  return [JSON.stringify([sourceEntityId, sourceColumnId]), JSON.stringify([targetEntityId, targetColumnId])].sort().join();
}

/** The guesses that a confirmed relation between the same two columns has settled. */
export function findSettledGuesses(relations: readonly Relation[]): ReadonlySet<Relation> {
  const guesses = relations.filter(isGuess);
  if (guesses.length === 0) return new Set();
  const confirmed = new Set(relations.filter((relation) => !isGuess(relation)).map(getColumnPair));
  return new Set(guesses.filter((guess) => confirmed.has(getColumnPair(guess))));
}

export function dropSettledGuesses(relations: readonly Relation[]): Relation[] {
  const settled = findSettledGuesses(relations);
  return relations.filter((relation) => !settled.has(relation));
}

const tablesById = new WeakMap<readonly Entity[], ReadonlyMap<string, Entity>>();

/** Built once for every list of tables, since an edit makes a new list. */
export function getTablesById(entities: readonly Entity[]): ReadonlyMap<string, Entity> {
  let byId = tablesById.get(entities);
  if (!byId) {
    byId = new Map(entities.map((entity) => [entity.id, entity]));
    tablesById.set(entities, byId);
  }
  return byId;
}

export function getRelationFlow(
  relation: Relation,
  schema?: GraphSchema,
  columns?: ReadonlyMap<string, ReadonlyMap<string, Column>>,
): RelationFlow {
  const asSourceParent: Omit<RelationFlow, "label"> = {
    parentEntityId: relation.sourceEntityId,
    parentColumnId: relation.sourceColumnId,
    childEntityId: relation.targetEntityId,
    childColumnId: relation.targetColumnId,
  };
  const asTargetParent: Omit<RelationFlow, "label"> = {
    parentEntityId: relation.targetEntityId,
    parentColumnId: relation.targetColumnId,
    childEntityId: relation.sourceEntityId,
    childColumnId: relation.sourceColumnId,
  };

  switch (relation.cardinality) {
    case "1:N":
      return { ...asSourceParent, label: "1 : N" };
    case "N:1":
      return { ...asTargetParent, label: "1 : N" };
    case "N:M":
      return { ...asTargetParent, label: "N : M" };
    case "1:1": {
      // Every other relation stores the FK side as the source. One drawn by hand
      // can go either way, so look at which column is the FK. Without that mark,
      // the end that is a primary key is the one referred to.
      if (relation.source !== "manual") return { ...asTargetParent, label: "1 : 1" };
      const tables = !columns && schema ? getTablesById(schema.entities) : undefined;
      const column = (entityId: string, columnId: string) => columns
        ? columns.get(entityId)?.get(columnId)
        : tables?.get(entityId)?.columns.find((candidate) => candidate.id === columnId);
      const target = column(relation.targetEntityId, relation.targetColumnId);
      const source = column(relation.sourceEntityId, relation.sourceColumnId);
      const sourceIsParent = Boolean(target?.isForeignKey) !== Boolean(source?.isForeignKey)
        ? target?.isForeignKey
        : source?.isPrimaryKey && !target?.isPrimaryKey;
      return sourceIsParent
        ? { ...asSourceParent, label: "1 : 1" }
        : { ...asTargetParent, label: "1 : 1" };
    }
  }
}

export interface TableLink {
  relation: Relation;
  flow: RelationFlow;
  /** The table on the other end. Equal to the inspected table for a self reference. */
  entityId: string;
}

/** Tables this one refers to (upstream) and tables that refer to it (downstream). */
export function getTableLinks(
  schema: GraphSchema,
  entityId: string,
  { showInferredRelations = true }: RelationVisibility = {},
): { upstream: TableLink[]; downstream: TableLink[] } {
  const upstream: TableLink[] = [];
  const downstream: TableLink[] = [];
  for (const relation of schema.relations) {
    if (!isRelationVisible(relation, showInferredRelations)) continue;
    const flow = getRelationFlow(relation, schema);
    if (flow.childEntityId === entityId) {
      upstream.push({ relation, flow, entityId: flow.parentEntityId });
    } else if (flow.parentEntityId === entityId) {
      downstream.push({ relation, flow, entityId: flow.childEntityId });
    }
  }
  return { upstream, downstream };
}

export interface Subgraph {
  entityIds: Set<string>;
  relationIds: Set<string>;
}

function buildAdjacency(schema: TableGraph, showInferredRelations: boolean) {
  const adjacency = new Map<string, Array<{ relationId: string; otherId: string }>>();
  const entityIds = new Set(schema.entities.map((entity) => entity.id));
  const push = (from: string, relationId: string, otherId: string) => {
    const list = adjacency.get(from);
    if (list) list.push({ relationId, otherId });
    else adjacency.set(from, [{ relationId, otherId }]);
  };
  for (const relation of schema.relations) {
    if (!isRelationVisible(relation, showInferredRelations)) continue;
    if (!entityIds.has(relation.sourceEntityId) || !entityIds.has(relation.targetEntityId)) continue;
    push(relation.sourceEntityId, relation.id, relation.targetEntityId);
    if (relation.sourceEntityId !== relation.targetEntityId) {
      push(relation.targetEntityId, relation.id, relation.sourceEntityId);
    }
  }
  return adjacency;
}

/** Tables within `depth` hops of a table, and the relations walked to reach them. */
export function getNeighborhood(
  schema: TableGraph,
  entityId: string,
  depth: number,
  { showInferredRelations = true }: RelationVisibility = {},
): Subgraph {
  const adjacency = buildAdjacency(schema, showInferredRelations);
  const entityIds = new Set([entityId]);
  const relationIds = new Set<string>();
  let frontier = [entityId];
  for (let hop = 0; hop < depth && frontier.length > 0; hop++) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const { relationId, otherId } of adjacency.get(id) ?? []) {
        relationIds.add(relationId);
        if (!entityIds.has(otherId)) {
          entityIds.add(otherId);
          next.push(otherId);
        }
      }
    }
    frontier = next;
  }
  return { entityIds, relationIds };
}

export interface JoinPath extends Subgraph {
  /** Table ids in join order, both ends included. */
  order: string[];
}

/** Fewest-join path between two tables, ignoring relation direction. Null when unconnected. */
export function findJoinPath(
  schema: TableGraph,
  fromId: string,
  toId: string,
  { showInferredRelations = true }: RelationVisibility = {},
): JoinPath | null {
  const known = new Set(schema.entities.map((entity) => entity.id));
  if (!known.has(fromId) || !known.has(toId)) return null;
  if (fromId === toId) {
    return { order: [fromId], entityIds: new Set([fromId]), relationIds: new Set() };
  }
  const adjacency = buildAdjacency(schema, showInferredRelations);
  const cameFrom = new Map<string, { previousId: string; relationId: string }>();
  const visited = new Set([fromId]);
  const queue = [fromId];
  for (let head = 0; head < queue.length; head++) {
    const id = queue[head];
    if (id === toId) break;
    for (const { relationId, otherId } of adjacency.get(id) ?? []) {
      if (visited.has(otherId)) continue;
      visited.add(otherId);
      cameFrom.set(otherId, { previousId: id, relationId });
      queue.push(otherId);
    }
  }
  if (!cameFrom.has(toId)) return null;

  const order = [toId];
  const relationIds = new Set<string>();
  for (let id = toId; id !== fromId;) {
    const step = cameFrom.get(id)!;
    relationIds.add(step.relationId);
    order.push(step.previousId);
    id = step.previousId;
  }
  order.reverse();
  return { order, entityIds: new Set(order), relationIds };
}

/**
 * The table ids of every fewest-join path in join order, but at most `limit` of them.
 * The first one is what findJoinPath finds. Empty when unconnected.
 */
export function listJoinPaths(
  schema: TableGraph,
  fromId: string,
  toId: string,
  limit: number,
  { showInferredRelations = true }: RelationVisibility = {},
): string[][] {
  limit = Math.trunc(limit);
  if (!(limit > 0)) return [];
  const known = new Set(schema.entities.map((entity) => entity.id));
  if (!known.has(fromId) || !known.has(toId)) return [];
  const adjacency = buildAdjacency(schema, showInferredRelations);
  const stepsLeft = new Map([[toId, 0]]);
  for (const id of stepsLeft.keys()) {
    if (id === fromId) break;
    for (const { otherId } of adjacency.get(id) ?? []) {
      if (!stepsLeft.has(otherId)) stepsLeft.set(otherId, stepsLeft.get(id)! + 1);
    }
  }
  if (!stepsLeft.has(fromId)) return [];

  // Every start that is kept leads to the end, so the others can go at each step.
  interface Step { id: string; previous?: Step }
  let ends: Step[] = [{ id: fromId }];
  for (let left = stepsLeft.get(fromId)! - 1; left >= 0; left--) {
    const next: Step[] = [];
    for (const previous of ends) {
      const seen = new Set<string>();
      for (const { otherId: id } of adjacency.get(previous.id) ?? []) {
        if (stepsLeft.get(id) !== left || seen.has(id)) continue;
        seen.add(id);
        next.push({ id, previous });
        if (next.length === limit) break;
      }
      if (next.length === limit) break;
    }
    ends = next;
  }
  return ends.map((end) => {
    const order: string[] = [];
    for (let step: Step | undefined = end; step; step = step.previous) order.push(step.id);
    return order.reverse();
  });
}
