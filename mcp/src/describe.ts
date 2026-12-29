import { serializeSharedView } from "../../client/src/core/share/viewUrl";
import { normalizeSingleLineText } from "../../client/src/core/generator/ddl";
import { isSuggestion } from "../../client/src/core/merge/diff";
import { groupByDomain, resolveDomains, type Domain, type DomainGroup } from "../../client/src/core/model/domains";
import { getNeighborhood, getRelationFlow } from "../../client/src/core/model/graph";
import { getPrimaryKeyColumns } from "../../client/src/core/model/keys";
import { createTableNaming } from "../../client/src/core/model/tableNaming";
import type { Column, Entity, ERDSchema, Relation } from "../../client/src/core/model/types";
import { findTable } from "./edit";
import { suggestNames } from "./names";

/** About 10,000 tokens. Claude Code, for one, refuses answers of more than 25,000. */
const MAX_LENGTH = 30_000;
const CARDINALITY = { "1 : N": "N:1", "1 : 1": "1:1", "N : M": "N:M" } as const;

/** Texts of a project come from anywhere, so they must not look like lines of this description. */
const oneLine = (text: string) => normalizeSingleLineText(text).trim();
const quoted = (text: string | undefined) => (text ? ` "${oneLine(text)}"` : "");

/** `items` as far as they are shorter than `maxLength`, and how many are left. */
export function listUpTo(items: readonly string[], maxLength = 2_000, separator = ", "): string {
  let length = 0;
  const count = items.findIndex((item) => (length += item.length + separator.length) > maxLength);
  if (count === -1) return items.join(separator);
  const shown = items.slice(0, Math.max(1, count));
  const rest = items.length - shown.length;
  return [...shown, ...(rest > 0 ? [`and ${rest} more`] : [])].join(separator);
}

/** The project as text that takes few tokens and still says everything an SQL file does. */
export class SchemaDescription {
  readonly #schema: ERDSchema;
  readonly #tableNames: ReadonlyMap<string, string>;
  readonly #domains: ReadonlyMap<string, Domain>;
  readonly #groups: DomainGroup[];
  /** By the ids of table and column: what the column refers to. */
  readonly #references = new Map<string, string[]>();
  /** By the id of a table: which columns refer to it. */
  readonly #referrers = new Map<string, string[]>();

  constructor(schema: ERDSchema) {
    this.#schema = schema;
    const { nameOf } = createTableNaming(schema.entities);
    this.#tableNames = new Map(schema.entities.map(({ id }) => [id, oneLine(nameOf(id)!)]));
    this.#domains = resolveDomains(schema.entities);
    this.#groups = groupByDomain(schema.entities, this.#domains);
    const columnNames = new Map(schema.entities.flatMap((entity) =>
      entity.columns.map((column) => [JSON.stringify([entity.id, column.id]), oneLine(column.name)] as const)));
    const add = (map: Map<string, string[]>, key: string, item: string) => {
      const list = map.get(key);
      if (list) list.push(item);
      else map.set(key, [item]);
    };
    for (const relation of schema.relations) {
      const { childEntityId, childColumnId, parentEntityId, parentColumnId, label } = getRelationFlow(relation, schema);
      const [child, parent] = [JSON.stringify([childEntityId, childColumnId]), JSON.stringify([parentEntityId, parentColumnId])];
      const parentName = `${this.#tableNames.get(parentEntityId)}.${columnNames.get(parent)}`;
      const details = [CARDINALITY[label], ...describeActions(relation), ...(isSuggestion(relation) ? ["suggestion, not confirmed"] : [])];
      add(this.#references, child, `-> ${parentName} (${details.join(", ")})`);
      add(this.#referrers, parentEntityId, `${this.#tableNames.get(childEntityId)}.${columnNames.get(child)} -> ${columnNames.get(parent)}`);
    }
  }

  /** Which tables an answer is about. All of them without a choice. */
  select({ tables, domain, depth = 0 }: { tables?: readonly string[]; domain?: string; depth?: number }): Entity[] {
    const ids = new Set<string>();
    for (const name of tables ?? []) {
      const table = findTable(this.#schema, name);
      getNeighborhood(this.#schema, table.id, depth).entityIds.forEach((id) => ids.add(id));
    }
    if (domain !== undefined) {
      const wanted = domain.trim().toLowerCase();
      const group = this.#groups.find(({ domain: { key, label } }) => key.toLowerCase() === wanted || label.toLowerCase() === wanted);
      if (!group) throw new Error(`There is no domain "${domain}". ${suggestNames(domain, this.#groups.map(({ domain: { label } }) => label), "read_schema without a choice shows all.")}`);
      group.entities.forEach(({ id }) => ids.add(id));
    }
    return tables || domain !== undefined ? this.#schema.entities.filter(({ id }) => ids.has(id)) : this.#schema.entities;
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

  /** Everything if that is short enough, or else the names of the tables by domain. */
  describeAll(): string {
    const { entities } = this.#schema;
    if (entities.length === 0) return "The project has no tables yet.";
    const full = entities.map((table) => this.#describeTable(table)).join("\n\n");
    if (full.length <= MAX_LENGTH) return full;
    const maxLength = Math.max(200, Math.floor(MAX_LENGTH / this.#groups.length));
    return [
      "The project is too large to show at once. These are its tables by domain. Read the ones you need with `tables` or `domain`, or find them with search_schema.",
      ...this.#groups.map(({ domain, entities: tables }) =>
        `${domain.label} (${tables.length}): ${listUpTo(tables.map(({ id }) => this.#tableNames.get(id)!), maxLength)}`),
    ].join("\n\n");
  }

  /** Tables and columns whose name, comment or type has all the words. */
  search(query: string): string[] {
    const words = query.normalize("NFC").toLowerCase().split(/\s+/).filter(Boolean);
    const matches = (...texts: Array<string | undefined>) => {
      const text = texts.join(" ").normalize("NFC").toLowerCase();
      return words.every((word) => text.includes(word));
    };
    return this.#schema.entities.flatMap((table) => {
      const name = this.#tableNames.get(table.id)!;
      return [
        ...(matches(table.name, table.comment) ? [`${name}${quoted(table.comment)} (table, ${table.columns.length} columns)`] : []),
        ...table.columns
          .filter((column) => matches(column.name, column.comment, column.type))
          .map((column) => `${name}.${this.#describeColumn(table, column)}`),
      ];
    });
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
      oneLine(column.name),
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

export function countOf(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** Where a person sees the project, or one table of it. */
export function linkTo(appUrl: URL, project: string, table?: string): string {
  return `${appUrl.origin}/?${serializeSharedView({ project, focus: table })}`;
}
