import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect } from "vitest";

/**
 * Compares what a guard found with `known/<name>.txt` beside it, the list of what the app
 * does not do perfectly today. A new line there is a new fault. A line that is
 * gone is a repair: run `npm run accept` and commit the shorter list.
 */
export async function expectOnlyKnown(name: string, found: string[]): Promise<void> {
  const file = join(dirname(expect.getState().testPath!), "known", `${name}.txt`);
  const text = `${found.join("\n\n")}\n`;
  try {
    await expect(text).toMatchFileSnapshot(file);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    // Not every report shows more of an error than its text.
    const changes = listChanges(readKnown(file), text).join("\n");
    error.message += `\n${changes}`;
    if (!error.stack?.includes(changes)) error.stack = `${error.message}\n${error.stack}`;
    throw error;
  }
}

/** A guard that looks at nothing passes for ever, so each one states how much it saw. */
export function expectAtLeast(count: number, what: string, seen: number): void {
  expect(seen, `This guard looked at ${seen} ${what}. It no longer sees what it guards.`).toBeGreaterThanOrEqual(count);
}

function readKnown(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

/** The lines that are only in one of the two lists, each after the first line of its part. */
function listChanges(known: string, found: string): string[] {
  const [before, after] = [known, found].map((text) => new Set(text.trimEnd().split("\n\n").flatMap((part) => {
    const [title, ...lines] = part.split("\n");
    return lines.length > 0 ? lines.map((line) => `${title.trim()} > ${line.trim()}`) : [title];
  })));
  const list = (what: string, lines: string[]) => (lines.length > 0 ? [`${what} (${lines.length}):`, ...lines.slice(0, 30).map((line) => `  ${line}`)] : []);
  return [...list("New", [...after].filter((line) => !before.has(line))), ...list("Gone", [...before].filter((line) => !after.has(line)))];
}
