import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expectSteadyGrowthOfAsync } from "../lib/growth";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { createRandom } from "../lib/random";
import { ErdServer, createColumn, createDiagram, createEntity, createRelation, readClaim, readsNothingToUndo, spread, type AI, type Diagram, type Person, type Reply } from "../product/mcp";
import { STARTS as STARTS_BY_NAME, begin, checkChanges, checkEnds, makeStory, type StartName } from "./story";
import { checkUndo, listChanged, pickEdit, toText } from "./others";
import type { Operation } from "./ledger";

let erd: ErdServer;
let ai: AI;
let person: Person;
beforeAll(async () => {
  erd = await ErdServer.start();
  ai = await erd.connect();
  person = erd.openBrowser();
});
afterAll(() => erd.stop());

const STARTS = Object.keys(STARTS_BY_NAME) as StartName[];
/** So many changes at least can be taken back, as mcp/README.md says. */
const STEPS = 20;

/** A change of the AI: operations, or SQL that brings tables and columns in and takes some away. */
type Change = Operation[] | string;
const SCRIPTS = [
  "CREATE TABLE imported (id integer PRIMARY KEY, note varchar(50) UNIQUE);",
  "CREATE TABLE users (id integer PRIMARY KEY, email varchar(80) NOT NULL, since date);",
  'CREATE TABLE "Orders" (id integer PRIMARY KEY, user_id integer, total integer REFERENCES imported (id) ON DELETE CASCADE);\nCREATE TABLE imported (id integer PRIMARY KEY);',
  "ALTER TABLE users ADD COLUMN phone varchar(50); ALTER TABLE users DROP COLUMN email;",
  "CREATE TABLE users (id integer PRIMARY KEY); CREATE TABLE friends (a integer NOT NULL REFERENCES users (id), b integer NOT NULL REFERENCES users (id), PRIMARY KEY (b, a));",
];
const send = (project: string, change: Change): Promise<Reply> =>
  (typeof change === "string" ? ai.call("import_sql", { project, sql: change }) : ai.call("edit_schema", { project, operations: change }));
const undo = (project: string): Promise<Reply> => ai.call("undo_last_change", { project });
const show = (change: Change) => (typeof change === "string" ? change : change.map((operation) => JSON.stringify(operation)).join(", "));

/** The first example of each problem, as short as the numbers give it. */
class Examples {
  private readonly found = new Map<string, string>();
  add(problem: string, steps: string[]): void {
    const law = problem.replace(/, .*/s, "");
    const text = [problem, ...steps.map((step) => `    ${step}`)].join("\n");
    if ((this.found.get(law)?.length ?? Infinity) > text.length) this.found.set(law, text);
  }
  list = (): string[] => [...this.found.values()].sort();
}

/**
 * Law: as many undos as there were changes lead back to the project as it was, step by step and with
 * every place. One more changes nothing.
 */
it("an undo of each change leads back to the start", async () => {
  const examples = new Examples();
  const seen = { changes: 0, more: 0, full: 0 };
  for (const start of STARTS) {
    for (let seed = 1; seed <= 25; seed++) {
      const random = createRandom(seed);
      // Every fifth one is long enough to need all steps.
      const parts = Array.from({ length: seed % 5 === 0 ? 12 : 2 }, (_, part) => makeStory(2_000 + seed * 50 + part, start, false).calls);
      const changes = parts.flat().flatMap((operations): Change[] => (random.below(4) === 0 ? [operations, random.pick(SCRIPTS)] : [operations]));
      const { name } = await begin(erd, ai, start);
      const done: { before: Diagram; change: Change }[] = [];
      for (const change of changes) {
        const before = erd.read(name)!;
        const reply = await send(name, change);
        if (erd.read(name)!.version !== before.version) done.push({ before: before.diagram, change });
        else if (readClaim(reply) === "saved") throw new Error(`It saved nothing: ${reply.text}`);
        if (done.length === STEPS) break;
      }
      seen.changes += done.length;
      if (done.length === STEPS) seen.full++;
      const steps = done.map(({ change }) => show(change));
      for (const { before, change } of done.toReversed()) {
        const last = erd.read(name)!.diagram;
        const reply = await undo(name);
        const now = erd.read(name)!.diagram;
        const problems = [
          ...toText(now) === toText(before) ? [] : ["back: the project is not as it was before the change"],
          ...readClaim(reply) === "saved" ? checkChanges(reply, last, now) : ["back: does not say that it took the change back"],
        ];
        for (const problem of problems) examples.add(problem, [start, show(change)]);
        if (problems.length > 0) break;
      }
      const { version } = erd.read(name)!;
      const reply = await undo(name);
      if (readsNothingToUndo(reply)) seen.more++;
      if (erd.read(name)!.version !== version) examples.add("back: goes on after the first change", [start, ...steps]);
    }
  }
  expectAtLeast(400, "changes that were taken back", seen.changes);
  expectAtLeast(10, "stories with as many changes as can be taken back", seen.full);
  expectAtLeast(20, "undos too many", seen.more);
  await expectOnlyKnown("undo-back", examples.list());
});

