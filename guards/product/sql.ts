/**
 * Only the files of this folder know how ERD Studio is built. If a function
 * moves or changes its form, change it here. The guards stay as they are.
 */
import { recalcEntityDimensions } from "../../client/src/canvas/measure";
import { generateDBML } from "../../client/src/core/generator/dbml";
import { generateDDL } from "../../client/src/core/generator/ddl";
import { generateMermaid } from "../../client/src/core/generator/mermaid";
import { layoutByDomain } from "../../client/src/core/layout/domain";
import { applyDiff, diffSchema, isAllUnchanged, prepareSmartMergeInput } from "../../client/src/core/merge";
import { getPrimaryKeyColumns } from "../../client/src/core/model/keys";
import type { ERDSchema, WrittenName } from "../../client/src/core/model/types";
import { parseDDL } from "../../client/src/core/parser";
import { MAX_IMPORT_FILE_BYTES } from "../../client/src/core/storage";
import type { Fact } from "../lib/judges";

export type SQLDialect = "postgresql" | "mysql";
export type Schema = ERDSchema;

export interface Import {
  schema: Schema;
  /** What the dialog says about lines of the text, errors first. */
  messages: { line: number; text: string }[];
  /** What it says about the text as a whole. */
  notes: string[];
  /** Errors keep the import button locked. */
  isBlocked: boolean;
}

/** The largest text that the import dialog takes. */
export const LARGEST_IMPORT = MAX_IMPORT_FILE_BYTES;

/** What Import DDL reads in a script. */
export function readSQL(sql: string): Import {
  const { schema, foreignKeys, errors, warnings } = parseDDL(sql);
  return {
    schema,
    notes: foreignKeys.length > schema.relations.filter(({ source }) => source === "ddl").length ? ["not every foreign key has its table here"] : [],
    messages: [...errors, ...warnings].map(({ line, message }) => ({ line, text: message })),
    isBlocked: errors.length > 0,
  };
}

/** Import DDL with "Replace". */
export function importSQL(sql: string): Import {
  const { schema, ...rest } = readSQL(sql);
  return { ...rest, schema: { ...schema, entities: layoutByDomain(schema.entities.map(recalcEntityDimensions), schema.relations) } };
}

/** Import DDL with "Smart Merge", and Apply without a change to the preview. */
export function mergeSQL(current: Schema, sql: string) {
  const parsed = parseDDL(sql);
  const incoming = { ...parsed.schema, entities: parsed.schema.entities.map(recalcEntityDimensions) };
  const prepared = prepareSmartMergeInput(current, { ...parsed, schema: incoming });
  const diff = diffSchema(current, prepared.incoming, prepared.diffOptions);
  const applied = applyDiff(current, prepared.incoming, diff);
  return {
    schema: applied.schema,
    diff,
    /** Tables of the diagram that the dialog offers to delete, because the script does not name them. */
    leftOut: diff.leftOut.map(({ name }) => name),
    saysUnchanged: isAllUnchanged(diff),
    messages: [...parsed.errors, ...parsed.warnings].map(({ line, message }) => ({ line, text: message })),
    notes: [...prepared.warnings, ...diff.warnings, ...applied.warnings],
    isBlocked: parsed.errors.length > 0,
  };
}

/** What a diagram holds, in the words of the judges, so that the two can be compared without an export. */
export function describeSchema({ entities, relations }: Schema): Fact[] {
  // As PostgreSQL stores it.
  const stored = ({ name, unquotedName }: WrittenName) => (unquotedName === name ? name.toLowerCase() : name);
  const ends = new Map(entities.flatMap((table) => table.columns.map((column) => [column.id, `${stored(table)} (${stored(column)})`])));
  const note = (comment?: string) => (comment ? ` -- ${comment}` : "");
  const action = (event: string, rule?: string) => (rule && rule !== "NO ACTION" ? ` on ${event} ${rule.toLowerCase()}` : "");
  const facts = entities.flatMap((table): Fact[] => {
    const name = stored(table);
    const key = getPrimaryKeyColumns(table.columns).map(stored);
    return [
      { fact: `table ${name}${note(table.comment)}`, detail: "" },
      ...table.columns.map((column, index) => ({
        fact: `column ${name}.${stored(column)} #${index + 1}${column.nullable ? "" : " not null"}${column.isAutoIncrement ? " counts up" : ""}${note(column.comment)}`,
        detail: column.type + (column.defaultValue === undefined ? "" : ` default ${column.defaultValue}`),
      })),
      ...(key.length > 0 ? [{ fact: `primary key ${name} (${key.join(", ")})`, detail: "" }] : []),
      ...table.columns.filter((column) => column.isUnique).map((column) => ({ fact: `unique ${name} (${stored(column)})`, detail: "" })),
    ];
  });
  const links = relations.map(({ source, sourceColumnId, targetColumnId, onDelete, onUpdate, name, unquotedName }) => ({
    fact: `${source === "inferred" ? "guess" : "foreign key"} ${ends.get(sourceColumnId)} to ${ends.get(targetColumnId)}${action("delete", onDelete)}${action("update", onUpdate)}`,
    detail: name ? stored({ name, unquotedName }) : "",
  }));
  return [...facts, ...links].sort((a, b) => (a.fact < b.fact ? -1 : 1));
}

export const exportSQL = (schema: Schema, dialect: SQLDialect): string => generateDDL(schema, { dialect });
export const exportDBML = (schema: Schema): string => generateDBML(schema);
export const exportMermaid = (schema: Schema): string => generateMermaid(schema);
