import type { Column, ColumnChanges } from "./types";

/** The primary key columns in the order of the key, which can differ from the order of the columns. */
export function getPrimaryKeyColumns(columns: readonly Column[]): Column[] {
  const position = (column: Column) => column.primaryKeyPosition ?? Number.POSITIVE_INFINITY;
  return columns
    .filter((column) => column.isPrimaryKey)
    .sort((a, b) => (position(a) === position(b) ? 0 : position(a) - position(b)));
}

/** Makes `key` the primary key of a table, in that order. Changes the columns in place. */
export function setPrimaryKey(columns: readonly Column[], key: readonly Column[]): void {
  const positions = new Map(key.map((column, index) => [column, index + 1]));
  const isReordered = columns
    .filter((column) => positions.has(column))
    .some((column, index) => column !== key[index]);
  for (const column of columns) {
    const position = positions.get(column);
    column.isPrimaryKey = position !== undefined;
    if (position !== undefined) column.nullable = false;
    if (position !== undefined && isReordered) column.primaryKeyPosition = position;
    else delete column.primaryKeyPosition;
  }
}

/**
 * After `renamed` took the place of `existing`: a renamed column goes to the
 * end of the table, but it stays where it was in the primary key `key`.
 */
export function replaceKeyColumn(
  columns: readonly Column[],
  key: readonly Column[],
  existing: Column,
  renamed: Column | undefined,
): void {
  if (!renamed || !key.includes(existing)) return;
  setPrimaryKey(columns, key.filter((column) => column !== renamed).map((column) => (column === existing ? renamed : column)));
}

const INTEGER_TYPE_RE = /^(?:big|small|medium|tiny)?int(?:eger|[248])?\b/i;

/** pg_dump writes a serial column as an integer whose default is the next value of a sequence. */
function isSequenceDefault(column: Column, expression: string | undefined): boolean {
  return expression !== undefined && /^nextval\s*\((?:[^()]|\([^()]*\))*\)$/i.test(expression) && INTEGER_TYPE_RE.test(column.type);
}

export function applyColumnChanges(column: Column, changes: ColumnChanges): Column {
  const changed: Column = { ...column, ...changes };
  if ("defaultValue" in changes && isSequenceDefault(column, changes.defaultValue)) {
    changed.defaultValue = undefined;
    changed.isAutoIncrement = true;
    changed.nullable = false;
  }
  return changed;
}

/**
 * A new definition for a column that is already there. Keys are objects of
 * their own, so a definition that does not repeat them leaves them alone.
 */
export function redefineColumn(existing: Column, definition: Column): Column {
  const redefined: Column = {
    ...definition,
    id: existing.id,
    isPrimaryKey: definition.isPrimaryKey || existing.isPrimaryKey,
    isForeignKey: definition.isForeignKey || existing.isForeignKey,
    isUnique: definition.isUnique || existing.isUnique,
  };
  if (redefined.isPrimaryKey) redefined.nullable = false;
  if (existing.primaryKeyPosition !== undefined) redefined.primaryKeyPosition = existing.primaryKeyPosition;
  return redefined;
}
