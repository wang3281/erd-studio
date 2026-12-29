import { dropSettledGuesses, getColumnPair, isGuess } from "../model/graph";
import type { Column, Entity, ERDSchema, Relation } from "../model/types";

/**
 * Brings together two versions of a project that were both made from `base`, such
 * as one with unsaved changes and one that somebody else saved in the meantime.
 *
 * Tables, columns and relations are followed by id, and every property of them on
 * its own. Where both sides changed the same property, `mine` wins. What one side
 * deleted is gone unless the other side changed it, so no work is lost without a
 * word. Where a table stands does not count as a change of it.
 */
type Content = Pick<ERDSchema, "entities" | "relations">;

/** The size of a card follows from its content. */
const MEASURED: ReadonlySet<string> = new Set(["width", "height"]);
const PLACEMENT: ReadonlySet<string> = new Set(["width", "height", "position"]);

function isEqual(a: unknown, b: unknown, ignored?: ReadonlySet<string>): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((item, index) => isEqual(item, b[index]));
  const [left, right] = [a, b] as Record<string, unknown>[];
  for (const key in left) {
    if (!ignored?.has(key) && !isEqual(left[key], right[key])) return false;
  }
  // Properties without a value are not in the JSON that the server sends.
  for (const key in right) {
    if (!ignored?.has(key) && right[key] !== undefined && left[key] === undefined) return false;
  }
  return true;
}

function mergeProperties<T extends object>(base: T, mine: T, theirs: T): T {
  const merged = { ...theirs };
  for (const key of new Set([...Object.keys(base), ...Object.keys(mine)]) as Set<keyof T>) {
    if (isEqual(mine[key], base[key])) continue;
    if (mine[key] === undefined) delete merged[key];
    else merged[key] = mine[key];
  }
  return merged;
}

function mergeItem<T extends object>(base: T, mine: T, theirs: T, merge: (base: T, mine: T, theirs: T) => T): T {
  // Mine first, because everything that is still the same object is not drawn again.
  if (isEqual(theirs, base, MEASURED)) return mine;
  if (isEqual(mine, base, MEASURED)) return theirs;
  return merge(base, mine, theirs);
}

function mergeColumns(base: Column[], mine: Column[], theirs: Column[]): Column[] {
  return mergeList(base, mine, theirs, mergeProperties);
}

function mergeEntities(base: Entity, mine: Entity, theirs: Entity): Entity {
  return { ...mergeProperties(base, mine, theirs), columns: mergeColumns(base.columns, mine.columns, theirs.columns) };
}

function hasOrderOf(list: readonly { id: string }[], base: readonly { id: string }[]): boolean {
  const ids = new Set(list.map(({ id }) => id));
  const baseIds = new Set(base.map(({ id }) => id));
  const kept = list.filter(({ id }) => baseIds.has(id));
  return base.filter(({ id }) => ids.has(id)).every(({ id }, index) => kept[index].id === id);
}

function mergeList<T extends { id: string }>(
  base: T[],
  mine: T[],
  theirs: T[],
  merge: (base: T, mine: T, theirs: T) => T,
): T[] {
  const byId = (list: T[]) => new Map(list.map((item) => [item.id, item]));
  const [inBase, inMine, inTheirs] = [byId(base), byId(mine), byId(theirs)];
  const merged = new Map<string, T>();
  for (const [id, item] of inMine) {
    const before = inBase.get(id);
    const other = inTheirs.get(id);
    if (other) merged.set(id, mergeItem(before ?? other, item, other, merge));
    else if (!before || !isEqual(item, before, PLACEMENT)) merged.set(id, item);
  }
  for (const [id, item] of inTheirs) {
    const before = inBase.get(id);
    if (!inMine.has(id) && (!before || !isEqual(item, before, PLACEMENT))) merged.set(id, item);
  }

  // One side decides the order. What only the other side has follows the item that it follows there.
  const [lead, other] = hasOrderOf(theirs, base) ? [mine, theirs] : [theirs, mine];
  const inLead = new Set(lead.map(({ id }) => id));
  let run: T[] = [];
  const following = new Map<string | null, T[]>([[null, run]]);
  for (const { id } of other) {
    const item = merged.get(id);
    if (!item) continue;
    if (inLead.has(id)) following.set(id, run = []);
    else run.push(item);
  }
  const list = [...following.get(null)!];
  for (const { id } of lead) {
    const item = merged.get(id);
    if (item) list.push(item, ...(following.get(id) ?? []));
  }
  return list.length === mine.length && list.every((item, index) => item === mine[index]) ? mine : list;
}

/** Leaves out the relations whose ends are gone, and mine where both sides drew the same one. */
function cleanRelations(relations: Relation[], entities: Entity[], base: Relation[], theirs: Relation[]): Relation[] {
  const columns = new Map(entities.map((entity) => [entity.id, new Set(entity.columns.map(({ id }) => id))]));
  const known = new Set([...base, ...theirs].map(({ id }) => id));
  const drawnByThem = new Set(theirs.filter((relation) => !isGuess(relation)).map(getColumnPair));
  const kept = dropSettledGuesses(relations.filter((relation) =>
    columns.get(relation.sourceEntityId)?.has(relation.sourceColumnId) &&
    columns.get(relation.targetEntityId)?.has(relation.targetColumnId) &&
    (known.has(relation.id) || !drawnByThem.has(getColumnPair(relation)))));
  return kept.length === relations.length ? relations : kept;
}

/** `mine` with the changes that lead from `base` to `theirs`. Lists without a change stay the same objects. */
export function mergeChanges(base: Content, mine: ERDSchema, theirs: Content): ERDSchema {
  const entities = mergeList(base.entities, mine.entities, theirs.entities, mergeEntities);
  const relations = cleanRelations(
    mergeList(base.relations, mine.relations, theirs.relations, mergeProperties),
    entities,
    base.relations,
    theirs.relations,
  );
  return { ...mine, entities, relations };
}

export function hasSameContent(a: Content, b: Content): boolean {
  return a.entities.length === b.entities.length &&
    a.entities.every((entity, index) => isEqual(entity, b.entities[index], MEASURED)) &&
    isEqual(a.relations, b.relations);
}

export interface TableChanges {
  added: Entity[];
  changed: Entity[];
  removed: Entity[];
}

/** The tables that differ in more than their place. A relation belongs to the table where it starts. */
export function listTableChanges(before: Content, after: Content): TableChanges {
  const [oldTables, newTables] = [before, after].map(({ entities }) => new Map(entities.map((entity) => [entity.id, entity])));
  const oldRelations = new Map(before.relations.map((relation) => [relation.id, relation]));
  const newRelations = new Map(after.relations.map((relation) => [relation.id, relation]));
  const redrawn = new Set([...before.relations, ...after.relations]
    .filter(({ id }) => !isEqual(oldRelations.get(id), newRelations.get(id)))
    .map(({ sourceEntityId }) => sourceEntityId));
  return {
    added: after.entities.filter(({ id }) => !oldTables.has(id)),
    changed: after.entities.filter((entity) => {
      const old = oldTables.get(entity.id);
      return old && (redrawn.has(entity.id) || !isEqual(old, entity, PLACEMENT));
    }),
    removed: before.entities.filter(({ id }) => !newTables.has(id)),
  };
}

export function hasTableChanges({ added, changed, removed }: TableChanges): boolean {
  return added.length + changed.length + removed.length > 0;
}
