import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expectSteadyGrowthOfAsync } from "../lib/growth";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { createRandom } from "../lib/random";
import { ErdServer, createColumn, createDiagram, createEntity, createRelation, readClaim, readsNothingToUndo, spread, type AI, type Diagram, type Person, type Reply } from "../product/mcp";
import { checkUndo, Examples, isWithoutFirst, listChanged, listTurnedKeys, pickEdit, show, toText, type Change, type Step } from "./others";
import type { Operation } from "./ledger";
import { STARTS as STARTS_BY_NAME, begin, checkChanges, checkEnds, checkKeys, makeStory, type StartName } from "./story";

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
/** So many changes can be taken back, and no more, as mcp/README.md says. */
const STEPS = 20;

const SCRIPTS = [
  "CREATE TABLE imported (id integer PRIMARY KEY, note varchar(50) UNIQUE);",
  "CREATE TABLE users (id integer PRIMARY KEY, email varchar(80) NOT NULL, since date);",
  'CREATE TABLE "Orders" (id integer PRIMARY KEY, user_id integer, total integer REFERENCES imported (id) ON DELETE CASCADE);\nCREATE TABLE imported (id integer PRIMARY KEY);',
  "ALTER TABLE users ADD COLUMN phone varchar(50); ALTER TABLE users DROP COLUMN email;",
  "CREATE TABLE users (id integer PRIMARY KEY); CREATE TABLE friends (a integer NOT NULL REFERENCES users (id), b integer NOT NULL REFERENCES users (id), PRIMARY KEY (b, a));",
  'CREATE TABLE "order lines" (order_id integer NOT NULL, place integer NOT NULL, note varchar(50), PRIMARY KEY (order_id, place));',
];
const send = (project: string, change: Change): Promise<Reply> =>
  (typeof change === "string" ? ai.call("import_sql", { project, sql: change }) : ai.call("edit_schema", { project, operations: change }));
const undo = (project: string): Promise<Reply> => ai.call("undo_last_change", { project });

/**
 * Law: as many undos as there were changes lead back to the project as it was, step by step and with
 * every place. One more changes nothing.
 */
it("an undo of each change leads back to the start", async () => {
  const seen = { restored: 0, more: 0, full: 0 };
  const run = async (start: StartName, steps: Step[]) => {
    const { name } = await begin(erd, ai, start);
    const done: { before: Diagram; change: Change }[] = [];
    for (const step of steps) {
      if (!("change" in step) || done.length === STEPS) continue;
      const before = erd.read(name)!;
      const reply = await send(name, step.change);
      const isStored = erd.read(name)!.version !== before.version;
      if (isStored) done.push({ before: before.diagram, change: step.change });
      if (isStored !== (readClaim(reply) === "saved")) return { problems: ["back: does not say truly whether it has saved"], undone: step.change, texts: [start, show(step.change)] };
    }
    const texts = [start, ...done.map(({ change }) => show(change))];
    let restored = 0;
    for (const { before, change } of done.toReversed()) {
      const last = erd.read(name)!.diagram;
      const reply = await undo(name);
      const now = erd.read(name)!.diagram;
      const problems = [
        ...toText(now) === toText(before) ? [] : ["back: the project is not as it was before the change"],
        ...readClaim(reply) === "saved" ? checkChanges(reply, last, now) : ["back: does not say that it took the change back"],
      ];
      if (problems.length > 0) return { problems, undone: change, texts };
      restored++;
    }
    const { version } = erd.read(name)!;
    const isAtEnd = readsNothingToUndo(await undo(name));
    const problems = [...isAtEnd ? [] : ["back: does not say that there is nothing more"], ...erd.read(name)!.version === version ? [] : ["back: goes on after the first change"]];
    return { problems, texts, restored, isAtEnd };
  };
  const examples = new Examples(run);
  for (const start of STARTS) {
    for (let seed = 1; seed <= 25; seed++) {
      const random = createRandom(seed);
      // Every fifth one is long enough to need all steps.
      const parts = Array.from({ length: seed % 5 === 0 ? 12 : 2 }, (_, part) => makeStory(2_000 + seed * 50 + part, start, false).calls);
      const steps = parts.flat().flatMap((operations): Change[] => (random.below(4) === 0 ? [operations, random.pick(SCRIPTS)] : [operations])).map((change): Step => ({ change }));
      const { problems, undone, restored = 0, isAtEnd } = await run(start, steps) as Awaited<ReturnType<typeof run>> & { undone?: Change; restored?: number; isAtEnd?: boolean };
      seen.restored += restored;
      if (restored === STEPS) seen.full++;
      if (isAtEnd) seen.more++;
      await examples.add(start, steps, problems, undone);
    }
  }
  expectAtLeast(400, "changes that were taken back", seen.restored);
  expectAtLeast(10, "stories with as many changes as can be taken back", seen.full);
  expectAtLeast(60, "undos after the first change, which had nothing to do", seen.more);
  await expectOnlyKnown("undo-back", examples.list());
});

