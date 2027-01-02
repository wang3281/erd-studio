import { describe, expect, it } from "vitest";
import { AROUND_A_LOSS, MAKERS, suggestPairs, WEIGHTED, type Maker, type Random, type Snapshot } from "./actions";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { createRandom } from "../lib/random";
import {
  acceptSuggestions, countSteps, countUndone, createInitialState, exportToJSON, getDomainKeys, importFromJSON, reduce,
  type Action, type AppState, type ERDSchema,
} from "../product/state";

const WALKS = 150;
const WALKS_AROUND_A_LOSS = 50;
const STEPS = 30;

/** A document as the person knows it, without where the camera is. */
const contentOf = ({ name, entities, relations }: ERDSchema) => JSON.stringify([name, entities, relations]);

/** What the app has to know about the open document. The guard keeps count of it in its own way. */
interface Document {
  /** The content that needs no saving: the one on the server, or that of an untouched sample or empty canvas. */
  clean: string | null;
  /** Whether it is a project on the server. */
  isStored: boolean;
}

type Type = Action["type"];
/** These put another document in place of the one that was open. */
const REPLACING: Partial<Record<Type, (after: AppState) => Document>> = {
  IMPORT_SCHEMA: () => ({ clean: null, isStored: false }),
  RESTORE_DRAFT: () => ({ clean: null, isStored: false }),
  LOAD_SCHEMA: ({ schema }) => ({ clean: contentOf(schema), isStored: true }),
  LOAD_SAMPLE: ({ schema }) => ({ clean: contentOf(schema), isStored: false }),
};
/** Nobody expects these to be undone. */
const NOT_UNDONE = new Set<Type>(["UNDO", "REDO", "LOAD_SCHEMA", "RESTORE_DRAFT", "SET_SCHEMA_NAME", "MARK_SAVED", "LOSE_PROJECT", "REOPEN_PROJECT"]);

/** Everything that the lines and cards are worked out from. That takes seconds in a large project, so it is only done for a new list. */
const pictureOf = ({ schema, view }: AppState) => [schema.entities, schema.relations, view.hiddenEntityIds];

/** Everything that names a table, column or relation, and the names that are wrong. */
function findLostReferences({ schema, selection, view, addRelationState }: AppState): string[] {
  const columns = new Map(schema.entities.map((entity) => [entity.id, new Set(entity.columns.map(({ id }) => id))]));
  const hasColumn = (entityId?: string, columnId?: string) => columns.get(entityId ?? "")?.has(columnId ?? "") === true;
  const isLost = {
    "a line without an end": schema.relations.some((relation) =>
      !hasColumn(relation.sourceEntityId, relation.sourceColumnId) || !hasColumn(relation.targetEntityId, relation.targetColumnId)),
    "the selection": selection.type === "entity" ? !columns.has(selection.entityId)
      : selection.type === "column" ? !hasColumn(selection.entityId, selection.columnId)
        : selection.type === "entities" ? selection.entityIds.some((id) => !columns.has(id))
          : selection.type === "relation" && !schema.relations.some(({ id }) => id === selection.relationId),
    "the start of a new line": Boolean(addRelationState?.sourceEntityId) && !hasColumn(addRelationState?.sourceEntityId, addRelationState?.sourceColumnId),
    "the hidden tables": view.hiddenEntityIds.some((id) => !columns.has(id)),
    "the join path": view.path !== null && (!columns.has(view.path.fromId) || (view.path.toId !== null && !columns.has(view.path.toId))),
    "the domain filter": view.domains.some((key) => !getDomainKeys(schema.entities).includes(key)),
    "an id that is there twice": columns.size < schema.entities.length || new Set(schema.relations.map(({ id }) => id)).size < schema.relations.length
      || schema.entities.some((entity) => columns.get(entity.id)!.size < entity.columns.length),
  };
  return Object.entries(isLost).flatMap(([what, lost]) => lost ? [what] : []);
}

