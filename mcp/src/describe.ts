import { serializeSharedView } from "../../client/src/core/share/viewUrl";
import { groupByDomain, resolveDomains, type Domain, type DomainGroup } from "../../client/src/core/model/domains";
import { getNeighborhood, getRelationFlow, isSuggestion } from "../../client/src/core/model/graph";
import { getPrimaryKeyColumns } from "../../client/src/core/model/keys";
import { createTableNaming } from "../../client/src/core/model/tableNaming";
import type { Column, Entity, ERDSchema, Relation } from "../../client/src/core/model/types";
import { findTable } from "./edit";
import { createTableTitles, suggestNames, toColumnTitle } from "./names";
import { countOf, listUpTo, oneLine, takeUpTo } from "./text";

/** About 10,000 tokens. Claude Code, for one, refuses answers of more than 25,000. */
const MAX_LENGTH = 30_000;
const CARDINALITY = { "1 : N": "N:1", "1 : 1": "1:1", "N : M": "N:M" } as const;

const quoted = (text: string | undefined) => (text ? ` "${oneLine(text)}"` : "");

/** The project as text that takes few tokens and still says everything an SQL file does. */
export class SchemaDescription {
  readonly #schema: ERDSchema;
  readonly #naming: ReturnType<typeof createTableNaming>;
  readonly #tableNames: ReadonlyMap<string, string>;
  readonly #domains: ReadonlyMap<string, Domain>;
  readonly #groups: DomainGroup[];
  /** By the ids of table and column: what the column refers to. */
  readonly #references = new Map<string, string[]>();
  /** By the id of a table: which columns refer to it. */
  readonly #referrers = new Map<string, string[]>();

