import { findSettledGuesses, getColumnPair, getRelationFlow, getTablesById, isGuess, isSuggestion } from "../model/graph";
import type { Column, Entity, ERDSchema, Relation } from "../model/types";

type Content = Pick<ERDSchema, "entities" | "relations">;

/** The size of a card follows from its content. */
const MEASURED: ReadonlySet<string> = new Set(["width", "height"]);
const PLACEMENT: ReadonlySet<string> = new Set(["width", "height", "position"]);

/** A renamed table or column still has its old `unquotedName`, for example. Opening the project leaves such values out. */
function withoutStaleValues(item: object): object {
  const { name, unquotedName = name, isPrimaryKey, primaryKeyPosition } = item as Partial<Column>;
  const hasOtherName = unquotedName !== name;
  const isOutOfKey = primaryKeyPosition !== undefined && !isPrimaryKey;
  if (!hasOtherName && !isOutOfKey) return item;
  return { ...item, ...(hasOtherName && { unquotedName: undefined }), ...(isOutOfKey && { primaryKeyPosition: undefined }) };
}

export function isEqual(a: unknown, b: unknown, ignored?: ReadonlySet<string>): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((item, index) => isEqual(item, b[index]));
  const [left, right] = [a, b].map(withoutStaleValues) as Record<string, unknown>[];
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
  const [before, after] = [base, mine].map(withoutStaleValues) as [T, T];
  const merged = { ...theirs };
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)]) as Set<keyof T>) {
    if (isEqual(after[key], before[key])) continue;
    if (after[key] === undefined) delete merged[key];
    else merged[key] = after[key];
  }
  return merged;
}

/** Which column refers to which follows from the ends and the cardinality together. */
function hasSameDirection(a: Relation, b: Relation): boolean {
  return a.cardinality === b.cardinality && a.sourceEntityId === b.sourceEntityId && a.sourceColumnId === b.sourceColumnId &&
    a.targetEntityId === b.targetEntityId && a.targetColumnId === b.targetColumnId;
}

/** Takes the direction from one side, because half of each could say what neither side meant. */
function mergeRelations(base: Relation, mine: Relation, theirs: Relation): Relation {
  const { sourceEntityId, sourceColumnId, targetEntityId, targetColumnId, cardinality } = hasSameDirection(base, mine) ? theirs : mine;
  return { ...mergeProperties(base, mine, theirs), sourceEntityId, sourceColumnId, targetEntityId, targetColumnId, cardinality };
}

function mergeItem<T extends object>(base: T, mine: T, theirs: T, merge: (base: T, mine: T, theirs: T) => T): T {
  // Mine first, because everything that is still the same object is not drawn again.
  if (isEqual(theirs, base, MEASURED)) return mine;
  if (isEqual(mine, base, MEASURED)) return theirs;
  return merge(base, mine, theirs);
}

function mergeEntities(base: Entity, mine: Entity, theirs: Entity): Entity {
  return { ...mergeProperties(base, mine, theirs), columns: mergeList(base.columns, mine.columns, theirs.columns, mergeProperties) };
}

/** `list`, but as the same object as `mine` if it holds the same items, so that they are not drawn again. */
function keepIfSame<T>(list: T[], mine: T[]): T[] {
  return list.length === mine.length && list.every((item, index) => item === mine[index]) ? mine : list;
}

function hasOrderOf(list: readonly { id: string }[], base: readonly { id: string }[]): boolean {
  const ids = new Set(list.map(({ id }) => id));
  const baseIds = new Set(base.map(({ id }) => id));
  const kept = list.filter(({ id }) => baseIds.has(id));
  return base.filter(({ id }) => ids.has(id)).every(({ id }, index) => kept[index].id === id);
}

/** For what both sides have and the base does not know: everything in it counts as added. */
function createEmptyBase<T extends { id: string }>(item: T): T {
  return { id: item.id, ...("columns" in item && { columns: [] }) } as unknown as T;
}

function mergeList<T extends { id: string }>(
  base: T[],
  mine: T[],
  theirs: T[],
  merge: (base: T, mine: T, theirs: T) => T,
): T[] {
  // Saves most of the time when a change goes into every step of a long history.
  if (theirs === base) return mine;
  const byId = (list: T[]) => new Map(list.map((item) => [item.id, item]));
  const [inBase, inMine, inTheirs] = [byId(base), byId(mine), byId(theirs)];
  const merged = new Map<string, T>();
  for (const [id, item] of inMine) {
    const before = inBase.get(id);
    const other = inTheirs.get(id);
    if (other) merged.set(id, mergeItem(before ?? createEmptyBase(other), item, other, merge));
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
    if (!item) continue;
    list.push(item);
    for (const next of following.get(id) ?? []) list.push(next);
  }
  return keepIfSame(list, mine);
}

/** Whether both columns that a relation joins are there. */
function createEndsCheck(entities: readonly Entity[]): (relation: Relation) => boolean {
  const tables = getTablesById(entities);
  const hasColumn = (tableId: string, columnId: string) => tables.get(tableId)?.columns.some(({ id }) => id === columnId) ?? false;
  return ({ sourceEntityId, sourceColumnId, targetEntityId, targetColumnId }) =>
    hasColumn(sourceEntityId, sourceColumnId) && hasColumn(targetEntityId, targetColumnId);
}

