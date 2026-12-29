import type { Column, Entity, Relation } from "../model/types";

export type ColumnField =
  | "type"
  | "nullable"
  | "isPrimaryKey"
  | "isForeignKey"
  | "isUnique"
  | "isAutoIncrement"
  | "defaultValue"
  | "comment";

export type EntityField = "comment";

export type DiffKind = "added" | "removed" | "modified" | "unchanged";

export interface ColumnDiff {
  kind: DiffKind;
  current?: Column;
  incoming?: Column;
  changedFields?: ColumnField[];
}

interface EntityDiffBase {
  /** Lowercased name used as match key. */
  key: string;
  /** Display name (incoming wins when present, falls back to current). */
  displayName: string;
  columns: ColumnDiff[];
}

export interface AddedEntityDiff extends EntityDiffBase {
  kind: "added";
  incomingEntity: Entity;
  currentEntity?: never;
  changedFields?: never;
}

export interface RemovedEntityDiff extends EntityDiffBase {
  kind: "removed";
  currentEntity: Entity;
  incomingEntity?: never;
  changedFields?: never;
}

export interface ModifiedEntityDiff extends EntityDiffBase {
  kind: "modified";
  currentEntity: Entity;
  incomingEntity: Entity;
  changedFields?: EntityField[];
}

export interface UnchangedEntityDiff extends EntityDiffBase {
  kind: "unchanged";
  currentEntity: Entity;
  incomingEntity: Entity;
  changedFields?: never;
}

export type EntityDiff =
  | AddedEntityDiff
  | RemovedEntityDiff
  | ModifiedEntityDiff
  | UnchangedEntityDiff;


/**
 * "modified" is the same foreign key with another ON DELETE or ON UPDATE, a
 * suggested relation that the DDL confirms, or a 1:1 relation that gets turned.
 */
export type RelationDiffKind = "added" | "removed" | "modified" | "unchanged";

export interface RelationDiff {
  kind: RelationDiffKind;
  /** The ends as text, unique among the relations of one kind. */
  key: string;
  /** From the DDL, or a relation made in the app that the DDL has too. */
  currentRelation?: Relation;
  incomingRelation?: Relation;
  /** Set when currentRelation is 1:1, was made in the app, and the DDL has the foreign key at the other end. */
  isReversed?: boolean;
}

export interface SchemaDiff {
  mode: "full" | "partial";
  entities: EntityDiff[];
  /** Canvas tables that an import with CREATE TABLE never names. They stay, unless the user deletes them. */
  leftOut: Entity[];
  relations: RelationDiff[];
  warnings: string[];
  stats: {
    entitiesAdded: number;
    entitiesModified: number;
    entitiesRemoved: number;
    entitiesUnchanged: number;
    relationsAdded: number;
    relationsModified: number;
    relationsRemoved: number;
    relationsUnchanged: number;
  };
}

/** A foreign key that the import has and the merge cannot use. */
export interface UnclearForeignKey {
  /** The columns that hold it. Absent if they could not be read. */
  columnKeys?: string[];
  /** The table that it refers to, if that is known. */
  parentKey?: string;
}

/** The table names in here are the result of normName. */
export interface DiffOptions {
  mode?: "full" | "partial";
  touchedEntityKeys?: Set<string>;
  /** Tables that the import creates, so that it names all their columns and keys. */
  createdEntityKeys?: ReadonlySet<string>;
  /** Tables that the import names in any way, so that they still exist. */
  namedEntityKeys?: ReadonlySet<string>;
  /** By the table that holds them. */
  unclearForeignKeys?: ReadonlyMap<string, UnclearForeignKey[]>;
}

export interface ApplyOptions {
  /** When true, removed entities are kept and marked status="deprecated". Default true. */
  markRemovedAsDeprecated: boolean;
  /** Entity ids the user explicitly opted to delete, from `leftOut` or removed ones (overrides deprecated marking). */
  removeEntityIds?: string[];
}

export const DEFAULT_APPLY_OPTIONS: ApplyOptions = {
  markRemovedAsDeprecated: true,
  removeEntityIds: [],
};
