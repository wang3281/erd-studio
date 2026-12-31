import { describe, it } from "vitest";
import type { SQLDialect } from "../product/sql";
import { NAMES, readCatalogue, type Case } from "./catalogue";
import { expectSameDiagrams, type Pair } from "./same";
import { readTokens, type Token } from "./tokens";

type Spelling = (tokens: Token[], dialect: SQLDialect, entry: Case) => Token[] | null;

/** What the manuals allow inside a comment, among it everything that means something elsewhere. */
const COMMENTS = ["a comment", "it's", "say \"hi", "a; b;", "(", "), b integer", "create table no (a integer);", "`", "$$", "--", "[", "*", "\\", "primary key, not null", ""];

const respell = (change: (text: string) => string): Spelling => (tokens, dialect) =>
  // The names of MySQL can differ in case only, so those in quotes have to change too.
  tokens.map((token) => (token.kind === "word" || (token.kind === "name" && dialect === "mysql") ? { ...token, text: change(token.text) } : token));

/** Changes what stands between two tokens. */
const space = (change: (gap: string, index: number, isAtSymbol: boolean) => string): Spelling => (tokens, dialect) =>
  tokens.map((token, index) => {
    const before = tokens[index - 1];
    // PostgreSQL makes one string of two if it finds a line break between them.
    if (!before || (before.kind === "string" && token.kind === "string")) return token;
    // MySQL knows some functions only if the bracket follows at once.
    if (dialect === "mysql" && before.kind === "word" && token.text === "(" && token.gap === "") return token;
    const gap = change(token.gap, index, [before, token].some(({ text }) => /^[(),;=]$/.test(text)));
    return { ...token, gap: before.kind === "comment" && !before.text.endsWith("*/") ? `\n${gap}` : gap };
  });

const comment = (write: (text: string) => string): Spelling => (tokens, dialect, entry) =>
  // A comment inside `/*! … */` would end it.
  tokens.some(({ text }) => text.startsWith("/*!")) ? null : space((_, index) => write(COMMENTS[index % COMMENTS.length]))(tokens, dialect, entry);

/** Each spelling means the same in every script. */
const SPELLINGS: Record<string, Spelling> = {
  "words in capitals": respell((text) => text.toUpperCase()),
  // MySQL tells upper from lower case in the names of tables.
  "every second word in capitals": (tokens, dialect) => tokens.map((token, index) => {
    const isWord = token.kind === "word" && !(dialect === "mysql" && NAMES.test(token.text));
    return isWord && index % 2 === 0 ? { ...token, text: token.text.toUpperCase() } : token;
  }),
  "a mark of the encoding at the start": (tokens) => tokens.map((token, index) => (index === 0 ? { ...token, text: `\ufeff${token.text}` } : token)),
  "Windows line breaks": (tokens) => tokens.map((token) => ({ ...token, gap: token.gap.replaceAll("\n", "\r\n"), text: token.text.replaceAll("\n", "\r\n") })),
  "a line for every word": space(() => "\n"),
  "a single line": space((gap) => (gap ? " " : "")),
  "no blanks around symbols": space((gap, _, isAtSymbol) => (isAtSymbol ? "" : gap)),
  "blanks and tabs around everything": space(() => " \t  "),
  "/**/ between all words": comment((text) => `/*${text}*/`),
  "-- after every word": comment((text) => ` -- ${text}\n`),
  "# after every word": (tokens, dialect, entry) => (dialect === "mysql" ? comment((text) => ` # ${text}\n`)(tokens, dialect, entry) : null),
  "names in quotes": (tokens, dialect) => {
    const quote = dialect === "mysql" ? "`" : "\"";
    return tokens.map((token) => (token.kind === "word" && NAMES.test(token.text) ? { ...token, text: quote + token.text + quote } : token));
  },
  "names without quotes": (tokens) => tokens.map((token) => (token.kind === "name" && NAMES.test(token.text.slice(1, -1)) ? { ...token, text: token.text.slice(1, -1) } : token)),
  "strings in the other form": (tokens, dialect, { lines: [first, last] }) =>
    tokens.map((token) => (token.kind === "string" && token.line >= first && token.line <= last ? { ...token, text: requote(token.text, dialect) } : token)),
};

/** `'x'` as `"x"` in MySQL and as `$$x$$` in PostgreSQL. */
function requote(text: string, dialect: SQLDialect): string {
  if (!text.startsWith("'")) return text;
  const inner = text.slice(1, -1);
  if (dialect === "postgresql") return inner.includes("$") ? text : `$$${inner.replaceAll("''", "'")}$$`;
  return `"${inner.replaceAll("''", "'").replaceAll("\"", "\"\"")}"`;
}

function toPair(way: string, spell: Spelling, entry: Case, tokens: Token[], dialect: SQLDialect): Pair[] {
  const { title, sql } = entry;
  const changed = spell(tokens, dialect, entry);
  if (!changed) return [];
  let line = 1;
  const lines = changed.map(({ gap, text }) => {
    const own = (line += gap.split("\n").length - 1);
    line += text.split("\n").length - 1;
    return own;
  });
  return [{
    way, title, sql,
    other: changed.map(({ gap, text }) => gap + text).join(""),
    isSameLine: (before, after) => tokens.some((token, index) => token.line === before && lines[index] === after),
  }];
}

describe("a script means the same in another spelling", { timeout: 600_000 }, () => {
  for (const dialect of ["postgresql", "mysql"] as const) {
    it.skipIf(dialect === "mysql" && !process.env.GUARDS_MYSQL_URL && !process.env.CI)(dialect, async () => {
      const cases = readCatalogue(dialect).map((entry) => ({ entry, tokens: readTokens(entry.sql, dialect) }));
      const pairs = Object.entries(SPELLINGS).flatMap(([way, spell]) => cases.flatMap(({ entry, tokens }) => toPair(way, spell, entry, tokens, dialect)));
      await expectSameDiagrams("spelling", dialect, pairs, 6000);
    });
  }
});
