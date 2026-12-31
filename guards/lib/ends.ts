import { Script } from "node:vm";

const LONGEST_MS = 60_000;
const AT_ONCE = 500;

/**
 * Law: work on a short input ends. A loop that never does would hold up the whole run without a word
 * about the reason, so this stops it and names the input. The time is a thousand times what the work needs.
 */
export function mapToEnd<T, Result>(inputs: T[], work: (input: T) => Result): Result[] {
  const results: Result[] = [];
  const box = { goOn: () => { for (const end = Math.min(results.length + AT_ONCE, inputs.length); results.length < end; ) results.push(work(inputs[results.length])); } };
  const script = new Script("goOn()");
  while (results.length < inputs.length) {
    try {
      script.runInNewContext(box, { timeout: LONGEST_MS });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ERR_SCRIPT_EXECUTION_TIMEOUT") throw error;
      throw new Error(`The work on this input does not end:\n${JSON.stringify(inputs[results.length], null, 1).replaceAll("\\n", "\n")}`);
    }
  }
  return results;
}
