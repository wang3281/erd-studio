import type { SQLDialect } from "../product/sql";
import { createColumn, createDiagram, createEntity, createRelation, spread, type Diagram, type ReferentialAction, type Relation, type Table } from "../product/mcp";

/** Reserve all real names and ordinary numbers before replacing collisions. */
export function tableTitles(tables: readonly { name: string }[]): string[] {
  const real = new Set(tables.map(({ name }) => name));
  const counts = new Map<string, number>();
  const titles = tables.map(({ name }) => {
    const n = (counts.get(name) ?? 0) + 1;
    counts.set(name, n);
    return n === 1 ? name : name + "~" + n;
  });
  return titles.map((title, index) => {
    const { name } = tables[index];
    if (title === name || !real.has(title)) return title;
    let n = counts.get(name)!;
    do { n++; } while (real.has(name + "~" + n));
    counts.set(name, n);
    return name + "~" + n;
  });
}

/** One step of `edit_schema`, with the fields that its description names. */
export interface Operation {
  op: string;
  table?: string;
  column?: string;
  new_name?: string;
  comment?: string;
  domain?: string;
  color?: string;
  status?: string;
  columns?: NewColumn[];
  type?: string;
  nullable?: boolean;
  primary_key?: boolean;
  unique?: boolean;
  auto_increment?: boolean;
  default?: string;
  after?: string;
  to_table?: string;
  to_column?: string;
  cardinality?: "N:1" | "1:1" | "N:M";
  on_delete?: ReferentialAction | "NONE";
  on_update?: ReferentialAction | "NONE";
}
type ColumnFields = Pick<Operation, "type" | "nullable" | "primary_key" | "unique" | "auto_increment" | "default" | "comment">;
export type NewColumn = ColumnFields & { name: string; type: string };

export interface OwnColumn {
  name: string;
  type: string;
  isRequired: boolean;
  isUnique: boolean;
  isCounter: boolean;
  defaultValue?: string;
  comment?: string;
  /** Somebody has marked it as a foreign key that is not drawn, so the mark says nothing here. */
  hasOwnMark?: boolean;
  /** What the project calls it inside, once it has been seen. It stays the same for as long as it is the same column. */
  id?: string;
}

export interface OwnTable {
  name: string;
  comment?: string;
  domain?: string;
  color?: string;
  status?: string;
  columns: OwnColumn[];
  key: OwnColumn[];
  /** Nobody has said in which order the columns of the key are. */
  isKeyOrderOpen?: boolean;
  id?: string;
}

export interface OwnRelation {
  child: OwnColumn;
  parent: OwnColumn;
  cardinality: "N:1" | "1:1" | "N:M";
  onDelete?: ReferentialAction;
  onUpdate?: ReferentialAction;
  /** Undefined if nobody has said it: an update of a suggestion. */
  isConfirmed: boolean | undefined;
  /** A suggestion that somebody has answered with a relation the other way round. Nobody has said what becomes of it. */
  isOptional?: boolean;
  /** Somebody drew it from the parent to the child. */
  startsAtParent?: boolean;
  id?: string;
}

/**
 * What an operation has to do by the description of the tool. "unclear" is what the description does not
 * settle, such as a relation from a column to itself. Such an operation can succeed or fail.
 */
type Verdict = "right" | "wrong" | "unclear";
class Wrong extends Error {}
class Unclear extends Error {}

const ACTIONS = { on_delete: "onDelete", on_update: "onUpdate" } as const;
/** The fields of each operation, as the description lists them: those that it needs, and the others. */
const COLUMN_FIELDS = "type nullable primary_key unique auto_increment default comment after".split(" ");
const FIELDS: Record<string, [needed: string[], others: string[]]> = {
  add_table: [["table"], ["comment", "domain", "color", "status", "columns"]],
  update_table: [["table"], ["new_name", "comment", "domain", "color", "status"]],
  delete_table: [["table"], []],
  add_column: [["table", "column", "type"], COLUMN_FIELDS],
  update_column: [["table", "column"], ["new_name", ...COLUMN_FIELDS]],
  delete_column: [["table", "column"], []],
  add_relation: [["table", "column", "to_table"], ["to_column", "cardinality", "on_delete", "on_update"]],
  update_relation: [["table", "column", "to_table"], ["to_column", "cardinality", "on_delete", "on_update"]],
  delete_relation: [["table", "column", "to_table"], ["to_column"]],
  auto_layout: [[], []],
};

