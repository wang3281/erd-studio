import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { createDiagram, mergeOnly, openJSON, readRelations, readTables, type Diagram } from "../product/merge";
import { hasBrowser, startPage, type PageUser } from "../product/merge-page";

/**
 * What the import dialog tells the user, in the browser. The other guards of
 * this folder look at what an import does. This one looks at whether the dialog
 * says that, and nobody has to know its words for it: where two imports differ
 * in something that matters, it must not say the same of both.
 */
const TABLES: Record<string, string> = {
  users: "CREATE TABLE users (id INT PRIMARY KEY, a INT);",
  orders: "CREATE TABLE orders (id INT PRIMARY KEY, a INT REFERENCES users (id));",
  // The columns with the same name are what the app guesses a relation from.
  items: "CREATE TABLE items (sku INT PRIMARY KEY, a INT REFERENCES orders (id));",
  stock: "CREATE TABLE stock (id INT PRIMARY KEY, sku INT);",
  lone: "CREATE TABLE lone (id INT PRIMARY KEY);",
};
const DATABASE = Object.values(TABLES).join("\n");

const describeRelations = (diagram: Diagram): string[] => {
  const name = ([table, column]: readonly [number, number]) => `${readTables(diagram)[table].name}.${readTables(diagram)[table].columns[column].name}`;
  return readRelations(diagram).map(({ source, target }) => `${name(source)} -> ${name(target)}`).sort();
};