/** Law: with more changes than it can take back, it takes back the last ones, says when it is at its end, and stops there. */
it("an undo of more changes than it remembers says where it ends", async () => {
  for (const extra of [1, 5]) {
    const { name } = await begin(erd, ai, "a project of other people");
    const versions = [toText(erd.read(name)!.diagram)];
    for (let count = 1; count <= STEPS + extra; count++) {
      expect(readClaim(await send(name, [{ op: "update_table", table: "users", comment: `Change ${count}` }]))).toBe("saved");
      versions.push(toText(erd.read(name)!.diagram));
    }
    let undone = 0;
    for (; undone <= STEPS + extra; undone++) {
      const { version } = erd.read(name)!;
      const reply = await undo(name);
      if (readsNothingToUndo(reply)) {
        expect(erd.read(name)!.version, "it has nothing to undo").toBe(version);
        break;
      }
      expect(readClaim(reply), `undo ${undone + 1}`).toBe("saved");
      expect(toText(erd.read(name)!.diagram), `after undo ${undone + 1}`).toBe(versions.at(-2 - undone));
    }
    expect(undone, "changes that were taken back").toBe(STEPS);
    expect(toText(erd.read(name)!.diagram), "where it ends").toBe(versions.at(-1 - undone));
    expect(readsNothingToUndo(await undo(name)), "and it stays there").toBe(true);
  }
});

/**
 * Law: an undo takes back what my change did, and nothing that somebody has changed since: no value, no table,
 * column or relation that was added or deleted, and nothing that a new relation joins.
 */
it("an undo leaves alone what others have changed since", async () => {
  const seen = { restored: 0, apart: 0, together: 0, myKeys: 0, theirKeys: 0 };
  const run = async (start: StartName, steps: Step[], count = { ...seen }) => {
    const { name } = await begin(erd, ai, start);
    const texts: string[] = [start];
    const done: { before: Diagram; after: Diagram; change: Change }[] = [];
    let near: ReadonlySet<string> = new Set();
    for (const step of steps) {
      const before = erd.read(name)!;
      if ("change" in step) {
        await send(name, step.change);
        const after = erd.read(name)!;
        if (after.version === before.version) continue;
        done.push({ before: before.diagram, after: after.diagram, change: step.change });
        near = listChanged(before.diagram, after.diagram);
        texts.push(`the AI: ${show(step.change)}`);
      } else {
        const edit = pickEdit(createRandom(step.seed), before.diagram, near, String(texts.length));
        if (!edit) continue;
        await person.edit(name, edit.edit);
        // What a person draws is right, so what is wrong after an undo comes from the undo.
        const { diagram } = erd.read(name)!;
        const wrong = [...checkEnds(diagram), ...checkKeys(diagram)];
        if (wrong.length > 0) throw new Error(`The guard itself makes a wrong project: ${wrong.join()}`);
        texts.push(`a person ${edit.text}`);
      }
    }
    for (const { before, after, change } of done.toReversed()) {
      const current = erd.read(name)!.diagram;
      const reply = await undo(name);
      const result = erd.read(name)!.diagram;
      const [mine, theirs] = [listChanged(before, after), listChanged(after, current)];
      if (theirs.size > 0) count[[...theirs].some((id) => mine.has(id)) ? "together" : "apart"]++;
      if (listTurnedKeys(before, after).length > 0) count.myKeys++;
      if (listTurnedKeys(after, current).length > 0) count.theirKeys++;
      const problems = [...checkUndo(before, after, current, result), ...checkEnds(result), ...checkKeys(result), ...checkChanges(reply, current, result)];
      if (problems.length > 0) return { problems, undone: change, texts };
      if (readClaim(reply) === "saved") count.restored++;
    }
    return { problems: [], texts };
  };
  const examples = new Examples(run);
  for (const start of STARTS) {
    for (let seed = 1; seed <= 200; seed++) {
      const random = createRandom(seed);
      const calls = makeStory(4_000 + seed, start, false).calls.slice(0, 1 + random.below(3)).map((operations) => (random.below(2) === 0 ? operations.slice(0, 1) : operations));
      const steps = calls.flatMap((operations): Change[] => (random.below(4) === 0 ? [operations, random.pick(SCRIPTS)] : [operations]))
        .flatMap((change): Step[] => [{ change }, ...Array.from({ length: random.below(3) }, () => ({ seed: random.below(1e9) }))]);
      const { problems, undone } = await run(start, steps, seen);
      await examples.add(start, steps, problems, undone);
    }
  }
  expectAtLeast(300, "changes that were taken back", seen.restored);
  expectAtLeast(50, "undos after somebody has changed something else", seen.apart);
  expectAtLeast(50, "undos after somebody has changed the same thing", seen.together);
  expectAtLeast(5, "undos of another order of a key", seen.myKeys);
  expectAtLeast(20, "undos after somebody has given a key another order", seen.theirKeys);
  await expectOnlyKnown("undo-others", examples.list());
});

