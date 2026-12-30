import { createRandom } from "../lib/random";
import { boxOf, readChanges, readClaim, readDescription, type AI, type Diagram, type ErdServer, type Names, type Reply, type Table } from "../product/mcp";
import { DEFAULTS, Ledger, missingFrom, type NewColumn, type Operation, type OwnColumn, type OwnRelation, type OwnTable } from "./ledger";

export type Random = ReturnType<typeof createRandom>;

// ---- What is there at the start ----

const column = (name: string, type = "integer", more: Partial<OwnColumn> = {}): OwnColumn => ({ name, type, isRequired: false, isUnique: false, isCounter: false, ...more });
const id = (more: Partial<OwnColumn> = {}) => column("id", "integer", { isRequired: true, ...more });
const table = (name: string, columns: OwnColumn[], more: Partial<OwnTable> = {}): OwnTable => ({ name, columns, key: columns.filter(({ name: own }) => own === "id"), ...more });
const relate = (child: OwnColumn, parent: OwnColumn, more: Partial<OwnRelation> = {}): OwnRelation => ({ child, parent, cardinality: "N:1", isConfirmed: true, ...more });

/** A project that people have drawn, imported and got suggestions for. */
function drawShop(): Ledger {
  const users = table("users", [id({ isCounter: true }), column("email", "varchar(50)", { isUnique: true, isRequired: true }), column("boss id")], { comment: "고객", color: "#1d4ed8", domain: "People" });
  const orders = table("Orders", [id(), column("user_id"), column("coupon"), column("state", "varchar(50)", { defaultValue: "'new'" })], { status: "existing" });
  const lines = table("order lines", [column("order_id", "integer", { isRequired: true }), column("place", "integer", { isRequired: true }), column("note", "varchar(50)", { comment: "Written by hand" })]);
  // The key has another order than the columns.
  lines.key = [lines.columns[1], lines.columns[0]];
  const coupons = table("쿠폰", [id(), column("owner"), column("old", "bigint", { hasOwnMark: true })]);
  return Object.assign(new Ledger(), {
    tables: [users, orders, lines, coupons],
    relations: [
      relate(orders.columns[1], users.columns[0], { onDelete: "CASCADE" }), relate(lines.columns[0], orders.columns[0], { startsAtParent: true }),
      relate(users.columns[2], users.columns[0]), relate(orders.columns[2], coupons.columns[0], { cardinality: "1:1", startsAtParent: true }),
      relate(coupons.columns[1], users.columns[0], { isConfirmed: false }), relate(orders.columns[0], coupons.columns[1], { cardinality: "N:M" }),
      relate(lines.columns[1], coupons.columns[0], { isConfirmed: false }),
    ],
  });
}

/** Tables of two database schemas, which have the same names. */
function drawTwins(): Ledger {
  const [first, second] = ["shop", "archive"].map((comment) => table("users", [id(), column("name", "varchar(50)"), column("friend")], { comment }));
  const orders = table("orders", [id(), column("user_id"), column("former_user_id")]);
  return Object.assign(new Ledger(), {
    tables: [first, orders, second],
    relations: [relate(orders.columns[1], first.columns[0]), relate(orders.columns[2], second.columns[0], { isConfirmed: false, startsAtParent: true })],
  });
}

/** Tables with nothing but a key. */
export const drawPlain = (names: string[]): Ledger => Object.assign(new Ledger(), { tables: names.map((name) => table(name, [id()])) });

export const STARTS = { "an empty project": () => new Ledger(), "a project of other people": drawShop, "two tables with one name": drawTwins };
export type StartName = keyof typeof STARTS;

export interface Story { start: StartName; calls: Operation[][] }

// ---- Making stories ----