/**
 * Law: an undo takes back what my change did, and nothing that somebody has changed since: no value, no table,
 * column or relation that was added or deleted, and nothing that a new relation joins.
 */
it("an undo leaves alone what others have changed since", async () => {
  const examples = new Examples();
  const seen = { undos: 0, apart: 0, together: 0 };
  for (const start of STARTS) {
    for (let seed = 1; seed <= 200; seed++) {
      const random = createRandom(seed);
      const { name } = await begin(erd, ai, start);
      const calls = makeStory(4_000 + seed, start, false).calls.slice(0, 1 + random.below(3)).map((operations) => (random.below(2) === 0 ? operations.slice(0, 1) : operations));
      const steps: string[] = [start];
      const done: { before: Diagram; after: Diagram }[] = [];
      let label = 0;
      for (const change of calls.flatMap((operations): Change[] => (random.below(5) === 0 ? [operations, random.pick(SCRIPTS)] : [operations]))) {
        const before = erd.read(name)!;
        await send(name, change);
        const after = erd.read(name)!;
        if (after.version === before.version) continue;
        done.push({ before: before.diagram, after: after.diagram });
        steps.push(`the AI: ${show(change)}`);
        for (let count = random.below(3); count > 0; count--) {
          const edit = pickEdit(random, erd.read(name)!.diagram, listChanged(before.diagram, after.diagram), String(++label));
          if (!edit) continue;
          await person.edit(name, edit.edit);
          steps.push(`a person ${edit.text}`);
        }
      }
      for (const { before, after } of done.toReversed()) {
        const current = erd.read(name)!.diagram;
        const reply = await undo(name);
        const result = erd.read(name)!.diagram;
        seen.undos++;
        const [mine, theirs] = [listChanged(before, after), listChanged(after, current)];
        if (theirs.size > 0) seen[[...theirs].some((id) => mine.has(id)) ? "together" : "apart"]++;
        const problems = [...checkUndo(before, after, current, result), ...checkEnds(result), ...checkChanges(reply, current, result)];
        for (const problem of problems) examples.add(problem, steps);
        if (problems.length > 0) break;
      }
    }
  }
  expectAtLeast(300, "undos", seen.undos);
  expectAtLeast(50, "undos after somebody has changed something else", seen.apart);
  expectAtLeast(50, "undos after somebody has changed the same thing", seen.together);
  await expectOnlyKnown("undo-others", examples.list());
});

/** Law: an undo is about the project that was changed. Another one that has got its name since stays as it is. */
it("an undo does not touch a new project with the old name", async () => {
  const changes: Change[] = [
    [{ op: "add_table", table: "more", columns: [{ name: "id", type: "integer" }] }], [{ op: "update_table", table: "users", comment: "Changed" }], [{ op: "delete_table", table: "users" }], [{ op: "add_column", table: "users", column: "more", type: "date" }],
    [{ op: "update_column", table: "users", column: "id", comment: "Changed" }], [{ op: "delete_column", table: "users", column: "id" }], [{ op: "delete_relation", table: "users", column: "boss id", to_table: "users" }], [{ op: "auto_layout" }], ...SCRIPTS,
  ];
  const found: string[] = [];
  let count = 0;
  for (const change of changes) {
    for (const how of ["", ", also after it was read", ", which the AI has created"]) {
      const { name, ledger } = await begin(erd, ai, "a project of other people");
      if (readClaim(await send(name, change)) !== "saved") continue;
      erd.remove(name);
      if (how.includes("created")) await ai.call("create_project", { name, sql: SCRIPTS[1] });
      else erd.write(ledger.draw(name));
      if (how.includes("read")) await ai.call("read_schema", { project: name });
      const { diagram } = erd.read(name)!;
      await undo(name);
      count++;
      if (toText(erd.read(name)!.diagram) !== toText(diagram)) found.push(`undo: changes a new project with the old name${how}\n    ${show(change)}`);
    }
  }
  expectAtLeast(30, "new projects", count);
  await expectOnlyKnown("undo-new-project", found);
});

