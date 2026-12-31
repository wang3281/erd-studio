import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { createRandom } from "../lib/random";
import {
  ErdServer, createColumn, createDiagram, createEntity, holdsSecret, readClaim, readDescription, readProjects, readsNothingToUndo, runMcpProgram, spread, startMcpProgram, type AI, type Diagram, type Network, type Refusal, type Reply, type Sent, type Table, type ToolName,
} from "../product/mcp";
import { checkClaim, toText } from "./others";
import type { Operation } from "./ledger";
import { begin, checkChanges, checkEnds, checkKeys, checkPlaces, drawPlain } from "./story";

let erd: ErdServer;
beforeAll(async () => { erd = await ErdServer.start(); });
afterAll(() => erd.stop());

const table = (name: string, comment?: string) => createEntity({ name, comment, columns: [createColumn({ name: "id", type: "integer", isPrimaryKey: true, nullable: false })] });
const makeProject = (name: string): Diagram => spread(createDiagram(name, [table("users"), table("orders"), table("items"), table("notes")]));
const setTable = (name: string, more: Partial<Table>) => (diagram: Diagram): Diagram => ({ ...diagram, entities: diagram.entities.map((own) => (own.name === name ? { ...own, ...more } : own)) });
const find = ({ entities }: Diagram, name: string) => entities.find((own) => own.name === name);

/** Fails without showing the secret or the text. It comes before anything that could show the text. */
function expectNoSecret(label: string, text: string, secrets: readonly string[]): void {
  if (holdsSecret(text, secrets)) expect.fail(`${label}: a secret is in the text`);
}

// ---- At the same time ----

/** One change of an AI: what it calls, and what that has to do, as operations. */
interface Task { call: [ToolName, Record<string, unknown>]; operations: Operation[] }
const edit = (project: string, operations: Operation[]): Task => ({ call: ["edit_schema", { project, operations }], operations });
const ID = { name: "id", type: "integer" };

/** Changes that touch nothing that somebody else touches. `label` is in the name of everything new. */
const TASKS: ((project: string, label: string, own: string) => Task)[] = [
  (project, label) => edit(project, [{ op: "add_table", table: `t_${label}`, columns: [ID] }]),
  (project, label, own) => edit(project, [{ op: "add_column", table: own, column: `c_${label}`, type: "integer" }]),
  (project, label) => ({
    call: ["import_sql", { project, sql: `CREATE TABLE s_${label} (id integer PRIMARY KEY, user_id integer REFERENCES users (id));` }],
    operations: [{ op: "add_table", table: `s_${label}`, columns: [{ ...ID, primary_key: true }, { name: "user_id", type: "integer" }] }, { op: "add_relation", table: `s_${label}`, column: "user_id", to_table: "users" }],
  }),
  (project, label) => edit(project, [{ op: "add_table", table: `r_${label}`, columns: [ID] }, { op: "add_relation", table: `r_${label}`, column: "id", to_table: "users", on_delete: "CASCADE" }]),
];
/** What the person has done at the end. */
const PERSON: Operation[] = [{ op: "update_table", table: "notes", comment: "Said 3" }, { op: "update_table", table: "users", color: "#123456" }];

