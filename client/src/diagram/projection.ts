import type { Entity, Relation } from "../core/model/types";
import { buildDisplaySchema, type DetailLevel, type DisplaySchema } from "../canvas/display";
import { getAllRelationRoutes, type RouteResult } from "../canvas/routing";

/** What one detail level shows, and where its lines run. */
export interface Projection {
  display: DisplaySchema;
  routes: Map<string, RouteResult>;
}

interface Kept extends Projection {
  entities: Entity[];
  relations: Relation[];
  hiddenEntityIds: ReadonlySet<string>;
}

type Project = (
  entities: Entity[],
  relations: Relation[],
  level: DetailLevel,
  hiddenEntityIds: ReadonlySet<string>,
) => Projection;

/**
 * Remembers the last projection of every detail level. Working out the lines is
 * by far the slowest part, so they are kept for as long as nothing they depend
 * on changes: while zooming from one level to another and back, and while typing
 * a name or comment that leaves all cards where and as large as they were.
 */
export function createProjector(): Project {
  const levels = new Map<DetailLevel, Kept>();

  return (entities, relations, level, hiddenEntityIds) => {
    const isCurrent = (kept: Kept) => kept.entities === entities &&
      kept.relations === relations && kept.hiddenEntityIds === hiddenEntityIds;
    const last = levels.get(level);
    if (last && isCurrent(last)) return last;

    const display = buildDisplaySchema(entities, relations, level, hiddenEntityIds);
    const routes = last && hasSameGeometry(last.display, display) ? last.routes : getAllRelationRoutes(display);
    if (routes !== last?.routes) {
      // The other levels are most likely out of date too, or of a diagram that is no longer open.
      for (const [other, kept] of levels) {
        if (!isCurrent(kept)) levels.delete(other);
      }
    }
    const kept = { entities, relations, hiddenEntityIds, display, routes };
    levels.set(level, kept);
    return kept;
  };
}

/** Compares everything that routing reads. A test fails when routing starts to read more. */
export function hasSameGeometry(a: DisplaySchema, b: DisplaySchema): boolean {
  return isSameList(a.entities, b.entities, isSameCard) && isSameList(a.relations, b.relations, hasSameEnds);
}

function isSameCard(a: Entity, b: Entity): boolean {
  return a.id === b.id &&
    a.position.x === b.position.x &&
    a.position.y === b.position.y &&
    a.width === b.width &&
    a.height === b.height &&
    // The rows start lower under a header with a comment, whatever it says.
    !a.comment === !b.comment &&
    isSameList(a.columns, b.columns, (column, other) => column.id === other.id);
}

function hasSameEnds(a: Relation, b: Relation): boolean {
  return a.id === b.id &&
    a.sourceEntityId === b.sourceEntityId &&
    a.sourceColumnId === b.sourceColumnId &&
    a.targetEntityId === b.targetEntityId &&
    a.targetColumnId === b.targetColumnId;
}

function isSameList<T>(a: readonly T[], b: readonly T[], isSame: (a: T, b: T) => boolean): boolean {
  return a === b ||
    (a.length === b.length && a.every((item, index) => item === b[index] || isSame(item, b[index])));
}
