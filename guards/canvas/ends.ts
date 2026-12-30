import { runInThisContext } from "node:vm";

/** Far more than any use of this takes. Only a loop without an end gets there. */
const HANGS_MS = 30_000;

/**
 * Runs `work`, which must take well under a second, and stops it if it never
 * ends. No test runner can do that from outside, and one loop without an end
 * would hide what all other guards have found. `getStep` tells how far it was.
 */
export function untilEnd<T>(work: () => T, getStep = (): string => "This"): T {
  const slot = globalThis as { guardedWork?: () => T };
  slot.guardedWork = work;
  try {
    return runInThisContext("guardedWork()", { timeout: HANGS_MS }) as T;
  } catch (error) {
    if ((error as { code?: string }).code !== "ERR_SCRIPT_EXECUTION_TIMEOUT") throw error;
    throw new Error(`${getStep()}: never ends`);
  }
}