const isGuess = ({ source, cardinality, onDelete, onUpdate }: ERDSchema["relations"][number]) =>
  source === "inferred" && cardinality === "N:1" && !onDelete && !onUpdate;
const sidesOf = (relation: ERDSchema["relations"][number]) =>
  [JSON.stringify([relation.sourceEntityId, relation.sourceColumnId]), JSON.stringify([relation.targetEntityId, relation.targetColumnId])];
const pairOf = (relation: ERDSchema["relations"][number]) => sidesOf(relation).sort().join();
/** The pairs of columns between which there is a line that is more than a guess. */
const getJoinedPairs = ({ relations }: ERDSchema) => new Set(relations.filter((relation) => !isGuess(relation)).map(pairOf));
const hasSettledGuess = (schema: ERDSchema) => {
  const joined = getJoinedPairs(schema);
  return schema.relations.some((relation) => isGuess(relation) && joined.has(pairOf(relation)));
};

const UNCLEAR = "can be either";
/** The columns whose foreign key mark is not what the lines say, or where the lines do not say it. */
function findWrongMarks({ entities, relations }: ERDSchema): Map<string, string> {
  const children = new Set<string>();
  const unclear = new Set<string>(); // which end of a 1:1 or N:M line holds the key is not written down
  for (const relation of relations) {
    const [source, target] = sidesOf(relation);
    if (isGuess(relation)) continue;
    if (relation.cardinality === "1:N") children.add(target);
    else if (relation.cardinality === "N:1") children.add(source);
    else [source, target].forEach((side) => unclear.add(side));
  }
  const wrong = new Map<string, string>();
  for (const entity of entities) {
    for (const column of entity.columns) {
      const side = JSON.stringify([entity.id, column.id]);
      if (unclear.has(side)) wrong.set(side, UNCLEAR);
      else if (column.isForeignKey !== children.has(side)) wrong.set(side, column.isForeignKey ? "is left over" : "is missing");
    }
  }
  return wrong;
}

/** JSON in which the order of the fields does not matter. */
const sorted = (value: unknown) => JSON.stringify(value, (_, item: unknown) =>
  item && typeof item === "object" && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1))) : item);
/** The names, texts and lines of a document, for which the numbers do not matter. */
const wordsOf = ({ name, entities, relations }: ERDSchema) =>
  sorted([name, entities.map(({ position: _, width: __, height: ___, ...rest }) => rest), relations]);

/** Law: what the editor has on its canvas can be exported or saved, and opened again as the same document. */
function findOpeningProblem(schema: ERDSchema): string | null {
  const { schema: opened, error } = importFromJSON(exportToJSON(schema));
  if (error) return "cannot be opened again";
  if (wordsOf(opened) !== wordsOf(schema)) return "loses something when it is opened again";
  if (exportToJSON(importFromJSON(exportToJSON(opened)).schema) !== exportToJSON(opened)) return "changes each time it is opened";
  const isOrdinary = schema.entities.every(({ position: { x, y }, width }) => Math.max(Math.abs(x), Math.abs(y), width) < 50_000);
  return isOrdinary && sorted(opened.entities) !== sorted(schema.entities) ? "has moved when it is opened again" : null;
}

