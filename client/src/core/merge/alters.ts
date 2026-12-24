import type {
  AlterDirective,
  Column,
  Entity,
  ERDSchema,
  ParseResult,
  ParsedForeignKey,
  Relation,
} from "../model/types";
import { createRelation } from "../model/factory";
import { normName } from "./diff";

export interface MaterializedAlters {
  incoming: ERDSchema;
  touchedEntityKeys: Set<string>;
  warnings: string[];
}

export interface PreparedSmartMergeInput extends MaterializedAlters {
  unresolvedForeignKeys: ParsedForeignKey[];
}

interface EntityColumnIndex {
  byNormName: Map<string, Column>;
  duplicates: Map<string, Column[]>;
  indexByCol: Map<Column, number>;
  removed: Set<Column>;
}

function buildEntityColumnIndex(entity: Entity): EntityColumnIndex {
  const byNormName = new Map<string, Column>();
  const duplicates = new Map<string, Column[]>();
  const indexByCol = new Map<Column, number>();
  for (let i = 0; i < entity.columns.length; i++) {
    const col = entity.columns[i];
    indexByCol.set(col, i);
    const key = normName(col.name);
    if (!byNormName.has(key)) {
      byNormName.set(key, col);
    } else {
      let dups = duplicates.get(key);
      if (!dups) {
        dups = [];
        duplicates.set(key, dups);
      }
      dups.push(col);
    }
  }
  return { byNormName, duplicates, indexByCol, removed: new Set<Column>() };
}

export function materializeAltersToIncoming(
  current: ERDSchema,
  incoming: ERDSchema,
  alters: AlterDirective[],
): MaterializedAlters {
  const materialized: ERDSchema = {
    ...incoming,
    entities: incoming.entities.map(cloneEntity),
    relations: incoming.relations.map(cloneRelation),
  };
  const materializedByKey = new Map<string, Entity>();
  const touchedEntityKeys = new Set<string>();
  for (const entity of materialized.entities) {
    const key = normName(entity.name);
    touchedEntityKeys.add(key);
    if (!materializedByKey.has(key)) {
      materializedByKey.set(key, entity);
    }
  }
  let currentByKey: Map<string, Entity> | null = null;
  const colIndexByEntity = new Map<Entity, EntityColumnIndex>();
  const getColIndex = (entity: Entity): EntityColumnIndex => {
    let idx = colIndexByEntity.get(entity);
    if (!idx) {
      idx = buildEntityColumnIndex(entity);
      colIndexByEntity.set(entity, idx);
    }
    return idx;
  };
  const warnings: string[] = [];

  for (const alter of alters) {
    const tableKey = normName(alter.tableName);
    let entity = materializedByKey.get(tableKey);
    if (!entity) {
      if (!currentByKey) {
        currentByKey = new Map<string, Entity>();
        for (const candidate of current.entities) {
          const k = normName(candidate.name);
          if (!currentByKey.has(k)) currentByKey.set(k, candidate);
        }
      }
      const currentEntity = currentByKey.get(tableKey);
      if (!currentEntity) {
        warnings.push(`ALTER TABLE ${alter.tableName}: table not found in canvas or import - skipped.`);
        continue;
      }
      entity = cloneEntity(currentEntity);
      materialized.entities.push(entity);
      materializedByKey.set(tableKey, entity);
    }

    touchedEntityKeys.add(tableKey);
    applyAlterIndexed(entity, getColIndex(entity), alter);
  }

  for (const [entity, idx] of colIndexByEntity) {
    if (idx.removed.size > 0) {
      entity.columns = entity.columns.filter((col) => !idx.removed.has(col));
    }
  }

  return { incoming: materialized, touchedEntityKeys, warnings };
}

/**
 * Builds the partial-import schema used by Smart Merge. Parsed foreign keys
 * retain logical endpoint names, so references to tables that only exist on
 * the current canvas can be rebound without treating those context tables as
 * DDL changes.
 */
