import type { AppState, Action, Selection } from "./types";
import type { ERDSchema, Relation } from "../core/model/types";
import { createSchema } from "../core/model/factory";
import { dropSettledGuesses } from "../core/model/graph";
import { hasEqualValues, mergeChanges } from "../core/merge/threeWay";
import { recalcEntityDimensions } from "../canvas/measure";
import { layoutByDomain } from "../core/layout/domain";
import { loadThemePreference } from "./preferences";
import { changeView, DEFAULT_VIEW, pruneView, resetView } from "./view";

/** Recalc width+height for all entities in a schema. */
export function recalcAllEntities(schema: ERDSchema): ERDSchema {
  return {
    ...schema,
    entities: schema.entities.map(recalcEntityDimensions),
  };
}

/** Whether two schemas differ at most in where the camera is. Every edit replaces the array it changes. */
export function isSameContent(left: ERDSchema, right: ERDSchema): boolean {
  return left.entities === right.entities &&
    left.relations === right.relations &&
    left.name === right.name &&
    left.version === right.version;
}

export interface OAuthAIAccessSessionLike {
  serverReachable: boolean;
  canUseAI: boolean;
  editorRole: "admin" | "editor" | null;
  aiAccessGrant: { status: string; expiresAt?: string | null } | null;
}

function isActiveOAuthGrant(
  grant: OAuthAIAccessSessionLike["aiAccessGrant"],
  nowMs = Date.now(),
): boolean {
  if (!grant || grant.status !== "enabled") return false;
  if (!grant.expiresAt) return true;
  const expiresAtMs = Date.parse(grant.expiresAt);
  return Number.isFinite(expiresAtMs) && expiresAtMs > nowMs;
}

export function deriveOAuthAIAccess(
  info: OAuthAIAccessSessionLike,
  nowMs = Date.now(),
): boolean {
  if (!info.serverReachable || !info.canUseAI) return false;
  if (info.editorRole === "admin") {
    return isActiveOAuthGrant(info.aiAccessGrant, nowMs);
  }
  return true;
}

export function createInitialState(): AppState {
  return {
    schema: createSchema({ name: "Untitled" }),
    viewport: { offsetX: 0, offsetY: 0, zoom: 1 },
    view: DEFAULT_VIEW,
    selection: { type: "none" },
    mode: "select",
    theme: loadThemePreference() ?? "dark",
    isEditor: false,
    isAdmin: false,
    hasOAuthAIAccess: false,
    canUseAI: false,
    authUserEmail: null,
    aiAccessStatus: null,
    documentGeneration: 0,
    isSample: false,
    persistence: {
      serverReachable: null,
      dirty: false,
      hasPersistedProject: false,
      serverSchema: null,
      saveState: "idle",
      lostProject: null,
      browserDraftAvailable: null,
    },
    ui: { showDDLModal: false, showProjectList: false, showInferredRelations: false, showAIModal: false, showAISettingsModal: false },
    aiInference: { status: "idle" },
    addRelationState: null,
    history: [],
    future: [],
  };
}

function hasSelected({ entities, relations }: ERDSchema, selection: Selection): boolean {
  switch (selection.type) {
    case "none":
      return true;
    case "entity":
      return entities.some(({ id }) => id === selection.entityId);
    case "column":
      return entities.some(({ id, columns }) => id === selection.entityId && columns.some((column) => column.id === selection.columnId));
    case "entities":
      return selection.entityIds.every((entityId) => entities.some(({ id }) => id === entityId));
    case "relation":
      return relations.some(({ id }) => id === selection.relationId);
  }
}

/** Adds relations in place of the guesses between the same columns. */
function addRelations(state: AppState, added: Relation[]): AppState {
  const relations = dropSettledGuesses([...state.schema.relations, ...added]);
  const { selection } = state;
  const isGone = selection.type === "relation" && !relations.some(({ id }) => id === selection.relationId);
  return { ...state, schema: { ...state.schema, relations }, selection: isGone ? { type: "none" } : selection };
}

