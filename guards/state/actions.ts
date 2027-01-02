import type { createRandom } from "../lib/random";
import {
  acceptSuggestions, createArrangedSample, createColumn, createEntity, createRelation, getDomainKeys, reduce,
  type Action, type AppState, type Cardinality, type ERDSchema,
} from "../product/state";
import { importSQL, mergeSQL } from "../product/sql";

export type Random = ReturnType<typeof createRandom>;
type ActionOf<T extends Action["type"]> = Extract<Action, { type: T }>;

/** What a person can put into a field, with everything that some format, URL or key treats in a special way. */
export const TEXTS = [
  "a", "주문 내역", "Order Items", "user_orders", "a:b", "a.b", "a->b", "a|b", "x,y", "100%25", "a~2", "it's \"quoted\" \\ `here`",
  " padded ", "line\nbreak", "tab\there", "\u0000\u001f", "\u2028", "👩‍👩‍👧 é", "__proto__", "constructor", "null", "<b>&amp;</b>", "x".repeat(300),
];
/** Makes a card wider than what a file may hold. */
const LONG_TEXT = "긴 설명 ".repeat(3_000);
const POSITIONS = [0, -5, 0.1 + 0.2, 640, -12_345.678, 1_000_500, -3e7];
const ZOOMS = [0.1, 0.33, 1, 3];

const SUBJECTS = ["user", "order", "zone", "shop"];
/** Between two ids that are joined to one text. With ids that hold the same sign, two pairs then become equal. */
export const SEPARATORS = ["", "-", "_", ":", "::", ".", ",", "/", "|", "->", " ", "\u0000", "\",\""];

/** A script where each table refers to some of the others by a column that is a declared foreign key, or only named like one. */
export function makeSQL(random: Random): string {
  const subjects = SUBJECTS.filter(() => random.next() < 0.75);
  return subjects.map((subject) => {
    const links = SUBJECTS.filter((other) => other !== subject && random.next() < 0.5);
    return `create table ${subject}s (${[
      `${subject}_id integer primary key`,
      ...links.map((other) => `${other}_id integer${subjects.includes(other) && random.next() < 0.5 ? ` references ${other}s (${other}_id)` : ""}`),
      `note text`,
    ].join(", ")});`;
  }).join("\n");
}

/**
 * The same document with other ids. A file can hold any text as an id, and the
 * only rule is that tables differ, and columns of one table. Here every table
 * and column pair gives the same text once `separator` joins them.
 */
export function withIds(schema: ERDSchema, separator: string): ERDSchema {
  const { entities, relations } = schema;
  const tableIds = new Map(entities.map(({ id }, index) => [id, `a${`${separator}b`.repeat(index)}`]));
  const columnIds = new Map(entities.flatMap(({ columns }, index) =>
    columns.map(({ id }, place) => [id, `${`b${separator}`.repeat(entities.length - index)}c${place}`])));
  const table = (id: string) => tableIds.get(id) ?? id;
  const column = (id: string) => columnIds.get(id) ?? id;
  return {
    ...schema,
    entities: entities.map((entity) => ({
      ...entity, id: table(entity.id), columns: entity.columns.map((item) => ({ ...item, id: column(item.id) })),
    })),
    relations: relations.map((relation) => ({
      ...relation,
      sourceEntityId: table(relation.sourceEntityId), sourceColumnId: column(relation.sourceColumnId),
      targetEntityId: table(relation.targetEntityId), targetColumnId: column(relation.targetColumnId),
    })),
  };
}

function makeDocument(random: Random): ERDSchema {
  const { schema } = importSQL(makeSQL(random));
  const separator = random.pick(SEPARATORS);
  const viewport = { x: random.pick(POSITIONS), y: random.pick(POSITIONS), zoom: random.pick(ZOOMS) };
  // An empty separator would give two tables the same id.
  return { ...(separator ? withIds(schema, separator) : schema), name: random.pick(TEXTS), viewport };
}

