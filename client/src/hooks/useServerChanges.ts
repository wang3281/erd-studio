import { useCallback, useEffect, useLayoutEffect, useRef, type Dispatch } from "react";
import { flushSync } from "react-dom";
import { hasTableChanges, listTableChanges, type TableChanges } from "../core/merge/threeWay";
import { loadNewerProject } from "../core/storage/index";
import type { Action, AppState } from "../state/types";

/** How often an open project is compared with the one on the server. The answer is empty while they are the same. */
export const SERVER_CHECK_INTERVAL_MS = 5_000;

interface Options {
  state: AppState;
  dispatch: Dispatch<Action>;
  isPaused: boolean;
  onMerged: (changes: TableChanges) => void;
}

/**
 * Shows what an AI or a teammate saves in the open project, and merges it with
 * what is unsaved here. Returns a function that does so right away, for a save
 * that found a newer version. It resolves to null if there is none.
 */
export function useServerChanges({ state, dispatch, isPaused, onMerged }: Options): () => Promise<TableChanges | null> {
  const latest = useRef({ state, onMerged });
  useLayoutEffect(() => {
    latest.current = { state, onMerged };
  });
  const running = useRef<Promise<TableChanges | null> | null>(null);

  const pull = useCallback((): Promise<TableChanges | null> => {
    const run = async () => {
      const { schema: { name }, documentGeneration } = latest.current.state;
      const newer = await loadNewerProject(name);
      const before = latest.current.state.schema;
      if (!newer || before.name !== name) return null;
      // At once, because a save from now on replaces the version that was just read.
      flushSync(() => dispatch({ type: "MERGE_SERVER_SCHEMA", schema: newer, documentGeneration }));
      const after = latest.current.state.schema;
      // It may as well be the answer to a save from here that is still on its way.
      const changes = listTableChanges(before, after);
      if (hasTableChanges(changes)) latest.current.onMerged(changes);
      return changes;
    };
    running.current ??= run().finally(() => {
      running.current = null;
    });
    return running.current;
  }, [dispatch]);

  const { serverReachable, hasPersistedProject } = state.persistence;
  const canCheck = serverReachable === true && hasPersistedProject && !isPaused;
  useEffect(() => {
    if (!canCheck) return;
    const check = () => {
      // Without an answer the next check follows anyway.
      if (document.visibilityState === "visible") pull().catch(() => {});
    };
    const timer = window.setInterval(check, SERVER_CHECK_INTERVAL_MS);
    document.addEventListener("visibilitychange", check);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", check);
    };
  }, [canCheck, pull]);

  return pull;
}