/** The step that takes another one back, for those where a person can do that by hand. */
function reverse(before: AppState, action: Action): Action | null {
  const pick = (from: object, changes: object) => Object.fromEntries(Object.keys(changes).map((key) => [key, from[key as never]]));
  const entity = "entityId" in action ? before.schema.entities.find(({ id }) => id === action.entityId) : undefined;
  switch (action.type) {
    case "UPDATE_ENTITY": return { ...action, changes: pick(entity!, action.changes) };
    case "MOVE_ENTITY": return { ...action, position: entity!.position };
    case "UPDATE_COLUMN": return { ...action, changes: pick(entity!.columns.find(({ id }) => id === action.columnId)!, action.changes) };
    case "UPDATE_RELATION": return { ...action, changes: pick(before.schema.relations.find(({ id }) => id === action.relationId)!, action.changes) };
    case "ADD_ENTITY": return { type: "DELETE_ENTITY", entityId: action.entity.id };
    case "ADD_COLUMN": return { type: "DELETE_COLUMN", entityId: action.entityId, columnId: action.column.id };
    case "SET_VIEW": return { ...action, changes: pick(before.view, action.changes) };
    case "SET_VIEWPORT": return { ...action, viewport: before.viewport };
    case "SET_SELECTION": return { ...action, selection: before.selection };
    case "SET_THEME": return { ...action, theme: before.theme };
    default: return action.type.startsWith("TOGGLE_") ? action : null;
  }
}
const screenOf = ({ schema, viewport, view, selection, ui, theme }: AppState) => JSON.stringify([contentOf(schema), viewport, view, selection, ui, theme]);