const pickColumn = (random: Random, { schema }: AppState) => {
  const entities = schema.entities.filter(({ columns }) => columns.length > 0);
  if (entities.length === 0) return null;
  const entity = random.pick(entities);
  return { entity, column: random.pick(entity.columns) };
};
const isGuess = ({ source, cardinality, onDelete, onUpdate }: ERDSchema["relations"][number]) =>
  source === "inferred" && cardinality === "N:1" && !onDelete && !onUpdate;
/** Mostly another value than the present one, and sometimes the same, which should then change nothing. */
const pickOther = <T>(random: Random, values: readonly T[], present: T): T => {
  const others = values.filter((value) => JSON.stringify(value) !== JSON.stringify(present));
  return others.length === 0 || random.next() < 0.1 ? present : random.pick(others);
};
const CARDINALITIES: Cardinality[] = ["1:1", "1:N", "N:1", "N:M"];
const RULES = [undefined, "CASCADE", "RESTRICT", "NO ACTION", "SET NULL", "SET DEFAULT"] as const;

/** One value for each field that an editor of a table, column or relation can change. */
function changeOne<T extends object>(random: Random, present: T, values: { [K in keyof T]?: readonly T[K][] }): Partial<T> {
  const key = random.pick(Object.keys(values) as (keyof T)[]);
  return { [key]: pickOther(random, values[key]!, present[key]) } as Partial<T>;
}

/** What a save that is under way has sent. */
export type Snapshot = Pick<AppState, "schema" | "documentGeneration">;
export type Maker<T extends Action["type"]> = (random: Random, state: AppState, sent: Snapshot) => ActionOf<T> | null;

/**
 * How a person can cause each action that the app has. The type wants an entry
 * for each one, so a new action has to be added here. Null means that it is not
 * possible now.
 */