/** Law: what goes wrong on the way does not change what "the last change" is. */
it("an undo takes back the last change, also when its answer was lost", async () => {
  const { name } = await begin(erd, ai, "a project of other people");
  await send(name, [{ op: "update_table", table: "users", comment: "The first change" }]);
  const { diagram } = erd.read(name)!;
  ai.network = { after: ({ isSave }) => (isSave ? "cut off" : undefined) };
  await send(name, [{ op: "update_table", table: "Orders", comment: "The last change" }]);
  ai.network = {};
  const reply = await undo(name);
  const isBack = toText(erd.read(name)!.diagram) === toText(diagram);
  await expectOnlyKnown("undo-lost-answer", isBack || readClaim(reply) !== "saved" ? [] : ["undo: takes back an earlier change than the last one, whose answer was lost"]);
});

it("an undo that did not arrive can be sent again", async () => {
  for (const trouble of ["before", "after"] as const) {
    const { name } = await begin(erd, ai, "a project of other people");
    const versions: string[] = [];
    for (const comment of ["one", "two"]) {
      versions.push(toText(erd.read(name)!.diagram));
      await send(name, [{ op: "update_table", table: "users", comment }]);
    }
    ai.network = { [trouble]: ({ isSave }: { isSave: boolean }) => (isSave ? "cut off" : undefined) };
    expect((await undo(name)).isError).toBe(true);
    ai.network = {};
    await undo(name);
    expect(toText(erd.read(name)!.diagram), `the last change is taken back once, cut off ${trouble} the save`).toBe(versions[1]);
    await undo(name);
    expect(toText(erd.read(name)!.diagram), "then the one before it").toBe(versions[0]);
  }
});

/** Law: each project has its own last change. */
it("an undo in one project leaves the other one alone", async () => {
  const names = [(await begin(erd, ai, "a project of other people")).name, (await begin(erd, ai, "a project of other people")).name];
  const [one, two] = names.map((name) => ({ name, first: toText(erd.read(name)!.diagram), last: "" }));
  for (const comment of ["one", "two"]) for (const { name } of [one, two]) await send(name, [{ op: "update_table", table: "users", comment }]);
  two.last = toText(erd.read(two.name)!.diagram);
  for (const _ of [1, 2]) await undo(one.name);
  expect(toText(erd.read(one.name)!.diagram)).toBe(one.first);
  expect(toText(erd.read(two.name)!.diagram)).toBe(two.last);
  expect(readsNothingToUndo(await undo(one.name))).toBe(true);
  for (const _ of [1, 2]) await undo(two.name);
  expect(toText(erd.read(two.name)!.diagram)).toBe(two.first);
});

describe("The time of an undo", () => {
  /** More changes than the comparison takes back, so that only the undo is measured. */
  const CHANGES = STEPS;
  const KEYS = 4;
  const makeChanged = async (name: string, size: number, isJoined: boolean) => {
    erd.remove(name);
    await ai.call("create_project", { name });
    const keys = Array.from({ length: KEYS }, (_, index) => `key_${index}`);
    const tables = Array.from({ length: size / KEYS }, (_, index) => createEntity({ name: `table_${index}`, columns: [createColumn({ name: "id", type: "integer", isPrimaryKey: true, nullable: false }), ...keys.map((key) => createColumn({ name: key, type: "integer", isForeignKey: isJoined }))] }));
    const relations = tables.flatMap((table, at) => table.columns.slice(1).map((column, index) => {
      const parent = tables[(at + index + 1) % tables.length];
      return createRelation({ sourceEntityId: table.id, sourceColumnId: column.id, targetEntityId: parent.id, targetColumnId: parent.columns[0].id, cardinality: "N:1", source: "manual" });
    }));
    erd.write({ ...erd.read(name)!.diagram, ...spread(createDiagram(name, tables, isJoined ? relations : [])) });
    for (let index = 0; index < CHANGES; index++) await send(name, [{ op: "update_table", table: `table_${index}`, comment: "Changed" }]);
    return relations;
  };
  const undoOne = async (name: string) => expect(readClaim(await undo(name))).toBe("saved");

  it("grows with the project", () => expectSteadyGrowthOfAsync("relations", async (size) => {
    await makeChanged(`undo ${size}`, size, true);
    return `undo ${size}`;
  }, undoOne, 8_000, 2_000));

  it("grows with what others have drawn since", () => expectSteadyGrowthOfAsync("relations", async (size) => {
    const name = `undo beside ${size}`;
    const relations = await makeChanged(name, size, false);
    await person.edit(name, (now) => ({ ...now, relations }));
    return name;
  }, undoOne, 8_000, 2_000));
});
