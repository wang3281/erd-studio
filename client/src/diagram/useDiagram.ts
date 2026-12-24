import { useMemo } from "react";
import type { ERDSchema } from "../core/model/types";
import type { AppState } from "../state/types";
import { groupByDomain, resolveDomains, type Domain, type DomainGroup } from "../core/model/domains";
import {
  buildDisplaySchema,
  getDomainBoxes,
  resolveDetailLevel,
  type DetailLevel,
  type DisplaySchema,
  type DomainBox,
} from "../canvas/display";
import { resolveEmphasis, type EmphasisResult } from "../canvas/emphasis";
import { getAllRelationRoutes, type RouteResult } from "../canvas/routing";

/** Everything the canvas, minimap, explorer and drawer derive from the same state. */
export interface Diagram extends EmphasisResult {
  level: DetailLevel;
  display: DisplaySchema;
  routes: Map<string, RouteResult>;
  domains: ReadonlyMap<string, Domain>;
  domainGroups: DomainGroup[];
  domainBoxes: DomainBox[];
  hiddenEntityIds: ReadonlySet<string>;
}

type DiagramState = Pick<AppState, "schema" | "viewport" | "selection" | "view" | "ui">;

export function useDiagram({ schema, viewport, selection, view, ui }: DiagramState): Diagram {
  // Panning replaces the schema object but not these arrays, so nothing below
  // is recomputed while the camera moves within one detail level.
  const { entities, relations }: Pick<ERDSchema, "entities" | "relations"> = schema;
  const level = resolveDetailLevel(view.detail, viewport.zoom);
  const { showInferredRelations } = ui;

  const domains = useMemo(() => resolveDomains(entities), [entities]);
  const domainGroups = useMemo(() => groupByDomain(entities, domains), [entities, domains]);
  const hiddenEntityIds = useMemo(() => new Set(view.hiddenEntityIds), [view.hiddenEntityIds]);
  const display = useMemo(
    () => buildDisplaySchema(entities, relations, level, hiddenEntityIds),
    [entities, relations, level, hiddenEntityIds],
  );
  const routes = useMemo(() => getAllRelationRoutes(display), [display]);

  const domainBoxes = useMemo(() => {
    const selected = new Set(view.domains);
    if (selected.size === 0 && level !== "overview") return [];
    return getDomainBoxes(display.entities, domains, selected.size > 0 ? selected : undefined);
  }, [display, domains, level, view.domains]);

  const emphasis = useMemo(
    () => resolveEmphasis({
      // Paths and neighbours are looked up in the full model, not the projection,
      // so hiding a table never changes the join path that is reported.
      schema: { entities, relations },
      selection,
      depth: view.depth,
      path: view.path,
      domainKeys: new Set(view.domains),
      domains,
      showInferredRelations,
    }),
    [entities, relations, selection, view.depth, view.path, view.domains, domains, showInferredRelations],
  );

  return useMemo(
    () => ({ level, display, routes, domains, domainGroups, domainBoxes, hiddenEntityIds, ...emphasis }),
    [level, display, routes, domains, domainGroups, domainBoxes, hiddenEntityIds, emphasis],
  );
}
