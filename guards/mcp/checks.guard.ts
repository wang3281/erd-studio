import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { expectAtLeast } from "../lib/known";
import { createRandom } from "../lib/random";
import { createColumn, createDiagram, createEntity, createRelation, ErdServer, isArgumentError, keyOf, readChanges, readClaim, runMcpProgram, startMcpProgram, withKeyOrder, type AI, type Diagram, type Reply, type Table } from "../product/mcp";
import type { Operation } from "./ledger";
import { checkClaim, checkUndo, Examples, isWithoutFirst, type Step } from "./others";
import { checkChanges, checkKeys, drawPlain, makeStory, STARTS, type StartName } from "./story";

/** Law: what the guards of this folder share finds a wrong answer, and leaves nothing behind. */

const { fetch: realFetch } = globalThis;
let erd: ErdServer;
let ai: AI;
beforeAll(async () => {
  erd = await ErdServer.start();
  ai = await erd.connect();
});
afterAll(async () => {
  // It is the last server here, and one of its AIs does not even begin to close.
  const close = ai.close.bind(ai);
  ai.close = () => { void close(); throw new Error("It does not close"); };
  await expect(erd.stop()).rejects.toThrow("It does not close");
  expect(globalThis.fetch === realFetch, "fetch is the one of Node.js again").toBe(true);
});

it("finds a wrong name and a wrong count in an answer that is cut", async () => {
  const names = Array.from({ length: 200 }, (_, index) => `a_table_with_a_long_name_${index}`);
  await ai.call("create_project", { name: "cut" });
  const before = erd.read("cut")!.diagram;
  const operations = names.map((table): Operation => ({ op: "add_table", table }));
  const reply = await ai.call("edit_schema", { project: "cut", operations });
  const after = erd.read("cut")!.diagram;
  const check = (text: string) => checkChanges({ ...reply, text } satisfies Reply, before, after, operations);
  const more = Number(/and (\d+) more/.exec(reply.text)![1]);
  expect(more).toBeGreaterThan(10);
  expect(check(reply.text)).toEqual([]);
  expect(check(reply.text.replace(`and ${more} more`, `and ${more + 1} more`)).join()).toMatch(/counts other tables as new/);
  expect(check(reply.text.replace(names[3], "somebody_else")).join()).toMatch(/calls a table new that is not/);
  expect(check(reply.text.replace("New tables:", "Deleted tables:")).join()).toMatch(/calls a table deleted that is not/);
  expect(check(reply.text.replace(`${names[3]}, `, "")).join()).toMatch(/counts other tables as new/);
});

it("finds a relation that no list of an answer names, also when another list is cut", () => {
  const draw = (names: string, onDelete?: "CASCADE"): Diagram => {
    const tables = [...names].map((name) => ({ ...createEntity({ name, columns: [{ ...createColumn({ name: "id", type: "integer" }), id: "id" }] }), id: name }));
    return createDiagram("relations", tables, [{ ...createRelation({ sourceEntityId: "a", sourceColumnId: "id", targetEntityId: "b", targetColumnId: "id", cardinality: "N:1", source: "manual" }), id: "relation", onDelete }]);
  };
  const [before, after] = [draw("abe"), draw("abecd", "CASCADE")];
  const check = (text: string, now = after) => checkChanges({ tool: "edit_schema", isError: false, text: `Saved.\n${text}` }, before, now).join();
  expect(check("New tables: c, d\nChanged tables: a")).toBe("");
  expect(check("New tables: c, and 1 more\nChanged tables: a")).toBe("");
  expect(check("New tables: c, and 1 more")).toMatch(/names neither table of a relation/);
  expect(check("New tables: c, d\nChanged tables: e")).toMatch(/calls a table changed that is not/);
  // The list that is cut can hold one of its tables, unless others fill it.
  const more = { ...after, entities: after.entities.map((table) => (table.id === "e" ? { ...table, comment: "Changed" } : table)) };
  expect(check("New tables: c, d\nChanged tables: e, and 1 more", more)).toBe("");
  expect(check("New tables: c, d\nChanged tables: and 1 more", more)).toMatch(/names neither table of a relation/);
});

