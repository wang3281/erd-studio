import { isSuggestion } from "../../client/src/core/merge/diff";
import { isEqual, mergeChanges } from "../../client/src/core/merge/threeWay";
import { getColumnPair } from "../../client/src/core/model/graph";
import type { Entity, ERDSchema } from "../../client/src/core/model/types";
import type { SavedChange } from "./api";

// An id can be any text, so it is quoted.
const toTableKey = (id: string) => JSON.stringify(["table", id]);
const toColumnKey = (tableId: string, id: string) => JSON.stringify(["column", tableId, id]);
const toRelationKey = (id: string) => JSON.stringify(["relation", id]);

const listKeys = ({ entities, relations }: ERDSchema) => new Set([
  ...entities.flatMap(({ id, columns }) => [toTableKey(id), ...columns.map((column) => toColumnKey(id, column.id))]),
  ...relations.map(({ id }) => toRelationKey(id)),
]);

const pickParts = (entities: readonly Entity[], isWanted: (key: string) => boolean) => entities
  .filter(({ id }) => isWanted(toTableKey(id)))
  .map((entity) => ({ ...entity, columns: entity.columns.filter(({ id }) => isWanted(toColumnKey(entity.id, id))) }));

/**
 * The project without a change. What others did since then stays: what they changed
 * or deleted, the relations that they drew, and what these relations join.
 */
export function takeBack({ before, after }: SavedChange, current: ERDSchema): ERDSchema {
  const [keysBefore, keysAfter, currentKeys] = [before, after, current].map(listKeys);
  const isDeletedSince = (key: string) => keysAfter.has(key) && !currentKeys.has(key);

  const known = new Map(after.relations.map((relation) => [relation.id, relation]));
  const drawnSince = current.relations.filter((relation) => !isEqual(relation, known.get(relation.id)));
  const joinedSince = new Set(drawnSince.filter((relation) => !isSuggestion(relation)).map(getColumnPair));
  const usedSince = new Set(drawnSince.flatMap(({ sourceEntityId, sourceColumnId, targetEntityId, targetColumnId }) => [
    toTableKey(sourceEntityId), toColumnKey(sourceEntityId, sourceColumnId), toTableKey(targetEntityId), toColumnKey(targetEntityId, targetColumnId),
  ]));

  // What the change added and others use now counts as added by them.
  const base = { ...after, entities: pickParts(after.entities, (key) => keysBefore.has(key) || !usedSince.has(key)) };
  return mergeChanges(base, current, {
    entities: pickParts(before.entities, (key) => !isDeletedSince(key)),
    relations: before.relations.filter((relation) => {
      const key = toRelationKey(relation.id);
      return keysAfter.has(key) ? currentKeys.has(key) : !joinedSince.has(getColumnPair(relation));
    }),
  });
}