const fold = (name: string) => name.normalize("NFC").toLowerCase();

/**
 * The guard's own account of a project. It knows the operations from the description of the tool
 * and nothing of how the app stores them. Equal names in here are different objects.
 */
export class Ledger {
  tables: OwnTable[] = [];
  relations: OwnRelation[] = [];

  copy(): Ledger { return Object.assign(new Ledger(), structuredClone({ tables: this.tables, relations: this.relations })); }

  nameOf(table: OwnTable): string {
    return tableTitles(this.tables)[this.tables.indexOf(table)];
  }
  ownerOf(column: OwnColumn): OwnTable { return this.tables.find(({ columns }) => columns.includes(column))!; }

  /** Applies the operations of one call. If one is wrong, nothing has changed. */
  applyAll(operations: readonly Operation[]): Verdict {
    const next = this.copy();
    try {
      for (const operation of operations) next.apply(operation);
    } catch (error) {
      if (error instanceof Wrong) return "wrong";
      if (error instanceof Unclear) return "unclear";
      throw error;
    }
    Object.assign(this, next);
    return "right";
  }

  private apply(operation: Operation): void {
    const [needed, others] = FIELDS[operation.op] ?? [[], []];
    if (!(operation.op in FIELDS)) throw new Wrong();
    const given = Object.keys(operation).filter((field) => field !== "op");
    if (needed.some((field) => !given.includes(field))) throw new Wrong();
    // The description names the fields of each operation, and not what becomes of others.
    if (given.some((field) => !needed.includes(field) && !others.includes(field))) throw new Unclear();
    if (operation.op.startsWith("update") && !given.some((field) => others.includes(field) && field !== "to_column")) throw new Unclear();
    switch (operation.op) {
      case "add_table": return this.addTable(operation);
      case "update_table": return this.updateTable(operation);
      case "delete_table": {
        const table = this.findTable(operation.table!);
        this.tables = this.tables.filter((other) => other !== table);
        return this.dropRelationsOf(table.columns);
      }
      case "add_column": return this.addColumn(operation);
      case "update_column": return this.updateColumn(operation);
      case "delete_column": {
        const table = this.findTable(operation.table!);
        const column = this.findColumn(table, operation.column!);
        table.columns = table.columns.filter((other) => other !== column);
        this.setKey(table, table.key.filter((other) => other !== column));
        return this.dropRelationsOf([column]);
      }
      case "add_relation": return this.addRelation(operation);
      case "update_relation": return this.updateRelation(operation);
      case "delete_relation": {
        const relation = this.findRelation(operation);
        this.relations = this.relations.filter((other) => other !== relation);
      }
    }
  }

  private findTable(name: string): OwnTable {
    const table = this.tables.find((candidate) => this.nameOf(candidate) === name);
    if (table) return table;
    // The description does not say whether capitals matter in a name.
    throw this.tables.some((candidate) => fold(this.nameOf(candidate)) === fold(name)) ? new Unclear() : new Wrong();
  }
  private findColumn(table: OwnTable, name: string): OwnColumn {
    const column = table.columns.find((candidate) => candidate.name === name);
    if (column) return column;
    throw table.columns.some((candidate) => fold(candidate.name) === fold(name)) ? new Unclear() : new Wrong();
  }
  private expectFree(name: string, others: readonly { name: string }[]): void {
    if (others.some((other) => other.name === name)) throw new Wrong();
    if (others.some((other) => fold(other.name) === fold(name))) throw new Unclear();
  }

  private setKey(table: OwnTable, key: OwnColumn[], isOrderOpen = table.isKeyOrderOpen): void {
    table.key = key;
    table.isKeyOrderOpen = isOrderOpen && key.length > 1;
    for (const column of key) column.isRequired = true;
  }

