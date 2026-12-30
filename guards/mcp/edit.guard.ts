import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expectSteadyGrowthOfAsync } from "../lib/growth";
import { compare, startMySQL, startPostgres, type Fact, type Judge } from "../lib/judges";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { createColumn, createDiagram, createEntity, createRelation, ErdServer, readChanges, readClaim, readExport, spread, type AI, type Diagram, type Reply } from "../product/mcp";
import type { Operation } from "./ledger";
import { checkChanges, Faults, makeStory, STARTS, tell, type StartName, type Story } from "./story";

let erd: ErdServer;
let ai: AI;
beforeAll(async () => {
  erd = await ErdServer.start();
  ai = await erd.connect();
});
afterAll(async () => {
  await ai.close();
  await erd.stop();
});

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
    beforeAll(async () => { judge = dialect === "mysql" ? await startMySQL(process.env.GUARDS_MYSQL_URL) : await startPostgres(); });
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

/** Law: an answer that has no room for all names says how many more there are, and that is so too. */
it("an answer about more than fits into it counts the rest", async () => {
  const most = 200;
  const name = "long lists";
  const long = (index: number) => `a_table_with_a_long_name_${index}`;
  const add = range(most, (index): Operation => ({ op: "add_table", table: long(index), columns: [{ name: "id", type: "integer", primary_key: true }, { name: "ref", type: "integer" }] }));
  const relate = range(most, (index): Operation => ({ op: "add_relation", table: long(index), column: "ref", to_table: long((index * 7 + 1) % most) }));
  const comment = range(most, (index): Operation => ({ op: "update_table", table: long(index), comment: "Changed" }));
  const drop = range(most, (index): Operation => ({ op: "delete_table", table: long(index) }));
  const calls: Operation[][] = [
    add, relate, comment, range(most, (index) => ({ op: "delete_column", table: long(index), column: "ref" })), range(most, (index) => ({ op: "add_column", table: long(index), column: "ref", type: "integer" })), relate,
    [...drop.slice(0, 100), ...range(100, (index): Operation => ({ op: "add_table", table: `another_${long(index)}` }))], drop.slice(100),
  ];
  await ai.call("create_project", { name });
  const problems = new Set<string>();
  let cut = 0;
  const check = async (reply: Reply, before: Diagram, operations?: Operation[]) => {
    expect(readClaim(reply)).toBe("saved");
    const { added, changed, deleted, lostRelations } = readChanges(reply);
    cut += [added, changed, deleted, lostRelations].filter(({ more }) => more > 0).length;
    for (const problem of checkChanges(reply, before, erd.read(name)!.diagram, operations)) problems.add(problem);
  };
  for (const operations of calls) {
    const { diagram } = erd.read(name)!;
    await check(await ai.call("edit_schema", { project: name, operations }), diagram, operations);
  }
  for (const _ of calls) {
    const { diagram } = erd.read(name)!;
    await check(await ai.call("undo_last_change", { project: name }), diagram);
  }
  expectAtLeast(16, "lists that were cut", cut);
  await expectOnlyKnown("edit-long-lists", [...problems].sort());
});

/**
 * Each new name is compared with all others, and each new table looks for a place among them. The tool takes so few in
 * one call that this costs less than a save. It is about half of the time, so only what is clearly quadratic counts.
 */
const NEARLY_QUADRATIC = 1.75;

/** What a call can have many of, up to what the tool and the app take. */
const MANY: Record<string, { largest: number; power?: number; make: (size: number) => { diagram: Diagram; operations: Operation[] } }> = {
  "tables in the project": { largest: 2_000, make: (size) => ({ diagram: makeLarge("many", size), operations: [{ op: "add_column", table: "table_0", column: "more", type: "date" }] }) },
  "relations that go with a table": { largest: 8_000, make: (size) => ({ diagram: makeLarge("many", Math.ceil(size / 5), 5), operations: [{ op: "delete_table", table: "table_0" }] }) },
  "operations": { largest: 200, make: (size) => ({ diagram: makeLarge("many", 500), operations: range(size, (index) => ({ op: "update_column", table: `table_${index}`, column: "id", comment: `number ${index}` })) }) },
  "relations that are added": { largest: 200, make: (size) => ({ diagram: makeLarge("many", 500), operations: range(size, (index) => ({ op: "add_relation", table: `table_${index}`, column: "id", to_table: `table_${index + 250}` })) }) },
  "new tables": { largest: 200, power: NEARLY_QUADRATIC, make: (size) => ({ diagram: makeLarge("many", 1), operations: range(size, (index) => ({ op: "add_table", table: `new_${index}`, columns: [{ name: "id", type: "integer" }] })) }) },
  "new tables beside many others": { largest: 200, make: (size) => ({ diagram: makeLarge("many", 500), operations: range(size, (index) => ({ op: "add_table", table: `new_${index}`, columns: [{ name: "id", type: "integer" }] })) }) },
  "columns of a new table": { largest: 500, power: NEARLY_QUADRATIC, make: (size) => ({ diagram: makeLarge("many", 1), operations: [{ op: "add_table", table: "wide", columns: range(size, (index) => ({ name: `column_${index}`, type: "integer", comment: "One of many" })) }] }) },
};

/** Law: a call takes time in proportion to the project and to what it changes. */
describe("The time of edit_schema grows with the work", () => {
  it.each(Object.entries(MANY))("many %s", async (what, { largest, power, make }) => {
    await expectSteadyGrowthOfAsync(what, make, async ({ diagram, operations }) => {
      const reply = await ai.call("edit_schema", { project: diagram.name, operations });
      if (readClaim(reply) !== "saved") throw new Error(reply.text);
    }, largest, largest / 4, ({ diagram }) => erd.write(diagram), power);
  });
});
