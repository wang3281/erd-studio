import { useMemo, type Ref } from "react";
import { summarizeDDL } from "./ddlImportState";

/** Stands in for the text field while the text is too long for it. */
export function LargeDDLCard({
  ref,
  title,
  ddl,
  className,
  onPaste,
  onEdit,
  onRemove,
}: {
  ref?: Ref<HTMLDivElement>;
  title: string;
  ddl: string;
  className?: string;
  onPaste: (text: string) => void;
  onEdit: () => void;
  onRemove: () => void;
}) {
  const { size, lineCount, firstLines } = useMemo(() => summarizeDDL(ddl), [ddl]);
  return (
    <div
      ref={ref}
      className={["ddl-card", className].filter(Boolean).join(" ")}
      role="group"
      aria-label="DDL input"
      aria-describedby="ddl-card-summary ddl-card-note"
      tabIndex={-1}
      onPaste={(event) => {
        const text = event.clipboardData.getData("text/plain");
        if (!text) return;
        // The text field may take the place of the card right away, and the browser would insert the text there again.
        event.preventDefault();
        onPaste(text);
      }}
    >
      <div className="ddl-card-header">
        <p id="ddl-card-summary" className="ddl-card-summary">
          <strong>{title}</strong>
          <span>{size}, {lineCount.toLocaleString("en-US")} {lineCount === 1 ? "line" : "lines"}</span>
        </p>
        <button type="button" onClick={onEdit}>Edit as text</button>
        <button type="button" onClick={onRemove}>Remove</button>
      </div>
      <pre>{firstLines}</pre>
      <p id="ddl-card-note" className="ddl-card-note">
        Only the first lines are shown, because a text this long makes the text field slow.
        Paste again to replace it.
      </p>
    </div>
  );
}