export function prepareSmartMergeInput(
  current: ERDSchema,
  parsed: ParseResult,
): PreparedSmartMergeInput {
  const materialized = materializeAltersToIncoming(
    current,
    parsed.schema,
    parsed.alters,
  );
  const incoming: ERDSchema = {
    ...materialized.incoming,
    entities: materialized.incoming.entities.map(cloneEntity),
    relations: materialized.incoming.relations
      .filter((relation) => relation.source !== "ddl")
      .map(cloneRelation),
  };
  const warnings = [...materialized.warnings];
  const unresolvedForeignKeys: ParsedForeignKey[] = [];

  const incomingByKey = new Map<string, Entity>();
  for (const entity of incoming.entities) {
    const key = normName(entity.name);
    if (!incomingByKey.has(key)) incomingByKey.set(key, entity);
  }
  let currentByKey: Map<string, Entity> | null = null;

  function ensureEntity(name: string): Entity | undefined {
    const key = normName(name);
    const existing = incomingByKey.get(key);
    if (existing) return existing;
    if (!currentByKey) {
      currentByKey = new Map<string, Entity>();
      for (const entity of current.entities) {
        const k = normName(entity.name);
        if (!currentByKey.has(k)) currentByKey.set(k, entity);
      }
    }
    const fromCurrent = currentByKey.get(key);
    if (!fromCurrent) return undefined;
    const cloned = cloneEntity(fromCurrent);
    incoming.entities.push(cloned);
    incomingByKey.set(key, cloned);
    return cloned;
  }

  const columnByNormNameCache = new Map<Entity, Map<string, Column>>();
  function findColumn(entity: Entity | undefined, columnName: string): Column | undefined {
    if (!entity) return undefined;
    let colMap = columnByNormNameCache.get(entity);
    if (!colMap) {
      colMap = new Map<string, Column>();
      for (const col of entity.columns) {
        const k = normName(col.name);
        if (!colMap.has(k)) colMap.set(k, col);
      }
      columnByNormNameCache.set(entity, colMap);
    }
    return colMap.get(normName(columnName));
  }

  const seen = new Set<string>();
  for (const foreignKey of parsed.foreignKeys) {
    const sourceEntity = ensureEntity(foreignKey.sourceTable);
    const targetEntity = ensureEntity(foreignKey.targetTable);
    const sourceColumn = findColumn(sourceEntity, foreignKey.sourceColumn);
    const targetColumn = findColumn(targetEntity, foreignKey.targetColumn);

    const missing: string[] = [];
    if (!sourceEntity) missing.push(`source table ${foreignKey.sourceTable}`);
    else if (!sourceColumn) {
      missing.push(`source column ${foreignKey.sourceTable}.${foreignKey.sourceColumn}`);
    }
    if (!targetEntity) missing.push(`target table ${foreignKey.targetTable}`);
    else if (!targetColumn) {
      missing.push(`target column ${foreignKey.targetTable}.${foreignKey.targetColumn}`);
    }
    if (missing.length > 0 || !sourceEntity || !sourceColumn || !targetEntity || !targetColumn) {
      unresolvedForeignKeys.push(foreignKey);
      warnings.push(`Line ${foreignKey.line}: FOREIGN KEY unresolved (${missing.join(", ")}).`);
      continue;
    }

    materialized.touchedEntityKeys.add(normName(foreignKey.sourceTable));
    sourceColumn.isForeignKey = true;
    const key = [
      normName(sourceEntity.name),
      normName(sourceColumn.name),
      normName(targetEntity.name),
      normName(targetColumn.name),
      foreignKey.cardinality,
    ].join("|");
    if (seen.has(key)) continue;
    seen.add(key);
    incoming.relations.push(createRelation({
      sourceEntityId: sourceEntity.id,
      sourceColumnId: sourceColumn.id,
      targetEntityId: targetEntity.id,
      targetColumnId: targetColumn.id,
      cardinality: foreignKey.cardinality,
      source: "ddl",
      name: foreignKey.name,
    }));
  }

  return {
    incoming,
    touchedEntityKeys: materialized.touchedEntityKeys,
    warnings,
    unresolvedForeignKeys,
  };
}

function applyAlterIndexed(entity: Entity, idx: EntityColumnIndex, alter: AlterDirective): void {
  if (alter.kind === "addColumn" || alter.kind === "modifyColumn") {
    upsertColumnIndexed(entity, idx, alter.column);
    return;
  }
  if (alter.kind === "dropColumn") {
    removeColumnIndexed(idx, alter.columnName);
    return;
  }

  const fromKey = normName(alter.from);
  const existing = idx.byNormName.get(fromKey);
  if (existing) {
    upsertColumnIndexed(entity, idx, { ...alter.column, id: existing.id });
    if (fromKey !== normName(alter.column.name)) {
      removeColumnIndexed(idx, alter.from);
    }
    return;
  }
  upsertColumnIndexed(entity, idx, alter.column);
}

function upsertColumnIndexed(entity: Entity, idx: EntityColumnIndex, column: Column): void {
  const colKey = normName(column.name);
  const existing = idx.byNormName.get(colKey);
  if (existing) {
    const existingIndex = idx.indexByCol.get(existing);
    const updated = { ...column, id: existing.id };
    if (existingIndex !== undefined) {
      entity.columns[existingIndex] = updated;
      idx.indexByCol.delete(existing);
      idx.indexByCol.set(updated, existingIndex);
    } else {
      const pos = entity.columns.length;
      entity.columns.push(updated);
      idx.indexByCol.set(updated, pos);
    }
    idx.byNormName.set(colKey, updated);
    return;
  }
  const cloned = cloneColumn(column);
  const pos = entity.columns.length;
  entity.columns.push(cloned);
  idx.indexByCol.set(cloned, pos);
  idx.byNormName.set(colKey, cloned);
}

function removeColumnIndexed(idx: EntityColumnIndex, columnName: string): void {
  const colKey = normName(columnName);
  const existing = idx.byNormName.get(colKey);
  if (!existing) return;
  idx.removed.add(existing);
  idx.indexByCol.delete(existing);
  idx.byNormName.delete(colKey);
  const dups = idx.duplicates.get(colKey);
  if (dups) {
    for (const dup of dups) {
      idx.removed.add(dup);
      idx.indexByCol.delete(dup);
    }
    idx.duplicates.delete(colKey);
  }
}

function cloneEntity(entity: Entity): Entity {
  return {
    ...entity,
    position: { ...entity.position },
    columns: entity.columns.map(cloneColumn),
  };
}

function cloneColumn(column: Column): Column {
  return { ...column };
}

function cloneRelation(relation: Relation): Relation {
  return { ...relation };
}