it("finds a list that is cut and has no room for all relations that are other ones now", () => {
  /** Tables with the names of `names`, those of `changed` with a comment, and a relation for each pair, those of `turned` with an action. */
  const draw = (names: string, pairs: string[], changed = "", turned: string[] = []): Diagram => createDiagram("relations",
    [...names].map((name) => ({ ...createEntity({ name, columns: [{ ...createColumn({ name: "id", type: "integer" }), id: "id" }] }), id: name, ...(changed.includes(name) ? { comment: "Changed" } : {}) })),
    pairs.map((pair) => ({ ...createRelation({ sourceEntityId: pair[0], sourceColumnId: "id", targetEntityId: pair[1], targetColumnId: "id", cardinality: "N:1", source: "manual" }), id: pair, onUpdate: turned.includes(pair) ? "CASCADE" : undefined })));
  const check = (pairs: string[], changed: string, text: string) => checkChanges({ tool: "edit_schema", isError: false, text: `Saved.\nChanged tables: ${text}` }, draw("abcdefg", pairs), draw("abcdefg", pairs, changed, pairs)).join();
  const apart = ["ab", "cd"];
  expect(check(apart, "e", "e, and 1 more")).toMatch(/has no room for the relations/);
  expect(check(apart, "e", "e, and 2 more")).toBe("");
  // A table that has changed itself and is not named takes a place, and its relations need no other one.
  expect(check(apart, "ef", "e, and 2 more")).toMatch(/has no room for the relations/);
  expect(check(apart, "ef", "e, and 3 more")).toBe("");
  expect(check(apart, "ea", "e, and 2 more")).toBe("");
  expect(check(apart, "ea", "e, and 1 more")).toMatch(/names neither table of a relation|has no room/);
  expect(check(apart, "e", "e, a, and 1 more")).toBe("");
  // Two that have changed themselves need two places, also if a third name makes the count right.
  expect(check(apart.slice(0, 1), "ef", "a, and 1 more")).toMatch(/counts other tables as changed/);
  expect(check(apart.slice(0, 1), "ef", "a, and 2 more")).toBe("");
  // One table can stand for all relations that it is an end of, but not for three that go round.
  expect(check(["ab", "ac", "da"], "e", "e, and 1 more")).toBe("");
  expect(check(["aa"], "e", "e, and 1 more")).toBe("");
  expect(check(["ab", "bc", "ca"], "e", "e, and 1 more")).toMatch(/has no room for the relations/);
  expect(check(["ab", "bc", "ca"], "e", "e, and 2 more")).toBe("");
});

it("does not take an answer that names a list twice", () => {
  const read = (text: string) => readChanges({ tool: "edit_schema", isError: false, text: `Saved.\n${text}` });
  expect(read("New tables: a\nChanged tables: b").added.names).toEqual(["a"]);
  expect(() => read("New tables: a\nNew tables: b")).toThrow(/does not understand/);
});

it("tells wrong arguments from other reasons not to save", async () => {
  await ai.call("create_project", { name: "arguments" });
  const wrong = await ai.call("edit_schema", { project: "arguments", operations: "none" });
  expect([readClaim(wrong), isArgumentError(wrong)], wrong.text).toEqual(["not saved", true]);
  const taken = await ai.call("create_project", { name: "arguments" });
  expect([readClaim(taken), isArgumentError(taken)], taken.text).toEqual(["not saved", false]);
  expect(isArgumentError({ ...wrong, isError: false })).toBe(false);
});

it("finds an undo that loses the order of a key", () => {
  const before = STARTS["a project of other people"]().draw("key");
  const at = before.entities.findIndex((table) => keyOf(table).ids.length > 1);
  const turn = (diagram: Diagram) => ({ ...diagram, entities: diagram.entities.with(at, withKeyOrder(diagram.entities[at], keyOf(diagram.entities[at]).ids.toReversed())) });
  const comment = (diagram: Diagram) => ({ ...diagram, entities: diagram.entities.with(at, { ...diagram.entities[at], comment: "Changed" }) });
  // Others have turned the key since, or my change has done it.
  expect(checkUndo(before, comment(before), turn(comment(before)), turn(before))).toEqual([]);
  expect(checkUndo(before, comment(before), turn(comment(before)), before).join()).toMatch(/takes back what somebody has changed since, the order of the key/);
  expect(checkUndo(before, turn(before), turn(before), before)).toEqual([]);
  expect(checkUndo(before, turn(before), turn(before), turn(before)).join()).toMatch(/does not take back what my change did, the order of the key/);
});

/** A project with one table, whose columns are `names`, and whose key has the columns of `key` in that order. */
function drawKeys(names: string, key = "", more: Partial<Table> = {}): Diagram {
  const columns = [...names].map((name) => ({ ...createColumn({ name, type: "integer" }), id: name }));
  const table = { ...createEntity({ name: "keys", columns }), id: "keys", position: { x: 0, y: 0 }, ...more };
  return createDiagram("keys", [key ? withKeyOrder(table, [...key]) : table]);
}

