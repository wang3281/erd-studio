import { memo } from "react";
import { getRelationFlow } from "../core/model/graph";
import type { Entity, Relation } from "../core/model/types";

/**
 * Above either limit, each table is a single piece of text. The browser goes
 * through every element again whenever a dialog opens or closes, which takes
 * one to two frames for 4,000 items (tables, columns and relations).
 */
const MAX_DETAILED_TABLES = 200;
const MAX_DETAILED_ITEMS = 4000;

/** Text version of the diagram for assistive technology, since a canvas has no readable content. */
export const SchemaOutline = memo(function SchemaOutline({
  name,
  entities,
  relations,
}: {
  name: string;
  entities: Entity[];
  relations: Relation[];
}) {
  return (
    <nav className="sr-only" aria-label="ER diagram schema contents">
      <h2>{name}</h2>
      <ul>
        {isTooLargeForDetail(entities, relations)
          ? describeTables(entities, relations).map(({ id, text }) => <li key={id}>{text}</li>)
          : <DetailedItems entities={entities} relations={relations} />}
      </ul>
    </nav>
  );
});

function isTooLargeForDetail(entities: Entity[], relations: Relation[]): boolean {
  if (entities.length > MAX_DETAILED_TABLES) return true;
  const columnCount = entities.reduce((count, entity) => count + entity.columns.length, 0);
  return entities.length + columnCount + relations.length > MAX_DETAILED_ITEMS;
}

function DetailedItems({ entities, relations }: { entities: Entity[]; relations: Relation[] }) {
  return (
    <>
      {entities.map((entity) => (
        <li key={entity.id}>
          <span>Table {entity.name}, {entity.columns.length} columns</span>
          <ul>
            {entity.columns.map((column) => (
              <li key={column.id}>
                Column {entity.name}.{column.name}, {column.type}
              </li>
            ))}
          </ul>
        </li>
      ))}
      {relations.map((relation) => (
        <li key={relation.id}>
          Relation {relation.name ?? relation.cardinality}
        </li>
      ))}
    </>
  );
}

function describeTables(entities: Entity[], relations: Relation[]): Array<{ id: string; text: string }> {
  const byId = new Map(entities.map((entity) => [entity.id, entity]));
  const parentNames = new Map<string, Set<string>>();
  for (const relation of relations) {
    const source = byId.get(relation.sourceEntityId);
    const target = byId.get(relation.targetEntityId);
    if (!source || !target) continue;
    const { childEntityId } = getRelationFlow(relation, { entities: [source, target], relations });
    const parent = childEntityId === source.id ? target : source;
    const names = parentNames.get(childEntityId);
    if (names) names.add(parent.name);
    else parentNames.set(childEntityId, new Set([parent.name]));
  }
  return entities.map(({ id, name, columns }) => {
    const columnText = columns.map((column) => `${column.name} ${column.type}`).join(", ");
    const parents = parentNames.get(id);
    const relationText = parents ? `. Refers to ${[...parents].join(", ")}` : "";
    return { id, text: `Table ${name}, ${columns.length} columns: ${columnText}${relationText}` };
  });
}
