import { useCallback, useEffect, useLayoutEffect, useRef, useState, type Dispatch } from "react";
import { flushSync } from "react-dom";
import { loadProject, StorageAuthError } from "../core/storage/index";
import { isEmptySharedView, mergeSharedView, parseSharedView, type SharedView } from "../core/share/viewUrl";
import { resolveDomains } from "../core/model/domains";
import { createArrangedSample } from "../diagram/sample";
import { applySharedView, buildViewSearch } from "../diagram/sharedView";
import type { CameraMove } from "../diagram/camera";
import type { LinkStatus } from "../components/LinkNotice";
import type { Action, AppState } from "../state/types";
import type { DraftOffer } from "./useBrowserDraft";

/** Browsers throttle history updates, and a drag changes the view on every frame. */
export const URL_SYNC_DELAY_MS = 350;

interface Options {
  state: AppState;
  dispatch: Dispatch<Action>;
  getCanvasSize: () => { width: number; height: number };
  moveCamera: (move: CameraMove) => void;
  onMissingTables: (names: string[]) => void;
}

/**
 * Keeps the address bar and the view in step.
 *
 * A link opened with `?project=` loads that project first. The rest of the link
 * is applied once that project is open. `?sample=` opens the built-in sample the
 * same way. A link with neither shows a local draft, so it is applied when the
 * draft is restored after a reload. A view is never applied to any other
 * document. Until then the URL is left alone.
 */
export function useViewUrl({ state, dispatch, getCanvasSize, moveCamera, onMissingTables }: Options) {
  const [initialView] = useState<SharedView>(() => parseSharedView(window.location.search));
  const pendingRef = useRef<SharedView | null>(isEmptySharedView(initialView) ? null : initialView);
  /** Set once the document that `pendingRef` describes is being opened: by the link, or from a draft. */
  const expectedRef = useRef<"link" | "draft" | null>(null);
  const [link, setLink] = useState<{ project: string; status: Exclude<LinkStatus, "offline"> } | null>(
    initialView.project ? { project: initialView.project, status: "loading" } : null,
  );
  const [attempt, setAttempt] = useState(0);
  const { schema, persistence, isEditor } = state;
  const isEmpty = schema.entities.length === 0;
  const latest = useRef(state);
  useLayoutEffect(() => {
    latest.current = state;
  });

  // Another document took the place of the one the link asked for. Loading that
  // one later, on the next unlock, would replace what the person is working on.
  if (link && (!isEmpty || persistence.hasPersistedProject)) setLink(null);

  const linkProject = link?.project;
  const { serverReachable } = persistence;
  useEffect(() => {
    if (!linkProject || serverReachable !== true) return;
    let cancelled = false;
    const generation = latest.current.documentGeneration;
    // Someone who started working while this was loading keeps their work.
    const isUntouched = () => latest.current.documentGeneration === generation && !latest.current.persistence.dirty;
    loadProject(linkProject, { quietAuthFailure: true, isCurrent: () => !cancelled && isUntouched() }).then(
      (loaded) => {
        if (cancelled) return;
        if (!isUntouched()) {
          setLink(null);
        } else if (loaded) {
          expectedRef.current = "link";
          if (loaded.entities.length === 0) pendingRef.current = null; // nothing to apply it to
          setLink(null);
          // At once, or the answer to a save of the previous document would count for this one.
          flushSync(() => dispatch({ type: "LOAD_SCHEMA", schema: loaded }));
        } else {
          setLink({ project: linkProject, status: "missing" });
        }
      },
      (error) => {
        if (!cancelled) setLink({ project: linkProject, status: error instanceof StorageAuthError ? "locked" : "failed" });
      },
    );
    return () => {
      cancelled = true;
    };
    // Unlocking changes `isEditor`, which retries a private project.
  }, [linkProject, serverReachable, isEditor, attempt, dispatch]);

  useEffect(() => {
    if (!pendingRef.current?.sample || latest.current.schema.entities.length > 0) return;
    expectedRef.current = "link";
    dispatch({ type: "LOAD_SAMPLE", schema: createArrangedSample() });
  }, [dispatch]);

  useLayoutEffect(() => {
    const pending = pendingRef.current;
    if (!pending || isEmpty) return;
    const expected = expectedRef.current;
    pendingRef.current = null;
    expectedRef.current = null;
    if (!expected) return; // the view belongs to another document than this one
    const applied = applySharedView(pending, schema, resolveDomains(schema.entities));
    dispatch({ type: "SET_VIEW", changes: applied.view });
    dispatch({ type: "SET_SELECTION", selection: applied.selection });
    if (applied.showInferredRelations !== latest.current.ui.showInferredRelations) {
      dispatch({ type: "TOGGLE_INFERRED_RELATIONS" });
    }
    moveCamera(applied.camera);
    if (expected === "link" && applied.missing.length > 0) onMissingTables(applied.missing);
  }, [dispatch, isEmpty, moveCamera, onMissingTables, schema]);

  const { viewport, selection, view, ui, isSample } = state;
  useEffect(() => {
    // An empty project that was opened instead of the linked one has nothing to apply a view to.
    if (pendingRef.current && !(isEmpty && persistence.hasPersistedProject)) return;
    const timer = window.setTimeout(() => {
      const { search, pathname, hash } = window.location;
      const next = isEmpty
        ? mergeSharedView(search, persistence.hasPersistedProject ? { project: schema.name } : {})
        : buildViewSearch({ schema, viewport, selection, view, ui, persistence, isSample }, getCanvasSize(), search);
      if (next !== search) window.history.replaceState(window.history.state, "", `${pathname}${next}${hash}`);
    }, URL_SYNC_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [getCanvasSize, isEmpty, isSample, persistence, schema, selection, ui, view, viewport]);

  /** The link to what is on screen right now, without waiting for the address bar to catch up. */
  const getShareUrl = useCallback(() => {
    const { origin, pathname, search } = window.location;
    return `${origin}${pathname}${buildViewSearch(latest.current, getCanvasSize(), search)}`;
  }, [getCanvasSize]);

  /**
   * Call before restoring a draft. After a reload the address bar still describes
   * what was on screen, so the view is applied if it was showing this draft.
   */
  const expectDraft = useCallback((draft: DraftOffer) => {
    const { project, sample } = initialView;
    if (isEmptySharedView(initialView) || sample || draft.schema.entities.length === 0) return;
    // Opening the saved project already used the view, but on a version without the unsaved tables.
    // Without a project, the view can only be of what this tab was working on.
    if (project ? !draft.fromServerProject || draft.schema.name !== project : !draft.fromThisTab) return;
    pendingRef.current = initialView;
    expectedRef.current = "draft";
  }, [initialView]);

  const dismissLink = useCallback(() => {
    pendingRef.current = null;
    setLink(null);
  }, []);

  const retryLink = useCallback(() => {
    setLink((current) => current && { ...current, status: "loading" });
    setAttempt((current) => current + 1);
  }, []);

  const notice = link && isEmpty
    ? { project: link.project, status: serverReachable === false ? ("offline" as const) : link.status }
    : null;
  return { notice, openedFromLink: !isEmptySharedView(initialView), getShareUrl, expectDraft, dismissLink, retryLink };
}