it("finds an undo that takes back the order that others gave to a key without one", () => {
  const [before, after] = [drawKeys("ab", "ab"), drawKeys("ab", "ab", { comment: "Changed" })];
  const current = drawKeys("ab", "ba", { comment: "Changed" });
  expect(checkUndo(before, after, current, drawKeys("ab", "ba"))).toEqual([]);
  expect(checkUndo(before, after, current, before).join()).toMatch(/takes back what somebody has changed since, the order of the key/);
  // A key without an order of its own goes with the columns, wherever others have put them.
  expect(checkUndo(before, after, drawKeys("ba", "ba", { comment: "Changed" }), drawKeys("ba", "ba"))).toEqual([]);
  // Others have moved the columns and kept the order of the key.
  const kept = drawKeys("ba", "ab", { comment: "Changed" });
  expect(checkUndo(before, after, kept, drawKeys("ba", "ab"))).toEqual([]);
  expect(checkUndo(before, after, kept, drawKeys("ba", "ba")).join()).toMatch(/the order of the key/);
});

it("finds a column that an undo brings back to a wrong place", () => {
  const [before, after] = [drawKeys("abcd", "ba"), drawKeys("abd", "ba")];
  expect(checkUndo(before, after, after, before)).toEqual([]);
  expect(checkUndo(before, after, after, drawKeys("abdc", "ba")).join()).toMatch(/the order of the columns/);
  expect(checkUndo(before, after, after, drawKeys("abcd", "ab")).join()).toMatch(/the order of the key/);
  // Somebody has added a column, which says nothing about the others.
  expect(checkUndo(before, after, drawKeys("abdx", "ba"), drawKeys("abcdx", "ba"))).toEqual([]);
  expect(checkUndo(before, after, drawKeys("abdx", "ba"), drawKeys("abdxc", "ba")).join()).toMatch(/the order of the columns/);
  // Somebody has put a first or last: c still belongs between b and d.
  expect(checkUndo(before, after, drawKeys("bda", "ba"), drawKeys("bcda", "ba"))).toEqual([]);
  expect(checkUndo(before, after, drawKeys("bda", "ba"), drawKeys("bdac", "ba")).join()).toMatch(/the order of the columns/);
  // With d before b, c can follow the one or come before the other.
  for (const [names, isFine] of [["adbc", true], ["acdb", true], ["adcb", false]] as const) expect(checkUndo(before, after, drawKeys("adb", "ba"), drawKeys(names, "ba")).length === 0, names).toBe(isFine);
  // A table that comes back does so as it was.
  const gone = createDiagram("keys");
  expect(checkUndo(before, gone, gone, before)).toEqual([]);
  expect(checkUndo(before, gone, gone, drawKeys("abdc", "ba")).join()).toMatch(/the order of the columns/);
  // A key column that comes back has its place in the key again.
  expect(checkUndo(drawKeys("abc", "bca"), drawKeys("ab", "ba"), drawKeys("ab", "ba"), drawKeys("abc", "bac")).join()).toMatch(/the order of the key/);
});

/** Checks undos of `[before, after, current, result]`, each of them the columns and the key of the table, or null if there is no table. */
function judge(...states: (string | null)[]): string {
  const [before, after, current, result] = states.map((state, index) => {
    if (state === null) return createDiagram("keys");
    const [names, key] = state.split("/");
    // What my change says of the table itself, so that it has done something in any case.
    return drawKeys(names, key, index === 1 || index === 2 ? { comment: "Changed" } : {});
  });
  // Where the table is a new one, the comment is a part of it and stays.
  return checkUndo(before, after, current, states[0] === null ? { ...result, entities: result.entities.map((table) => ({ ...table, comment: "Changed" })) } : result).join();
}
const THEIRS = /takes back what somebody has changed since, the order of the/;

it("finds a key that gets an old order back after others have moved the columns that it follows", () => {
  expect(judge("ab/ab", "ab/ab", "ba/ba", "ba/ab")).toMatch(THEIRS);
  expect(judge("ab/ab", "ab/ab", "ba/ba", "ba/ba")).toBe("");
  for (const [key, isFine] of [["cab", true], ["abc", false], ["acb", false], ["cba", false]] as const) expect(judge("abc/abc", "abc/abc", "cab/cab", `cab/${key}`) === "", key).toBe(isFine);
  // My change and others have moved columns. The undo can keep what my change alone has turned, or turn it back.
  for (const [result, isFine] of [["cab/cab", true], ["cba/cba", true], ["cab/abc", false], ["cba/bac", false]] as const) expect(judge("abc/abc", "bac/bac", "cba/cba", result) === "", result).toBe(isFine);
  // My change has taken the order away that the key had. The undo can bring it back or leave the key to the columns.
  for (const [result, isFine] of [["bac/cba", true], ["bac/bac", true], ["bac/abc", false]] as const) expect(judge("abc/cba", "abc/abc", "bac/bac", result) === "", result).toBe(isFine);
  // My change has given it one, and without that it follows the columns again.
  expect(judge("ab/ab", "ab/ba", "xab/ba", "xab/ab")).toBe("");
});

