/**
 * Diagrams as a person draws them, and what the exporters make of them. If the
 * model or an exporter changes its form, change it here. The guards stay as they are.
 */
import { generateDBML } from "../../client/src/core/generator/dbml";
import { generateDDL } from "../../client/src/core/generator/ddl";
import { generateMermaid } from "../../client/src/core/generator/mermaid";
import { generateSelectTemplate } from "../../client/src/core/generator/select";
import { createColumn, createEntity, createRelation, createSchema } from "../../client/src/core/model/factory";
import { getPrimaryKeyColumns, setPrimaryKey } from "../../client/src/core/model/keys";
import { REFERENTIAL_ACTIONS, type Cardinality, type ReferentialAction, type Relation } from "../../client/src/core/model/types";
import type { Schema, SQLDialect } from "./sql";

export { REFERENTIAL_ACTIONS, type Cardinality, type ReferentialAction, type Schema, type SQLDialect };
export type RelationSource = Relation["source"];

/** A diagram without ids and places. */
export interface Drawing {
  tables: DrawnTable[];
  relations: DrawnRelation[];
}

export interface DrawnTable {
  name: string;
  /** The SQL that it came from had no quotes around the name, so that PostgreSQL ignores its capitals. */
  isUnquoted?: boolean;
  comment?: string;
  columns: DrawnColumn[];
  /** The columns of the primary key by their places in `columns`, in the order of the key. */
  key?: number[];
}

export interface DrawnColumn {
  name: string;
  isUnquoted?: boolean;
  type: string;
  isRequired?: boolean;
  isUnique?: boolean;
  /** The database numbers the rows. */
  isCounter?: boolean;
  defaultValue?: string;
  comment?: string;
}

/** An end is the place of a table, and the place of a column in it. */
export type End = [table: number, column: number];

export interface DrawnRelation {
  from: End;
  to: End;
  cardinality: Cardinality;
  source: RelationSource;
  name?: string;
  onDelete?: ReferentialAction;
  onUpdate?: ReferentialAction;
}

const unquoted = ({ name, isUnquoted }: { name: string; isUnquoted?: boolean }) => (isUnquoted ? { unquotedName: name } : {});

export function draw({ tables, relations }: Drawing): Schema {
  const children = new Set(relations.map(({ from, to, cardinality }) => String(cardinality === "1:N" ? to : from)));
  const entities = tables.map(({ columns, key = [], ...table }, place) => {
    const drawn = columns.map((column, index) => createColumn({
      ...column, ...unquoted(column), nullable: !column.isRequired, isAutoIncrement: column.isCounter, isForeignKey: children.has(`${place},${index}`),
    }));
    setPrimaryKey(drawn, key.map((index) => drawn[index]));
    return createEntity({ ...table, ...unquoted(table), columns: drawn });
  });
  return {
    ...createSchema({ name: "diagram" }),
    entities,
    relations: relations.map(({ from, to, ...relation }) => createRelation({
      ...relation,
      sourceEntityId: entities[from[0]].id, sourceColumnId: entities[from[0]].columns[from[1]].id,
      targetEntityId: entities[to[0]].id, targetColumnId: entities[to[0]].columns[to[1]].id,
    })),
  };
}

/** The other way round, for a diagram that an import made. */
export function read({ entities, relations }: Schema): Drawing {
  const find = (entityId: string, columnId: string): End => {
    const table = entities.findIndex(({ id }) => id === entityId);
    return [table, entities[table].columns.findIndex(({ id }) => id === columnId)];
  };
  return {
    tables: entities.map(({ name, unquotedName, comment, columns }) => ({
      name, isUnquoted: unquotedName === name, comment,
      columns: columns.map((column) => ({
        name: column.name, isUnquoted: column.unquotedName === column.name, type: column.type, isRequired: !column.nullable,
        isUnique: column.isUnique, isCounter: column.isAutoIncrement, defaultValue: column.defaultValue, comment: column.comment,
      })),
      key: getPrimaryKeyColumns(columns).map((column) => columns.indexOf(column)),
    })),
    relations: relations.map(({ cardinality, source, name, onDelete, onUpdate, ...ends }) => ({
      from: find(ends.sourceEntityId, ends.sourceColumnId), to: find(ends.targetEntityId, ends.targetColumnId),
      cardinality, source, name, onDelete, onUpdate,
    })),
  };
}

export interface Export {
  text: string;
  /** The columns whose default the app says it left out. */
  withoutDefault: { table: string; column: string }[];
}

export function writeSQL(schema: Schema, dialect: SQLDialect): Export {
  const left = new Set<unknown>();
  const text = generateDDL(schema, { dialect, onDefaultOmitted: (column) => left.add(column) });
  return {
    text,
    withoutDefault: schema.entities.flatMap((entity) => entity.columns.filter((column) => left.has(column))
      .map((column) => ({ table: entity.name, column: column.name }))),
  };
}

export const writeDBML = (schema: Schema): Export => ({ text: generateDBML(schema), withoutDefault: [] });
export const writeMermaid = (schema: Schema): Export => ({ text: generateMermaid(schema), withoutDefault: [] });

/** The query that the canvas copies for each table. */
export const writeSelects = (schema: Schema, dialect: SQLDialect): string[] =>
  schema.entities.map((entity) => generateSelectTemplate(entity, dialect));