export const MAKERS: { [T in Action["type"]]: Maker<T> } = {
  ADD_ENTITY: (random, { schema }) => ({
    type: "ADD_ENTITY",
    entity: createEntity({
      name: `${random.pick(["zone_", "pay_", "", "tb_"])}${random.pick(TEXTS)}${schema.entities.length}`,
      columns: [createColumn({ name: "id", type: "INT", isPrimaryKey: true, nullable: false }), createColumn({ name: "user_id", type: "INT" })],
      position: { x: random.pick(POSITIONS), y: random.pick(POSITIONS) },
    }),
  }),
  UPDATE_ENTITY: (random, { schema }) => {
    if (schema.entities.length === 0) return null;
    const entity = random.pick(schema.entities);
    const changes = changeOne(random, entity, {
      name: [...SUBJECTS.map((subject) => `${subject}_${entity.id.length}`), ...TEXTS, ""], comment: [...TEXTS, undefined, LONG_TEXT],
      headerColor: ["#ff0000", "#123abc", undefined], status: ["new", "existing", "modified", "deprecated", undefined], domain: ["주문/결제", "own", undefined],
    });
    return { type: "UPDATE_ENTITY", entityId: entity.id, changes };
  },
  DELETE_ENTITY: (random, { schema }) => schema.entities.length > 0 ? { type: "DELETE_ENTITY", entityId: random.pick(schema.entities).id } : null,
  MOVE_ENTITY: (random, { schema }) => {
    if (schema.entities.length === 0) return null;
    const { id, position } = random.pick(schema.entities);
    return { type: "MOVE_ENTITY", entityId: id, position: { x: pickOther(random, POSITIONS, position.x), y: random.pick(POSITIONS) } };
  },
  ADD_COLUMN: (random, { schema }) => schema.entities.length > 0
    ? { type: "ADD_COLUMN", entityId: random.pick(schema.entities).id, column: createColumn({ name: random.pick(["", "user_id", ...TEXTS]), type: "TEXT" }) }
    : null,
  UPDATE_COLUMN: (random, state) => {
    const found = pickColumn(random, state);
    const both = [true, false] as const;
    return found && {
      type: "UPDATE_COLUMN", entityId: found.entity.id, columnId: found.column.id,
      changes: changeOne(random, found.column, { name: TEXTS, type: ["TEXT", "INT", ""], comment: [...TEXTS, undefined], nullable: both, isPrimaryKey: both, isUnique: both, isAutoIncrement: both }),
    };
  },
  DELETE_COLUMN: (random, state) => {
    const found = pickColumn(random, state);
    return found && { type: "DELETE_COLUMN", entityId: found.entity.id, columnId: found.column.id };
  },
  ADD_RELATION: (random, state) => {
    const [source, target] = [pickColumn(random, state), pickColumn(random, state)];
    // The canvas does not draw a second line between the same columns, except over a guess.
    const isDrawn = (a: typeof source, b: typeof source) => state.schema.relations.some((relation) => !isGuess(relation) &&
      relation.sourceEntityId === a!.entity.id && relation.sourceColumnId === a!.column.id &&
      relation.targetEntityId === b!.entity.id && relation.targetColumnId === b!.column.id);
    if (!source || !target || isDrawn(source, target) || isDrawn(target, source)) return null;
    return {
      type: "ADD_RELATION",
      relation: createRelation({
        sourceEntityId: source.entity.id, sourceColumnId: source.column.id,
        targetEntityId: target.entity.id, targetColumnId: target.column.id, cardinality: random.pick(CARDINALITIES),
      }),
    };
  },
  UPDATE_RELATION: (random, { schema }) => {
    if (schema.relations.length === 0) return null;
    const relation = random.pick(schema.relations);
    return { type: "UPDATE_RELATION", relationId: relation.id, changes: changeOne(random, relation, { cardinality: CARDINALITIES, onDelete: RULES, onUpdate: RULES }) };
  },
  DELETE_RELATION: (random, { schema }) => schema.relations.length > 0 ? { type: "DELETE_RELATION", relationId: random.pick(schema.relations).id } : null,
  IMPORT_SCHEMA: (random) => ({ type: "IMPORT_SCHEMA", schema: makeDocument(random) }),
  APPLY_SCHEMA_DIFF: (random, { schema }) => ({ type: "APPLY_SCHEMA_DIFF", schema: mergeSQL(schema, makeSQL(random)).schema }),
  SET_VIEWPORT: (random, { viewport }) => ({
    type: "SET_VIEWPORT", viewport: { offsetX: pickOther(random, POSITIONS, viewport.offsetX), offsetY: random.pick(POSITIONS), zoom: random.pick(ZOOMS) },
  }),
  REMEASURE: () => ({ type: "REMEASURE" }),
  SET_VIEW: (random, { schema, view }) => {
    const ids = schema.entities.map(({ id }) => id);
    const some = <T>(items: T[]) => items.filter(() => random.next() < 0.4);
    const change = () => changeOne(random, view, {
      domains: [some(getDomainKeys(schema.entities)), []], hiddenEntityIds: [some(ids), []], detail: ["auto", "full", "keys", "overview"],
      notation: ["arrow", "crow"], depth: [1, 2, 3], path: ids.length > 1 ? [{ fromId: ids[0], toId: ids[1] }, { fromId: ids[1], toId: null }, null] : [null],
    });
    return { type: "SET_VIEW", changes: random.next() < 0.2 ? structuredClone(view) : { ...change(), ...change() } };
  },
  SET_SELECTION: (random, state) => {
    const found = pickColumn(random, state);
    const { relations } = state.schema;
    return {
      type: "SET_SELECTION",
      selection: random.pick([
        { type: "none" as const },
        ...(found ? [{ type: "entity" as const, entityId: found.entity.id }, { type: "column" as const, entityId: found.entity.id, columnId: found.column.id }] : []),
        ...(relations.length > 0 ? [{ type: "relation" as const, relationId: random.pick(relations).id }] : []),
      ]),
    };
  },
  SET_MODE: (random) => ({ type: "SET_MODE", mode: random.pick(["select", "addRelation"]) }),
  SET_ADD_RELATION_STATE: (random, state) => {
    if (state.mode !== "addRelation") return null;
    const found = pickColumn(random, state);
    return { type: "SET_ADD_RELATION_STATE", state: { cardinality: random.pick(CARDINALITIES), sourceEntityId: found?.entity.id, sourceColumnId: found?.column.id } };
  },
  TOGGLE_DDL_MODAL: () => ({ type: "TOGGLE_DDL_MODAL" }),
  TOGGLE_PROJECT_LIST: () => ({ type: "TOGGLE_PROJECT_LIST" }),
  TOGGLE_INFERRED_RELATIONS: () => ({ type: "TOGGLE_INFERRED_RELATIONS" }),
  SET_SCHEMA_NAME: (random, { schema }) => ({ type: "SET_SCHEMA_NAME", name: pickOther(random, TEXTS, schema.name) }),
  LOAD_SCHEMA: (random) => ({ type: "LOAD_SCHEMA", schema: makeDocument(random) }),
  MERGE_SERVER_SCHEMA: (random, state, sent) => {
    const { serverSchema } = state.persistence;
    if (!serverSchema) return null;
    // Somebody else has the project open too, as it is on the server, and changes something in it.
    let theirs: AppState = { ...state, schema: serverSchema };
    for (let count = 1 + random.below(3); count > 0; count--) {
      const type = random.pick(EDITS);
      const edit = (MAKERS[type] as Maker<Action["type"]>)(random, theirs, sent);
      if (edit) theirs = reduce(theirs, edit);
    }
    const { documentGeneration } = random.next() < 0.7 ? state : sent;
    return { type: "MERGE_SERVER_SCHEMA", schema: theirs.schema, documentGeneration };
  },
  LOSE_PROJECT: (random, state, sent) => {
    if (!state.persistence.hasPersistedProject) return null;
    return { type: "LOSE_PROJECT", documentGeneration: (random.next() < 0.7 ? state : sent).documentGeneration };
  },
  REOPEN_PROJECT: (random, state, sent) => {
    // The answer can also be about a project that was gone, which the app still asks for.
    if (!state.persistence.hasPersistedProject && !state.persistence.lostProject) return null;
    return { type: "REOPEN_PROJECT", schema: makeDocument(random), documentGeneration: (random.next() < 0.7 ? state : sent).documentGeneration };
  },
  LOAD_SAMPLE: () => ({ type: "LOAD_SAMPLE", schema: createArrangedSample() }),
  RESTORE_DRAFT: (random) => ({ type: "RESTORE_DRAFT", schema: makeDocument(random) }),
  SET_BROWSER_DRAFT_AVAILABLE: (random) => ({ type: "SET_BROWSER_DRAFT_AVAILABLE", available: random.next() < 0.5 }),
  AUTO_LAYOUT: () => ({ type: "AUTO_LAYOUT" }),
  SET_THEME: (_, { theme }) => ({ type: "SET_THEME", theme: theme === "dark" ? "light" : "dark" }),
  TOGGLE_AI_MODAL: () => ({ type: "TOGGLE_AI_MODAL" }),
  TOGGLE_AI_SETTINGS_MODAL: () => ({ type: "TOGGLE_AI_SETTINGS_MODAL" }),
  SET_AI_INFERENCE_STATE: (random) => ({ type: "SET_AI_INFERENCE_STATE", state: random.pick([{ status: "idle" }, { status: "loading" }, { status: "error", message: "x" }]) }),
  APPLY_AI_RELATIONS: (random, { schema }) => {
    const relations = acceptSuggestions(schema, suggestPairs(random, schema));
    return relations.length > 0 ? { type: "APPLY_AI_RELATIONS", relations } : null;
  },
  UNDO: () => ({ type: "UNDO" }),
  REDO: () => ({ type: "REDO" }),
  SET_AUTH: (random) => ({ type: "SET_AUTH", isEditor: random.next() < 0.8, isAdmin: random.next() < 0.2 }),
  SET_AI_ACCESS: (random) => ({ type: "SET_AI_ACCESS", canUseAI: random.next() < 0.5, authUserEmail: "a@example.com", aiAccessStatus: random.pick([null, "enabled", "disabled"]) }),
  SET_SERVER_REACHABLE: (random) => ({ type: "SET_SERVER_REACHABLE", reachable: random.next() < 0.5 }),
  SET_SAVE_STATE: (random, { documentGeneration }, sent) => random.next() < 0.7
    ? { type: "SET_SAVE_STATE", saveState: "saving", documentGeneration }
    : { type: "SET_SAVE_STATE", saveState: "error", documentGeneration: sent.documentGeneration },
  MARK_SAVED: (random, _, { schema, documentGeneration }) => ({
    type: "MARK_SAVED", savedSchema: schema, documentGeneration, ...(random.next() < 0.3 ? { name: random.pick(TEXTS) } : {}),
  }),
};

