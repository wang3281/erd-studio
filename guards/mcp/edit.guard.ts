import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expectSteadyGrowthOfAsync } from "../lib/growth";
import { compare, startMySQL, startPostgres, type Fact, type Judge } from "../lib/judges";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { createColumn, createDiagram, createEntity, createRelation, ErdServer, readClaim, readExport, spread, type AI, type Diagram } from "../product/mcp";
import type { Operation } from "./ledger";
import { Faults, makeStory, STARTS, tell, type StartName, type Story } from "./story";

let erd: ErdServer;
let ai: AI;
beforeAll(async () => {
  erd = await ErdServer.start();
  ai = await erd.connect();
});
afterAll(() => erd.stop());

/**
 * Law: after `edit_schema` the project is what the operations say by the description of the tool, and nothing
 * else. If one of them cannot be right, nothing is saved. The answer names what has changed.
 */
describe("edit_schema does what its description says", () => {
  it.each(Object.keys(STARTS) as StartName[])("%s", async (start) => {
    const faults = new Faults(async (story) => (await tell(erd, ai, story)).problems);
    const seen = { saved: 0, refused: 0, known: 0 };
    for (let seed = 1; seed <= 120; seed++) {
      const story = makeStory(seed, start, false);
      const { problems, saved, refused, ledger } = await tell(erd, ai, story);
      seen.saved += saved;
      seen.refused += refused;
      if (ledger) seen.known++;
      if (problems.length > 0) await faults.add(story, problems);
    }
    expectAtLeast(300, "calls that were saved", seen.saved);
    expectAtLeast(50, "calls that were refused", seen.refused);
    expectAtLeast(50, "stories that went to their end", seen.known);
    await expectOnlyKnown(`edit-${start.replaceAll(" ", "-")}`, faults.list());
  });
});

/** Law: a database creates from the export the tables, columns and keys that the account of the operations has. */
describe.each(["postgresql", "mysql"] as const)("%s creates what the operations say", (dialect) => {
  describe.skipIf(dialect === "mysql" && !process.env.GUARDS_MYSQL_URL && !process.env.CI)("from the export", () => {
    let judge: Judge;
    beforeAll(async () => { judge = dialect === "mysql" ? await startMySQL(process.env.GUARDS_MYSQL_URL!) : await startPostgres(); });
    afterAll(() => judge?.stop());

    it("stories", async () => {
      const run = async (story: Story): Promise<string[] | null> => {
        const { project, ledger } = await tell(erd, ai, story);
        if (!ledger?.isForDatabases() || ledger.tables.length === 0) return null;
        const openKeys = ledger.listOpenKeys().map((name) => `primary key ${name} (`);
        const read = async (sql: string): Promise<Fact[]> => (await judge.describe(sql)).map(({ fact, detail }) => {
          const start = openKeys.find((key) => fact.startsWith(key));
          // A comment in SQL is one line. Which white space it has, the guards in export/ look at.
          return { detail, fact: start ? start + fact.slice(start.length, -1).split(", ").sort().join(", ") : fact.replace(/\s+/g, " ") };
        });
        const { text } = readExport(await ai.call("export_schema", { project, format: dialect }));
        const expected = await read(ledger.writeSQL(dialect));
        return compare(expected, await read(text).catch((error: Error) => [{ fact: `REFUSED: ${error.message}`, detail: "" }])).map((line) => `${dialect}: ${line}`);
      };
      const faults = new Faults(async (story) => await run(story) ?? []);
      let count = 0;
      for (const start of ["an empty project", "a project of other people"] as const) {
        for (let seed = 1; seed <= 30; seed++) {
          const story = makeStory(1_000 + seed, start, true);
          const problems = await run(story);
          if (problems) count++;
          if (problems?.length) await faults.add(story, problems);
        }
      }
      expectAtLeast(40, "projects in a database", count);
      await expectOnlyKnown(`edit-${dialect}`, faults.list());
    });
  });
});

const range = <T>(length: number, get: (index: number) => T): T[] => Array.from({ length }, (_, index) => get(index));
/** Tables in a row, `keys` relations from each to those before it. */
function makeLarge(name: string, tables: number, keys = 1): Diagram {
  const made = range(tables, (index) => createEntity({
    name: `table_${index}`, columns: [createColumn({ name: "id", type: "integer", isPrimaryKey: true, nullable: false }), ...range(keys, (key) => createColumn({ name: `ref_${key}`, type: "integer", isForeignKey: true }))],
  }));
  const relations = made.flatMap((child, index) => range(keys, (key) => {
    const parent = made[Math.floor(index / (key + 2))];
    return createRelation({ sourceEntityId: child.id, sourceColumnId: child.columns[key + 1].id, targetEntityId: parent.id, targetColumnId: parent.columns[0].id, cardinality: "N:1" });
  }));
  return spread(createDiagram(name, made, relations));
}

/** What a call can have many of, up to what the tool and the app take. The size doubles from `smallest` on and must end there. */
const MANY: Record<string, { smallest: number; largest: number; make: (size: number) => { diagram: Diagram; operations: Operation[] } }> = {
  "tables in the project": { smallest: 125, largest: 2_000, make: (size) => ({ diagram: makeLarge("many", size), operations: [{ op: "add_column", table: "table_0", column: "more", type: "date" }] }) },
  "relations that go with a table": { smallest: 500, largest: 8_000, make: (size) => ({ diagram: makeLarge("many", Math.ceil(size / 5), 5), operations: [{ op: "delete_table", table: "table_0" }] }) },
  "operations": { smallest: 50, largest: 200, make: (size) => ({ diagram: makeLarge("many", 500), operations: range(size, (index) => ({ op: "update_column", table: `table_${index}`, column: "id", comment: `number ${index}` })) }) },
  "relations that are added": { smallest: 50, largest: 200, make: (size) => ({ diagram: makeLarge("many", 500), operations: range(size, (index) => ({ op: "add_relation", table: `table_${index}`, column: "id", to_table: `table_${index + 250}` })) }) },
  "new tables": { smallest: 50, largest: 200, make: (size) => ({ diagram: makeLarge("many", 1), operations: range(size, (index) => ({ op: "add_table", table: `new_${index}`, columns: [{ name: "id", type: "integer" }] })) }) },
  "new tables beside many others": { smallest: 50, largest: 200, make: (size) => ({ diagram: makeLarge("many", 500), operations: range(size, (index) => ({ op: "add_table", table: `new_${index}`, columns: [{ name: "id", type: "integer" }] })) }) },
  "columns of a new table": { smallest: 125, largest: 500, make: (size) => ({ diagram: makeLarge("many", 1), operations: [{ op: "add_table", table: "wide", columns: range(size, (index) => ({ name: `column_${index}`, type: "integer", comment: "One of many" })) }] }) },
};

/** Law: a call takes time in proportion to the project and to what it changes. */
describe("The time of edit_schema grows with the work", () => {
  it.each(Object.entries(MANY))("many %s", async (what, { smallest, largest, make }) => {
    await expectSteadyGrowthOfAsync(what, make, async ({ diagram, operations }) => {
      erd.write(diagram);
      const reply = await ai.call("edit_schema", { project: diagram.name, operations });
      expect(readClaim(reply), reply.text).toBe("saved");
    }, largest, smallest);
  });
});
