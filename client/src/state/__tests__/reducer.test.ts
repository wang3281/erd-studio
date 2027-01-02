import { beforeAll, describe, it, expect, vi } from "vitest";
import { reducer, createInitialState, deriveOAuthAIAccess, isWaitingForProject } from "../reducer";
import { withHistory } from "../history";
import { createEntity, createColumn, createRelation } from "../../core/model/factory";
import { generateDDL } from "../../core/generator/ddl";
import { applyDiff, diffSchema } from "../../core/merge";
import { parseDDL } from "../../core/parser";
import type { Cardinality, Relation } from "../../core/model/types";
import type { Action, AppState, Selection } from "../types";

beforeAll(() => {
  const mockCtx = {
    font: "",
    measureText: (text: string) => ({ width: text.length * 8 }),
  };
  const mockCanvas = {
    width: 1,
    height: 1,
    getContext: () => mockCtx,
  };

  vi.stubGlobal("document", {
    createElement: () => mockCanvas,
  });
});

describe("changes that somebody else saved", () => {
  const history = withHistory(reducer);
  const columnsOf = (name: string) => [createColumn({ name: `${name}_id`, type: "BIGINT" })];
  const users = createEntity({ name: "users", columns: columnsOf("users") });
  const orders = createEntity({ name: "orders", columns: columnsOf("orders") });
  const opened = history(createInitialState(), {
    type: "LOAD_SCHEMA",
    schema: { ...createInitialState().schema, name: "shop", entities: [users, orders], viewport: { x: 5, y: 6, zoom: 1.5 } },
  });
  const merge = (state: AppState, change: (schema: AppState["schema"]) => void, documentGeneration = state.documentGeneration) => {
    const schema: AppState["schema"] = JSON.parse(JSON.stringify(opened.schema));
    change(schema);
    return history(state, { type: "MERGE_SERVER_SCHEMA", schema, documentGeneration });
  };
  const table = (state: AppState, id: string) => state.schema.entities.find((entity) => entity.id === id);

  it("appear without a new camera, selection or unsaved mark, and undo takes them back", () => {
    const selected = history(opened, { type: "SET_SELECTION", selection: { type: "entity", entityId: users.id } });
    const merged = merge(selected, (schema) => {
      schema.viewport = { x: 900, y: 900, zoom: 0.2 };
      schema.entities[1].comment = "Purchases";
    });
    expect(table(merged, orders.id)?.comment).toBe("Purchases");
    expect(table(merged, users.id)).toBe(table(selected, users.id));
    expect(merged.schema.viewport).toEqual({ x: 5, y: 6, zoom: 1.5 });
    expect(merged.viewport).toBe(selected.viewport);
    expect(merged.selection).toBe(selected.selection);
    expect(merged.documentGeneration).toBe(selected.documentGeneration);
    expect(merged.persistence).toMatchObject({ dirty: false, saveState: "saved" });

    const undone = history(merged, { type: "UNDO" });
    expect(table(undone, orders.id)?.comment).toBeUndefined();
    expect(undone.persistence.dirty).toBe(true);
    // What was taken back does not return with the next change of somebody else.
    const later = merge(undone, (schema) => {
      schema.entities[1].comment = "Purchases";
      schema.entities[0].comment = "People";
    });
    expect(table(later, orders.id)?.comment).toBeUndefined();
    expect(table(later, users.id)?.comment).toBe("People");
  });

  it("are merged with what is unsaved here, which stays unsaved", () => {
    const edited = history(opened, { type: "UPDATE_ENTITY", entityId: users.id, changes: { comment: "Mine" } });
    const merged = merge(edited, (schema) => { schema.entities[1].comment = "Theirs"; });
    expect(merged.schema.entities.map(({ comment }) => comment)).toEqual(["Mine", "Theirs"]);
    expect(merged.persistence).toMatchObject({ dirty: true, saveState: "idle" });
    // The same change on both sides leaves nothing to save.
    expect(merge(edited, (schema) => { schema.entities[0].comment = "Mine"; }).persistence.dirty).toBe(false);
  });

  it("end the selection and the new relation of a table that they delete", () => {
    const drawing = history(history(opened, { type: "SET_SELECTION", selection: { type: "entity", entityId: users.id } }), { type: "SET_MODE", mode: "addRelation" });
    const started = history(drawing, {
      type: "SET_ADD_RELATION_STATE",
      state: { cardinality: "N:1", sourceEntityId: users.id, sourceColumnId: users.columns[0].id },
    });
    const merged = merge(started, (schema) => { schema.entities.shift(); });
    expect(merged.schema.entities.map(({ id }) => id)).toEqual([orders.id]);
    expect(merged).toMatchObject({ selection: { type: "none" }, mode: "select", addRelationState: null });
  });

  it("are left out after another project was opened, and for a local draft", () => {
    expect(merge(opened, (schema) => { schema.entities.pop(); }, opened.documentGeneration - 1)).toBe(opened);
    const draft = history(opened, { type: "IMPORT_SCHEMA", schema: opened.schema });
    expect(merge(draft, (schema) => { schema.entities.pop(); })).toBe(draft);
  });

  it("add no undo step when nothing changes here", () => {
    const edited = history(opened, { type: "UPDATE_ENTITY", entityId: users.id, changes: { comment: "Mine" } });
    const merged = merge(edited, () => {});
    expect(merged.history).toBe(edited.history);
    expect(merged.schema).toBe(edited.schema);
  });

  it("leave the undone steps in place, which keep them when they are redone", () => {
    const edited = history(opened, { type: "ADD_COLUMN", entityId: users.id, column: createColumn({ name: "mine", type: "INT" }) });
    const merged = merge(history(edited, { type: "UNDO" }), (schema) => {
      schema.entities[0].columns.push(createColumn({ name: "theirs", type: "INT" }));
    });
    const redone = table(history(merged, { type: "REDO" }), users.id)!;
    expect(redone.columns.map(({ name }) => name).sort()).toEqual(["mine", "theirs", "users_id"]);
    expect(redone.height).toBeGreaterThan(table(edited, users.id)!.height);
  });

  it("are no step to undo if they only move tables, which happens without a message", () => {
    const edited = history(opened, { type: "UPDATE_ENTITY", entityId: users.id, changes: { comment: "Mine" } });
    const merged = merge(edited, (schema) => { schema.entities[1].position = { x: 900, y: 300 }; });
    const undone = history(merged, { type: "UNDO" });
    expect(table(undone, users.id)?.comment).toBeUndefined();
    expect(table(undone, orders.id)?.position).toEqual({ x: 900, y: 300 });
  });

  it("build on the version that was saved here last", () => {
    const comment = (state: AppState, text: string) => history(state, { type: "UPDATE_ENTITY", entityId: users.id, changes: { comment: text } });
    const save = (state: AppState, saved: AppState) => history(state, { type: "MARK_SAVED", savedSchema: saved.schema, documentGeneration: state.documentGeneration });
    const edited = comment(opened, "Saved");
    const overwritten = merge(save(edited, edited), (schema) => { schema.entities[0].comment = "Theirs"; });
    expect(table(overwritten, users.id)?.comment).toBe("Theirs");
    // What was typed while the save was on its way is not saved yet.
    const typing = merge(save(comment(edited, "Typing"), edited), (schema) => { schema.entities[0].comment = "Saved"; });
    expect(table(typing, users.id)?.comment).toBe("Typing");
    expect(typing.persistence.dirty).toBe(true);
  });
});

