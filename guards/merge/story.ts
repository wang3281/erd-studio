import { createRandom } from "../lib/random";
import { draw, editColumn, editRelation, editTable, readRelations, readTables, replaceWith, suggest, type Cardinality, type Diagram, type Place, type SQLDialect } from "../product/merge";
import { checkExport, checkMerge, lawOf } from "./check";
import { createColumn, createTable, findColumn, findTable, listChanges, tableOf, writeCreate, writeKey, type Change, type Column, type Database, type Key, type Table } from "./database";

/**
 * A story is what happens in the life of a diagram: the database changes, the
 * user draws, and now and then the SQL of the database is imported again. After
 * each import the diagram has to show the database and what the user drew.
 */
export interface Story {
  /** What was there before the first step. */
  start: World;
  steps: Step[];
}

export type Step =
  | { does: "change"; text: string; kind: string; change: Change }
  | { does: "draw"; text: string; kind: string; run(diagram: Diagram): Diagram | null }
  | { does: "import"; text: string; kind: string; form: Form };

/** `alter`: the statements of all changes. `create`: CREATE TABLE of every table. A list: CREATE TABLE of these, statements for the others. */
type Form = { created: "alter" | "create" | string[]; deletesLeftOut?: boolean };

const toImport = (form: Form): Step => {
  const how = typeof form.created === "string" ? `import as ${form.created.toUpperCase()}` : `import as CREATE of ${form.created.join(", ")}`;
  const text = `${how}${form.deletesLeftOut ? ", delete what is left out" : ""}`;
  return { does: "import", text, kind: typeof form.created === "string" ? text : text.replace(/ of .*?(?=,? delete|$)/, " of some"), form };
};

function createDatabase(): Database {
  const users = createTable("users", [createColumn("a", "INT", { isUnique: true }), createColumn("b", "INT")]);
  const orders = createTable("orders", [createColumn("a", "INT"), createColumn("b", "INT")]);
  return { tables: [users, orders], keys: [{ name: "orders_a_fk", child: orders.columns[1], parent: users.columns[0], actions: "" }] };
}

export interface World {
  /** The language of the SQL that the user imports. */
  dialect: SQLDialect;
  /** What the guard does not look at after an import, since another one does. */
  skips: readonly ("order" | "export")[];
  /** The database now. */
  database: Database;
  /** The database at the last import, which is what the diagram shows. */
  shown: Database;
  diagram: Diagram;
  statements: { table: string; kind: string; sql: string }[];
}

/** A diagram that was made from the SQL of the database. */
const NEW = ((database): World => ({
  dialect: "mysql",
  skips: [],
  database,
  shown: database,
  diagram: replaceWith(database.tables.map((table) => writeCreate(database, table, "mysql")).join("\n")).diagram,
  statements: [],
}))(createDatabase());

const begin = (start: World): World => ({ ...start, database: structuredClone(start.database), statements: [] });

/** Plays a story to its end or to the first import that goes wrong. Null if a step is not possible. */
export function play({ start, steps }: Story): string[] | null {
  const world = begin(start);
  for (const step of steps) {
    const problems = playStep(world, step);
    if (problems === null || problems.length > 0) return problems;
  }
  return [];
}