  private createColumn({ name, type, nullable, primary_key, unique, auto_increment, default: value, comment }: NewColumn): OwnColumn {
    // The key column is NOT NULL in the end, see `checkKeys`. Whether the operation fails is nowhere said.
    if (nullable && primary_key) throw new Unclear();
    return { name, type, isRequired: nullable === false, isUnique: !!unique, isCounter: !!auto_increment, defaultValue: value || undefined, comment: comment || undefined };
  }

  private describeTable(table: OwnTable, { comment, domain, color, status }: Operation): void {
    if (comment !== undefined) table.comment = comment || undefined;
    if (domain !== undefined) table.domain = domain || undefined;
    if (color !== undefined) table.color = color || undefined;
    if (status !== undefined) table.status = status === "none" ? undefined : status;
  }
  private addTable(operation: Operation): void {
    this.expectFree(operation.table!, this.tables);
    const table: OwnTable = { name: operation.table!, columns: [], key: [] };
    const definitions = operation.columns ?? [];
    for (const definition of definitions) {
      this.expectFree(definition.name, table.columns);
      table.columns.push(this.createColumn(definition));
    }
    this.setKey(table, table.columns.filter((_, index) => definitions[index].primary_key));
    this.describeTable(table, operation);
    this.tables.push(table);
  }
  private updateTable(operation: Operation): void {
    const table = this.findTable(operation.table!);
    if (operation.new_name !== undefined) {
      this.expectFree(operation.new_name, this.tables.filter((other) => other !== table));
      table.name = operation.new_name;
    }
    this.describeTable(table, operation);
  }

  private place(table: OwnTable, column: OwnColumn, after: string | undefined): void {
    if (after === undefined) return;
    const others = table.columns.filter((other) => other !== column);
    if (after === column.name) throw new Unclear();
    const at = after === "" ? 0 : others.indexOf(this.findColumn({ ...table, columns: others }, after)) + 1;
    table.columns = [...others.slice(0, at), column, ...others.slice(at)];
    // Whether the key follows the columns is nowhere said.
    if (table.key.length > 1 && table.key.includes(column)) table.isKeyOrderOpen = true;
  }
  private addColumn({ op: _op, table: tableName, column: name, after, ...definition }: Operation): void {
    const table = this.findTable(tableName!);
    this.expectFree(name!, table.columns);
    const column = this.createColumn({ name: name!, ...definition } as NewColumn);
    table.columns = [...table.columns, column];
    if (definition.primary_key) this.setKey(table, [...table.key, column], true);
    this.place(table, column, after);
  }
  private updateColumn(operation: Operation): void {
    const table = this.findTable(operation.table!);
    const column = this.findColumn(table, operation.column!);
    const { new_name, type, nullable, primary_key, unique, auto_increment, default: value, comment, after } = operation;
    const isInKey = primary_key ?? table.key.includes(column);
    if (nullable && isInKey) throw new Unclear();
    if (new_name !== undefined) {
      this.expectFree(new_name, table.columns.filter((other) => other !== column));
      column.name = new_name;
    }
    if (type !== undefined) column.type = type;
    if (unique !== undefined) column.isUnique = unique;
    if (auto_increment !== undefined) column.isCounter = auto_increment;
    if (value !== undefined) column.defaultValue = value || undefined;
    if (comment !== undefined) column.comment = comment || undefined;
    if (isInKey && !table.key.includes(column)) this.setKey(table, [...table.key, column], true);
    if (!isInKey && table.key.includes(column)) this.setKey(table, table.key.filter((other) => other !== column));
    // As in a database, a column that leaves the key stays NOT NULL.
    if (nullable !== undefined) column.isRequired = !nullable;
    this.place(table, column, after);
  }

