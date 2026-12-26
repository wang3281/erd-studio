import type { ERDSchema } from "../core/model/types";
import { resolveDomains } from "../core/model/domains";
import type { ViewState } from "./types";

export const DEFAULT_VIEW: ViewState = {
  domains: [],
  hiddenEntityIds: [],
  detail: "auto",
  notation: "arrow",
  depth: 1,
  path: null,
};

/** A different document starts unfiltered. Display preferences carry over. */
export function resetView(view: ViewState): ViewState {
  return { ...DEFAULT_VIEW, detail: view.detail, notation: view.notation };
}

/**
 * Keeps the list of hidden tables when a new one has the same content, such as
 * another empty one from resetting the view. All lines are drawn up again
 * whenever that list changes.
 */
export function changeView(view: ViewState, changes: Partial<ViewState>): ViewState {
  const { hiddenEntityIds } = view;
  const next = { ...view, ...changes };
  const isSame = next.hiddenEntityIds.length === hiddenEntityIds.length &&
    next.hiddenEntityIds.every((id, index) => id === hiddenEntityIds[index]);
  return isSame ? { ...next, hiddenEntityIds } : next;
}

/**
 * Drop what refers to tables or domains that are gone, for example after undoing
 * an import. Otherwise a filter that matches nothing keeps the explorer empty.
 * Returns the same object when there is nothing to drop.
 */
export function pruneView(view: ViewState, { entities }: Pick<ERDSchema, "entities">): ViewState {
  const { domains, hiddenEntityIds, path } = view;
  if (domains.length === 0 && hiddenEntityIds.length === 0 && !path) return view;

  const ids = new Set(entities.map((entity) => entity.id));
  const keptHidden = hiddenEntityIds.filter((id) => ids.has(id));
  const pathExists = path !== null && ids.has(path.fromId) && (path.toId === null || ids.has(path.toId));
  let keptDomains = domains;
  if (domains.length > 0) {
    const known = new Set([...resolveDomains(entities).values()].map((domain) => domain.key));
    keptDomains = domains.filter((key) => known.has(key));
  }
  if (
    keptHidden.length === hiddenEntityIds.length &&
    keptDomains.length === domains.length &&
    pathExists === (path !== null)
  ) return view;
  return { ...view, domains: keptDomains, hiddenEntityIds: keptHidden, path: pathExists ? path : null };
}