function playStep(world: World, step: Step): string[] | null {
  switch (step.does) {
    case "change": {
      const sql = step.change.run(world.database, world.dialect);
      if (sql === null) return null;
      world.statements.push({ table: step.text.split(":")[0], kind: step.kind, sql });
      return [];
    }
    case "draw": {
      const diagram = step.run(world.diagram);
      if (!diagram) return null;
      world.diagram = diagram;
      return [];
    }
    case "import": {
      const { created, deletesLeftOut } = step.form;
      const sql = writeScript(world, created);
      if (sql === null) return null;
      const before = world.diagram;
      const { after, messages, leftOut, problems } = checkMerge(before, sql, deletesLeftOut ? { deleteLeftOut: before.entities.map((_, index) => index) } : undefined);
      const expected = findExpected(world, created, deletesLeftOut ? leftOut : []);
      const kept = world.statements.filter(({ kind, table }) => kind === "drop table" && findTable(world.shown, table) && created === "alter" && !leftOut.includes(table)).map(({ table }) => table);
      const wrong = [
        ...compareFacts(expected, readFacts(after), messages.length > 0 ? findExcused(world, after) : null)
          .filter((text) => !kept.some((name) => text.includes(` ${name}`)) && !(world.skips.includes("order") && /column order/.test(text))),
        ...kept.map((name) => `result: does not say that it keeps a table that the SQL drops, ${name}`),
      ];
      world.diagram = after;
      const left = world.shown.tables.filter(({ name }) => !findTable(world.database, name) && after.entities.some((entity) => entity.name === name));
      world.shown = structuredClone({ tables: [...world.database.tables, ...left], keys: world.database.keys });
      world.statements = [];
      const all = [...problems, ...wrong, ...(messages.length > 0 || world.skips.includes("export") ? [] : checkExport(after))];
      // What the app has left out, it lacks from now on.
      return all.length === 0 && messages.length > 0 ? null : all;
    }
  }
}

/** One thing that a diagram shows, such as the type of a column. `about` is what it belongs to. */
interface Fact {
  kind: "table" | "table comment" | "column order" | "primary key" | "column" | "relation";
  about: string;
  is: string;
}

/**
 * The relations and tables that may be there although the SQL has taken them
 * away, when the app says that it has left out a part of the SQL.
 */
function findExcused({ diagram, statements }: World, after: Diagram): Set<string> {
  const oldIds = new Set([...diagram.entities, ...diagram.relations].map(({ id }) => id));
  const dropped = statements.filter(({ kind }) => kind === "drop key").map(({ sql }) => sql.replace(/^.* |;$/g, ""));
  const relations = after.relations.filter(({ id, name }) => oldIds.has(id) || (name && dropped.includes(name)));
  return new Set(readFacts({ ...after, relations }).filter(({ kind, about }) => kind === "relation" || (kind === "table" && diagram.entities.some(({ name }) => name === about))).map(toText));
}

const toText = ({ kind, about, is }: Fact) => `${kind} ${about} ${is}`;

/**
 * With `excused` the app has said that it left out a part of the SQL. It may do
 * that, but it must not make something up. What is wrong with a whole table is
 * not said again of its columns.
 */
function compareFacts(expected: Fact[], actual: Fact[], excused: Set<string> | null): string[] {
  const [expectedTexts, actualTexts] = [expected, actual].map((facts) => new Set(facts.map(toText)));
  const missing = expected.filter((fact) => !actualTexts.has(toText(fact)));
  const extra = actual.filter((fact) => !expectedTexts.has(toText(fact)));
  const wrong: { kind: string; about: string; text: string }[] = [];
  for (const { kind, about, is } of missing) {
    const at = extra.findIndex((fact) => fact.kind === kind && fact.about === about);
    const [other] = at < 0 ? [] : extra.splice(at, 1);
    if (!excused) wrong.push({ kind, about, text: other ? `result: another ${kind}, ${about} ${other.is} instead of ${is}` : `result: lacks a ${kind}, ${about} ${is}` });
  }
  for (const fact of extra) {
    const { kind, about, is } = fact;
    if (!excused || ((kind === "table" || kind === "relation") && !excused.has(toText(fact)))) wrong.push({ kind, about, text: `result: has another ${kind}, ${about} ${is}` });
  }
  const tables = wrong.filter(({ kind }) => kind === "table").map(({ about }) => about);
  return wrong.filter(({ kind, about }) => kind === "table" || !tables.includes(about.split(/[ .]/)[0])).map(({ text }) => text.trimEnd());
}

function writeScript({ dialect, database, shown, statements }: World, created: Form["created"]): string | null {
  if (created === "alter") return statements.map(({ sql }) => sql).join("\n");
  if (created === "create") return database.tables.map((table) => writeCreate(database, table, dialect)).join("\n");
  const tables = created.map((name) => findTable(database, name));
  if (tables.some((table) => !table)) return null;
  // The names in a new key are those at the end, so it comes last.
  const altered = statements.filter(({ table, kind }) => !created.includes(table) && kind !== "refer");
  const oldKeys = new Set(shown.keys.map((key) => `${key.name} ${key.child.uid} ${key.parent.uid}`));
  const keys = database.keys.filter((key) => !created.includes(tableOf(database, key.child).name) && !oldKeys.has(`${key.name} ${key.child.uid} ${key.parent.uid}`));
  return [
    ...altered.map(({ sql }) => sql),
    ...tables.map((table) => writeCreate(database, table!, dialect)),
    ...keys.map((key) => writeKey(database, key)),
  ].join("\n");
}