it("finds an undo that takes a key away whose order others have changed", () => {
  expect(judge(null, "ab/ab", "ab/ba", null)).toMatch(/takes away a table that somebody has changed or uses since, keys/);
  expect(judge(null, "ab/ab", "ab/ba", "ab/ba")).toBe("");
  expect(judge(null, "ab/ab", "ab/ba", "ab/ab")).toMatch(THEIRS);
  expect(judge(null, "abc/abc", "abc/cab", "ab/ab")).toMatch(/takes away a column .*, keys\.c/);
  // The table was there, and my change has added a column to its key.
  expect(judge("a/a", "ab/ab", "ab/ba", "a/a")).toMatch(/takes away a column .*, keys\.b/);
  expect(judge("a/a", "ab/ab", "ab/ba", "ab/ba")).toBe("");
  // Others have turned the two that were there before, and the third one is as my change has made it.
  expect(judge("ab/ab", "abc/abc", "abc/bac", "ab/ba")).toBe("");
  expect(judge("ab/ab", "abc/abc", "abc/bac", "ab/ab")).toMatch(THEIRS);
  // Somebody has moved columns, which says nothing about whether they are wanted, also if the key goes with them.
  for (const result of [null, "ba/ba"]) expect(judge(null, "ab/ab", "ba/ba", result), String(result)).toBe("");
  for (const result of ["a/a", "ba/ba"]) expect(judge("a/a", "ab/ab", "ba/ba", result), result).toBe("");
});

it("finds a column of others that an undo has moved", () => {
  expect(judge("ab", "ab", "xab", "abx")).toMatch(THEIRS);
  expect(judge("ab", "ab", "xab", "xab")).toBe("");
  expect(judge("ab", "ab", "xba", "bxa")).toMatch(THEIRS);
  expect(judge("ab", "ab", "xba", "xba")).toBe("");
  // My change has deleted c, which comes back.
  for (const [result, isFine] of [["axbc", true], ["abxc", false], ["xabc", false]] as const) expect(judge("abc", "ab", "axb", result) === "", result).toBe(isFine);
  // My change has turned c and d. That says nothing about what is between a and b.
  for (const [result, isFine] of [["axbcd", true], ["abxcd", false], ["xabcd", false]] as const) expect(judge("abcd", "abdc", "axbdc", result) === "", result).toBe(isFine);
  // It has turned b and c, and not a, which x is behind or before.
  for (const [result, isFine] of [["abxc", true], ["abcx", true], ["axbc", true], ["xabc", false]] as const) expect(judge("abc", "acb", "acbx", result) === "", result).toBe(isFine);
  for (const [result, isFine] of [["xabc", true], ["axbc", false], ["abcx", false]] as const) expect(judge("abc", "acb", "xacb", result) === "", result).toBe(isFine);
  // Two of others at the same place keep their order, also where my change has turned what is around them.
  for (const [result, isFine] of [["abcxy", true], ["axybc", true], ["abcyx", false], ["aybcx", false]] as const) expect(judge("abc", "acb", "acbxy", result) === "", result).toBe(isFine);
  for (const [result, isFine] of [["axyb", true], ["xaby", true], ["ayxb", false]] as const) expect(judge("ab", "ba", "bxya", result) === "", result).toBe(isFine);
  // It has turned those around x, so x can follow the one or come before the other.
  for (const result of ["axb", "abx", "xab"]) expect(judge("ab", "ba", "bxa", result), result).toBe("");
  // Others have put a key column of my change first. It can go or stay there.
  for (const [result, isFine] of [["ab/ab", true], ["xab/xab", true], ["abx/abx", false]] as const) {
    expect(judge("ab/ab", "abx/abx", "xab/xab", result) === "", result).toBe(isFine);
    expect(judge("ab/ab", "bax/bax", "xba/xba", result) === "", `turned, ${result}`).toBe(isFine);
  }
  // A table of my change that others use, and one that others have made.
  expect(judge(null, "ab", "xba", "xab")).toMatch(THEIRS);
  expect(judge(null, "ab", "xba", "xba")).toBe("");
  const [before, after] = ["", "Changed"].map((comment) => drawKeys("ab", "", { comment }));
  const beside = (diagram: Diagram, names: string) => ({ ...diagram, entities: [...diagram.entities, { ...drawKeys(names).entities[0], id: "new", name: "new" }] });
  expect(checkUndo(before, after, beside(after, "xy"), beside(before, "xy"))).toEqual([]);
  expect(checkUndo(before, after, beside(after, "xy"), beside(before, "yx")).join()).toMatch(THEIRS);
});