/** `rest` is a pause before each call, for a slow computer. */
async function workTogether(seed: number, rest: () => Promise<unknown> = async () => {}): Promise<{ problems: string[]; saved: number; undone: number; order: string[]; conflicts: number }> {
  const random = createRandom(seed);
  const name = `together ${seed}`;
  const ledger = drawPlain(["users", "orders", "items", "notes"]);
  const start = ledger.draw(name);
  erd.write(start);
  const order: string[] = [];
  let conflicts = 0;
  const watch = (who: string): Network => ({ after: ({ method, isSave }, status) => { order.push(`${who} ${method} ${status}`); if (isSave && status === 409) conflicts++; } });
  const ais = [await erd.connect(), await erd.connect()];
  const person = erd.openBrowser();
  const done: { task: Task; reply: Reply; isUndone: boolean }[] = [];
  const plans = ais.map((ai, index) => {
    ai.network = watch(`AI ${index + 1}`);
    return { ai, tasks: Array.from({ length: 4 }, (_, step) => random.pick(TASKS)(name, `${index}_${step}`, ["orders", "items"][index])), isParallel: random.below(2) === 0, undoes: random.below(2) === 0 };
  });
  const undos: Reply[] = [];
  await erd.mix(random, [
    ...plans.map(({ ai, tasks, isParallel, undoes }) => async () => {
      const own: typeof done = [];
      const run = async (task: Task) => { own.push({ task, reply: await ai.call(...task.call), isUndone: false }); };
      if (isParallel) await Promise.all(tasks.map(run));
      else {
        for (const task of tasks) {
          await rest();
          await run(task);
        }
      }
      if (undoes) {
        await rest();
        undos.push(await ai.call("undo_last_change", { project: name }));
        own.at(-1)!.isUndone = true;
      }
      done.push(...own);
    }),
    async () => {
      await rest();
      await person.open(name);
      for (let step = 1; step <= 3; step++) {
        person.change(setTable("notes", { comment: `Said ${step}` }));
        if (step === 2) person.change(setTable("users", { headerColor: "#123456" }));
        await rest();
        await person.save();
      }
    },
  ]);
  const { diagram } = erd.read(name)!;
  const [saved, undone] = [done.map(({ reply }) => reply), undos].map((replies) => replies.filter((reply) => readClaim(reply) === "saved"));
  // The account has all that was done and not undone, whatever the order was, because nobody touches what others touch.
  for (const operations of [...done.filter(({ isUndone }) => !isUndone).map(({ task }) => task.operations), PERSON]) {
    if (ledger.applyAll(operations) !== "right") throw new Error(`The guard itself has a wrong task: ${JSON.stringify(operations)}`);
  }
  const problems = [
    ...[...done.map(({ reply }) => reply), ...undos].filter((reply) => readClaim(reply) !== "saved").map(({ tool, text }) => `together: ${tool} does not save, ${text}`),
    // The description of import_sql does not say which status its new tables get.
    ...ledger.differ({ ...diagram, entities: diagram.entities.map((own) => (own.name.startsWith("s_") ? { ...own, status: undefined } : own)) }).map((line) => `together: ${line}`),
    ...start.entities.filter(({ id }) => !diagram.entities.some((own) => own.id === id)).map((own) => `together: a table is another one than before, ${own.name}`),
    ...checkEnds(diagram),
    ...checkKeys(diagram),
    // The tables that were there can grow, but the new ones look for a place.
    ...checkPlaces(createDiagram(name), { ...diagram, entities: diagram.entities.filter((own) => !find(start, own.name)) }, false),
  ];
  return { problems, saved: saved.length, undone: undone.length, order, conflicts };
}

/** Law: what several people and AIs do at the same time to different things all stays, just as each of them has done it. */
it("two AIs and a person work at the same time and nothing is lost", async () => {
  const found = new Map<string, string>();
  const seen = { saved: 0, undone: 0, conflicts: 0 };
  for (let seed = 1; seed <= 60; seed++) {
    const { problems, saved, undone, conflicts } = await workTogether(seed);
    seen.saved += saved;
    seen.undone += undone;
    seen.conflicts += conflicts;
    for (const problem of problems) {
      const law = problem.replace(/\d+/g, "").replace(/, .*/s, "");
      if (!found.has(law)) found.set(law, `${problem}  (seed ${seed})`);
    }
  }
  expectAtLeast(400, "changes that were saved", seen.saved);
  expectAtLeast(30, "changes that were taken back", seen.undone);
  expectAtLeast(100, "saves that came too late", seen.conflicts);
  await expectOnlyKnown("together", [...found.values()].sort());
});

it("the same seed gives the same order, also on a slow computer", async () => {
  for (const seed of [101, 102, 103]) {
    const { order } = await workTogether(seed);
    expectAtLeast(15, "requests", order.length);
    expect((await workTogether(seed)).order).toEqual(order);
    const slow = createRandom(seed);
    expect((await workTogether(seed, () => new Promise((resolve) => { setTimeout(resolve, slow.below(12)); }))).order).toEqual(order);
  }
});