function readFacts(diagram: Diagram): Fact[] {
  const tables = readTables(diagram);
  const name = ([table, column]: Place) => `${tables[table]?.name}.${tables[table]?.columns[column]?.name}`;
  return [
    ...tables.flatMap(({ name: tableName, comment, columns, primaryKey }) => describeTable(tableName, comment, columns, primaryKey)),
    ...readRelations(diagram).map(({ child, parent, actions, name: keyName }) => describeLine(name(child), name(parent), actions, keyName)),
  ];
}

const list = (names: string[]) => `(${names.join(", ")})`;
const describeTable = (name: string, comment: string | undefined, columns: { name: string; definition: string; comment?: string }[], primaryKey: string[]): Fact[] => [
  { kind: "table", about: name, is: "" },
  { kind: "table comment", about: name, is: JSON.stringify(comment) ?? "none" },
  { kind: "column order", about: name, is: list(columns.map((column) => column.name)) },
  { kind: "primary key", about: name, is: list(primaryKey) },
  ...columns.map((column): Fact => ({ kind: "column", about: `${name}.${column.name}`, is: `${column.definition}${column.comment === undefined ? "" : ` ${JSON.stringify(column.comment)}`}` })),
];
const describeLine = (child: string, parent: string, actions: string, name: string | undefined): Fact =>
  ({ kind: "relation", about: `${child} -> ${parent}`, is: [actions, name && `(${name})`].filter(Boolean).join(" ") });

const defineColumn = ({ type, isRequired, isUnique, defaultValue }: Column) =>
  [type, ...(isRequired ? ["not null"] : []), ...(isUnique ? ["unique"] : []), ...(defaultValue === undefined ? [] : [`default ${defaultValue}`])].join(" ");

/**
 * What the diagram has to show after an import: the database after its changes,
 * the tables that it no longer has, unless they were `deleted`, and the lines
 * that the user drew for as long as both of their columns are there.
 */
function findExpected({ database, shown, diagram, statements }: World, created: Form["created"], deleted: string[]): Fact[] {
  const left = shown.tables.filter(({ name }) => !findTable(database, name) && !deleted.includes(name));
  const tables = [...database.tables, ...left];
  const nameOf = (column: Column) => `${tables.find(({ columns }) => columns.includes(column))!.name}.${column.name}`;
  /** Whether the SQL has a CREATE TABLE for it, and so all of its columns and keys. */
  const isCreated = (name: string) => findTable(database, name) !== undefined && (created === "create" || created.includes(name) ||
    statements.some((statement) => statement.kind === "create table" && statement.table === name));
  const names = readTables(diagram).map(({ name, columns }) => ({ table: name, columns: columns.map((column) => column.name) }));

  /** The column that a column of the diagram has become. CREATE TABLE only has names to tell that by. */
  const follow = ([tableIndex, columnIndex]: Place): Column | undefined => {
    const { table: name, columns } = names[tableIndex];
    const oldTable = findTable(shown, name);
    const now = tables.find((table) => table.name === name);
    const sameName = findColumn(now, columns[columnIndex]);
    if (isCreated(name)) return sameName;
    const uid = findColumn(oldTable, columns[columnIndex])?.uid;
    const isNew = sameName && !oldTable!.columns.some((column) => column.uid === sameName.uid);
    return now?.columns.find((column) => column.uid === uid) ?? (isNew ? sameName : undefined);
  };

  const wasShown = (key: Key) => shown.keys.some(({ name, child, parent }) => name === key.name && child.uid === key.child.uid && parent.uid === key.parent.uid);
  const lines: { child: Column; parent: Column; actions: string; name: string | undefined }[] = database.keys
    .filter((key) => isCreated(tableOf(database, key.child).name) || !wasShown(key))
    .map((key) => ({ ...key, actions: key.actions.toLowerCase() }));
  const inSQL = [...lines];
  readRelations(diagram).forEach(({ child, parent, actions, name, isFromSQL }, index) => {
    const [from, to] = [follow(child), follow(parent)];
    if (!from || !to) return;
    const table = names[child[0]].table;
    if (isFromSQL && findTable(database, table) && (isCreated(table) || !database.keys.some((key) => key.name === name))) return;
    // If the SQL has it too, that is one line. 1:1 does not say which end holds the key.
    const isOneToOne = diagram.relations[index].cardinality === "1:1";
    if (inSQL.some((key) => (key.child === from && key.parent === to) || (isOneToOne && key.child === to && key.parent === from))) return;
    lines.push({ child: from, parent: to, actions, name });
  });
  // SQL without a comment says nothing about the one that the user wrote.
  const written = new Map(readTables(diagram).flatMap(({ columns }, tableIndex) => columns.map((column, index) => [follow([tableIndex, index]), column.comment] as const)));
  const commentOf = (name: string) => readTables(diagram).find((table) => table.name === name)?.comment;
  return [
    ...tables.flatMap((table: Table) => describeTable(
      table.name,
      table.comment ?? commentOf(table.name),
      table.columns.map((column) => ({ ...column, definition: defineColumn(column), comment: column.comment ?? written.get(column) })),
      table.primaryKey.map(({ name }) => name),
    )),
    ...lines.map((line) => describeLine(nameOf(line.child), nameOf(line.parent), line.actions, line.name)),
  ];
}