const TABLE_NAMES = ["items", "shop", "Order Items", "select", "주문", "회원ID", "UserAccounts", "a-b", 'say "hi"', "back`tick", "it's", "2020", "x.y", "payments", "audit_log", "tags"];
const COLUMN_NAMES = ["id", "user_id", "group", "Order", "이름", "createdAt", "order date", "a.b", 'q"uote', "b`tick", "state", "parent_id", "amount", "-1", "ref"];
const COMMENTS = ["", "고객", "it's", 'a "quoted" word', "-- no comment; really", "two\nlines", "100% sure\\", "$1 {a} [b]"];
const ACTIONS = ["CASCADE", "RESTRICT", "NO ACTION", "SET NULL", "SET DEFAULT", "NONE"] as const;
const KINDS = ["add_table", "add_table", "add_table", "update_table", "delete_table", "add_column", "add_column", "add_column", "update_column", "update_column", "update_column", "delete_column",
  "add_relation", "add_relation", "add_relation", "update_relation", "update_relation", "delete_relation", "auto_layout"];
const MISSING = "nowhere";
/** In one call. */
const MOST_OPERATIONS = 12;

const some = (random: Random, chance = 0.4) => random.next() < chance;

function pickColumnFields(random: Random, type: string): Partial<NewColumn> {
  return {
    ...(some(random, 0.3) ? { nullable: some(random, 0.5) } : {}), ...(some(random, 0.2) ? { unique: some(random, 0.7) } : {}), ...(some(random, 0.1) ? { auto_increment: some(random, 0.7) } : {}),
    ...(some(random, 0.3) ? { default: random.pick([...DEFAULTS[type] ?? [], ""]) } : {}), ...(some(random, 0.2) ? { comment: random.pick(COMMENTS) } : {}),
  };
}
function pickTableFields(random: Random): Partial<Operation> {
  return {
    ...(some(random, 0.3) ? { comment: random.pick(COMMENTS) } : {}), ...(some(random, 0.3) ? { domain: random.pick(["", "Sales", "창고", "People"]) } : {}),
    ...(some(random, 0.3) ? { color: random.pick(["", "#c81e1e", "#00FF7f"]) } : {}), ...(some(random, 0.3) ? { status: random.pick(["none", "new", "existing", "modified", "deprecated"]) } : {}),
  };
}