// ---- Trouble on the way ----

interface Trial {
  /** What the AI does first, without trouble. */
  first?: [ToolName, Record<string, unknown>];
  call: [ToolName, Record<string, unknown>];
  /** Whether the change is made. */
  isDone: (stored: Diagram | null) => boolean;
}
const FIRST: Trial["first"] = ["edit_schema", { operations: [{ op: "add_column", table: "items", column: "made", type: "date" }] }];
const hasColumn = (stored: Diagram | null) => !!stored && !!find(stored, "items")?.columns.some(({ name }) => name === "made");
const TRIALS: Record<string, Trial> = {
  "edit_schema at the start": { call: FIRST, isDone: hasColumn },
  "edit_schema later": { first: ["read_schema", {}], call: FIRST, isDone: hasColumn },
  "import_sql": { first: ["read_schema", {}], call: ["import_sql", { sql: "ALTER TABLE items ADD COLUMN made date;" }], isDone: hasColumn },
  "undo_last_change": { first: FIRST, call: ["undo_last_change", {}], isDone: (stored) => !!stored && !!find(stored, "items") && !hasColumn(stored) },
  "create_project": { call: ["create_project", { sql: "CREATE TABLE items (id integer, made date);" }], isDone: hasColumn },
};

/**
 * What goes wrong at one request. `mustSave`: the call can still do its work, so it has to. `isSignedIn`: it has used
 * a session before. `isAlways`: it goes wrong at each request.
 */
interface Trouble { isSignedIn?: boolean; mustSave?: boolean; isAlways?: boolean; before?: (project: string, ai: AI) => "cut off" | void; after?: () => "cut off" | "cut short" | "no ETag"; instead?: Network["instead"] }
const say = (project: string) => { const stored = erd.read(project); if (stored) erd.write(setTable("notes", { comment: "Said by somebody" })(setTable("notes", { headerColor: `#${String(++says).padStart(6, "0")}` })(stored.diagram))); };
let says = 0;
/** What a sign-in can get for an answer besides a yes and a no. */
const REFUSALS: Refusal[] = [429, 403, 500, 503, "a page"];
const TROUBLES: Record<string, Trouble> = {
  "nothing": { mustSave: true },
  "the request is lost": { before: () => "cut off" },
  "the answer is lost": { after: () => "cut off" },
  "the answer breaks off": { after: () => "cut short" },
  "a proxy takes the ETag away": { after: () => "no ETag" },
  "somebody else saves": { mustSave: true, before: (project) => say(project) },
  "somebody else saves each time": { isAlways: true, before: (project) => say(project) },
  "the session ends": { isSignedIn: true, mustSave: true, before: (_project, ai) => ai.expireSession() },
  "the save is too large": { instead: ({ isSave }) => (isSave ? 413 : undefined) },
  "the server breaks down": { instead: () => 500 },
  "nobody is behind the proxy": { instead: () => 503 },
  "somebody deletes the project": { before: (project) => erd.remove(project) },
  // The session has ended, so the client signs in again.
  ...Object.fromEntries(REFUSALS.map((refusal) => [`the sign-in gets ${refusal}`, { isSignedIn: true, isAlways: true, before: (_project: string, ai: AI) => ai.expireSession(), instead: ({ isLogin }: Sent) => (isLogin ? refusal : undefined) }])),
};

/**
 * Law: an answer says what this client has stored. If it cannot know, it says neither, and the next call sees what
 * is there. The guard watches each save on its way, so it does not take the save of somebody else for one of this client.
 */
