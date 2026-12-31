/**
 * How the guards of folder `merge` use ERD Studio: import with Smart Merge as
 * the dialog does it, the preview as the user reads it, and what can be done to
 * a relation by hand. If a function moves or changes its form, change it here.
 */
import { createRequire } from "node:module";
import { recalcEntityDimensions } from "../../client/src/canvas/measure";
import { DiffPreviewModal } from "../../client/src/components/DiffPreviewModal";
import { createSuggestedRelation, resolveAISuggestions } from "../../client/src/core/ai/resolve";
import { generateDDL } from "../../client/src/core/generator/ddl";
import { layoutByDomain } from "../../client/src/core/layout/domain";
import { applyDiff, diffSchema, isAllUnchanged, prepareSmartMergeInput } from "../../client/src/core/merge";
import { createColumn, createEntity, createRelation, createSchema } from "../../client/src/core/model/factory";
import { getRelationFlow, isGuess, isRelationVisible } from "../../client/src/core/model/graph";
import { getPrimaryKeyColumns } from "../../client/src/core/model/keys";
import type { Cardinality, Entity, ERDSchema, Relation } from "../../client/src/core/model/types";
import { parseDDL } from "../../client/src/core/parser";
import { exportToJSON, importFromJSON } from "../../client/src/core/storage/index";
import { createInitialState, reducer } from "../../client/src/state/reducer";
import type { Action, AppState } from "../../client/src/state/types";

export type Diagram = ERDSchema;
export type SQLDialect = "postgresql" | "mysql";
export type { Cardinality };

// The guards have no React of their own. The client's is the one that its components use.
const fromClient = createRequire(new URL("../../client/package.json", import.meta.url));
const react = fromClient("react") as { createElement<P>(type: (props: P) => unknown, props: P): object } & Record<string, object>;
const { createElement } = react;
const { renderToStaticMarkup } = fromClient("react-dom/server") as { renderToStaticMarkup(element: object): string };

// While React is developed with, it notes the stack of each element until a counter is full, which takes a third of the time here.
for (const [name, internals] of Object.entries(react)) {
  if (name.startsWith("__CLIENT_INTERNALS")) Object.defineProperty(internals, "recentlyCreatedOwnerStacks", { get: () => Infinity, set() {} });
}

const initialState = createInitialState();
const stateOf = (schema: Diagram): AppState => ({ ...initialState, schema, isEditor: true });
/** What the diagram is after an action of the user. */
const act = (diagram: Diagram, action: Action): Diagram => reducer(stateOf(diagram), action).schema;

export const createDiagram = (): Diagram => createSchema({ name: "Guarded" });

/** What the user can read in the import dialog about parts of the SQL. */
const getMessages = ({ errors, warnings }: ReturnType<typeof parseDDL>): string[] => [...errors, ...warnings].map(({ message }) => message);

/** Import DDL with "Replace". */
export function replaceWith(sql: string): { diagram: Diagram; messages: string[] } {
  const parsed = parseDDL(sql);
  const entities = layoutByDomain(parsed.schema.entities.map(recalcEntityDimensions), parsed.schema.relations);
  return { diagram: act(createDiagram(), { type: "IMPORT_SCHEMA", schema: { ...parsed.schema, entities } }), messages: getMessages(parsed) };
}

export interface Changes {
  added: string[];
  changed: string[];
  removed: string[];
}

export interface Merge {
  after: Diagram;
  /** The dialog says that the diagram matches the SQL already. */
  saysSame: boolean;
  /** Everything that it says about parts of the SQL that it did not use. */
  messages: string[];
  /** The tables that the preview offers to delete, because the SQL does not name them. */
  leftOut: string[];
  /** What the preview lists. Drawing it takes longer than the merge, so only on demand. */
  readPreview(): Preview;
}

export interface Preview {
  tables: Changes;
  columns: Changes;
  relations: Changes;
  /** Relations that it names without saying what happens to them. */
  unclear: string[];
}