  private findEnds({ table, column, to_table, to_column }: Operation): { child: OwnColumn; parent: OwnColumn } {
    const child = this.findColumn(this.findTable(table!), column!);
    const target = this.findTable(to_table!);
    // Then "the primary key of to_table" is no column, or several, and a relation joins one.
    if (to_column === undefined && target.key.length !== 1) throw new Wrong();
    return { child, parent: to_column === undefined ? target.key[0] : this.findColumn(target, to_column) };
  }
  private listBetween(a: OwnColumn, b: OwnColumn): OwnRelation[] {
    const found = this.relations.filter(({ child, parent }) => (child === a && parent === b) || (child === b && parent === a));
    if (found.some(({ isOptional }) => isOptional)) throw new Unclear();
    return found;
  }
  private findRelation(operation: Operation): OwnRelation {
    const { child, parent } = this.findEnds(operation);
    const [relation] = this.listBetween(child, parent);
    if (!relation) throw new Wrong();
    // Named by the wrong end.
    if (relation.child !== child) throw new Unclear();
    return relation;
  }
  private setActions(relation: OwnRelation, operation: Operation): void {
    for (const [field, own] of Object.entries(ACTIONS) as ["on_delete", "onDelete"][]) {
      const action = operation[field];
      if (action !== undefined) relation[own] = action === "NONE" ? undefined : action;
    }
  }
  private addRelation(operation: Operation): void {
    const { child, parent } = this.findEnds(operation);
    if (child === parent) throw new Unclear();
    const [known] = this.listBetween(child, parent);
    if (known && known.isConfirmed !== false) throw new Unclear();
    const isTurned = known && known.child !== child;
    if (isTurned && known.cardinality !== "N:1" && !operation.cardinality) throw new Unclear();
    if (isTurned) known.isOptional = true;
    const relation: OwnRelation = known && !isTurned ? known : { child, parent, cardinality: "N:1", isConfirmed: true };
    if (relation !== known) this.relations.push(relation);
    relation.isConfirmed = true;
    relation.cardinality = operation.cardinality ?? relation.cardinality;
    this.setActions(relation, operation);
  }
  private updateRelation(operation: Operation): void {
    const relation = this.findRelation(operation);
    if (relation.isConfirmed === false) relation.isConfirmed = undefined;
    relation.cardinality = operation.cardinality ?? relation.cardinality;
    this.setActions(relation, operation);
  }
  private dropRelationsOf(columns: readonly OwnColumn[]): void {
    this.relations = this.relations.filter(({ child, parent }) => !columns.includes(child) && !columns.includes(parent));
  }

  // ---- What it says of a project ----

  /**
   * One line for each thing that the account knows. What is open has no line in here, and
   * `differ` leaves it out of the project too.
   */
  describe(): string[] {
    return describe({
      tables: this.tables.map((table) => ({ ...table, title: this.nameOf(table), key: table.isKeyOrderOpen ? sortByName(table.key) : table.key, marks: this.listMarks(table) })),
      relations: this.relations.filter(({ isOptional }) => !isOptional).map((relation) => ({ ...relation, isConfirmed: relation.isConfirmed ?? "open" })),
      titleOf: (column) => this.titleOf(column),
    });
  }
  titleOf(column: OwnColumn): string { return `${this.nameOf(this.ownerOf(column))}.${column.name}`; }

  /** Whether each column has to have the mark of a foreign key. "open" if nobody has said it. */
  private listMarks(table: OwnTable): (boolean | "open")[] {
    return table.columns.map((column) => {
      const own = this.relations.filter(({ child, cardinality }) => child === column && cardinality !== "N:M");
      if (column.hasOwnMark) return "open";
      if (own.some(({ isConfirmed }) => isConfirmed === true)) return true;
      return own.some(({ isConfirmed }) => isConfirmed === undefined) ? "open" : false;
    });
  }

