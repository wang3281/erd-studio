import type { SQLDialect } from "../product/sql";

/** SQL Server cannot run here, but what a string is can be read in its manual. */
export type TextDialect = SQLDialect | "sqlserver";
export type Write = (text: string) => string | null;

const SYMBOLS = [..."!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~"];

/** Those that start, end or part something in SQL, where two together often mean something else. */
const SIGNS = [..."'\"`$-/*#\\;,.:()[]{}@<>"];

/** What SQL and the tools around it read as something else, if it does not stand in a string or a comment. */
export const WORDS = [
  "create table no (a integer);", "); create table no (a integer);", "drop table t;", "alter table t add no integer;",
  "primary key", "not null", "unique", "foreign key (z) references before_it (id)", "Foreign key to before_it", "references before_it",
  "default 5", "go", "\ngo\n", "delimiter ;;", "\ndelimiter //\n", "-- migrate:down", "\n-- +goose Down\n", "copy t from stdin;", "\ncopy t from stdin;\n",
  "\\.", "\\c other", "use other;", "set search_path to other;", "begin", "end;", "/* open", "*/ closed", "$$", "$body$", "E'", "N'x'", "U&'x'", "/*!40000 x */",
];

const longText = (length: number) => "word ".repeat(length / 5);

/** Texts of every kind: each symbol at each place, pairs of symbols, line breaks, SQL, and every length. */
export const TEXTS: string[] = [...new Set([
  "", " ", "\n", "\t", "word", "two words", "0", "7 up", "two\nlines", "\nstarts", "ends\n", "three\n\nlines", "a\tb", "한국어 海", "😀", "é", "\u2028", "\u00a0",
  ...SYMBOLS.flatMap((symbol) => [symbol, `${symbol}word`, `${symbol} word`, `word${symbol}`, `word ${symbol}`, `a word${symbol} a word`, `two\nlines${symbol}`, `word${symbol}\n${symbol}word`]),
  ...SIGNS.flatMap((one) => SIGNS.map((two) => one + two)),
  ...WORDS,
  ...[500, 5000, 70_000].flatMap((length) => [longText(length), `${longText(length)}\n, ${longText(length)}`]),
])];

/** The ways to write a string by the manual of each database. Null for a text that a way cannot hold. */
export const QUOTES: Record<TextDialect, Record<string, Write>> = {
  postgresql: {
    "'…'": (text) => `'${text.replaceAll("'", "''")}'`,
    "E'…'": (text) => `E'${text.replace(/[\\']/g, "\\$&").replaceAll("\n", "\\n")}'`,
    "$$…$$": (text) => (text.includes("$") ? null : `$$${text}$$`),
  },
  mysql: {
    "'…'": (text) => `'${text.replaceAll("\\", "\\\\").replaceAll("'", "''")}'`,
    "'…' with backslashes": (text) => `'${text.replace(/[\\'"]/g, "\\$&").replaceAll("\n", "\\n")}'`,
    "\"…\"": (text) => `"${text.replaceAll("\\", "\\\\").replaceAll("\"", "\"\"")}"`,
  },
  sqlserver: {
    // A backslash at the end of a line takes the line break away.
    "'…'": (text) => (text.includes("\\\n") ? null : `'${text.replaceAll("'", "''")}'`),
    "N'…'": (text) => (text.includes("\\\n") ? null : `N'${text.replaceAll("'", "''")}'`),
  },
};

/** The ways to write a comment. */
export const COMMENTS: Record<TextDialect, Record<string, Write>> = (() => {
  // PostgreSQL has comments inside of comments, so those have to be closed too.
  const block = (text: string) => (/\*\/|\/\*|^!/.test(`${text}*`) || text.endsWith("/*") ? null : `/*${text}*/`);
  const toLineEnd = (open: string) => (text: string) => (text.includes("\n") ? null : `${open}${text}\n`);
  const postgresql = { "/* */": block, "--": toLineEnd("-- ") };
  return { postgresql, sqlserver: postgresql, mysql: { ...postgresql, "#": toLineEnd("# ") } };
})();
