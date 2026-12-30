import { exportSQL, mergeSQL, readFrame, readRelations, readTables, reopen, type Changes, type Diagram, type Merge, type Place, type RelationView, type SQLDialect, type TableView } from "../product/merge";
import { splitStatements } from "./statements";

/**
 * What holds for every merge, whatever the diagram and the SQL are. A problem
 * reads `law: what is wrong, where`.
 */
export function checkMerge(before: Diagram, sql: string, options?: Parameters<typeof mergeSQL>[2]): Merge & { problems: string[] } {
  const merge = mergeSQL(before, sql, options);
  return { ...merge, problems: [
    ...checkDocument(before, merge.after),
    ...checkWhatIsSaid(before, sql, merge),
    // There is no preview when the app says that there is nothing to do.
    ...(options?.deleteLeftOut || merge.saysSame ? [] : comparePreview(before, merge)),
    ...checkUntouched(before, merge.after),
  ] };
}

/** The law that a problem breaks, without the place where it does. */
export const lawOf = (problem: string): string => problem.replace(/, .*/, "");

const normalize = (name: string) => name.trim().toLowerCase();
const nameOf = (tables: TableView[], [table, column]: Place) => `${normalize(tables[table]?.name ?? "?")}.${normalize(tables[table]?.columns[column]?.name ?? "?")}`;
const idOf = (tables: TableView[], [table, column]: Place) => JSON.stringify([tables[table]?.id, tables[table]?.columns[column]?.id]);
const isThere = ([table, column]: Place) => table >= 0 && column >= 0;

/** The order of the relations does not show anywhere, and the name of a foreign key only in an export. */
export function isSame(a: Diagram, b: Diagram): boolean {
  const content = (diagram: Diagram) => JSON.stringify([
    readTables(diagram),
    readRelations(diagram).toSorted((one, other) => (one.id < other.id ? -1 : 1)).map((relation) => ({ ...relation, name: undefined })),
  ]);
  return content(a) === content(b);
}

/** Everything that a diagram says, one line each, without ids. To a database, an empty comment is none. */
export function describeDiagram(diagram: Diagram): string[] {
  const tables = readTables(diagram);
  const name = ([table, column]: Place) => `${tables[table].name}.${tables[table].columns[column].name}`;
  return [
    ...tables.flatMap(({ name: table, comment, primaryKey, columns }) => [
      `table ${table}${comment ? ` -- ${comment}` : ""}`,
      ...(primaryKey.length > 0 ? [`primary key ${table} (${primaryKey.join(", ")})`] : []),
      ...columns.map((column, index) => `column ${table}.${column.name} #${index + 1} ${column.definition}${column.hasForeignKeyMark ? " with key" : ""}${column.comment ? ` -- ${column.comment}` : ""}`),
    ]),
    // Only "Replace" guesses relations from names.
    ...readRelations(diagram).filter(({ isGuess }) => !isGuess).map(({ child, parent, actions }) => `foreign key ${name(child)} to ${name(parent)} ${actions}`.trim()),
  ].sort();
}

/** What `actual` lacks of `expected` (-) and has too much (+). */
export const differ = (expected: string[], actual: string[]) => [
  ...expected.filter((line) => !actual.includes(line)).map((line) => `- ${line}`),
  ...actual.filter((line) => !expected.includes(line)).map((line) => `+ ${line}`),
];

/**
 * Law: the SQL that the app writes for a diagram says what is there already. The
 * first time it can confirm what was only drawn, which marks a column.
 */
export function checkExport(diagram: Diagram): string[] {
  const dialects: SQLDialect[] = ["mysql", "postgresql"];
  const tables = readTables(diagram);
  const typeOf = ([table, column]: Place) => tables[table].columns[column].definition.split(" ")[0];
  // The export has to write another type where the database has no such type, or refuses a foreign key between two types.
  if (readRelations(diagram).some(({ child, parent }) => typeOf(child) !== typeOf(parent))) return [];
  return dialects.flatMap((dialect) => {
    if (dialect === "postgresql" && tables.some(({ columns }) => columns.some(({ definition }) => definition.startsWith("ENUM")))) return [];
    const confirmed = mergeSQL(diagram, exportSQL(diagram, dialect)).after;
    const second = mergeSQL(confirmed, exportSQL(confirmed, dialect));
    return [
      ...(describeShape(diagram) === describeShape(confirmed) ? [] : [`own export: changes the diagram, ${dialect}`]),
      ...(second.saysSame && isSame(confirmed, second.after) ? [] : [`own export: changes the diagram again, ${dialect}`]),
    ];
  });
}

/** The diagram without what a foreign key in SQL confirms, which is a mark that makes the table wider. */
function describeShape(diagram: Diagram): string {
  const tables = readTables(diagram).map((table) => ({ ...table, box: undefined, columns: table.columns.map((column) => ({ ...column, hasForeignKeyMark: false })) }));
  const relations = readRelations(diagram).map(({ id, child, parent, actions }) => ({ id, child, parent, actions })).sort((one, other) => (one.id < other.id ? -1 : 1));
  return JSON.stringify([tables, relations]);
}

