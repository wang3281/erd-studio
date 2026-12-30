import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createRandom } from "../lib/random";
import { ErdServer, keyOf, runMcpProgram, startMcpProgram, withKeyOrder, type AI, type Diagram, type Reply } from "../product/mcp";
import type { Operation } from "./ledger";
import { checkClaim, checkUndo } from "./others";
import { checkChanges, drawPlain, makeStory, STARTS, type StartName } from "./story";

/** Law: what the guards of this folder share finds a wrong answer, and leaves nothing behind. */

const { fetch: realFetch } = globalThis;
let erd: ErdServer;
let ai: AI;
beforeAll(async () => {
  erd = await ErdServer.start();
  ai = await erd.connect();
});
afterAll(async () => {
  await ai.close();
  await erd.stop();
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

it("gives fetch back when the last server has stopped", async () => {
  expect(globalThis.fetch === realFetch).toBe(false);
  const other = await ErdServer.start();
  await other.stop();
  expect(globalThis.fetch === realFetch, "one server is still there").toBe(false);
  expect((await ai.call("list_projects")).isError).toBe(false);
});

it("ends a program that does not answer or does not end", async () => {
  const folder = mkdtempSync(join(tmpdir(), "guards-mcp-"));
  const outside = await ErdServer.start({ hasPort: true });
  try {
    const file = join(folder, "pid");
    const program = join(folder, "silent.mjs");
    writeFileSync(program, 'import { writeFileSync } from "node:fs"; writeFileSync(process.env.PID_FILE, String(process.pid)); console.error(process.env.EDIT_PASSWORD); setInterval(() => {}, 1000);');
    const settings = { PID_FILE: file, EDIT_PASSWORD: "ZqSilentQz" };
    const isRunning = (pid: number) => { try { return process.kill(pid, 0); } catch { return false; } };
    for (const start of [() => startMcpProgram(outside, settings, { program, patience: 1_500 }), () => runMcpProgram(settings, { program, patience: 1_500 })]) {
      rmSync(file, { force: true });
      const error = await start().then(() => null, (reason: Error) => reason);
      expect(error?.message).toMatch(/does not answer|did not end/);
      expect(error?.message).not.toContain("ZqSilentQz");
      expect(existsSync(file), "the program has started").toBe(true);
      const pid = Number(readFileSync(file, "utf8"));
      for (let wait = 0; isRunning(pid) && wait < 50; wait++) await new Promise((resolve) => { setTimeout(resolve, 20); });
      expect(isRunning(pid), "the program is still there").toBe(false);
    }
  } finally {
    await outside.stop();
    rmSync(folder, { recursive: true });
  }
}, 30_000);