/** An operation that fits what is there, or null if nothing does. */
function propose(random: Random, ledger: Ledger): Operation | null {
  const op = random.pick(KINDS);
  const types = Object.keys(DEFAULTS);
  // Two integers fit each other, so that relations between them are possible.
  const pickType = () => (some(random, 0.6) ? "integer" : random.pick(types));
  const own = ledger.tables.length > 0 ? random.pick(ledger.tables) : undefined;
  const at = own && own.columns.length > 0 ? random.pick(own.columns) : undefined;
  const name = own && ledger.nameOf(own);
  const pickPlace = () => (some(random, 0.3) && own!.columns.length > 0 ? { after: random.pick(["", ...own!.columns.map((other) => other.name)]) } : {});
  if (op === "add_table") {
    const names = [...new Set([...some(random, 0.8) ? ["id"] : [], ...Array.from({ length: random.below(5) }, () => random.pick(COLUMN_NAMES))])];
    const columns = names.map((own): NewColumn => {
      const type = own === "id" ? "integer" : pickType();
      const isKey = own === "id" ? some(random, 0.9) : some(random, 0.1);
      const { nullable, ...fields } = pickColumnFields(random, type);
      return { name: own, type, ...fields, ...(isKey ? { primary_key: true } : { ...(nullable === undefined ? {} : { nullable }), ...(some(random, 0.1) ? { primary_key: false } : {}) }) };
    });
    return { op, table: random.pick(TABLE_NAMES), ...pickTableFields(random), ...(columns.length > 0 ? { columns } : {}) };
  }
  if (op === "auto_layout") return { op };
  if (!own) return null;
  if (op === "delete_table") return some(random, 0.5) ? { op, table: name } : null;
  if (op === "update_table") {
    const fields = { ...pickTableFields(random), ...(some(random, 0.3) ? { new_name: random.pick(TABLE_NAMES) } : {}) };
    return Object.keys(fields).length > 0 ? { op, table: name, ...fields } : null;
  }
  if (op === "add_column") {
    const type = pickType();
    return { op, table: name, column: random.pick(COLUMN_NAMES), type, ...pickColumnFields(random, type), ...(some(random, 0.1) ? { primary_key: true, nullable: undefined } : {}), ...pickPlace() };
  }
  if (!at) return null;
  if (op === "delete_column") return some(random, 0.6) ? { op, table: name, column: at.name } : null;
  if (op === "update_column") {
    const type = some(random, 0.3) ? pickType() : undefined;
    const fields = {
      ...(type ? { type } : {}), ...pickColumnFields(random, type ?? at.type), ...(some(random, 0.3) ? { new_name: random.pick(COLUMN_NAMES) } : {}),
      ...(some(random, 0.15) ? { primary_key: some(random, 0.6) } : {}), ...pickPlace(),
    };
    return Object.keys(fields).length > 0 ? { op, table: name, column: at.name, ...fields } : null;
  }
  const extras: Partial<Operation> = {
    ...(some(random, 0.4) ? { cardinality: random.pick(["N:1", "1:1", "1:1", "N:M"] as const) } : {}),
    ...(some(random, 0.3) ? { on_delete: random.pick(ACTIONS) } : {}), ...(some(random, 0.2) ? { on_update: random.pick(ACTIONS) } : {}),
  };
  const nameEnds = (child: OwnColumn, parent: OwnColumn): Operation => {
    const target = ledger.ownerOf(parent);
    const isDefault = target.key.length === 1 && target.key[0] === parent;
    return { op, table: ledger.nameOf(ledger.ownerOf(child)), column: child.name, to_table: ledger.nameOf(target), ...(isDefault && some(random, 0.6) ? {} : { to_column: parent.name }) };
  };
  const suggested = ledger.relations.filter(({ isConfirmed, isOptional }) => isConfirmed === false && !isOptional);
  if (op === "add_relation") {
    if (suggested.length > 0 && some(random, 0.3)) {
      const { child, parent } = random.pick(suggested);
      return { ...(some(random, 0.7) ? nameEnds(child, parent) : nameEnds(parent, child)), ...extras };
    }
    const target = random.pick(ledger.tables);
    const parent = target.key.length === 1 && some(random, 0.7) ? target.key[0] : target.columns.length > 0 ? random.pick(target.columns) : undefined;
    return parent ? { ...nameEnds(at, parent), ...extras } : null;
  }
  if (ledger.relations.length === 0) return null;
  const { child, parent } = random.pick(ledger.relations);
  if (op === "delete_relation") return some(random, 0.6) ? nameEnds(child, parent) : null;
  return Object.keys(extras).length > 0 ? { ...nameEnds(child, parent), ...extras } : null;
}