  /** What the stored project lacks (-) and what it has too much (+). */
  differ(diagram: Diagram): string[] {
    const stored = readStored(diagram);
    if (typeof stored === "string") return [stored];
    const own = new Map(this.tables.map((table) => [this.nameOf(table), table]));
    for (const table of stored.tables) {
      const known = own.get(table.title);
      if (!known) continue;
      if (known.isKeyOrderOpen) table.key = sortByName(table.key);
      const marks = this.listMarks(known);
      table.marks = table.marks.map((mark, index) => (marks[index] === "open" ? "open" : mark));
    }
    const pair = (names: string[]) => names.toSorted().join();
    const open = new Set(this.relations.filter(({ isConfirmed }) => isConfirmed === undefined).map(({ child, parent }) => pair([child, parent].map((column) => this.titleOf(column)))));
    for (const relation of stored.relations) if (open.has(pair([relation.child, relation.parent].map(stored.titleOf)))) relation.isConfirmed = "open";
    const optional = this.relations.filter(({ isOptional }) => isOptional).map(({ child, parent }) => `relation ${this.titleOf(child)} -> ${this.titleOf(parent)} `);
    const [expected, actual] = [this.describe(), describe(stored).filter((line) => !(line.endsWith(" suggested") && optional.some((start) => line.startsWith(start))))];
    return [...missingFrom(actual, expected).map((line) => `- ${line}`), ...missingFrom(expected, actual).map((line) => `+ ${line}`)];
  }

  /**
   * Law: what has been changed is still the same table, column or relation, so that the changes of people who have it open
   * go together with this one. Remembers what it sees for the first time.
   */
  followIds(diagram: Diagram): string[] {
    const problems: string[] = [];
    const follow = (what: string, own: { id?: string }, id: string | undefined) => {
      if (own.id !== undefined && id !== undefined && own.id !== id) problems.push(`${what} is another one than before`);
      own.id = id;
    };
    const tables = new Map(tableTitles(diagram.entities).map((title, i) => [title, diagram.entities[i]]));
    for (const table of this.tables) {
      const stored = tables.get(this.nameOf(table));
      follow(`the table ${this.nameOf(table)}`, table, stored?.id);
      for (const column of table.columns) follow(`the column ${this.nameOf(table)}.${column.name}`, column, stored?.columns.find(({ name }) => name === column.name)?.id);
    }
    for (const relation of this.relations) {
      const ends = [relation.child.id, relation.parent.id].toSorted().join();
      follow("a relation", relation, diagram.relations.find(({ sourceColumnId, targetColumnId }) => [sourceColumnId, targetColumnId].toSorted().join() === ends)?.id);
    }
    return problems;
  }

  /** The project as other people could have stored it. */
  draw(name: string): Diagram {
    const marks = new Set(this.tables.flatMap((table) => table.columns.filter((column, index) => this.listMarks(table)[index] === true || column.hasOwnMark)));
    const ids = new Map<OwnColumn, { table: string; column: string }>();
    const tables = this.tables.map((own): Table => {
      const isInOrder = own.key.every((column, index) => own.columns.filter((other) => own.key.includes(other))[index] === column);
      const columns = own.columns.map((column) => ({
        ...createColumn({
          name: column.name, type: column.type, nullable: !column.isRequired, isPrimaryKey: own.key.includes(column), isForeignKey: marks.has(column),
          isUnique: column.isUnique, isAutoIncrement: column.isCounter, defaultValue: column.defaultValue, comment: column.comment,
        }),
        ...(own.key.includes(column) && !isInOrder ? { primaryKeyPosition: own.key.indexOf(column) + 1 } : {}),
      }));
      const table = createEntity({ name: own.name, comment: own.comment, domain: own.domain, headerColor: own.color, status: own.status as "new", columns });
      own.columns.forEach((column, index) => ids.set(column, { table: table.id, column: columns[index].id }));
      return table;
    });
    const relations = this.relations.map(({ child, parent, cardinality, onDelete, onUpdate, isConfirmed, startsAtParent }, index): Relation => {
      const [source, target] = (startsAtParent ? [parent, child] : [child, parent]).map((column) => ids.get(column)!);
      return createRelation({
        sourceEntityId: source.table, sourceColumnId: source.column, targetEntityId: target.table, targetColumnId: target.column,
        cardinality: startsAtParent && cardinality === "N:1" ? "1:N" : cardinality, onDelete, onUpdate,
        source: isConfirmed ? (startsAtParent ? "manual" : "ddl") : index % 2 ? "ai" : "inferred",
      });
    });
    return spread(createDiagram(name, tables, relations));
  }

