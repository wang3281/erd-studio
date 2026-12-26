import { memo } from "react";
import type { Entity, Relation } from "../core/model/types";

/**
 * With more tables than this, each one is a single piece of text. The browser
 * lays all of it out again whenever a dialog closes or a panel opens, which
 * took seconds with an element for every column of 2,000 tables.
 */
const MAX_DETAILED_TABLES = 200;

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
        {entities.length > MAX_DETAILED_TABLES
          ? describeTables(entities, relations).map(({ id, text }) => <li key={id}>{text}</li>)
          : <DetailedItems entities={entities} relations={relations} />}
      </ul>
    </nav>
  );
});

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
  const names = new Map(entities.map((entity) => [entity.id, entity.name]));
  const related = new Map<string, Set<string>>();
  for (const { sourceEntityId, targetEntityId } of relations) {
    const target = names.get(targetEntityId);
    if (target === undefined) continue;
    const targets = related.get(sourceEntityId);
    if (targets) targets.add(target);
    else related.set(sourceEntityId, new Set([target]));
  }
  return entities.map(({ id, name, columns }) => {
    const columnText = columns.map((column) => `${column.name} ${column.type}`).join(", ");
    const targets = related.get(id);
    const relationText = targets ? `. Relations to ${[...targets].join(", ")}` : "";
    return { id, text: `Table ${name}, ${columns.length} columns: ${columnText}${relationText}` };
  });
}
