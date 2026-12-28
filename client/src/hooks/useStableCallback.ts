import { useCallback, useLayoutEffect, useRef } from "react";

/** A function that never changes and calls the latest `callback`, so that memoized rows are not drawn again for it. */
export function useStableCallback<Args extends unknown[]>(callback: (...args: Args) => void): (...args: Args) => void {
  const latest = useRef(callback);
  useLayoutEffect(() => {
    latest.current = callback;
  });
  return useCallback((...args: Args) => latest.current(...args), []);
}