function openProject(state: AppState, opened: AppState["schema"]): AppState {
  const schema = recalcAllEntities(opened);
  return {
    ...state,
    schema,
    viewport: opened.viewport
      ? { offsetX: opened.viewport.x, offsetY: opened.viewport.y, zoom: opened.viewport.zoom }
      : state.viewport,
    view: resetView(state.view),
    selection: { type: "none" },
    mode: "select",
    addRelationState: null,
    documentGeneration: state.documentGeneration + 1,
    isSample: false,
    persistence: {
      ...state.persistence,
      dirty: false,
      hasPersistedProject: true,
      serverSchema: schema,
      saveState: "saved",
      lostProject: null,
    },
  };
}

/** Everything on the screen stays, but as a local draft, which no save and no check may connect with a project. */
function detach(state: AppState, reason: "gone" | "replaced"): AppState {
  return {
    ...state,
    documentGeneration: state.documentGeneration + 1,
    persistence: {
      ...state.persistence,
      hasPersistedProject: false,
      serverSchema: null,
      saveState: "idle",
      lostProject: { name: state.schema.name, reason },
    },
  };
}

/** Whether the project on the screen is gone from the server, and may still come back. An edit ends that. */
export function isWaitingForProject({ lostProject, dirty }: AppState["persistence"]): boolean {
  return lostProject !== null && !dirty;
}

