import type {
  AlterDirective,
  Column,
  Entity,
  ERDSchema,
  ParseResult,
  ParsedForeignKey,
  Relation,
  UnreadKey,
} from "../model/types";
import { createRelation } from "../model/factory";
import { getRelationFlow } from "../model/graph";
import { MAX_COLUMNS_PER_ENTITY } from "../storage/index";
import { applyColumnChanges, getPrimaryKeyColumns, redefineColumn, replaceKeyColumn, setPrimaryKey } from "../model/keys";
import { isForeignKeyStated, normName } from "./diff";
import type { DiffOptions, UnclearForeignKey } from "./types";

export interface MaterializedAlters {
  incoming: ERDSchema;
  touchedEntityKeys: Set<string>;
  warnings: string[];
}

export interface PreparedSmartMergeInput extends MaterializedAlters {
  unresolvedForeignKeys: ParsedForeignKey[];
  /** What diffSchema has to know about the import. */
  diffOptions: DiffOptions;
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
    const missing = applyAlterIndexed(entity, getColIndex(entity), alter);
    if (missing.length > 0) {
      warnings.push(`ALTER TABLE ${alter.tableName}: no column ${missing.join(", ")} - skipped.`);
    }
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

  function findCurrentEntity(name: string): Entity | undefined {
    if (!currentByKey) {
      currentByKey = new Map<string, Entity>();
      for (const entity of current.entities) {
        const k = normName(entity.name);
        if (!currentByKey.has(k)) currentByKey.set(k, entity);
      }
    }
    return currentByKey.get(normName(name));
  }