/** What somebody else does to a project before they save it. */
const EDITS = [
  "ADD_ENTITY", "UPDATE_ENTITY", "DELETE_ENTITY", "MOVE_ENTITY", "ADD_COLUMN", "UPDATE_COLUMN", "DELETE_COLUMN",
  "ADD_RELATION", "UPDATE_RELATION", "DELETE_RELATION", "APPLY_SCHEMA_DIFF", "AUTO_LAYOUT",
] as const satisfies readonly Action["type"][];

/** The actions that change the document or how it is looked at come up more often than the rest. */
export const WEIGHTED = (Object.keys(MAKERS) as Action["type"][])
  .filter((type) => type !== "LOSE_PROJECT" && type !== "REOPEN_PROJECT")
  .flatMap((type) => Array.from({ length: /^(ADD|UPDATE|DELETE|MOVE|APPLY|MERGE|UNDO|REDO|SET_VIEW|SET_SELECTION|SET_MODE|SET_ADD|MARK|SET_SAVE)/.test(type) ? 4 : 1 }, () => type));

/** What matters when somebody else deletes a project or puts another in its place, which needs a mix of its own to come up often. */
export const AROUND_A_LOSS = [
  "LOSE_PROJECT", "REOPEN_PROJECT", "LOAD_SCHEMA", "MERGE_SERVER_SCHEMA", "SET_SAVE_STATE", "MARK_SAVED", "UNDO", "REDO", "ADD_ENTITY", "DELETE_ENTITY",
] as const satisfies readonly Action["type"][];

