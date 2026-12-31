import { afterAll, beforeAll, describe, it } from "vitest";
import { drawTypedKeys, findAccepted, isSameValue, make, readEntries, toLines, type Entry, type Made } from "./columns";
import { findProblems } from "./facts";
import { DATABASE_LIMIT, startSQL, type Target } from "./targets";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import type { SQLDialect } from "../product/export";

/** Servers that allow zero dates are common, and MySQL 8 is not one of them at first. */
const LENIENT = "set session sql_mode = '';\n";

/** What happens to columns of `from` in the export for `to`, where it is not what it was before. */
function compareColumns(entries: Entry[], before: (Made | string)[], after: (Made | string)[], isSame: boolean): { entry: Entry; outcome: string }[] {
  return entries.flatMap((entry, index) => {
    const [a, b] = [before[index], after[index]];
    if (typeof b === "string") return [{ entry, outcome: b }];
    if (typeof a === "string") return [];
    if (isSame) {
      if (a.detail === b.detail && isSameValue(a.value, b.value)) return [];
      const [before, now] = [a, b].map(({ detail }) => detail.replace(/ default [^]*/, ""));
      const what = before !== now ? `becomes ${now}` : b.detail.includes(" default ") ? `gives ${b.value} and not ${a.value}` : "is left out";
      return [{ entry, outcome: `${what}${b.isTold ? ", and the app says so" : ""}` }];
    }
    if (b.isTold) return [];
    if (a.detail.includes(" on update ")) return [{ entry, outcome: "forgets what an update of the row does, without a word" }]; // only MySQL has it
    return isSameValue(a.value, b.value) ? [] : [{ entry, outcome: `gives ${b.value} and not ${a.value}` }];
  });
}

describe.skipIf(!process.env.GUARDS_MYSQL_URL && !process.env.CI)("Columns keep their meaning", { timeout: DATABASE_LIMIT }, () => {
  const targets = {} as Record<SQLDialect, Target>;
  beforeAll(async () => { for (const dialect of ["postgresql", "mysql"] as const) targets[dialect] = await startSQL(dialect); });
  afterAll(async () => { for (const target of Object.values(targets)) await target.stop(); });

  /**
   * Law: a column that a database accepts comes back from the export for this database with
   * the same type and default. In the export for the other database a new row gets the same
   * value, or the app says what it left out. Both databases take every script.
   */
  it.each(["postgresql", "mysql"] as const)("of %s", async (dialect) => {
    const own = targets[dialect];
    const other = targets[dialect === "mysql" ? "postgresql" : "mysql"];
    const entries = readEntries(dialect);
    const accepted = await findAccepted(entries, own);
    expectAtLeast(1000, `columns that ${dialect} accepts`, accepted.length);
    const groups: [Entry[], string][] = [[accepted, ""]];
    if (dialect === "mysql") {
      const dates = entries.filter((entry) => /date|time/.test(entry.type) && entry.value !== undefined && !accepted.includes(entry));
      groups.push([await findAccepted(dates, own, LENIENT), LENIENT]);
    }
    const [same, crossed]: { entry: Entry; outcome: string }[][] = [[], []];
    for (const [columns, settings] of groups) {
      const before = await make(columns, own, { isExport: false, settings });
      same.push(...compareColumns(columns, before, await make(columns, own, { isExport: true, settings }), true));
      crossed.push(...compareColumns(columns, before, await make(columns, other, { isExport: true }), false));
    }
    await expectOnlyKnown(`columns-${dialect}`, toLines(same));
    await expectOnlyKnown(`columns-${dialect}-to-${other.format}`, toLines(crossed));
  });

  /** The law of `findProblems`, for diagrams that are about the types of keys. */
  it.each(["postgresql", "mysql"] as const)("as keys, from %s", async (dialect) => {
    const cells = await drawTypedKeys(dialect, targets[dialect]);
    expectAtLeast(150, "keys", cells.length);
    for (const target of Object.values(targets)) await expectOnlyKnown(`keys-${dialect}-to-${target.format}`, await findProblems(cells, target));
  });
});
