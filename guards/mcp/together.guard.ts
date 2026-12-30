import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { createRandom } from "../lib/random";
import {
  ErdServer, createColumn, createDiagram, createEntity, readClaim, readDescription, readProjects, runMcpProgram, spread, startMcpProgram, type AI, type Diagram, type Network, type Reply, type Table, type ToolName,
} from "../product/mcp";
import { toText } from "./others";
import { checkEnds, checkPlaces } from "./story";

let erd: ErdServer;
beforeAll(async () => { erd = await ErdServer.start(); });
afterAll(() => erd.stop());

const table = (name: string, comment?: string) => createEntity({ name, comment, columns: [createColumn({ name: "id", type: "integer", isPrimaryKey: true, nullable: false })] });
const makeProject = (name: string): Diagram => spread(createDiagram(name, [table("users"), table("orders"), table("items"), table("notes")]));
const setTable = (name: string, more: Partial<Table>) => (diagram: Diagram): Diagram => ({ ...diagram, entities: diagram.entities.map((own) => (own.name === name ? { ...own, ...more } : own)) });
const find = ({ entities }: Diagram, name: string) => entities.find((own) => own.name === name);

/** The texts in which a secret would be found, also in the form that some headers use. */
const holds = (text: string, secret: string) => [secret, Buffer.from(secret).toString("base64").slice(0, -4), encodeURIComponent(secret), secret.slice(0, 10)].some((form) => form.length >= 6 && text.toLowerCase().includes(form.toLowerCase()));
/** Fails without showing the secret or the text. */
function expectNoSecret(label: string, text: string, secrets: readonly string[]): void {
  if (secrets.some((secret) => holds(text, secret))) expect.fail(`${label}: a secret is in the text`);
}

// ---- At the same time ----

/** One change of an AI: what it calls, and whether the project has it. */
interface Task { call: [ToolName, Record<string, unknown>]; isThere: (diagram: Diagram) => boolean }

/** Changes that touch nothing that somebody else touches. `label` is in the name of everything new. */
const TASKS: ((project: string, label: string, own: string) => Task)[] = [
  (project, label) => ({ call: ["edit_schema", { project, operations: [{ op: "add_table", table: `t_${label}`, columns: [{ name: "id", type: "integer" }] }] }], isThere: (now) => !!find(now, `t_${label}`) }),
  (project, label, own) => ({ call: ["edit_schema", { project, operations: [{ op: "add_column", table: own, column: `c_${label}`, type: "integer" }] }], isThere: (now) => !!find(now, own)?.columns.some(({ name }) => name === `c_${label}`) }),
  (project, label) => ({ call: ["import_sql", { project, sql: `CREATE TABLE s_${label} (id integer PRIMARY KEY, user_id integer REFERENCES users (id));` }], isThere: (now) => now.relations.some(({ sourceEntityId, targetEntityId }) => [sourceEntityId, targetEntityId].includes(find(now, `s_${label}`)?.id ?? "")) }),
  (project, label) => ({ call: ["edit_schema", { project, operations: [{ op: "add_table", table: `r_${label}`, columns: [{ name: "id", type: "integer" }] }, { op: "add_relation", table: `r_${label}`, column: "id", to_table: "users" }] }], isThere: (now) => now.relations.some(({ sourceEntityId, targetEntityId }) => [sourceEntityId, targetEntityId].includes(find(now, `r_${label}`)?.id ?? "")) }),
];

async function workTogether(seed: number): Promise<{ problems: string[]; saved: number; order: string[]; conflicts: number }> {
  const random = createRandom(seed);
  const name = `together ${seed}`;
  const start = makeProject(name);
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
  await erd.mix(random, () => Promise.all([
    ...plans.map(async ({ ai, tasks, isParallel, undoes }) => {
      const own: typeof done = [];
      const run = async (task: Task) => { own.push({ task, reply: await ai.call(...task.call), isUndone: false }); };
      if (isParallel) await Promise.all(tasks.map(run));
      else for (const task of tasks) await run(task);
      if (undoes) {
        undos.push(await ai.call("undo_last_change", { project: name }));
        own.at(-1)!.isUndone = true;
      }
      done.push(...own);
    }),
    (async () => {
      await person.open(name);
      for (let step = 1; step <= 3; step++) {
        person.change(setTable("notes", { comment: `Said ${step}` }));
        if (step === 2) person.change(setTable("users", { headerColor: "#123456" }));
        await person.save();
      }
    })(),
  ]));
  const { diagram } = erd.read(name)!;
  const problems = [
    ...[...done.map(({ reply }) => reply), ...undos].filter((reply) => readClaim(reply) !== "saved").map(({ tool, text }) => `together: ${tool} does not save, ${text}`),
    ...done.filter(({ task, isUndone }) => task.isThere(diagram) === isUndone).map(({ task, isUndone }) => `together: ${isUndone ? "an undone change is still there" : "a saved change is lost"}, ${JSON.stringify(task.call)}`),
    ...find(diagram, "notes")?.comment === "Said 3" && find(diagram, "users")?.headerColor === "#123456" ? [] : ["together: what the person saved is lost"],
    ...start.entities.filter(({ id }) => !diagram.entities.some((own) => own.id === id)).map((own) => `together: a table is lost, ${own.name}`),
    ...diagram.entities.length === new Set(diagram.entities.map((own) => own.name)).size ? [] : ["together: a change was made twice"],
    ...checkEnds(diagram),
    // The tables that were there can grow, but the new ones look for a place.
    ...checkPlaces(createDiagram(name), { ...diagram, entities: diagram.entities.filter((own) => !find(start, own.name)) }, false),
  ];
  for (const ai of ais) {
    for (const { text } of [...done.map(({ reply }) => reply), ...undos]) expectNoSecret("an answer", text, ai.secrets);
    await ai.close();
  }
  return { problems, saved: done.length, order, conflicts };
}

