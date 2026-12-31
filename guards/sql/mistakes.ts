import type { SQLDialect } from "../product/sql";
import type { Case } from "./catalogue";
import { readTokens } from "./tokens";

/** What goes wrong with one word of a line. */
const MISTAKES: Record<string, (word: string) => string> = {
  "without a word": () => "",
  "with a word twice": (word) => `${word} ${word}`,
  "with a word too many": (word) => `oops ${word}`,
  "with a number for a word": () => "7",
  "with a calculation for a word": (word) => `${word} + 1`,
  "with a question mark for a word": () => "?",
};

export interface Mistake {
  what: string;
  /** The entry, and the words around the mistake. */
  title: string;
  sql: string;
}

/** The script of an entry with each mistake at each word of the entry, but its first ones. Its brackets, commas and quotes stay. */
export function makeMistakes({ title, before, own, after, lines: [first, last] }: Case, dialect: SQLDialect, firstWords: number): Mistake[] {
  const tokens = readTokens(before + own, dialect);
  const places = tokens.flatMap(({ kind, line }, index) => (line >= first && line <= last && (kind === "word" || kind === "name" || kind === "number") ? [index] : []));
  return Object.entries(MISTAKES).flatMap(([what, change]) => places.slice(firstWords).map((at) => ({
    what,
    title: `${title.replace(/\s*\n\s*/g, " ")} (at ${tokens.slice(at - 1, at + 2).map(({ text }) => text).join(" ")})`,
    sql: tokens.map(({ gap, text }, index) => gap + (index === at ? change(text) : text)).join("") + after,
  })));
}
