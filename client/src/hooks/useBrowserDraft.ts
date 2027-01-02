import { useCallback, useEffect, useRef, useState, type Dispatch } from "react";
import type { Action, AppState } from "../state/types";
import type { ERDSchema } from "../core/model/types";
import {
  createDraftKey,
  deleteBrowserDraft,
  forgetDraftOnLeave,
  isBlankDraft,
  isBrowserDraftStorageAvailable,
  loadBrowserDraft,
  loadBrowserDrafts,
  saveBrowserDraft,
  saveDraftOnLeave,
  type BrowserDraft,
} from "../core/storage/draft";
import {
  getHeldDrafts,
  holdDraft,
  loadTabDraftKey,
  saveTabDraftKey,
  waitForDraftRelease,
} from "../core/storage/draftTab";

export const BROWSER_DRAFT_DEBOUNCE_MS = 1000;

export interface DraftOffer extends BrowserDraft {
  /** True for what this tab was showing before it was reloaded. */
  fromThisTab: boolean;
  /** True when the browser refused to store it, so that it is gone after a reload. */
  unstored?: boolean;
}

interface Work {
  schema: ERDSchema;
  hasPersistedProject: boolean;
  dirty: boolean;
  documentGeneration: number;
}

/**
 * Keeps changes that have not reached the server in IndexedDB.
 *
 * - Dirty schemas are written after a short debounce and flushed on pagehide,
 *   to a record that belongs to this page session.
 * - Moving the camera is not a change of the document. Where it is gets written
 *   along with the next edit, and when the page is hidden or left.
 * - A successful server save removes that record.
 * - Drafts of tabs that are gone are offered for restore: what this tab was
 *   showing before a reload first, then newest first. They stay untouched until
 *   the person restores or discards them.
 * - Unsaved work that another document takes the place of joins the offers.
 */