/** An operation that cannot be right for this project: something that is not there, a name that is taken, or a field that is missing. Some have a field too many, or a key column that can be NULL, of which the description says nothing. */
function proposeWrong(random: Random, ledger: Ledger): Operation {
  const own = ledger.tables.length > 0 ? random.pick(ledger.tables) : undefined;
  const at = own?.columns.length ? random.pick(own.columns) : undefined;
  const names = own && { table: ledger.nameOf(own) };
  const key = { name: "id", type: "integer", primary_key: true };
  // Without `to_column` it is the primary key, which has to be one column.
  const isManyOrNone = (table: OwnTable) => table.key.length !== 1;
  const unnamed = [
    ...(names && at ? ledger.tables.filter(isManyOrNone).map((parent): Operation => ({ op: "add_relation", ...names, column: at.name, to_table: ledger.nameOf(parent) })) : []),
    ...ledger.relations.filter(({ parent }) => isManyOrNone(ledger.ownerOf(parent))).flatMap(({ child, parent }): Operation[] => {
      const ends = { table: ledger.nameOf(ledger.ownerOf(child)), column: child.name, to_table: ledger.nameOf(ledger.ownerOf(parent)) };
      return [{ op: "delete_relation", ...ends }, { op: "update_relation", ...ends, on_delete: "CASCADE" }];
    }),
  ];
  if (unnamed.length > 0 && some(random, 0.3)) return random.pick(unnamed);
  return random.pick<Operation>([
    { op: "delete_table", table: MISSING }, { op: "auto_layout", table: MISSING }, { op: "add_table", table: MISSING, columns: [key, key] }, { op: "add_table", table: MISSING, columns: [{ ...key, nullable: true }] }, { op: "add_table" }, { op: "add_relation", table: MISSING, column: "id", to_table: MISSING },
    ...(names ? [
      { op: "add_table", table: own.name }, { op: "add_table", table: own.name, columns: [key] }, { op: "update_column", ...names, column: MISSING, comment: "x" }, { op: "delete_column", ...names, column: MISSING },
      { op: "add_column", ...names, column: MISSING }, { op: "delete_table", ...names, column: MISSING }, { op: "update_table", ...names, comment: "x", type: "date" }, { op: "add_column", ...names, column: MISSING, type: "date", nullable: true, primary_key: true }, { op: "update_table", table: MISSING, comment: "x" }, { op: "add_column", ...names, column: "new", type: "date", after: MISSING }, { op: "add_relation", ...names, column: MISSING, to_table: names.table, to_column: MISSING },
      ...ledger.tables.filter((other) => other.name !== own.name).map((other) => ({ op: "update_table", ...names, new_name: other.name })),
    ] : []),
    ...(names && at ? [
      { op: "add_column", ...names, column: at.name, type: "date" }, { op: "add_relation", ...names, column: at.name }, { op: "add_relation", ...names, column: at.name, to_table: MISSING },
      { op: "delete_relation", ...names, column: at.name, to_table: names.table, to_column: MISSING }, { op: "update_column", ...names, column: at.name, comment: "x", after: MISSING },
      { op: "update_column", ...names, column: at.name, nullable: true, ...(own.key.includes(at) ? {} : { primary_key: true }) },
      ...own.columns.filter((other) => other !== at).flatMap((other) => [
        { op: "update_column", ...names, column: at.name, new_name: other.name }, { op: "update_relation", ...names, column: at.name, to_table: names.table, to_column: other.name, on_delete: "CASCADE" as const },
        { op: "delete_relation", ...names, column: at.name, to_table: names.table, to_column: other.name },
      ]),
    ] : []),
  ]);
}

/** A story whose steps the ledger follows. With `isForDatabases`, every database takes what is there after each step. */
export function makeStory(seed: number, start: StartName, isForDatabases: boolean): Story {
  const random = createRandom(seed);
  const calls: Operation[][] = [];
  const ledger = STARTS[start]();
  /** The first operation that the ledger judges as one of `wanted`. */
  const find = (from: Ledger, wanted: readonly string[], make: () => Operation | null): Operation | null => {
    for (let tries = 0; tries < 40; tries++) {
      const operation = make();
      if (!operation) continue;
      const after = from.copy();
      if (wanted.includes(after.applyAll([operation])) && (!isForDatabases || after.isForDatabases())) return operation;
    }
    return null;
  };
  for (let count = 3 + random.below(6); count > 0; count--) {
    const operations: Operation[] = [];
    const now = ledger.copy();
    for (let length = some(random, 0.2) ? 1 : 1 + random.below(MOST_OPERATIONS - 1); length > 0; length--) {
      const operation = find(now, ["right"], () => propose(random, now));
      if (!operation) continue;
      now.applyAll([operation]);
      operations.push(operation);
    }
    // At times one step does not work, somewhere among the others.
    const [wanted, make] = some(random, 0.15) ? [["wrong", "unclear"], () => proposeWrong(random, now)] as const : some(random, isForDatabases ? 0 : 0.1) ? [["unclear"], () => propose(random, now)] as const : [null];
    const other = wanted && find(now, wanted, make);
    if (other) operations.splice(random.below(4) === 0 ? random.below(operations.length + 1) : operations.length, 0, other);
    if (operations.length === 0) continue;
    calls.push(operations);
    ledger.applyAll(operations);
  }
  return { start, calls };
}