it("names a relation without a direction the same way in each run", () => {
  const draw = (ids: string, ends: string, cardinality: "1:1" | "N:M", isThere = true): Diagram => createDiagram("relations",
    [...ids].map((id, index) => ({ ...drawKeys("a").entities[0], id, name: "AB"[index] })),
    isThere ? [{ ...createRelation({ sourceEntityId: ends[0], sourceColumnId: "a", targetEntityId: ends[1], targetColumnId: "a", cardinality, source: "manual" }), id: "relation" }] : []);
  for (const cardinality of ["1:1", "N:M"] as const) {
    // The ids are random, so either table can have the smaller one.
    for (const ids of ["12", "21"]) {
      for (const ends of ["12", "21"]) {
        const [there, gone] = [draw(ids, ends, cardinality), draw(ids, ends, cardinality, false)];
        expect(checkUndo(there, there, there, gone)).toEqual(["undo: loses a relation, the relation A.a -> B.a"]);
        // Drawn from its other end it is the same one.
        expect(checkUndo(there, there, there, draw(ids, [...ends].reverse().join(""), cardinality))).toEqual([]);
      }
    }
  }
});

it("finds what else an undo has changed than the change before the last one", () => {
  const draw = (first: string, last: string, more: Partial<Table> = {}): Diagram => createDiagram("lost", ["users", "orders", "keys"].map((name, index) => ({
    ...drawKeys("ab", "ab").entities[0], id: name, name, comment: [first, last][index], position: { x: 0, y: 0 }, ...(name === "keys" ? more : {}),
  })));
  const states = [draw("", ""), draw("first", ""), draw("first", "last")] as const;
  expect(isWithoutFirst(...states, draw("", "last"))).toBe(true);
  expect(isWithoutFirst(...states, draw("first", ""))).toBe(false);
  const { columns } = drawKeys("ab", "ab").entities[0];
  for (const wrong of [{ comment: "Another one" }, { columns: columns.toReversed() }, { columns: drawKeys("ab", "ba").entities[0].columns }, { columns: columns.map((column) => ({ ...column, isForeignKey: true })) }]) {
    expect(isWithoutFirst(...states, draw("", "last", wrong)), JSON.stringify(wrong)).toBe(false);
  }
});

it("keeps an example for each kind of change that breaks a law", async () => {
  const op = (kind: Operation["op"]): Operation => ({ op: kind, table: "users" });
  /** An undo of a change with one of `bad` in it, or with all of some that are together, breaks the law, and the undo of the last change comes first. */
  const collect = async (bad: (Operation["op"] | Operation["op"][])[], ...stories: Operation[][][]) => {
    const run = async (_start: StartName, steps: Step[]) => {
      const changes = steps.flatMap((step) => ("change" in step ? [step.change as Operation[]] : []));
      const undone = changes.findLast((change) => bad.some((kinds) => [kinds].flat().every((kind) => change.some(({ op: own }) => own === kind))));
      return { problems: undone ? ["undo: loses a table, users"] : [], undone, texts: changes.map((change) => change.map(({ op: kind }) => kind).join("+")) };
    };
    const examples = new Examples(run);
    for (const story of stories) {
      const steps = story.map((change): Step => ({ change }));
      const { problems, undone } = await run("an empty project", steps);
      await examples.add("an empty project", steps, problems, undone);
    }
    return examples.list().map((text) => text.split("\n    ").slice(1));
  };
  const [add, remove, color] = [op("add_table"), op("delete_table"), op("update_table")];
  expect(await collect(["add_table"], [[add], [color]], [[color, add]])).toEqual([["add_table"]]);
  // The one story could become the other one.
  expect(await collect(["add_table", "delete_table"], [[add]], [[add], [remove]])).toEqual([["add_table"], ["delete_table"]]);
  // Both in one call.
  expect(await collect(["add_table", "delete_table"], [[add]], [[color, add, remove]])).toEqual([["add_table"], ["delete_table"]]);
  expect(await collect(["add_table", "delete_table"], [[remove, color, add]])).toEqual([["add_table"], ["delete_table"]]);
  // One kind breaks it alone, and others only together, whatever comes first and whichever is known already.
  const both = [["add_table"], ["update_table+delete_table"]];
  const bad: Parameters<typeof collect>[0] = ["add_table", ["update_table", "delete_table"]];
  expect(await collect(bad, [[add, color, remove]])).toEqual(both);
  expect(await collect(bad, [[color, add, remove, op("auto_layout")]])).toEqual(both);
  expect(await collect(bad, [[add]], [[color, op("auto_layout"), remove, add]])).toEqual(both);
  expect(await collect(bad, [[color, remove]], [[add, color, remove]])).toEqual(both);
  // None of the others breaks it.
  expect(await collect(["add_table"], [[add, color, remove]])).toEqual([["add_table"]]);
  // Two pairs in one call.
  expect(await collect([["add_table", "add_column"], ["update_table", "delete_table"]], [[add, color, op("add_column"), remove]])).toEqual([["add_table+add_column"], ["update_table+delete_table"]]);
});