/** Law: the result is a diagram that the app can save and open, without a line that leads nowhere or is there twice. */
function checkDocument(before: Diagram, after: Diagram): string[] {
  const problems: string[] = [];
  const opened = reopen(after);
  if (!opened) problems.push("opens again: the app refuses to open what it saved");
  else if (!isSame(opened, after)) problems.push("opens again: the diagram is another one when it is opened");
  const tables = readTables(after);
  const relations = readRelations(after);
  const wasThere = new Set(before.relations.map(({ id }) => id));
  const seen = new Set<string>();
  for (const { id, child, parent, actions } of relations) {
    if (!isThere(child) || !isThere(parent)) problems.push("both ends: a relation has an end that is not there");
    const line = `${idOf(tables, child)} ${idOf(tables, parent)} ${actions}`;
    if (seen.has(line) && !wasThere.has(id)) problems.push(`one line: a relation is there twice, ${nameOf(tables, child)} -> ${nameOf(tables, parent)}`);
    seen.add(line);
  }
  return problems;
}

/** The statements that say what a table is. */
const ABOUT_TABLES = /^\s*(create\s+(\w+\s+)?table|alter\s+table|comment\s+on\s+(table|column))\b/i;

/**
 * Law: "already matches" means that nothing changes, the tables that the SQL
 * leaves out are named, and only those, and nobody has to read an internal id.
 */
function checkWhatIsSaid(before: Diagram, sql: string, { after, saysSame, messages, leftOut }: Merge): string[] {
  const problems: string[] = [];
  if (saysSame && !isSame(before, after)) problems.push("says the same: the merge would change something");
  const wordsOf = (text: string) => new Set(text.toLowerCase().match(/\w+/g));
  const [words, namesOfTables] = [wordsOf(sql), wordsOf(splitStatements(sql).filter((statement) => ABOUT_TABLES.test(statement)).join())];
  for (const name of leftOut) {
    if (namesOfTables.has(normalize(name))) problems.push(`left out: offers to delete a table that the SQL names, ${name}`);
  }
  if (/\bcreate\s+table\b/i.test(sql)) {
    for (const { name } of readTables(before)) {
      if (/^\w+$/.test(name) && !words.has(normalize(name)) && !leftOut.includes(name)) problems.push(`left out: does not say that the SQL lacks a table, ${name}`);
    }
  }
  if (messages.length > 0) {
    const ids = [before, after].flatMap(({ entities, relations }) => [...entities.flatMap(({ id, columns }) => [id, ...columns.map((column) => column.id)]), ...relations.map(({ id }) => id)]);
    if (messages.some((message) => ids.some((id) => message.includes(id)))) problems.push("plain words: a message holds an internal id");
  }
  return problems;
}

/** Law: the preview lists exactly what Apply then changes. */
function comparePreview(before: Diagram, { after, readPreview }: Merge): string[] {
  const preview = readPreview();
  const [was, is] = [readTables(before), readTables(after)];
  const oldTables = new Map(was.map((table) => [table.id, table]));
  const newTables = new Map(is.map((table) => [table.id, table]));
  const kept = is.flatMap((table) => (oldTables.has(table.id) ? [[oldTables.get(table.id)!, table] as const] : []));
  const content = ({ name, comment, columns, primaryKey }: TableView) => JSON.stringify([name, comment, columns, primaryKey]);
  const tables: Changes = {
    added: is.filter(({ id }) => !oldTables.has(id)).map(({ name }) => name),
    changed: kept.filter(([old, table]) => content(old) !== content(table)).map(([, { name }]) => name),
    removed: was.filter(({ id }) => !newTables.has(id)).map(({ name }) => name),
  };

  const columns: Changes = { added: [], changed: [], removed: [] };
  for (const [old, table] of kept) {
    // Among the columns that are in the key before and after.
    const place = ({ primaryKey }: TableView, name: string) => primaryKey.filter((column) => old.primaryKey.includes(column) && table.primaryKey.includes(column)).indexOf(name);
    const oldColumns = new Map(old.columns.map((column) => [column.id, column]));
    for (const column of table.columns) {
      const other = oldColumns.get(column.id);
      oldColumns.delete(column.id);
      const isRenamed = other && normalize(other.name) !== normalize(column.name);
      if (isRenamed) columns.removed.push(`${table.name}.${other.name}`);
      if (!other || isRenamed) columns.added.push(`${table.name}.${column.name}`);
      else if (JSON.stringify([other, old.primaryKey.includes(other.name), place(old, other.name)]) !== JSON.stringify([column, table.primaryKey.includes(column.name), place(table, column.name)])) columns.changed.push(`${table.name}.${column.name}`);
    }
    columns.removed.push(...[...oldColumns.values()].map(({ name }) => `${table.name}.${name}`));
  }

  const [oldLines, newLines] = [readRelations(before), readRelations(after)];
  const newById = new Map(newLines.map((line) => [line.id, line]));
  const oldIds = new Set(oldLines.map(({ id }) => id));
  const describe = (view: TableView[], { source, target }: RelationView) => `${nameOf(view, source)}->${nameOf(view, target)}`;
  const meaning = (view: TableView[], { child, parent, actions, isFromSQL }: RelationView) =>
    JSON.stringify([idOf(view, child), idOf(view, parent), actions, isFromSQL]);
  // The columns of a line that goes can have new names, and the preview can use the old or the new ones.
  const renamed = was.map((table) => {
    const now = newTables.get(table.id);
    return now ? { ...table, name: now.name, columns: table.columns.map((column) => now.columns.find(({ id }) => id === column.id) ?? column) } : table;
  });
  const relations: Changes = {
    added: newLines.filter(({ id }) => !oldIds.has(id)).map((line) => describe(is, line)),
    // A line that gets turned is listed as it was.
    changed: oldLines.filter((line) => newById.has(line.id) && meaning(was, line) !== meaning(is, newById.get(line.id)!)).map((line) => describe(renamed, line)),
    removed: oldLines.filter(({ id }) => !newById.has(id)).map((line) => {
      const names = [describe(was, line), describe(renamed, line)];
      return names.find((name) => preview.relations.removed.includes(name)) ?? names[1];
    }),
  };

  const problems = preview.unclear.map((name) => `preview: names a relation without saying what happens to it, ${name}`);
  for (const [what, real, listed] of [["table", tables, preview.tables], ["column", columns, preview.columns], ["relation", relations, preview.relations]] as const) {
    for (const kind of ["added", "changed", "removed"] as const) {
      const rest = listed[kind].map(normalize);
      for (const name of real[kind].map(normalize)) {
        const at = rest.indexOf(name);
        if (at < 0) problems.push(`preview: does not list a ${what} that is ${kind}, ${name}`);
        else rest.splice(at, 1);
      }
      problems.push(...rest.map((name) => `preview: lists a ${what} as ${kind} that is not, ${name}`));
    }
  }
  return problems;
}