describe("a project that is no longer on the server", () => {
  const history = withHistory(reducer);
  const users = createEntity({ name: "users" });
  const documentOf = (...entities: AppState["schema"]["entities"]) => ({ ...createInitialState().schema, name: "shop", entities });
  const opened = history(
    history(createInitialState(), { type: "LOAD_SCHEMA", schema: documentOf(users) }),
    { type: "SET_SELECTION", selection: { type: "entity", entityId: users.id } },
  );
  const edited = history(opened, { type: "UPDATE_ENTITY", entityId: users.id, changes: { comment: "Mine" } });
  const lose = (state: AppState, documentGeneration = state.documentGeneration) => history(state, { type: "LOSE_PROJECT", documentGeneration });
  const reopen = (state: AppState, documentGeneration = state.documentGeneration) =>
    history(state, { type: "REOPEN_PROJECT", schema: documentOf(createEntity({ name: "customers" })), documentGeneration });
  const namesOf = (state: AppState) => state.schema.entities.map(({ name }) => name);
  const DRAFT = { hasPersistedProject: false, serverSchema: null, saveState: "idle" };

  it("leaves unsaved edits as a draft, with everything that is on the screen and the steps to undo", () => {
    for (const [after, reason] of [[lose(edited), "gone"], [reopen(edited), "replaced"]] as const) {
      expect(after.persistence).toMatchObject({ ...DRAFT, dirty: true, lostProject: { name: "shop", reason } });
      expect(after.documentGeneration).toBe(edited.documentGeneration + 1);
      for (const key of ["schema", "view", "viewport", "selection", "history", "future"] as const) expect(after[key]).toBe(edited[key]);
      const undone = history(after, { type: "UNDO" });
      expect(undone.persistence).toMatchObject({ ...DRAFT, dirty: true });
      expect(history(undone, { type: "REDO" }).persistence).toMatchObject({ ...DRAFT, dirty: true });
    }
  });

  it("waits without unsaved edits, until somebody edits, undoes or redoes", () => {
    const saved = history(edited, { type: "MARK_SAVED", savedSchema: edited.schema, documentGeneration: edited.documentGeneration });
    const waiting = lose(saved);
    expect(waiting.persistence).toMatchObject({ ...DRAFT, dirty: false });
    const looked = history(waiting, { type: "SET_VIEWPORT", viewport: { offsetX: 1, offsetY: 2, zoom: 1 } });
    expect(isWaitingForProject(looked.persistence)).toBe(true);
    const undone = history(looked, { type: "UNDO" });
    const redone = history(lose(history(history(saved, { type: "UNDO" }), { type: "MARK_SAVED", documentGeneration: saved.documentGeneration })), { type: "REDO" });
    for (const state of [undone, redone, history(looked, { type: "DELETE_ENTITY", entityId: users.id })]) {
      expect(isWaitingForProject(state.persistence)).toBe(false);
      // The answer that was on its way is too late.
      expect(reopen(state)).toBe(state);
    }
    expect(reopen(looked).persistence).toMatchObject({ hasPersistedProject: true, lostProject: null });
  });

  it("is opened again like from the list without unsaved edits, and undo does not bring the old one back", () => {
    const saved = history(edited, { type: "MARK_SAVED", savedSchema: edited.schema, documentGeneration: edited.documentGeneration });
    const after = reopen(saved);
    expect(namesOf(after)).toEqual(["customers"]);
    expect(after).toMatchObject({ selection: { type: "none" }, history: [], future: [], documentGeneration: saved.documentGeneration + 1 });
    expect(after.persistence).toMatchObject({ dirty: false, hasPersistedProject: true, saveState: "saved", lostProject: null });
    expect(history(after, { type: "UNDO" })).toBe(after);
  });

  it("is no matter for another document, nor for a draft", () => {
    const draft = history(opened, { type: "IMPORT_SCHEMA", schema: documentOf() });
    expect(lose(opened, opened.documentGeneration - 1)).toBe(opened);
    expect(reopen(opened, opened.documentGeneration - 1)).toBe(opened);
    expect(lose(draft)).toBe(draft);
    expect(reopen(draft)).toBe(draft);
  });

  it("is forgotten once the draft is saved, or something else is opened", () => {
    const lost = lose(edited);
    const { schema, documentGeneration } = lost;
    const next: Action[] = [
      { type: "MARK_SAVED", savedSchema: schema, name: "shop", documentGeneration },
      { type: "LOAD_SCHEMA", schema }, { type: "LOAD_SAMPLE", schema }, { type: "RESTORE_DRAFT", schema }, { type: "IMPORT_SCHEMA", schema },
    ];
    for (const action of next) expect(history(lost, action).persistence.lostProject).toBeNull();
    // Late answers of an earlier save.
    expect(history(lost, { type: "MARK_SAVED", savedSchema: schema, documentGeneration: edited.documentGeneration })).toBe(lost);
    expect(history(lost, { type: "SET_SAVE_STATE", saveState: "error", documentGeneration: edited.documentGeneration })).toBe(lost);
  });
});

describe("view state", () => {
  const users = createEntity({ name: "users" });
  const orders = createEntity({ name: "orders" });
  const loaded = () => reducer(createInitialState(), {
    type: "LOAD_SCHEMA",
    schema: { ...createInitialState().schema, name: "shop", entities: [users, orders] },
  });

  it("changes the view without marking the document as edited or adding an undo step", () => {
    const history = withHistory(reducer);
    const before = loaded();
    const after = history(before, { type: "SET_VIEW", changes: { domains: ["order"], hiddenEntityIds: [users.id], depth: 2 } });
    expect(after.view).toMatchObject({ domains: ["order"], hiddenEntityIds: [users.id], depth: 2, detail: "auto" });
    expect(after.persistence).toBe(before.persistence);
    expect(after.schema).toBe(before.schema);
    expect(after.history).toBe(before.history);
  });

  it("keeps the list of hidden tables when its content stays the same, so lines are not drawn up again", () => {
    const before = loaded();
    const reset = reducer(before, { type: "SET_VIEW", changes: { hiddenEntityIds: [], depth: 2 } });
    expect(reset.view.hiddenEntityIds).toBe(before.view.hiddenEntityIds);
    expect(reset.view.depth).toBe(2);

    const hidden = reducer(before, { type: "SET_VIEW", changes: { hiddenEntityIds: [users.id] } });
    expect(hidden.view.hiddenEntityIds).toEqual([users.id]);
    const same = reducer(hidden, { type: "SET_VIEW", changes: { hiddenEntityIds: [users.id] } });
    expect(same.view.hiddenEntityIds).toBe(hidden.view.hiddenEntityIds);
    const other = reducer(hidden, { type: "SET_VIEW", changes: { hiddenEntityIds: [orders.id] } });
    expect(other.view.hiddenEntityIds).toEqual([orders.id]);
    const shown = reducer(hidden, { type: "SET_VIEW", changes: { hiddenEntityIds: [] } });
    expect(shown.view.hiddenEntityIds).toEqual([]);
  });

  it("drops filters and paths that point at tables which are gone", () => {
    const history = withHistory(reducer);
    const parcels = createEntity({ name: "parcels", domain: "delivery" });
    let state = history(loaded(), {
      type: "IMPORT_SCHEMA",
      schema: { ...createInitialState().schema, name: "other", entities: [parcels] },
    });
    const filter = { domains: ["delivery"], hiddenEntityIds: [parcels.id], path: { fromId: parcels.id, toId: null } };
    state = history(state, { type: "SET_VIEW", changes: { ...filter, detail: "full" } });

    const undone = history(state, { type: "UNDO" });
    expect(undone.view).toMatchObject({ domains: [], hiddenEntityIds: [], path: null, detail: "full" });

    const deleted = history(state, { type: "DELETE_ENTITY", entityId: parcels.id });
    expect(deleted.view).toMatchObject({ domains: [], hiddenEntityIds: [], path: null });

    const moved = history(state, { type: "MOVE_ENTITY", entityId: parcels.id, position: { x: 1, y: 1 } });
    expect(moved.view).toBe(state.view);
  });

  it("treats the sample as nobody's work until it is changed", () => {
    const history = withHistory(reducer);
    const sample = { ...createInitialState().schema, name: "sample", entities: [users] };
    const opened = history(createInitialState(), { type: "LOAD_SAMPLE", schema: sample });
    expect(opened).toMatchObject({ isSample: true, persistence: { dirty: false, hasPersistedProject: false } });
    expect(history(opened, { type: "SET_SELECTION", selection: { type: "entity", entityId: users.id } }).isSample).toBe(true);

    const edited = history(opened, { type: "ADD_ENTITY", entity: orders });
    expect(edited).toMatchObject({ isSample: false, persistence: { dirty: true } });
    expect(history(edited, { type: "UNDO" }).isSample).toBe(false);
    expect(history(opened, { type: "MARK_SAVED", documentGeneration: opened.documentGeneration }).isSample).toBe(false);
    expect(history(opened, { type: "LOAD_SCHEMA", schema: sample }).isSample).toBe(false);
  });

  it("leaves relation mode when editing is locked", () => {
    let state = reducer({ ...loaded(), isEditor: true }, { type: "SET_MODE", mode: "addRelation" });
    state = reducer(state, { type: "SET_ADD_RELATION_STATE", state: { cardinality: "1:N" } });
    expect(reducer(state, { type: "SET_AUTH", isEditor: true, isAdmin: true }).mode).toBe("addRelation");
    expect(reducer(state, { type: "SET_AUTH", isEditor: false, isAdmin: false })).toMatchObject({ mode: "select", addRelationState: null });
  });

  it("starts another document unfiltered but keeps how cards and lines are drawn", () => {
    const state = reducer(loaded(), {
      type: "SET_VIEW",
      changes: { domains: ["order"], hiddenEntityIds: [users.id], path: { fromId: users.id, toId: orders.id }, detail: "full", notation: "crow" },
    });
    const next = reducer(state, { type: "IMPORT_SCHEMA", schema: { ...state.schema, name: "other" } });
    expect(next.view).toEqual({ domains: [], hiddenEntityIds: [], path: null, depth: 1, detail: "full", notation: "crow" });
  });

  it("drops a join path that loses one of its ends", () => {
    const state = reducer(loaded(), { type: "SET_VIEW", changes: { path: { fromId: users.id, toId: orders.id } } });
    expect(reducer(state, { type: "DELETE_ENTITY", entityId: orders.id }).view.path).toBeNull();
  });

  it("does not count a remeasure for late fonts as an edit", () => {
    const state = loaded();
    const measured = reducer(state, { type: "REMEASURE" });
    expect(measured.persistence.dirty).toBe(false);
    expect(reducer(measured, { type: "REMEASURE" })).toBe(measured);
  });

  it("starts in dark mode", () => {
    expect(createInitialState().theme).toBe("dark");
  });
});

