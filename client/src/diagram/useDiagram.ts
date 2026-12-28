import { useMemo, useState } from "react";
import type { Entity, ERDSchema } from "../core/model/types";
import type { AppState } from "../state/types";
import { groupByDomain, resolveDomains, type Domain, type DomainGroup } from "../core/model/domains";
import { getRelationFlow, type RelationFlow } from "../core/model/graph";
import {
  getDomainBoxes,
  resolveDetailLevel,
  type DetailLevel,
  type DetailMode,
  type DisplaySchema,
  type DomainBox,
} from "../canvas/display";
import { resolveEmphasis, type EmphasisResult } from "../canvas/emphasis";
import type { RouteResult } from "../canvas/routing";
import { createProjector } from "./projection";

/**
 * Hands back the last list of tables while none is added, removed, renamed or
 * put in another domain, for what reads nothing else. Dragging a table or
 * typing in one of its columns makes a new list every time.
 */
function createNamedTables(): (entities: Entity[]) => Entity[] {
  let last: Entity[] = [];
  const isSameName = (entity: Entity, index: number) => {
    const other = last[index];
    return entity === other || (
      entity.id === other.id &&
      entity.name === other.name &&
      entity.comment === other.comment &&
      entity.domain === other.domain
    );
  };
  return (entities) => {
    if (entities.length !== last.length || !entities.every(isSameName)) last = entities;
    return last;
  };
}

/** Everything the canvas, minimap, explorer and drawer derive from the same state. */
export interface Diagram extends EmphasisResult {
  /** What decides the level: the chosen mode, or "full" while columns are being picked. */
  detail: DetailMode;
  level: DetailLevel;
  display: DisplaySchema;
  /** Parent and child of every relation, by relation id. */
  flows: ReadonlyMap<string, RelationFlow>;
  routes: Map<string, RouteResult>;
  domains: ReadonlyMap<string, Domain>;
  /** Read only names and comments from these tables: positions, sizes and columns can be out of date. */
  domainGroups: DomainGroup[];
  domainBoxes: DomainBox[];
  hiddenEntityIds: ReadonlySet<string>;
}

type DiagramState = Pick<AppState, "schema" | "viewport" | "selection" | "view" | "ui" | "mode">;

export function useDiagram({ schema, viewport, selection, view, ui, mode }: DiagramState): Diagram {
  // Panning replaces the schema object but not these arrays, so nothing below
  // is recomputed while the camera moves within one detail level.
  const { entities, relations }: Pick<ERDSchema, "entities" | "relations"> = schema;
  // Drawing a relation means clicking two columns, usually ones that are not
  // keys yet, so every column is shown and no table is dimmed.
  const pickingColumns = mode === "addRelation";
  const detail = pickingColumns ? "full" : view.detail;
  const level = resolveDetailLevel(detail, viewport.zoom);
  const { showInferredRelations } = ui;

  const [keepNamed] = useState(createNamedTables);
  const named = useMemo(() => keepNamed(entities), [keepNamed, entities]);
  const domains = useMemo(() => resolveDomains(named), [named]);
  const domainGroups = useMemo(() => groupByDomain(named, domains), [named, domains]);
  const hiddenEntityIds = useMemo(() => new Set(view.hiddenEntityIds), [view.hiddenEntityIds]);
  const [project] = useState(createProjector);
  const { display, routes } = useMemo(
    () => project(entities, relations, level, hiddenEntityIds),
    [project, entities, relations, level, hiddenEntityIds],
  );
  // From the full model: the projection leaves out columns that tell which side is the child.
  const flows = useMemo(
    () => new Map(relations.map((relation) => [relation.id, getRelationFlow(relation, { entities, relations })])),
    [entities, relations],
  );

  const domainBoxes = useMemo(() => {
    const selected = new Set(view.domains);
    if (selected.size === 0 && level !== "overview") return [];
    return getDomainBoxes(display.entities, domains, selected.size > 0 ? selected : undefined);
  }, [display, domains, level, view.domains]);

  const resolved = useMemo(
    () => resolveEmphasis({
      // Paths and neighbours are looked up in the full model, not the projection,
      // so hiding a table never changes the join path that is reported.
      schema: { entities: named, relations },
      selection,
      depth: view.depth,
      path: view.path,
      domainKeys: new Set(view.domains),
      domains,
      showInferredRelations,
    }),
    [named, relations, selection, view.depth, view.path, view.domains, domains, showInferredRelations],
  );
  const emphasis = useMemo<EmphasisResult>(
    () => (pickingColumns ? { ...resolved, emphasis: null, focusIds: new Set() } : resolved),
    [pickingColumns, resolved],
  );

  return useMemo(
    () => ({ detail, level, display, flows, routes, domains, domainGroups, domainBoxes, hiddenEntityIds, ...emphasis }),
    [detail, level, display, flows, routes, domains, domainGroups, domainBoxes, hiddenEntityIds, emphasis],
  );
}