  /** Whether every database has to take it: only types that both have, and foreign keys that both allow. */
  isForDatabases(): boolean {
    const isAlone = (column: OwnColumn) => { const { key } = this.ownerOf(column); return key.length === 1 && key[0] === column; };
    const names = this.tables.map(({ name }) => fold(name));
    if (new Set(names).size < names.length) return false;
    const isTypical = (table: OwnTable) => table.columns.length > 0 && table.columns.filter(({ isCounter }) => isCounter).length < 2 && table.columns.every((column) => {
      const defaults = DEFAULTS[column.type];
      if (!defaults || (column.defaultValue !== undefined && !defaults.includes(column.defaultValue))) return false;
      return !column.isCounter || (column.type === "integer" && isAlone(column) && column.defaultValue === undefined);
    });
    return this.tables.every(isTypical) && this.relations.every(({ child, parent, cardinality, isConfirmed, isOptional }) =>
      isConfirmed !== undefined && !isOptional && (cardinality === "N:M" || (child.type === parent.type && (parent.isUnique || isAlone(parent)) && !child.isCounter)));
  }

  /** The tables whose key has an order that nobody has said. */
  listOpenKeys(): string[] { return this.tables.filter(({ isKeyOrderOpen }) => isKeyOrderOpen).map(({ name }) => name); }

  /** The guard's own SQL for the same tables. The database says what both scripts create. */
  writeSQL(dialect: SQLDialect): string {
    const sign = dialect === "mysql" ? "`" : '"';
    const quote = ({ name }: { name: string }) => `${sign}${name.replaceAll(sign, sign + sign)}${sign}`;
    const isMySQL = dialect === "mysql";
    const text = (value: string) => `'${(isMySQL ? value.replaceAll("\\", "\\\\") : value).replaceAll("'", "''")}'`;
    const tables = this.tables.flatMap((table) => {
      const columns = table.columns.map((column) => [
        quote(column), column.isCounter && !isMySQL ? "serial" : column.type, column.isRequired ? "not null" : "", column.isCounter && isMySQL ? "auto_increment" : "",
        column.isUnique ? "unique" : "", column.defaultValue === undefined ? "" : `default ${column.defaultValue}`, column.comment && isMySQL ? `comment ${text(column.comment)}` : "",
      ].filter(Boolean).join(" "));
      if (table.key.length > 0) columns.push(`primary key (${table.key.map(quote).join(", ")})`);
      const comments = isMySQL ? [] : [
        ...(table.comment ? [`comment on table ${quote(table)} is ${text(table.comment)};`] : []),
        ...table.columns.filter(({ comment }) => comment).map((column) => `comment on column ${quote(table)}.${quote(column)} is ${text(column.comment!)};`),
      ];
      return [`create table ${quote(table)} (${columns.join(", ")})${isMySQL && table.comment ? ` comment=${text(table.comment)}` : ""};`, ...comments];
    });
    const keys = this.relations.filter(({ cardinality, isConfirmed }) => cardinality !== "N:M" && isConfirmed).map(({ child, parent, onDelete, onUpdate }, index) => {
      const isTaken = (action?: string) => action && !(isMySQL && (action === "SET DEFAULT" || (action === "SET NULL" && child.isRequired)));
      return `alter table ${quote(this.ownerOf(child))} add constraint own_${index} foreign key (${quote(child)}) references ${quote(this.ownerOf(parent))} (${quote(parent)})` +
        `${isTaken(onDelete) ? ` on delete ${onDelete}` : ""}${isTaken(onUpdate) ? ` on update ${onUpdate}` : ""};`;
    });
    return [...tables, ...keys].join("\n");
  }
}

/** Types that PostgreSQL and MySQL write in the same way, and defaults that fit them. */
export const DEFAULTS: Record<string, string[]> = {
  integer: ["0", "42"], bigint: ["0"], "varchar(50)": ["'new'", "'it''s'"], "decimal(10,2)": ["0"], date: [], "char(3)": ["'KRW'"],
};

const sortByName = <T extends { name: string }>(items: T[]): T[] => items.toSorted((a, b) => (a.name < b.name ? -1 : 1));

/** What of `wanted` is not in `list`, where each item counts once. */
export function missingFrom(list: readonly string[], wanted: readonly string[]): string[] {
  const rest = [...list];
  return wanted.filter((line) => {
    const at = rest.indexOf(line);
    if (at >= 0) rest.splice(at, 1);
    return at < 0;
  });
}

