import { readFile } from "node:fs/promises";
import { basename, extname, isAbsolute } from "node:path";
import { recalcEntityDimensions } from "../../client/src/canvas/measure";
import { layoutByDomain } from "../../client/src/core/layout/domain";
import {
  applyDiff, diffSchema, findLostRelations, findRelationsOfTables, formatRelationChange, formatRelKey, isAllUnchanged, normName,
  prepareSmartMergeInput, type ColumnDiff, type SchemaDiff,
} from "../../client/src/core/merge";
import { dropSettledGuesses } from "../../client/src/core/model/graph";
import type { ERDSchema, ParseError } from "../../client/src/core/model/types";
import { previewDDL, type DDLPreview } from "../../client/src/core/parser/preview";
import { readSQLFile } from "../../client/src/core/parser/sqlFile";
import { countOf, listUpTo } from "./describe";

const SQL_FILE_TYPES = [".sql", ".ddl"];
const MAX_PROBLEMS = 20;

export async function readSql({ sql, file }: { sql?: string; file?: string }): Promise<string> {
  if (sql !== undefined && file !== undefined) throw new Error("Give either sql or file, not both.");
  if (sql !== undefined) return sql;
  if (file === undefined) throw new Error("Give the SQL as sql, or the path of an SQL file as file.");
  if (!isAbsolute(file)) throw new Error("file must be an absolute path, because this server may run in another folder.");
  if (!SQL_FILE_TYPES.includes(extname(file).toLowerCase())) throw new Error(`file must end in ${SQL_FILE_TYPES.join(" or ")}.`);
  const content = await readFile(file).catch(() => {
    throw new Error(`${file} could not be read.`);
  });
  const { sql: text, problem } = await readSQLFile(new File([content], basename(file)));
  if (text === null) throw new Error(problem);
  return text;
}

function listProblems(title: string, problems: readonly ParseError[], count: number): string {
  const shown = problems.slice(0, MAX_PROBLEMS).map(({ line, message }) => `- line ${line}: ${message}`);
  const rest = count - shown.length;
  return [title, ...shown, ...(rest > 0 ? [`- and ${rest} more`] : [])].join("\n");
}

export function parseSql(sql: string): DDLPreview {
  const parsed = previewDDL(sql);
  if (parsed.errorCount > 0) throw new Error(listProblems("Nothing was saved, because the SQL has errors:", parsed.errors, parsed.errorCount));
  if (parsed.schema.entities.length === 0 && parsed.alters.length === 0) {
    throw new Error(["Nothing was saved. The SQL has no CREATE TABLE or ALTER TABLE that can be read.", ...describeSkippedParts(parsed)].join("\n"));
  }
  return { ...parsed, schema: { ...parsed.schema, entities: parsed.schema.entities.map(recalcEntityDimensions) } };
}

export function describeSkippedParts({ warnings, warningCount }: DDLPreview): string[] {
  return warningCount > 0 ? [listProblems("Parts of the SQL that were skipped or changed:", warnings, warningCount)] : [];
}

/** The tables of the SQL as a project of its own, like "Replace" in the app. */
export function createSchemaFromSql(name: string, { schema, alters }: DDLPreview): ERDSchema {
  if (schema.entities.length === 0) throw new Error(`Nothing was saved. The SQL only changes tables (${countOf(alters.length, "ALTER")}), and a new project has none.`);
  return { ...schema, name, entities: layoutByDomain(schema.entities, schema.relations) };
}

/** Brings the SQL into a project like "Smart Merge" in the app, and says what changes. */
export function mergeSql(current: ERDSchema, parsed: DDLPreview, tablesToDelete: readonly string[]): { schema: ERDSchema; report: string } {
  const prepared = prepareSmartMergeInput(current, parsed);
  const diff = diffSchema(current, prepared.incoming, prepared.diffOptions);
  const removed = tablesToDelete.map((name) => {
    const table = diff.leftOut.find((candidate) => normName(candidate.name) === normName(name));
    if (!table) {
      throw new Error(`Nothing was saved. delete_tables takes only tables of the project that the SQL does not mention, and "${name}" is none of them. Those are: ${listUpTo(diff.leftOut.map((entity) => entity.name)) || "none"}.`);
    }
    return table;
  });
  const removeEntityIds = removed.map(({ id }) => id);
  const report = describeDiff(current, diff, removeEntityIds, prepared.warnings);
  if (isAllUnchanged(diff) && removed.length === 0) return { schema: current, report };
  const { entities, relations } = applyDiff(current, prepared.incoming, diff, { removeEntityIds }).schema;
  return {
    schema: {
      ...current,
      // Nothing was there that the new tables have to fit in with.
      entities: current.entities.length === 0 ? layoutByDomain(entities, relations) : entities,
      relations: dropSettledGuesses(relations),
    },
    report,
  };
}

function describeColumnDiff({ kind, current, incoming, changedFields = [] }: ColumnDiff): string[] {
  if (kind === "added") return [`+${incoming!.name} ${incoming!.type}`];
  if (kind === "removed") return [`-${current!.name}`];
  const changes = changedFields.map((field) => `${field} ${current![field] ?? "none"} → ${incoming![field] ?? "none"}`);
  return kind === "modified" ? [`~${current!.name} (${changes.join(", ")})`] : [];
}

function describeDiff(current: ERDSchema, diff: SchemaDiff, removedIds: readonly string[], warnings: readonly string[]): string {
  const ofKind = (kind: string) => diff.entities.filter((entity) => entity.kind === kind).map((entity) => entity.displayName);
  const modified = diff.entities
    .filter((entity) => entity.kind === "modified")
    .map(({ displayName, columns, changedFields = [] }) => `- ${displayName}: ${[...changedFields, ...columns.flatMap(describeColumnDiff)].join(", ")}`);
  const foreignKeys = diff.relations.flatMap((relation) => {
    if (relation.kind === "unchanged") return [];
    const change = relation.kind === "modified" ? ` (${formatRelationChange(relation)})` : "";
    return [`- ${relation.kind}: ${formatRelKey(relation.key)}${change}`];
  });
  const lost = [
    ...findLostRelations(current, diff),
    ...findRelationsOfTables(current, new Set(removedIds)),
  ].map(({ key }) => `- ${formatRelKey(key)}`);
  const leftOut = diff.leftOut.filter(({ id }) => !removedIds.includes(id)).map(({ name }) => name);
  const deleted = diff.leftOut.filter(({ id }) => removedIds.includes(id)).map(({ name }) => name);
  const lines = (title: string, items: string[]) => (items.length > 0 ? [`${title}\n${listUpTo(items, 6_000, "\n")}`] : []);
  const names = (title: string, items: string[]) => (items.length > 0 ? [`${title}: ${listUpTo(items)}`] : []);
  return [
    ...names("New tables", ofKind("added")),
    ...lines("Changed tables:", modified),
    ...names("Deleted tables", deleted),
    ...lines("Foreign keys:", foreignKeys),
    ...lines("Relations drawn or suggested in the app that go with their columns or tables:", lost),
    ...names("Tables that the SQL does not mention, which stay as they are", leftOut),
    ...lines("Warnings:", [...new Set([...warnings, ...diff.warnings])].map((warning) => `- ${warning}`)),
  ].join("\n");
}