// ---- Making stories ----

const CARDINALITIES: Cardinality[] = ["N:1", "1:N", "1:1"];

/** Everything that the user can draw or change in this diagram. */
export function listDrawings(diagram: Diagram): Step[] {
  const tables = readTables(diagram);
  const places = tables.flatMap((table, index) => table.columns.map((column, at) => ({ text: `${table.name}.${column.name}`, at: [index, at] as Place })));
  const find = (current: Diagram, text: string): Place | null => {
    const [tableName, columnName] = text.split(".");
    const table = current.entities.findIndex(({ name }) => name === tableName);
    const column = current.entities[table]?.columns.findIndex(({ name }) => name === columnName) ?? -1;
    return table < 0 || column < 0 ? null : [table, column];
  };
  const isJoined = (current: Diagram, a: Place, b: Place) =>
    readRelations(current).some(({ source, target }) => [[a, b], [b, a]].some((pair) => JSON.stringify([source, target]) === JSON.stringify(pair)));
  const steps: Step[] = [];
  for (const from of places) {
    for (const to of places) {
      if (from === to) continue;
      for (const cardinality of [...CARDINALITIES, "N:M" as const]) {
        for (const [verb, add] of [["draw", draw], ["take the suggestion", suggest]] as const) {
          steps.push({ does: "draw", kind: `${verb} ${cardinality}`, text: `${verb} ${from.text} -> ${to.text} ${cardinality}`, run(current) {
            const [source, target] = [find(current, from.text), find(current, to.text)];
            return source && target && !isJoined(current, source, target) ? add(current, source, target, cardinality) : null;
          } });
        }
      }
    }
  }
  tables.forEach(({ name }, index) => {
    steps.push({ does: "draw", kind: "write", text: `write a comment on ${name}`, run: (current) => (current.entities[index]?.name === name ? editTable(current, index, { comment: "by hand" }) : null) });
    steps.push({ does: "draw", kind: "colour", text: `colour ${name}`, run: (current) => (current.entities[index]?.name === name ? editTable(current, index, { headerColor: "#c81e1e" }) : null) });
  });
  for (const { text } of places) {
    steps.push({ does: "draw", kind: "write", text: `write a comment on ${text}`, run(current) {
      const place = find(current, text);
      return place && editColumn(current, place, { comment: "by hand" });
    } });
  }
  diagram.relations.forEach((_, index) => {
    for (const cardinality of CARDINALITIES) {
      steps.push({ does: "draw", kind: "edit cardinality", text: `edit relation ${index + 1}: ${cardinality}`, run: (current) =>
        (current.relations[index] && current.relations[index].cardinality !== cardinality ? editRelation(current, index, { cardinality }) : null) });
    }
    steps.push({ does: "draw", kind: "edit actions", text: `edit relation ${index + 1}: on delete cascade`, run: (current) =>
      (current.relations[index] ? editRelation(current, index, { onDelete: "CASCADE" }) : null) });
  });
  return steps;
}