/** What one Smart Merge reads and works out before the user applies it. */
function prepare(before: Diagram, sql: string) {
  const parsed = parseDDL(sql);
  const incoming = { ...parsed.schema, entities: parsed.schema.entities.map(recalcEntityDimensions) };
  const prepared = prepareSmartMergeInput(before, { ...parsed, schema: incoming });
  const diff = diffSchema(before, prepared.incoming, prepared.diffOptions);
  diff.warnings.unshift(...prepared.warnings);
  return { parsed, incoming: prepared.incoming, diff };
}

/** Import DDL with "Smart Merge" and Apply. `deleteLeftOut` ticks the tables that the SQL does not name. */
export function mergeSQL(before: Diagram, sql: string, { deleteLeftOut = [] as readonly number[] } = {}): Merge {
  const { parsed, incoming, diff } = prepare(before, sql);
  const ticked = new Set(deleteLeftOut.map((index) => before.entities[index]?.id));
  const applied = applyDiff(before, incoming, diff, {
    removeEntityIds: diff.leftOut.map(({ id }) => id).filter((id) => ticked.has(id)),
  });
  return {
    after: act(before, { type: "APPLY_SCHEMA_DIFF", schema: applied.schema }),
    saysSame: isAllUnchanged(diff) && diff.leftOut.length === 0,
    messages: [...getMessages(parsed), ...applied.warnings],
    leftOut: diff.leftOut.map(({ name }) => name),
    readPreview: () => readPreview(before, incoming, diff),
  };
}

/** The work of one Smart Merge without the preview, for guards that look at the time. */
export function mergeOnly(before: Diagram, sql: string): Diagram {
  const { incoming, diff } = prepare(before, sql);
  return applyDiff(before, incoming, diff).schema;
}

/** How many elements the preview puts on the page. */
export function countPreviewElements(before: Diagram, sql: string): number {
  const { incoming, diff } = prepare(before, sql);
  return renderPreview(before, incoming, diff).split(/<\w/).length - 1;
}

/** Tables and columns as the preview gets them, relations as the user reads them there. */
function readPreview(current: Diagram, incoming: Diagram, diff: ReturnType<typeof diffSchema>): Preview {
  const pick = <T extends { kind: string }>(items: T[], name: (item: T) => string): Changes => {
    const ofKind = (kind: string) => items.filter((item) => item.kind === kind).map(name).sort();
    return { added: ofKind("added"), changed: ofKind("modified"), removed: ofKind("removed") };
  };
  const markup = renderPreview(current, incoming, diff);
  return {
    tables: pick(diff.entities, ({ displayName }) => displayName),
    columns: pick(
      diff.entities.filter(({ kind }) => kind === "modified").flatMap(({ displayName, columns }) => columns.map((column) => ({ ...column, displayName }))),
      ({ displayName, current: before, incoming: after }) => `${displayName}.${(after ?? before)!.name}`,
    ),
    relations: { added: readRows(markup, "+"), changed: readRows(markup, "~"), removed: readRows(markup, "\u2212") },
    unclear: readRows(markup, ""),
  };
}

function renderPreview(current: Diagram, incoming: Diagram, diff: ReturnType<typeof diffSchema>): string {
  const nothing = () => {};
  return renderToStaticMarkup(createElement(DiffPreviewModal, {
    current, incoming, diff, hasSkippedParts: false, onCancel: nothing, onBack: nothing, onApply: nothing,
  }));
}

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: "\"", "#x27": "'" };