describe("guessed relations", () => {
  const history = withHistory(reducer);
  const WITHOUT_KEY = `CREATE TABLE users (user_id INT PRIMARY KEY);
    CREATE TABLE carts (id INT PRIMARY KEY, user_id INT);
    CREATE TABLE orders (id INT PRIMARY KEY, user_id INT);`;
  const WITH_KEY = `${WITHOUT_KEY} ALTER TABLE orders ADD FOREIGN KEY (user_id) REFERENCES users (user_id);`;
  const FOREIGN_KEY = "ALTER TABLE orders ADD CONSTRAINT fk_orders_user_id FOREIGN KEY (user_id) REFERENCES users (user_id)";
  const EDITED = "-- Inferred FK (based on matching column name)";
  const COMMENT = `${EDITED} left out: orders.user_id and users.user_id`;

  const { schema } = parseDDL(WITHOUT_KEY);
  const [otherGuess, guess] = schema.relations;
  const declared = createRelation({ ...guess, source: "ddl" });
  const drawn = createRelation({ ...guess, source: "manual" });
  const drawnBackwards = createRelation({
    sourceEntityId: guess.targetEntityId, sourceColumnId: guess.targetColumnId,
    targetEntityId: guess.sourceEntityId, targetColumnId: guess.sourceColumnId,
    cardinality: "1:N", source: "manual",
  });
  const suggested = createRelation({ ...guess, source: "ai" });

  const open = (...relations: Relation[]) => history(createInitialState(), { type: "LOAD_SCHEMA", schema: { ...schema, relations } });
  const add = (relation: Relation): Action =>
    relation.source === "ai" ? { type: "APPLY_AI_RELATIONS", relations: [relation] } : { type: "ADD_RELATION", relation };
  const edit = (changes: Extract<Action, { type: "UPDATE_RELATION" }>["changes"]): Action =>
    ({ type: "UPDATE_RELATION", relationId: guess.id, changes });
  const merge = (state: AppState, ddl: string) => {
    const incoming = parseDDL(ddl).schema;
    const merged = applyDiff(state.schema, incoming, diffSchema(state.schema, incoming)).schema;
    return history(state, { type: "APPLY_SCHEMA_DIFF", schema: merged });
  };
  /** The foreign keys and comments of the SQL export. */
  const exportKeys = (state: AppState) => generateDDL(state.schema).match(/^(?:ALTER TABLE|--).*/gm);

  it.each([
    ["drawn", drawn],
    ["drawn from the other end", drawnBackwards],
    ["suggested by AI", suggested],
  ])("make way for a relation that is %s, until that is undone", (_, relation) => {
    const select = (selection: Selection) => history(open(guess, otherGuess), { type: "SET_SELECTION", selection });
    const before = select({ type: "relation", relationId: guess.id });
    const after = history(before, add(relation));
    expect(after.schema.relations).toEqual([otherGuess, relation]);
    expect(after.schema.entities).toBe(before.schema.entities);
    expect(after.selection).toEqual({ type: "none" });
    expect(exportKeys(after)).toEqual([`${FOREIGN_KEY};`, COMMENT.replace("orders", "carts")]);

    const undone = history(after, { type: "UNDO" });
    expect(undone.schema.relations).toEqual([guess, otherGuess]);
    expect(undone.schema.entities).toBe(before.schema.entities);

    const other: Selection = { type: "relation", relationId: otherGuess.id };
    expect(history(select(other), add(relation)).selection).toEqual(other);
  });

  it("make way for all the suggestions that are applied at once", () => {
    const relations = [guess, otherGuess].map((relation) => createRelation({ ...relation, source: "ai" }));
    expect(history(open(guess, otherGuess), { type: "APPLY_AI_RELATIONS", relations }).schema.relations).toEqual(relations);
  });

  it("become foreign keys while an edit says more than the guess did", () => {
    const edited = history(open(guess), edit({ onDelete: "CASCADE" }));
    expect(edited.schema.relations).toEqual([{ ...guess, onDelete: "CASCADE" }]);
    expect(exportKeys(edited)).toEqual([EDITED, `${FOREIGN_KEY} ON DELETE CASCADE;`]);
    expect(history(edited, edit({ onDelete: "CASCADE" })).schema.relations).toEqual(edited.schema.relations);
    expect(exportKeys(history(edited, edit({ onDelete: undefined })))).toEqual([COMMENT]);
    expect(history(edited, { type: "UNDO" }).schema.relations).toEqual([guess]);
  });

  it.each<Cardinality[][]>([[["1:1"]], [["1:N", "1:1"]], [["N:M", "1:1"]]])("keep the child when the cardinality changes to %j", (cardinalities) => {
    const marked = history(open(guess), {
      type: "UPDATE_COLUMN", entityId: guess.targetEntityId, columnId: guess.targetColumnId, changes: { isForeignKey: true },
    });
    const edited = cardinalities.reduce((state, cardinality) => history(state, edit({ cardinality })), marked);
    expect(exportKeys(edited)).toEqual([EDITED, `${FOREIGN_KEY};`]);
  });

  it("are edited and deleted one by one", () => {
    const second = { ...guess, id: "second" };
    const edited = history(open(guess, second), edit({ onDelete: "CASCADE" }));
    expect(edited.schema.relations).toEqual([{ ...guess, onDelete: "CASCADE" }, second]);
    expect(exportKeys(edited)).toEqual([EDITED, `${FOREIGN_KEY} ON DELETE CASCADE;`]);
    expect(history(edited, { type: "DELETE_RELATION", relationId: guess.id }).schema.relations).toEqual([second]);
  });

  it("make way for the foreign key of a merge, until that is undone", () => {
    const after = merge(open(guess), WITH_KEY);
    expect(after.schema.relations).toMatchObject([{ source: "ddl" }]);
    expect(exportKeys(after)).toEqual([`${FOREIGN_KEY};`]);
    expect(history(after, { type: "UNDO" }).schema.relations).toEqual([guess]);
  });

  it.each([
    ["drawn", add(drawn), "manual"],
    ["suggested by AI", add(suggested), "ddl"],
    ["edited", edit({ onUpdate: "CASCADE" }), "ddl"],
  ])("do not return when a merge declares a relation that was %s before", (_, action, source) => {
    const after = merge(history(open(guess), action), WITH_KEY);
    expect(after.schema.relations).toMatchObject([{ source }]);
    expect(exportKeys(after)).toEqual([`${FOREIGN_KEY};`]);
  });

  it("do not come back when the edit of what is now a foreign key is taken back", () => {
    const merged = merge(history(open(guess), edit({ onDelete: "CASCADE" })), WITH_KEY.replace("users (user_id)", "users (user_id) ON DELETE CASCADE"));
    expect(exportKeys(merged)).toEqual([`${FOREIGN_KEY} ON DELETE CASCADE;`]);
    const after = history(merged, edit({ onDelete: undefined }));
    expect(after.schema.relations).toMatchObject([{ id: guess.id, source: "ddl" }]);
    expect(exportKeys(after)).toEqual([`${FOREIGN_KEY};`]);
  });

  it("stay after a merge that takes away the foreign key beside them, but not beside a drawn relation", () => {
    expect(merge(open(declared, guess), WITHOUT_KEY).schema.relations).toEqual([guess]);
    expect(merge(open(drawn, guess), WITHOUT_KEY).schema.relations).toEqual([drawn]);
  });

  it.each(["IMPORT_SCHEMA", "LOAD_SCHEMA", "RESTORE_DRAFT"] as const)("stay beside another relation in a file that is opened (%s)", (type) => {
    const relations = [guess, declared];
    expect(history(createInitialState(), { type, schema: { ...schema, relations } }).schema.relations).toEqual(relations);
  });
});