describe("what an answer claims is so, whatever happens on the way", () => {
  it.each(Object.entries(TRIALS))("%s", async (what, { first, call: [tool, args], isDone }) => {
    const problems = new Set<string>();
    const seen = { saved: 0, notSaved: 0, unknown: 0 };
    let hits = 0;
    /** The answers that sign-ins got. */
    const refusals: Refusal[] = [];
    /** How many requests the call sends without trouble, which comes first. */
    let sent = 1;
    for (const [trouble, { isSignedIn, mustSave, before, after, instead, isAlways }] of Object.entries(TROUBLES)) {
      for (let at = 1; at <= (isAlways ? 1 : sent); at++) {
        const project = `trouble ${what} ${trouble} ${at}`;
        const report = (law: string) => problems.add(`${law}, ${tool}: ${trouble} at request ${at}`);
        if (tool !== "create_project") erd.write(makeProject(project));
        const ai = await erd.connect();
        const run = ([name, more]: [ToolName, Record<string, unknown>]) => ai.call(name, { ...(name === "create_project" ? { name: project } : { project }), ...more });
        if (isSignedIn) await ai.call("list_projects");
        if (first) await run(first);
        /** What is there without the change of this client. */
        let others = erd.read(project)?.diagram ?? null;
        expect(isDone(others), "the change is there before the call").toBe(false);
        let count = 0;
        let saves = 0;
        let isDeletedSince = false;
        const isHere = () => count === at || isAlways;
        ai.network = {
          before: () => {
            count++;
            if (!isHere()) return undefined;
            const result = before?.(project, ai);
            const stored = erd.read(project)?.diagram ?? null;
            if (saves === 0) others = stored;
            isDeletedSince = stored === null;
            return result;
          },
          instead: (sent) => {
            const refusal = isHere() ? instead?.(sent) : undefined;
            if (refusal && sent.isLogin) refusals.push(refusal);
            return refusal;
          },
          after: ({ isSave }, status) => {
            if (isSave && status >= 200 && status < 300) {
              saves++;
              isDeletedSince = false;
            }
            return isHere() ? after?.() : undefined;
          },
        };
        const reply = await run([tool, args]);
        sent = Math.max(sent, isAlways ? 0 : count);
        ai.network = {};
        if (count < at) continue;
        hits++;
        const stored = erd.read(project);
        const claim = readClaim(reply);
        seen[claim === "saved" ? "saved" : claim === "not saved" ? "notSaved" : "unknown"]++;
        const isMade = isDone(stored?.diagram ?? null);
        for (const law of checkClaim(claim, { saves, isMade, isThere: stored !== null, isDeletedSince })) report(law);
        if (!isMade && stored && others && toText(stored.diagram) !== toText(others)) report("truth: changes something else");
        if (mustSave && claim !== "saved") report("does its work: gives up");
        if (trouble.startsWith("somebody else") && stored && tool !== "create_project" && find(stored.diagram, "notes")!.comment !== "Said by somebody") report("others: loses what somebody else has saved");
        // What it does next starts from what is there.
        if (!stored) {
          if (!(await ai.call("read_schema", { project })).isError) report("afterwards: shows a project that is not there");
        } else {
          const { tables } = readDescription(await ai.call("read_schema", { project }));
          const list = (items: { name: string; columns: { name: string }[] }[]) => JSON.stringify(items.map(({ name, columns }) => [name, columns.map((column) => column.name)]).sort());
          if (list(tables) !== list(stored.diagram.entities)) report("afterwards: shows something else than what is stored");
          const next = await ai.call("edit_schema", { project, operations: [{ op: "add_column", table: "items", column: "next", type: "date" }] });
          const now = erd.read(project)!.diagram;
          if (readClaim(next) !== "saved" || !find(now, "items")!.columns.some(({ name }) => name === "next") || isDone(now) !== isMade) report("afterwards: the next change does not work");
          // An undo takes that back, and one more is about the last change before it that was saved.
          await ai.call("undo_last_change", { project });
          const again = erd.read(project)!.diagram;
          if (find(again, "items")!.columns.some(({ name }) => name === "next") || isDone(again) !== isMade) report("afterwards: an undo does not take back the next change");
          const last = await ai.call("undo_last_change", { project });
          const end = erd.read(project)!.diagram;
          /** What is there to take back: the first change if the undo of it was not saved, or the change itself. If nobody can know, nothing is said of it. */
          const isLeft = tool === "create_project" ? false : tool === "undo_last_change" ? (saves === 0 ? true : claim === "saved" ? false : undefined) : saves === 0 ? false : claim === "saved" ? true : undefined;
          if (isLeft === true && (readClaim(last) !== "saved" || isDone(end) === isMade)) report("afterwards: an undo does not take back the last change that was saved");
          if (isLeft === false && (!readsNothingToUndo(last) || toText(end) !== toText(again))) report("afterwards: an undo takes back a change that was not saved");
        }
      }
    }
    expectAtLeast(12, "calls with trouble on the way", hits);
    for (const refusal of REFUSALS) expectAtLeast(1, `sign-ins that got ${refusal}`, refusals.filter((own) => own === refusal).length);
    expectAtLeast(5, "claims that it was saved", seen.saved);
    expectAtLeast(tool === "create_project" ? 0 : 1, "claims that it was not saved", seen.notSaved);
    expectAtLeast(4, "answers that claim nothing", seen.unknown);
    await expectOnlyKnown(`together-${what.replaceAll(/[ _]/g, "-")}`, [...problems].sort());
  });
});