export const toStep = (change: Change): Step => ({ does: "change", kind: change.kind, text: change.text, change });
export const IMPORTS = { alter: toImport({ created: "alter" }), create: toImport({ created: "create" }), createAndDelete: toImport({ created: "create", deletesLeftOut: true }) };

/** Every change alone, told in both ways. */
export function* tellSingleChanges(): Generator<Story> {
  for (const dialect of ["postgresql", "mysql"] as const) {
    for (const change of listChanges(NEW.database)) {
      // Both lead to the same diagram, so its export is looked at once.
      yield { start: { ...NEW, dialect, skips: ["export"] }, steps: [toStep(change), IMPORTS.alter] };
      yield { start: { ...NEW, dialect }, steps: [toStep(change), IMPORTS.create] };
    }
  }
}

/** A diagram with a key that came from the SQL, one that was drawn before the SQL had it, and one that was only drawn. The user has also written and coloured something. */
function makeDrawn(): World {
  const world = begin({ ...NEW, skips: ["order", "export"] });
  const find = (steps: Step[], text: string) => steps.find((step) => step.text === text)!;
  for (const step of [
    find(listDrawings(world.diagram), "draw orders.b -> users.id N:1"),
    find(listDrawings(world.diagram), "draw users.b -> orders.id N:1"),
    ...["colour orders", "write a comment on users", "write a comment on orders.b"].map((text) => find(listDrawings(world.diagram), text)),
    find(listChanges(world.database).map(toStep), "orders: refer b to users.id"),
    IMPORTS.create,
  ]) {
    if (playStep(world, step)?.length !== 0) throw new Error(`The start goes wrong at: ${step.text}`);
  }
  return world;
}
let drawn: World | undefined;
const getDrawn = (): World => (drawn ??= makeDrawn());

/** Every two changes after which a name can mean another column or key than before, in all ways to tell them. */
export function* tellPairsOfChanges(): Generator<Story> {
  const isNaming = ({ kind, text }: Change) => /^(?:add|drop|rename|refer|drop key)$/.test(kind) && !/ (?:on|not|default) | d\b/.test(`${text} `);
  const start = getDrawn();
  for (const first of listChanges(start.database).filter(isNaming)) {
    const changed = structuredClone(start.database);
    if (first.run(changed, "mysql") === null) continue;
    for (const second of listChanges(changed).filter(isNaming)) {
      if (second.run(structuredClone(changed), "mysql") === null) continue;
      for (const form of [IMPORTS.alter, IMPORTS.create, toImport({ created: ["orders"] })]) {
        yield { start, steps: [toStep(first), toStep(second), form] };
      }
    }
  }
}

