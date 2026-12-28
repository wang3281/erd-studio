import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";
import type { DomainGroup } from "../core/model/domains";
import type { Theme } from "../canvas/constants";
import { useStableCallback } from "../hooks/useStableCallback";
import { Icon } from "./Icon";
import {
  DRAW_ALL_ROWS, ROW_HEIGHT, drawnFolders, folderKey, holdStart, listRows, rowToHold, rowWindow, topWithHeldRow,
  type HeldRow, type ListRow, type RowWindow,
} from "./explorerRows";

interface ExplorerTreeProps {
  groups: DomainGroup[];
  hiddenEntityIds: ReadonlySet<string>;
  selectedEntityId: string | null;
  theme: Theme;
  onChangeHidden: (entityIds: string[]) => void;
  onSelectTable: (entityId: string) => void;
}

function TriStateCheckbox({ checked, mixed, label, onChange }: {
  checked: boolean;
  mixed: boolean;
  label: string;
  onChange: () => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = mixed;
  }, [mixed]);
  return <input ref={ref} type="checkbox" checked={checked} aria-label={label} onChange={onChange} />;
}

/** In a short window, the whole panel scrolls instead of the list. */
const panelScrolls = (tree: Element) => tree.scrollHeight <= tree.clientHeight;

/** The part of the list that is on screen, in pixels from the top of the list. */
function partOnScreen(tree: Element, panel: Element) {
  if (!panelScrolls(tree)) return { top: tree.scrollTop, bottom: tree.scrollTop + tree.clientHeight };
  const listTop = tree.getBoundingClientRect().top;
  const { top, bottom } = panel.getBoundingClientRect();
  return { top: Math.max(0, top - listTop), bottom: bottom - listTop };
}

/** The rows that are on screen, with some more above and below. */
function useRowWindow(treeRef: RefObject<HTMLElement | null>, rows: readonly ListRow[]): RowWindow {
  const [drawn, setDrawn] = useState(() => rowWindow(0, 0));
  /** The list as it was drawn last, its part on screen, and the row held there until somebody scrolls. */
  const last = useRef<{ rows: readonly ListRow[]; top: number; bottom: number; held?: HeldRow }>({ rows, top: 0, bottom: 0 });
  /** Whether the list ever left out rows. The browser does not keep its place from then on. */
  const keepsPlace = useRef(false);
  const rowCount = rows.length;

  // The rows on screen stay in their place when others come or go above them. Where the list or the
  // window does not allow that, they return there as soon as it does. The browser does the same, but it
  // sees only the drawn rows, and would scroll to follow the wrong one.
  const keepPlace = useCallback((newRows: readonly ListRow[]) => {
    const tree = treeRef.current;
    const panel = tree?.closest(".explorer");
    const { held: oldHeld, ...old } = last.current;
    last.current = { ...old, rows: newRows };
    if (!tree || !panel) return;
    if (newRows.length > DRAW_ALL_ROWS && !keepsPlace.current) {
      keepsPlace.current = true;
      tree.style.overflowAnchor = "none";
    }
    if (!keepsPlace.current || old.top <= 0) return;
    const held = oldHeld && topWithHeldRow(newRows, oldHeld) !== undefined
      ? oldHeld
      : rowToHold(old.rows, old, newRows) ?? (panelScrolls(tree) ? holdStart(old.top) : undefined);
    const top = held && topWithHeldRow(newRows, held);
    if (top === undefined) {
      // None of the rows on screen is left. The new list can be too short to stay where the old one was.
      last.current = { rows: newRows, ...partOnScreen(tree, panel) };
      return;
    }
    if (top !== old.top) {
      // Only one of the two scrolls.
      for (const scroller of [tree, panel]) scroller.scrollTop += top - partOnScreen(tree, panel).top;
    }
    last.current = { rows: newRows, held, ...partOnScreen(tree, panel) };
  }, [treeRef]);
  useLayoutEffect(() => keepPlace(rows), [keepPlace, rows]);

  // Again for every length: a list that got shorter may have been scrolled by that. A new
  // observer reports once before the next paint.
  useLayoutEffect(() => {
    const tree = treeRef.current;
    const panel = tree?.closest(".explorer");
    if (!tree || !panel) return;
    const update = () => {
      const { top } = partOnScreen(tree, panel);
      const atEnd = [tree, panel].every((element) => element.scrollTop + element.clientHeight > element.scrollHeight - 1);
      // At its end, only a window that got higher moves the list up. Everything else is scrolling.
      const scrolled = top !== last.current.top && !(atEnd && top < last.current.top);
      if (scrolled) last.current.held = undefined;
      else keepPlace(last.current.rows);
      Object.assign(last.current, partOnScreen(tree, panel));
      if (rowCount <= DRAW_ALL_ROWS) return;
      const next = rowWindow(last.current.top, last.current.bottom);
      // In this frame, because the next one would show an empty list first after a long jump.
      flushSync(() => setDrawn((current) => (current.from === next.from && current.to === next.to ? current : next)));
    };
    panel.addEventListener("scroll", update, { capture: true, passive: true });
    // A button may be pressed before the event of the scroll that brought it into view.
    panel.addEventListener("click", update, { capture: true });
    const observer = new ResizeObserver(update);
    observer.observe(panel);
    observer.observe(tree);
    return () => {
      panel.removeEventListener("scroll", update, { capture: true });
      panel.removeEventListener("click", update, { capture: true });
      observer.disconnect();
    };
  }, [treeRef, rowCount, keepPlace]);
  return drawn;
}

