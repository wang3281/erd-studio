import type { Column, Entity, ERDSchema, Relation, WrittenName } from "../model/types";
import { getRelationFlow } from "../model/graph";
import { createMeasuredTables, findEmptyPosition } from "../layout/index";
import { recalcEntityDimensions } from "../../canvas/measure";
import type { ApplyOptions, ColumnDiff, RelationDiff, SchemaDiff } from "./types";
import { DEFAULT_APPLY_OPTIONS } from "./types";
import { isSameComment, isSameName, isSuggestion, normName } from "./diff";

export interface ApplyResult {
  schema: ERDSchema;
  warnings: string[];
  /** Entity ids that were dropped from the merged schema (hard-removed). */
  removedEntityIds: string[];
  /** Relation ids that were dropped (e.g. dangling endpoint after column removal). */
  removedRelationIds: string[];
}

/**
 * Build a merged ERDSchema by applying a SchemaDiff against `current`, drawing
 * incoming column/entity content from `incoming`. Preserves user-edited
 * metadata: position, headerColor, comment (when not changed by DDL),
 * existing entity/column ids, and the relations made in the app.
 */
export function applyDiff(
  current: ERDSchema,
  incoming: ERDSchema,
  diff: SchemaDiff,
  options: Partial<ApplyOptions> = {},
): ApplyResult {
  const opts: ApplyOptions = { ...DEFAULT_APPLY_OPTIONS, ...options };
  const warnings: string[] = [...diff.warnings];
  const removedEntityIds: string[] = [];
  const removedRelationIds: string[] = [];

  // Quick lookups (first-wins consistent with diff.ts).
  const currentByKey = new Map<string, Entity>();
  const currentById = new Map<string, Entity>();
  for (const e of current.entities) {
    const k = normName(e.name);
    if (!currentByKey.has(k)) currentByKey.set(k, e);
    if (!currentById.has(e.id)) currentById.set(e.id, e);
  }
  const incomingById = new Map<string, Entity>();
  for (const e of incoming.entities) {
    if (!incomingById.has(e.id)) incomingById.set(e.id, e);
  }
  const removeEntityIdSet = new Set(opts.removeEntityIds ?? []);

  // Resulting entities, in stable order: keep current order first, then append
  // newly added entities (in the order they appear in incoming).
  // The diff matches tables by name, so any further canvas table with a name that
  // was already seen is not part of it and is carried over untouched.
  const ordered: Array<{ key: string; untouched?: Entity }> = [];
  const seen = new Set<string>();
  for (const e of current.entities) {
    const k = normName(e.name);
    if (removeEntityIdSet.has(e.id)) removedEntityIds.push(e.id);
    else ordered.push(seen.has(k) ? { key: k, untouched: e } : { key: k });
    seen.add(k);
  }
  for (const e of incoming.entities) {
    const k = normName(e.name);
    if (!seen.has(k)) {
      ordered.push({ key: k });
      seen.add(k);
    }
  }

  const diffByKey = new Map(diff.entities.map((d) => [d.key, d]));

  // Build merged entities.
  const merged: Entity[] = [];
  // Track positional context for findEmptyPosition: pass the running merged list.
  const measured = createMeasuredTables();
  for (const { key: k, untouched } of ordered) {
    if (untouched) {
      merged.push(untouched);
      continue;
    }
    const d = diffByKey.get(k);
    if (!d) {
      // Not named in a partial import.
      const cur = currentByKey.get(k);
      if (cur) merged.push(cur);
      continue;
    }
    switch (d.kind) {
      case "removed": {
        const cur = d.currentEntity;
        if (opts.markRemovedAsDeprecated) merged.push({ ...cur, status: "deprecated" });
        else removedEntityIds.push(cur.id);
        break;
      }
      case "added": {
        const inc = d.incomingEntity;
        const pos = findEmptyPosition(merged, inc, measured);
        const newEntity: Entity = {
          ...inc,
          position: pos,
          status: "new",
        };
        merged.push(recalcEntityDimensions(newEntity));
        break;
      }
      case "unchanged": {
        merged.push(d.currentEntity);
        break;
      }
      case "modified": {
        const cur = d.currentEntity;
        const inc = d.incomingEntity;
        const mergedColumns = mergeColumns(d.columns);
        const mergedEntity: Entity = {
          ...cur,
          ...mergeName(cur, inc),
          // Update comment from incoming when DDL provides one; otherwise preserve current.
          comment: isSameComment(cur.comment, inc.comment) ? cur.comment : inc.comment,
          columns: mergedColumns,
          status: "modified",
        };
        merged.push(recalcEntityDimensions(mergedEntity));
        break;
      }
    }
  }

  // ---- Relations ----
  // 1) Carry through every relation that the diff does not list, dropping any whose endpoint entity/column no longer exists.
  // 2) For the others, follow the diff: keep unchanged (preserve id), drop removed, add new (rebind ids by name).
  const mergedEntityById = new Map<string, Entity>();
  const mergedEntityByKey = new Map<string, Entity>();
  for (const e of merged) {
    if (!mergedEntityById.has(e.id)) mergedEntityById.set(e.id, e);
    const k = normName(e.name);
    if (!mergedEntityByKey.has(k)) mergedEntityByKey.set(k, e);
  }

  const columnByIdCache = new Map<Entity, Map<string, Column>>();
  function findColumnById(entity: Entity, columnId: string): Column | undefined {
    let byId = columnByIdCache.get(entity);
    if (!byId) {
      byId = new Map<string, Column>();
      for (const col of entity.columns) {
        if (!byId.has(col.id)) byId.set(col.id, col);
      }
      columnByIdCache.set(entity, byId);
    }
    return byId.get(columnId);
  }

  const mergedColumnByNormName = new Map<Entity, Map<string, Column>>();
  function findColumnByName(entityKey: string, columnKey: string): { entityId: string; columnId: string } | null {
    const e = mergedEntityByKey.get(entityKey);
    if (!e) return null;
    let byName = mergedColumnByNormName.get(e);
    if (!byName) {
      byName = new Map<string, Column>();
      for (const col of e.columns) {
        const k = normName(col.name);
        if (!byName.has(k)) byName.set(k, col);
      }
      mergedColumnByNormName.set(e, byName);
    }
    const c = byName.get(columnKey);
    if (!c) return null;
    return { entityId: e.id, columnId: c.id };
  }

  function endpointStillValid(entityId: string, columnId: string): boolean {
    const e = mergedEntityById.get(entityId);
    if (!e) return false;
    return findColumnById(e, columnId) !== undefined;
  }

  const mergedRelations: Relation[] = [];

  // Which end of a 1:1 relation drawn by hand holds the key depends on the marks
  // of both columns, and the import can change those.
  const isSourceChild = (relation: Relation, schema: ERDSchema) => {
    const { childEntityId, childColumnId } = getRelationFlow(relation, schema);
    return childEntityId === relation.sourceEntityId && childColumnId === relation.sourceColumnId;
  };
  const turn = (r: Relation): Relation => ({
    ...r,
    sourceEntityId: r.targetEntityId,
    sourceColumnId: r.targetColumnId,
    targetEntityId: r.sourceEntityId,
    targetColumnId: r.sourceColumnId,
  });

  /** The DDL has the last word on a relation that it has too. */
  function directLikeForeignKey(r: Relation, { currentRelation, incomingRelation, isReversed = false }: RelationDiff): Relation {
    if (r.cardinality !== "1:1" || !currentRelation || !incomingRelation) return r;
    const hasKeyAtSource = isSourceChild(currentRelation, current) !== isReversed;
    if (isSourceChild(r, mergedMarks) === hasKeyAtSource) return r;
    const fromChild = hasKeyAtSource ? r : turn(r);
    return isSourceChild(fromChild, mergedMarks) ? fromChild : { ...fromChild, source: "ddl" };
  }

  /** One that the DDL does not have keeps its direction, if its ends can say it. */
  function keepDirection(r: Relation): Relation {
    if (r.cardinality !== "1:1" || r.source !== "manual") return r;
    const wasSourceChild = isSourceChild(r, current);
    if (isSourceChild(r, mergedMarks) === wasSourceChild) return r;
    const turned = turn(r);
    return isSourceChild(turned, mergedMarks) === wasSourceChild ? r : turned;
  }

  const mergedMarks: ERDSchema = { ...current, entities: merged, relations: [] };
  const listed = new Set(diff.relations.map((rd) => rd.currentRelation));
  for (const r of current.relations) {
    if (listed.has(r)) continue;
    if (!endpointStillValid(r.sourceEntityId, r.sourceColumnId) || !endpointStillValid(r.targetEntityId, r.targetColumnId)) {
      removedRelationIds.push(r.id);
      continue;
    }
    mergedRelations.push(keepDirection(r));
  }

  for (const rd of diff.relations) {
    if ((rd.kind === "unchanged" || rd.kind === "modified") && rd.currentRelation) {
      // Re-validate endpoint after potential column name/casing changes.
      const r = rd.incomingRelation ? mergeRelation(rd.currentRelation, rd.incomingRelation) : { ...rd.currentRelation };
      if (removeEntityIdSet.has(r.sourceEntityId) || removeEntityIdSet.has(r.targetEntityId)) {
        removedRelationIds.push(r.id);
        continue;
      }
      if (
        endpointStillValid(r.sourceEntityId, r.sourceColumnId) &&
        endpointStillValid(r.targetEntityId, r.targetColumnId)
      ) {
        mergedRelations.push(directLikeForeignKey(r, rd));
        continue;
      }
      const cur = currentById.get(r.sourceEntityId);
      const tgt = currentById.get(r.targetEntityId);
      if (!cur || !tgt) {
        removedRelationIds.push(r.id);
        continue;
      }
      const sCol = findColumnById(cur, r.sourceColumnId);
      const tCol = findColumnById(tgt, r.targetColumnId);
      if (!sCol || !tCol) {
        removedRelationIds.push(r.id);
        continue;
      }
      const sLookup = findColumnByName(normName(cur.name), normName(sCol.name));
      const tLookup = findColumnByName(normName(tgt.name), normName(tCol.name));
      if (!sLookup || !tLookup) {
        removedRelationIds.push(r.id);
        continue;
      }
      mergedRelations.push(directLikeForeignKey({
        ...r,
        sourceEntityId: sLookup.entityId,
        sourceColumnId: sLookup.columnId,
        targetEntityId: tLookup.entityId,
        targetColumnId: tLookup.columnId,
      }, rd));
      continue;
    }

    if (rd.kind === "removed" && rd.currentRelation) {
      removedRelationIds.push(rd.currentRelation.id);
      continue;
    }

    if (rd.kind === "added" && rd.incomingRelation) {
      const r = rd.incomingRelation;
      // Resolve incoming endpoint names against merged schema by name.
      const srcEntity = incomingById.get(r.sourceEntityId);
      const tgtEntity = incomingById.get(r.targetEntityId);
      if (!srcEntity || !tgtEntity) {
        warnings.push(`DDL relation dropped: endpoint entity not found in incoming schema.`);
        continue;
      }
      const srcCol = findColumnById(srcEntity, r.sourceColumnId);
      const tgtCol = findColumnById(tgtEntity, r.targetColumnId);
      if (!srcCol || !tgtCol) {
        warnings.push(`DDL relation dropped: endpoint column not found in incoming schema.`);
        continue;
      }
      const sLookup = findColumnByName(normName(srcEntity.name), normName(srcCol.name));
      const tLookup = findColumnByName(normName(tgtEntity.name), normName(tgtCol.name));
      if (!sLookup || !tLookup) {
        warnings.push(`DDL relation dropped: ${srcEntity.name}.${srcCol.name} -> ${tgtEntity.name}.${tgtCol.name} (endpoint missing on canvas).`);
        continue;
      }
      mergedRelations.push({
        ...r,
        sourceEntityId: sLookup.entityId,
        sourceColumnId: sLookup.columnId,
        targetEntityId: tLookup.entityId,
        targetColumnId: tLookup.columnId,
        source: "ddl",
      });
    }
  }

  const mergedSchema: ERDSchema = {
    ...current,
    entities: merged,
    relations: mergedRelations,
  };

  return { schema: mergedSchema, warnings, removedEntityIds, removedRelationIds };
}

