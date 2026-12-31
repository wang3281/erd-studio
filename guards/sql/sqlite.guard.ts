import { readFileSync } from "node:fs";
import { describe, it } from "vitest";
import { compare } from "../lib/judges";
import { mapToEnd } from "../lib/ends";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { describeInSQLite } from "../lib/sqlite";
import { describeSchema, readSQL } from "../product/sql";
import { findWrong, findWrongTypes, listPlaces, NEUTRAL, PLACES } from "./names";
import { foldOrder, report } from "./reading";

const BEFORE = "create table parent (id integer primary key, code text);\ncreate table t2 (id integer primary key);\n";
const AFTER = "\n;\ncreate table after_it (id integer primary key, note text default 'x, y');";

/** SQLite does not tell upper from lower case in names, keeps types as they are written, and needs none. */
function readFacts(facts: ReturnType<typeof describeInSQLite>, untyped: Set<string>) {
  return facts.filter(({ fact }) => !fact.startsWith("guess")).map(({ fact, detail }) => {
    const type = detail.toLowerCase().replace(/ ?default [^]*$/, " default").replace(/\s*([(,)])\s*/g, "$1").trim();
    return { fact: fact.toLowerCase(), detail: untyped.has(fact.toLowerCase()) ? type.replace(/^(?!default)\S+ ?/, "") : type };
  });
}

/** Every word that means something to SQLite, by its manual. */
const KEYWORDS = `abort action add after all alter always analyze and as asc attach autoincrement before begin between by cascade case cast check collate column
  commit conflict constraint create cross current current_date current_time current_timestamp database default deferrable deferred delete desc detach distinct do
  drop each else end escape except exclude exclusive exists explain fail filter first following for foreign from full generated glob group groups having if ignore
  immediate in index indexed initially inner insert instead intersect into is isnull join key last left like limit match materialized natural no not nothing notnull
  null nulls of offset on or order others outer over partition plan pragma preceding primary query raise range recursive references regexp reindex release rename
  replace restrict returning right rollback row rows savepoint select set table temp temporary then ties to transaction trigger unbounded union unique update using
  vacuum values view virtual when where window with without`.split(/\s+/);

describe("scripts of SQLite", () => {
  /** Law: the import finds the tables, columns and keys that a real SQLite makes of the script. */
  it("are read like SQLite reads them", async () => {
    const text = readFileSync(new URL("manual/sqlite.txt", import.meta.url), "utf8");
    const scripts = text.slice(text.indexOf("\n") + 1).trim().split("\n\n");
    expectAtLeast(50, "scripts", scripts.length);
    await expectOnlyKnown("sqlite", mapToEnd(scripts, (script) => {
      const sql = BEFORE + script + AFTER;
      const facts = describeInSQLite(sql);
      const untyped = new Set(facts.filter(({ detail }) => /^(?: default|$)/.test(detail)).map(({ fact }) => fact.toLowerCase()));
      const { schema, messages, isBlocked } = readSQL(sql);
      const differences = foldOrder(compare(readFacts(facts, new Set()), readFacts(describeSchema(schema), untyped)));
      return report(script, [
        ...(isBlocked ? ["the import is blocked"] : []),
        ...(differences.length > 0 && messages.length === 0 ? ["not a word about this:"] : []),
        ...differences,
      ]);
    }).flat());
  });

  /** Law: a word that SQLite takes as a name at some place is a name there. */
  it("can have words of SQL as names", async () => {
    const findNames = (put: (name: string) => string) => {
      const plain = ask(put(NEUTRAL), NEUTRAL);
      return plain === undefined ? [] : KEYWORDS.filter((word) => ask(put(word), word) === plain);
    };
    const places = Object.entries(PLACES).map(([place, put]) => ({ place, put, names: findNames(put) }));
    expectAtLeast(1000, "scripts with a name", places.flatMap(({ names }) => names).length);
    await expectOnlyKnown("sqlite-names", [
      ...listPlaces(places.map(({ place, put, names }) => [place, findWrong(put, names.map((name) => ({ name, written: name })))])),
      ...findWrongTypes(findNames(PLACES["the first column"])),
    ]);
  });
});

/** What SQLite makes of the script, with a plain word for the name, or nothing if it refuses the script. */
function ask(script: string, name: string): string | undefined {
  try {
    const facts = describeInSQLite(`create table t2 (id integer primary key);\n${script}`);
    return facts.map(({ fact, detail }) => `${fact} : ${detail}`.replaceAll(new RegExp(`\\b${name}\\b`, "g"), NEUTRAL)).sort().join("\n");
  } catch {
    return undefined;
  }
}
