import { hasTableChanges, listTableChanges, mergeChanges } from "../core/merge/threeWay";
import { recalcAllEntities } from "./reducer";
import type { AppState, Action } from "./types";
import { pruneView } from "./view";

const MAX_HISTORY = 50;

function sameItems<T>(left: T[], right: T[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

function schemaChanged(previous: AppState["schema"], next: AppState["schema"]): boolean {
  return previous.name !== next.name ||
    previous.version !== next.version ||
    previous.viewport?.x !== next.viewport?.x ||
    previous.viewport?.y !== next.viewport?.y ||
    previous.viewport?.zoom !== next.viewport?.zoom ||
    !sameItems(previous.entities, next.entities) ||
    !sameItems(previous.relations, next.relations);
}

const SCHEMA_ACTIONS = new Set([
  "ADD_ENTITY",
  "UPDATE_ENTITY",
  "DELETE_ENTITY",
  "MOVE_ENTITY",
  "ADD_COLUMN",
  "UPDATE_COLUMN",
  "DELETE_COLUMN",
  "ADD_RELATION",
  "UPDATE_RELATION",
  "DELETE_RELATION",
  "IMPORT_SCHEMA",
  "LOAD_SAMPLE",
  "APPLY_SCHEMA_DIFF",
  "MERGE_SERVER_SCHEMA",
  "AUTO_LAYOUT",
  "APPLY_AI_RELATIONS",
]);

/** Undo takes back what an AI or a teammate has just saved, like a change made here. All other steps keep it. */
function followServerChanges(state: AppState, newState: AppState): AppState {
  const follow = (step: AppState["schema"]) => recalcAllEntities(mergeChanges(state.schema, step, newState.schema));
  // Without a message about it, the next undo should not be about it either.
  const isAnnounced = hasTableChanges(listTableChanges(state.schema, newState.schema));
  return {
    ...newState,
    history: isAnnounced ? [...state.history, state.schema].slice(-MAX_HISTORY) : state.history.map(follow),
    future: state.future.map(follow),
  };
}

export function withHistory(
  baseReducer: (state: AppState, action: Action) => AppState,
): (state: AppState, action: Action) => AppState {
  return (state: AppState, action: Action): AppState => {
    if (action.type === "UNDO") {
      if (state.history.length === 0) return state;
      const previous = state.history[state.history.length - 1];
      return {
        ...state,
        schema: { ...previous, viewport: state.schema.viewport },
        isSample: false,
        view: pruneView(state.view, previous),
        history: state.history.slice(0, -1),
        future: [state.schema, ...state.future],
        mode: "select",
        addRelationState: null,
        selection: { type: "none" },
        persistence: {
          ...state.persistence,
          dirty: true,
          saveState: "idle",
        },
      };
    }

    if (action.type === "REDO") {
      if (state.future.length === 0) return state;
      const next = state.future[0];
      return {
        ...state,
        schema: { ...next, viewport: state.schema.viewport },
        isSample: false,
        view: pruneView(state.view, next),
        history: [...state.history, state.schema],
        future: state.future.slice(1),
        mode: "select",
        addRelationState: null,
        selection: { type: "none" },
        persistence: {
          ...state.persistence,
          dirty: true,
          saveState: "idle",
        },
      };
    }

    const newState = baseReducer(state, action);
    if (newState === state) return state;

    const rebasedName =
      action.type === "SET_SCHEMA_NAME"
        ? action.name
        : action.type === "MARK_SAVED"
          ? action.name
          : undefined;
    if (rebasedName !== undefined) {
      const rebaseName = (schema: AppState["schema"]) => ({ ...schema, name: rebasedName });
      return {
        ...newState,
        history: state.history.map(rebaseName),
        future: state.future.map(rebaseName),
      };
    }

    if (SCHEMA_ACTIONS.has(action.type) && !schemaChanged(state.schema, newState.schema)) {
      return newState;
    }

    if (action.type === "MOVE_ENTITY" && action.recordHistory === false) {
      return { ...newState, future: [] };
    }

    const isReopened = action.type === "REOPEN_PROJECT" && newState.persistence.hasPersistedProject;
    if (action.type === "LOAD_SCHEMA" || action.type === "RESTORE_DRAFT" || isReopened) {
      return {
        ...newState,
        history: [],
        future: [],
      };
    }

    if (action.type === "MERGE_SERVER_SCHEMA") return followServerChanges(state, newState);

    if (SCHEMA_ACTIONS.has(action.type)) {
      const newHistory = [...state.history, state.schema];
      if (newHistory.length > MAX_HISTORY) {
        newHistory.shift();
      }
      return {
        ...newState,
        history: newHistory,
        future: [],
      };
    }

    return newState;
  };
}
