import { normalizeSingleLineText } from "../../client/src/core/generator/ddl";

/**
 * Names and comments of a project come from anywhere. In an answer they must not
 * look like a line of their own, or hold characters that a person cannot see.
 */
export function oneLine(text: string): string {
  return normalizeSingleLineText(text).replace(/\p{DI}/gu, "").trim();
}

/** The first of `items`, each on one line, as far as they are shorter than `maxLength` together, but at least one. */
export function takeUpTo(items: readonly string[], maxLength: number): string[] {
  let length = 0;
  const lines = items.map(oneLine);
  const count = lines.findIndex((line) => (length += line.length + 2) > maxLength);
  return count === -1 ? lines : lines.slice(0, Math.max(1, count));
}

export function listUpTo(items: readonly string[], maxLength = 2_000, separator = ", "): string {
  const shown = takeUpTo(items, maxLength);
  const rest = items.length - shown.length;
  return [...shown, ...(rest > 0 ? [`and ${rest} more`] : [])].join(separator);
}

export function countOf(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}