  function ensureEntity(name: string): Entity | undefined {
    const key = normName(name);
    const existing = incomingByKey.get(key);
    if (existing) return existing;
    const fromCurrent = findCurrentEntity(name);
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

  const primaryKeyCache = new Map<Entity, Column[]>();
  function getPrimaryKey(entity: Entity): Column[] {
    const key = primaryKeyCache.get(entity) ?? getPrimaryKeyColumns(entity.columns);
    primaryKeyCache.set(entity, key);
    return key;
  }

  function isOtherTable(name: string, entityId: string | null | undefined): boolean {
    if (entityId === undefined) return false;
    const first = incomingByKey.get(normName(name));
    return first !== undefined && first.id !== entityId;
  }

  const seen = new Set<string>();
  for (const foreignKey of parsed.foreignKeys) {
    // Only the first of several tables with one name takes part in the merge. The
    // diff warns about the others, and their keys must not end up on the first.
    if (isOtherTable(foreignKey.sourceTable, foreignKey.sourceEntityId)) continue;
    if (isOtherTable(foreignKey.targetTable, foreignKey.targetEntityId)) {
      unresolvedForeignKeys.push(foreignKey);
      // The parser has already warned about a table that is not in the import.
      if (foreignKey.targetEntityId !== null) {
        warnings.push(`Line ${foreignKey.line}: FOREIGN KEY unresolved (another table is called ${foreignKey.targetTable} too).`);
      }
      continue;
    }
    const sourceEntity = ensureEntity(foreignKey.sourceTable);
    const targetEntity = ensureEntity(foreignKey.targetTable);
    const sourceColumn = findColumn(sourceEntity, foreignKey.sourceColumn);
    // Without a column the key refers to the primary key, here or on the canvas.
    const targetKey = targetEntity && foreignKey.targetColumn === undefined
      ? getPrimaryKey(targetEntity)
      : null;
    const targetColumn = targetKey
      ? (targetKey.length === 1 ? targetKey[0] : undefined)
      : findColumn(targetEntity, foreignKey.targetColumn ?? "");

    const missing: string[] = [];
    if (!sourceEntity) missing.push(`source table ${foreignKey.sourceTable}`);
    else if (!sourceColumn) {
      missing.push(`source column ${foreignKey.sourceTable}.${foreignKey.sourceColumn}`);
    }
    if (!targetEntity) missing.push(`target table ${foreignKey.targetTable}`);
    else if (targetKey && !targetColumn) {
      missing.push(`${foreignKey.targetTable} has no primary key of one column to refer to`);
    } else if (!targetColumn) {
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
      foreignKey.onDelete,
      foreignKey.onUpdate,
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
      unquotedName: foreignKey.unquotedName,
      onDelete: foreignKey.onDelete,
      onUpdate: foreignKey.onUpdate,
    }));
  }

  const diffOptions: DiffOptions = {
    mode: "partial",
    touchedEntityKeys: materialized.touchedEntityKeys,
    createdEntityKeys: new Set(parsed.schema.entities.map((entity) => normName(entity.name))),
    namedEntityKeys: new Set([...parsed.namedTables].map(normName)),
    unclearForeignKeys: findUnclearForeignKeys(),
  };

  keepUnreadKeys(parsed.unreadKeys);
  keepForeignKeyMarksOfRelations();

  function findUnclearForeignKeys(): Map<string, UnclearForeignKey[]> {
    const byTable = new Map<string, UnclearForeignKey[]>();
    const add = (tableName: string, unclear: UnclearForeignKey) => {
      const tableKey = normName(tableName);
      const ofTable = byTable.get(tableKey);
      if (ofTable) ofTable.push(unclear);
      else byTable.set(tableKey, [unclear]);
    };
    for (const { tableName, key, columnNames } of parsed.unreadKeys) {
      if (key === "foreign") add(tableName, { columnKeys: columnNames?.map(normName) });
    }
    for (const { sourceTable, sourceColumn, targetTable } of unresolvedForeignKeys) {
      add(sourceTable, { columnKeys: [normName(sourceColumn)], parentKey: normName(targetTable) });
    }
    return byTable;
  }

  /**
   * A key that the import holds in a form that was not understood is not a key
   * that it lacks, so the marks on the canvas stay.
   */
  function keepUnreadKeys(unreadKeys: UnreadKey[]): void {
    const keysByTable = new Map<string, UnreadKey[]>();
    for (const unread of unreadKeys) {
      const tableKey = normName(unread.tableName);
      const ofTable = keysByTable.get(tableKey);
      if (ofTable) ofTable.push(unread);
      else keysByTable.set(tableKey, [unread]);
    }
    for (const [tableKey, unread] of keysByTable) {
      const kinds = new Set(unread.filter(({ columnNames }) => !columnNames).map(({ key }) => key));
      const foreignColumns = new Set(unread.flatMap(({ columnNames }) => columnNames ?? []).map(normName));
      const onCanvas = findCurrentEntity(tableKey);
      const columns = new Map(incomingByKey.get(tableKey)?.columns.map((column) => [normName(column.name), column]));
      for (const currentColumn of onCanvas?.columns ?? []) {
        const columnKey = normName(currentColumn.name);
        const column = columns.get(columnKey);
        if (!column) continue;
        if (kinds.has("primary") && currentColumn.isPrimaryKey && !column.isPrimaryKey) {
          column.isPrimaryKey = true;
          column.nullable = false;
          if (currentColumn.primaryKeyPosition !== undefined) column.primaryKeyPosition = currentColumn.primaryKeyPosition;
        }
        if (kinds.has("unique") && currentColumn.isUnique) column.isUnique = true;
        if ((kinds.has("foreign") || foreignColumns.has(columnKey)) && currentColumn.isForeignKey) column.isForeignKey = true;
      }
    }
  }

  /** What an ALTER leaves of a canvas column has its id. Another canvas column can have its name by then. */
  function findImportedColumn(imported: Entity | undefined, table: Entity, column: Column): Column | undefined {
    const sameId = imported?.columns.find(({ id }) => id === column.id);
    if (sameId) return sameId;
    const sameName = findColumn(imported, column.name);
    return table.columns.some(({ id }) => id === sameName?.id) ? undefined : sameName;
  }

  /** The merge keeps relations that the import does not mention, so their columns keep the mark too. */
  function keepForeignKeyMarksOfRelations(): void {
    if (current.relations.length === 0 || incoming.entities.length === 0) return;
    const toEnds = (child: Entity, childColumn: Column, parent: Entity, parentColumn: Column) =>
      JSON.stringify([child.id, childColumn.id, parent.id, parentColumn.id]);
    const importedKeys = new Set(incoming.relations.map(({ sourceEntityId, sourceColumnId, targetEntityId, targetColumnId }) =>
      JSON.stringify([sourceEntityId, sourceColumnId, targetEntityId, targetColumnId])));
    const currentById = new Map(current.entities.map((entity) => [entity.id, entity]));
    for (const relation of current.relations) {
      const flow = getRelationFlow(relation, current);
      const child = currentById.get(flow.childEntityId);
      const childColumn = child?.columns.find((column) => column.id === flow.childColumnId);
      if (!child || !childColumn?.isForeignKey) continue;
      // An imported table stands for the first canvas table of its name.
      if (findCurrentEntity(child.name) !== child) continue;
      const parent = currentById.get(flow.parentEntityId);
      const parentColumn = parent?.columns.find((column) => column.id === flow.parentColumnId);
      const importedParent = parent && findCurrentEntity(parent.name) === parent
        ? incomingByKey.get(normName(parent.name))
        : undefined;
      const importedParentColumn = parent && parentColumn && findImportedColumn(importedParent, parent, parentColumn);
      if (importedParent && parentColumn && !importedParentColumn) continue;
      // The merge drops a foreign key that the import would have, and sets the mark of one that it has.
      if (relation.source === "ddl" && relation.cardinality !== "N:M" && parent && isForeignKeyStated(
        { childTable: normName(child.name), childColumn: normName(childColumn.name), parentTable: normName(parent.name) },
        diffOptions,
      )) continue;
      const importedChild = incomingByKey.get(normName(child.name));
      const column = findImportedColumn(importedChild, child, childColumn);
      if (!importedChild || !column) continue;
      // The merge turns a 1:1 relation of the app if the import has the key at the other end only.
      if (
        relation.source !== "ddl" && relation.cardinality === "1:1" && importedParent && importedParentColumn &&
        importedKeys.has(toEnds(importedParent, importedParentColumn, importedChild, column)) &&
        !importedKeys.has(toEnds(importedChild, column, importedParent, importedParentColumn))
      ) continue;
      column.isForeignKey = true;
    }
  }

  return {
    incoming,
    touchedEntityKeys: materialized.touchedEntityKeys,
    warnings,
    unresolvedForeignKeys,
    diffOptions,
  };
}

