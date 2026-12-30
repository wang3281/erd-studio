import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Judge } from "../lib/judges";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { readSQL, type SQLDialect } from "../product/sql";
import { frame, readCatalogue, type Case } from "./catalogue";
import { findWrongNames } from "./names";
import { describeAll, describeDump, describeExports, findDifferences, hasOneTable, judgeMessages, readUsual, report } from "./reading";

/** What can stand beside a column, by the two manuals. */
const OPTIONS: Record<SQLDialect, string[]> = {
  postgresql: [
    "null", "not null", "default 'x'", "default ('x')", "unique", "primary key", "check (c <> 'y')", "references parent (code) on delete cascade", "collate \"C\"",
    "constraint named not null", "constraint named unique", "constraint named check (c <> 'y')", "constraint named references parent (code)", "generated always as ('x') stored",
  ],
  mysql: [
    "null", "not null", "default 'x'", "default ('x')", "unique", "unique key", "primary key", "check (c <> 'y')", "references parent (code) on delete cascade", "collate utf8mb4_bin",
    "comment 'about c'", "constraint named check (c <> 'y')", "invisible", "column_format fixed", "generated always as ('x')",
  ],
};

/** A column in every role that a key can give it. */
const COLUMN_TABLES = `create table parent (id int primary key);
create table t (
  id int primary key,
  plain int,
  filled int default 5 not null,
  only_once int unique,
  parent_id int,
  parent_once int unique,
  foreign key (parent_id) references parent (id) on delete cascade,
  constraint to_parent foreign key (parent_once) references parent (id)
);
create table three (x int, y int, z int, primary key (x, y, z));
create table child (id int primary key, t_id int, foreign key (t_id) references t (id));
`;
const COLUMNS = ["t id", "t plain", "t filled", "t only_once", "t parent_id", "t parent_once", "three x", "three y", "three z", "child t_id"];

/** What an ALTER can do to a column that exists, by the two manuals. */
const CHANGES: Record<SQLDialect, ((column: string) => string)[]> = {
  postgresql: [
    (column) => `rename column ${column} to renamed`, (column) => `rename ${column} to "Renamed"`, (column) => `drop column ${column}`, (column) => `drop ${column} cascade`,
    (column) => `alter column ${column} type bigint`, (column) => `alter ${column} set data type smallint using 1`, (column) => `alter column ${column} set default 7`,
    (column) => `alter column ${column} drop default`, (column) => `alter column ${column} set not null`, (column) => `alter column ${column} drop not null`,
  ],
  mysql: [
    (column) => `rename column ${column} to renamed`, (column) => `change ${column} renamed int`, (column) => `change column ${column} renamed int not null default 7 comment 'x'`, (column) => `change ${column} ${column} int null`,
    (column) => `modify ${column} int`, (column) => `modify column ${column} int not null first`, (column) => `modify ${column} int default 7 comment 'x'`, (column) => `drop column ${column}`, (column) => `drop ${column}`,
    (column) => `alter column ${column} set default 7`, (column) => `alter ${column} drop default`,
  ],
};

/**
 * Law: a script and the export of its import create the same tables. What gets
 * lost, the dialog says beside the line that holds it, and it says nothing
 * about a script that was read in full.
 */
