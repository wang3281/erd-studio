import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

export class DosTimeoutError extends Error {
  constructor(message, timeoutMs) {
    super(message);
    this.name = "DosTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

if (!isMainThread && parentPort) {
  (async () => {
    try {
      const { installTsHooks } = await import("./ts-loader.mjs");
      installTsHooks();

      let domCleanup = null;
      if (workerData.mockDom) {
        const { installMockCanvasEnv } = await import("./dom-mock.mjs");
        domCleanup = installMockCanvasEnv();
      }

      try {
        const modUrl = pathToFileURL(workerData.modulePath).href;
        const mod = await import(modUrl);
        const fn = mod[workerData.exportName];
        if (typeof fn !== "function") {
          throw new Error(`Export "${workerData.exportName}" is not a function in ${workerData.modulePath}`);
        }
        const t0 = performance.now();
        const result = await fn(...(workerData.args ?? []));
        const elapsedMs = performance.now() - t0;
        parentPort.postMessage({ ok: true, result, elapsedMs });
      } finally {
        domCleanup?.restore();
      }
    } catch (error) {
      parentPort.postMessage({
        ok: false,
        error: {
          name: error?.name ?? "Error",
          message: error?.message ?? String(error),
          stack: error?.stack ?? "",
        },
      });
    }
  })();
}

/**
 * Executes an exported function from a TS/JS module inside an isolated Worker
 * thread with a hard wall-clock kill timeout so synchronous infinite loops or
 * exponential DoS algorithms fail cleanly instead of hanging the test runner.
 */
export function runInBoundedWorker({
  modulePath,
  exportName,
  args = [],
  hardTimeoutMs = 2_000,
  mockDom = false,
}) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(fileURLToPath(import.meta.url), {
      workerData: { modulePath, exportName, args, mockDom },
    });

    let settled = false;
    const timer = setTimeout(async () => {
      if (settled) return;
      settled = true;
      try {
        await worker.terminate();
      } catch {
        // ignore termination races
      }
      reject(
        new DosTimeoutError(
          `DoS hard timeout exceeded (${hardTimeoutMs}ms) calling ${exportName}() in ${modulePath}`,
          hardTimeoutMs,
        ),
      );
    }, hardTimeoutMs);
    timer.unref?.();

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };

    worker.once("message", (msg) => {
      worker.terminate().catch(() => {});
      if (msg?.ok) {
        finish(resolve, { result: msg.result, elapsedMs: msg.elapsedMs });
      } else {
        const err = new Error(msg?.error?.message ?? "Worker execution failed");
        err.name = msg?.error?.name ?? "Error";
        if (msg?.error?.stack) err.stack = msg.error.stack;
        finish(reject, err);
      }
    });

    worker.once("error", (err) => {
      worker.terminate().catch(() => {});
      finish(reject, err);
    });

    worker.once("exit", (code) => {
      if (!settled) {
        finish(reject, new Error(`Worker exited unexpectedly with code ${code}`));
      }
    });
  });
}