/** Applies one ALTER. Returns the columns that it names and the table does not have. */
function applyAlterIndexed(entity: Entity, idx: EntityColumnIndex, alter: AlterDirective): string[] {
  switch (alter.kind) {
    case "addColumn":
    case "modifyColumn":
      upsertColumnIndexed(entity, idx, alter.column);
      return [];
    case "dropColumn":
      removeColumnIndexed(idx, alter.columnName);
      return [];
    case "alterColumn": {
      const column = idx.byNormName.get(normName(alter.columnName));
      if (!column) return [alter.columnName];
      Object.assign(column, applyColumnChanges(column, alter.changes));
      return [];
    }
    case "addPrimaryKey": {
      const found = alter.columnNames
        .map((name) => idx.byNormName.get(normName(name)))
        .filter((column) => column !== undefined);
      // A wider table is refused later anyway, and many keys on it would take quadratic time.
      if (found.length > 0 && entity.columns.length <= MAX_COLUMNS_PER_ENTITY) setPrimaryKey(entity.columns, found);
      return alter.columnNames.filter((name) => !idx.byNormName.has(normName(name)));
    }
    case "renameColumn": {
      const fromKey = normName(alter.from);
      const existing = idx.byNormName.get(fromKey);
      if (existing) {
        const key = existing.isPrimaryKey && entity.columns.length <= MAX_COLUMNS_PER_ENTITY
          ? getPrimaryKeyColumns(entity.columns).filter((column) => !idx.removed.has(column))
          : [];
        upsertColumnIndexed(entity, idx, redefineColumn(existing, alter.column));
        const toKey = normName(alter.column.name);
        if (fromKey !== toKey) {
          removeColumnIndexed(idx, alter.from);
          replaceKeyColumn(entity.columns, key, existing, idx.byNormName.get(toKey));
        }
      } else {
        upsertColumnIndexed(entity, idx, alter.column);
      }
      return [];
    }
  }
}

function upsertColumnIndexed(entity: Entity, idx: EntityColumnIndex, column: Column): void {
  const colKey = normName(column.name);
  const existing = idx.byNormName.get(colKey);
  if (existing) {
    const existingIndex = idx.indexByCol.get(existing);
    const updated = redefineColumn(existing, column);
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