// ---- Telling a story ----

interface Heard {
  project: string;
  /** What broke a law, as `law: what is wrong`. The story ends there. */
  problems: string[];
  saved: number;
  refused: number;
  /** What is there at the end, if the account still knows it. */
  ledger: Ledger | null;
}

let projects = 0;
/** Makes the project of a start, and gives its name. */
export async function begin(erd: ErdServer, ai: AI, start: StartName): Promise<{ name: string; ledger: Ledger }> {
  const name = `story ${++projects}`;
  const ledger = STARTS[start]();
  if (ledger.tables.length === 0) await ai.call("create_project", { name });
  else erd.write(ledger.draw(name));
  return { name, ledger };
}

export async function tell(erd: ErdServer, ai: AI, { start, calls }: Story): Promise<Heard> {
  const { name, ledger: first } = await begin(erd, ai, start);
  let ledger = first;
  ledger.followIds(erd.read(name)!.diagram);
  const heard: Heard = { project: name, problems: [], saved: 0, refused: 0, ledger: null };
  for (const operations of calls) {
    const next = ledger.copy();
    const verdict = next.applyAll(operations);
    const before = erd.read(name)!;
    const reply = await ai.call("edit_schema", { project: name, operations });
    const after = erd.read(name)!;
    if (reply.isError && verdict === "right") heard.problems.push(`allowed: refuses what the description allows, ${reply.text}`);
    if (!reply.isError && verdict === "wrong") heard.problems.push("wrong: takes an operation that cannot be right");
    const isStored = before.version !== after.version;
    if (reply.isError) heard.refused++;
    else if (isStored) heard.saved++;
    if (reply.isError && (isStored || JSON.stringify(before.diagram) !== JSON.stringify(after.diagram))) heard.problems.push("all or nothing: a call that fails changes the project");
    const claim = readClaim(reply);
    if (claim !== "unknown" && isStored !== (claim === "saved")) heard.problems.push(`truth: says ${claim}, which is not so`);
    if (!reply.isError) {
      if (verdict === "right") {
        ledger = next;
        heard.problems.push(...ledger.differ(after.diagram).map((line) => `account: ${line}`), ...ledger.followIds(after.diagram).map((line) => `the same one: ${line}`));
      }
      heard.problems.push(...checkEnds(after.diagram), ...checkKeys(after.diagram), ...checkPlaces(before.diagram, after.diagram, operations.some(({ op }) => op === "auto_layout")), ...checkChanges(reply, before.diagram, after.diagram, operations));
      if (heard.problems.length === 0 && verdict === "right") heard.problems.push(...await checkShown(ai, name, ledger));
    }
    if (heard.problems.length > 0) return heard;
    // The account does not know what is there now.
    if (verdict === "unclear" && !reply.isError) return heard;
  }
  return { ...heard, ledger };
}

/** Law: both ends of each relation are there, and a column that holds a confirmed key is marked. */
export function checkEnds({ entities, relations }: Diagram): string[] {
  const columns = new Map(entities.flatMap((own) => own.columns.map((column) => [JSON.stringify([own.id, column.id]), column] as const)));
  return relations.flatMap(({ sourceEntityId, sourceColumnId, targetEntityId, targetColumnId, cardinality, source }) => {
    const ends = [columns.get(JSON.stringify([sourceEntityId, sourceColumnId])), columns.get(JSON.stringify([targetEntityId, targetColumnId]))];
    if (!ends[0] || !ends[1]) return ["both ends: a relation has an end that is not there"];
    if (cardinality === "N:M" || source === "ai" || source === "inferred") return [];
    const holders = cardinality === "1:N" ? [ends[1]] : cardinality === "N:1" ? [ends[0]] : ends;
    return holders.some((column) => column!.isForeignKey) ? [] : ["mark: a column holds a confirmed foreign key without a mark"];
  });
}