  constructor(schema: ERDSchema) {
    this.#schema = schema;
    this.#naming = createTableNaming(schema.entities);
    const titleOf = createTableTitles(schema.entities, this.#naming);
    this.#tableNames = new Map(schema.entities.map(({ id }) => [id, titleOf(id)]));
    this.#domains = resolveDomains(schema.entities);
    this.#groups = groupByDomain(schema.entities, this.#domains);
    const columnNames = new Map(schema.entities.flatMap((entity) =>
      entity.columns.map((column) => [JSON.stringify([entity.id, column.id]), toColumnTitle(column.name, entity)] as const)));
    const add = (map: Map<string, string[]>, key: string, item: string) => {
      const list = map.get(key);
      if (list) list.push(item);
      else map.set(key, [item]);
    };
    for (const relation of schema.relations) {
      const { childEntityId, childColumnId, parentEntityId, parentColumnId, label } = getRelationFlow(relation, schema);
      const [child, parent] = [JSON.stringify([childEntityId, childColumnId]), JSON.stringify([parentEntityId, parentColumnId])];
      const parentName = `${this.#tableNames.get(parentEntityId)}.${columnNames.get(parent)}`;
      const status = isSuggestion(relation) ? ["suggestion, not confirmed"] : [];
      const details = [CARDINALITY[label], ...describeActions(relation), ...status];
      add(this.#references, child, `-> ${parentName} (${details.join(", ")})`);
      add(this.#referrers, parentEntityId, `${this.#tableNames.get(childEntityId)}.${columnNames.get(child)} -> ${columnNames.get(parent)}${status.map((text) => ` (${text})`).join("")}`);
    }
  }

  resolveName(name: string): string {
    return this.#naming.nameOf(findTable(this.#schema, name, this.#naming).id)!;
  }

  /** The tables with these names and those near them, or the ones of a domain. */
  select({ tables, domain, depth = 0 }: { tables?: readonly string[]; domain?: string; depth?: number }): Entity[] {
    const ids = new Set<string>();
    for (const name of tables ?? []) {
      const table = findTable(this.#schema, name, this.#naming);
      getNeighborhood(this.#schema, table.id, depth).entityIds.forEach((id) => ids.add(id));
    }
    if (domain !== undefined) {
      const wanted = domain.trim().toLowerCase();
      const group = this.#groups.find(({ domain: { key, label } }) => key.toLowerCase() === wanted || label.toLowerCase() === wanted);
      if (!group) throw new Error(`There is no domain "${oneLine(domain)}". ${suggestNames(domain, this.#groups.map(({ domain: { label } }) => label), "read_schema without a choice shows all.")}`);
      group.entities.forEach(({ id }) => ids.add(id));
    }
    return this.#schema.entities.filter(({ id }) => ids.has(id));
  }

  describeTables(tables: readonly Entity[], maxLength = MAX_LENGTH): string {
    const blocks: string[] = [];
    let length = 0;
    for (const table of tables) {
      const block = this.#describeTable(table);
      length += block.length + 2;
      if (length > maxLength && blocks.length > 0) break;
      blocks.push(block);
    }
    const missing = tables.slice(blocks.length).map(({ id }) => this.#tableNames.get(id)!);
    if (missing.length > 0) blocks.push(`Not shown, because this would be too long: ${listUpTo(missing)}`);
    return blocks.join("\n\n");
  }

  /** Everything if that is short enough, or else the names of the tables by domain, with their comments if there is room. */
  describeAll(): string {
    const { entities } = this.#schema;
    if (entities.length === 0) return "The project has no tables yet.";
    const full = entities.map((table) => this.#describeTable(table)).join("\n\n");
    if (full.length <= MAX_LENGTH) return full;
    const listTables = (nameTable: (table: Entity) => string, maxLength: number) => [
      "The project is too large to show at once. These are its tables by domain. Read the ones you need with `tables` or `domain`, or find them with search_schema.",
      ...this.#groups.map(({ domain, entities: tables }) => `${oneLine(domain.label)} (${tables.length}): ${listUpTo(tables.map(nameTable), maxLength)}`),
    ].join("\n\n");
    const nameOf = ({ id }: Entity) => this.#tableNames.get(id)!;
    const withComments = listTables((table) => nameOf(table) + quoted(table.comment), Infinity);
    return withComments.length <= MAX_LENGTH ? withComments : listTables(nameOf, Math.max(200, Math.floor(MAX_LENGTH / this.#groups.length)));
  }

  /**
   * Tables and columns whose name, comment or type has all the words. For a column
   * some of them can stand in its table, as in "orders status" or "orders.status".
   */
  search(query: string): string {
    const normalize = (...texts: Array<string | undefined>) => texts.join(" ").normalize("NFC").toLowerCase();
    const words = normalize(query).split(/[\s.]+/).filter(Boolean);
    const found = this.#schema.entities.flatMap((table) => {
      const name = this.#tableNames.get(table.id)!;
      const tableText = normalize(table.name, table.comment);
      const missing = words.filter((word) => !tableText.includes(word));
      const columns = table.columns.filter((column) => {
        const text = normalize(column.name, column.comment, column.type);
        return missing.every((word) => text.includes(word)) && words.some((word) => text.includes(word));
      });
      return [
        ...(missing.length === 0 ? [`${name}${quoted(table.comment)} (table, ${countOf(table.columns.length, "column")})`] : []),
        ...columns.map((column) => `${name}.${this.#describeColumn(table, column)}`),
      ];
    });
    if (found.length === 0) return `Nothing contains "${oneLine(query)}".`;
    const shown = takeUpTo(found, MAX_LENGTH);
    const title = shown.length < found.length
      ? `${found.length} found. These are the first ${shown.length}. Add a word, such as a part of the table name, to see the others:`
      : `${found.length} found:`;
    return [title, ...shown].join("\n");
  }

  #describeTable(table: Entity): string {
    const referrers = this.#referrers.get(table.id);
    return [
      `## ${this.#tableNames.get(table.id)}${quoted(table.comment)} [${oneLine(this.#domains.get(table.id)!.label)}${table.status ? `, ${table.status}` : ""}]`,
      ...table.columns.map((column) => `- ${this.#describeColumn(table, column)}`),
      ...(referrers ? [`Referenced by ${listUpTo(referrers)}`] : []),
    ].join("\n");
  }

  #describeColumn(table: Entity, column: Column): string {
    const references = this.#references.get(JSON.stringify([table.id, column.id])) ?? [];
    const key = getPrimaryKeyColumns(table.columns);
    return [
      toColumnTitle(column.name, table),
      oneLine(column.type),
      ...(column.isPrimaryKey ? [key.length > 1 ? `PK(${key.indexOf(column) + 1} of ${key.length})` : "PK"] : []),
      ...(column.nullable || column.isPrimaryKey ? [] : ["NOT NULL"]),
      ...(column.isUnique && !column.isPrimaryKey ? ["UNIQUE"] : []),
      ...(column.isAutoIncrement ? ["AUTO_INCREMENT"] : []),
      ...(column.defaultValue ? [`DEFAULT ${oneLine(column.defaultValue)}`] : []),
      // A foreign key that the project knows of but cannot draw, for example one over two columns.
      ...(column.isForeignKey && references.length === 0 ? ["FK"] : references),
    ].join(" ") + quoted(column.comment);
  }
}

function describeActions({ onDelete, onUpdate }: Relation): string[] {
  return [...(onDelete ? [`ON DELETE ${onDelete}`] : []), ...(onUpdate ? [`ON UPDATE ${onUpdate}`] : [])];
}

/** Where a person sees the project, or one table of it. */
export function linkTo(appUrl: URL, project: string, table?: string): string {
  return `${appUrl.origin}/?${serializeSharedView({ project, focus: table })}`;
}