it("keeps an example that breaks a law in one project after it has looked for it in another one", async () => {
  const kinds = ["delete_table", "update_table", "add_column"] as const;
  const [remove, ...others] = kinds.map((op): Operation => ({ op, table: "users" }));
  const run = async (start: StartName, steps: Step[]) => {
    const changes = steps.flatMap((step) => ("change" in step ? [step.change as Operation[]] : []));
    const undone = changes.findLast((change) => change.includes(remove) || (start !== "an empty project" && others.every((other) => change.some(({ op }) => op === other.op))));
    return { problems: undone ? ["undo: loses a table, users"] : [], undone, texts: changes.map((change) => change.map(({ op }) => op).join("+")) };
  };
  const examples = new Examples(run);
  for (const [start, change] of [["an empty project", [remove, ...others]], ["two tables with one name", others]] as const) {
    const { problems, undone } = await run(start, [{ change: [...change] }]);
    await examples.add(start, [{ change: [...change] }], problems, undone);
  }
  expect(examples.list().map((text) => text.split("\n    ").at(-1))).toEqual(["delete_table", "update_table+add_column"]);
});

it("keeps an example of an operation that breaks a law alone after one with several", async () => {
  const [update, add, special] = [{ op: "update_table", table: "users" }, { op: "add_column", table: "users" }, { op: "add_column", table: "users", column: "special" }] as Operation[];
  const run = async (start: StartName, steps: Step[]) => {
    const changes = steps.flatMap((step) => ("change" in step ? [step.change as Operation[]] : []));
    const undone = changes.findLast((change) => (start === "an empty project" ? change.includes(update) : (change.includes(update) && change.length > 1) || change.some((own) => "column" in own && own.column === "special")));
    return { problems: undone ? ["undo: loses a table, users"] : [], undone, texts: changes.map((change) => change.map(({ op }) => op).join("+")) };
  };
  const examples = new Examples(run);
  for (const [start, change] of [["an empty project", [update, add]], ["two tables with one name", [update, add]], ["two tables with one name", [update, special]]] as const) {
    const { problems, undone } = await run(start, [{ change: [...change] }]);
    await examples.add(start, [{ change: [...change] }], problems, undone);
  }
  expect(examples.list().map((text) => text.split("\n    ").at(-1)).sort()).toEqual(["add_column", "update_table", "update_table+add_column"]);
});

it("keeps an example of an operation that breaks a law alone only after another edit of somebody", async () => {
  const change = [{ op: "update_table", table: "users" }, { op: "add_column", table: "users" }] as Operation[];
  const run = async (_start: StartName, steps: Step[]) => {
    const changes = steps.flatMap((step) => ("change" in step ? [step.change as Operation[]] : []));
    const isAlone = steps.some((step) => "seed" in step && step.seed >= 100);
    const undone = changes.findLast((own) => own.length > 1 || (isAlone && own.some(({ op }) => op === "add_column")));
    return { problems: undone ? ["undo: loses a table, users"] : [], undone, texts: changes.map((own) => own.map(({ op }) => op).join("+")) };
  };
  const examples = new Examples(run);
  for (const seed of [1, 100]) {
    const steps: Step[] = [{ change }, { seed }];
    const { problems, undone } = await run("an empty project", steps);
    await examples.add("an empty project", steps, problems, undone);
  }
  expect(examples.list().map((text) => text.split("\n    ").at(-1)).sort()).toEqual(["add_column", "update_table+add_column"]);
});