/** Law: in every database a column of a primary key is NOT NULL, whatever an operation has said of it. */
export function checkKeys({ entities }: Diagram): string[] {
  return entities.flatMap(({ name, columns }) => columns.filter(({ isPrimaryKey, nullable }) => isPrimaryKey && nullable !== false).map((own) => `key: a column of a primary key can be NULL, ${name}.${own.name}`));
}

const isOver = (a: Table, b: Table): boolean => {
  const [one, other] = [boxOf(a), boxOf(b)];
  return one.left < other.right && other.left < one.right && one.top < other.bottom && other.top < one.bottom;
};

/** Law: a table stays where people have put it unless the call arranges all, and a new one lies on no other. */
export function checkPlaces(before: Diagram, after: Diagram, isArranged: boolean): string[] {
  const places = new Map(before.entities.map(({ id: own, position }) => [own, position]));
  const problems = isArranged ? [] : after.entities.filter(({ id: own, position }) => places.has(own) && (places.get(own)!.x !== position.x || places.get(own)!.y !== position.y))
    .map(({ name }) => `place: moves a table that nobody asked to move, ${name}`);
  const free = after.entities.filter(({ id: own }) => isArranged || !places.has(own));
  for (const own of free) {
    const other = after.entities.find((candidate) => candidate !== own && isOver(own, candidate));
    if (other) problems.push(`place: a table lies on another one, ${own.name} on ${other.name}`);
  }
  return problems;
}

/** The names that the tools give to the tables of a project. */
function titlesOf({ entities }: Diagram): Map<string, string> {
  const counts = new Map<string, number>();
  return new Map(entities.map((own) => {
    const count = (counts.get(own.name) ?? 0) + 1;
    counts.set(own.name, count);
    return [own.id, count > 1 ? `${own.name}~${count}` : own.name];
  }));
}

/** Whether so many tables can hold an end of each relation. With many it can say yes where the right answer is no, because to find that out takes too long. */
function canStandFor(relations: string[][], count: number): boolean {
  if (relations.length === 0) return true;
  // Relations that share no table need one each.
  const apart = new Set<string>();
  let least = 0;
  for (const ends of relations) {
    if (ends.some((end) => apart.has(end))) continue;
    for (const end of ends) apart.add(end);
    least++;
  }
  if (least > count) return false;
  return count > 8 || relations[0].some((end) => canStandFor(relations.filter((ends) => !ends.includes(end)), count - 1));
}

/**
 * Law: the tables that an answer calls new, changed and deleted are those that are. A relation can count as a change of
 * either of its tables, because the description does not say which.
 */