describe("reducer", () => {
  it("ADD_ENTITY", () => {
    const state = createInitialState();
    const entity = createEntity({ name: "users" });
    const next = reducer(state, { type: "ADD_ENTITY", entity });
    expect(next.schema.entities).toHaveLength(1);
    expect(next.schema.entities[0].name).toBe("users");
  });

  it("DELETE_ENTITY + 관련 관계도 삭제", () => {
    const state = createInitialState();
    const e1 = createEntity({ name: "a" });
    const e2 = createEntity({ name: "b" });
    const rel = createRelation({
      sourceEntityId: e1.id, sourceColumnId: "c1",
      targetEntityId: e2.id, targetColumnId: "c2",
      cardinality: "1:N",
    });
    const s1 = reducer(state, { type: "ADD_ENTITY", entity: e1 });
    const s2 = reducer(s1, { type: "ADD_ENTITY", entity: e2 });
    const s3 = reducer(s2, { type: "ADD_RELATION", relation: rel });
    const s4 = reducer(s3, { type: "DELETE_ENTITY", entityId: e1.id });
    expect(s4.schema.entities).toHaveLength(1);
    expect(s4.schema.relations).toHaveLength(0);
  });

  it("DELETE_ENTITY clears selections that point to removed entity or cascaded relations", () => {
    const state = createInitialState();
    const col1 = createColumn({ name: "id", type: "INT" });
    const col2 = createColumn({ name: "id", type: "INT" });
    const e1 = createEntity({ name: "a", columns: [col1] });
    const e2 = createEntity({ name: "b", columns: [col2] });
    const rel = createRelation({
      sourceEntityId: e1.id, sourceColumnId: col1.id,
      targetEntityId: e2.id, targetColumnId: col2.id,
      cardinality: "1:N",
    });
    const base = { ...state, schema: { ...state.schema, entities: [e1, e2], relations: [rel] } };

    const columnSelected = reducer(
      { ...base, selection: { type: "column", entityId: e1.id, columnId: col1.id } },
      { type: "DELETE_ENTITY", entityId: e1.id },
    );
    expect(columnSelected.selection.type).toBe("none");

    const relationSelected = reducer(
      { ...base, selection: { type: "relation", relationId: rel.id } },
      { type: "DELETE_ENTITY", entityId: e1.id },
    );
    expect(relationSelected.selection.type).toBe("none");
  });

  it("DELETE_COLUMN clears selections that point to removed column or cascaded relations", () => {
    const state = createInitialState();
    const col1 = createColumn({ name: "id", type: "INT" });
    const col2 = createColumn({ name: "user_id", type: "INT" });
    const e1 = createEntity({ name: "users", columns: [col1] });
    const e2 = createEntity({ name: "orders", columns: [col2] });
    const rel = createRelation({
      sourceEntityId: e2.id, sourceColumnId: col2.id,
      targetEntityId: e1.id, targetColumnId: col1.id,
      cardinality: "N:1",
    });
    const base = { ...state, schema: { ...state.schema, entities: [e1, e2], relations: [rel] } };

    const columnSelected = reducer(
      { ...base, selection: { type: "column", entityId: e2.id, columnId: col2.id } },
      { type: "DELETE_COLUMN", entityId: e2.id, columnId: col2.id },
    );
    expect(columnSelected.selection.type).toBe("none");

    const relationSelected = reducer(
      { ...base, selection: { type: "relation", relationId: rel.id } },
      { type: "DELETE_COLUMN", entityId: e2.id, columnId: col2.id },
    );
    expect(relationSelected.selection.type).toBe("none");
  });

  it("deleting the pending relation source cancels relation creation", () => {
    const column = createColumn({ name: "source_id", type: "INT" });
    const entity = createEntity({ name: "source", columns: [column] });
    const initialState = createInitialState();
    const initial = {
      ...initialState,
      schema: { ...initialState.schema, entities: [entity] },
      mode: "addRelation" as const,
      addRelationState: {
        cardinality: "N:1" as const,
        sourceEntityId: entity.id,
        sourceColumnId: column.id,
      },
    };

    for (const action of [
      { type: "DELETE_COLUMN", entityId: entity.id, columnId: column.id } as const,
      { type: "DELETE_ENTITY", entityId: entity.id } as const,
    ]) {
      const next = reducer(initial, action);
      expect(next.mode).toBe("select");
      expect(next.addRelationState).toBeNull();
    }
  });

  it("MOVE_ENTITY", () => {
    const state = createInitialState();
    const entity = createEntity({ name: "t" });
    const s1 = reducer(state, { type: "ADD_ENTITY", entity });
    const s2 = reducer(s1, { type: "MOVE_ENTITY", entityId: entity.id, position: { x: 200, y: 300 } });
    expect(s2.schema.entities[0].position).toEqual({ x: 200, y: 300 });
  });

  it("한 번의 entity drag는 하나의 undo 단계만 기록한다", () => {
    const historyReducer = withHistory(reducer);
    const entity = createEntity({ name: "dragged", position: { x: 10, y: 20 } });
    const initialState = createInitialState();
    const initial = {
      ...initialState,
      schema: { ...initialState.schema, entities: [entity] },
    };

    const firstFrame = historyReducer(initial, {
      type: "MOVE_ENTITY",
      entityId: entity.id,
      position: { x: 100, y: 120 },
      recordHistory: true,
    });
    const finalFrame = historyReducer(firstFrame, {
      type: "MOVE_ENTITY",
      entityId: entity.id,
      position: { x: 200, y: 220 },
      recordHistory: false,
    });
    const undone = historyReducer(finalFrame, { type: "UNDO" });

    expect(finalFrame.history).toHaveLength(1);
    expect(undone.schema.entities[0].position).toEqual({ x: 10, y: 20 });
  });

  it("ADD_COLUMN → 엔티티 높이 재계산", () => {
    const state = createInitialState();
    const entity = createEntity({ name: "t" });
    const s1 = reducer(state, { type: "ADD_ENTITY", entity });
    const col = createColumn({ name: "id", type: "INT" });
    const s2 = reducer(s1, { type: "ADD_COLUMN", entityId: entity.id, column: col });
    expect(s2.schema.entities[0].columns).toHaveLength(1);
    expect(s2.schema.entities[0].height).toBe(40 + 28); // header + 1 row
  });

  it("UPDATE_RELATION", () => {
    const state = createInitialState();
    const rel = createRelation({
      sourceEntityId: "e1", sourceColumnId: "c1",
      targetEntityId: "e2", targetColumnId: "c2",
      cardinality: "1:N",
    });
    const s1 = reducer(state, { type: "ADD_RELATION", relation: rel });
    const s2 = reducer(s1, { type: "UPDATE_RELATION", relationId: rel.id, changes: { cardinality: "N:M" } });
    expect(s2.schema.relations[0].cardinality).toBe("N:M");
  });

  it("TOGGLE_DDL_MODAL", () => {
    const state = createInitialState();
    const s1 = reducer(state, { type: "TOGGLE_DDL_MODAL" });
    expect(s1.ui.showDDLModal).toBe(true);
    const s2 = reducer(s1, { type: "TOGGLE_DDL_MODAL" });
    expect(s2.ui.showDDLModal).toBe(false);
  });

  it("APPLY_SCHEMA_DIFF replaces entities/relations and clears selection", () => {
    const state = createInitialState();
    const a = createEntity({ name: "a" });
    const s1 = reducer(state, { type: "ADD_ENTITY", entity: a });
    const sSel = reducer(s1, { type: "SET_SELECTION", selection: { type: "entity", entityId: a.id } });
    const newEntity = createEntity({ name: "b" });
    const merged = {
      ...sSel.schema,
      entities: [newEntity],
      relations: [],
    };
    const after = reducer(sSel, { type: "APPLY_SCHEMA_DIFF", schema: merged });
    expect(after.schema.entities).toHaveLength(1);
    expect(after.schema.entities[0].name).toBe("b");
    expect(after.selection.type).toBe("none");
    // viewport / name preserved.
    expect(after.schema.name).toBe(state.schema.name);
  });

  it("LOAD_SCHEMA starts a new history context so undo cannot restore the previous project", () => {
    const historyReducer = withHistory(reducer);
    const initial = createInitialState();
    const oldEntity = createEntity({ name: "old-table" });
    const edited = historyReducer(initial, { type: "ADD_ENTITY", entity: oldEntity });
    const relationMode = historyReducer(edited, { type: "SET_MODE", mode: "addRelation" });
    const relationSourceSelected = historyReducer(relationMode, {
      type: "SET_ADD_RELATION_STATE",
      state: { cardinality: "1:N", sourceEntityId: oldEntity.id, sourceColumnId: "old-column" },
    });
    const loadedSchema = {
      ...initial.schema,
      name: "loaded-project",
      entities: [createEntity({ name: "loaded-table" })],
    };

    const loaded = historyReducer(relationSourceSelected, { type: "LOAD_SCHEMA", schema: loadedSchema });
    const afterUndo = historyReducer(loaded, { type: "UNDO" });

    expect(loaded.history).toEqual([]);
    expect(loaded.future).toEqual([]);
    expect(loaded.mode).toBe("select");
    expect(loaded.addRelationState).toBeNull();
    expect(afterUndo.schema.name).toBe("loaded-project");
    expect(afterUndo.schema.entities[0].name).toBe("loaded-table");
  });

  it("schema replacement and history navigation clear transient relation creation state", () => {
    const historyReducer = withHistory(reducer);
    const initial = createInitialState();
    const entity = createEntity({ name: "source" });
    const edited = historyReducer(initial, { type: "ADD_ENTITY", entity });
    const relationMode = historyReducer(edited, { type: "SET_MODE", mode: "addRelation" });
    const sourceSelected = historyReducer(relationMode, {
      type: "SET_ADD_RELATION_STATE",
      state: { cardinality: "N:1", sourceEntityId: entity.id, sourceColumnId: "source-column" },
    });
    const replacement = { ...initial.schema, name: "replacement", entities: [createEntity({ name: "new-table" })] };

    for (const action of [
      { type: "IMPORT_SCHEMA", schema: replacement } as const,
      { type: "APPLY_SCHEMA_DIFF", schema: replacement } as const,
      { type: "UNDO" } as const,
    ]) {
      const next = historyReducer(sourceSelected, action);
      expect(next.mode).toBe("select");
      expect(next.addRelationState).toBeNull();
    }
  });

  it("SET_AUTH clears stale admin AI access but preserves OAuth AI access grant", () => {
    const state = createInitialState();

    const adminUnlocked = reducer(state, { type: "SET_AUTH", isEditor: true, isAdmin: true });
    expect(adminUnlocked.canUseAI).toBe(true);

    const locked = reducer(adminUnlocked, { type: "SET_AUTH", isEditor: false, isAdmin: false });
    expect(locked.canUseAI).toBe(false);

    const granted = reducer(state, {
      type: "SET_AI_ACCESS",
      canUseAI: true,
      authUserEmail: "sub@example.com",
      aiAccessStatus: "enabled",
    });
    const editorLocked = reducer(granted, { type: "SET_AUTH", isEditor: false, isAdmin: false });
    expect(editorLocked.canUseAI).toBe(true);
  });

  it("tracks local changes and clears dirty state only after a confirmed save", () => {
    const initial = createInitialState();
    expect(initial.persistence).toEqual({
      serverReachable: null,
      dirty: false,
      hasPersistedProject: false,
      saveState: "idle",
      lostProject: null,
      browserDraftAvailable: null,
      serverSchema: null,
    });

    const edited = reducer(initial, {
      type: "ADD_ENTITY",
      entity: createEntity({ name: "users" }),
    });
    expect(edited.persistence.dirty).toBe(true);
    expect(edited.persistence.hasPersistedProject).toBe(false);

    const saving = reducer(edited, { type: "SET_SAVE_STATE", saveState: "saving", documentGeneration: edited.documentGeneration });
    expect(saving.persistence.saveState).toBe("saving");

    const saved = reducer(saving, { type: "MARK_SAVED", documentGeneration: saving.documentGeneration });
    expect(saved.persistence.dirty).toBe(false);
    expect(saved.persistence.hasPersistedProject).toBe(true);
    expect(saved.persistence.saveState).toBe("saved");
  });

  it("treats a loaded server schema as persisted and clean", () => {
    const dirty = reducer(createInitialState(), {
      type: "ADD_ENTITY",
      entity: createEntity({ name: "local" }),
    });
    const loadedSchema = {
      ...dirty.schema,
      name: "server-project",
      entities: [createEntity({ name: "remote" })],
    };

    const loaded = reducer(dirty, { type: "LOAD_SCHEMA", schema: loadedSchema });

    expect(loaded.persistence.dirty).toBe(false);
    expect(loaded.persistence.hasPersistedProject).toBe(true);
    expect(loaded.persistence.saveState).toBe("saved");
  });

  it("SET_VIEWPORT updates the viewport persisted inside the schema", () => {
    const state = createInitialState();
    const next = reducer(state, { type: "SET_VIEWPORT", viewport: { offsetX: 125, offsetY: -40, zoom: 1.5 } });

    expect(next.viewport).toEqual({ offsetX: 125, offsetY: -40, zoom: 1.5 });
    expect(next.schema.viewport).toEqual({ x: 125, y: -40, zoom: 1.5 });
    expect(next.persistence.dirty).toBe(false);
    expect(next.persistence.saveState).toBe("idle");
  });

  it("invalid schema actions do not add history or clear redo", () => {
    const historyReducer = withHistory(reducer);
    const initial = createInitialState();
    const futureSchema = { ...initial.schema, name: "redo-target" };
    const state = { ...initial, future: [futureSchema] };

    const next = historyReducer(state, { type: "DELETE_RELATION", relationId: "missing" });

    expect(next.history).toEqual([]);
    expect(next.future).toEqual([futureSchema]);
  });

  it("undo preserves the current non-history viewport in state and schema", () => {
    const historyReducer = withHistory(reducer);
    const initial = reducer(createInitialState(), {
      type: "SET_VIEWPORT",
      viewport: { offsetX: 10, offsetY: 20, zoom: 1.2 },
    });
    const edited = historyReducer(initial, { type: "ADD_ENTITY", entity: createEntity({ name: "users" }) });
    const panned = reducer(edited, {
      type: "SET_VIEWPORT",
      viewport: { offsetX: 300, offsetY: -50, zoom: 0.8 },
    });

    const undone = historyReducer(panned, { type: "UNDO" });

    expect(undone.viewport).toEqual({ offsetX: 300, offsetY: -50, zoom: 0.8 });
    expect(undone.schema.viewport).toEqual({ x: 300, y: -50, zoom: 0.8 });
  });

  it("rebases undo and redo snapshots to the Save As schema name", () => {
    const historyReducer = withHistory(reducer);
    const edited = historyReducer(createInitialState(), { type: "ADD_ENTITY", entity: createEntity({ name: "users" }) });
    const savedAs = historyReducer(edited, { type: "SET_SCHEMA_NAME", name: "Copy" });

    const undone = historyReducer(savedAs, { type: "UNDO" });
    const redone = historyReducer(undone, { type: "REDO" });

    expect(undone.schema.name).toBe("Copy");
    expect(redone.schema.name).toBe("Copy");
  });

  it("clears a selection that may become dangling across undo", () => {
    const historyReducer = withHistory(reducer);
    const entity = createEntity({ name: "users" });
    const added = historyReducer(createInitialState(), { type: "ADD_ENTITY", entity });
    const selected = historyReducer(added, {
      type: "SET_SELECTION",
      selection: { type: "entity", entityId: entity.id },
    });

    expect(historyReducer(selected, { type: "UNDO" }).selection).toEqual({ type: "none" });
  });

  it("RESTORE_DRAFT restores unsaved work as a dirty new draft with fresh history", () => {
    const historyReducer = withHistory(reducer);
    const base = historyReducer(createInitialState(), { type: "ADD_ENTITY", entity: createEntity({ name: "tmp" }) });
    const saved = historyReducer(base, { type: "MARK_SAVED", documentGeneration: base.documentGeneration });
    const users = createEntity({ name: "users" });
    const restored = historyReducer(saved, {
      type: "RESTORE_DRAFT",
      schema: { version: 1, name: "shop", entities: [users], relations: [], viewport: { x: 5, y: 6, zoom: 0.5 } },
    });

    expect(restored.schema.name).toBe("shop");
    expect(restored.schema.entities.map((entity) => entity.name)).toEqual(["users"]);
    expect(restored.viewport).toEqual({ offsetX: 5, offsetY: 6, zoom: 0.5 });
    expect(restored.persistence).toMatchObject({ dirty: true, hasPersistedProject: false, saveState: "idle" });
    expect(restored.history).toEqual([]);
    expect(restored.future).toEqual([]);
  });

  it("SET_BROWSER_DRAFT_AVAILABLE records storage availability without dirtying", () => {
    const state = createInitialState();
    expect(state.persistence.browserDraftAvailable).toBeNull();
    const next = reducer(state, { type: "SET_BROWSER_DRAFT_AVAILABLE", available: false });
    expect(next.persistence.browserDraftAvailable).toBe(false);
    expect(next.persistence.dirty).toBe(false);
    expect(reducer(next, { type: "SET_BROWSER_DRAFT_AVAILABLE", available: false })).toBe(next);
  });

  describe("BUG-02 IMPORT_SCHEMA persistence reset", () => {
    it("resets hasPersistedProject to false on IMPORT_SCHEMA after LOAD_SCHEMA or MARK_SAVED", () => {
      const initial = createInitialState();
      const loaded = reducer(initial, {
        type: "LOAD_SCHEMA",
        schema: { ...initial.schema, name: "prod", entities: [createEntity({ name: "users" })] },
      });
      expect(loaded.persistence).toMatchObject({
        hasPersistedProject: true,
        dirty: false,
        saveState: "saved",
      });

      const importedFromLoaded = reducer(loaded, {
        type: "IMPORT_SCHEMA",
        schema: { ...initial.schema, name: "Imported", entities: [createEntity({ name: "orders" })] },
      });
      expect(importedFromLoaded.persistence).toMatchObject({
        hasPersistedProject: false,
        dirty: true,
        saveState: "idle",
      });

      const edited = reducer(initial, { type: "ADD_ENTITY", entity: createEntity({ name: "a" }) });
      const saved = reducer(edited, { type: "MARK_SAVED", documentGeneration: edited.documentGeneration });
      expect(saved.persistence.hasPersistedProject).toBe(true);

      const importedFromSaved = reducer(saved, {
        type: "IMPORT_SCHEMA",
        schema: { ...initial.schema, name: "Other", entities: [createEntity({ name: "b" })] },
      });
      expect(importedFromSaved.persistence).toMatchObject({
        hasPersistedProject: false,
        dirty: true,
        saveState: "idle",
      });
    });

    it("keeps hasPersistedProject true on APPLY_SCHEMA_DIFF (Smart Merge)", () => {
      const initial = createInitialState();
      const loaded = reducer(initial, {
        type: "LOAD_SCHEMA",
        schema: { ...initial.schema, name: "prod", entities: [createEntity({ name: "users" })] },
      });
      const merged = reducer(loaded, {
        type: "APPLY_SCHEMA_DIFF",
        schema: { ...loaded.schema, entities: [createEntity({ name: "users" }), createEntity({ name: "orders" })] },
      });
      expect(merged.schema.name).toBe("prod");
      expect(merged.persistence).toMatchObject({
        hasPersistedProject: true,
        dirty: true,
        saveState: "idle",
      });
    });
  });

  describe("BUG-03 UNDO / REDO persistence dirty tracking", () => {
    it("marks persistence dirty and saveState idle when UNDO or REDO moves history", () => {
      const historyReducer = withHistory(reducer);
      const edited = historyReducer(createInitialState(), {
        type: "ADD_ENTITY",
        entity: createEntity({ name: "users" }),
      });
      const saved = historyReducer(edited, { type: "MARK_SAVED", documentGeneration: edited.documentGeneration });
      expect(saved.persistence).toMatchObject({
        dirty: false,
        hasPersistedProject: true,
        saveState: "saved",
      });

      const undone = historyReducer(saved, { type: "UNDO" });
      expect(undone.persistence).toMatchObject({
        dirty: true,
        hasPersistedProject: true,
        saveState: "idle",
      });

      const savedAfterUndo = historyReducer(undone, { type: "MARK_SAVED", documentGeneration: undone.documentGeneration });
      expect(savedAfterUndo.persistence).toMatchObject({
        dirty: false,
        saveState: "saved",
      });

      const redone = historyReducer(savedAfterUndo, { type: "REDO" });
      expect(redone.persistence).toMatchObject({
        dirty: true,
        hasPersistedProject: true,
        saveState: "idle",
      });
    });

    it("keeps UNDO and REDO exact no-ops when stacks are empty", () => {
      const historyReducer = withHistory(reducer);
      const loaded = historyReducer(createInitialState(), {
        type: "LOAD_SCHEMA",
        schema: { ...createInitialState().schema, name: "clean" },
      });
      expect(loaded.history).toHaveLength(0);
      expect(loaded.future).toHaveLength(0);

      expect(historyReducer(loaded, { type: "UNDO" })).toBe(loaded);
      expect(historyReducer(loaded, { type: "REDO" })).toBe(loaded);
    });
  });

  describe("BUG-04 MARK_SAVED concurrent edit protection & Save As rebase", () => {
    it("clears dirty when savedSchema matches current schema or is omitted", () => {
      const edited = reducer(createInitialState(), {
        type: "ADD_ENTITY",
        entity: createEntity({ name: "users" }),
      });
      const savedWithRef = reducer(edited, { type: "MARK_SAVED", savedSchema: edited.schema, documentGeneration: edited.documentGeneration });
      expect(savedWithRef.persistence).toMatchObject({
        dirty: false,
        hasPersistedProject: true,
        saveState: "saved",
      });

      const savedLegacy = reducer(edited, { type: "MARK_SAVED", documentGeneration: edited.documentGeneration });
      expect(savedLegacy.persistence).toMatchObject({
        dirty: false,
        hasPersistedProject: true,
        saveState: "saved",
      });
    });

    it("preserves dirty=true and saveState='idle' when edits or undo occurred while save was in flight", () => {
      const historyReducer = withHistory(reducer);
      const s1 = historyReducer(createInitialState(), {
        type: "ADD_ENTITY",
        entity: createEntity({ name: "users" }),
      });
      const inFlightSnapshot = s1.schema;

      // Concurrent edit before MARK_SAVED arrives
      const s2 = historyReducer(s1, {
        type: "ADD_ENTITY",
        entity: createEntity({ name: "orders" }),
      });
      const afterStaleSave = historyReducer(s2, { type: "MARK_SAVED", savedSchema: inFlightSnapshot, documentGeneration: s2.documentGeneration });
      expect(afterStaleSave.persistence).toMatchObject({
        dirty: true,
        hasPersistedProject: true,
        saveState: "idle",
      });

      // Concurrent UNDO before MARK_SAVED arrives
      const undone = historyReducer(s1, { type: "UNDO" });
      const afterUndoStaleSave = historyReducer(undone, { type: "MARK_SAVED", savedSchema: inFlightSnapshot, documentGeneration: undone.documentGeneration });
      expect(afterUndoStaleSave.persistence).toMatchObject({
        dirty: true,
        hasPersistedProject: true,
        saveState: "idle",
      });
    });

    it("is saved when only the camera moved, or an edit was taken back, while the save was in flight", () => {
      const historyReducer = withHistory(reducer);
      const viewport = { offsetX: 300, offsetY: -50, zoom: 0.8 };
      const s1 = historyReducer(createInitialState(), { type: "ADD_ENTITY", entity: createEntity({ name: "users" }) });
      const panned = historyReducer(s1, { type: "SET_VIEWPORT", viewport });

      const saved = historyReducer(panned, { type: "MARK_SAVED", savedSchema: s1.schema, documentGeneration: panned.documentGeneration });
      expect(saved.persistence).toMatchObject({ dirty: false, saveState: "saved" });
      expect(saved.schema.viewport).toEqual({ x: 300, y: -50, zoom: 0.8 });

      const edited = historyReducer(panned, { type: "ADD_ENTITY", entity: createEntity({ name: "orders" }) });
      expect(historyReducer(edited, { type: "MARK_SAVED", savedSchema: s1.schema, documentGeneration: edited.documentGeneration }).persistence)
        .toMatchObject({ dirty: true, saveState: "idle" });
      const undone = historyReducer(edited, { type: "UNDO" });
      expect(historyReducer(undone, { type: "MARK_SAVED", savedSchema: s1.schema, documentGeneration: undone.documentGeneration }).persistence)
        .toMatchObject({ dirty: false, saveState: "saved" });
    });

    it("atomically applies Save As name and rebases history/future with and without concurrent edits", () => {
      const historyReducer = withHistory(reducer);
      const s1 = historyReducer(createInitialState(), {
        type: "ADD_ENTITY",
        entity: createEntity({ name: "users" }),
      });

      // No concurrent edits
      const savedAs = historyReducer(s1, {
        type: "MARK_SAVED",
        savedSchema: s1.schema,
        name: "Copy",
        documentGeneration: s1.documentGeneration,
      });
      expect(savedAs.schema.name).toBe("Copy");
      expect(savedAs.persistence).toMatchObject({
        dirty: false,
        hasPersistedProject: true,
        saveState: "saved",
      });
      const undone = historyReducer(savedAs, { type: "UNDO" });
      const redone = historyReducer(undone, { type: "REDO" });
      expect(undone.schema.name).toBe("Copy");
      expect(redone.schema.name).toBe("Copy");

      // With concurrent edit during Save As
      const s2 = historyReducer(s1, {
        type: "ADD_ENTITY",
        entity: createEntity({ name: "orders" }),
      });
      const savedAsConcurrent = historyReducer(s2, {
        type: "MARK_SAVED",
        savedSchema: s1.schema,
        name: "CopyConcurrent",
        documentGeneration: s2.documentGeneration,
      });
      expect(savedAsConcurrent.schema.name).toBe("CopyConcurrent");
      expect(savedAsConcurrent.schema.entities.map((e) => e.name)).toEqual(["users", "orders"]);
      expect(savedAsConcurrent.persistence).toMatchObject({
        dirty: true,
        hasPersistedProject: true,
        saveState: "idle",
      });
      expect(historyReducer(savedAsConcurrent, { type: "UNDO" }).schema.name).toBe("CopyConcurrent");
    });

    it("ignores stale MARK_SAVED after IMPORT_SCHEMA during an in-flight save (Race 5a)", () => {
      const historyReducer = withHistory(reducer);
      const initial = createInitialState();
      const projA = historyReducer(initial, {
        type: "LOAD_SCHEMA",
        schema: { ...initial.schema, name: "ProjA", entities: [createEntity({ name: "users" })] },
      });
      const editedA = historyReducer(projA, {
        type: "ADD_ENTITY",
        entity: createEntity({ name: "orders" }),
      });
      const inFlightSnapshot = editedA.schema;
      const inFlightGen = editedA.documentGeneration;

      const imported = historyReducer(editedA, {
        type: "IMPORT_SCHEMA",
        schema: { ...initial.schema, name: "ImportedDoc", entities: [createEntity({ name: "invoices" })] },
      });
      expect(imported.documentGeneration).toBe(inFlightGen + 1);
      expect(imported.persistence).toMatchObject({
        hasPersistedProject: false,
        dirty: true,
        saveState: "idle",
      });

      const afterStaleSave = historyReducer(imported, {
        type: "MARK_SAVED",
        savedSchema: inFlightSnapshot,
        documentGeneration: inFlightGen,
      });
      expect(afterStaleSave).toBe(imported);
      expect(afterStaleSave.persistence).toMatchObject({
        hasPersistedProject: false,
        dirty: true,
        saveState: "idle",
      });
    });

    it("ignores stale MARK_SAVED and SET_SAVE_STATE('error') after LOAD_SCHEMA during an in-flight save (Race 5b)", () => {
      const historyReducer = withHistory(reducer);
      const initial = createInitialState();
      const projA = historyReducer(initial, {
        type: "LOAD_SCHEMA",
        schema: { ...initial.schema, name: "ProjA", entities: [createEntity({ name: "users" })] },
      });
      const editedA = historyReducer(projA, {
        type: "ADD_ENTITY",
        entity: createEntity({ name: "orders" }),
      });
      const inFlightSnapshot = editedA.schema;
      const inFlightGen = editedA.documentGeneration;

      const projB = historyReducer(editedA, {
        type: "LOAD_SCHEMA",
        schema: { ...initial.schema, name: "ProjB", entities: [createEntity({ name: "products" })] },
      });
      expect(projB.documentGeneration).toBe(inFlightGen + 1);
      expect(projB.persistence).toMatchObject({
        hasPersistedProject: true,
        dirty: false,
        saveState: "saved",
      });

      const afterStaleMark = historyReducer(projB, {
        type: "MARK_SAVED",
        savedSchema: inFlightSnapshot,
        documentGeneration: inFlightGen,
      });
      expect(afterStaleMark).toBe(projB);
      expect(afterStaleMark.persistence).toMatchObject({
        dirty: false,
        saveState: "saved",
      });

      const afterStaleError = historyReducer(projB, {
        type: "SET_SAVE_STATE",
        saveState: "error",
        documentGeneration: inFlightGen,
      });
      expect(afterStaleError).toBe(projB);
      expect(afterStaleError.persistence.saveState).toBe("saved");
    });

    it("ignores stale Save As MARK_SAVED after LOAD_SCHEMA without renaming or rebasing ProjB history (Race 5c)", () => {
      const historyReducer = withHistory(reducer);
      const initial = createInitialState();
      const projA = historyReducer(initial, {
        type: "LOAD_SCHEMA",
        schema: { ...initial.schema, name: "ProjA", entities: [createEntity({ name: "users" })] },
      });
      const inFlightSnapshot = projA.schema;
      const inFlightGen = projA.documentGeneration;

      const projB = historyReducer(projA, {
        type: "LOAD_SCHEMA",
        schema: { ...initial.schema, name: "ProjB", entities: [createEntity({ name: "products" })] },
      });
      const afterStaleSaveAsClean = historyReducer(projB, {
        type: "MARK_SAVED",
        savedSchema: inFlightSnapshot,
        name: "CopyX",
        documentGeneration: inFlightGen,
      });
      expect(afterStaleSaveAsClean).toBe(projB);
      expect(afterStaleSaveAsClean.schema.name).toBe("ProjB");
      expect(afterStaleSaveAsClean.persistence).toMatchObject({
        dirty: false,
        saveState: "saved",
      });

      // Even if ProjB also accumulated history & future before stale Save As resolves, history/future MUST NOT be rebased
      const projBEdited = historyReducer(projB, {
        type: "ADD_ENTITY",
        entity: createEntity({ name: "categories" }),
      });
      const projBWithFuture = historyReducer(
        historyReducer(projBEdited, { type: "ADD_ENTITY", entity: createEntity({ name: "tags" }) }),
        { type: "UNDO" },
      );
      expect(projBWithFuture.history).toHaveLength(1);
      expect(projBWithFuture.future).toHaveLength(1);

      const afterStaleSaveAsWithHistory = historyReducer(projBWithFuture, {
        type: "MARK_SAVED",
        savedSchema: inFlightSnapshot,
        name: "CopyX",
        documentGeneration: inFlightGen,
      });
      expect(afterStaleSaveAsWithHistory).toBe(projBWithFuture);
      expect(afterStaleSaveAsWithHistory.schema.name).toBe("ProjB");
      expect(afterStaleSaveAsWithHistory.history.every((s) => s.name === "ProjB")).toBe(true);
      expect(afterStaleSaveAsWithHistory.future.every((s) => s.name === "ProjB")).toBe(true);
    });

    it("increments documentGeneration on RESTORE_DRAFT but not on same-document mutations", () => {
      const historyReducer = withHistory(reducer);
      const initial = createInitialState();
      const loaded = historyReducer(initial, {
        type: "LOAD_SCHEMA",
        schema: { ...initial.schema, name: "ProjA", entities: [createEntity({ name: "users" })] },
      });
      const gen = loaded.documentGeneration;
      const inFlightSnapshot = loaded.schema;

      // Same-document mutations MUST NOT increment documentGeneration
      const added = historyReducer(loaded, { type: "ADD_ENTITY", entity: createEntity({ name: "orders" }) });
      expect(added.documentGeneration).toBe(gen);

      const merged = historyReducer(added, {
        type: "APPLY_SCHEMA_DIFF",
        schema: { ...added.schema, entities: [...added.schema.entities, createEntity({ name: "items" })] },
      });
      expect(merged.documentGeneration).toBe(gen);

      const renamed = historyReducer(merged, { type: "SET_SCHEMA_NAME", name: "ProjA-Renamed" });
      expect(renamed.documentGeneration).toBe(gen);

      const undone = historyReducer(renamed, { type: "UNDO" });
      expect(undone.documentGeneration).toBe(gen);

      const redone = historyReducer(undone, { type: "REDO" });
      expect(redone.documentGeneration).toBe(gen);

      // Concurrent edit within the same documentGeneration still marks persisted while keeping dirty=true
      const afterConcurrentSave = historyReducer(added, {
        type: "MARK_SAVED",
        savedSchema: inFlightSnapshot,
        documentGeneration: gen,
      });
      expect(afterConcurrentSave.persistence).toMatchObject({
        hasPersistedProject: true,
        dirty: true,
        saveState: "idle",
      });

      // RESTORE_DRAFT increments documentGeneration and ignores stale prior-document MARK_SAVED
      const restored = historyReducer(loaded, {
        type: "RESTORE_DRAFT",
        schema: { version: 1, name: "Recovered", entities: [createEntity({ name: "draft_tbl" })], relations: [], viewport: { x: 0, y: 0, zoom: 1 } },
      });
      expect(restored.documentGeneration).toBe(gen + 1);
      const afterStale = historyReducer(restored, {
        type: "MARK_SAVED",
        savedSchema: inFlightSnapshot,
        documentGeneration: gen,
      });
      expect(afterStale).toBe(restored);
      expect(afterStale.persistence).toMatchObject({
        hasPersistedProject: false,
        dirty: true,
        saveState: "idle",
      });
    });
  });

  describe("BUG-09 hasOAuthAIAccess tracking & deriveOAuthAIAccess", () => {
    it("does not re-enable an expired 'enabled' OAuth grant when unlocking as non-admin editor", () => {
      const state = createInitialState();
      const expired = reducer(state, {
        type: "SET_AI_ACCESS",
        canUseAI: false,
        authUserEmail: "user@example.com",
        aiAccessStatus: "enabled",
      });
      expect(expired.hasOAuthAIAccess).toBe(false);
      expect(expired.canUseAI).toBe(false);

      const editorUnlocked = reducer(expired, { type: "SET_AUTH", isEditor: true, isAdmin: false });
      expect(editorUnlocked.hasOAuthAIAccess).toBe(false);
      expect(editorUnlocked.canUseAI).toBe(false);

      const adminUnlocked = reducer(editorUnlocked, { type: "SET_AUTH", isEditor: true, isAdmin: true });
      expect(adminUnlocked.canUseAI).toBe(true);

      const relocked = reducer(adminUnlocked, { type: "SET_AUTH", isEditor: false, isAdmin: false });
      expect(relocked.canUseAI).toBe(false);
    });

    it("does not leak admin-only canUseAI into hasOAuthAIAccess when locking", () => {
      const adminState = reducer(createInitialState(), { type: "SET_AUTH", isEditor: true, isAdmin: true });
      const synced = reducer(adminState, {
        type: "SET_AI_ACCESS",
        canUseAI: true,
        hasOAuthAIAccess: false,
        authUserEmail: null,
        aiAccessStatus: null,
      });
      expect(synced.hasOAuthAIAccess).toBe(false);
      expect(synced.canUseAI).toBe(true);

      const locked = reducer(synced, { type: "SET_AUTH", isEditor: false, isAdmin: false });
      expect(locked.canUseAI).toBe(false);

      // Even when hasOAuthAIAccess is omitted on direct SET_AI_ACCESS call while admin
      const syncedFallback = reducer(adminState, {
        type: "SET_AI_ACCESS",
        canUseAI: true,
        authUserEmail: null,
        aiAccessStatus: null,
      });
      expect(syncedFallback.hasOAuthAIAccess).toBe(false);
      expect(reducer(syncedFallback, { type: "SET_AUTH", isEditor: false, isAdmin: false }).canUseAI).toBe(false);
    });

    it("derives OAuth AI access accurately across all /api/auth/me payload shapes", () => {
      const now = Date.parse("2026-12-23T00:00:00Z");
      const past = "2026-12-22T00:00:00Z";
      const future = "2026-12-24T00:00:00Z";

      expect(deriveOAuthAIAccess({ serverReachable: false, canUseAI: true, editorRole: null, aiAccessGrant: { status: "enabled", expiresAt: null } }, now)).toBe(false);
      expect(deriveOAuthAIAccess({ serverReachable: true, canUseAI: false, editorRole: null, aiAccessGrant: { status: "enabled", expiresAt: past } }, now)).toBe(false);
      expect(deriveOAuthAIAccess({ serverReachable: true, canUseAI: true, editorRole: null, aiAccessGrant: { status: "enabled", expiresAt: null } }, now)).toBe(true);
      expect(deriveOAuthAIAccess({ serverReachable: true, canUseAI: true, editorRole: "admin", aiAccessGrant: null }, now)).toBe(false);
      expect(deriveOAuthAIAccess({ serverReachable: true, canUseAI: true, editorRole: "admin", aiAccessGrant: { status: "disabled", expiresAt: null } }, now)).toBe(false);
      expect(deriveOAuthAIAccess({ serverReachable: true, canUseAI: true, editorRole: "admin", aiAccessGrant: { status: "enabled", expiresAt: past } }, now)).toBe(false);
      expect(deriveOAuthAIAccess({ serverReachable: true, canUseAI: true, editorRole: "admin", aiAccessGrant: { status: "enabled", expiresAt: future } }, now)).toBe(true);
      expect(deriveOAuthAIAccess({ serverReachable: true, canUseAI: true, editorRole: "admin", aiAccessGrant: { status: "enabled", expiresAt: null } }, now)).toBe(true);
    });
  });
});