/** Law: a call that has to start again, because somebody else has saved, says once what it has done, and that is so. */
it("an answer after a second try is about that one", async () => {
  const ai = await erd.connect();
  const calls: Operation[][] = [[{ op: "delete_table", table: "users" }], [{ op: "delete_column", table: "Orders", column: "id" }, { op: "add_table", table: "more" }], [{ op: "delete_relation", table: "Orders", column: "user_id", to_table: "users" }, { op: "delete_table", table: "쿠폰" }]];
  for (const operations of calls) {
    const { name } = await begin(erd, ai, "a project of other people");
    let saves = 0;
    let before = erd.read(name)!.diagram;
    ai.network = { before: ({ isSave }) => {
      if (!isSave || ++saves > 2) return;
      before = setTable("order lines", { comment: `Said by somebody, ${saves}` })(before);
      erd.write(before);
    } };
    const reply = await ai.call("edit_schema", { project: name, operations });
    ai.network = {};
    expect([readClaim(reply), saves], reply.text).toEqual(["saved", 3]);
    expect(checkChanges(reply, before, erd.read(name)!.diagram, operations), reply.text).toEqual([]);
  }
});

// ---- Secrets, and the program itself ----

const SECRET = "ZqCanaryPasswordQz";

/** A call fails by itself if the password is in its answer. Here a part of it is one more secret, for a program that cuts or cleans what it was given. */
it("no answer holds a password that is wrong or odd", async () => {
  erd.write(makeProject("secrets"));
  let answers = 0;
  for (const password of [SECRET, ` ${SECRET}`, `${SECRET}\nsecond`, `${SECRET}\u0000`, `${SECRET}€고객`, `"${SECRET}"`, `%41${SECRET}`, `${SECRET.repeat(200)}`, null]) {
    const ai = await erd.connect({ password });
    const calls: [ToolName, Record<string, unknown>][] = [["list_projects", {}], ["read_schema", { project: "secrets" }], ["edit_schema", { project: "secrets", operations: [{ op: "delete_table", table: "users" }] }], ["create_project", { name: "by a stranger" }], ["undo_last_change", { project: "secrets" }]];
    for (const [tool, args] of calls) {
      const { text, isError } = await ai.call(tool, args);
      answers++;
      expectNoSecret(`${tool} with ${JSON.stringify(password?.replaceAll(SECRET, "..."))}`, text, [SECRET]);
      if (tool !== "undo_last_change") expect(isError, `${tool} without the password`).toBe(true);
    }
  }
  expectAtLeast(40, "answers", answers);
  expect(erd.read("secrets")!.diagram.entities).toHaveLength(4);
  expect(erd.list()).not.toContain("by a stranger");
});

/** Law: the server stops taking passwords from an address that has sent too many wrong ones. An AI with a wrong one does not bring that on the others there. */
it("an AI with a wrong password does not lock the others at its address out", async () => {
  const wrong = await erd.connect({ password: SECRET });
  for (let count = 0; count < 30; count++) expect((await wrong.call("list_projects")).isError).toBe(true);
  const right = await erd.connect({ beside: wrong });
  const { isError, text } = await right.call("list_projects");
  expect(isError, text).toBe(false);
});