const isOver = (a: TableView["box"], b: TableView["box"]) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

/** Law: what stays keeps its look, its cardinality, its direction and its marks, and nothing new lies on another table. */
function checkUntouched(before: Diagram, after: Diagram): string[] {
  const problems: string[] = [];
  const [was, is] = [readTables(before), readTables(after)];
  const oldTables = new Map(was.map((table) => [table.id, table]));
  for (const { id, name, look, box } of is) {
    const old = oldTables.get(id);
    if (old && old.look !== look) problems.push(`look: another place or colour, ${name}`);
    if (!old && is.some((other) => other.id !== id && isOver(box, other.box))) problems.push(`look: a new table lies on another one, ${name}`);
  }
  const newIds = new Set(is.map(({ id }) => id));
  if (was.filter(({ id }) => newIds.has(id)).map(({ id }) => id).join() !== is.filter(({ id }) => oldTables.has(id)).map(({ id }) => id).join()) problems.push("look: another order of the tables");
  if (readFrame(before) !== readFrame(after)) problems.push("look: another name or view of the diagram");
  const cardinalities = new Map(before.relations.map(({ id, cardinality }) => [id, cardinality]));
  for (const { id, cardinality } of after.relations) {
    if (cardinalities.has(id) && cardinalities.get(id) !== cardinality) problems.push("look: another cardinality");
  }

  const [oldLines, newLines] = [readRelations(before), readRelations(after)];
  const childrenOf = (tables: TableView[], lines: RelationView[]) => {
    const byColumn = new Map<string, Set<string>>();
    for (const { id, child } of lines) {
      const column = idOf(tables, child);
      byColumn.set(column, (byColumn.get(column) ?? new Set()).add(id));
    }
    return byColumn;
  };
  const [oldKeys, newKeys] = [childrenOf(was, oldLines), childrenOf(is, newLines)];
  const marks = new Map(was.flatMap(({ id, columns }) => columns.map((column) => [JSON.stringify([id, column.id]), column.hasForeignKeyMark])));
  is.forEach(({ columns, name, id }) => columns.forEach((column) => {
    const key = JSON.stringify([id, column.id]);
    const lines = [...(oldKeys.get(key) ?? [])];
    const keepsAll = lines.length > 0 && lines.every((line) => newKeys.get(key)?.has(line));
    if (keepsAll && marks.get(key) && !column.hasForeignKeyMark) problems.push(`mark: keeps the relation and loses the mark, ${name}.${column.name}`);
  }));
  const oldChildren = new Map(oldLines.map(({ id, child }) => [id, idOf(was, child)]));
  for (const { id, child, isFromSQL, isManyToMany } of newLines) {
    if (!isFromSQL || isManyToMany || !isThere(child) || oldChildren.get(id) === idOf(is, child)) continue;
    if (!is[child[0]].columns[child[1]].hasForeignKeyMark) problems.push(`mark: holds a new foreign key without a mark, ${nameOf(is, child)}`);
  }
  return problems;
}
