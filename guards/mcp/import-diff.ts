import { isDeepStrictEqual } from "node:util";
import { expect } from "vitest";
import { readImportCardinality, type Cardinality, type Diagram, type ImportReport, type Table } from "../product/mcp";

function definition(table: Table) {
  return {
    comment: table.comment,
    columns: table.columns.map(({ id, ...column }) => column),
  };
}

function directed(ends: string[], cardinality: Cardinality) {
  if (cardinality === "1:N") ends.reverse();
  if (cardinality === "1:1" || cardinality === "N:M") ends.sort();
  return ends.join(" -> ") + " " + (cardinality === "1:N" ? "N:1" : cardinality);
}

function keys({ entities, relations }: Diagram, confirmedAfter = new Set<string>()) {
  const end = (table: string, column: string) => {
    const owner = entities.find(({ id }) => id === table)!;
    return owner.name + "." + owner.columns.find(({ id }) => id === column)!.name;
  };
  return new Map(relations.flatMap(({ source, sourceEntityId, sourceColumnId, targetEntityId, targetColumnId, cardinality, onDelete, onUpdate }) => {
    const ends = [end(sourceEntityId, sourceColumnId), end(targetEntityId, targetColumnId)];
    const key = directed(ends, cardinality);
    // A suggestion counts only when it becomes a confirmed key.
    if ((source === "ai" || source === "inferred") && !confirmedAfter.has(key)) return [];
    return [[key, { source, onDelete, onUpdate }] as const];
  }));
}

const tables = ({ entities }: Diagram) => new Map(entities.map((table) => [table.name, definition(table)]));
const pair = (key: ImportReport["lostRelations"][number]) => directed([key.child, key.parent], readImportCardinality(key));

/** Compare the report to the two stored copies. These scripts have distinct names and at most one key between two columns. */
export function checkReport(before: Diagram, after: Diagram, report: ImportReport, mentioned: string[], story: string) {
  const old = tables(before), now = tables(after);
  const added = [...now.keys()].filter((name) => !old.has(name));
  const deleted = [...old.keys()].filter((name) => !now.has(name));
  const changed = [...old.keys()].filter((name) => now.has(name) && !isDeepStrictEqual(old.get(name), now.get(name)));
  const left = [...old.keys()].filter((name) => now.has(name) && !mentioned.includes(name));
  const current = keys(after), previous = keys(before, new Set(current.keys()));
  const foreign: string[] = [], lost: string[] = [];
  for (const [key, actions] of current) {
    if (!previous.has(key)) foreign.push("added " + key);
    else if (!isDeepStrictEqual(actions, previous.get(key))) foreign.push("modified " + key);
  }
  for (const key of previous.keys()) {
    if (current.has(key)) continue;
    // Only the keys declared in SQL are replaced along with the table definition.
    if (previous.get(key)!.source === "ddl" && mentioned.includes(key.split(".")[0])) foreign.push("removed " + key);
    else lost.push(key);
  }
  expect({
    added: report.added.names.toSorted(), deleted: report.deleted.names.toSorted(), changed: report.changed.map(({ name }) => name).sort(),
    left: report.notMentioned.names.toSorted(), foreign: report.foreignKeys.map((key) => key.kind + " " + pair(key)).sort(),
    lost: report.lostRelations.map(pair).sort(), truncated: report.more + report.added.more + report.deleted.more + report.notMentioned.more,
    saved: report.isChange,
  }, story).toEqual({
    added: added.sort(), deleted: deleted.sort(), changed: changed.sort(), left: left.sort(), foreign: foreign.sort(), lost: lost.sort(),
    truncated: 0, saved: added.length + deleted.length + changed.length + foreign.length + lost.length > 0,
  });
}
