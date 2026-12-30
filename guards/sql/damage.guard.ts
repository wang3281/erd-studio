import { describe, it } from "vitest";
import { mapToEnd } from "../lib/ends";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { describeSchema, readSQL } from "../product/sql";
import { readCatalogue } from "./catalogue";
import { makeMistakes } from "./mistakes";
import { listBelow, without } from "./reading";
import { QUOTES } from "./texts";
import { readTokens } from "./tokens";

/** Somebody typed one of these too little: a bracket, a comma, the end of a statement, or a quote at either end. */
const DAMAGES: Record<string, (kind: string, text: string) => string | null> = {
  "(": (_, text) => (text === "(" ? "" : null),
  ")": (_, text) => (text === ")" ? "" : null),
  ",": (_, text) => (text === "," ? "" : null),
  ";": (_, text) => (text === ";" ? "" : null),
  "an opening quote": (kind, text) => (isQuoted(kind) ? text.slice(1) : null),
  "a closing quote": (kind, text) => (isQuoted(kind) ? text.slice(0, -1) : null),
};

const isQuoted = (kind: string) => kind === "string" || kind === "name";

interface Damaged {
  title: string;
  before: string;
  /** The damaged statement. */
  own: string;
  after: string;
}

/** The facts about tables that `own` does not name, in the order of the diagram. */
function listOthers(facts: string[], own: string): string {
  const named = new Set(own.toLowerCase().match(/[\p{L}\w]+/gu));
  return facts.filter((fact) => !named.has(/^(?:table|column|primary key|unique|foreign key|guess) ([\p{L}\w]+)/u.exec(fact)?.[1].toLowerCase() ?? "")).join("\n");
}

function read(sql: string) {
  const { schema, messages } = readSQL(sql);
  return { facts: describeSchema(schema).map(({ fact }) => fact), lines: messages.map(({ line }) => line) };
}

/** What the neighbours of a damaged statement are without it. */
const usual = new Map<string, ReturnType<typeof read>>();

function findFaults({ title, before, own, after }: Damaged): string[] {
  if (!usual.has(before + after)) usual.set(before + after, read(before + after));
  const neighbours = usual.get(before + after)!;
  const [first, last] = [before, before + own].map((text) => text.split("\n").length);
  // Without its last sign, a statement goes on in the next line.
  const ends = own.trimEnd().endsWith(";") ? last : last + 1;
  const { facts, lines: all } = read(before + own + after);
  const lines = without(all, neighbours.lines.filter((line) => line < first));
  const line = Math.min(...lines);
  return [
    ...(listOthers(facts, own) === listOthers(neighbours.facts, own) ? [] : [`${title} (takes other tables with it)`]),
    ...(lines.length === 0 || (line >= first && line <= ends) ? [] : [`${title} (the first message is about ${line < first ? "an earlier" : "a later"} statement)`]),
  ];
}

const listFaults = (damages: Map<string, Damaged[]>): string[] => [...damages].flatMap(([what, scripts]) => {
  const faults = [...new Set(mapToEnd(scripts, findFaults).flat())];
  return faults.length > 0 ? [[what, ...faults.map((fault) => `    ${fault.replace(/\s*\n\s*/g, " ")}`)].join("\n")] : [];
});

