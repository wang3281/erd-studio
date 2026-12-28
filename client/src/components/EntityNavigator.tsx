import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { Entity } from "../core/model/types";
import { useStableCallback } from "../hooks/useStableCallback";
import { ModalFrame } from "./ModalFrame";
import { filterEntityNavigatorResults, type EntityNavigatorResult } from "./entityNavigatorSearch";

/** Up to here every result is drawn at once, so that the browser's own search finds all of them. */
const DRAW_ALL_RESULTS = 200;
/** Of a longer list only this many and the last one, and as many again before the drawn ones run out. */
const RESULT_STEP = 60;
/** Height of a result as in App.css. Only one with a text that wraps is higher. */
const RESULT_HEIGHT = 63.6;

const ResultOption = memo(function ResultOption({ result, index, gap, listSize, active, onHover, onReach, onPick }: {
  result: EntityNavigatorResult;
  index: number;
  /** Results left out right above this one. */
  gap: number;
  /** Only while results are left out, which a screen reader could not count then. */
  listSize: number | undefined;
  active: boolean;
  onHover: (index: number) => void;
  onReach: (index: number) => void;
  onPick: (index: number) => void;
}) {
  return (
    <button
      id={`entity-result-${result.entity.id}`}
      type="button"
      role="option"
      aria-selected={active}
      aria-posinset={listSize && index + 1}
      aria-setsize={listSize}
      className={active ? "active" : undefined}
      style={gap > 0 ? { marginTop: gap * RESULT_HEIGHT } : undefined}
      onMouseMove={() => onHover(index)}
      // The next one has to be there for the Tab key.
      onFocus={() => onReach(index + 1)}
      onClick={() => onPick(index)}
    >
      <span className="entity-navigator-name">
        <span>{result.entity.name}</span>
        {result.entity.comment && <small>{result.entity.comment}</small>}
      </span>
      <span className="entity-navigator-detail">
        {result.matchingColumns.length > 0
          ? `Columns: ${result.matchingColumns.slice(0, 3).map((column) => column.name).join(", ")}${result.matchingColumns.length > 3 ? ` +${result.matchingColumns.length - 3}` : ""}`
          : `${result.entity.columns.length} columns`}
      </span>
    </button>
  );
});

export function EntityNavigator({
  open,
  entities,
  onClose,
  onSelect,
}: {
  open: boolean;
  entities: Entity[];
  onClose: () => void;
  /** `columnId` is set when the search matched a column and not the table itself. */
  onSelect: (entityId: string, columnId?: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [drawnCount, setDrawnCount] = useState(RESULT_STEP);
  const inputRef = useRef<HTMLInputElement>(null);
  const results = useMemo(
    () => filterEntityNavigatorResults(entities, query),
    [entities, query],
  );

  useEffect(() => {
    if (!open) return;
    const frame = window.requestAnimationFrame(() => inputRef.current?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, [open]);

  const partial = results.length > DRAW_ALL_RESULTS;
  /** Draws the results up to this one, if they are not there yet. */
  const drawTo = useCallback((index: number) => {
    setDrawnCount((count) => (index < count ? count : index + RESULT_STEP));
  }, []);
  const selectResult = useStableCallback((index: number) => {
    const result = results[index];
    if (!result) return;
    onSelect(result.entity.id, result.matchesTable ? undefined : result.matchingColumns[0]?.id);
    onClose();
  });

  if (!open) return null;
  const safeActiveIndex = Math.min(activeIndex, Math.max(results.length - 1, 0));

  /** From the keyboard, the list has to follow. */
  const moveTo = (index: number) => {
    flushSync(() => {
      setActiveIndex(index);
      drawTo(index);
    });
    document.getElementById(`entity-result-${results[index].entity.id}`)?.scrollIntoView({ block: "nearest" });
  };

  return (
    <ModalFrame
      ariaLabelledBy="entity-navigator-title"
      ariaDescribedBy="entity-navigator-description"
      className="entity-navigator"
      onClose={onClose}
    >
      <div className="entity-navigator-header">
        <div>
          <h2 id="entity-navigator-title">Find an entity</h2>
          <p id="entity-navigator-description">
            Search physical names, logical names or columns, then press Enter to jump to the table.
          </p>
        </div>
        <kbd>Esc</kbd>
      </div>
      <input
        ref={inputRef}
        type="search"
        role="combobox"
        aria-label="Search tables and columns"
        aria-controls="entity-navigator-results"
        aria-expanded="true"
        aria-activedescendant={results[safeActiveIndex] ? `entity-result-${results[safeActiveIndex].entity.id}` : undefined}
        autoComplete="off"
        placeholder="orders, 주문, user_id…"
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          setActiveIndex(0);
        }}
        onKeyDown={(event) => {
          if (results.length === 0) return;
          if (event.key === "ArrowDown") {
            event.preventDefault();
            moveTo((safeActiveIndex + 1) % results.length);
          } else if (event.key === "ArrowUp") {
            event.preventDefault();
            moveTo((safeActiveIndex - 1 + results.length) % results.length);
          } else if (event.key === "Enter") {
            event.preventDefault();
            selectResult(safeActiveIndex);
          }
        }}
      />
      <div className="entity-navigator-summary" aria-live="polite">
        {results.length} {results.length === 1 ? "table" : "tables"}
      </div>
      <div
        id="entity-navigator-results"
        className="entity-navigator-results"
        role="listbox"
        aria-label="Matching tables"
        // Half a step ahead, and in this frame: the next one would show an empty list first after a long
        // jump. Also for a short list, because a new search keeps the scroll position.
        onScroll={({ currentTarget }) => {
          flushSync(() => drawTo(Math.ceil(currentTarget.scrollTop / RESULT_HEIGHT) + RESULT_STEP / 2));
        }}
      >
        {results.map((result, index) => (!partial || index < drawnCount || index === results.length - 1) && (
          <ResultOption
            key={result.entity.id}
            result={result}
            index={index}
            gap={partial ? Math.max(0, index - drawnCount) : 0}
            listSize={partial ? results.length : undefined}
            active={index === safeActiveIndex}
            onHover={setActiveIndex}
            onReach={drawTo}
            onPick={selectResult}
          />
        ))}
        {results.length === 0 && (
          <p className="entity-navigator-empty">No matching tables or columns.</p>
        )}
      </div>
      <div className="entity-navigator-hint">
        <span><kbd>↑</kbd><kbd>↓</kbd> Navigate</span>
        <span><kbd>Enter</kbd> Center</span>
      </div>
    </ModalFrame>
  );
}
