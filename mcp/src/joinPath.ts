import { quoteIdentifier } from "../../client/src/core/generator/ddl";
import { isSuggestion } from "../../client/src/core/merge/diff";
import { findJoinPath, getRelationFlow } from "../../client/src/core/model/graph";
import { createTableNaming } from "../../client/src/core/model/tableNaming";
import type { ERDSchema } from "../../client/src/core/model/types";
import { findTable } from "./edit";
import { oneLine } from "./text";

/** How to join two tables in the fewest steps, as SQL and with what one has to know about it. */
export function describeJoinPath(schema: ERDSchema, from: string, to: string): string[] {
  const [start, end] = [findTable(schema, from), findTable(schema, to)];
  const confirmed = findJoinPath(schema, start.id, end.id, { showInferredRelations: false });
  const path = confirmed ?? findJoinPath(schema, start.id, end.id);
  if (!path) return [`No relations connect ${oneLine(start.name)} and ${oneLine(end.name)}.`];

  const { nameOf } = createTableNaming(schema.entities);
  const tables = new Map(schema.entities.map((entity) => [entity.id, entity]));
  // The names are data. In quotes they stay names, whatever is in them.
  const toTable = (id: string) => quoteIdentifier(tables.get(id)!, "postgresql");
  const toColumn = (tableId: string, columnId: string) =>
    `${toTable(tableId)}.${quoteIdentifier(tables.get(tableId)!.columns.find(({ id }) => id === columnId)!, "postgresql")}`;
  /** Two tables of the same name cannot be told apart in SQL. */
  const toRemark = (id: string) => (nameOf(id) === tables.get(id)!.name ? "" : ` -- ${oneLine(nameOf(id)!)}`);

  const flows = schema.relations
    .filter((relation) => !confirmed || !isSuggestion(relation))
    .map((relation) => getRelationFlow(relation, schema));
  const keys = flows.filter(({ label }) => label !== "N : M");
  const isChildOf = (childId: string, parentId: string) =>
    keys.some(({ childEntityId, parentEntityId }) => childEntityId === childId && parentEntityId === parentId);
  // An N:M line is a step of the path, but in SQL it takes the table that refers to both ends.
  const order = [start.id];
  for (const tableId of path.order.slice(1)) {
    const previousId = order.at(-1)!;
    const joinTable = isChildOf(tableId, previousId) || isChildOf(previousId, tableId) ? undefined : schema.entities.find(({ id }) =>
      !order.includes(id) && !path.order.includes(id) && isChildOf(id, previousId) && isChildOf(id, tableId));
    order.push(...(joinTable ? [joinTable.id] : []), tableId);
  }

  const alternatives: string[] = [];
  const joins = order.slice(1).map((tableId, index) => {
    const previousId = order[index];
    const between = keys.filter(({ childEntityId, parentEntityId }) =>
      (childEntityId === tableId && parentEntityId === previousId) || (childEntityId === previousId && parentEntityId === tableId));
    const [condition, ...others] = new Set(between
      .map((flow) => `${toColumn(flow.childEntityId, flow.childColumnId)} = ${toColumn(flow.parentEntityId, flow.parentColumnId)}`));
    if (!condition) return `JOIN ${toTable(tableId)} -- no condition: N:M needs a join table, and the project has none for it`;
    alternatives.push(...others.map((other) => `- ${other} instead of ${condition}`));
    return `JOIN ${toTable(tableId)} ON ${condition}${toRemark(tableId)}`;
  });
  const sql = [`FROM ${toTable(start.id)}${toRemark(start.id)}`, ...joins].join("\n");
  return [
    sql,
    ...(sql.includes('"') ? ["Some names are in quotes for PostgreSQL. MySQL needs backticks instead."] : []),
    ...(alternatives.length > 0 ? [`Some of these tables are connected in more than one way. Choose the one that is meant:\n${alternatives.join("\n")}`] : []),
    ...(confirmed ? [] : ["Only relations that the app suggested and nobody confirmed connect these tables, so check the conditions."]),
  ];
}
