import { compare, inFull, startMySQL, startPostgres, type Judge } from "../lib/judges";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { describeSchema, exportSQL, readSQL, type SQLDialect } from "../product/sql";
import { foldOrder, listBelow } from "./reading";

/** Two scripts that mean the same. */
export interface Pair {
  /** What is different between the two, and the entry of the catalogue. */
  way: string;
  title: string;
  sql: string;
  other: string;
  /** Whether a message on `line` of `sql` may be on `otherLine` of `other`. Without it the messages are not compared. */
  isSameLine?: (line: number, otherLine: number) => boolean;
}

/** What the import makes of a script, in lines that do not depend on the spelling of types and expressions. */
function read(sql: string, dialect: SQLDialect) {
  const { schema, messages } = readSQL(sql);
  const facts = describeSchema(schema).map(({ fact, detail }) => {
    const text = fact.startsWith("column ") ? `${fact} : ${detail.toLowerCase().replace(/\s*([^\w'"])\s*/g, "$1")}` : inFull({ fact, detail });
    // Names in MySQL can differ in case only. The scripts here change all of them at once.
    return (dialect === "mysql" ? text.toLowerCase() : text).replaceAll("\r\n", "\n");
  });
  return { facts: facts.sort().join("\n"), lines: messages.map(({ line }) => line).sort((a, b) => a - b) };
}

/**
 * What is different in the diagram of `other`. Each database writes default values in its own way, so
 * only whether there is one counts. The type `any` stands for one that `other` does not name.
 */
export function compareDiagrams(sql: string, other: string): string[] {
  const [expected, actual] = [sql, other].map((text) => describeSchema(readSQL(text).schema).map(({ fact, detail }) => ({
    fact, detail: detail.toLowerCase().replace(/ default [^]*/, " default").replace(/\s*([(,])\s*|\s+(?=\))/g, "$1"),
  })));
  const words = new Set(other.toLowerCase().match(/\w+/g));
  return foldOrder(compare(expected, actual.map(({ fact, detail }) => {
    const [type] = detail.split(" ");
    return { fact, detail: expected.some((one) => one.fact === fact && one.detail.startsWith("any")) && !/\W/.test(type) && !words.has(type) ? detail.replace(type, "any") : detail };
  })));
}

/**
 * Law: two scripts that mean the same give the same diagram and as many messages.
 * If they do not, a database says whether they really mean the same.
 */
export async function expectSameDiagrams(name: string, dialect: SQLDialect, pairs: Pair[], atLeast: number): Promise<void> {
  expectAtLeast(atLeast, "pairs of scripts", pairs.length);
  const seen = new Map<string, ReturnType<typeof read>>();
  const suspects = pairs.flatMap((pair) => {
    const { sql, other, isSameLine } = pair;
    if (!seen.has(sql)) seen.set(sql, read(sql, dialect));
    const [usual, own] = [seen.get(sql)!, read(other, dialect)];
    const isSame = usual.facts === own.facts;
    const hasSameMessages = !isSameLine || (usual.lines.length === own.lines.length && usual.lines.every((line, index) => isSameLine(line, own.lines[index])));
    return isSame && hasSameMessages ? [] : [{ ...pair, isSame, hasSameMessages }];
  });
  const found: [string, string][] = [];
  const url = process.env.GUARDS_MYSQL_URL;
  const database = suspects.length > 0 && (dialect === "postgresql" || url) ? await (dialect === "mysql" ? startMySQL(url!) : startPostgres()) : undefined;
  const meanings = new Map<string, string | null>();
  const describeMeaning = async (script: string): Promise<string | null> => {
    if (!meanings.has(script)) meanings.set(script, await askForMeaning(database!, script));
    return meanings.get(script)!;
  };
  const meanTheSame = async (one: string, two: string) => {
    const meaning = await describeMeaning(one);
    return meaning !== null && meaning === await describeMeaning(two);
  };
  for (const { way, title, sql, other, isSame, hasSameMessages } of suspects) {
    if (database && !await meanTheSame(sql, other)) continue;
    // A diagram may keep a value as it was written, as long as the exports mean the same.
    if (database && hasSameMessages && await meanTheSame(exportSQL(readSQL(sql).schema, dialect), exportSQL(readSQL(other).schema, dialect))) continue;
    found.push([way, `${title.replace(/\s*\n\s*/g, " ")}${isSame ? " (messages)" : ""}`]);
  }
  await database?.stop();
  await expectOnlyKnown(`${name}-${dialect}`, listBelow(found));
}

/** What a database makes of a script, or null if it refuses it. */
async function askForMeaning(database: Judge, script: string): Promise<string | null> {
  // The tools of the databases take a mark of the encoding away before they send a script.
  const facts = await database.describe(script.replace(/^\ufeff/, "")).catch(() => null);
  return facts && facts.map(inFull).sort().join("\n").toLowerCase().replaceAll("\r\n", "\n");
}
