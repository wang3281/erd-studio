import type { Column, Entity } from "../core/model/types";

export interface EntityNavigatorResult {
  entity: Entity;
  matchesTable: boolean;
  matchingColumns: Column[];
}

/** Tables whose physical or logical name matches come first, then tables with a matching column. */
export function filterEntityNavigatorResults(
  entities: Entity[],
  query: string,
): EntityNavigatorResult[] {
  const normalized = query.trim().toLocaleLowerCase();
  if (!normalized) {
    return entities.map((entity) => ({ entity, matchesTable: true, matchingColumns: [] }));
  }
  const matches = ({ name, comment }: { name: string; comment?: string }) =>
    name.toLocaleLowerCase().includes(normalized) || (comment?.toLocaleLowerCase().includes(normalized) ?? false);

  const results = entities.map((entity) => ({
    entity,
    matchesTable: matches(entity),
    matchingColumns: entity.columns.filter(matches),
  }));
  return [
    ...results.filter((result) => result.matchesTable),
    ...results.filter((result) => !result.matchesTable && result.matchingColumns.length > 0),
  ];
}