/** Law: columns that somebody has added since stay where they were put, wherever my change has moved, added or deleted one. */
it("an undo leaves the new columns of others at their place", async () => {
  const createOne = (name: string) => createColumn({ name, type: "integer" });
  const changes: Operation[] = [
    ...[["a", "b"], ["a", "c"], ["b", ""], ["b", "c"], ["c", ""], ["c", "a"]].map(([column, after]) => ({ op: "update_column", table: "keys", column, after })),
    ...["", "a", "b", "c"].map((after) => ({ op: "add_column", table: "keys", column: "d", type: "integer", after })),
    ...["a", "b", "c"].map((column) => ({ op: "delete_column", table: "keys", column })),
  ];
  let count = 0;
  for (const change of changes) {
    const name = `places ${change.op} ${change.column} ${change.after === "" ? "first" : change.after ?? "gone"}`;
    const start = createDiagram(name, [createEntity({ name: "keys", columns: ["a", "b", "c"].map(createOne) })]);
    const length = change.op === "add_column" ? 4 : change.op === "delete_column" ? 2 : 3;
    for (let x = 0; x <= length; x++) {
      for (let y = -1; y <= length + 1; y++) {
        erd.write(start);
        const before = erd.read(name)!.diagram;
        expect(readClaim(await send(name, [change])), name).toBe("saved");
        const after = erd.read(name)!.diagram;
        const withX = after.entities[0].columns.toSpliced(x, 0, createOne("x"));
        const columns = y < 0 ? withX : withX.toSpliced(y, 0, createOne("y"));
        await person.edit(name, (now) => ({ ...now, entities: now.entities.map((table) => ({ ...table, columns })) }));
        const current = erd.read(name)!.diagram;
        expect(current.entities[0].columns.map(({ id }) => id), `${name}: what somebody has added is stored`).toEqual(columns.map(({ id }) => id));
        const reply = await undo(name);
        const result = erd.read(name)!.diagram;
        const [shown, there] = [result, current].map(({ entities }) => entities[0].columns.map((column) => column.name).join(""));
        expect([...checkUndo(before, after, current, result), ...checkChanges(reply, current, result)], `${name}: ${there} to ${shown}`).toEqual([]);
        count++;
      }
    }
  }
  expectAtLeast(300, "undos after somebody has added columns", count);
});

/** Law: a suggestion is no answer to what somebody has drawn, so it does not stand in the way of a relation that comes back. */
it("an undo brings a relation back where there is a suggestion now", async () => {
  for (const source of ["inferred", "ai"] as const) {
    for (const isTurned of [false, true]) {
      const { name } = await begin(erd, ai, "a project of other people");
      const before = erd.read(name)!.diagram;
      expect(readClaim(await send(name, [{ op: "delete_relation", table: "Orders", column: "user_id", to_table: "users" }]))).toBe("saved");
      const after = erd.read(name)!.diagram;
      const gone = before.relations.find(({ id }) => !after.relations.some((relation) => relation.id === id))!;
      const [from, to] = [[gone.sourceEntityId, gone.sourceColumnId], [gone.targetEntityId, gone.targetColumnId]][isTurned ? "toReversed" : "slice"]();
      const suggestion = createRelation({ sourceEntityId: from[0], sourceColumnId: from[1], targetEntityId: to[0], targetColumnId: to[1], cardinality: "N:1", source });
      await person.edit(name, (now) => ({ ...now, relations: [...now.relations, suggestion] }));
      const current = erd.read(name)!.diagram;
      const reply = await undo(name);
      const result = erd.read(name)!.diagram;
      const label = `${source}${isTurned ? ", the other way round" : ""}: ${reply.text}`;
      expect(listChanged(after, current).size, label).toBe(1);
      expect([...checkUndo(before, after, current, result), ...checkEnds(result), ...checkChanges(reply, current, result)], label).toEqual([]);
    }
  }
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
  await expectOnlyKnown("undo-new-project", found.sort());
});

