import { hasEqualValues, isEqual, mergeChanges } from "../../client/src/core/merge/threeWay";
import { getColumnPair, isSuggestion } from "../../client/src/core/model/graph";
import type { Entity, ERDSchema } from "../../client/src/core/model/types";
import { readStoredSchema } from "../../client/src/core/storage/index";
import { RefusedError, type ErdApi, type SavedChange, type StoredProject } from "./api";

// An id can be any text, so it is quoted.
const toTableKey = (id: string) => JSON.stringify(["table", id]);
const toColumnKey = (tableId: string, id: string) => JSON.stringify(["column", tableId, id]);
const toRelationKey = (id: string) => JSON.stringify(["relation", id]);

const listKeys = ({ entities, relations }: ERDSchema) => new Set([
  ...entities.flatMap(({ id, columns }) => [toTableKey(id), ...columns.map((column) => toColumnKey(id, column.id))]),
  ...relations.map(({ id }) => toRelationKey(id)),
]);

const pickParts = (entities: readonly Entity[], isWanted: (key: string) => boolean) => entities
  .filter(({ id }) => isWanted(toTableKey(id)))
  .map((entity) => ({ ...entity, columns: entity.columns.filter(({ id }) => isWanted(toColumnKey(entity.id, id))) }));

/**
 * The project without a change. What others did since then stays: what they changed
 * or deleted, the relations that they drew, and what these relations join.
 */
export function takeBack({ before, after }: Pick<SavedChange, "before" | "after">, current: ERDSchema): ERDSchema {
  const [keysBefore, keysAfter, currentKeys] = [before, after, current].map(listKeys);
  const isDeletedSince = (key: string) => keysAfter.has(key) && !currentKeys.has(key);

  const known = new Map(after.relations.map((relation) => [relation.id, relation]));
  const drawnSince = current.relations.filter((relation) => !isEqual(relation, known.get(relation.id)));
  const joinedSince = new Set(drawnSince.filter((relation) => !isSuggestion(relation)).map(getColumnPair));
  const usedSince = new Set(drawnSince.flatMap(({ sourceEntityId, sourceColumnId, targetEntityId, targetColumnId }) => [
    toTableKey(sourceEntityId), toColumnKey(sourceEntityId, sourceColumnId), toTableKey(targetEntityId), toColumnKey(targetEntityId, targetColumnId),
  ]));

  // What the change added and others use now counts as added by them.
  const base = { ...after, entities: pickParts(after.entities, (key) => keysBefore.has(key) || !usedSince.has(key)) };
  return mergeChanges(base, current, {
    entities: pickParts(before.entities, (key) => !isDeletedSince(key)),
    relations: before.relations.filter((relation) => {
      const key = toRelationKey(relation.id);
      return keysAfter.has(key) ? currentKeys.has(key) : !joinedSince.has(getColumnPair(relation));
    }),
  });
}

const MAX_UNDO_STEPS = 20;

/** A save whose answer has not come. */
interface PendingSave {
  isUndo: boolean;
  sent: ERDSchema;
  /** What it was based on. */
  etag: string;
  version: number | undefined;
  /** Others have saved since, so that nobody can find out any more whether it was stored. */
  isUnknown?: boolean;
}

interface Step {
  before: ERDSchema;
  after: ERDSchema;
  /** Of what it saved. */
  uid: string | undefined;
  version: number | undefined;
  /** The save of the change itself, or of its undo. */
  pending?: PendingSave;
  isTakenBack?: boolean;
}

/** Why an undo has saved nothing. */
export type UndoProblem = "nothing to undo" | "taken back before" | "unknown change" | "unknown undo" | "no effect";

/** As the server gives it back, without what reading it cleans up. */
const clean = (schema: ERDSchema) => readStoredSchema(JSON.parse(JSON.stringify(schema)));

/** Whether the project has replaced the one that was changed: a new one with its name, or an older backup of it. */
const isReplaced = ({ uid, version = Infinity }: StoredProject, step: Step) =>
  uid !== undefined && step.uid !== undefined && (uid !== step.uid || version < (step.version ?? 0));

/** What this server has changed, so that it can take back exactly that. Changes and undos must not run at the same time. */
export class UndoHistory {
  readonly #api: ErdApi;
  /** By project, the newest last. Only the newest can wait for its answer, and nothing is kept below an unknown one. */
  readonly #steps = new Map<string, Step[]>();

