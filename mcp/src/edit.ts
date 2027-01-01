import * as z from "zod/v4";
import { recalcEntityDimensions } from "../../client/src/canvas/measure";
import { layoutByDomain } from "../../client/src/core/layout/domain";
import { normName } from "../../client/src/core/merge/diff";
import { MAX_DOMAIN_LENGTH } from "../../client/src/core/model/domains";
import { createColumn, createEntity, createRelation } from "../../client/src/core/model/factory";
import { getColumnPair, getRelationFlow, isGuess, isSuggestion, type RelationFlow } from "../../client/src/core/model/graph";
import { getPrimaryKeyColumns, setPrimaryKey } from "../../client/src/core/model/keys";
import { createTableNaming, matchColumns } from "../../client/src/core/model/tableNaming";
import {
  REFERENTIAL_ACTIONS, type Column, type Entity, type ERDSchema, type Relation,
} from "../../client/src/core/model/types";
import { createRelationNaming, createTableTitles, suggestNames, toColumnTitle, uniqueMatch } from "./names";
import { placeNewTables } from "./placement";
import { oneLine } from "./text";

const singleLine = /^[^\x00-\x1f\x7f-\x9f]*$/;
const line = z.string().trim().min(1).regex(singleLine, "must be one line");
const existing = z.string().min(1).max(128).regex(singleLine, "must be one line").refine((value) => value.trim() !== "");
const name = line.max(128);
const text = z.string().max(2_000);
/** Some AI clients refuse a list of choices with an empty one. */
const action = z.enum(["NONE", ...REFERENTIAL_ACTIONS]).describe("NONE removes it").transform((value) => (value === "NONE" ? "" : value));

const columnFields = {
  type: line.max(2_000).describe("SQL type as it should appear in the DDL, such as varchar(255)"),
  nullable: z.boolean().describe("Default for a new column: true, except in the primary key"),
  primary_key: z.boolean(),
  unique: z.boolean(),
  auto_increment: z.boolean(),
  default: z.string().max(1_000).describe("SQL expression, such as 'active' with its quotes, 0 or now(). An empty text removes it"),
  comment: text.describe("What it means, in the language of the project. An empty text removes it"),
};
const { type, comment, ...columnMarks } = columnFields;

const newColumn = z.strictObject({ name, type, comment: comment.optional(), ...z.object(columnMarks).partial().shape });

/**
 * One flat object for all operations, because some AI clients cannot send a union.
 * FIELDS says which of its fields belong to which operation.
 */
