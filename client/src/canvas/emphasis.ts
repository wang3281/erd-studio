import type { ERDSchema } from "../core/model/types";
import type { Domain } from "../core/model/domains";
import { findJoinPath, getNeighborhood, isRelationVisible, type JoinPath } from "../core/model/graph";
import type { Selection } from "../state/types";

/**
 * Which tables and lines stay bright. `null` means nothing is singled out:
 * every table is fully visible and all lines sit in the background.
 */
export interface Emphasis {
  kind: "focus" | "path" | "domain";
  entityIds: ReadonlySet<string>;
  relationIds: ReadonlySet<string>;
}

export interface EmphasisInput {
  schema: Pick<ERDSchema, "entities" | "relations">;
  selection: Selection;
  depth: number;
  path: { fromId: string; toId: string | null } | null;
  /** Active domain filter keys. Empty means all domains. */
  domainKeys: ReadonlySet<string>;
  domains: ReadonlyMap<string, Domain>;
  showInferredRelations: boolean;
}

export interface EmphasisResult {
  emphasis: Emphasis | null;
  /** Tables drawn with the glowing border. */
  focusIds: ReadonlySet<string>;
  joinPath: JoinPath | null;
}

const NONE: ReadonlySet<string> = new Set();

/** A join path wins over a selection, and a selection wins over the domain filter. */
export function resolveEmphasis({
  schema,
  selection,
  depth,
  path,
  domainKeys,
  domains,
  showInferredRelations,
}: EmphasisInput): EmphasisResult {
  const visibility = { showInferredRelations };

  const exists = (id: string) => schema.entities.some((entity) => entity.id === id);

  // Undo or a merge can remove a table that the path still names.
  if (path && exists(path.fromId) && (path.toId === null || exists(path.toId))) {
    if (path.toId === null) return { emphasis: null, focusIds: new Set([path.fromId]), joinPath: null };
    const joinPath = findJoinPath(schema, path.fromId, path.toId, visibility);
    const focusIds = new Set([path.fromId, path.toId]);
    return {
      emphasis: joinPath
        ? { kind: "path", entityIds: joinPath.entityIds, relationIds: joinPath.relationIds }
        : { kind: "path", entityIds: focusIds, relationIds: NONE },
      focusIds,
      joinPath,
    };
  }

  if ((selection.type === "entity" || selection.type === "column") && exists(selection.entityId)) {
    const { entityIds, relationIds } = getNeighborhood(schema, selection.entityId, depth, visibility);
    return {
      emphasis: { kind: "focus", entityIds, relationIds },
      focusIds: new Set([selection.entityId]),
      joinPath: null,
    };
  }

  if (selection.type === "relation") {
    const relation = schema.relations.find((candidate) => candidate.id === selection.relationId);
    if (relation && isRelationVisible(relation, showInferredRelations)) {
      return {
        emphasis: {
          kind: "focus",
          entityIds: new Set([relation.sourceEntityId, relation.targetEntityId]),
          relationIds: new Set([relation.id]),
        },
        focusIds: NONE,
        joinPath: null,
      };
    }
  }

  if (domainKeys.size > 0) {
    const entityIds = new Set(
      schema.entities
        .filter((entity) => domainKeys.has(domains.get(entity.id)?.key ?? ""))
        .map((entity) => entity.id),
    );
    if (entityIds.size > 0) {
      const relationIds = new Set(
        schema.relations
          .filter((relation) =>
            isRelationVisible(relation, showInferredRelations) &&
            entityIds.has(relation.sourceEntityId) &&
            entityIds.has(relation.targetEntityId))
          .map((relation) => relation.id),
      );
      return { emphasis: { kind: "domain", entityIds, relationIds }, focusIds: NONE, joinPath: null };
    }
  }

  return { emphasis: null, focusIds: NONE, joinPath: null };
}
