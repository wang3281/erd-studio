import { describe, it } from "vitest";
import { expectSteadyGrowth } from "../lib/growth";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { countPreviewElements, mergeOnly, replaceWith, type Diagram } from "../product/merge";

const repeat = (count: number, line: (index: number) => string) => Array.from({ length: count }, (_, index) => line(index)).join("\n");

/** One statement of each kind that a migration has. `n` is new each time, `old` is a column that is there. */
const STATEMENTS: Record<string, (table: string, old: string, n: number) => string> = {
  "ADD COLUMN": (table, _, n) => `ALTER TABLE ${table} ADD COLUMN n${n} INT;`,
  "DROP COLUMN": (table, old) => `ALTER TABLE ${table} DROP COLUMN ${old};`,
  "MODIFY COLUMN": (table, old) => `ALTER TABLE ${table} MODIFY COLUMN ${old} BIGINT;`,
  "CHANGE COLUMN": (table, old, n) => `ALTER TABLE ${table} CHANGE COLUMN ${old} n${n} BIGINT;`,
  "RENAME COLUMN": (table, old, n) => `ALTER TABLE ${table} RENAME COLUMN ${old} TO n${n};`,
  "SET NOT NULL": (table, old) => `ALTER TABLE ${table} ALTER COLUMN ${old} SET NOT NULL;`,
  "SET DEFAULT": (table, old, n) => `ALTER TABLE ${table} ALTER COLUMN ${old} SET DEFAULT ${n};`,
  "COMMENT ON COLUMN": (table, old, n) => `COMMENT ON COLUMN ${table}.${old} IS '${n}';`,
  "ADD UNIQUE": (table, old) => `ALTER TABLE ${table} ADD UNIQUE (${old});`,
  "ADD PRIMARY KEY": (table, old) => `ALTER TABLE ${table} DROP CONSTRAINT ${table}_pkey, ADD PRIMARY KEY (${old});`,
  "ADD FOREIGN KEY": (table, old, n) => `ALTER TABLE ${table} ADD CONSTRAINT k${n} FOREIGN KEY (${old}) REFERENCES top (id);`,
  "DROP CONSTRAINT": (table, old) => `ALTER TABLE ${table} DROP CONSTRAINT ${table}_${old}_fkey;`,
};

/** The app accepts up to this many. */
const TABLES = 2_000;
const COLUMNS = 500;
/** A long migration. The file could be longer still. */
const LINES = 8_000;

const TOP = "CREATE TABLE top (id INT PRIMARY KEY);";
const create = (table: string, columns: number) =>
  `CREATE TABLE ${table} (id INT PRIMARY KEY, ${Array.from({ length: columns }, (_, index) => `c${index} INT${index === 0 ? " REFERENCES top (id)" : ""}`).join(", ")});`;

const wide = replaceWith(`${TOP}\n${create("t", COLUMNS - 1)}`).diagram;
const small = replaceWith(`${TOP}\n${create("t", 1)}`).diagram;
const many = new Map<number, Diagram>();
/** A diagram with `count` tables, each with a key. Kept, because it takes longer to make than to merge. */
const makeMany = (count: number): Diagram => {
  if (!many.has(count)) many.set(count, replaceWith(`${TOP}\n${repeat(count, (index) => create(`t${index}`, 3))}`).diagram);
  return many.get(count)!;
};