it("finds a claim about a save that is not so", () => {
  const fine = { saves: 1, isMade: true, isThere: true, isDeletedSince: false };
  expect(checkClaim("saved", fine)).toEqual([]);
  expect(checkClaim("saved", { ...fine, isMade: false, isThere: false, isDeletedSince: true })).toEqual([]);
  expect(checkClaim("saved", { ...fine, isMade: false, isThere: false })).toHaveLength(1);
  expect(checkClaim("saved", { ...fine, saves: 0, isMade: false })).toHaveLength(1);
  expect(checkClaim("not saved", { ...fine, saves: 0, isMade: false })).toEqual([]);
  // The same project once more is a save too.
  expect(checkClaim("not saved", { ...fine, isMade: false })).toHaveLength(1);
  expect(checkClaim("unknown", fine)).toEqual([]);
});

it("finds a relation that joins something else than it was told to", () => {
  const ledger = drawPlain(["users", "orders", "items"]);
  const relate = (to_table: string): Operation => ({ op: "add_relation", table: "orders", column: "id", to_table });
  const [right, other] = ["users", "items"].map((to) => {
    const copy = ledger.copy();
    copy.applyAll([relate(to)]);
    return copy;
  });
  const stored = right.draw("relations");
  expect(right.differ(stored)).toEqual([]);
  expect(other.differ(stored)).not.toEqual([]);
  expect(right.differ({ ...stored, relations: stored.relations.map((relation) => ({ ...relation, source: "ai" as const })) })).not.toEqual([]);
  expect(right.differ({ ...stored, relations: stored.relations.map((relation) => ({ ...relation, cardinality: "1:N" as const })) })).not.toEqual([]);
  expect(right.differ({ ...stored, relations: [] })).not.toEqual([]);
});

it("takes either answer to what the description does not say, and no key column that can be NULL", () => {
  const ledger = drawPlain(["users", "orders"]);
  const judged = (operation: Operation) => ledger.copy().applyAll([operation]);
  const key = { name: "id", type: "integer", primary_key: true };
  const odd: Operation[] = [
    { op: "delete_table", table: "users", column: "id" }, { op: "update_table", table: "users", comment: "x", type: "date" }, { op: "auto_layout", table: "users" }, { op: "add_table", table: "more", columns: [{ ...key, nullable: true }] },
    { op: "add_column", table: "users", column: "more", type: "date", primary_key: true, nullable: true }, { op: "update_column", table: "users", column: "id", nullable: true },
  ];
  for (const operation of odd) expect(judged(operation), JSON.stringify(operation)).toBe("unclear");
  expect(judged({ op: "add_table", table: "more", columns: [key] })).toBe("right");
  // Without a key, or with one of several columns, there is no column to refer to.
  const copy = ledger.copy();
  copy.applyAll([{ op: "add_column", table: "orders", column: "place", type: "integer", primary_key: true }, { op: "add_table", table: "none" }]);
  for (const to_table of ["orders", "none"]) expect(copy.copy().applyAll([{ op: "add_relation", table: "users", column: "id", to_table }]), to_table).toBe("wrong");
  const fine = copy.draw("keys");
  expect(checkKeys(fine)).toEqual([]);
  expect(checkKeys({ ...fine, entities: fine.entities.map((table) => ({ ...table, columns: table.columns.map((column) => (column.name === "place" ? { ...column, nullable: true } : column)) })) })).toEqual(["key: a column of a primary key can be NULL, orders.place"]);
  // The stories have such operations too.
  const calls = Array.from({ length: 150 }, (_, seed) => makeStory(seed + 1, "a project of other people", false).calls).flat(2);
  expectAtLeast(5, "key columns that can be NULL", calls.filter((own) => own.nullable && own.primary_key || own.columns?.some((column) => column.nullable && column.primary_key)).length);
  expectAtLeast(5, "fields that do not belong to the operation", calls.filter(({ op, table, column, type }) => (op === "delete_table" && column) || (op === "update_table" && type) || (op === "auto_layout" && table)).length);
});

it("puts at most 12 operations into a call of a story", () => {
  let longest = 0;
  for (const start of Object.keys(STARTS) as StartName[]) for (let seed = 1; seed <= 150; seed++) longest = Math.max(longest, ...makeStory(seed, start, false).calls.map(({ length }) => length));
  expect(longest).toBe(12);
});

it("takes no random number while nobody waits", async () => {
  const random = createRandom(1);
  let taken = 0;
  const counted = { ...random, below: (limit: number) => { taken++; expect(limit).toBeGreaterThan(0); return random.below(limit); } };
  let requests = 0;
  ai.network = { before: () => { requests++; } };
  await erd.mix(counted, [
    async () => { await new Promise((resolve) => { setTimeout(resolve, 30); }); await ai.call("list_projects"); },
    async () => {},
  ]);
  ai.network = {};
  expect(requests).toBeGreaterThan(0);
  expect(taken).toBe(requests);
  await expect(erd.mix(random, [async () => { throw new Error("broken"); }])).rejects.toThrow("broken");
});

