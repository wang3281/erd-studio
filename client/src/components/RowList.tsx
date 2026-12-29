import { memo, useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";

const SHORT_LIST = 200;
const GROUP_SIZE = 50;
/** How far outside the visible part a group is drawn, so that scrolling finds it ready. */
const DRAW_AHEAD = "1500px 0px";

interface RowListProps<T> {
  items: readonly T[];
  /** Height of a row with a single line of text, in px. */
  rowHeight: number;
  /** Width of what stands beside the name, in px. */
  asideWidth?: number;
  /** The name in the row. It stands in for the row until that is drawn. */
  text: (item: T) => string;
  children: (item: T) => ReactNode;
}

/**
 * The rows of a list inside a dialog. A long list is cut into groups, and a
 * group is only the names of its rows until it comes near the visible part. The
 * browser's search and screen readers find that text too. A group that was drawn
 * stays, because its rows can have the focus or be open.
 *
 * Tab only finds rows that are drawn. So the groups next to the focus are always
 * drawn, and so are the first and the last, where Tab enters the list.
 *
 * The text has to be about as high as the rows. Otherwise a name that the search
 * found moves out of view when its group is drawn. So a list belongs here only if
 * the name, in the monospace font, decides how high a row is.
 */
export function RowList<T>({ items, rowHeight, asideWidth, text, children }: RowListProps<T>) {
  const [drawn, setDrawn] = useState<ReadonlySet<number>>(new Set());
  const draw = useCallback((...groups: number[]) => {
    setDrawn((prev) => (groups.every((group) => prev.has(group)) ? prev : new Set([...prev, ...groups])));
  }, []);

  if (items.length <= SHORT_LIST) return items.map(children);

  // The last group also takes the rows that are left over. A tiny one would not fill the end of the list.
  const last = Math.floor(items.length / GROUP_SIZE) - 1;
  return Array.from({ length: last + 1 }, (_, group) => (
    <RowGroup
      key={group}
      items={items}
      rowHeight={rowHeight}
      asideWidth={asideWidth}
      text={text}
      group={group}
      isLast={group === last}
      isDrawn={group === 0 || group === last || drawn.has(group)}
      onDraw={draw}
    >
      {children}
    </RowGroup>
  ));
}

interface RowGroupProps<T> extends RowListProps<T> {
  group: number;
  isLast: boolean;
  isDrawn: boolean;
  onDraw: (...groups: number[]) => void;
}

const RowGroup = memo(function RowGroup<T>({
  items,
  rowHeight,
  asideWidth = 0,
  text,
  children,
  group,
  isLast,
  isDrawn,
  onDraw,
}: RowGroupProps<T>) {
  const textRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const node = textRef.current;
    if (!node) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) onDraw(group);
    }, { root: node.closest(".modal"), rootMargin: DRAW_AHEAD });
    observer.observe(node);
    return () => observer.disconnect();
  }, [group, isDrawn, onDraw]);

  const start = group * GROUP_SIZE;
  const rows = items.slice(start, isLast ? undefined : start + GROUP_SIZE);
  if (isDrawn) {
    return (
      <div className="row-group" onFocus={() => onDraw(group - 1, group + 1)}>
        {rows.map(children)}
      </div>
    );
  }
  const sizes = { "--row-height": `${rowHeight}px`, "--row-aside": `${asideWidth}px` } as CSSProperties;
  return (
    <div ref={textRef} className="row-group-text" style={sizes}>
      {rows.map((row, index) => <div key={index}>{text(row)}</div>)}
    </div>
  );
}) as <T>(props: RowGroupProps<T>) => ReactNode;
