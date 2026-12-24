import type { Entity, ERDSchema } from "../core/model/types";
import type { Domain } from "../core/model/domains";
import { mergeSharedView, type SharedView } from "../core/share/viewUrl";
import type { AppState, Selection, ViewState } from "../state/types";
import { screenToWorld } from "../canvas/viewport";
import type { CameraMove } from "./camera";

type SharedState = Pick<AppState, "schema" | "viewport" | "selection" | "view" | "ui" | "persistence">;

/** Describe what is on screen. Table ids are turned into names. */
export function describeView(state: SharedState, canvas: { width: number; height: number }): SharedView {
  const { schema, viewport, selection, view, ui, persistence } = state;
  const nameOf = (id: string) => schema.entities.find((entity) => entity.id === id)?.name;
  const shared: SharedView = {};

  if (persistence.hasPersistedProject) shared.project = schema.name;
  if (view.domains.length > 0) shared.domains = view.domains;
  if (selection.type === "entity" || selection.type === "column") {
    shared.focus = nameOf(selection.entityId);
    shared.depth = view.depth;
  }
  shared.zoom = viewport.zoom;
  if (canvas.width > 0 && canvas.height > 0) {
    shared.center = screenToWorld(viewport, canvas.width / 2, canvas.height / 2);
  }
  shared.mode = view.detail;
  shared.notation = view.notation;
  shared.inferred = ui.showInferredRelations;

  const hidden = new Set(view.hiddenEntityIds);
  const hide = schema.entities.filter((entity) => hidden.has(entity.id)).map((entity) => entity.name);
  if (hide.length > 0) {
    const only = schema.entities.filter((entity) => !hidden.has(entity.id)).map((entity) => entity.name);
    // Whichever list is shorter. With nothing visible there is no `only` to write.
    if (only.length > 0 && only.length < hide.length) shared.only = only;
    else shared.hide = hide;
  }
  if (view.path?.toId) {
    const from = nameOf(view.path.fromId);
    const to = nameOf(view.path.toId);
    if (from && to) shared.path = { from, to };
  }
  return shared;
}

export function buildViewSearch(
  state: SharedState,
  canvas: { width: number; height: number },
  currentSearch: string,
): string {
  return mergeSharedView(currentSearch, describeView(state, canvas));
}

export interface AppliedView {
  view: Partial<ViewState>;
  selection: Selection;
  camera: CameraMove;
  showInferredRelations: boolean;
  /** Tables named in the link that this schema does not have. */
  missing: string[];
}

/** Match a parsed link against the loaded schema. Unknown names are reported, never guessed. */
export function applySharedView(
  shared: SharedView,
  schema: Pick<ERDSchema, "entities">,
  domains: ReadonlyMap<string, Domain>,
): AppliedView {
  const { entities } = schema;
  const missing = new Set<string>();
  const find = (name: string): Entity | undefined => {
    const entity = entities.find((candidate) => candidate.name === name)
      ?? entities.find((candidate) => candidate.name.toLowerCase() === name.toLowerCase());
    if (!entity) missing.add(name);
    return entity;
  };

  const knownDomains = new Set([...domains.values()].map((domain) => domain.key));
  let hiddenEntityIds: string[] = [];
  if (shared.only) {
    const shown = new Set(shared.only.map(find).map((entity) => entity?.id));
    // A link whose tables are all gone should not open an empty canvas.
    if (entities.some((entity) => shown.has(entity.id))) {
      hiddenEntityIds = entities.filter((entity) => !shown.has(entity.id)).map((entity) => entity.id);
    }
  } else if (shared.hide) {
    hiddenEntityIds = shared.hide.map(find).flatMap((entity) => (entity ? [entity.id] : []));
  }

  const focus = shared.focus ? find(shared.focus) : undefined;
  const from = shared.path && find(shared.path.from);
  const to = shared.path && find(shared.path.to);
  const path = from && to ? { fromId: from.id, toId: to.id } : null;

  const camera: CameraMove = shared.center
    ? { kind: "point", ...shared.center, zoom: shared.zoom ?? 1 }
    : focus
      ? { kind: "entity", entityId: focus.id, zoom: shared.zoom }
      : { kind: "fit", zoom: shared.zoom };

  return {
    view: {
      domains: (shared.domains ?? []).filter((key) => knownDomains.has(key)),
      hiddenEntityIds,
      detail: shared.mode ?? "auto",
      notation: shared.notation ?? "arrow",
      depth: shared.depth ?? 1,
      path,
    },
    selection: focus && !path ? { type: "entity", entityId: focus.id } : { type: "none" },
    camera,
    showInferredRelations: shared.inferred ?? false,
    missing: [...missing],
  };
}
