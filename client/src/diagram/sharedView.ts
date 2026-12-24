import type { Entity, ERDSchema } from "../core/model/types";
import type { Domain } from "../core/model/domains";
import { mergeSharedView, type SharedView } from "../core/share/viewUrl";
import type { AppState, Selection, ViewState } from "../state/types";
import { screenToWorld } from "../canvas/viewport";
import type { CameraMove } from "./camera";

type SharedState = Pick<AppState, "schema" | "viewport" | "selection" | "view" | "ui" | "persistence" | "isSample">;

/**
 * Tables from different database schemas can have the same name. In a link the
 * second `users` is written `users~2`, counted in schema order.
 */
function createTableNaming(entities: readonly Entity[]) {
  const byName = new Map<string, Entity[]>();
  for (const entity of entities) {
    const same = byName.get(entity.name);
    if (same) same.push(entity);
    else byName.set(entity.name, [entity]);
  }
  return {
    nameOf: (id: string): string | undefined => {
      const entity = entities.find((candidate) => candidate.id === id);
      const index = entity ? byName.get(entity.name)!.indexOf(entity) : 0;
      return entity && index > 0 ? `${entity.name}~${index + 1}` : entity?.name;
    },
    find: (name: string): Entity | undefined => {
      const exact = byName.get(name)?.[0];
      if (exact) return exact;
      const numbered = /^(.+)~(\d{1,4})$/.exec(name);
      return (numbered && byName.get(numbered[1])?.[Number(numbered[2]) - 1])
        ?? entities.find((candidate) => candidate.name.toLowerCase() === name.toLowerCase());
    },
  };
}

/** Describe what is on screen. Table ids are turned into names. */
export function describeView(state: SharedState, canvas: { width: number; height: number }): SharedView {
  const { schema, viewport, selection, view, ui, persistence, isSample } = state;
  const { nameOf } = createTableNaming(schema.entities);
  const namesOf = (entities: Entity[]) => entities.flatMap((entity) => nameOf(entity.id) ?? []);
  const columnOf = (entityId: string, columnId: string) => schema.entities
    .find((entity) => entity.id === entityId)?.columns.find((column) => column.id === columnId)?.name;
  const shared: SharedView = {};

  if (persistence.hasPersistedProject) shared.project = schema.name;
  else if (isSample) shared.sample = true;
  if (view.domains.length > 0) shared.domains = view.domains;
  if (selection.type === "entity" || selection.type === "column") {
    shared.focus = nameOf(selection.entityId);
    shared.depth = view.depth;
  } else if (selection.type === "relation") {
    const relation = schema.relations.find((candidate) => candidate.id === selection.relationId);
    const source = relation && {
      table: nameOf(relation.sourceEntityId),
      column: columnOf(relation.sourceEntityId, relation.sourceColumnId),
    };
    const target = relation && {
      table: nameOf(relation.targetEntityId),
      column: columnOf(relation.targetEntityId, relation.targetColumnId),
    };
    if (source?.table && source.column && target?.table && target.column) {
      shared.relation = [source.table, source.column, target.table, target.column];
    }
  }
  shared.zoom = viewport.zoom;
  if (canvas.width > 0 && canvas.height > 0) {
    shared.center = screenToWorld(viewport, canvas.width / 2, canvas.height / 2);
  }
  shared.mode = view.detail;
  shared.notation = view.notation;
  shared.inferred = ui.showInferredRelations;

  const hidden = new Set(view.hiddenEntityIds);
  const hide = namesOf(schema.entities.filter((entity) => hidden.has(entity.id)));
  if (hide.length > 0) {
    const only = namesOf(schema.entities.filter((entity) => !hidden.has(entity.id)));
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
  schema: Pick<ERDSchema, "entities" | "relations">,
  domains: ReadonlyMap<string, Domain>,
): AppliedView {
  const { entities, relations } = schema;
  const naming = createTableNaming(entities);
  const missing = new Set<string>();
  const find = (name: string): Entity | undefined => {
    const entity = naming.find(name);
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

  const findRelation = ([sourceTable, sourceColumn, targetTable, targetColumn]: NonNullable<SharedView["relation"]>) => {
    const source = find(sourceTable);
    const target = find(targetTable);
    const isColumn = (entity: Entity | undefined, id: string, name: string) =>
      entity?.columns.find((column) => column.id === id)?.name === name;
    return relations.find((relation) =>
      relation.sourceEntityId === source?.id && isColumn(source, relation.sourceColumnId, sourceColumn) &&
      relation.targetEntityId === target?.id && isColumn(target, relation.targetColumnId, targetColumn));
  };
  // A path wins over a focused table, and a focused table over a relation, as on the canvas.
  const relation = shared.relation && !focus && !path ? findRelation(shared.relation) : undefined;
  const selection: Selection = path ? { type: "none" }
    : focus ? { type: "entity", entityId: focus.id }
      : relation ? { type: "relation", relationId: relation.id }
        : { type: "none" };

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
    selection,
    camera,
    showInferredRelations: shared.inferred ?? false,
    missing: [...missing],
  };
}