/** With the relations that a side lost only because it deleted their table or column, which the other side may keep. */
function withLostRelations({ entities, relations }: Content, base: Relation[]): Relation[] {
  const hasEnds = createEndsCheck(entities);
  const lost = base.filter((relation) => !hasEnds(relation));
  if (lost.length === 0) return relations;
  const kept = new Set(relations.map(({ id }) => id));
  return [...relations, ...lost.filter(({ id }) => !kept.has(id))];
}

type Sides = Record<"base" | "mine" | "theirs", Relation[]>;

/**
 * Where the two sides join the same columns with a relation of their own, theirs
 * stays, with what I set or changed in mine. Drawing a relation again makes a new
 * one, so its base is the relation that was there before. A suggestion never takes
 * anything from a relation that somebody has drawn.
 */
function joinRedrawn(relations: Relation[], { base, mine, theirs }: Sides): Relation[] {
  const listNew = (other: Relation[]) => {
    const known = new Set(other.map(({ id }) => id));
    return relations.filter((relation) => !known.has(relation.id) && !isGuess(relation));
  };
  const [onlyMine, onlyTheirs] = [listNew(theirs), listNew(mine)];
  if (onlyMine.length === 0 || onlyTheirs.length === 0) return relations;

  const byPair = new Map(onlyTheirs.map((relation) => [getColumnPair(relation), relation]));
  const replacements = new Map<Relation, Relation[]>();
  for (const drawn of onlyMine) {
    const pair = getColumnPair(drawn);
    const their = byPair.get(pair);
    if (!their) continue;
    replacements.set(drawn, []);
    const before = base.find(({ id }) => id === drawn.id) ?? base.find((relation) => getColumnPair(relation) === pair)
      ?? (isSuggestion(drawn) ? drawn : {} as Relation);
    // The direction of a 1:1 relation depends on its source too.
    const [lead, other] = hasSameDirection(before, drawn) ? [their, drawn] : [drawn, their];
    const { source } = isSuggestion(lead) ? other : lead;
    replacements.set(their, [{ ...mergeRelations(before, drawn, their), id: their.id, source }]);
  }
  return relations.flatMap((relation) => replacements.get(relation) ?? [relation]);
}

/**
 * Leaves out the guesses of one side that the other has settled. A side can hold a
 * guess next to the relation that settles it, from a file or an older version of
 * the app. That stays, or else a merge would change what nobody has changed.
 */
function dropNewlySettled(relations: Relation[], { mine, theirs }: Sides): Relation[] {
  const settled = findSettledGuesses(relations);
  if (settled.size === 0) return relations;
  const settledBefore = new Set([mine, theirs].flatMap((side) => [...findSettledGuesses(side)].map(({ id }) => id)));
  return relations.filter((relation) => !settled.has(relation) || settledBefore.has(relation.id));
}

/**
 * Brings together two versions of a project that were both made from `base`, such
 * as one with unsaved changes and one that somebody else saved in the meantime.
 *
 * Tables, columns and relations are followed by id, and every property of them on
 * its own. Where both sides changed the same property, `mine` wins. What one side
 * deleted is gone unless the other side changed it, so no work is lost without a
 * word. Where a table stands does not count as a change of it. Lists without a
 * change stay the same objects.
 */
export function mergeChanges(base: Content, mine: ERDSchema, theirs: Content): ERDSchema {
  const entities = mergeList(base.entities, mine.entities, theirs.entities, mergeEntities);
  const sides = { base: base.relations, mine: mine.relations, theirs: theirs.relations };
  const merged = mergeList(base.relations, withLostRelations(mine, base.relations), withLostRelations(theirs, base.relations), mergeRelations);
  const relations = dropNewlySettled(joinRedrawn(merged.filter(createEndsCheck(entities)), sides), sides);
  return { ...mine, entities, relations: keepIfSame(relations, mine.relations) };
}

/** Whether two versions hold the same values. The size of a card and the camera do not count. */
export function hasEqualValues(a: Content, b: Content): boolean {
  return a.entities.length === b.entities.length &&
    a.entities.every((entity, index) => isEqual(entity, b.entities[index], MEASURED)) &&
    isEqual(a.relations, b.relations);
}

export interface TableChanges {
  added: Entity[];
  changed: Entity[];
  removed: Entity[];
}

/** The tables that differ in more than their place. A relation belongs to its child table, like the foreign key. */
export function listTableChanges(before: Content, after: Content): TableChanges {
  const [oldTables, newTables] = [before, after].map(({ entities }) => new Map(entities.map((entity) => [entity.id, entity])));
  const oldRelations = new Map(before.relations.map((relation) => [relation.id, relation]));
  const newRelations = new Map(after.relations.map((relation) => [relation.id, relation]));
  const redrawn = new Set([before, after].flatMap((schema) => schema.relations
    .filter(({ id }) => !isEqual(oldRelations.get(id), newRelations.get(id)))
    .map((relation) => getRelationFlow(relation, schema).childEntityId)));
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