/** The space of the rows left out above this one. */
const gapStyle = (gap: number) => (gap > 0 ? { marginTop: gap * ROW_HEIGHT } : undefined);

const TableRow = memo(function TableRow({
  id, name, comment, hidden, selected, gap, position, siblings, onToggle, onSelect, onUse,
}: {
  id: string;
  name: string;
  comment: string | undefined;
  hidden: boolean;
  selected: boolean;
  gap: number;
  /** Both only while rows are left out, which a screen reader could not count then. */
  position: number | undefined;
  siblings: number | undefined;
  onToggle: (entityIds: string[], hidden: boolean) => void;
  onSelect: (entityId: string) => void;
  onUse: (rowKey: string) => void;
}) {
  return (
    <li
      className="tree-table"
      data-hidden={hidden || undefined}
      aria-posinset={position}
      aria-setsize={siblings}
      style={gapStyle(gap)}
      onFocus={() => onUse(id)}
      onMouseDown={() => onUse(id)}
    >
      <input
        type="checkbox"
        checked={!hidden}
        aria-label={`${name} 캔버스에 표시`}
        onChange={() => onToggle([id], !hidden)}
      />
      <button
        type="button"
        aria-current={selected || undefined}
        title={comment ? `${name} · ${comment}` : name}
        onClick={() => onSelect(id)}
      >
        <code>{name}</code>
        {comment && <span>{comment}</span>}
      </button>
    </li>
  );
});

export function ExplorerTree({
  groups,
  hiddenEntityIds,
  selectedEntityId,
  theme,
  onChangeHidden,
  onSelectTable,
}: ExplorerTreeProps) {
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  // The row that had the focus last, which it gets back when a dialog closes, or that was pressed last,
  // because Tab goes on from there.
  const [lastUsedKey, setLastUsedKey] = useState<string | null>(null);
  const treeRef = useRef<HTMLUListElement>(null);
  const rows = useMemo(() => listRows(groups, collapsed), [groups, collapsed]);
  const visibleRows = useRowWindow(treeRef, rows);
  const partial = rows.length > DRAW_ALL_ROWS;

  const setHidden = useStableCallback((entityIds: string[], hidden: boolean) => {
    const next = new Set(hiddenEntityIds);
    for (const id of entityIds) {
      if (hidden) next.add(id);
      else next.delete(id);
    }
    onChangeHidden([...next]);
  });
  const selectTable = useStableCallback(onSelectTable);

  return (
    <ul ref={treeRef} className="tree" data-partial={partial || undefined}>
      {drawnFolders(groups, collapsed, rows, visibleRows, lastUsedKey).map(({ group, open, gap, position, tables }) => {
        const { domain, entities } = group;
        const ids = entities.map((entity) => entity.id);
        const visibleCount = ids.filter((id) => !hiddenEntityIds.has(id)).length;
        return (
          <li
            key={domain.key}
            aria-posinset={partial ? position : undefined}
            aria-setsize={partial ? groups.length : undefined}
            style={gapStyle(gap)}
          >
            <div
              className="tree-folder"
              onFocus={() => setLastUsedKey(folderKey(group))}
              onMouseDown={() => setLastUsedKey(folderKey(group))}
            >
              <TriStateCheckbox
                checked={visibleCount === ids.length}
                mixed={visibleCount > 0 && visibleCount < ids.length}
                label={`${domain.label} 전체를 캔버스에 표시`}
                onChange={() => setHidden(ids, visibleCount === ids.length)}
              />
              <button
                type="button"
                className="tree-toggle"
                aria-expanded={open}
                onClick={() => setCollapsed((previous) => {
                  const next = new Set(previous);
                  if (open) next.add(domain.key);
                  else next.delete(domain.key);
                  return next;
                })}
              >
                <span className="tree-chevron"><Icon name="chevron" /></span>
                <span className="domain-dot" style={{ backgroundColor: domain.color[theme] }} />
                <span className="tree-label">{domain.label}</span>
                <span className="tree-count">{visibleCount < ids.length ? `${visibleCount}/${ids.length}` : ids.length}</span>
              </button>
            </div>
            {tables.length > 0 && (
              <ul>
                {tables.map((table) => (
                  <TableRow
                    key={table.entity.id}
                    id={table.entity.id}
                    name={table.entity.name}
                    comment={table.entity.comment}
                    hidden={hiddenEntityIds.has(table.entity.id)}
                    selected={table.entity.id === selectedEntityId}
                    gap={table.gap}
                    position={partial ? table.position : undefined}
                    siblings={partial ? entities.length : undefined}
                    onToggle={setHidden}
                    onSelect={selectTable}
                    onUse={setLastUsedKey}
                  />
                ))}
              </ul>
            )}
          </li>
        );
      })}
    </ul>
  );
}
