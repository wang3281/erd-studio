import { readFile, stat } from "node:fs/promises";
import { basename, extname, isAbsolute } from "node:path";
import { recalcEntityDimensions } from "../../client/src/canvas/measure";
import { layoutByDomain } from "../../client/src/core/layout/domain";
import {
  applyDiff, diffSchema, findLostRelations, findRelationsOfTables, formatRelationChange, formatRelKey, isAllUnchanged, isSameName,
  normName, prepareSmartMergeInput, type ColumnDiff, type SchemaDiff,
} from "../../client/src/core/merge";
import { createSchema } from "../../client/src/core/model/factory";
import { dropSettledGuesses, getTablesById } from "../../client/src/core/model/graph";
import { createTableNaming } from "../../client/src/core/model/tableNaming";
import type { Column, Entity, ERDSchema, ParseError } from "../../client/src/core/model/types";
import { previewDDL, type DDLPreview } from "../../client/src/core/parser/preview";
import { readSQLFile } from "../../client/src/core/parser/sqlFile";
import { createTableTitles, uniqueMatch } from "./names";
import { listUpTo, oneLine } from "./text";

const SQL_FILE_TYPES = [".sql", ".ddl"];
const MAX_PROBLEMS = 20;

export async function readSql({ sql, file }: { sql?: string; file?: string }): Promise<string> {
  if (sql !== undefined && file !== undefined) throw new Error("Give either sql or file, not both.");
  if (sql !== undefined) return sql;
  if (file === undefined) throw new Error("Give the SQL as sql, or the path of an SQL file as file.");
  if (!isAbsolute(file)) throw new Error("file must be an absolute path, because this server may run in another folder.");
  if (!SQL_FILE_TYPES.includes(extname(file).toLowerCase())) throw new Error(`file must end in ${SQL_FILE_TYPES.join(" or ")}.`);
  const info = await stat(file).catch(() => null);
  // A pipe or a device could keep this server waiting for ever.
  if (!info?.isFile()) throw new Error(`${oneLine(file)} could not be read, or is no file.`);
  const { sql: text, problem } = await readSQLFile({
    name: basename(file),
    // Looked at first, because a dump with data can be larger than the memory.
    size: info.size,
    arrayBuffer: async () => new Uint8Array(await readFile(file)).buffer,
  });
  if (text === null) throw new Error(oneLine(problem));
  return text;
}

function listProblems(title: string, problems: readonly ParseError[], count: number): string {
  const shown = problems.slice(0, MAX_PROBLEMS).map(({ line, message }) => `- line ${line}: ${oneLine(message)}`);
  const rest = count - shown.length;
  return [title, ...shown, ...(rest > 0 ? [`- and ${rest} more`] : [])].join("\n");
}

export function parseSql(sql: string): DDLPreview {
  const parsed = previewDDL(sql);
  if (parsed.errorCount > 0) throw new Error(listProblems("Nothing was saved, because the SQL has errors:", parsed.errors, parsed.errorCount));
  if (parsed.schema.entities.length === 0 && parsed.alters.length === 0 && parsed.foreignKeys.length === 0) {
    throw new Error(["Nothing was saved. The SQL has no CREATE TABLE or ALTER TABLE that can be read.", ...describeSkippedParts(parsed)].join("\n"));
  }
  return { ...parsed, schema: { ...parsed.schema, entities: parsed.schema.entities.map(recalcEntityDimensions) } };
}

export function describeSkippedParts({ warnings, warningCount }: DDLPreview): string[] {
  return warningCount > 0 ? [listProblems("Parts of the SQL that were skipped or changed:", warnings, warningCount)] : [];
}

/** The tables of the SQL as a project of its own, like "Replace" in the app. */
export function createSchemaFromSql(name: string, parsed: DDLPreview): { schema: ERDSchema; warnings: string[] } {
  const { schema } = parsed;
  if (schema.entities.length === 0) throw new Error("Nothing was saved. The SQL only changes tables, and a new project has none.");
  const tables = getTablesById(schema.entities);
  const toKey = (tableId: string | undefined, columnName: string | undefined, parentId: string | null | undefined) =>
    JSON.stringify([tableId, normName(columnName ?? ""), parentId]);
  const saved = new Set(schema.relations.filter(({ source }) => source === "ddl").map(({ sourceEntityId, sourceColumnId, targetEntityId }) =>
    toKey(sourceEntityId, tables.get(sourceEntityId)?.columns.find(({ id }) => id === sourceColumnId)?.name, targetEntityId)));
  // What it changes in, or refers to, tables that it does not create.
  const { warnings } = prepareSmartMergeInput(createSchema({ name }), {
    ...parsed,
    foreignKeys: parsed.foreignKeys.filter(({ sourceEntityId, sourceColumn, targetEntityId }) => !saved.has(toKey(sourceEntityId, sourceColumn, targetEntityId))),
  });
  return {
    schema: { ...schema, name, entities: layoutByDomain(schema.entities, schema.relations) },
    warnings: describeWarnings(warnings),
  };
}

