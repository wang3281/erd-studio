import { useCallback, useEffect, useRef, useState, type Dispatch } from "react";
import type { Action, AppState } from "../state/types";
import {
  createDraftKey,
  deleteBrowserDraft,
  isBrowserDraftStorageAvailable,
  loadBrowserDrafts,
  saveBrowserDraft,
  type BrowserDraft,
} from "../core/storage/draft";

export const BROWSER_DRAFT_DEBOUNCE_MS = 1000;

/**
 * Keeps changes that have not reached the server in IndexedDB.
 *
 * - Dirty schemas are written after a short debounce and flushed on pagehide,
 *   to a record that belongs to this page session.
 * - A successful server save (or opening a server project) removes that record.
 * - Drafts left by earlier sessions are offered for restore, newest first. They
 *   stay untouched until the person restores or discards them.
 */
export function useBrowserDraft(state: AppState, dispatch: Dispatch<Action>) {
  const [offers, setOffers] = useState<BrowserDraft[]>([]);
  const [initialKey] = useState(createDraftKey);
  const keyRef = useRef(initialKey);
  const { dirty, saveState, hasPersistedProject } = state.persistence;
  const latest = useRef({ schema: state.schema, hasPersistedProject, dirty });
  const timerRef = useRef<number | null>(null);
  // Serialize storage operations so a delete never races an earlier write.
  const queueRef = useRef<Promise<unknown>>(Promise.resolve());

  useEffect(() => {
    latest.current = { schema: state.schema, hasPersistedProject, dirty };
  }, [state.schema, hasPersistedProject, dirty]);

  const enqueue = useCallback((op: () => Promise<boolean>) => {
    const next = queueRef.current.then(op).then((ok) => {
      dispatch({ type: "SET_BROWSER_DRAFT_AVAILABLE", available: ok });
    });
    queueRef.current = next.catch(() => undefined);
    return next;
  }, [dispatch]);

  const cancelWrite = useCallback(() => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = null;
  }, []);

  const writeNow = useCallback(() => {
    cancelWrite();
    const key = keyRef.current;
    const { schema, hasPersistedProject: fromServerProject } = latest.current;
    void enqueue(() => saveBrowserDraft(key, schema, { fromServerProject }));
  }, [cancelWrite, enqueue]);

  useEffect(() => {
    let cancelled = false;
    Promise.all([isBrowserDraftStorageAvailable(), loadBrowserDrafts()]).then(([available, drafts]) => {
      if (cancelled) return;
      dispatch({ type: "SET_BROWSER_DRAFT_AVAILABLE", available });
      setOffers(drafts.filter((draft) => draft.key !== keyRef.current));
    });
    return () => { cancelled = true; };
  }, [dispatch]);

  useEffect(() => {
    cancelWrite();
    if (dirty) timerRef.current = window.setTimeout(writeNow, BROWSER_DRAFT_DEBOUNCE_MS);
  }, [cancelWrite, dirty, state.schema, writeNow]);

  useEffect(() => {
    if (dirty || saveState !== "saved") return;
    const key = keyRef.current;
    void enqueue(() => deleteBrowserDraft(key));
  }, [dirty, saveState, enqueue]);

  useEffect(() => {
    const flush = () => {
      if (timerRef.current !== null) writeNow();
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flush();
    };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [writeNow]);

  useEffect(() => cancelWrite, [cancelWrite]);

  const restore = useCallback((draft: BrowserDraft) => {
    const replaced: BrowserDraft[] = [];
    if (latest.current.dirty) {
      // What is open now is unsaved work as well. It is kept and offered in turn.
      writeNow();
      replaced.push({
        key: keyRef.current,
        schema: latest.current.schema,
        savedAt: new Date().toISOString(),
        fromServerProject: latest.current.hasPersistedProject,
      });
    }
    // Moved to a record of its own: the tab that wrote the draft may still be open.
    const key = createDraftKey();
    keyRef.current = key;
    void enqueue(async () =>
      (await saveBrowserDraft(key, draft.schema, { fromServerProject: false })) && deleteBrowserDraft(draft.key));
    dispatch({ type: "RESTORE_DRAFT", schema: draft.schema });
    setOffers((current) => [...replaced, ...current.filter(({ key }) => key !== draft.key)]);
  }, [dispatch, enqueue, writeNow]);

  const discard = useCallback((draft: BrowserDraft) => {
    void enqueue(() => deleteBrowserDraft(draft.key));
    setOffers((current) => current.filter(({ key }) => key !== draft.key));
  }, [enqueue]);

  return { offers, restore, discard };
}