interface Description {
  tables: (Omit<OwnTable, "isKeyOrderOpen"> & { title: string; marks: (boolean | "open")[] })[];
  relations: (Omit<OwnRelation, "isConfirmed"> & { isConfirmed: boolean | "open" })[];
  titleOf(column: OwnColumn): string;
}

function describe({ tables, relations, titleOf }: Description): string[] {
  const note = (label: string, value: string | undefined) => (value === undefined ? "" : ` ${label} ${JSON.stringify(value)}`);
  return [
    ...tables.flatMap(({ title, comment, domain, color, status, columns, key, marks }) => [
      `table ${title}${note("comment", comment)}${note("domain", domain)}${note("color", color)}${note("status", status)}`,
      `key of ${title} (${key.map(({ name }) => name).join(", ")})`,
      ...columns.map(({ name, type, isRequired, isUnique, isCounter, defaultValue, comment: own }, index) =>
        `column ${title}.${name} #${index + 1} ${type}${isRequired ? " not null" : ""}${isUnique ? " unique" : ""}${isCounter ? " counts up" : ""}` +
        `${note("default", defaultValue)}${note("comment", own)}${marks[index] === "open" ? "" : marks[index] ? " marked as a foreign key" : " without a mark"}`),
    ]),
    ...relations.map(({ child, parent, cardinality, onDelete, onUpdate, isConfirmed }) => {
      const ends = [child, parent].map(titleOf);
      // Which end of a 1:1 relation has the key does not stand in what is stored. The databases say it.
      const name = cardinality === "N:1" ? ends.join(" -> ") : ends.sort().join(" -- ");
      const state = isConfirmed === "open" ? "" : isConfirmed ? " confirmed" : " suggested";
      return `relation ${name} ${cardinality}${note("on delete", onDelete)}${note("on update", onUpdate)}${state}`;
    }),
  ];
}

/** Reads what is stored without a function of the app. Gives a sentence if an end of a relation is not there. */
function readStored({ entities, relations }: Diagram): Description | string {
  const names = tableTitles(entities);
  const columnsById = new Map<string, OwnColumn>();
  const titles = new Map<OwnColumn, string>();
  const tables = entities.map((table, index) => {
    const title = names[index];
    const columns = table.columns.map((column): OwnColumn => {
      const own: OwnColumn = {
        name: column.name, type: column.type, isRequired: !column.nullable, isUnique: !!column.isUnique, isCounter: !!column.isAutoIncrement,
        defaultValue: column.defaultValue, comment: column.comment,
      };
      columnsById.set(`${table.id} ${column.id}`, own);
      titles.set(own, `${title}.${column.name}`);
      return own;
    });
    const places = table.columns.map(({ primaryKeyPosition }, index) => primaryKeyPosition ?? index);
    const key = columns.filter((_, index) => table.columns[index].isPrimaryKey).sort((a, b) => places[columns.indexOf(a)] - places[columns.indexOf(b)]);
    return { name: table.name, title, comment: table.comment, domain: table.domain, color: table.headerColor, status: table.status, columns, key, marks: table.columns.map(({ isForeignKey }) => isForeignKey) };
  });
  const found: Description["relations"] = [];
  for (const { sourceEntityId, sourceColumnId, targetEntityId, targetColumnId, cardinality, onDelete, onUpdate, source } of relations) {
    const ends = [columnsById.get(`${sourceEntityId} ${sourceColumnId}`), columnsById.get(`${targetEntityId} ${targetColumnId}`)];
    if (!ends[0] || !ends[1]) return "a relation has an end that is not there";
    const [child, parent] = (cardinality === "1:N" ? ends.reverse() : ends) as [OwnColumn, OwnColumn];
    found.push({ child, parent, cardinality: cardinality === "1:N" ? "N:1" : cardinality, onDelete, onUpdate, isConfirmed: source === "ddl" || source === "manual" });
  }
  return { tables, relations: found, titleOf: (column) => titles.get(column)! };
}
