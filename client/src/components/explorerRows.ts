import type { DomainGroup } from "../core/model/domains";
import type { Entity } from "../core/model/types";

/** Height of a folder and of a table, as in App.css. */
export const ROW_HEIGHT = 30;
/** Up to here every row is drawn, so that the browser's own search finds all of them. */
export const DRAW_ALL_ROWS = 200;
/** Rows drawn above and below the ones on screen. */
const OVERSCAN = 20;
/** The window moves in steps, so that most scroll events change nothing. */
const STEP = 10;

/** Row numbers count folders and open tables from the top, from 0. `to` is the first one left out. */
export interface RowWindow {
  from: number;
  to: number;
}

/** The rows for the part of the list between two distances from its top, in pixels. */
export function rowWindow(top: number, bottom: number): RowWindow {
  return {
    from: Math.floor(top / ROW_HEIGHT / STEP) * STEP - OVERSCAN,
    to: Math.ceil(bottom / ROW_HEIGHT / STEP) * STEP + OVERSCAN,
  };
}

export const folderKey = (group: DomainGroup) => `folder:${group.domain.key}`;

export interface ListRow {
  /** `folderKey` for a folder, the entity id for a table. */
  key: string;
  /** Key of the folder that this row is in, or is. */
  folder: string;
}

export function listRows(groups: readonly DomainGroup[], collapsed: ReadonlySet<string>): ListRow[] {
  return groups.flatMap((group) => {
    const folder = folderKey(group);
    const tables = collapsed.has(group.domain.key) ? [] : group.entities;
    return [{ key: folder, folder }, ...tables.map((entity) => ({ key: entity.id, folder }))];
  });
}

/** A row that stays in its place on screen, and how far below its top the part on screen begins. */
export interface HeldRow extends ListRow {
  above: number;
}

/** Holds the start of the list instead of a row. */
export const holdStart = (above: number): HeldRow => ({ key: "", folder: "", above });

/** Where a row is in the list, or -1. A table that went to another folder is another row there. */
const rowIndex = (rows: readonly ListRow[], { key, folder }: ListRow) =>
  rows.findIndex((row) => row.key === key && row.folder === folder);

/** Where the part on screen begins if this row is held, or undefined if the row is gone. */
export function topWithHeldRow(rows: readonly ListRow[], held: HeldRow): number | undefined {
  if (held.key === "") return held.above;
  const index = rowIndex(rows, held);
  return index < 0 ? undefined : index * ROW_HEIGHT + held.above;
}

/**
 * The row to hold when a list changes, chosen as browsers do it when all rows are drawn: the first one
 * on screen that is still there, or its folder, if that lost all its rows on screen.
 */
export function rowToHold(
  oldRows: readonly ListRow[],
  { top, bottom }: { top: number; bottom: number },
  rows: readonly ListRow[],
): HeldRow | undefined {
  const onScreen = oldRows.slice(Math.floor(top / ROW_HEIGHT), Math.ceil(bottom / ROW_HEIGHT));
  const folder = onScreen.find((old) => rows.some((row) => row.folder === old.folder))?.folder;
  if (folder === undefined) return undefined;
  const row = onScreen.find((old) => old.folder === folder && rowIndex(rows, old) >= 0) ?? { key: folder, folder };
  return { ...row, above: top - rowIndex(oldRows, row) * ROW_HEIGHT };
}

interface DrawnRow {
  /** Rows left out right above this one. */
  gap: number;
  /** Place among its siblings, from 1. */
  position: number;
}

export interface DrawnTable extends DrawnRow {
  entity: Entity;
}

export interface DrawnFolder extends DrawnRow {
  group: DomainGroup;
  open: boolean;
  tables: DrawnTable[];
}

/**
 * What to draw of a list with these rows: everything if it is short, otherwise the window and every
 * row that Tab can reach next, which are the first, the last and the ones around the row used last. A
 * folder is drawn with any of its tables.
 */
export function drawnFolders(
  groups: readonly DomainGroup[],
  collapsed: ReadonlySet<string>,
  rows: readonly ListRow[],
  { from, to }: RowWindow,
  lastUsedKey: string | null,
): DrawnFolder[] {
  const lastUsed = rows.findIndex(({ key }) => key === lastUsedKey);
  const isDrawn = (row: number) => rows.length <= DRAW_ALL_ROWS ||
    (row >= from && row < to) || row === 0 || row === rows.length - 1 ||
    (lastUsed >= 0 && Math.abs(row - lastUsed) <= 1);

  const folders: DrawnFolder[] = [];
  let row = 0;
  let nextRow = 0;
  const gapAbove = (drawnRow: number) => {
    const gap = drawnRow - nextRow;
    nextRow = drawnRow + 1;
    return gap;
  };
  groups.forEach((group, index) => {
    const folderRow = row++;
    const open = !collapsed.has(group.domain.key);
    const tables = (open ? group.entities : [])
      .map((entity, tableIndex) => ({ entity, position: tableIndex + 1, row: row++ }))
      .filter((table) => isDrawn(table.row));
    if (tables.length === 0 && !isDrawn(folderRow)) return;
    folders.push({
      group,
      open,
      gap: gapAbove(folderRow),
      position: index + 1,
      tables: tables.map((table) => ({ entity: table.entity, position: table.position, gap: gapAbove(table.row) })),
    });
  });
  return folders;
}
