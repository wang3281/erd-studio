import { quoteIdentifier } from "../../client/src/core/generator/ddl";
import { getRelationFlow, isSuggestion, listJoinPaths } from "../../client/src/core/model/graph";
import { createTableNaming } from "../../client/src/core/model/tableNaming";
import type { ERDSchema } from "../../client/src/core/model/types";
import { findTable } from "./edit";
import { oneLine } from "./text";

/** Maximum number of paths to consider before expanding and ranking them. */
const MAX_SCANNED_PATHS = 50;
/** Maximum number of additional paths shown. */
const MAX_OTHER_PATHS = 4;

/** How to join two tables using the fewest relations, as SQL and with what one has to know about it. */
export function describeJoinPath(schema: ERDSchema, from: string, to: string): string[] {
  const [start, end] = [findTable(schema, from), findTable(schema, to)];
  const listPaths = (showInferredRelations: boolean) => listJoinPaths(schema, start.id, end.id, MAX_SCANNED_PATHS, { showInferredRelations });
  const confirmed = listPaths(false);
  const paths = confirmed.length > 0 ? confirmed : listPaths(true);
  if (paths.length === 0) return [`No relations connect ${oneLine(start.name)} and ${oneLine(end.name)}.`];

  const { nameOf } = createTableNaming(schema.entities);
  const tables = new Map(schema.entities.map((entity) => [entity.id, entity]));
  // The names are data. In quotes they stay names, whatever is in them.
  const toTable = (id: string) => quoteIdentifier(tables.get(id)!, "postgresql");
  const toColumn = (tableId: string, columnId: string) =>
    `${toTable(tableId)}.${quoteIdentifier(tables.get(tableId)!.columns.find(({ id }) => id === columnId)!, "postgresql")}`;
  /** Two tables of the same name cannot be told apart in SQL. */
  const toRemark = (id: string) => (nameOf(id) === tables.get(id)!.name ? "" : ` -- ${oneLine(nameOf(id)!)}`);

  const keys = schema.relations
    .filter(({ cardinality }) => cardinality !== "N:M")
    .map((relation) => ({ ...getRelationFlow(relation, schema), isSuggested: isSuggestion(relation) }));
  // Suggestions only count where nothing else leads on.
  const choices = [keys.filter(({ isSuggested }) => !isSuggested), keys];
  const listBetween = (choice: typeof keys, a: string, b: string) => choice.filter(({ childEntityId, parentEntityId }) =>
    (childEntityId === a && parentEntityId === b) || (childEntityId === b && parentEntityId === a));

  // An N:M line is a step of the path, but in SQL it takes the table that refers to both ends.
  const addJoinTables = (path: string[]) => {
    const order = [start.id];
    const findJoinTable = (choice: typeof keys, a: string, b: string) => {
      const listChildren = (id: string) => choice.filter(({ parentEntityId }) => parentEntityId === id).map(({ childEntityId }) => childEntityId);
      const children = new Set(listChildren(a));
      return listChildren(b).find((id) => children.has(id) && !path.includes(id) && !order.includes(id));
    };
    for (const tableId of path.slice(1)) {
      const previousId = order.at(-1)!;
      for (const choice of choices) {
        if (listBetween(choice, previousId, tableId).length > 0) break;
        const joinTable = findJoinTable(choice, previousId, tableId);
        if (!joinTable) continue;
        order.push(joinTable);
        break;
      }
      order.push(tableId);
    }
    return order;
  };

  const render = (order: string[]) => {
    const alternatives: string[] = [];
    let hasMissingCondition = false;
    let isUncertain = confirmed.length === 0;
    const toJoin = (tableId: string, index: number) => {
      const between = choices.map((choice) => listBetween(choice, order[index], tableId)).find((list) => list.length > 0) ?? [];
      const [condition, ...others] = new Set(between
        .map((flow) => `${toColumn(flow.childEntityId, flow.childColumnId)} = ${toColumn(flow.parentEntityId, flow.parentColumnId)}`));
      if (!condition) {
        hasMissingCondition = true;
        return `JOIN ${toTable(tableId)} -- no condition: N:M needs a join table, and the project has none for it`;
      }
      for (const other of others) alternatives.push(`- ${other} instead of ${condition}`);
      isUncertain ||= between.every(({ isSuggested }) => isSuggested);
      return `JOIN ${toTable(tableId)} ON ${condition}${toRemark(tableId)}`;
    };
    const sql = [`FROM ${toTable(start.id)}${toRemark(start.id)}`, ...order.slice(1).map(toJoin)].join("\n");
    return { order, hasMissingCondition, isUncertain, sql, alternatives };
  };

  const orders = new Map<string, string[]>();
  for (const path of paths) {
    const order = addJoinTables(path);
    orders.set(JSON.stringify(order), order);
  }
  const candidates = [...orders.values()].map(render).sort((a, b) =>
    Number(a.hasMissingCondition) - Number(b.hasMissingCondition) ||
    a.order.length - b.order.length ||
    Number(a.isUncertain) - Number(b.isUncertain));
  const shown = candidates.slice(0, MAX_OTHER_PATHS + 1);
  const [primary, ...others] = shown;
  const alternatives = new Set(shown.flatMap((candidate) => candidate.alternatives));
  const allUncertain = shown.every((candidate) => candidate.isUncertain);
  const shownSqls = shown.map(({ sql, isUncertain }) => isUncertain && !allUncertain
    ? `${sql}\n-- Uses suggested relations that nobody confirmed; check the conditions.`
    : sql);
  const allSameLength = candidates.every((candidate) =>
    !candidate.hasMissingCondition && candidate.order.length === primary.order.length);
  const comparison = allSameLength ? "are as short" : "use as few relations";
  const isCut = candidates.length > shown.length;
  const heading = isCut
    ? `There are more than ${MAX_OTHER_PATHS} other ways that ${comparison}. These are some of them`
    : `Other ways ${comparison}`;
  return [
    shownSqls[0],
    ...(others.length > 0 ? [
      `${heading}. Each way relates the rows through other tables, so choose the one that is meant:`,
      ...shownSqls.slice(1),
    ] : []),
    ...([...shownSqls, ...alternatives].some((text) => text.includes('"')) ? ["Some names are in quotes for PostgreSQL. MySQL needs backticks instead."] : []),
    ...(alternatives.size > 0 ? [`Some of these tables are connected in more than one way. Choose the one that is meant:\n${[...alternatives].join("\n")}`] : []),
    ...(allUncertain ? ["This uses relations that the app suggested and nobody confirmed, so check the conditions."] : []),
  ];
}