export function checkChanges(reply: Reply, before: Diagram, after: Diagram, operations: readonly Operation[] = []): string[] {
  const content = ({ position: _position, width: _width, height: _height, ...own }: Table) => JSON.stringify(own, Object.keys({ ...own, ...Object.assign({}, ...own.columns) }).sort());
  const [old, now] = [before, after].map(({ entities }) => new Map(entities.map((own) => [own.id, own])));
  const [oldTitles, titles] = [titlesOf(before), titlesOf(after)];
  const isChanged = ({ id: own }: Table) => old.has(own) && content(old.get(own)!) !== content(now.get(own)!);
  const lines = (diagram: Diagram) => new Map(diagram.relations.map(({ name: _name, ...relation }) => [relation.id, relation]));
  const [oldLines, newLines] = [lines(before), lines(after)];
  const moved = [...oldLines.values(), ...newLines.values()].filter(({ id: own }) => JSON.stringify(oldLines.get(own)) !== JSON.stringify(newLines.get(own)));
  const isSame = before.entities.length === after.entities.length && !after.entities.some((own) => isChanged(own) || !old.has(own.id)) && moved.length === 0;
  if (readClaim(reply) !== "saved") return isSame ? [] : ["changes: says nothing of a change"];
  const said = readChanges(reply);
  const problems: string[] = [];
  /** Those that are named are among `possible`, and those that are only counted leave room for each one of `wanted` that is not named. */
  const expectNames = (what: string, { names, more }: Names, wanted: string[], possible = wanted) => {
    problems.push(...missingFrom(possible, names).map((name) => `changes: calls a table ${what} that is not, ${name}`));
    if (more === 0) problems.push(...missingFrom(names, wanted).map((name) => `changes: does not name a table that is ${what}, ${name}`));
    else if (missingFrom(names, wanted).length > more || names.length + more > possible.length) problems.push(`changes: counts other tables as ${what} than those that are, ${names.length} and ${more} more of ${wanted.length}`);
  };
  const near = new Set(moved.flatMap(({ sourceEntityId, targetEntityId }) => [sourceEntityId, targetEntityId]));
  expectNames("new", said.added, after.entities.filter(({ id: own }) => !old.has(own)).map(({ id: own }) => titles.get(own)!));
  // The names count from the first table of a name, so they can change within a call.
  const named = operations.flatMap(({ op, table: own }) => (op === "delete_table" ? own! : []));
  const deleted = before.entities.filter(({ id: own }) => !now.has(own)).map(({ id: own, name }) => (named.includes(oldTitles.get(own)!) || !named.includes(name) ? oldTitles.get(own)! : name));
  expectNames("deleted", said.deleted, deleted);
  const changed = after.entities.filter(isChanged).map(({ id: own }) => titles.get(own)!);
  expectNames("changed", said.changed, changed, [...new Set([...changed, ...[...near].flatMap((own) => (old.has(own) ? titles.get(own) ?? [] : []))])]);
  // A list that is cut off holds the tables that have changed themselves and are not named. What room is left is for the relations.
  const hidden = missingFrom(said.changed.names, changed);
  const all = new Set([...said.changed.names, ...said.changed.more > 0 ? hidden : []]);
  // A table that is new or gone belongs into a list of its own, and that has been looked at.
  const isNamed = (own: string) => !old.has(own) || !now.has(own) || all.has(titles.get(own)!);
  const unnamed = moved.map(({ sourceEntityId, targetEntityId }) => [sourceEntityId, targetEntityId]).filter((ends) => !ends.some(isNamed));
  const room = Math.max(0, said.changed.more - hidden.length);
  if (unnamed.length > 0 && room === 0) problems.push("changes: names neither table of a relation that is another one now");
  else if (!canStandFor(unnamed, room)) problems.push("changes: a list that is cut off has no room for the relations that are other ones now");
  if (said.isOnlyPlaces && isSame && after.entities.every(({ id: own, position }) => JSON.stringify(position) === JSON.stringify(old.get(own)!.position))) problems.push("changes: says that something changed, and nothing did");
  if (said.isOnlyPlaces && !isSame) problems.push("changes: says that only places changed, which is not so");
  // Within a longer call the names can change, unless each table has one of its own.
  if (operations.length > 0 && operations.every(({ op }) => /^delete_(?:table|column)$/.test(op)) && (operations.length === 1 || new Set(before.entities.map(({ name }) => name)).size === before.entities.length)) {
    const nameEnd = (tableId: string, columnId: string) => `${oldTitles.get(tableId)}.${old.get(tableId)!.columns.find(({ id: own }) => own === columnId)!.name}`;
    const gone = [...oldLines.values()].filter(({ id: own }) => !newLines.has(own)).map((relation) => [nameEnd(relation.sourceEntityId, relation.sourceColumnId), nameEnd(relation.targetEntityId, relation.targetColumnId)].sort().join(" -> "));
    const shown = said.lostRelations.items.map(({ child, parent }) => [child, parent].sort().join(" -> "));
    if (shown.length + said.lostRelations.more !== gone.length || missingFrom(gone, shown).length > 0) problems.push("changes: names other relations as lost than those that are");
  }
  return problems;
}