/** Law: a secret goes to the server that the settings name, and to no other one that an answer names. */
it("no secret follows an answer to another address", async () => {
  const other = await ErdServer.start();
  try {
    const seen: string[] = [];
    other.visitors = { before: ({ method, path, isSecret }) => { if (isSecret) seen.push(`${method} ${path}`); } };
    let sent = 0;
    for (const isSignedIn of [false, true]) {
      for (const path of ["/api/auth/login", "/api/projects"]) {
        const ai = await erd.connect();
        if (isSignedIn) await ai.call("list_projects");
        ai.network = { redirect: (request) => { if (!request.path.startsWith(path)) return undefined; if (request.isSecret) sent++; return other; } };
        await ai.call("list_projects");
        await ai.call("create_project", { name: `sent on ${isSignedIn} ${path.length}` });
      }
    }
    expectAtLeast(3, "requests with a secret that an answer has sent on", sent);
    expect(seen).toEqual([]);
  } finally {
    await other.stop();
  }
});

/** Law: a call that is cancelled before its turn has come does nothing. */
it("a call that was cancelled while it waited saves nothing", async () => {
  erd.write(makeProject("cancelled"));
  const ai = await erd.connect();
  await ai.call("read_schema", { project: "cancelled" });
  const add = (column: string, signal?: AbortSignal) => ai.call("edit_schema", { project: "cancelled", operations: [{ op: "add_column", table: "items", column, type: "date" }] }, signal);
  const cancel = new AbortController();
  let second: Promise<Reply> | undefined;
  ai.network = {
    before: async ({ isSave }) => {
      if (!isSave || second) return;
      second = add("second", cancel.signal);
      await new Promise((resolve) => { setTimeout(resolve, 20); });
      cancel.abort();
      await second;
    },
  };
  expect(readClaim(await add("first"))).toBe("saved");
  expect((await second!).isError).toBe(true);
  expect(readClaim(await add("third"))).toBe("saved");
  expect(find(erd.read("cancelled")!.diagram, "items")!.columns.map(({ name }) => name)).toEqual(["id", "first", "third"]);
});

/**
 * Law: a project that the answer calls created is in the list under its name and can be read. Else it is an error, and
 * nothing is there. In any case, those that were there are what they were, also the one that has the name already.
 */
it("a project gets just the name that it was given, or none", async () => {
  const ai = await erd.connect();
  erd.write(makeProject("a project of others"));
  const readAll = () => new Map(erd.list().map((own) => [own, JSON.stringify(erd.read(own))]));
  let [taken, refused] = [0, 0];
  const names = ["a project of others", "a", "0", "...", ".", "..", "../projects", "a/b", "a?b", "a#b", "%2e%2e", "a%20b", "a  b", "(1) [x] _-,.", "주문", "é", 'a"b', "a\\b", "__proto__", "constructor", "x".repeat(120), "x".repeat(121)];
  for (const name of names) {
    for (const [tool, args] of [["create_project", {}], ["create_project", { sql: "CREATE TABLE items (id integer);" }]] as [ToolName, Record<string, unknown>][]) {
      const before = readAll();
      const reply = await ai.call(tool, { name, ...args });
      const after = readAll();
      const added = [...after.keys()].filter((own) => !before.has(own));
      const label = `${JSON.stringify(name)}: ${reply.text}`;
      for (const [own, stored] of before) expect(after.get(own) === stored, `${JSON.stringify(own)} is as it was, ${label}`).toBe(true);
      if (before.has(name)) {
        refused++;
        expect([readClaim(reply), added], label).toEqual(["not saved", []]);
        continue;
      }
      expect([readClaim(reply) === "saved", reply.isError, added], label).toEqual(added.length > 0 ? [true, false, [name]] : [false, true, []]);
      expect((await ai.call("read_schema", { project: name })).isError, label).toBe(added.length === 0);
      taken += added.length;
    }
  }
  expectAtLeast(6, "names that a project can have", taken);
  expectAtLeast(6, "names that a project has already", refused);
});