describe("The editor, in random sequences of everything that it can do", () => {
  const found = new Set<string>();
  const seen = new Map<Type, number>();
  let suggestions = 0;
  const makeAction = (random: Random, type: Type, state: AppState, sent: Snapshot) => (MAKERS[type] as Maker<Type>)(random, state, sent) as Action | null;

  /** Only a step after which it is another one is to blame, and most steps leave the document alone. */
  const openingProblems = new WeakMap<ERDSchema["entities"], WeakMap<ERDSchema["relations"], string | null>>();
  function getOpeningProblem(schema: ERDSchema): string | null {
    const known = openingProblems.get(schema.entities) ?? new WeakMap<ERDSchema["relations"], string | null>();
    openingProblems.set(schema.entities, known);
    if (!known.has(schema.relations)) known.set(schema.relations, findOpeningProblem(schema));
    return known.get(schema.relations)!;
  }

  /** The laws that need no more than the state before a step and after it. */
  function checkStep(before: AppState, action: Action): AppState {
    const { type } = action;
    const after = reduce(before, action);
    seen.set(type, (seen.get(type) ?? 0) + 1);

    for (const what of findLostReferences(after)) if (!findLostReferences(before).includes(what)) found.add(`${type}: leaves ${what}`);
    if (reduce(after, { type: "REMEASURE" }) !== after) found.add(`${type}: leaves cards of the wrong size`);
    const isUndo = type === "UNDO" || type === "REDO";
    const isReplacing = REPLACING[type] || (type === "REOPEN_PROJECT" && after.schema !== before.schema);
    // Marks that were wrong when somebody else saved them are not the fault of the merge.
    const wrongMarks = new Set([before.schema, ...(type === "MERGE_SERVER_SCHEMA" ? [action.schema] : [])].flatMap((schema) => [...findWrongMarks(schema).keys()]));
    for (const [side, problem] of isReplacing || isUndo ? [] : findWrongMarks(after.schema)) {
      if (problem !== UNCLEAR && !wrongMarks.has(side)) found.add(`${type}: the foreign key mark of a column ${problem}`);
    }
    if (!isReplacing && !isUndo && JSON.stringify(pictureOf(before)) === JSON.stringify(pictureOf(after))
      && pictureOf(after).some((list, index) => list !== pictureOf(before)[index])) found.add(`${type}: has the same picture worked out again`);

    if (after.schema !== before.schema && hasSettledGuess(after.schema) && !hasSettledGuess(before.schema)) found.add(`${type}: a guess stays beside the line that settles it`);
    const back = reverse(before, action);
    if (back && screenOf(reduce(after, back)) !== screenOf(before)) found.add(`${type} and back: not the same screen as before`);
    const problem = getOpeningProblem(after.schema);
    if (problem && problem !== getOpeningProblem(before.schema)) found.add(`${type}: a document that ${problem}`);
    return after;
  }

  /** Law: once a suggestion is accepted, there is a line between its two columns. */
  function checkSuggestions(schema: ERDSchema, pairs: ReturnType<typeof suggestPairs>): void {
    const state = { ...createInitialState(), schema };
    const joined = getJoinedPairs(reduce(state, { type: "APPLY_AI_RELATIONS", relations: acceptSuggestions(schema, pairs) }).schema);
    const sideOf = (table: string, name: string) => {
      const entity = schema.entities.find((candidate) => candidate.name === table)!;
      return JSON.stringify([entity.id, entity.columns.find((column) => column.name === name)!.id]);
    };
    suggestions += pairs.length;
    for (const [a, b, c, d] of pairs) {
      if (!joined.has([sideOf(a, b), sideOf(c, d)].sort().join())) found.add("APPLY_AI_RELATIONS: a suggestion that was accepted is not drawn");
    }
  }

  function walk(seed: number, types: readonly Type[]): void {
    const random = createRandom(seed);
    let state = createInitialState();
    let open: Document = { clean: contentOf(state.schema), isStored: false };
    let past: Document[] = [];
    let future: Document[] = [];
    let sent: Snapshot & { document: Document } = { ...state, document: open };

    /** What is wrong in what the app says about the document. */
    const findWrongState = (after: AppState, document: Document) => {
      const { dirty, hasPersistedProject } = after.persistence;
      const isUnsaved = contentOf(after.schema) !== document.clean;
      return [
        ...(isUnsaved && !dirty ? ["changes that are not saved are not marked"] : []),
        ...(!isUnsaved && dirty ? ["marked as unsaved, but it is what was saved"] : []),
        ...(hasPersistedProject !== document.isStored ? [document.isStored ? "is no longer the saved project" : "counts as a saved project"] : []),
      ];
    };
    /** Only the step after which it is wrong for the first time is to blame. */
    const checkState = (step: string, known: string[], after: AppState, document: Document) => {
      for (const problem of findWrongState(after, document)) if (!known.includes(problem)) found.add(`${step}: ${problem}`);
    };

    for (let i = 0; i < STEPS; i++) {
      const type = random.pick(types);
      const action = makeAction(random, type, state, sent);
      if (!action) continue;
      const before = state;
      const after = checkStep(before, action);
      const wrongBefore = findWrongState(before, open);
      const hasEdit = contentOf(after.schema) !== contentOf(before.schema);
      let isStep = hasEdit && !NOT_UNDONE.has(type);
      // More could be done here than the one step that is taken.
      for (let more = 0; more < 2; more++) {
        const other = makeAction(random, random.pick(types), state, sent);
        if (other) checkStep(before, other);
      }
      if (random.next() < 0.2) checkSuggestions(before.schema, suggestPairs(random, before.schema));

      // Undo, redo and the mark of unsaved changes, against the guard's own count.
      if (type === "UNDO" || type === "REDO") {
        const [from, to] = type === "UNDO" ? [past, future] : [future, past];
        if (from.length === 0) {
          expect(after, `${type} without a step`).toBe(before);
          continue;
        }
        to.push(open);
        open = from.pop()!;
      } else if (REPLACING[type]) {
        if (NOT_UNDONE.has(type)) [past, future] = [[], []];
        else [past, future] = [[...past, open], []];
        open = REPLACING[type](after);
      } else if (action.type === "MARK_SAVED") {
        if (sent.document === open) Object.assign(open, { isStored: true, clean: contentOf({ ...sent.schema, name: action.name ?? sent.schema.name }) });
        else if (JSON.stringify([before.schema, before.persistence]) !== JSON.stringify([after.schema, after.persistence])) {
          found.add("MARK_SAVED: the answer to the save of another document changes this one");
          continue; // or else the app and the guard would speak of different documents from here on
        }
      } else if (action.type === "MERGE_SERVER_SCHEMA") {
        if (action.documentGeneration !== before.documentGeneration) {
          if (after !== before) found.add("MERGE_SERVER_SCHEMA: what somebody saved in another document changes this one");
          continue;
        }
        open.clean = contentOf({ ...reduce(createInitialState(), { type: "LOAD_SCHEMA", schema: action.schema }).schema, name: after.schema.name });
        // Undo takes it back, unless only tables have moved. What was undone before can still be done again.
        isStep = countSteps(after) > countSteps(before);
        if (isStep) past = [...past, open];
        if (countUndone(after) !== countUndone(before)) found.add("MERGE_SERVER_SCHEMA: what was undone cannot be done again");
        if (!isStep && wordsOf(after.schema) !== wordsOf(before.schema)) found.add("MERGE_SERVER_SCHEMA: what somebody else changed cannot be undone");
      } else if (action.type === "LOSE_PROJECT" || action.type === "REOPEN_PROJECT") {
        const { dirty, hasPersistedProject, lostProject } = before.persistence;
        const isLate = action.documentGeneration !== before.documentGeneration || (!hasPersistedProject && (dirty || !lostProject));
        if (isLate || (!hasPersistedProject && type === "LOSE_PROJECT")) {
          if (after !== before) found.add(`${type}: news about another document changes this one`);
          continue;
        }
        if (type === "REOPEN_PROJECT" && !dirty) {
          [past, future] = [[], []];
          open = { clean: contentOf(after.schema), isStored: true };
        } else {
          if (screenOf(after) !== screenOf(before) || countSteps(after) !== countSteps(before) || countUndone(after) !== countUndone(before)) {
            found.add(`${type}: changes what is on the screen, or what can be undone`);
          }
          // The server has nothing of it any more. An answer to a save from before is about another document.
          const draft: Document = { clean: dirty ? null : open.clean, isStored: false };
          [past, future] = [past, future].map((steps) => steps.map((step) => (step === open ? draft : step)));
          open = draft;
        }
      } else if (action.type === "SET_SAVE_STATE") {
        if (action.saveState === "saving") sent = { schema: before.schema, documentGeneration: before.documentGeneration, document: open };
        else if (sent.document !== open && before.persistence.saveState !== after.persistence.saveState) {
          found.add("SET_SAVE_STATE: the answer to the save of another document changes this one");
        }
      } else if (isStep) {
        [past, future] = [[...past, open], []];
      }
      checkState(type, wrongBefore, after, open);

      if (hasEdit && isStep) {
        const undone = reduce(after, { type: "UNDO" });
        if (contentOf(undone.schema) !== contentOf(before.schema)) found.add(`${type}, UNDO: not the document from before`);
        const kind = REPLACING[type] ? ` of ${type}` : "";
        checkState(`UNDO${kind}`, findWrongState(after, open), undone, past.at(-1)!);
        const redone = reduce(undone, { type: "REDO" });
        if (contentOf(redone.schema) !== contentOf(after.schema)) found.add(`${type}, UNDO, REDO: not the document from before`);
        checkState(`REDO${kind}`, findWrongState(undone, past.at(-1)!), redone, open);
      } else if (!hasEdit && !REPLACING[type] && countSteps(after) > countSteps(before) && type !== "REDO") {
        found.add(`${type}: a step to undo in which nothing changes`);
        [past, future] = [[...past, open], []];
      }
      state = after;
    }
  }

  it("keeps its marks, references and history right", async () => {
    for (let seed = 1; seed <= WALKS; seed++) walk(seed, WEIGHTED);
    for (let seed = 1; seed <= WALKS_AROUND_A_LOSS; seed++) walk(seed, AROUND_A_LOSS);
    for (const type of new Set([...WEIGHTED, ...AROUND_A_LOSS])) expectAtLeast(10, `${type} actions`, seen.get(type) ?? 0);
    expectAtLeast(500, "suggestions", suggestions);
    await expectOnlyKnown("editor", [...found].sort());
  });
});
