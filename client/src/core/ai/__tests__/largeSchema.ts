import { createColumn, createEntity } from "../../model/factory";
import type { Entity } from "../../model/types";

/** Tables with a text key and `open` more text columns, so that nothing can be left out. */
export function createLargeSchema(tables: number, open = 12): Entity[] {
  return Array.from({ length: tables }, (_, table) => createEntity({
    name: `table_${table}`,
    comment: `표 ${table}`,
    columns: [
      createColumn({ name: "code", type: "VARCHAR(20)", isPrimaryKey: true, comment: "column comment" }),
      ...Array.from({ length: open }, (_, column) =>
        createColumn({ name: `column_${table}_${column}`, type: "VARCHAR(20)" })),
    ],
  }));
}