// Without a browser it is skipped, but not where all guards have to run.
describe.skipIf(!hasBrowser && !process.env.CI)("the import dialog", () => {
  let page: PageUser;
  beforeAll(async () => {
    page = await startPage();
    await page.open();
  });
  afterAll(() => page?.stop());

  const read = async () => {
    const diagram = openJSON(await page.readJSON());
    expect(diagram, "The app opens the file that it has exported").not.toBeNull();
    return diagram!;
  };
  const start = async (sql = DATABASE) => {
    await page.importSQL(sql, "Replace");
    return read();
  };

  /** Law: SQL that is not used in full is not reported like SQL that is there already. */
  it("says that a part of the SQL is not used", async () => {
    const before = JSON.stringify(await start());
    const done = await page.importSQL(DATABASE, "Smart Merge");
    expectAtLeast(1, "words about SQL that changes nothing", done.text.length);
    const PARTS = [
      "ALTER TABLE missing ADD COLUMN x INT;",
      "ALTER TABLE users ALTER COLUMN missing SET NOT NULL;",
      "ALTER TABLE users ADD FOREIGN KEY (a) REFERENCES missing (id);",
      "ALTER TABLE users ADD FOREIGN KEY (a) REFERENCES orders (missing);",
      "ALTER TABLE users ADD PRIMARY KEY (missing);",
      "ALTER TABLE users DROP CONSTRAINT missing;",
      "COMMENT ON COLUMN users.missing IS 'x';",
      "ALTER TABLE users RENAME TO people;",
      "CREATE TABLE extra (LIKE missing);",
      "DROP TABLE lone;",
    ];
    const found: string[] = [];
    let count = 0;
    for (const part of PARTS) {
      await page.readJSON();
      const { text, skipped } = await page.importSQL(`${DATABASE}\n${part}`, "Smart Merge");
      const after = JSON.stringify(await read());
      if (after !== before || text === "") continue;
      count++;
      if (text === done.text && skipped === 0) found.push(`says nothing: ${part}`);
      else if (text === done.text) found.push(`lists the part and then says that all is there: ${part}`);
    }
    expectAtLeast(5, "parts", count);
    await expectOnlyKnown("dialog-skipped", found);
  });

  /** Law: the number of guessed relations is the number that the import makes. */
  it("counts the relations that it guesses", async () => {
    const found: string[] = [];
    for (const [state, sql] of Object.entries({ "an empty diagram": "", "a part of the tables": TABLES.items, "the same tables": DATABASE })) {
      for (const mode of ["Replace", "Smart Merge"] as const) {
        const before = sql ? await start(sql) : (await page.open(), createDiagram());
        const old = new Set(before.relations.map(({ id }) => id));
        const { guesses } = await page.importSQL(DATABASE, mode);
        if (await page.readSummary() !== null) await page.apply();
        const made = readRelations(await read()).filter(({ id, isGuess }) => isGuess && !old.has(id)).length;
        if (guesses !== made) found.push(`${mode} into ${state}: says ${guesses}, makes ${made}`);
      }
    }
    await expectOnlyKnown("dialog-guesses", found);
  });

  /** Laws: a table that the user ticks goes with the relations that the preview then lists, and the promise above the lists is another one when relations go. */
  it("says what goes with a table", async () => {
    const found: string[] = [];
    let count = 0;
    for (const table of Object.keys(TABLES)) {
      const before = await start();
      const { [table]: _, ...others } = TABLES;
      const rest = Object.values(others).join("\n").replaceAll(` REFERENCES ${table} (id)`, "");
      await page.importSQL(`${rest}\nCREATE TABLE extra (id INT PRIMARY KEY);`, "Smart Merge");
      const promise = await page.readSummary();
      const listed = new Set(await page.readRemoved());
      await page.tick(table);
      const [newPromise, all] = [await page.readSummary(), await page.readRemoved()];
      await page.apply();
      const after = await read();
      const left = describeRelations(after);
      const gone = describeRelations(before).filter((relation) => !left.includes(relation));
      count += gone.length;
      if (readTables(after).some(({ name }) => name === table)) found.push(`${table}: stays`);
      if (all.join() !== gone.join()) found.push(`${table}: lists ${all.join(", ") || "nothing"}, and ${gone.join(", ") || "nothing"} goes`);
      const goesNow = all.some((relation) => !listed.has(relation));
      if (goesNow === (promise === newPromise)) found.push(`${table}: promises ${goesNow ? "the same although relations go" : "something else although no relation goes"}`);
    }
    expectAtLeast(3, "relations that go", count);
    await expectOnlyKnown("dialog-deleted", found);
  });

  /** Law: what the dialog imports, the app can open again. */
  it("imports nothing that is too large", async () => {
    const wide = (count: number, first = 0) => Array.from({ length: count }, (_, index) => `c${first + index} INT`);
    const TOO_LARGE: Record<string, { before?: string; sql: string; mode: "Replace" | "Smart Merge" }> = {
      "a table with 501 columns, Replace": { sql: `CREATE TABLE t (${wide(501).join(", ")});`, mode: "Replace" },
      "a table with 501 columns, Smart Merge": { sql: `CREATE TABLE t (${wide(501).join(", ")});`, mode: "Smart Merge" },
      "one more column for a table with 500": { before: `CREATE TABLE t (${wide(500).join(", ")});`, sql: "ALTER TABLE t ADD COLUMN more INT;", mode: "Smart Merge" },
    };
    const found: string[] = [];
    for (const [what, { before, sql, mode }] of Object.entries(TOO_LARGE)) {
      await start(before);
      const { text } = await page.importSQL(sql, mode);
      const hasPreview = await page.readSummary() !== null;
      if (hasPreview) await page.apply();
      if (openJSON(await page.readJSON()) === null) found.push(`${what}: is imported, and then the app cannot open its own file`);
      else if (!hasPreview && text === "") found.push(`${what}: does nothing and says nothing`);
    }
    await expectOnlyKnown("dialog-too-large", found);
  });

  /**
   * Law: a long script is read beside the page, which can be used meanwhile. A
   * page that reads it itself, and lays it out in a text field, takes several
   * times as long as the reading does.
   */
  it("stays usable while it reads a long script", async () => {
    const rows = Array.from({ length: 40_000 }, (_, index) => `INSERT INTO users VALUES (${index}, 'some; text'), (${index}, 'and some more');`);
    const sql = `CREATE TABLE users (id INT, name TEXT);\n${rows.join("\n")}`;
    const start = process.cpuUsage();
    mergeOnly(createDiagram(), sql);
    const { user, system } = process.cpuUsage(start);
    expect(await page.openFile(sql) / ((user + system) / 1000), "the work of the page, compared to that of reading the script").toBeLessThan(2.5);
  });
});