  constructor(api: ErdApi) {
    this.#api = api;
  }

  forget(name: string): void {
    this.#steps.delete(name);
  }

  /** `ErdApi.updateProject`, for a change that can be taken back. */
  change(name: string, apply: (schema: ERDSchema) => ERDSchema): Promise<SavedChange> {
    return this.#api.updateProject(name, apply, {
      load: () => this.#load(name),
      save: (project, sent) => {
        const { schema: before, uid, version } = project;
        const step: Step = { before, after: sent, uid, version };
        this.#steps.set(name, [...(this.#steps.get(name) ?? []), step]);
        return this.#save(step, false, project, sent);
      },
    });
  }

  /** Takes the last change back. */
  async undo(name: string): Promise<SavedChange | UndoProblem> {
    const last = this.#getLast(name);
    if (!last) return "nothing to undo";
    // Loading can settle what the last change is.
    const findStep = () => {
      const step = this.#getLast(name);
      return last.isTakenBack || step?.pending ? undefined : step;
    };
    const saved = await this.#api.updateProject(name, (schema) => {
      const step = findStep();
      return step ? takeBack(step, schema) : schema;
    }, {
      load: () => this.#load(name),
      save: (project, sent) => this.#save(findStep()!, true, project, sent),
    });
    if (saved.isSaved) return saved;
    if (last.isTakenBack) return "taken back before";
    const step = this.#getLast(name);
    if (!step) return "nothing to undo";
    if (step.pending) return step.pending.isUndo ? "unknown undo" : "unknown change";
    this.#remove(name, step);
    return "no effect";
  }

  #getLast(name: string): Step | undefined {
    return this.#steps.get(name)?.at(-1);
  }

  #remove(name: string, step: Step): void {
    this.#steps.set(name, (this.#steps.get(name) ?? []).filter((other) => other !== step));
  }

  /** Loads a project, and finds out what became of a save whose answer was lost. */
  async #load(name: string): Promise<StoredProject | null> {
    const project = await this.#api.load(name);
    const last = this.#getLast(name);
    if (last && isReplaced(project, last)) this.forget(name);
    else if (last?.pending && !last.pending.isUnknown) return this.#settleWith(project, last, last.pending);
    return project;
  }

  async #settleWith(project: StoredProject, step: Step, pending: PendingSave): Promise<StoredProject | null> {
    const { name, etag, version } = project;
    if (etag === pending.etag) {
      // The save can still be on its way. After this one it is too late for it.
      const saved = await this.#api.save(project, project.schema);
      if (saved) this.#settle(name, step, false);
      return saved;
    }
    const next = pending.version === undefined ? undefined : pending.version + 1;
    if (hasEqualValues(clean(project.schema), clean(pending.sent))) this.#settle(name, step, true, next);
    // There was one save since, and it was not this one.
    else if (next !== undefined && version === next) this.#settle(name, step, false);
    else {
      pending.isUnknown = true;
      this.#steps.set(name, [step]);
    }
    return project;
  }

  /** Saves a change or its undo, and notes that before, because the answer can get lost. */
  async #save(step: Step, isUndo: boolean, project: StoredProject, sent: ERDSchema): Promise<StoredProject | null> {
    const { name, etag, version } = project;
    step.pending = { isUndo, sent, etag, version };
    try {
      const saved = await this.#api.save(project, sent);
      this.#settle(name, step, saved !== null, saved?.version);
      return saved;
    } catch (err) {
      if (err instanceof RefusedError) this.#settle(name, step, false);
      throw err;
    }
  }

  #settle(name: string, step: Step, isStored: boolean, version?: number): void {
    const isUndo = step.pending?.isUndo;
    step.pending = undefined;
    if (isUndo) step.isTakenBack = isStored;
    else if (isStored) step.version = version;
    // An undo that was stored, or a change that was not.
    if (isStored === isUndo) this.#remove(name, step);
    const steps = this.#steps.get(name) ?? [];
    const settled = steps.filter(({ pending }) => !pending);
    // With the oldest goes an unknown one below it.
    if (settled.length > MAX_UNDO_STEPS) this.#steps.set(name, steps.slice(steps.indexOf(settled[0]) + 1));
  }
}
