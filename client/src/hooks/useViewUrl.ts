import { useCallback, useEffect, useLayoutEffect, useRef, useState, type Dispatch } from "react";
import { loadProject, StorageAuthError } from "../core/storage/index";
import { isEmptySharedView, mergeSharedView, parseSharedView, type SharedView } from "../core/share/viewUrl";
import { resolveDomains } from "../core/model/domains";
import { applySharedView, buildViewSearch } from "../diagram/sharedView";
import type { CameraMove } from "../diagram/camera";
import type { LinkStatus } from "../components/LinkNotice";
import type { Action, AppState } from "../state/types";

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
 * is applied once there are tables to match it against, which also restores the
 * view of a local draft after a reload. Until then the URL is left alone.
 */
export function useViewUrl({ state, dispatch, getCanvasSize, moveCamera, onMissingTables }: Options) {
  const [initialView] = useState<SharedView>(() => parseSharedView(window.location.search));
  const pendingRef = useRef<SharedView | null>(isEmptySharedView(initialView) ? null : initialView);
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

  const linkProject = link?.project;
  const { serverReachable } = persistence;
  useEffect(() => {
    if (!linkProject || serverReachable !== true) return;
    let cancelled = false;
    const generation = latest.current.documentGeneration;
    loadProject(linkProject, { quietAuthFailure: true }).then(
      (loaded) => {
        if (cancelled) return;
        // Someone who started working while this was loading keeps their work.
        const now = latest.current;
        if (now.documentGeneration !== generation || now.persistence.dirty) {
          setLink(null);
        } else if (loaded) {
          if (pendingRef.current) pendingRef.current = { ...pendingRef.current, project: undefined };
          setLink(null);
          dispatch({ type: "LOAD_SCHEMA", schema: loaded });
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

  useLayoutEffect(() => {
    const pending = pendingRef.current;
    if (!pending || isEmpty) return;
    pendingRef.current = null;
    if (pending.project) return; // another document was opened instead of the linked one
    const applied = applySharedView(pending, schema, resolveDomains(schema.entities));
    dispatch({ type: "SET_VIEW", changes: applied.view });
    dispatch({ type: "SET_SELECTION", selection: applied.selection });
    if (applied.showInferredRelations !== latest.current.ui.showInferredRelations) {
      dispatch({ type: "TOGGLE_INFERRED_RELATIONS" });
    }
    moveCamera(applied.camera);
    if (applied.missing.length > 0) onMissingTables(applied.missing);
  }, [dispatch, isEmpty, moveCamera, onMissingTables, schema]);

  const { viewport, selection, view, ui } = state;
  useEffect(() => {
    if (pendingRef.current) return;
    const timer = window.setTimeout(() => {
      const { search, pathname, hash } = window.location;
      const next = isEmpty
        ? mergeSharedView(search, {})
        : buildViewSearch({ schema, viewport, selection, view, ui, persistence }, getCanvasSize(), search);
      if (next !== search) window.history.replaceState(window.history.state, "", `${pathname}${next}${hash}`);
    }, URL_SYNC_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [getCanvasSize, isEmpty, persistence, schema, selection, ui, view, viewport]);

  /** The link to what is on screen right now, without waiting for the address bar to catch up. */
  const getShareUrl = useCallback(() => {
    const { origin, pathname, search } = window.location;
    return `${origin}${pathname}${buildViewSearch(latest.current, getCanvasSize(), search)}`;
  }, [getCanvasSize]);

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
  return { notice, openedFromLink: !isEmptySharedView(initialView), getShareUrl, dismissLink, retryLink };
}