it("ends a call with an error that says nothing else if a secret is in the answer", async () => {
  const other = await ErdServer.start();
  try {
    const own = await other.connect();
    expect((await own.call("create_project", { name: "secrets" })).isError).toBe(false);
    const { secrets } = own;
    expect(secrets.length, "the password and a session").toBeGreaterThan(1);
    // Whoever writes a secret into a project gets it back in an answer, and in the text of an error too.
    for (const secret of secrets) {
      for (const text of [secret, secret.toUpperCase(), encodeURIComponent(secret), Buffer.from(secret).toString("base64"), `${secret.slice(0, 14)}...`]) {
        const project = `nowhere ${text}`;
        const error = await own.call("read_schema", { project }).then(() => null, (reason: Error) => reason);
        expect(error?.message === "A secret is in the answer of read_schema", "the error names the tool only").toBe(true);
        expect(error?.cause, "nothing that leads to the text").toBeUndefined();
      }
    }
    // The app's own words for a password are no secret.
    expect((await own.call("read_schema", { project: "the editor password, the session" })).isError).toBe(true);
  } finally {
    await other.stop();
  }
});

it("gives fetch back when the last server has stopped", async () => {
  expect(globalThis.fetch === realFetch).toBe(false);
  const other = await ErdServer.start();
  await other.stop();
  expect(globalThis.fetch === realFetch, "one server is still there").toBe(false);
  expect((await ai.call("list_projects")).isError).toBe(false);
});

it.each([["does not close", async () => { throw new Error("It does not close"); }], ["does not even begin to", () => { throw new Error("It does not close"); }]] as const)("closes its AIs, gives fetch back and stops, also when one of them %s", async (_how, fail) => {
  const other = await ErdServer.start();
  const closed: string[] = [];
  const [first, second] = [await other.connect(), await other.connect()];
  first.close = () => { closed.push("first"); return fail(); };
  const close = second.close.bind(second);
  second.close = async () => { await close(); closed.push("second"); };
  await expect(other.stop()).rejects.toThrow("It does not close");
  expect(closed.sort()).toEqual(["first", "second"]);
  expect((await second.call("list_projects")).isError, "it is closed").toBe(true);
  await expect(fetch(`${other.origin}/api/projects`), "nobody answers there any more").rejects.toThrow();
  // Only then is it the last server that gives fetch back.
  expect((await ai.call("list_projects")).isError).toBe(false);
});

/** Longer than a slow computer needs to start a program. */
const PATIENCE = 6_000;

it("ends a program that does not answer or does not end", async () => {
  const folder = mkdtempSync(join(tmpdir(), "guards-mcp-"));
  let outside: ErdServer | undefined;
  try {
    const erdOutside = outside = await ErdServer.start({ hasPort: true });
    const program = join(folder, "silent.mjs");
    writeFileSync(program, 'import { writeFileSync } from "node:fs"; writeFileSync(process.env.PID_FILE, String(process.pid)); console.error(process.env.EDIT_PASSWORD); setInterval(() => {}, 1000);');
    const isRunning = (pid: number) => { try { return process.kill(pid, 0); } catch { return false; } };
    const starts: Record<string, (settings: Record<string, string>) => Promise<unknown>> = {
      "does not answer": (settings) => startMcpProgram(erdOutside, settings, { program, patience: PATIENCE }), "did not end": (settings) => runMcpProgram(settings, { program, patience: PATIENCE }),
    };
    // Both have to come to their end before the folder goes.
    const ends = await Promise.allSettled(Object.entries(starts).map(async ([what, start], index) => {
      const file = join(folder, `pid ${index}`);
      const error = await start({ PID_FILE: file, EDIT_PASSWORD: "ZqSilentQz" }).then(() => null, (reason: Error) => reason);
      expect(error?.message).toContain(what);
      expect(error?.message).not.toContain("ZqSilentQz");
      expect(existsSync(file), "the program has started").toBe(true);
      const pid = Number(readFileSync(file, "utf8"));
      for (let wait = 0; isRunning(pid) && wait < 50; wait++) await new Promise((resolve) => { setTimeout(resolve, 20); });
      expect(isRunning(pid), "the program is still there").toBe(false);
    }));
    for (const end of ends) if (end.status === "rejected") throw end.reason;
  } finally {
    try { await outside?.stop(); } finally { rmSync(folder, { recursive: true }); }
  }
}, 30_000);