export function guardRoundTrip(dialect: SQLDialect, start: () => Promise<Judge>): void {
  describe(`${dialect} reads the export of an import like the original`, { timeout: 600_000 }, () => {
    let database: Judge;
    beforeAll(async () => { database = await start(); });
    afterAll(() => database?.stop());

    const catalogue = readCatalogue(dialect);
    for (const section of new Set(catalogue.map(({ section }) => section))) {
      it(section, async () => {
        const cases = catalogue.filter((entry) => entry.section === section);
        expectAtLeast(8, "scripts", cases.length);
        const usual = await readUsual(database, dialect, section);
        const originals = await describeAll(database, cases);
        const refused = cases.flatMap(({ title }, index) => (originals[index].refusal ? [`${title}: ${originals[index].refusal}`] : []));
        expect(refused, "The database refuses entries of the catalogue").toEqual([]);
        const imports = cases.map(({ sql }) => readSQL(sql));
        const exported = await describeExports(database, dialect, cases, imports);
        await expectOnlyKnown(`${dialect}-${section}`, cases.flatMap((entry, index) => {
          const differences = findDifferences(dialect, entry, originals[index], exported[index]);
          return report(entry.title, judgeMessages(entry, imports[index], differences, originals[index].rules, usual));
        }));
      });
    }

    /** Law: an option of a column is read whatever stands before and after it. */
    it("options", async () => {
      const pairs = OPTIONS[dialect].flatMap((one) => OPTIONS[dialect].filter((other) => other !== one).map((other) => `${one} ${other}`));
      const cases = pairs.map((pair, index) => frame(dialect, "column", `varchar(20) ${pair.replace("named", `named_${index}`)}`));
      const originals = await describeAll(database, cases);
      const exported = await describeExports(database, dialect, cases, cases.map(({ sql }) => readSQL(sql)));
      expectAtLeast(100, "pairs of options", originals.filter(({ refusal }) => !refusal).length);
      await expectOnlyKnown(`${dialect}-options`, cases.flatMap((entry, index) => {
        return originals[index].refusal ? [] : report(pairs[index], findDifferences(dialect, entry, originals[index], exported[index]));
      }));
    });

    /** Law: whatever an ALTER does to a column, the keys that the column belongs to stay what they are in the database. */
    it("columns", async () => {
      const cases = COLUMNS.flatMap((place) => CHANGES[dialect].map((change): Case => {
        const [table, column] = place.split(" ");
        const entry = frame(dialect, "statement", `alter table ${table} ${change(column)}`);
        return { ...entry, before: COLUMN_TABLES, after: "", sql: COLUMN_TABLES + entry.own };
      }));
      const originals = await describeAll(database, cases);
      const exported = await describeExports(database, dialect, cases, cases.map(({ sql }) => readSQL(sql)));
      expectAtLeast(60, "changes", originals.filter(({ refusal }) => !refusal).length);
      await expectOnlyKnown(`${dialect}-columns`, cases.flatMap((entry, index) => {
        return originals[index].refusal ? [] : report(entry.title, findDifferences(dialect, entry, originals[index], exported[index]));
      }));
    });

    /** Law: a key or rule with a name is found by that name, so a script can drop it again. */
    it("dropped", async () => {
      const cases = catalogue.flatMap((entry): Case[] => {
        const names = [...entry.own.matchAll(/\bconstraint (`[^`]+`|"[^"]+"|\w+)/gi)].map(([, name]) => name);
        if (!hasOneTable(entry) || names.length === 0) return [];
        const own = `${entry.own}\n${names.map((name) => `alter table t drop constraint ${name};`).join("\n")}`;
        return [{ ...entry, own, sql: entry.before + own + entry.after }];
      });
      const originals = await describeAll(database, cases);
      const exported = await describeExports(database, dialect, cases, cases.map(({ sql }) => readSQL(sql)));
      expectAtLeast(8, "scripts", originals.filter(({ refusal }) => !refusal).length);
      await expectOnlyKnown(`${dialect}-dropped`, cases.flatMap((entry, index) => {
        return originals[index].refusal ? [] : report(entry.title, findDifferences(dialect, entry, originals[index], exported[index]));
      }));
    });

    /** Law: what the database itself writes for a table is read like the script that created it. */
    it("dump", async () => {
      const cases = catalogue.filter(hasOneTable);
      const originals = await describeAll(database, cases);
      const direct = await describeExports(database, dialect, cases, cases.map(({ sql }) => readSQL(sql)));
      const dumped = await describeDump(database, dialect, cases);
      const known = cases.flatMap((entry, index) => {
        // Two entries that give one name to their keys do not fit into one dump.
        if (dumped[index].facts.length === 0 && !dumped[index].refusal) return [];
        const [own, others] = [dumped, direct].map((read) => findDifferences(dialect, entry, originals[index], read[index]));
        return own.join() === others.join() ? [] : report(entry.title, own.length > 0 ? own : ["is read better than the script itself"]);
      });
      expectAtLeast(200, "tables", dumped.filter(({ facts }) => facts.length > 0).length);
      await expectOnlyKnown(`${dialect}-dump`, known);
    });

    /** Law: each word that the database takes as a name works as a name everywhere, and so does everything in quotes. */
    it("names", async () => {
      const keywords = await database.keywords();
      expectAtLeast(400, "keywords", keywords.length);
      await expectOnlyKnown(`names-${dialect}`, findWrongNames(dialect, keywords));
    });
  });
}