/** Pairs of columns, by name, and among them the ones that a guess joins. Only tables whose name is theirs alone. */
export function suggestPairs(random: Random, { entities, relations }: ERDSchema): [string, string, string, string][] {
  const isUnique = (names: string[], name: string) => names.filter((other) => other.toLowerCase() === name.toLowerCase()).length === 1;
  const names = entities.map(({ name }) => name);
  const known = entities.filter(({ name }) => isUnique(names, name));
  const nameOf = (entityId: string, columnId: string) => {
    const entity = known.find(({ id }) => id === entityId);
    const column = entity?.columns.find(({ id }) => id === columnId);
    return entity && column && isUnique(entity.columns.map(({ name }) => name), column.name) ? [entity.name, column.name] as const : null;
  };
  const pick = () => {
    const entity = random.pick(known);
    return entity && entity.columns.length > 0 ? nameOf(entity.id, random.pick(entity.columns).id) : null;
  };
  return [
    ...relations.map((relation) => [nameOf(relation.sourceEntityId, relation.sourceColumnId), nameOf(relation.targetEntityId, relation.targetColumnId)]),
    ...Array.from({ length: 4 }, () => [pick(), pick()]),
  ].flatMap(([from, to]) => from && to && String(from) !== String(to) && random.next() < 0.5 ? [[...from, ...to] as [string, string, string, string]] : []);
}