export function useBrowserDraft(state: AppState, dispatch: Dispatch<Action>) {
  const [offers, setOffers] = useState<DraftOffer[]>([]);
  const [initialKey] = useState(createDraftKey);
  const keyRef = useRef(initialKey);
  /** Lets go of this tab's record. Null until something is written to it. */
  const releaseRef = useRef<(() => void) | null>(null);
  const { schema, documentGeneration } = state;
  const { entities, relations, name } = schema;
  const { dirty, saveState, hasPersistedProject } = state.persistence;
  const latest = useRef<Work>({ schema, hasPersistedProject, dirty, documentGeneration });
  /** What was stored last, including where the camera was. */
  const storedRef = useRef<ERDSchema | null>(null);
  const timerRef = useRef<number | null>(null);
  // Serialize storage operations so a delete never races an earlier write.
  const queueRef = useRef<Promise<unknown>>(Promise.resolve());

  const enqueue = useCallback((op: () => Promise<boolean>) => {
    const next = queueRef.current.then(op).then((ok) => {
      dispatch({ type: "SET_BROWSER_DRAFT_AVAILABLE", available: ok });
      return ok;
    });
    queueRef.current = next.catch(() => undefined);
    return next;
  }, [dispatch]);

  const cancelWrite = useCallback(() => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = null;
  }, []);

  const release = useCallback(() => {
    releaseRef.current?.();
    releaseRef.current = null;
  }, []);

  /** Writes to this tab's record. An empty canvas clears it instead. */
  const write = useCallback((draft: Pick<BrowserDraft, "schema" | "fromServerProject">) => {
    cancelWrite();
    const key = keyRef.current;
    if (isBlankDraft(draft)) return enqueue(() => deleteBrowserDraft(key));
    releaseRef.current ??= holdDraft(key);
    saveTabDraftKey(key);
    return enqueue(() => saveBrowserDraft(key, draft.schema, { fromServerProject: draft.fromServerProject }));
  }, [cancelWrite, enqueue]);

  const writeNow = useCallback(() => {
    const work = latest.current;
    return write({ schema: work.schema, fromServerProject: work.hasPersistedProject }).then((ok) => {
      if (ok) storedRef.current = work.schema;
      return ok;
    });
  }, [write]);

  const writeSoon = useCallback(() => {
    cancelWrite();
    timerRef.current = window.setTimeout(() => void writeNow(), BROWSER_DRAFT_DEBOUNCE_MS);
  }, [cancelWrite, writeNow]);

  /** Offers unsaved work that is about to leave the canvas. What comes next gets a record of its own. */
  const setAside = useCallback((work: Work) => {
    const draft = { schema: work.schema, fromServerProject: work.hasPersistedProject };
    const key = keyRef.current;
    const written = write(draft);
    release();
    keyRef.current = createDraftKey();
    if (isBlankDraft(draft)) return;
    const offer = { ...draft, key, savedAt: new Date().toISOString(), fromThisTab: false };
    setOffers((current) => [...current, offer]);
    void written.then((ok) => {
      if (ok) return;
      setOffers((current) => current.map((other) => other.key === key ? { ...other, unstored: true } : other));
    });
  }, [release, write]);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      const previousKey = loadTabDraftKey();
      if (previousKey) await waitForDraftRelease(previousKey);
      const [available, drafts] = await Promise.all([
        isBrowserDraftStorageAvailable(),
        getHeldDrafts().then((inUse) => loadBrowserDrafts({ inUse, first: previousKey })),
      ]);
      if (cancelled) return;
      dispatch({ type: "SET_BROWSER_DRAFT_AVAILABLE", available });
      const found = drafts
        .filter(({ key }) => key !== keyRef.current)
        .map((draft) => ({ ...draft, fromThisTab: draft.key === previousKey }));
      setOffers((current) => [...found, ...current.filter(({ key }) => !found.some((draft) => draft.key === key))]);
    };
    void load();
    return () => { cancelled = true; };
  }, [dispatch]);

  useEffect(() => {
    if (dirty || saveState !== "saved") return;
    cancelWrite();
    const previous = latest.current; // updated below
    if (previous.dirty && previous.documentGeneration !== documentGeneration) {
      setAside(previous); // a project was opened over it
      return;
    }
    const key = keyRef.current;
    void enqueue(() => deleteBrowserDraft(key));
  }, [cancelWrite, dirty, documentGeneration, enqueue, saveState, setAside]);

  useEffect(() => {
    latest.current = { schema, hasPersistedProject, dirty, documentGeneration };
  }, [schema, hasPersistedProject, dirty, documentGeneration]);

  useEffect(() => {
    if (dirty) writeSoon();
    else cancelWrite();
    // Without its project, an empty canvas is no work that could be restored.
  }, [cancelWrite, dirty, entities, hasPersistedProject, name, relations, writeSoon]);

  // The last step of a pan can arrive after the write that hiding the page causes.
  useEffect(() => {
    if (dirty && document.visibilityState === "hidden") writeSoon();
  }, [dirty, schema, writeSoon]);

  useEffect(() => {
    // Written even if nothing changed since the last time: where locks are
    // missing, another tab may have taken the record for an abandoned one.
    const onPageHide = () => {
      const { dirty: unsaved, schema: work, hasPersistedProject: fromServerProject } = latest.current;
      if (unsaved && !isBlankDraft({ schema: work, fromServerProject })) {
        const key = keyRef.current;
        storedRef.current = work;
        saveTabDraftKey(key);
        if (!saveDraftOnLeave(key, work, { fromServerProject })) void saveBrowserDraft(key, work, { fromServerProject });
      }
      // A page in the back/forward cache would keep its lock for minutes, and
      // hide the draft from the next visit.
      release();
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (!event.persisted || !latest.current.dirty) return;
      const key = keyRef.current;
      void writeNow().then((ok) => ok && forgetDraftOnLeave(key)); // takes the lock again
    };
    const onVisibility = () => {
      if (document.visibilityState !== "hidden") return;
      const { dirty: unsaved, schema: work } = latest.current;
      if (timerRef.current !== null || (unsaved && work !== storedRef.current)) void writeNow();
    };
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", onPageShow);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [release, writeNow]);

  useEffect(() => cancelWrite, [cancelWrite]);

  /** The offer as it is stored now. Another tab may have written to it since it was read. */
  const refresh = useCallback(async (offer: DraftOffer): Promise<DraftOffer> => {
    await queueRef.current;
    return { ...offer, ...await loadBrowserDraft(offer.key) };
  }, []);

  const restore = useCallback((offer: DraftOffer) => {
    // What is open now is unsaved work as well. It is kept and offered in turn.
    if (latest.current.dirty) setAside(latest.current);
    setOffers((current) => current.filter(({ key }) => key !== offer.key));
    dispatch({ type: "RESTORE_DRAFT", schema: offer.schema });
    // Moved to a record of its own: the tab that wrote the draft may still be open.
    void write({ schema: offer.schema, fromServerProject: false })
      .then((ok) => ok && enqueue(() => deleteBrowserDraft(offer.key)));
  }, [dispatch, enqueue, setAside, write]);

  const discard = useCallback((offer: DraftOffer) => {
    void enqueue(() => deleteBrowserDraft(offer.key));
    setOffers((current) => current.filter(({ key }) => key !== offer.key));
  }, [enqueue]);

  return { offers, refresh, restore, discard };
}