/** Law: `read_schema` shows a relation behind the column that refers to the other one, as the instructions say. */
async function checkShown(ai: AI, project: string, ledger: Ledger): Promise<string[]> {
  if (ledger.relations.length === 0) return [];
  const { tables, notShown } = readDescription(await ai.call("read_schema", { project }), ledger.tables.flatMap((own) => [ledger.nameOf(own), ...own.columns.map(({ name }) => name)]));
  if (notShown.names.length > 0) return [];
  const known = ledger.relations.filter(({ isConfirmed, isOptional }) => isConfirmed !== undefined && !isOptional);
  return known.flatMap(({ child, parent, cardinality, onDelete, onUpdate, isConfirmed }) => {
    const shown = (from: OwnColumn, to: OwnColumn) => tables.find(({ name }) => name === ledger.nameOf(ledger.ownerOf(from)))?.columns.find(({ name }) => name === from.name)?.references
      .some((reference) => reference.to === ledger.titleOf(to) && reference.cardinality === cardinality && reference.onDelete === onDelete && reference.onUpdate === onUpdate && reference.isSuggestion === !isConfirmed);
    return shown(child, parent) || (cardinality === "N:M" && shown(parent, child)) ? [] : [`shown: read_schema does not show that ${ledger.titleOf(child)} refers to ${ledger.titleOf(parent)}, ${cardinality}`];
  });
}

// ---- Finding the shortest story ----

/** The law that a problem breaks, without the names in it. */
const lawOf = (problem: string): string => (/^\w+: [-+] (?:primary key|foreign key|\w+)/.exec(problem)?.[0] ?? (/^(?:shown|allowed|the same one)/.test(problem) ? problem.split(":")[0] : problem.replace(/, .*/s, "")));
const kindOf = (calls: Operation[][]) => calls.map((operations) => operations.map(({ op }) => op).join("+")).join(" | ");

/** Takes away calls, operations and fields for as long as the story still breaks the law. */
async function shorten(story: Story, isBroken: (story: Story) => Promise<boolean>): Promise<Story> {
  let best = story;
  const attempt = async (calls: Operation[][]) => {
    const shorter = { ...best, calls: calls.filter(({ length }) => length > 0) };
    if (!await isBroken(shorter)) return false;
    best = shorter;
    return true;
  };
  for (let index = best.calls.length - 1; index >= 0; index--) await attempt(best.calls.toSpliced(index, 1));
  for (let index = best.calls.length - 1; index >= 0; index--) {
    for (let step = (best.calls[index]?.length ?? 0) - 1; step >= 0; step--) await attempt(best.calls.with(index, best.calls[index].toSpliced(step, 1)));
  }
  for (const [index, operations] of best.calls.entries()) {
    for (const [step, operation] of operations.entries()) {
      for (const field of Object.keys(operation).filter((own) => own !== "op")) {
        const { [field as "table"]: _left, ...rest } = best.calls[index][step];
        await attempt(best.calls.with(index, best.calls[index].with(step, rest as Operation)));
      }
    }
  }
  return best;
}

/** The shortest story for each law that is broken, and each way to break it. */
export class Faults {
  private readonly found = new Map<string, string>();
  constructor(private readonly run: (story: Story) => Promise<string[]>) {}

  async add(story: Story, problems: string[]): Promise<void> {
    for (const law of new Set(problems.map(lawOf))) {
      const find = async (part: Story) => (await this.run(part)).find((problem) => lawOf(problem) === law);
      const shortest = await shorten(story, async (part) => await find(part) !== undefined);
      const key = `${law} ${kindOf(shortest.calls)}`;
      if (this.found.has(key)) continue;
      const steps = shortest.calls.map((operations, index) => `    ${index + 1}. ${operations.map((operation) => JSON.stringify(operation)).join(", ")}`);
      this.found.set(key, [`${await find(shortest)}  (${story.start})`, ...steps].join("\n"));
    }
  }

  list = (): string[] => [...this.found.values()].sort();
}