function describeWarnings(warnings: readonly string[]): string[] {
  return listLines("Warnings:", [...new Set(warnings)].map((warning) => `- ${warning}`));
}

const listLines = (title: string, items: string[]) => (items.length > 0 ? [`${title}\n${listUpTo(items, 6_000, "\n")}`] : []);
const listNames = (title: string, items: string[]) => (items.length > 0 ? [`${title}: ${listUpTo(items)}`] : []);

/** Brings the SQL into a project like "Smart Merge" in the app, and says what changes. */
export function mergeSql(current: ERDSchema, parsed: DDLPreview, tablesToDelete: readonly string[]): { schema: ERDSchema; report: string } {
  const prepared = prepareSmartMergeInput(current, parsed);
  const diff = diffSchema(current, prepared.incoming, prepared.diffOptions);
  const naming = createTableNaming(current.entities);
  const toTitle = createTableTitles(current.entities, naming);
  const titleOf = ({ id }: { id: string }) => toTitle(id);
  const removeEntityIds = tablesToDelete.map((name) => {
    const table = uniqueMatch(naming.matches(name), ({ id }) => naming.nameOf(id)!);
    if (!table || !diff.leftOut.some(({ id }) => id === table.id)) {
      throw new Error(`Nothing was saved. delete_tables takes only tables that the project has and this SQL leaves out. "${oneLine(name)}" is none of them. They are: ${listUpTo(diff.leftOut.map(titleOf)) || "none"}. edit_schema can delete any table.`);
    }
    return table.id;
  });
  const [deleted, leftOut] = [true, false].map((isDeleted) => diff.leftOut.filter(({ id }) => removeEntityIds.includes(id) === isDeleted));
  const report = [
    ...describeDiff(diff),
    ...listNames("Deleted tables", deleted.map(titleOf)),
    ...listLines("Relations that go with deleted columns or tables:", listLostRelations(current, diff, removeEntityIds)),
    ...listNames("Tables that the SQL does not mention, which stay as they are", leftOut.map(titleOf)),
    ...describeWarnings([...prepared.warnings, ...diff.warnings]),
  ].join("\n");
  if (isAllUnchanged(diff) && deleted.length === 0) return { schema: current, report };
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

const describeRename = (current: Entity | Column, incoming: Entity | Column) =>
  (isSameName(current, incoming) ? [] : [`name ${current.name} → ${incoming.name}`]);

function describeColumnDiff({ kind, current, incoming, changedFields = [] }: ColumnDiff): string[] {
  if (kind === "added") return [`+${incoming!.name} ${incoming!.type}`];
  if (kind === "removed") return [`-${current!.name}`];
  if (kind === "unchanged") return [];
  const changes = changedFields.map((field) => {
    const [before, after] = [current![field] ?? "none", incoming![field] ?? "none"];
    return before === after ? `${field}: another place in the key` : `${field} ${before} → ${after}`;
  });
  return [`~${current!.name} (${[...describeRename(current!, incoming!), ...changes].join(", ")})`];
}

function describeDiff(diff: SchemaDiff): string[] {
  const added = diff.entities.filter(({ kind }) => kind === "added").map(({ displayName }) => displayName);
  const modified = diff.entities
    .filter(({ kind }) => kind === "modified")
    .map(({ displayName, currentEntity, incomingEntity, columns, changedFields = [] }) => {
      const changes = [...describeRename(currentEntity!, incomingEntity!), ...changedFields, ...columns.flatMap(describeColumnDiff)];
      return `- ${displayName}: ${changes.join(", ")}`;
    });
  const foreignKeys = diff.relations.flatMap((relation) => {
    if (relation.kind === "unchanged") return [];
    const change = relation.kind === "modified" ? ` (${formatRelationChange(relation)})` : "";
    return [`- ${relation.kind}: ${formatRelKey(relation.key)}${change}`];
  });
  return [
    ...listNames("New tables", added),
    ...listLines("Changed tables:", modified),
    ...listLines("Foreign keys:", foreignKeys),
  ];
}

/** Those that are not among the foreign keys that the SQL removes. */
function listLostRelations(current: ERDSchema, diff: SchemaDiff, deletedTableIds: readonly string[]): string[] {
  const removed = new Set(diff.relations.filter(({ kind }) => kind === "removed").map(({ currentRelation }) => currentRelation));
  const lost = [...findLostRelations(current, diff), ...findRelationsOfTables(current, new Set(deletedTableIds))]
    .filter(({ relation }) => !removed.has(relation));
  return [...new Set(lost.map(({ key }) => `- ${formatRelKey(key)}`))];
}
