import type { MouseEvent } from "react";
import type { BrowserDraft } from "../core/storage/draft";

function formatSavedAt(savedAt: string): string {
  const date = new Date(savedAt);
  if (Number.isNaN(date.getTime())) return "an earlier session";
  return date.toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

export function DraftRestoreBanner({
  draft,
  moreCount = 0,
  onRestore,
  onDiscard,
}: {
  draft: BrowserDraft & { unstored?: boolean };
  /** Drafts that are offered after this one. */
  moreCount?: number;
  onRestore: () => void;
  onDiscard: () => void;
}) {
  const tables = draft.schema.entities.length;
  // The next draft takes this one's place under the pointer. The second click
  // of a double-click was not meant for that one.
  const once = (action: () => void) => (event: MouseEvent) => {
    if (event.detail <= 1) action();
  };
  return (
    <section className="draft-banner" aria-label="Unsaved draft">
      <p className="draft-banner-message">
        <strong>Unsaved changes found in this browser.</strong>{" "}
        “{draft.schema.name}” ({tables} {tables === 1 ? "table" : "tables"}), kept {formatSavedAt(draft.savedAt)}
        {draft.fromServerProject ? ". Restoring opens it as a new draft — use Save As to keep it on the server." : "."}
        {draft.unstored && " The browser could not store it: restore it and export JSON or use Save As before you reload."}
        {moreCount > 0 && ` ${moreCount} more after this one.`}
      </p>
      <div className="draft-banner-actions">
        <button type="button" onClick={once(onDiscard)}>Discard</button>
        <button type="button" className="btn-primary" onClick={once(onRestore)}>Restore draft</button>
      </div>
    </section>
  );
}