/** A random story with one or two imports, and what goes wrong in it. */
export function tellStory(seed: number): { story: Story; problems: string[] } {
  const random = createRandom(seed);
  const dialect = random.pick(["postgresql", "mysql", "mysql"] as const);
  const start: World = { ...(random.below(2) === 0 ? NEW : getDrawn()), dialect, skips: ["order"] };
  const world = begin(start);
  const steps: Step[] = [];
  /** Picks a kind first, so that a kind with many forms does not come more often. */
  const take = (choices: Step[]) => {
    const kinds = [...new Set(choices.map(({ kind }) => kind))];
    // Two steps with the same name in them can get in each other's way.
    const recent = steps.at(-1)?.text.match(/\b(?:id|[a-d])\b/g) ?? [];
    for (let tries = 0; tries < 20; tries++) {
      const kind = random.pick(kinds);
      const ofKind = choices.filter((choice) => choice.kind === kind);
      const related = ofKind.filter(({ text }) => recent.some((name) => new RegExp(`\\b${name}\\b`).test(text)));
      const step = random.pick(related.length > 0 && random.below(2) === 0 ? related : ofKind);
      const copy = { ...world, database: structuredClone(world.database), statements: [...world.statements] };
      if (playStep(copy, step) === null) continue;
      Object.assign(world, copy);
      steps.push(step);
      return;
    }
  };
  const rounds = 1 + random.below(2);
  for (let round = 0; round < rounds; round++) {
    for (let count = random.below(3); count > 0; count--) take(listDrawings(world.diagram));
    for (let count = 1 + random.below(3); count > 0; count--) take(listChanges(world.database).map(toStep));
    const names = world.database.tables.map(({ name }) => name);
    const some = names.filter(() => random.below(2) === 0);
    const step = random.pick([IMPORTS.alter, IMPORTS.create, IMPORTS.createAndDelete, toImport({ created: some.length > 0 ? some : names.slice(0, 1) })]);
    steps.push(step);
    const problems = playStep(world, step);
    if (problems?.length !== 0) return { story: { start, steps }, problems: problems ?? [] };
  }
  return { story: { start, steps }, problems: [] };
}

// ---- Finding the shortest story ----

const kindOf = (steps: Step[]) => steps.map(({ kind }) => kind).join(" | ");

/**
 * Finds the shortest stories that break the same laws as this one. They are kept
 * by the kinds of their steps, because the names in them say nothing new.
 */
export class Faults {
  /** By the law, and then by the kinds of the steps. */
  private readonly found = new Map<string, Map<string, { steps: Step[]; text: string }>>();

  add({ start, steps }: Story, problems: string[]): void {
    for (const law of new Set(problems.map(lawOf))) {
      const known = this.found.get(law) ?? new Map<string, { steps: Step[]; text: string }>();
      this.found.set(law, known);
      const findProblem = (part: Step[]) => play({ start, steps: part })?.find((problem) => lawOf(problem) === law);
      // Without one step of each fault that is found, the rest can still show another one.
      for (let rest = steps, problem = findProblem(rest); problem !== undefined; problem = findProblem(rest)) {
        const cause = [...known.values()].map((other) => pickKinds(rest, other.steps)).find((part) => part && findProblem(part)) ?? shorten(rest, (part) => findProblem(part) !== undefined);
        const kind = kindOf(cause);
        if (!known.has(kind)) known.set(kind, { steps: cause, text: [`${findProblem(cause)}  (${start.dialect}${start.diagram === drawn?.diagram ? ", with drawn relations" : ""})`, ...cause.map(({ text }) => `    ${text}`)].join("\n") });
        const culprit = cause.find(({ does }) => does !== "import");
        if (!culprit) break;
        rest = rest.filter((step) => step !== culprit);
      }
    }
  }

  list = (): string[] => [...this.found.values()].flatMap((known) => [...known.values()].map(({ text }) => text)).sort();
}

/** The steps of a story that are of the same kinds as `pattern`, in that order. Null if there are none. */
function pickKinds(steps: Step[], pattern: Step[]): Step[] | null {
  const picked: Step[] = [];
  let at = steps.length;
  for (const { kind, does } of pattern.toReversed()) {
    do at--; while (at >= 0 && steps[at].kind !== kind && !(does === "import" && steps[at].does === "import"));
    if (at < 0) return null;
    picked.unshift(does === "import" ? pattern[pattern.length - 1 - picked.length] : steps[at]);
  }
  return picked;
}

/** Takes steps away for as long as `isBroken` stays true. */
function shorten(steps: Step[], isBroken: (steps: Step[]) => boolean): Step[] {
  for (let length = Infinity; steps.length < length;) {
    length = steps.length;
    for (let index = steps.length - 1; index >= 0; index--) {
      const shorter = steps.toSpliced(index, 1);
      if (isBroken(shorter)) steps = shorter;
      else if (steps[index].does === "import") {
        steps = [IMPORTS.alter, IMPORTS.create].filter(({ kind }) => kind !== steps[index].kind).map((step) => steps.with(index, step)).find(isBroken) ?? steps;
      }
    }
  }
  return steps;
}