it("the program works over its standard input and output", async () => {
  const outside = await ErdServer.start({ hasPort: true });
  outside.write(makeProject("shop"));
  try {
    const program = await startMcpProgram(outside);
    const { ai } = program;
    expectNoSecret("what the program prints at the start", program.errors(), ai.secrets);
    const inside = await erd.connect();
    const names = (await ai.listTools()).map(({ name }) => name).sort();
    expect(names).toEqual((await inside.listTools()).map(({ name }) => name).sort());
    expect(names.length).toBeGreaterThan(0);
    expect(readProjects(await ai.call("list_projects")).map(({ name }) => name)).toEqual(["shop"]);
    const read = await ai.call("read_schema", { project: "shop" });
    expect(readDescription(read).tables.map(({ name }) => name)).toEqual(["users", "orders", "items", "notes"]);
    expect(readClaim(await ai.call("edit_schema", { project: "shop", operations: [{ op: "add_column", table: "users", column: "more", type: "date" }] }))).toBe("saved");
    expect(find(outside.read("shop")!.diagram, "users")!.columns).toHaveLength(2);
    expectNoSecret("what the program prints", program.errors(), ai.secrets);
  } finally {
    await outside.stop();
  }
});

it("the program does not print its password when the server takes no more sign-ins", async () => {
  const outside = await ErdServer.start({ hasPort: true });
  outside.write(makeProject("shop"));
  try {
    const { ai, errors } = await startMcpProgram(outside);
    // Somebody else at this address has guessed too often.
    const signIn = () => fetch(`${outside.origin}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json", origin: outside.origin }, body: JSON.stringify({ password: "a guess" }) });
    let status = 0;
    for (let count = 0; status !== 429 && count < 30; count++) ({ status } = await signIn());
    expect(status, "the server takes no more").toBe(429);
    const before = JSON.stringify(outside.read("shop"));
    const calls: [ToolName, Record<string, unknown>][] = [["list_projects", {}], ["read_schema", { project: "shop" }], ["edit_schema", { project: "shop", operations: [{ op: "delete_table", table: "users" }] }]];
    for (const [tool, args] of calls) expect((await ai.call(tool, args)).isError, tool).toBe(true);
    expect(JSON.stringify(outside.read("shop")) === before, "nothing is stored").toBe(true);
    expectNoSecret("what the program prints", errors(), ai.secrets);
  } finally {
    await outside.stop();
  }
});

it("the program refuses wrong settings, and does not print a secret out of any", async () => {
  // No program can open an address with a password in it, or one that is none.
  const wrong = [...["http://", "https://", "ftp://", "", "//", "HTTP://"].flatMap((scheme) => [`${scheme}somebody:${SECRET}@erd.example/app`, `${scheme}${SECRET}@erd.example:99999`]), `http://erd example/${SECRET}`, `ftp://erd.example/${SECRET}`];
  const right = ["http://erd.example", "https://erd.example:8443/", `http://erd.example/?key=${SECRET}`, `http://erd.example/#${SECRET}`];
  let ran = 0;
  const run = async (APP_BASE_URL: string) => {
    const { output, errors, exitCode } = await runMcpProgram({ EDIT_PASSWORD: `${SECRET}Editor`, APP_BASE_URL });
    ran++;
    const label = APP_BASE_URL.replaceAll(SECRET, "...");
    expectNoSecret(label, `${output}\n${errors}`, [SECRET]);
    expect(output, `Standard output belongs to the protocol, ${label}`).toBe("");
    expect(errors, `what it tells people, ${label}`).not.toBe("");
    expect(exitCode === 0, `whether it starts with ${label}`).toBe(right.includes(APP_BASE_URL));
  };
  const all = [...wrong, ...right];
  // A few at a time, because each is a process of its own.
  for (let index = 0; index < all.length; index += 4) await Promise.all(all.slice(index, index + 4).map(run));
  expectAtLeast(18, "programs that ran", ran);
});
