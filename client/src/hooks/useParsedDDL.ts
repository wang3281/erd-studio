import { useEffect, useMemo, useRef, useState } from "react";
import { previewDDL, type DDLPreview } from "../core/parser/preview";

/**
 * From this many characters on, a text goes neither into the text field nor
 * through the parser on the page. A browser needs up to a second per megabyte
 * to lay out a text field, and the page can do nothing else meanwhile.
 */
export const LARGE_DDL_LENGTH = 200_000;

/**
 * Parses a short text right away, and a large one in a worker so that the page
 * stays usable. While that runs, `preview` is the one of a large text before it.
 */
export function useParsedDDL(ddl: string, delayMs: number): { preview: DDLPreview | null; isParsing: boolean } {
  const worker = useRef<Worker | null>(null);
  const [isWorkerBusy, setIsWorkerBusy] = useState(false);
  const [hasWorker, setHasWorker] = useState(typeof Worker !== "undefined");
  const [parsed, setParsed] = useState<{ ddl: string; preview: DDLPreview } | null>(null);
  const hasText = ddl.trim() !== "";
  const usesWorker = hasWorker && hasText && ddl.length >= LARGE_DDL_LENGTH;
  const isParsing = usesWorker && parsed?.ddl !== ddl;

  const parsedOnPage = useMemo(
    () => (hasText && !usesWorker ? previewDDL(ddl) : null),
    [ddl, hasText, usesWorker],
  );

  // One text at a time, and then the newest one. A browser can let a worker run on
  // for two seconds after terminate(), so a new worker for each change would pile up.
  useEffect(() => {
    if (!isParsing || isWorkerBusy) return;
    const timer = window.setTimeout(() => {
      // An old browser or a content security policy can refuse the worker, at once or with an event.
      try {
        worker.current ??= new Worker(new URL("../core/parser/parse.worker.ts", import.meta.url), { type: "module" });
      } catch {
        setHasWorker(false);
        return;
      }
      worker.current.onerror = () => setHasWorker(false);
      worker.current.onmessage = (event: MessageEvent<DDLPreview>) => {
        setIsWorkerBusy(false);
        setParsed({ ddl, preview: event.data });
      };
      worker.current.postMessage(ddl);
      setIsWorkerBusy(true);
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [ddl, delayMs, isParsing, isWorkerBusy]);

  // Lets go of the worker and of megabytes as soon as the large text is gone.
  useEffect(() => {
    if (!usesWorker) return;
    return () => {
      worker.current?.terminate();
      worker.current = null;
      setIsWorkerBusy(false);
      setParsed(null);
    };
  }, [usesWorker]);

  return { preview: usesWorker ? (parsed?.preview ?? null) : parsedOnPage, isParsing };
}