/** Law: what several people and AIs do at the same time to different things all stays. */
it("two AIs and a person work at the same time and nothing is lost", async () => {
  const found = new Map<string, string>();
  const seen = { saved: 0, conflicts: 0 };
  for (let seed = 1; seed <= 60; seed++) {
    const { problems, saved, conflicts } = await workTogether(seed);
    seen.saved += saved;
    seen.conflicts += conflicts;
    for (const problem of problems) if (!found.has(problem.split(",")[0])) found.set(problem.split(",")[0], `${problem}  (seed ${seed})`);
  }
  expectAtLeast(400, "changes", seen.saved);
  expectAtLeast(100, "saves that came too late", seen.conflicts);
  await expectOnlyKnown("together", [...found.values()]);
});

it("the same seed gives the same order", async () => {
  for (const seed of [101, 102, 103]) {
    const { order } = await workTogether(seed);
    expectAtLeast(15, "requests", order.length);
    expect((await workTogether(seed)).order).toEqual(order);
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

/** What goes wrong at one request. `mustSave`: the call can still do its work, so it has to. `isSignedIn`: it has used a session before. */
type Trouble = { isSignedIn?: boolean; mustSave?: boolean; before?: (project: string, ai: AI) => "cut off" | void; after?: () => "cut off"; isAlways?: boolean };
const say = (project: string) => { const stored = erd.read(project); if (stored) erd.write(setTable("notes", { comment: "Said by somebody" })(setTable("notes", { headerColor: `#${String(++says).padStart(6, "0")}` })(stored.diagram))); };
let says = 0;
const TROUBLES: Record<string, Trouble> = {
  "nothing": { mustSave: true },
  "the request is lost": { before: () => "cut off" },
  "the answer is lost": { after: () => "cut off" },
  "somebody else saves": { mustSave: true, before: (project) => say(project) },
  "somebody else saves each time": { isAlways: true, before: (project) => say(project) },
  "the session ends": { isSignedIn: true, mustSave: true, before: (_project, ai) => ai.expireSession() },
  "somebody deletes the project": { before: (project) => erd.remove(project) },
};

/** Law: an answer says what is stored. If it cannot know, it says neither, and the next call sees what is there. */
describe("what an answer claims is so, whatever happens on the way", () => {
  it.each(Object.entries(TRIALS))("%s", async (what, { first, call: [tool, args], isDone }) => {
    const problems = new Set<string>();
    const seen = { claims: 0, unknown: 0 };
    let trials = 0;
    /** How many requests the call sends without trouble, which comes first. */
    let sent = 1;
    for (const [trouble, { isSignedIn, mustSave, before, after, isAlways }] of Object.entries(TROUBLES)) {
      for (let at = 1; at <= (isAlways ? 1 : sent); at++) {
        const project = `trouble ${what} ${trouble} ${at}`;
        const report = (law: string) => problems.add(`${law}, ${tool}: ${trouble} at request ${at}`);
        if (tool !== "create_project") erd.write(makeProject(project));
        const ai = await erd.connect();
        const run = ([name, more]: [ToolName, Record<string, unknown>]) => ai.call(name, { ...(name === "create_project" ? { name: project } : { project }), ...more });
        if (isSignedIn) await ai.call("list_projects");
        if (first) await run(first);
        const isDoneBefore = isDone(erd.read(project)?.diagram ?? null);
        expect(isDoneBefore).toBe(false);
        let count = 0;
        const isHere = () => count === at || isAlways;
        ai.network = { before: () => { count++; return isHere() ? before?.(project, ai) : undefined; }, after: () => (isHere() ? after?.() : undefined) };
        const own = erd.read(project);
        const reply = await run([tool, args]);
        sent = Math.max(sent, isAlways ? 0 : count);
        ai.network = {};
        trials++;
        expectNoSecret(`${tool}: ${trouble}`, reply.text, ai.secrets);
        const stored = erd.read(project);
        const claim = readClaim(reply);
        seen[claim === "unknown" ? "unknown" : "claims"]++;
        const isMade = isDone(stored?.diagram ?? null);
        if (claim === "saved" && !isMade && stored) report("truth: says saved, and it is not");
        if (claim === "not saved" && isMade) report("truth: says not saved, and it is");
        if (!isMade && stored && own && !trouble.startsWith("somebody else") && toText(stored.diagram) !== toText(own.diagram)) report("truth: changes something else");
        if (mustSave && claim !== "saved") report("does its work: gives up");
        if (trouble.startsWith("somebody else") && stored && own && find(stored.diagram, "notes")!.comment !== "Said by somebody" && count >= at) report("others: loses what somebody else has saved");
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
        }
        await ai.close();
      }
    }
    expectAtLeast(12, "calls", trials);
    expectAtLeast(10, "claims", seen.claims);
    expectAtLeast(2, "answers that claim nothing", seen.unknown);
    await expectOnlyKnown(`together-${what.replaceAll(/[ _]/g, "-")}`, [...problems]);
  });
});

// ---- Secrets, and the program itself ----

const SECRET = "ZqCanaryPasswordQz";

it("no answer holds a password that is wrong or odd", async () => {
  erd.write(makeProject("secrets"));
  let answers = 0;
  for (const password of [SECRET, ` ${SECRET}`, `${SECRET}\nsecond`, `${SECRET}\u0000`, `${SECRET}€고객`, `"${SECRET}"`, `%41${SECRET}`, `${SECRET.repeat(200)}`, null]) {
    const ai = await erd.connect({ password });
    const calls: [ToolName, Record<string, unknown>][] = [["list_projects", {}], ["read_schema", { project: "secrets" }], ["edit_schema", { project: "secrets", operations: [{ op: "delete_table", table: "users" }] }], ["create_project", { name: "by a stranger" }], ["undo_last_change", { project: "secrets" }]];
    for (const [tool, args] of calls) {
      const { text, isError } = await ai.call(tool, args);
      answers++;
      if (tool !== "undo_last_change") expect(isError, `${tool} without the password`).toBe(true);
      expectNoSecret(`${tool} with ${JSON.stringify(password?.replaceAll(SECRET, "..."))}`, text, [SECRET]);
    }
    await ai.close();
  }
  expectAtLeast(40, "answers", answers);
  expect(erd.read("secrets")!.diagram.entities).toHaveLength(4);
  expect(erd.list()).not.toContain("by a stranger");
});

it("the program works over its standard input and output", async () => {
  const outside = await ErdServer.start({ hasPort: true });
  outside.write(makeProject("shop"));
  const { ai, errors } = await startMcpProgram(outside);
  try {
    const inside = await erd.connect();
    const names = (await ai.listTools()).map(({ name }) => name).sort();
    expect(names).toEqual((await inside.listTools()).map(({ name }) => name).sort());
    expect(names.length).toBeGreaterThan(0);
    await inside.close();
    expect(readProjects(await ai.call("list_projects")).map(({ name }) => name)).toEqual(["shop"]);
    const read = await ai.call("read_schema", { project: "shop" });
    expect(readDescription(read).tables.map(({ name }) => name)).toEqual(["users", "orders", "items", "notes"]);
    expect(readClaim(await ai.call("edit_schema", { project: "shop", operations: [{ op: "add_column", table: "users", column: "more", type: "date" }] }))).toBe("saved");
    expect(find(outside.read("shop")!.diagram, "users")!.columns).toHaveLength(2);
    expectNoSecret("what the program prints", `${errors()}${read.text}`, ai.secrets);
  } finally {
    await ai.close();
    await outside.stop();
  }
});

it("the program does not print a secret out of its settings", async () => {
  const addresses = ["http://", "https://", "ftp://", "", "//", "HTTP://"].flatMap((scheme) => [`${scheme}somebody:${SECRET}@erd.example/app`, `${scheme}${SECRET}@erd.example:99999`]);
  const settings: Record<string, string>[] = [{ APP_BASE_URL: "http://erd.example" }, ...[...addresses, `http://erd.example/?key=${SECRET}`, `http://erd.example/#${SECRET}`, `http://erd example/${SECRET}`].map((APP_BASE_URL) => ({ APP_BASE_URL }))];
  const run = async (env: Record<string, string>) => {
    const { output, errors } = await runMcpProgram({ EDIT_PASSWORD: `${SECRET}Editor`, ...env });
    expect(output, "Standard output belongs to the protocol").toBe("");
    expect(errors, "what it tells people").not.toBe("");
    expectNoSecret(JSON.stringify(env).replaceAll(SECRET, "..."), errors, [SECRET]);
  };
  // A few at a time, because each is a process of its own.
  for (let index = 0; index < settings.length; index += 4) await Promise.all(settings.slice(index, index + 4).map(run));
  expectAtLeast(10, "settings", settings.length);
});
