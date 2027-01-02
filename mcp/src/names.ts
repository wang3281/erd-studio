import { normName } from "../../client/src/core/merge/diff";
import { getRelationFlow, getTablesById } from "../../client/src/core/model/graph";
import { createTableNaming, matchColumns } from "../../client/src/core/model/tableNaming";
import type { Entity, ERDSchema, Relation } from "../../client/src/core/model/types";
import { oneLine } from "./text";

const MAX_SUGGESTIONS = 5;
const MAX_LISTED = 20;

/** Names relations by their columns, the child first, as in `orders.user_id -> users.id`. */
export function createRelationNaming(schema: ERDSchema): (relation: Relation) => string {
  const { nameOf } = createTableNaming(schema.entities);
  const toName = (tableId: string, columnId: string) => {
    const column = getTablesById(schema.entities).get(tableId)?.columns.find(({ id }) => id === columnId);
    return `${nameOf(tableId)}.${column?.name}`;
  };
  return (relation) => {
    const { childEntityId, childColumnId, parentEntityId, parentColumnId } = getRelationFlow(relation, schema);
    return `${toName(childEntityId, childColumnId)} -> ${toName(parentEntityId, parentColumnId)}`;
  };
}

/** The number of letters to change to turn one text into the other. */
function getDistance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) {
      next.push(Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)));
    }
    row = next;
  }
  return row[b.length];
}

/** Completes an error about an unknown name with the ones that were probably meant. */
export function suggestNames(name: string, known: readonly string[], more: string): string {
  if (known.length === 0) return "There are none yet.";
  const wanted = normName(name);
  const similar = known
    .map((candidate) => {
      const other = normName(candidate);
      const isPart = other.includes(wanted) || wanted.includes(other);
      return { candidate, distance: isPart ? 0 : getDistance(wanted, other) };
    })
    .filter(({ distance }) => distance <= Math.max(1, Math.floor(wanted.length / 3)))
    .sort((a, b) => a.distance - b.distance)
    .slice(0, MAX_SUGGESTIONS)
    .map(({ candidate }) => oneLine(candidate));
  if (similar.length > 0) return `Similar names: ${similar.join(", ")}.`;
  return known.length <= MAX_LISTED ? `Known names: ${known.map(oneLine).join(", ")}.` : more;
}

/** JSON also permits invisible characters and short escapes such as \n. */
function exactName(name: string): string {
  return '"' + Array.from(name, (char) => {
    if (!/[\p{Cc}\p{DI}\u2028\u2029]/u.test(char)) return JSON.stringify(char).slice(1, -1);
    return char.split("").map((unit) => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0")).join("");
  }).join("") + '"';
}

/** A name for an answer: on one line, or exactly, as a JSON string, if that line would lead to something else or to several. */
function toTitle(name: string, find: (name: string) => string | undefined): string {
  const line = oneLine(name);
  return line === name || find(line) === name ? line : exactName(name);
}

export function createTableTitles(entities: readonly Entity[], { nameOf, find } = createTableNaming(entities)): (id: string) => string {
  return (id) => toTitle(nameOf(id)!, (name) => {
    const table = find(name);
    return table && nameOf(table.id);
  });
}

export function toColumnTitle(name: string, { columns }: Entity): string {
  return toTitle(name, (line) => {
    const alike = matchColumns(columns, line);
    return alike.length === 1 ? alike[0].name : undefined;
  });
}

export function uniqueMatch<T>(matches: T[], nameOf: (item: T) => string): T | undefined {
  if (matches.length > 1) {
    throw new Error("Several names look alike. Use one of these exact names: " + matches.map(nameOf).map(exactName).join(", "));
  }
  return matches[0];
}