function reduceCore(state: AppState, action: Action): AppState {
  switch (action.type) {
    case "ADD_ENTITY":
      return {
        ...state,
        schema: {
          ...state.schema,
          entities: [...state.schema.entities, recalcEntityDimensions(action.entity)],
        },
      };

    case "UPDATE_ENTITY":
      return {
        ...state,
        schema: {
          ...state.schema,
          entities: state.schema.entities.map((e) =>
            e.id === action.entityId ? recalcEntityDimensions({ ...e, ...action.changes }) : e
          ),
        },
      };

    case "DELETE_ENTITY": {
      const removedRelationIds = new Set(
        state.schema.relations
          .filter((r) => r.sourceEntityId === action.entityId || r.targetEntityId === action.entityId)
          .map((r) => r.id),
      );
      const selection =
        (state.selection.type === "entity" && state.selection.entityId === action.entityId) ||
        (state.selection.type === "column" && state.selection.entityId === action.entityId) ||
        (state.selection.type === "relation" && removedRelationIds.has(state.selection.relationId))
          ? { type: "none" as const }
          : state.selection;
      const cancelsPendingRelation = state.addRelationState?.sourceEntityId === action.entityId;
      return {
        ...state,
        schema: {
          ...state.schema,
          entities: state.schema.entities.filter((e) => e.id !== action.entityId),
          relations: state.schema.relations.filter(
            (r) => r.sourceEntityId !== action.entityId && r.targetEntityId !== action.entityId
          ),
        },
        selection,
        mode: cancelsPendingRelation ? "select" : state.mode,
        addRelationState: cancelsPendingRelation ? null : state.addRelationState,
      };
    }

    case "MOVE_ENTITY":
      return {
        ...state,
        schema: {
          ...state.schema,
          entities: state.schema.entities.map((e) =>
            e.id === action.entityId ? { ...e, position: action.position } : e
          ),
        },
      };

    case "ADD_COLUMN":
      return {
        ...state,
        schema: {
          ...state.schema,
          entities: state.schema.entities.map((e) => {
            if (e.id !== action.entityId) return e;
            const updated = { ...e, columns: [...e.columns, action.column] };
            return recalcEntityDimensions(updated);
          }),
        },
      };

    case "UPDATE_COLUMN":
      return {
        ...state,
        schema: {
          ...state.schema,
          entities: state.schema.entities.map((e) => {
            if (e.id !== action.entityId) return e;
            const updated = {
              ...e,
              columns: e.columns.map((c) =>
                c.id === action.columnId ? { ...c, ...action.changes } : c
              ),
            };
            return recalcEntityDimensions(updated);
          }),
        },
      };

    case "DELETE_COLUMN": {
      const removedRelationIds = new Set(
        state.schema.relations
          .filter((r) =>
            (r.sourceEntityId === action.entityId && r.sourceColumnId === action.columnId) ||
            (r.targetEntityId === action.entityId && r.targetColumnId === action.columnId)
          )
          .map((r) => r.id),
      );
      const selection =
        (state.selection.type === "column" && state.selection.entityId === action.entityId && state.selection.columnId === action.columnId) ||
        (state.selection.type === "relation" && removedRelationIds.has(state.selection.relationId))
          ? { type: "none" as const }
          : state.selection;
      const cancelsPendingRelation =
        state.addRelationState?.sourceEntityId === action.entityId &&
        state.addRelationState.sourceColumnId === action.columnId;
      return {
        ...state,
        schema: {
          ...state.schema,
          entities: state.schema.entities.map((e) => {
            if (e.id !== action.entityId) return e;
            const updated = { ...e, columns: e.columns.filter((c) => c.id !== action.columnId) };
            return recalcEntityDimensions(updated);
          }),
          relations: state.schema.relations.filter(
            (r) =>
              !(r.sourceEntityId === action.entityId && r.sourceColumnId === action.columnId) &&
              !(r.targetEntityId === action.entityId && r.targetColumnId === action.columnId)
          ),
        },
        selection,
        mode: cancelsPendingRelation ? "select" : state.mode,
        addRelationState: cancelsPendingRelation ? null : state.addRelationState,
      };
    }

    case "ADD_RELATION":
      return addRelations(state, [action.relation]);

    case "UPDATE_RELATION":
      return {
        ...state,
        schema: {
          ...state.schema,
          relations: state.schema.relations.map((r) =>
            r.id === action.relationId ? { ...r, ...action.changes } : r
          ),
        },
      };

    case "DELETE_RELATION":
      return {
        ...state,
        schema: {
          ...state.schema,
          relations: state.schema.relations.filter((r) => r.id !== action.relationId),
        },
        selection: state.selection.type === "relation" && state.selection.relationId === action.relationId
          ? { type: "none" }
          : state.selection,
      };

    case "IMPORT_SCHEMA":
      return {
        ...state,
        schema: recalcAllEntities(action.schema),
        view: resetView(state.view),
        selection: { type: "none" },
        mode: "select",
        addRelationState: null,
        documentGeneration: state.documentGeneration + 1,
        persistence: {
          ...state.persistence,
          hasPersistedProject: false,
          serverSchema: null,
          lostProject: null,
        },
      };

    case "APPLY_SCHEMA_DIFF":
      // Smart Merge: merged schema is computed by the UI via core/merge.
      // Reducer just swaps entities/relations while keeping name + viewport.
      return {
        ...state,
        schema: recalcAllEntities({
          ...state.schema,
          entities: action.schema.entities,
          relations: dropSettledGuesses(action.schema.relations),
        }),
        selection: { type: "none" },
        mode: "select",
        addRelationState: null,
      };

    case "SET_VIEWPORT":
      return {
        ...state,
        viewport: action.viewport,
        schema: {
          ...state.schema,
          viewport: { x: action.viewport.offsetX, y: action.viewport.offsetY, zoom: action.viewport.zoom },
        },
      };

    case "REMEASURE": {
      // Card sizes follow the fonts that are loaded, so this is not an edit.
      const entities = state.schema.entities.map(recalcEntityDimensions);
      return entities.some((entity, index) => entity !== state.schema.entities[index])
        ? { ...state, schema: { ...state.schema, entities } }
        : state;
    }

    case "SET_VIEW":
      return { ...state, view: changeView(state.view, action.changes) };

    case "SET_SELECTION":
      return { ...state, selection: action.selection };

    case "SET_MODE":
      return { ...state, mode: action.mode, addRelationState: null };

    case "SET_ADD_RELATION_STATE":
      return { ...state, addRelationState: action.state };

    case "TOGGLE_DDL_MODAL":
      return { ...state, ui: { ...state.ui, showDDLModal: !state.ui.showDDLModal } };

    case "TOGGLE_PROJECT_LIST":
      return { ...state, ui: { ...state.ui, showProjectList: !state.ui.showProjectList } };

    case "TOGGLE_INFERRED_RELATIONS":
      return { ...state, ui: { ...state.ui, showInferredRelations: !state.ui.showInferredRelations } };

    case "TOGGLE_AI_MODAL":
      return { ...state, ui: { ...state.ui, showAIModal: !state.ui.showAIModal } };

    case "TOGGLE_AI_SETTINGS_MODAL":
      return { ...state, ui: { ...state.ui, showAISettingsModal: !state.ui.showAISettingsModal } };

    case "SET_AI_INFERENCE_STATE":
      return { ...state, aiInference: action.state };

    case "APPLY_AI_RELATIONS":
      return addRelations(state, action.relations);

    case "SET_SCHEMA_NAME":
      return { ...state, schema: { ...state.schema, name: action.name } };

    case "LOAD_SCHEMA":
      return openProject(state, action.schema);

    case "LOSE_PROJECT":
      if (action.documentGeneration !== state.documentGeneration || !state.persistence.hasPersistedProject) return state;
      return detach(state, "gone");

    case "REOPEN_PROJECT": {
      // Another project has the name of the open one now, or the one that was gone is back.
      const { dirty, hasPersistedProject } = state.persistence;
      if (action.documentGeneration !== state.documentGeneration) return state;
      if (hasPersistedProject && dirty) return detach(state, "replaced");
      return hasPersistedProject || isWaitingForProject(state.persistence) ? openProject(state, action.schema) : state;
    }

    case "MERGE_SERVER_SCHEMA": {
      // Somebody else saved the open project. The camera stays, and so does what is unsaved here.
      const { serverSchema } = state.persistence;
      if (!serverSchema || action.documentGeneration !== state.documentGeneration) return state;
      const theirs = recalcAllEntities(action.schema);
      const merged = mergeChanges(serverSchema, state.schema, theirs);
      const isUnsaved = !hasEqualValues(merged, theirs);
      const isDrawnDifferently = merged.entities !== state.schema.entities || merged.relations !== state.schema.relations;
      const schema = isDrawnDifferently ? recalcAllEntities(merged) : state.schema;
      const { addRelationState } = state;
      const cancelsPendingRelation = addRelationState?.sourceEntityId !== undefined &&
        !hasSelected(schema, { type: "column", entityId: addRelationState.sourceEntityId, columnId: addRelationState.sourceColumnId ?? "" });
      return {
        ...state,
        schema,
        view: pruneView(state.view, schema),
        selection: hasSelected(schema, state.selection) ? state.selection : { type: "none" },
        mode: cancelsPendingRelation ? "select" : state.mode,
        addRelationState: cancelsPendingRelation ? null : addRelationState,
        persistence: {
          ...state.persistence,
          dirty: isUnsaved,
          serverSchema: theirs,
          saveState: isUnsaved ? "idle" : "saved",
        },
      };
    }

    case "LOAD_SAMPLE":
      return {
        ...state,
        schema: recalcAllEntities(action.schema),
        view: resetView(state.view),
        selection: { type: "none" },
        mode: "select",
        addRelationState: null,
        documentGeneration: state.documentGeneration + 1,
        isSample: true,
        persistence: {
          ...state.persistence,
          dirty: false,
          hasPersistedProject: false,
          serverSchema: null,
          lostProject: null,
          saveState: "idle",
        },
      };

    case "RESTORE_DRAFT":
      // A restored draft is unsaved work: keep it dirty and require Save As,
      // because the server version it was based on is unknown after reload.
      return {
        ...state,
        schema: recalcAllEntities(action.schema),
        viewport: { offsetX: action.schema.viewport.x, offsetY: action.schema.viewport.y, zoom: action.schema.viewport.zoom },
        view: resetView(state.view),
        selection: { type: "none" },
        mode: "select",
        addRelationState: null,
        documentGeneration: state.documentGeneration + 1,
        isSample: false,
        persistence: {
          ...state.persistence,
          dirty: true,
          hasPersistedProject: false,
          serverSchema: null,
          lostProject: null,
          saveState: "idle",
        },
      };

    case "SET_BROWSER_DRAFT_AVAILABLE":
      if (state.persistence.browserDraftAvailable === action.available) return state;
      return {
        ...state,
        persistence: { ...state.persistence, browserDraftAvailable: action.available },
      };

    case "AUTO_LAYOUT":
      return {
        ...state,
        schema: {
          ...state.schema,
          entities: layoutByDomain(state.schema.entities, state.schema.relations),
        },
        selection: { type: "none" },
      };

    case "SET_THEME":
      return { ...state, theme: action.theme };

    case "SET_AUTH":
      return {
        ...state,
        isEditor: action.isEditor,
        isAdmin: action.isAdmin,
        canUseAI: action.isAdmin || state.hasOAuthAIAccess,
        // A viewer cannot finish a relation, nor reach the button that cancels one.
        mode: action.isEditor ? state.mode : "select",
        addRelationState: action.isEditor ? state.addRelationState : null,
      };

    case "SET_AI_ACCESS": {
      const hasOAuthAIAccess =
        action.hasOAuthAIAccess ??
        (action.canUseAI &&
          (action.aiAccessStatus === null
            ? !state.isAdmin
            : action.aiAccessStatus === "enabled"));
      return {
        ...state,
        hasOAuthAIAccess,
        canUseAI: hasOAuthAIAccess || state.isAdmin,
        authUserEmail: action.authUserEmail,
        aiAccessStatus: action.aiAccessStatus,
      };
    }

    case "SET_SERVER_REACHABLE":
      return {
        ...state,
        persistence: {
          ...state.persistence,
          serverReachable: action.reachable,
        },
      };

    case "SET_SAVE_STATE":
      if (
        action.documentGeneration !== undefined &&
        action.documentGeneration !== state.documentGeneration
      ) {
        return state;
      }
      return {
        ...state,
        persistence: {
          ...state.persistence,
          saveState: action.saveState,
        },
      };

    case "MARK_SAVED": {
      if (
        action.documentGeneration !== undefined &&
        action.documentGeneration !== state.documentGeneration
      ) {
        return state;
      }
      const isCurrent = !action.savedSchema || isSameContent(state.schema, action.savedSchema);
      const schema =
        action.name !== undefined && action.name !== state.schema.name
          ? { ...state.schema, name: action.name }
          : state.schema;
      return {
        ...state,
        schema,
        isSample: false,
        persistence: {
          ...state.persistence,
          dirty: isCurrent ? false : true,
          hasPersistedProject: true,
          serverSchema: action.savedSchema ?? schema,
          saveState: isCurrent ? "saved" : "idle",
          lostProject: null,
        },
      };
    }

    // The history takes these two. See withHistory().
    case "UNDO":
    case "REDO":
      return state;
  }
}

const SCHEMA_MUTATION_ACTIONS = new Set<Action["type"]>([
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
  "APPLY_SCHEMA_DIFF",
  "SET_SCHEMA_NAME",
  "AUTO_LAYOUT",
  "APPLY_AI_RELATIONS",
]);

export function reducer(state: AppState, action: Action): AppState {
  const next = reduceCore(state, action);
  if (next === state || !SCHEMA_MUTATION_ACTIONS.has(action.type)) return next;
  // Dragging changes the tables on every frame, but never which ones there are.
  const tablesMayBeGone = next.schema.entities !== state.schema.entities && action.type !== "MOVE_ENTITY";
  return {
    ...next,
    view: tablesMayBeGone ? pruneView(next.view, next.schema) : next.view,
    isSample: false,
    persistence: {
      ...next.persistence,
      dirty: true,
      saveState: "idle",
    },
  };
}