export const operationSchema = z.strictObject({
  op: z.enum([
    "add_table", "update_table", "delete_table",
    "add_column", "update_column", "delete_column",
    "add_relation", "update_relation", "delete_relation",
    "auto_layout",
  ]),
  table: existing.describe("Table to change. For relations the child table, which holds the foreign key").optional(),
  column: existing.describe("Column to change. For relations the foreign key column").optional(),
  new_name: name.describe("update_table, update_column: rename it. Relations stay").optional(),
  comment: comment.optional(),
  domain: z.string().trim().max(MAX_DOMAIN_LENGTH)
    .describe("Business domain that groups tables. An empty text lets the app derive it from the name").optional(),
  color: z.string().regex(/^(#[0-9a-fA-F]{6})?$/, "must be like #1d4ed8, or empty").describe("Header color of a table, #rrggbb").optional(),
  status: z.enum(["none", "new", "existing", "modified", "deprecated"]).describe("Badge of a table. none removes it")
    .transform((value) => (value === "none" ? "" : value)).optional(),
  columns: z.array(newColumn).max(500).describe("add_table: its columns in order").optional(),
  type: type.optional(),
  ...z.object(columnMarks).partial().shape,
  after: z.string().max(128).regex(singleLine, "must be one line").refine((value) => !value || !!value.trim())
    .describe("add_column, update_column: put it after this column. An empty text means first. New columns go to the end").optional(),
  to_table: existing.describe("Relations: the referenced parent table").optional(),
  to_column: existing.describe("Relations: the referenced column. Default: the primary key of to_table").optional(),
  cardinality: z.enum(["N:1", "1:1", "N:M"]).describe("From child to parent. N:1 for a new relation").optional(),
  on_delete: action.optional(),
  on_update: action.optional(),
});

export type Operation = z.infer<typeof operationSchema>;
type Field = Exclude<keyof Operation, "op">;

const TABLE_FIELDS = ["comment", "domain", "color", "status"] as const;
const COLUMN_FIELDS = ["type", "nullable", "primary_key", "unique", "auto_increment", "default", "comment", "after"] as const;
const RELATION_FIELDS = ["to_column", "cardinality", "on_delete", "on_update"] as const;

const FIELDS: Record<Operation["op"], { required: readonly Field[]; optional: readonly Field[] }> = {
  add_table: { required: ["table"], optional: [...TABLE_FIELDS, "columns"] },
  update_table: { required: ["table"], optional: ["new_name", ...TABLE_FIELDS] },
  delete_table: { required: ["table"], optional: [] },
  add_column: { required: ["table", "column", "type"], optional: COLUMN_FIELDS },
  update_column: { required: ["table", "column"], optional: ["new_name", ...COLUMN_FIELDS] },
  delete_column: { required: ["table", "column"], optional: [] },
  add_relation: { required: ["table", "column", "to_table"], optional: RELATION_FIELDS },
  update_relation: { required: ["table", "column", "to_table"], optional: RELATION_FIELDS },
  delete_relation: { required: ["table", "column", "to_table"], optional: ["to_column"] },
  auto_layout: { required: [], optional: [] },
};

function checkFields(operation: Operation): void {
  const { required, optional } = FIELDS[operation.op];
  const given = Object.keys(operation).filter((key): key is Field => key !== "op" && operation[key as Field] !== undefined);
  const missing = required.filter((field) => !given.includes(field));
  if (missing.length > 0) throw new Error(`needs ${missing.join(", ")}`);
  const extra = given.filter((field) => !required.includes(field) && !optional.includes(field));
  if (extra.length > 0) {
    throw new Error(`does not take ${extra.join(", ")}. It takes ${[...required, ...optional].join(", ") || "no other field"}`);
  }
  if (operation.op.startsWith("update_") && !given.some((field) => optional.includes(field) && field !== "to_column")) {
    throw new Error(`changes nothing. Give at least one of ${optional.filter((field) => field !== "to_column").join(", ")}`);
  }
}

export function findTable(schema: ERDSchema, tableName: string, naming = createTableNaming(schema.entities)): Entity {
  const table = uniqueMatch(naming.matches(tableName), ({ id }) => naming.nameOf(id)!);
  if (!table) {
    const titleOf = createTableTitles(schema.entities, naming);
    const names = schema.entities.map(({ id }) => titleOf(id));
    throw new Error(`there is no table "${oneLine(tableName)}". ${suggestNames(tableName, names, "search_schema finds tables.")}`);
  }
  return table;
}

function findColumn(table: Entity, columnName: string): Column {
  const column = uniqueMatch(matchColumns(table.columns, columnName), (item) => item.name);
  if (!column) {
    const names = table.columns.map((candidate) => toColumnTitle(candidate.name, table));
    throw new Error(`"${table.name}" has no column "${oneLine(columnName)}". ${suggestNames(columnName, names, "read_schema shows its columns.")}`);
  }
  return column;
}

/** Two names that a database takes for the same would make the exported SQL fail. */
function assertFree(kind: string, newName: string, others: readonly { name: string }[]): void {
  const other = others.find((item) => normName(item.name) === normName(newName));
  if (other) throw new Error(`there is already a ${kind} "${other.name}"`);
}

function toColumn(definition: z.infer<typeof newColumn>): Column {
  if (definition.primary_key && definition.nullable) throw new Error(`"${definition.name}" cannot be nullable as part of the primary key`);
  return createColumn({
    name: definition.name,
    type: definition.type,
    nullable: definition.nullable ?? true,
    isUnique: definition.unique,
    isAutoIncrement: definition.auto_increment,
    defaultValue: definition.default?.trim() || undefined,
    comment: definition.comment?.trim() || undefined,
  });
}

/** The table with other columns, whose primary key consists of the columns with these ids. */
function withColumns(table: Entity, columns: readonly Column[], keyIds: readonly string[]): Entity {
  const copies = columns.map((column) => ({ ...column }));
  setPrimaryKey(copies, keyIds.flatMap((id) => copies.find((column) => column.id === id) ?? []));
  return { ...table, columns: copies };
}

/** A key without an order of its own follows the order of the columns. */
function getKeyIds(columns: readonly Column[], changed?: Column, isInKey?: boolean): string[] {
  const key = getPrimaryKeyColumns(columns);
  const isMember = (column: Column) => (column.id === changed?.id && isInKey !== undefined ? isInKey : column.isPrimaryKey);
  const hasOwnOrder = key.some((column) => column.primaryKeyPosition !== undefined);
  const members = hasOwnOrder
    ? [...key.filter(isMember), ...columns.filter((column) => isMember(column) && !key.includes(column))]
    : columns.filter(isMember);
  return members.map(({ id }) => id);
}

function moveColumn(columns: readonly Column[], column: Column, after: string, table: Entity): Column[] {
  const others = columns.filter(({ id }) => id !== column.id);
  // Without the column itself, its name could lead to another one that looks like it.
  const previous = after === "" ? undefined : findColumn(table, after);
  if (previous?.id === column.id) throw new Error(`"${previous.name}" cannot come after itself`);
  const index = previous ? others.findIndex(({ id }) => id === previous.id) + 1 : 0;
  return [...others.slice(0, index), column, ...others.slice(index)];
}

interface RelationEnds {
  child: Entity;
  childColumn: Column;
  parent: Entity;
  parentColumn: Column;
}

/** Which column refers to which. */
type Reference = Omit<RelationFlow, "label">;

const isSameReference = (a: Reference, b: Reference) => a.childEntityId === b.childEntityId && a.childColumnId === b.childColumnId;

/**
 * For a 1:1 relation that was drawn by hand, the marks of its columns decide which
 * end is the child. Where they would say the opposite of `reference`, whichever end
 * it starts at, it is stored like a foreign key from SQL, which starts at the child.
 */
function keepDirection(relation: Relation, reference: Reference, schema: ERDSchema): Relation {
  if (isSameReference(getRelationFlow(relation, schema), reference)) return relation;
  const turned: Relation = { ...relation, ...toEnds(reference) };
  return isSameReference(getRelationFlow(turned, schema), reference) ? turned : { ...turned, source: "ddl" };
}

const toEnds = ({ childEntityId, childColumnId, parentEntityId, parentColumnId }: Reference) => ({
  sourceEntityId: childEntityId, sourceColumnId: childColumnId, targetEntityId: parentEntityId, targetColumnId: parentColumnId,
});

const toReference = ({ child, childColumn, parent, parentColumn }: RelationEnds): Reference => ({
  childEntityId: child.id, childColumnId: childColumn.id, parentEntityId: parent.id, parentColumnId: parentColumn.id,
});

/** Of several relations between the same columns, the one that says most. The others are leftovers of older versions. */
const chooseRelation = (relations: readonly Relation[]): Relation | undefined =>
  relations.find((relation) => !isSuggestion(relation)) ?? relations.find((relation) => !isGuess(relation)) ?? relations[0];

function withActions(relation: Relation, { on_delete, on_update }: Operation): Relation {
  return {
    ...relation,
    onDelete: on_delete === undefined ? relation.onDelete : on_delete || undefined,
    onUpdate: on_update === undefined ? relation.onUpdate : on_update || undefined,
  };
}

/** Applies operations one after another to a copy of a project. */
class Editor {
  /** What happened beyond the words of the operations. */
  readonly notes: string[] = [];
  #schema: ERDSchema;
  /** These have no place yet, because their size and their domain can still change. */
  readonly #newTables = new Set<string>();
  #arrangesAll: boolean;

  constructor(schema: ERDSchema) {
    this.#schema = schema;
    // Nothing is there that new tables have to fit in with.
    this.#arrangesAll = schema.entities.length === 0;
  }

  finish(): ERDSchema {
    const { entities, relations } = this.#schema;
    return {
      ...this.#schema,
      entities: this.#arrangesAll ? layoutByDomain(entities, relations) : placeNewTables(entities, this.#newTables),
    };
  }

  apply(operation: Operation): void {
    checkFields(operation);
    switch (operation.op) {
      case "add_table": return this.#addTable({ ...operation, table: operation.table!.trim() });
      case "update_table": return this.#updateTable(operation);
      case "delete_table": return this.#deleteTable(findTable(this.#schema, operation.table!));
      case "add_column": return this.#addColumn({ ...operation, column: operation.column!.trim() });
      case "update_column": return this.#updateColumn(operation);
      case "delete_column": return this.#deleteColumn(operation);
      case "add_relation": return this.#addRelation(operation);
      case "update_relation": return this.#updateRelation(operation);
      case "delete_relation": return this.#removeRelations(this.#findRelations(operation));
      case "auto_layout": this.#arrangesAll = true;
    }
  }

  #replaceTable(table: Entity): void {
    const measured = recalcEntityDimensions(table);
    const before = this.#schema;
    const after = { ...before, entities: before.entities.map((entity) => (entity.id === table.id ? measured : entity)) };
    // Another key of the table must not turn a relation that nobody asked to change.
    const relations = before.relations.map((relation) =>
      (relation.cardinality === "1:1" ? keepDirection(relation, getRelationFlow(relation, before), after) : relation));
    const isSame = relations.every((relation, index) => relation === before.relations[index]);
    this.#schema = isSame ? after : { ...after, relations };
  }

  #addTable({ table: tableName, comment, domain, color, status, columns: definitions = [] }: Operation): void {
    assertFree("table", tableName!, this.#schema.entities);
    definitions.forEach((definition, index) => assertFree("column", definition.name, definitions.slice(0, index)));
    const columns = definitions.map(toColumn);
    const table = recalcEntityDimensions(withColumns(createEntity({
      name: tableName!,
      comment: comment?.trim() || undefined,
      domain: domain || undefined,
      headerColor: color || undefined,
      status: status || undefined,
    }), columns, columns.filter((_, index) => definitions[index].primary_key).map(({ id }) => id)));
    this.#newTables.add(table.id);
    this.#schema = { ...this.#schema, entities: [...this.#schema.entities, table] };
  }

  #updateTable({ table: tableName, new_name, comment, domain, color, status }: Operation): void {
    const table = findTable(this.#schema, tableName!);
    if (new_name !== undefined) assertFree("table", new_name, this.#schema.entities.filter(({ id }) => id !== table.id));
    this.#replaceTable({
      ...table,
      name: new_name ?? table.name,
      comment: comment === undefined ? table.comment : comment.trim() || undefined,
      domain: domain === undefined ? table.domain : domain || undefined,
      headerColor: color === undefined ? table.headerColor : color || undefined,
      status: status === undefined ? table.status : status || undefined,
    });
  }

  #deleteTable(table: Entity): void {
    this.#removeRelations(this.#schema.relations.filter(({ sourceEntityId, targetEntityId }) =>
      sourceEntityId === table.id || targetEntityId === table.id), `the table "${table.name}"`);
    this.#schema = { ...this.#schema, entities: this.#schema.entities.filter(({ id }) => id !== table.id) };
  }

  #addColumn({ table: tableName, column: columnName, type, after, ...definition }: Operation): void {
    const table = findTable(this.#schema, tableName!);
    assertFree("column", columnName!, table.columns);
    const column = toColumn({ name: columnName!, type: type!, ...definition });
    const added = [...table.columns, column];
    const columns = after === undefined ? added : moveColumn(added, column, after, table);
    this.#replaceTable(withColumns(table, columns, getKeyIds(columns, column, definition.primary_key)));
  }

  #updateColumn(operation: Operation): void {
    const table = findTable(this.#schema, operation.table!);
    const column = findColumn(table, operation.column!);
    const { new_name, nullable, primary_key, unique, auto_increment, after } = operation;
    if (new_name !== undefined) assertFree("column", new_name, table.columns.filter(({ id }) => id !== column.id));
    if (nullable && (primary_key ?? column.isPrimaryKey)) throw new Error(`"${column.name}" cannot be nullable as part of the primary key`);
    const changed: Column = {
      ...column,
      name: new_name ?? column.name,
      type: operation.type ?? column.type,
      nullable: nullable ?? column.nullable,
      isUnique: unique ?? column.isUnique,
      isAutoIncrement: auto_increment ?? column.isAutoIncrement,
      defaultValue: operation.default === undefined ? column.defaultValue : operation.default.trim() || undefined,
      comment: operation.comment === undefined ? column.comment : operation.comment.trim() || undefined,
    };
    const columns = table.columns.map((candidate) => (candidate === column ? changed : candidate));
    this.#replaceTable(withColumns(
      table,
      after === undefined ? columns : moveColumn(columns, changed, after, table),
      getKeyIds(columns, changed, primary_key),
    ));
  }

  #deleteColumn({ table: tableName, column: columnName }: Operation): void {
    const found = findTable(this.#schema, tableName!);
    const column = findColumn(found, columnName!);
    this.#removeRelations(this.#schema.relations.filter((relation) =>
      relation.sourceEntityId === found.id && relation.sourceColumnId === column.id ||
      relation.targetEntityId === found.id && relation.targetColumnId === column.id), `the column "${found.name}.${column.name}"`);
    // Its foreign key marks may just have changed.
    const table = this.#schema.entities.find(({ id }) => id === found.id)!;
    const columns = table.columns.filter(({ id }) => id !== column.id);
    this.#replaceTable(withColumns(table, columns, getKeyIds(columns)));
  }

  /** The two ends of a relation as an operation names them. */
  #findEnds({ table, column, to_table, to_column }: Operation): RelationEnds {
    const child = findTable(this.#schema, table!);
    const parent = findTable(this.#schema, to_table!);
    const key = getPrimaryKeyColumns(parent.columns);
    if (to_column === undefined && key.length !== 1) {
      throw new Error(`needs to_column, because the primary key of "${parent.name}" has ${key.length} columns`);
    }
    const parentColumn = to_column === undefined ? key[0] : findColumn(parent, to_column);
    return { child, childColumn: findColumn(child, column!), parent, parentColumn };
  }

  /** In either direction. Older versions of the app can have saved the same relation twice. */
  #findRelationsBetween({ child, childColumn, parent, parentColumn }: RelationEnds): Relation[] {
    const pair = getColumnPair({
      sourceEntityId: child.id, sourceColumnId: childColumn.id, targetEntityId: parent.id, targetColumnId: parentColumn.id,
    });
    return this.#schema.relations.filter((relation) => getColumnPair(relation) === pair);
  }

  #findRelations(operation: Operation): Relation[] {
    const ends = this.#findEnds(operation);
    const relations = this.#findRelationsBetween(ends);
    if (relations.length === 0) {
      throw new Error(`there is no relation from "${ends.child.name}.${ends.childColumn.name}" to "${ends.parent.name}.${ends.parentColumn.name}". read_schema shows the relations of a table`);
    }
    return relations;
  }

  #addRelation(operation: Operation): void {
    const ends = this.#findEnds(operation);
    if (ends.childColumn === ends.parentColumn) throw new Error("a column cannot refer to itself");
    const known = this.#findRelationsBetween(ends);
    if (known.some((relation) => !isSuggestion(relation))) {
      throw new Error("there is already a relation between these columns. update_relation changes it");
    }
    const reference = toReference(ends);
    // A suggestion between the same columns is confirmed by this, with what it says.
    const relation = chooseRelation(known) ?? createRelation({ ...toEnds(reference), cardinality: "N:1" });
    this.#removeRelations(known);
    this.#insertRelation(withActions({
      ...relation,
      ...toEnds(reference),
      source: "manual",
      cardinality: operation.cardinality ?? (relation.cardinality === "1:N" ? "N:1" : relation.cardinality),
    }, operation), reference);
  }

  #insertRelation(relation: Relation, reference: Reference, index = this.#schema.relations.length): void {
    if (relation.cardinality !== "N:M") this.#markForeignKey(reference.childEntityId, reference.childColumnId, true);
    const relations = [...this.#schema.relations];
    relations.splice(index, 0, keepDirection(relation, reference, this.#schema));
    this.#schema = { ...this.#schema, relations };
  }

  #updateRelation(operation: Operation): void {
    const relations = this.#findRelations(operation);
    const { cardinality } = operation;
    const relation = chooseRelation(relations)!;
    // It stays the same relation, so that it can be merged with what somebody else changes in it.
    const changed = withActions({ ...relation, source: isSuggestion(relation) ? "manual" : relation.source }, operation);
    const flow = getRelationFlow(relation, this.#schema);
    const reference = toReference(this.#findEnds(operation));
    const turned: Relation = { ...changed, ...toEnds(reference), cardinality: cardinality ?? relation.cardinality };
    const isAsAsked = cardinality === undefined ||
      (isSameReference(flow, reference) && flow.label === getRelationFlow(turned, this.#schema).label);
    const index = this.#schema.relations.indexOf(relations[0]);
    this.#removeRelations(relations);
    if (isAsAsked) this.#insertRelation(changed, flow, index);
    else this.#insertRelation(turned, reference, index);
  }

  #removeRelations(relations: readonly Relation[], reason?: string): void {
    const flows = relations.map((relation) => getRelationFlow(relation, this.#schema));
    if (reason) {
      const toName = createRelationNaming(this.#schema);
      this.notes.push(...relations.map((relation) => `The relation ${toName(relation)} went with ${reason}.`));
    }
    this.#schema = { ...this.#schema, relations: this.#schema.relations.filter((relation) => !relations.includes(relation)) };
    // A suggestion does not mark its column, so the mark of such a column has another reason.
    const isConfirmed = (relation: Relation) => !isSuggestion(relation);
    const remaining = this.#schema.relations
      .filter((relation) => isConfirmed(relation) && relation.cardinality !== "N:M")
      .map((relation) => getRelationFlow(relation, this.#schema));
    for (const { childEntityId, childColumnId } of flows.filter((_, index) => isConfirmed(relations[index]))) {
      const isStillChild = remaining.some((flow) => flow.childEntityId === childEntityId && flow.childColumnId === childColumnId);
      if (!isStillChild) this.#markForeignKey(childEntityId, childColumnId, false);
    }
  }

  #markForeignKey(tableId: string, columnId: string, isForeignKey: boolean): void {
    const table = this.#schema.entities.find(({ id }) => id === tableId)!;
    this.#replaceTable({
      ...table,
      columns: table.columns.map((column) => (column.id === columnId ? { ...column, isForeignKey } : column)),
    });
  }
}

/** Changes a copy. Either every operation succeeds or nothing is changed. */
export function applyOperations(schema: ERDSchema, operations: readonly Operation[]): { schema: ERDSchema; notes: string[] } {
  const editor = new Editor(schema);
  operations.forEach((operation, index) => {
    try {
      editor.apply(operation);
    } catch (err) {
      const target = oneLine([operation.table, operation.column].filter(Boolean).join("."));
      throw new Error(`Nothing was saved. operations[${index}] (${[operation.op, target].filter(Boolean).join(" ")}): ${oneLine(err instanceof Error ? err.message : String(err))}`);
    }
  });
  return { schema: editor.finish(), notes: editor.notes };
}
