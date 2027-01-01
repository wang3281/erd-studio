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
  const naming = createTableNaming(schema.entities);
  const [start, end] = [findTable(schema, from, naming), findTable(schema, to, naming)];
  const listPaths = (showInferredRelations: boolean) => listJoinPaths(schema, start.id, end.id, MAX_SCANNED_PATHS, { showInferredRelations });
  const confirmed = listPaths(false);
  const paths = confirmed.length > 0 ? confirmed : listPaths(true);
  if (paths.length === 0) return [`No relations connect ${oneLine(start.name)} and ${oneLine(end.name)}.`];

  const { nameOf } = naming;
  const tables = new Map(schema.entities.map((entity) => [entity.id, entity]));
  const columns = new Map(schema.entities.map((table) => [table.id, new Map(table.columns.map((column) => [column.id, column]))]));
  // The names are data. In quotes they stay names, whatever is in them.
  const toTable = (id: string) => quoteIdentifier(tables.get(id)!, "postgresql");
  const toColumn = (tableId: string, columnId: string) =>
    `${toTable(tableId)}.${quoteIdentifier(columns.get(tableId)!.get(columnId)!, "postgresql")}`;
  /** Two tables of the same name cannot be told apart in SQL. */
  const duplicate = (id: string) => nameOf(id) === tables.get(id)!.name ? "" : oneLine(nameOf(id)!);
  const toRemark = (id: string) => {
    const name = duplicate(id);
    return name ? ` -- ${name}` : "";
  };

  const keys = schema.relations
    .filter(({ cardinality }) => cardinality !== "N:M")
    .map((relation) => ({ ...getRelationFlow(relation, schema, columns), isSuggested: isSuggestion(relation) }));
  // Suggestions only count where nothing else leads on.
  const pair = (a: string, b: string) => JSON.stringify(a < b ? [a, b] : [b, a]);
  const index = (flows: typeof keys) => {
    const between = new Map<string, typeof keys>();
    const children = new Map<string, Set<string>>();
    for (const flow of flows) {
      const { childEntityId: child, parentEntityId: parent } = flow;
      const key = pair(child, parent);
      if (!between.has(key)) between.set(key, []);
      between.get(key)!.push(flow);
      if (!children.has(parent)) children.set(parent, new Set());
      children.get(parent)!.add(child);
    }
    return { between, children };
  };
  const choices = [index(keys.filter(({ isSuggested }) => !isSuggested)), index(keys)];

  // An N:M line is a step of the path, but in SQL it takes the table that refers to both ends.
  const addJoinTables = (path: string[]) => {
    const order = [start.id];
    const used = new Set(path);
    for (const tableId of path.slice(1)) {
      const previousId = order.at(-1)!;
      for (const { between, children } of choices) {
        if (between.has(pair(previousId, tableId))) break;
        const previousChildren = children.get(previousId);
        const joinTable = [...(children.get(tableId) ?? [])].find((id) => previousChildren?.has(id) && !used.has(id));
        if (!joinTable) continue;
        used.add(joinTable);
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
      const key = pair(order[index], tableId);
      const between = choices[0].between.get(key) ?? choices[1].between.get(key) ?? [];
      const [condition, ...others] = new Set(between
        .map((flow) => `${toColumn(flow.childEntityId, flow.childColumnId)} = ${toColumn(flow.parentEntityId, flow.parentColumnId)}`));
      if (!condition) {
        hasMissingCondition = true;
        const remark = duplicate(tableId);
        return `JOIN ${toTable(tableId)} -- no condition: N:M needs a join table, and the project has none for it${remark ? ` (${remark})` : ""}`;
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
