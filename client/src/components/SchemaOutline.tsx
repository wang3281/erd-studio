import { memo } from "react";
import type { Entity, Relation } from "../core/model/types";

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
      </ul>
    </nav>
  );
});