/** Law: what goes wrong on the way does not change what "the last change" is. An undo takes that back, or nothing. */
it("an undo takes back the last change, also when its answer was lost", async () => {
  const pairs: [first: Change, last: Change][] = [
    [[{ op: "update_table", table: "users", comment: "The first change" }], [{ op: "update_table", table: "Orders", comment: "The last change" }]],
    [[{ op: "add_column", table: "users", column: "first", type: "date" }], SCRIPTS[0]],
    [SCRIPTS[0], [{ op: "delete_table", table: "order lines" }]],
  ];
  const found = new Map<string, string[]>();
  const add = (law: string, first: Change, last: Change, trouble: string) => {
    const key = `${law}\n    ${show(first)}\n    ${show(last)}`;
    found.set(key, [...found.get(key) ?? [], trouble]);
  };
  for (const trouble of ["cut off", "cut short"] as const) {
    for (const [first, last] of pairs) {
      const { name } = await begin(erd, ai, "a project of other people");
      const states = [erd.read(name)!.diagram];
      expect(readClaim(await send(name, first))).toBe("saved");
      states.push(erd.read(name)!.diagram);
      ai.network = { after: ({ isSave }) => (isSave ? trouble : undefined) };
      const lost = await send(name, last);
      ai.network = {};
      states.push(erd.read(name)!.diagram);
      expect(new Set(states.map(toText)).size, "both changes are stored").toBe(3);
      expect(readClaim(lost), lost.text).toBe("unknown");
      const reply = await undo(name);
      const now = erd.read(name)!.diagram;
      const [atStart, afterFirst, afterLast] = states;
      const isNow = (state: Diagram) => toText(state) === toText(now);
      const isSaved = readClaim(reply) === "saved";
      if (isNow(afterFirst) && isSaved) continue;
      if (isNow(afterLast)) {
        // It has done nothing, which is right if it says so.
        if (isSaved) add("undo: says that it took something back, and did not", first, last, trouble);
        continue;
      }
      add(`undo: ${isWithoutFirst(atStart, afterFirst, afterLast, now) ? "takes back an earlier change than the last one, whose answer was lost" : "changes something else than the last change did, whose answer was lost"}`, first, last, trouble);
    }
  }
  await expectOnlyKnown("undo-lost-answer", [...found].map(([text, troubles]) => `${text}\n    The answer was ${troubles.join(" or ")}`).sort());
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

/**
 * Law: also when others save after an answer was lost, an undo takes back the last change that is there, or nothing if
 * it says so. An undo that is sent again takes back no second change, and what the others did stays.
 */
it("an undo after a lost answer takes back one change at most, whatever others have saved since", async () => {
  const seen = { saved: 0, notSaved: 0 };
  const add = (column: string): Change => [{ op: "add_column", table: "users", column, type: "date" }];
  for (const lost of ["change", "undo"] as const) {
    for (const trouble of ["before", "after"] as const) {
      for (let others = 0; others <= 3; others++) {
        const { name } = await begin(erd, ai, "a project of other people");
        const find = (table: string) => erd.read(name)!.diagram.entities.find((own) => own.name === table)!;
        const readMine = () => find("users").columns.map((column) => column.name).filter((column) => column === "first" || column === "last");
        expect(readClaim(await send(name, add("first")))).toBe("saved");
        if (lost === "undo") expect(readClaim(await send(name, add("last")))).toBe("saved");
        ai.network = { [trouble]: ({ isSave }: { isSave: boolean }) => (isSave ? "cut off" : undefined) };
        expect(readClaim(await (lost === "undo" ? undo(name) : send(name, add("last"))))).toBe("unknown");
        ai.network = {};
        const said = Array.from({ length: others }, (_, index) => `Said ${index}`).at(-1) ?? find("Orders").comment;
        for (let index = 0; index < others; index++) {
          await person.edit(name, (now) => ({ ...now, entities: now.entities.map((table) => (table.name === "Orders" ? { ...table, comment: `Said ${index}` } : table)) }));
        }
        const label = `the ${lost} was lost ${trouble} the save, and others have saved ${others} times`;
        const before = { mine: readMine(), text: toText(erd.read(name)!.diagram) };
        const reply = await undo(name);
        if (readClaim(reply) === "saved") {
          seen.saved++;
          expect(readMine(), label).toEqual(before.mine.slice(0, -1));
          if (lost === "undo") expect(readMine(), label).toEqual(["first"]);
        } else {
          seen.notSaved++;
          expect(readClaim(reply), label).toBe("not saved");
          expect(toText(erd.read(name)!.diagram), label).toBe(before.text);
        }
        expect(find("Orders").comment, label).toBe(said);
        // It can be known if nobody else has saved.
        if (others === 0 && !(lost === "undo" && trouble === "after")) expect(readClaim(reply), label).toBe("saved");
      }
    }
  }
  expectAtLeast(5, "undos that took a change back", seen.saved);
  expectAtLeast(4, "undos that could not know what to take back", seen.notSaved);
});

/** Law: an undo is about all that was sent before it. What of that arrives only afterwards changes nothing any more. */
it("a save that arrives after the next undo is refused", async () => {
  const add = (column: string): Change => [{ op: "add_column", table: "users", column, type: "date" }];
  let count = 0;
  for (const earlier of [0, 1, 2]) {
    for (const lost of ["change", "undo"] as const) {
      if (lost === "undo" && earlier === 0) continue;
      const { name } = await begin(erd, ai, "a project of other people");
      for (let index = 0; index < earlier; index++) expect(readClaim(await send(name, add(`more ${index}`)))).toBe("saved");
      ai.network = { before: ({ isSave }) => (isSave ? "late" : undefined) };
      expect(readClaim(await (lost === "undo" ? undo(name) : send(name, add("late"))))).toBe("unknown");
      ai.network = {};
      await undo(name);
      const { diagram, version } = erd.read(name)!;
      const label = `a late ${lost} after ${earlier} changes`;
      expect(await ai.deliverLate(), label).toEqual([409]);
      expect(erd.read(name), label).toEqual({ diagram, version });
      expect(diagram.entities.flatMap(({ columns }) => columns).filter((column) => /^(?:more \d|late)$/.test(column.name)), label).toHaveLength(Math.max(0, earlier - 1));
      count++;
    }
  }
  expectAtLeast(5, "saves that arrived late", count);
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
  const KEYS = 4;
  const makeLarge = (name: string, size: number) => {
    const tables = Array.from({ length: size / KEYS }, (_, index) => createEntity({
      name: `table_${index}`, columns: [createColumn({ name: "id", type: "integer", isPrimaryKey: true, nullable: false }), ...Array.from({ length: KEYS }, (_key, key) => createColumn({ name: `key_${key}`, type: "integer", isForeignKey: true }))],
    }));
    const relations = tables.flatMap((table, at) => table.columns.slice(1).map((column, index) => {
      const parent = tables[(at + index + 1) % tables.length];
      return createRelation({ sourceEntityId: table.id, sourceColumnId: column.id, targetEntityId: parent.id, targetColumnId: parent.columns[0].id, cardinality: "N:1", source: "manual" });
    }));
    return spread(createDiagram(name, tables, relations));
  };
  const change = (name: string) => send(name, [{ op: "update_table", table: "table_0", comment: "Changed" }]);
  const undoOne = async ({ name }: Diagram) => { if (readClaim(await undo(name)) !== "saved") throw new Error("The undo did nothing"); };

  it("grows with the project", () => expectSteadyGrowthOfAsync("relations", (size) => makeLarge(`undo ${size}`, size), undoOne, 8_000, 2_000, async (diagram) => {
    erd.write(diagram);
    await change(diagram.name);
  }));

  it("grows with what others have drawn since", () => expectSteadyGrowthOfAsync("relations", (size) => makeLarge(`undo beside ${size}`, size), undoOne, 8_000, 2_000, async (diagram) => {
    erd.write({ ...diagram, relations: [] });
    await change(diagram.name);
    erd.write({ ...erd.read(diagram.name)!.diagram, relations: diagram.relations });
  }));
});