/**
 * The same foreign key on both sides. The cardinality comes from the app, since
 * the DDL has none.
 */
function mergeRelation(cur: Relation, inc: Relation): Relation {
  const r: Relation = { ...cur };
  const { name, unquotedName, onDelete, onUpdate } = inc;
  if (name !== undefined && name !== r.name) {
    r.name = name;
    if (unquotedName) r.unquotedName = unquotedName;
    else delete r.unquotedName;
  }
  if (onDelete) r.onDelete = onDelete;
  else delete r.onDelete;
  if (onUpdate) r.onUpdate = onUpdate;
  else delete r.onUpdate;
  if (isSuggestion(r)) r.source = "ddl";
  return r;
}

/**
 * The import decides how a name is written. A name that stays the same also
 * keeps its quotes, or the names of one table would differ in that after an
 * import that changes only some columns.
 */
function mergeName(cur: WrittenName, inc: WrittenName): WrittenName {
  const { name, unquotedName } = isSameName(cur, inc) ? cur : inc;
  return { name, unquotedName };
}

/**
 * Merge columns inside a single entity:
 *  - unchanged → keep current Column (id preserved).
 *  - modified → start from current (id preserved), override mutable fields from incoming.
 *  - added → keep incoming Column. Its id is new, or that of the canvas column it renames.
 *  - removed → drop from output.
 *
 * The diffs list the incoming columns in their order, so DDL-driven re-ordering takes effect.
 */
function mergeColumns(colDiffs: ColumnDiff[]): Column[] {
  const out: Column[] = [];
  for (const { kind, current: cur, incoming: inc } of colDiffs) {
    if (!inc) continue;
    if (!cur) {
      out.push(inc);
    } else if (kind === "unchanged") {
      // The places in the key belong together, so all of them come from the import.
      out.push(cur.primaryKeyPosition === inc.primaryKeyPosition ? cur : { ...cur, primaryKeyPosition: inc.primaryKeyPosition });
    } else {
      out.push({
        ...cur,
        ...mergeName(cur, inc),
        type: inc.type,
        nullable: inc.nullable,
        isPrimaryKey: inc.isPrimaryKey,
        primaryKeyPosition: inc.primaryKeyPosition,
        isForeignKey: inc.isForeignKey,
        isUnique: inc.isUnique,
        isAutoIncrement: inc.isAutoIncrement,
        defaultValue: inc.defaultValue,
        comment: isSameComment(cur.comment, inc.comment) ? cur.comment : inc.comment,
      });
    }
  }
  return out;
}
