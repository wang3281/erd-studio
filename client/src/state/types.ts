import type { ERDSchema, Entity, Column, Relation } from "../core/model/types";
import type { Viewport } from "../canvas/viewport";
import type { Theme } from "../canvas/constants";
import type { DetailMode } from "../canvas/display";
import type { RelationNotation } from "../core/share/viewUrl";
import type { AIRequestState } from "../core/ai/types";

export type Selection =
  | { type: "none" }
  | { type: "entity"; entityId: string }
  | { type: "column"; entityId: string; columnId: string }
  | { type: "relation"; relationId: string }
  | { type: "entities"; entityIds: string[] };

export type EditorMode = "select" | "addRelation";
export type SaveState = "idle" | "saving" | "saved" | "error";

/**
 * What part of the diagram is being looked at, and how. Never saved with the
 * project and never undoable; it travels in the URL instead.
 */
export interface ViewState {
  /** Domain filter, as domain keys. Empty shows every domain. */
  domains: string[];
  /** Tables switched off in the explorer. */
  hiddenEntityIds: string[];
  detail: DetailMode;
  notation: RelationNotation;
  /** How many relation hops around the selected table stay bright. */
  depth: number;
  /** Join path between two tables. `toId` is null until the second table is picked. */
  path: { fromId: string; toId: string | null } | null;
}

export interface AppState {
  schema: ERDSchema;
  viewport: Viewport;
  view: ViewState;
  selection: Selection;
  mode: EditorMode;
  theme: Theme;
  isEditor: boolean;
  isAdmin: boolean;
  hasOAuthAIAccess: boolean;
  canUseAI: boolean;
  authUserEmail: string | null;
  aiAccessStatus: string | null;
  documentGeneration: number;
  /** True while the built-in sample is open and unchanged. Nobody made it, so it is never backed up. */
  isSample: boolean;
  persistence: {
    serverReachable: boolean | null;
    dirty: boolean;
    hasPersistedProject: boolean;
    /** The project as the server had it when it was opened, saved or compared last. Null for a local draft. */
    serverSchema: ERDSchema | null;
    saveState: SaveState;
    /**
     * The project that this local draft was, until it was no longer on the server.
     * Without unsaved changes the draft waits for a project that is gone. See isWaitingForProject().
     */
    lostProject: { name: string; reason: "gone" | "replaced" } | null;
    /** Whether unsaved changes can be backed up in this browser (null until first attempt). */
    browserDraftAvailable: boolean | null;
  };
  ui: {
    showDDLModal: boolean;
    showProjectList: boolean;
    showInferredRelations: boolean;
    showAIModal: boolean;
    showAISettingsModal: boolean;
  };
  aiInference: AIRequestState;
  addRelationState: {
    cardinality: import("../core/model/types").Cardinality;
    sourceEntityId?: string;
    sourceColumnId?: string;
  } | null;
  history: ERDSchema[];
  future: ERDSchema[];
}

export type Action =
  | { type: "ADD_ENTITY"; entity: Entity }
  | { type: "UPDATE_ENTITY"; entityId: string; changes: Partial<Pick<Entity, "name" | "comment" | "headerColor" | "status" | "domain">> }
  | { type: "DELETE_ENTITY"; entityId: string }
  | { type: "MOVE_ENTITY"; entityId: string; position: { x: number; y: number }; recordHistory?: boolean }
  | { type: "ADD_COLUMN"; entityId: string; column: Column }
  | { type: "UPDATE_COLUMN"; entityId: string; columnId: string; changes: Partial<Pick<Column, "name" | "type" | "nullable" | "isPrimaryKey" | "isForeignKey" | "isUnique" | "isAutoIncrement" | "defaultValue" | "comment">> }
  | { type: "DELETE_COLUMN"; entityId: string; columnId: string }
  | { type: "ADD_RELATION"; relation: Relation }
  | { type: "UPDATE_RELATION"; relationId: string; changes: Partial<Pick<Relation, "cardinality" | "name" | "onDelete" | "onUpdate">> }
  | { type: "DELETE_RELATION"; relationId: string }
  | { type: "IMPORT_SCHEMA"; schema: ERDSchema }
  | { type: "APPLY_SCHEMA_DIFF"; schema: ERDSchema }
  | { type: "SET_VIEWPORT"; viewport: Viewport }
  | { type: "REMEASURE" }
  | { type: "SET_VIEW"; changes: Partial<ViewState> }
  | { type: "SET_SELECTION"; selection: Selection }
  | { type: "SET_MODE"; mode: EditorMode }
  | { type: "SET_ADD_RELATION_STATE"; state: AppState["addRelationState"] }
  | { type: "TOGGLE_DDL_MODAL" }
  | { type: "TOGGLE_PROJECT_LIST" }
  | { type: "TOGGLE_INFERRED_RELATIONS" }
  | { type: "SET_SCHEMA_NAME"; name: string }
  | { type: "LOAD_SCHEMA"; schema: ERDSchema }
  | { type: "MERGE_SERVER_SCHEMA"; schema: ERDSchema; documentGeneration: number }
  | { type: "LOSE_PROJECT"; documentGeneration: number }
  | { type: "REOPEN_PROJECT"; schema: ERDSchema; documentGeneration: number }
  | { type: "LOAD_SAMPLE"; schema: ERDSchema }
  | { type: "RESTORE_DRAFT"; schema: ERDSchema }
  | { type: "SET_BROWSER_DRAFT_AVAILABLE"; available: boolean }
  | { type: "AUTO_LAYOUT" }
  | { type: "SET_THEME"; theme: Theme }
  | { type: "TOGGLE_AI_MODAL" }
  | { type: "TOGGLE_AI_SETTINGS_MODAL" }
  | { type: "SET_AI_INFERENCE_STATE"; state: AIRequestState }
  | { type: "APPLY_AI_RELATIONS"; relations: Relation[] }
  | { type: "UNDO" }
  | { type: "REDO" }
  | { type: "SET_AUTH"; isEditor: boolean; isAdmin: boolean }
  | { type: "SET_AI_ACCESS"; canUseAI: boolean; authUserEmail: string | null; aiAccessStatus: string | null; hasOAuthAIAccess?: boolean }
  | { type: "SET_SERVER_REACHABLE"; reachable: boolean }
  | { type: "SET_SAVE_STATE"; saveState: SaveState; documentGeneration: number }
  | { type: "MARK_SAVED"; savedSchema?: ERDSchema; name?: string; documentGeneration: number };