/** The relations in the rows that start with `sign`, such as `orders.user_id->users.id`. Without a sign, the ones in other rows. */
function readRows(markup: string, sign: string): string[] {
  const texts = markup.replace(/<[^>]*>/g, "\n").replace(/&([a-z]+|#x27);/g, (all, name: string) => ENTITIES[name] ?? all).split("\n");
  return texts.flatMap((text) => {
    const [, start, relation] = /^(?:([+~\u2212]) )?(.*->.*) {2}[1N]:[1NM](?: {2}#\d+)?$/.exec(text) ?? [];
    return relation !== undefined && (start ?? "") === sign ? [relation] : [];
  }).sort();
}

export const exportSQL = (diagram: Diagram, dialect: SQLDialect = "postgresql"): string => generateDDL(diagram, { dialect });

/** Null if the app refuses to open it. */
export function openJSON(json: string): Diagram | null {
  const { schema, error } = importFromJSON(json);
  return error === null ? schema : null;
}

/** Save and open again. */
export const reopen = (diagram: Diagram): Diagram | null => openJSON(exportToJSON(diagram));

// ---- What the user does by hand. A place is the index of a table and of its column. ----

export type Place = readonly [table: number, column: number];

const endsOf = ({ entities }: Diagram, source: Place, target: Place) => ({
  sourceEntityId: entities[source[0]].id,
  sourceColumnId: entities[source[0]].columns[source[1]].id,
  targetEntityId: entities[target[0]].id,
  targetColumnId: entities[target[0]].columns[target[1]].id,
});

/** Draws a line from the first column to the second. */
export const draw = (diagram: Diagram, from: Place, to: Place, cardinality: Cardinality): Diagram =>
  act(diagram, { type: "ADD_RELATION", relation: createRelation({ ...endsOf(diagram, from, to), cardinality }) });

/** Takes over a suggestion of the AI, which names the two columns. */
export function suggest(diagram: Diagram, from: Place, to: Place, cardinality: Cardinality): Diagram {
  return acceptSuggestion(diagram, from, to, cardinality).schema;
}

function acceptSuggestion(diagram: Diagram, from: Place, to: Place, cardinality: Cardinality): AppState {
  const name = ([table, column]: Place) => [diagram.entities[table].name, diagram.entities[table].columns[column].name];
  const [sourceEntityName, sourceColumnName] = name(from);
  const [targetEntityName, targetColumnName] = name(to);
  const relations = resolveAISuggestions(
    [{ sourceEntityName, sourceColumnName, targetEntityName, targetColumnName, cardinality, reasoning: "", confidence: "high" }],
    diagram.entities,
    diagram.relations,
  ).filter(({ duplicate, unresolvable }) => !duplicate && !unresolvable).map(createSuggestedRelation);
  return reducer(stateOf(diagram), { type: "APPLY_AI_RELATIONS", relations });
}

/** How many relations the canvas shows in the view that a new user has. */
export const countLines = (diagram: Diagram): number => countVisible(stateOf(diagram));
/** The same right after a suggestion was taken over, which can change the view. */
export const countLinesAfterSuggestion = (diagram: Diagram, from: Place, to: Place, cardinality: Cardinality): number =>
  countVisible(acceptSuggestion(diagram, from, to, cardinality));

const countVisible = ({ schema, ui }: AppState): number => schema.relations.filter((relation) => isRelationVisible(relation, ui.showInferredRelations)).length;

/** Changes a field of a relation in its editor. */
export const editRelation = (diagram: Diagram, index: number, changes: Partial<Pick<Relation, "cardinality" | "onDelete" | "onUpdate">>): Diagram =>
  act(diagram, { type: "UPDATE_RELATION", relationId: diagram.relations[index].id, changes });

export const editTable = (diagram: Diagram, index: number, changes: Partial<Pick<Entity, "name" | "comment" | "headerColor" | "position" | "domain">>): Diagram =>
  act(diagram, { type: "UPDATE_ENTITY", entityId: diagram.entities[index].id, changes });

export const editColumn = (diagram: Diagram, [table, column]: Place, changes: Partial<Pick<Entity["columns"][number], "name" | "comment">>): Diagram =>
  act(diagram, { type: "UPDATE_COLUMN", entityId: diagram.entities[table].id, columnId: diagram.entities[table].columns[column].id, changes });

/** A table made in the app, where names can be equal or empty. */
export const addTable = (diagram: Diagram, name: string, columnNames: readonly string[]): Diagram =>
  act(diagram, { type: "ADD_ENTITY", entity: createEntity({ name, columns: columnNames.map((column) => createColumn({ name: column, type: "INT" })) }) });

// ---- Reading a diagram ----

export interface TableView {
  /** Stays the same for as long as the table is the same one. */
  id: string;
  name: string;
  /** Everything that SQL says nothing about, such as place and colour. */
  look: string;
  box: { x: number; y: number; width: number; height: number };
  comment: string | undefined;
  columns: ColumnView[];
  primaryKey: string[];
}

export interface ColumnView {
  id: string;
  name: string;
  /** What SQL can say about it, in words. */
  definition: string;
  comment: string | undefined;
  hasForeignKeyMark: boolean;
}

export interface RelationView {
  id: string;
  /** The place of the column that holds the key, and of the one that it refers to. */
  child: Place;
  parent: Place;
  /** Source and target, which is how a drawn relation is stored and shown. */
  source: Place;
  target: Place;
  actions: string;
  name: string | undefined;
  /** Whether it comes from two equal names only, which the exports leave out. */
  isGuess: boolean;
  isManyToMany: boolean;
  isFromSQL: boolean;
}

/** Remembers the answer for a diagram, because nothing changes a diagram in place. */
function once<T>(read: (diagram: Diagram) => T): (diagram: Diagram) => T {
  const answers = new WeakMap<Diagram, T>();
  return (diagram) => {
    if (!answers.has(diagram)) answers.set(diagram, read(diagram));
    return answers.get(diagram)!;
  };
}

/** What the user sees of a merge in the table itself is left out: its status, and its size. */
function describeLook({ id: _id, name: _name, unquotedName: _unquotedName, comment: _comment, columns: _columns, width: _width, height: _height, status: _status, ...look }: Entity): string {
  return JSON.stringify(look);
}

/** The diagram without its tables and relations, such as its name and which part of it is in view. */
export const readFrame = ({ entities: _entities, relations: _relations, ...frame }: Diagram): string => JSON.stringify(frame);

export const readTables = once(({ entities }): TableView[] => entities.map((entity) => ({
  id: entity.id,
  name: entity.name,
  look: describeLook(entity),
  box: { ...entity.position, width: entity.width, height: entity.height },
  comment: entity.comment,
  primaryKey: getPrimaryKeyColumns(entity.columns).map(({ name }) => name),
  columns: entity.columns.map((column) => ({
    id: column.id,
    name: column.name,
    definition: [
      column.type,
      ...(column.nullable ? [] : ["not null"]),
      ...(column.isUnique ? ["unique"] : []),
      ...(column.isAutoIncrement ? ["counts up"] : []),
      ...(column.defaultValue === undefined ? [] : [`default ${column.defaultValue}`]),
    ].join(" "),
    comment: column.comment,
    hasForeignKeyMark: column.isForeignKey,
  })),
})));

/** Relations with an end that is not there have the place -1. */
export const readRelations = once((diagram): RelationView[] => {
  const tableIndex = new Map(diagram.entities.map(({ id }, index) => [id, index]));
  const place = (entityId: string, columnId: string): Place => {
    const table = tableIndex.get(entityId) ?? -1;
    return [table, diagram.entities[table]?.columns.findIndex(({ id }) => id === columnId) ?? -1];
  };
  return diagram.relations.map((relation) => {
    const flow = getRelationFlow(relation, diagram);
    return {
      id: relation.id,
      child: place(flow.childEntityId, flow.childColumnId),
      parent: place(flow.parentEntityId, flow.parentColumnId),
      source: place(relation.sourceEntityId, relation.sourceColumnId),
      target: place(relation.targetEntityId, relation.targetColumnId),
      actions: [relation.onDelete && `on delete ${relation.onDelete}`, relation.onUpdate && `on update ${relation.onUpdate}`].filter(Boolean).join(" ").toLowerCase(),
      name: relation.name,
      isGuess: isGuess(relation),
      isManyToMany: relation.cardinality === "N:M",
      isFromSQL: relation.source === "ddl",
    };
  });
});
