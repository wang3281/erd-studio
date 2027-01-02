import { useCallback, useEffect, useLayoutEffect, useRef, type Dispatch } from "react";
import { flushSync } from "react-dom";
import { hasTableChanges, listTableChanges, type TableChanges } from "../core/merge/threeWay";
import { checkProject } from "../core/storage/index";
import { isWaitingForProject } from "../state/reducer";
import type { Action, AppState } from "../state/types";

/** How often an open project is compared with the one on the server. The answer is empty while they are the same. */
export const SERVER_CHECK_INTERVAL_MS = 5_000;
/** For a project that is gone. Such answers count towards the limit on anonymous reads. */
const LOST_PROJECT_CHECK_INTERVAL_MS = 30_000;

interface Options {
  state: AppState;
  dispatch: Dispatch<Action>;
  isPaused: boolean;
  onMerged: (changes: TableChanges) => void;
  /** Another project, or an older backup, has taken the place of the one that was open. */
  onReplaced: () => void;
}

/**
 * Shows what an AI or a teammate saves in the open project, and merges it with
 * what is unsaved here. If they delete it or put another one in its place, unsaved
 * work becomes a local draft. Returns a function that looks right away, for a save
 * that was refused. It resolves to what was merged, or null.
 */
export function useServerChanges({ state, dispatch, isPaused, onMerged, onReplaced }: Options): () => Promise<TableChanges | null> {
  const latest = useRef({ state, onMerged, onReplaced });
  useLayoutEffect(() => {
    latest.current = { state, onMerged, onReplaced };
  });

  const pull = useCallback(async (isWanted: () => boolean = () => true): Promise<TableChanges | null> => {
    const { documentGeneration, persistence } = latest.current.state;
    const found = await checkProject({ isLost: !persistence.hasPersistedProject });
    const before = latest.current.state;
    if (!found || !isWanted() || before.documentGeneration !== documentGeneration) return null;
    const action: Action = found.kind === "gone"
      ? { type: "LOSE_PROJECT", documentGeneration }
      : { type: found.kind === "newer" ? "MERGE_SERVER_SCHEMA" : "REOPEN_PROJECT", schema: found.schema, documentGeneration };
    // At once, because a save from now on replaces the version that was just read.
    flushSync(() => dispatch(action));
    const after = latest.current.state;
    // With unsaved work, the screen has not taken the project.
    if (found.kind === "gone" || !after.persistence.hasPersistedProject) return null;
    found.attach();
    if (found.kind === "replaced") latest.current.onReplaced();
    if (found.kind !== "newer") return null;
    // It may as well be the answer to a save from here that is still on its way.
    const changes = listTableChanges(before.schema, after.schema);
    if (hasTableChanges(changes)) latest.current.onMerged(changes);
    return changes;
  }, [dispatch]);

  const { serverReachable, hasPersistedProject } = state.persistence;
  const isWaiting = isWaitingForProject(state.persistence);
  const canCheck = serverReachable === true && (hasPersistedProject || isWaiting) && !isPaused;
  const interval = isWaiting && !state.isEditor ? LOST_PROJECT_CHECK_INTERVAL_MS : SERVER_CHECK_INTERVAL_MS;
  useEffect(() => {
    if (!canCheck) return;
    let isStopped = false;
    let isRunning = false;
    const check = () => {
      if (isRunning || document.visibilityState !== "visible") return;
      isRunning = true;
      // Without an answer the next check follows anyway.
      pull(() => !isStopped).catch(() => {}).finally(() => { isRunning = false; });
    };
    const timer = window.setInterval(check, interval);
    document.addEventListener("visibilitychange", check);
    return () => {
      isStopped = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", check);
    };
  }, [canCheck, interval, pull]);

  return pull;
}