/** Law: the time of a merge grows with the SQL and with the diagram, and not with one times the other. */
describe("the time of a merge", () => {
  const merge = ({ before, sql }: { before: Diagram; sql: string }) => mergeOnly(before, sql);

  for (const [kind, write] of Object.entries(STATEMENTS)) {
    it(`grows steadily with ${kind} for one table`, () => {
      expectSteadyGrowth(kind, (size) => ({ before: wide, sql: repeat(size, (index) => write("t", `c${index % (COLUMNS - 1)}`, index)) }), merge, LINES, LINES / 4);
    });
    it(`grows steadily with ${kind} for a table each`, () => {
      expectSteadyGrowth(kind, (size) => ({ before: makeMany(size), sql: repeat(size, (index) => write(`t${index}`, `c${index % 3}`, index)) }), merge, TABLES, TABLES / 4);
    });
  }

  /** Not one statement again and again, but a whole script that gets longer. */
  const scripts: Record<string, { largest: number; make(size: number): { before: Diagram; sql: string } }> = {
    "all tables": {
      largest: TABLES,
      make: (size) => ({ before: makeMany(size), sql: `${TOP}\n${repeat(size, (index) => create(`t${index}`, 4))}` }),
    },
    "the columns of twenty tables": {
      largest: COLUMNS,
      make: (size) => ({ before: small, sql: `${TOP}\n${repeat(20, (index) => create(`t${index}`, size - 1))}` }),
    },
    "tables with one name in many schemas": {
      largest: TABLES,
      make: (size) => ({ before: small, sql: repeat(size, (index) => `CREATE TABLE s${index}.t (id INT PRIMARY KEY, x INT REFERENCES s${(index + 1) % size}.t (id));`) }),
    },
    "one table again and again": { largest: LINES, make: (size) => ({ before: small, sql: `${TOP}\n${repeat(size, () => create("t", 3))}` }) },
    "one name there and back": {
      largest: LINES,
      make: (size) => ({ before: small, sql: repeat(size, (index) => `ALTER TABLE t RENAME COLUMN ${index % 2 === 0 ? "c0 TO c1" : "c1 TO c0"};`) }),
    },
    "tables that are not there": { largest: LINES, make: (size) => ({ before: small, sql: repeat(size, (index) => `ALTER TABLE none${index} ADD COLUMN x INT;`) }) },
  };
  for (const [what, { make, largest }] of Object.entries(scripts)) {
    it(`grows steadily with ${what}`, () => expectSteadyGrowth(what, make, merge, largest, largest / 4));
  }
});

/**
 * Law: a browser needs long for a page with many thousand elements, so the
 * preview draws only a part of a long list. A row out of sight is there for the
 * browser's search, as one element with its text.
 */
it("the preview of a large merge stays small", async () => {
  const LISTS: Record<string, (size: number) => [before: Diagram, sql: string, lists?: number]> = {
    "new tables": (size) => [small, repeat(size, (index) => `CREATE TABLE n${index} (id INT PRIMARY KEY);`)],
    "changed tables": (size) => [makeMany(size), repeat(size, (index) => `ALTER TABLE t${index} ADD COLUMN more INT;`)],
    "tables that the SQL leaves out": (size) => [makeMany(size), TOP],
    "new relations": (size) => [makeMany(size), repeat(size, (index) => `ALTER TABLE t${index} ADD FOREIGN KEY (c1) REFERENCES top (id);`), 2],
    "changed relations": (size) => [makeMany(size), repeat(size, (index) => `ALTER TABLE t${index} DROP CONSTRAINT t${index}_c0_fkey, ADD FOREIGN KEY (c0) REFERENCES top (id) ON DELETE CASCADE;`)],
    "removed relations": (size) => [makeMany(size), repeat(size, (index) => `ALTER TABLE t${index} DROP COLUMN c0;`), 2],
  };
  const found: string[] = [];
  for (const [what, make] of Object.entries(LISTS)) {
    const sizes = [TABLES / 8, TABLES / 2];
    const [few, all] = sizes.map((size) => {
      const [before, sql] = make(size);
      return countPreviewElements(before, sql);
    });
    // A table that gets or loses a key is in the list of tables too.
    const [, , lists = 1] = make(1);
    expectAtLeast(sizes[1], `elements for ${what}`, all);
    if (all - few > (sizes[1] - sizes[0]) * lists * 1.4) found.push(`${what}: each row is drawn`);
  }
  await expectOnlyKnown("growth-preview", found);
});