/** Law: a sign that is missing in one statement does no harm to the statements before and after it, and the first message is about that statement. */
describe("a damaged statement", () => {
  for (const dialect of ["postgresql", "mysql"] as const) {
    it(`of the catalogue for ${dialect}`, async () => {
      const damages = new Map<string, Damaged[]>(Object.keys(DAMAGES).map((what) => [`without ${what}`, []]));
      for (const { title, section, before, own, after } of readCatalogue(dialect)) {
        if (section === "script") continue;
        const tokens = readTokens(own, dialect);
        for (const [what, damage] of Object.entries(DAMAGES)) {
          for (const [at, { kind, text }] of tokens.entries()) {
            const changed = damage(kind, text);
            if (changed === null) continue;
            const damaged = tokens.map((token, index) => token.gap + (index === at ? changed : token.text)).join("");
            damages.get(`without ${what}`)!.push({ title, before, own: damaged, after });
          }
        }
      }
      expectAtLeast(3000, "damaged statements", [...damages.values()].flat().length);
      await expectOnlyKnown(`damage-${dialect}`, listFaults(damages));
    });

    /** Law: the other lines of the table do not suffer either as long as its brackets, commas and quotes are right, and no column appears out of nothing. */
    it(`within a line of ${dialect}`, async () => {
      const cases = readCatalogue(dialect).filter(({ section }) => section === "column" || section === "element");
      let count = 0;
      const found = cases.flatMap((entry) => {
        const columns = readColumns(entry.sql);
        // Without its first words, a line can well be a column.
        const mistakes = makeMistakes(entry, dialect, entry.section === "element" ? 2 : 1);
        count += mistakes.length;
        return mapToEnd(mistakes, ({ what, title, sql }) => {
          const differences = compareLists(columns, readColumns(sql));
          return differences.length > 0 ? [[what, `${title}: ${differences.join(" ")}`] as [string, string]] : [];
        }).flat();
      });
      expectAtLeast(1000, "mistakes", count);
      await expectOnlyKnown(`damage-lines-${dialect}`, listBelow(found));
    });

    // Where a missing quote was meant to be, only the strings of the next statements can tell.
    it(`before every kind of string for ${dialect}`, async () => {
      const quote = Object.values(QUOTES[dialect])[0];
      const strings = LATER_TEXTS.map((text) => ({ text, string: quote(text)! }));
      const damages = new Map(OPEN_STRINGS.map((open): [string, Damaged[]] => [open, Object.entries(LATER_PLACES).flatMap(([place, put]) => strings.map(({ text, string }) => ({
        title: `${place}: ${text.length > 30 ? `${JSON.stringify(text.slice(0, 10))}… (${text.length})` : JSON.stringify(text)}`,
        before: "create table before_it (id integer primary key, note varchar(20) default 'x');\n",
        own: open,
        after: `\ncreate table between (id integer);\n${put(string)}\ncreate table after_it (id integer, note varchar(20) default 'x, y');`,
      })))]));
      expectAtLeast(1000, "damaged statements", [...damages.values()].flat().length);
      await expectOnlyKnown(`damage-strings-${dialect}`, listFaults(damages));
    });
  }
});

const readColumns = (sql: string) => describeSchema(readSQL(sql).schema).flatMap(({ fact }) => /^column (\S+)/.exec(fact)?.[1] ?? []);
const compareLists = (before: string[], after: string[]) => [...without(before, after).map((name) => `-${name}`), ...without(after, before).map((name) => `+${name}`)];

/** A string without its end, as the last thing of a line or not. */
const OPEN_STRINGS = [
  "create table t (a varchar(20) default 'oops, b integer);",
  "create table t (\n  a varchar(20) default 'oops,\n  b integer\n);",
  "create table t (\n  a varchar(20) default 'oops\n  , b integer\n);",
  "create table t (a varchar(20), check (a <> 'oops));",
];

/** What the next string holds: each symbol at its start and end, and more text than anybody looks through. */
const LATER_TEXTS = ["", "x", "two words", ...[..."!\"#$%&()*+,-./:;<=>?@[]^_`{|}~ "].flatMap((symbol) => [symbol, `${symbol}x`, `x${symbol}`, `${symbol}${"word ".repeat(120)}x`]), "word ".repeat(120), "word, ".repeat(2000)];

/** The places of the next string, by the two manuals. */
const LATER_PLACES: Record<string, (string: string) => string> = {
  default: (string) => `create table later (id integer, c varchar(20) default ${string});`,
  "default not null": (string) => `create table later (\n  id integer,\n  c varchar(20) default ${string} not null\n);`,
  "check <>": (string) => `create table later (id integer, c varchar(20) check (c <> ${string}));`,
  "check in": (string) => `create table later (id integer, c varchar(20) check (c in (${string}, 'x')));`,
  "check between": (string) => `create table later (id integer, c varchar(20) check (c between ${string} and 'x'));`,
  "check like": (string) => `create table later (id integer, c varchar(20), check (c like ${string} or c is null));`,
  "case when": (string) => `create table later (id integer, c varchar(20) default (case when true then ${string} else 'x' end));`,
  insert: (string) => `create table later (id integer, c varchar(20));\ninsert into later values (1, ${string});`,
  "insert first": (string) => `create table later (c varchar(20), id integer);\ninsert into later values (${string}, 1), ('x', 2);`,
};
