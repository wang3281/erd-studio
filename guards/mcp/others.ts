import { createColumn, createEntity, createRelation, keyOf as orderOfKey, spread, withKeyOrder, type Claim, type Column, type Diagram, type Relation, type Table } from "../product/mcp";
import type { Operation } from "./ledger";
import type { Random, StartName } from "./story";

/** What another person does in the browser, and how to tell what an undo may do to it. */
type Edit = (diagram: Diagram) => Diagram;

const setTable = (diagram: Diagram, table: Table, more: Partial<Table>): Diagram => ({ ...diagram, entities: diagram.entities.map((other) => (other.id === table.id ? { ...other, ...more } : other)) });
const setColumn = (diagram: Diagram, table: Table, column: Column, more: Partial<Column>): Diagram =>
  setTable(diagram, table, { columns: diagram.entities.find(({ id }) => id === table.id)!.columns.map((other) => (other.id === column.id ? { ...other, ...more } : other)) });

const range = <T>(length: number, get: () => T): T[] => Array.from({ length }, get);

const childOf = ({ cardinality, sourceEntityId, sourceColumnId, targetEntityId, targetColumnId }: Relation) =>
  (cardinality === "1:N" ? { table: targetEntityId, column: targetColumnId } : { table: sourceEntityId, column: sourceColumnId });
const isConfirmed = ({ source }: Relation) => source === "ddl" || source === "manual";
/** Takes relations away, and the mark of each column that holds no key any more. */
function removeRelations(diagram: Diagram, isGone: (relation: Relation) => boolean): Diagram {
  const [gone, left] = [diagram.relations.filter(isGone), diagram.relations.filter((relation) => !isGone(relation))];
  const holds = new Set(left.filter((relation) => isConfirmed(relation) && relation.cardinality !== "N:M").flatMap((relation) => (relation.cardinality === "1:1" ? [relation.sourceColumnId, relation.targetColumnId] : [childOf(relation).column])));
  const freed = new Set(gone.filter(isConfirmed).map((relation) => childOf(relation).column).filter((id) => !holds.has(id)));
  const entities = freed.size === 0 ? diagram.entities : diagram.entities.map((table) => ({ ...table, columns: table.columns.map((column) => (freed.has(column.id) ? { ...column, isForeignKey: false } : column)) }));
  return { ...diagram, entities, relations: left };
}

/** One change that a person makes to `diagram`, rather to what is in `near`: the ids of what somebody else has just changed. */
export function pickEdit(random: Random, diagram: Diagram, near: ReadonlySet<string>, label: string): { text: string; edit: Edit } | null {
  const pick = <T>(items: readonly T[], isNear: (item: T) => boolean): T | undefined => {
    const close = items.filter(isNear);
    return items.length === 0 ? undefined : random.pick(close.length > 0 && random.next() < 0.7 ? close : items);
  };
  const table = pick(diagram.entities, ({ id, columns }) => near.has(id) || columns.some((column) => near.has(column.id)));
  const column = table && pick(table.columns, ({ id }) => near.has(id));
  const relation = pick(diagram.relations, ({ id, sourceEntityId, targetEntityId }) => near.has(id) || near.has(sourceEntityId) || near.has(targetEntityId));
  const newTable = createEntity({ name: `person_${label}`, columns: [createColumn({ name: "id", type: "integer", isPrimaryKey: true, nullable: false }), createColumn({ name: "words", type: "text" })] });
  const edits: ({ text: string; edit: Edit } | undefined | false)[] = [
    { text: "adds a table", edit: (now) => ({ ...now, entities: [...now.entities, { ...spread({ ...now, entities: [newTable] }).entities[0], position: { x: -5_000, y: random.below(9) * 1_000 } }] }) },
    ...(table ? [
      { text: `renames ${table.name}`, edit: ((now) => setTable(now, table, { name: `renamed_${label}` })) satisfies Edit },
      { text: `comments ${table.name}`, edit: ((now) => setTable(now, table, { comment: `Said by a person, ${label}` })) satisfies Edit },
      { text: `colors ${table.name}`, edit: ((now) => setTable(now, table, { headerColor: "#123456" })) satisfies Edit },
      { text: `moves ${table.name}`, edit: ((now) => setTable(now, table, { position: { x: -9_000, y: 7_000 } })) satisfies Edit },
      { text: `adds a column to ${table.name}`, edit: ((now) => setTable(now, table, { columns: [...now.entities.find(({ id }) => id === table.id)!.columns, createColumn({ name: `person_${label}`, type: "text" })] })) satisfies Edit },
      { text: `deletes ${table.name}`, edit: ((now) => {
        const { entities, relations } = removeRelations(now, ({ sourceEntityId, targetEntityId }) => sourceEntityId === table.id || targetEntityId === table.id);
        return { ...now, entities: entities.filter(({ id }) => id !== table.id), relations };
      }) satisfies Edit },
      // Rare among the tables, so it comes up more often where it is possible.
      ...(orderOfKey(table).ids.length > 1 ? range(4, () => ({ text: `turns the key of ${table.name} around`, edit: ((now) => {
        const own = now.entities.find(({ id }) => id === table.id)!;
        return setTable(now, table, withKeyOrder(own, orderOfKey(own).ids.toReversed()));
      }) satisfies Edit })) : []),
    ] : []),
    ...(table && column ? [
      { text: `renames ${table.name}.${column.name}`, edit: ((now) => setColumn(now, table, column, { name: `renamed_${label}` })) satisfies Edit },
      { text: `comments ${table.name}.${column.name}`, edit: ((now) => setColumn(now, table, column, { comment: `Said by a person, ${label}` })) satisfies Edit },
      { text: `gives ${table.name}.${column.name} another type`, edit: ((now) => setColumn(now, table, column, { type: "numeric(9,3)" })) satisfies Edit },
      { text: `gives ${table.name}.${column.name} a default`, edit: ((now) => setColumn(now, table, column, { defaultValue: "77" })) satisfies Edit },
      { text: `puts ${table.name}.${column.name} first`, edit: ((now) => setTable(now, table, { columns: now.entities.find(({ id }) => id === table.id)!.columns.toSorted((a, b) => Number(b.id === column.id) - Number(a.id === column.id)) })) satisfies Edit },
      { text: `deletes ${table.name}.${column.name}`, edit: ((now) => {
        const { entities, relations } = removeRelations(now, ({ sourceColumnId, targetColumnId }) => sourceColumnId === column.id || targetColumnId === column.id);
        return { ...now, relations, entities: entities.map((other) => (other.id === table.id ? { ...other, columns: other.columns.filter(({ id }) => id !== column.id) } : other)) };
      }) satisfies Edit },
    ] : []),
    ...(relation ? [
      { text: "deletes a relation", edit: ((now) => removeRelations(now, ({ id }) => id === relation.id)) satisfies Edit },
      { text: "gives a relation an action", edit: ((now) => ({ ...now, relations: now.relations.map((other) => (other.id === relation.id ? { ...other, onUpdate: "SET DEFAULT" as const } : other)) })) satisfies Edit },
    ] : []),
  ];
  if (table && column) {
    const parent = random.pick(diagram.entities);
    const target = parent.columns.find(({ isPrimaryKey }) => isPrimaryKey) ?? parent.columns[0];
    const isFree = target && target.id !== column.id && !diagram.relations.some(({ sourceColumnId, targetColumnId }) => [column.id, target.id].every((id) => id === sourceColumnId || id === targetColumnId));
    const drawn = isFree && createRelation({ sourceEntityId: table.id, sourceColumnId: column.id, targetEntityId: parent.id, targetColumnId: target.id, cardinality: "N:1", source: "manual" });
    for (let times = 0; drawn && times < 3; times++) {
      edits.push({ text: `draws ${table.name}.${column.name} -> ${parent.name}.${target.name}`, edit: (now) => ({ ...setColumn(now, table, column, { isForeignKey: true }), relations: [...now.relations, drawn] }) });
    }
    if (drawn) edits.push(...(["ai", "inferred"] as const).map((source) => ({ text: `gets the suggestion ${table.name}.${column.name} -> ${parent.name}.${target.name}, ${source}`, edit: ((now) => ({ ...now, relations: [...now.relations, { ...drawn, source }] })) satisfies Edit })));
  }
  return random.pick(edits.filter((edit) => !!edit)) || null;
}

/** A part of a project with everything that is said of it, by property. */
interface Part { kind: "table" | "column" | "relation"; name: string; values: Record<string, unknown>; needs: string[]; hasMark?: boolean }

const keyOf = (...ids: string[]) => JSON.stringify(ids);

/** Marks and sizes follow from the rest, so they are no property of their own. */
function listParts({ entities, relations }: Diagram): Map<string, Part> {
  const parts = new Map<string, Part>();
  const names = new Map<string, string>();
  for (const table of entities) {
    const { name, comment, domain, headerColor, status, position, columns } = table;
    parts.set(keyOf(table.id), { kind: "table", name, values: { name, comment, domain, headerColor, status, position: keyOf(String(position.x), String(position.y)) }, needs: [] });
    for (const column of columns) {
      names.set(keyOf(table.id, column.id), `${name}.${column.name}`);
      parts.set(keyOf(table.id, column.id), {
        kind: "column", name: `${name}.${column.name}`, needs: [keyOf(table.id)], hasMark: !!column.isForeignKey,
        values: {
          name: column.name, type: column.type, defaultValue: column.defaultValue, comment: column.comment, isUnique: !!column.isUnique, isAutoIncrement: !!column.isAutoIncrement, isPrimaryKey: column.isPrimaryKey, nullable: column.nullable,
        },
      });
    }
  }
  for (const relation of relations) {
    const ends = [keyOf(relation.sourceEntityId, relation.sourceColumnId), keyOf(relation.targetEntityId, relation.targetColumnId)];
    const directed = relation.cardinality === "1:N" ? ends.toReversed() : ends;
    const hasDirection = relation.cardinality === "1:N" || relation.cardinality === "N:1";
    // Without a direction either end can come first. The ids are other ones in each run, so a person reads the names in their order.
    const [sorted, shown] = [directed, directed.map((end) => names.get(end))].map((list) => (hasDirection ? list : list.toSorted()));
    parts.set(keyOf("relation", "", relation.id), {
      kind: "relation", name: `the relation ${shown.join(" -> ")}`, needs: [...ends, ...ends.map((end) => keyOf((JSON.parse(end) as string[])[0]))],
      values: { ends: `${sorted.join()} ${relation.cardinality.replace("1:N", "N:1")}`, onDelete: relation.onDelete, onUpdate: relation.onUpdate, isConfirmed: isConfirmed(relation) },
    });
  }
  return parts;
}

/** The tables of both versions whose key has another order, although it has the same columns. */
export function listTurnedKeys(before: Diagram, after: Diagram): string[] {
  const now = new Map(after.entities.map((table) => [table.id, orderOfKey(table).ids]));
  return before.entities.filter((table) => {
    const { ids } = orderOfKey(table);
    const next = now.get(table.id) ?? [];
    return next.length === ids.length && next.every((id) => ids.includes(id)) && next.join() !== ids.join();
  }).map(({ id }) => id);
}

/**
 * The table and the columns of each key that others have put in another order. Where it had no order of its own and just
 * follows the columns that they have moved, they have said nothing of the key.
 */
function listKeysOfOthers(after: Diagram, current: Diagram): string[] {
  const now = new Map(current.entities.map((table) => [table.id, table]));
  return after.entities.flatMap((table) => {
    const other = now.get(table.id);
    if (!other) return [];
    const [mine, theirs] = [table, other].map(orderOfKey);
    if (!mine.isOwn && hasSameOrder(theirs.ids, other.columns.map(({ id }) => id))) return [];
    const turned = mine.ids.filter((a) => theirs.ids.includes(a) && mine.ids.some((b) => theirs.ids.includes(b) && isBefore(mine.ids, a, b) !== isBefore(theirs.ids, a, b)));
    return turned.length > 0 ? [keyOf(table.id), ...turned.map((id) => keyOf(table.id, id))] : [];
  });
}

/** The ids of everything that is not the same in two versions of a project. */
export function listChanged(before: Diagram, after: Diagram): Set<string> {
  const [old, now] = [before, after].map(listParts);
  const keys = [...new Set([...old.keys(), ...now.keys()])].filter((key) => JSON.stringify(old.get(key)) !== JSON.stringify(now.get(key)));
  return new Set(keys.map((key) => (JSON.parse(key) as string[]).at(-1)!));
}

/** The ids of columns in the order that they have before my change, after it, after the changes of others, and after the undo. */
type Orders = [before: string[], after: string[], current: string[], result: string[]];
type OrderFault = "theirs" | "mine" | "nobody's";
const ORDER_FAULTS: Record<OrderFault, string> = { theirs: "takes back what somebody has changed since", mine: "does not take back what my change did", "nobody's": "changes what nobody has changed" };

const isBefore = (list: string[], a: string, b: string) => list.indexOf(a) < list.indexOf(b);
/** Whether what both lists hold has the same order in them. */
const hasSameOrder = (one: string[], other: string[]) => one.filter((id) => other.includes(id)).join() === other.filter((id) => one.includes(id)).join();
/** What is in all of them, in the order that others have left. */
const listCommon = ([before, after, current, result]: Orders) => current.filter((id) => [before, after, result].every((list) => list.includes(id)));
const hasTurned = (orders: Orders) => !hasSameOrder(listCommon(orders), orders[1]);

/** Law: where others have left the order alone, it is again as it was before my change. */
const judgeKept = ([before, after, , result]: Orders): OrderFault | undefined =>
  (hasSameOrder(before, result) ? undefined : before.join() === after.join() ? "nobody's" : "mine");

/**
 * Law: two columns that others have put in another order keep that, and two that nobody has turned stay too. Of what my
 * change alone has turned, the undo can keep either order. With `isReturning`, a column that my change had deleted comes
 * back between those that were around it. If others have turned these, it cannot be at both, and either is right.
 */
function judgeTurned(orders: Orders, isReturning: boolean): OrderFault | undefined {
  const [before, after, current, result] = orders;
  const common = listCommon(orders);
  const turned = common.flatMap((a, index) => common.slice(index + 1).filter((b) => isBefore(result, b, a)).map((b) => [a, b]));
  if (turned.some(([a, b]) => isBefore(after, b, a))) return "theirs";
  if (turned.some(([a, b]) => isBefore(before, a, b))) return "nobody's";
  if (!isReturning) return undefined;
  let last: { id: string; left?: string } | undefined;
  for (const [index, id] of before.entries()) {
    if (after.includes(id) || !result.includes(id)) continue;
    const left = before.slice(0, index).findLast((other) => common.includes(other));
    const right = before.slice(index + 1).find((other) => common.includes(other));
    const [isRightOfLeft, isLeftOfRight] = [left === undefined || isBefore(result, left, id), right === undefined || isBefore(result, id, right)];
    const isApart = left !== undefined && right !== undefined && isBefore(current, right, left);
    if (isApart ? !isRightOfLeft && !isLeftOfRight : !isRightOfLeft || !isLeftOfRight) return "mine";
    // Two that were beside each other come back in the same order.
    if (last && last.left === left && !isBefore(result, last.id, id)) return "mine";
    last = { id, left };
  }
  return undefined;
}

/**
 * Law: also what is not in all four stays where others have put it. If my change has turned nothing, that is so for
 * everything that is there. Else it is so for two that others have turned, for what they have added between two that
 * have the same order as before my change, for what they have added on one side of a column that my change has
 * turned with no other, and for the order of what they have added at the same place.
 */
function judgePlaces([before, after, current, result]: Orders): OrderFault | undefined {
  const left = current.filter((id) => result.includes(id));
  const wrong = left.flatMap((a, index) => left.slice(index + 1).filter((b) => isBefore(result, b, a)).map((b) => [a, b]));
  const isTheirs = ([a, b]: string[]) => after.includes(a) && after.includes(b) && isBefore(after, b, a);
  if (wrong.some(isTheirs)) return "theirs";
  if (hasSameOrder(before, after)) return wrong.length === 0 ? undefined : wrong.some((pair) => pair.some((id) => !after.includes(id))) ? "theirs" : "nobody's";
  const isAround = (id: string) => before.includes(id) && after.includes(id);
  const around = left.filter(isAround);
  const still = around.filter((a) => around.every((b) => a === b || isBefore(before, a, b) === isBefore(after, a, b)));
  let last: string | undefined;
  for (const [index, id] of left.entries()) {
    if (isAround(id)) last = undefined;
    if (after.includes(id) || before.includes(id)) continue;
    if (last !== undefined && isBefore(result, id, last)) return "theirs";
    last = id;
    if (still.some((other) => isBefore(current, id, other) !== isBefore(result, id, other))) return "theirs";
    const [one, other] = [left.slice(0, index).findLast(isAround), left.slice(index + 1).find(isAround)];
    if (one && other && isBefore(before, one, other) && !(isBefore(result, one, id) && isBefore(result, id, other))) return "theirs";
  }
  return undefined;
}

/** What is wrong with the order of a key after an undo. `isLikeColumns` says that it is the one of the columns. */
function judgeKey(keys: ReturnType<typeof orderOfKey>[], isLikeColumns: boolean): OrderFault | undefined {
  const [old, mine, theirs] = keys;
  const orders = keys.map(({ ids }) => ids) as Orders;
  const [before, , current, result] = orders;
  if (old.isOwn && !mine.isOwn && !theirs.isOwn) {
    // My change has taken the order of the key away. If others have moved the columns since, the undo can bring it back or leave the key to the columns, for each two of them.
    if (!hasTurned(orders)) return judgeKept(orders);
    const common = listCommon(orders);
    return common.some((a) => common.some((b) => isBefore(before, a, b) && isBefore(current, a, b) && isBefore(result, b, a))) ? "mine" : undefined;
  }
  // The order is one that others have given if two of its columns have turned, also with the columns of the table, or if it is not just that of the columns any more.
  const fault = mine.isOwn !== theirs.isOwn || hasTurned(orders) ? judgeTurned(orders, false) : old.isOwn || !isLikeColumns ? judgeKept(orders) : undefined;
  // If my change has given a key its order, it follows the columns again without that.
  return fault ?? (before.length > 0 && !old.isOwn && mine.isOwn && isLikeColumns ? undefined : judgePlaces(orders));
}

/**
 * Law: an undo takes my change back and nothing else. `before` and `after` are what my change was made from and
 * what it made, `current` is what others have made of that, and `result` is the project after the undo.
 */
export function checkUndo(before: Diagram, after: Diagram, current: Diagram, result: Diagram): string[] {
  const [old, mine, now, is] = [before, after, current, result].map(listParts);
  const problems: string[] = [];
  const isSame = (a: Part | undefined, b: Part | undefined, ignored: readonly string[] = []) =>
    !!a && !!b && Object.keys(a.values).every((key) => ignored.includes(key) || a.values[key] === b.values[key]);
  /** What a relation that others have drawn or changed joins has to stay with it. */
  const needed = new Set([...now].filter(([key, part]) => part.kind === "relation" && !isSame(part, mine.get(key))).flatMap(([, { needs }]) => needs));
  const pairOf = ({ needs }: Part) => needs.slice(0, 2).sort().join();
  const listPairs = (parts: [string, Part][], isWanted: (part: Part) => unknown = () => true) => new Set(parts.filter(([, part]) => part.kind === "relation" && isWanted(part)).map(([, part]) => pairOf(part)));
  /** The columns that a relation of others joins already. A suggestion stands in the way of another suggestion only. */
  const added = [...now].filter(([key]) => !mine.has(key));
  const [joined, suggested] = [listPairs(added, ({ values }) => values.isConfirmed), listPairs(added)];
  /** The columns that a relation joins at the end that is more than a suggestion. A suggestion of the same has its answer. */
  const answered = listPairs([...is], ({ values }) => values.isConfirmed);
  /** A table with a column that others have made, changed or deleted. */
  const used = new Set([...now.keys(), ...mine.keys()].filter((key) => (now.get(key) ?? mine.get(key))!.kind === "column" && (!isSame(now.get(key), mine.get(key)) || now.get(key)?.hasMark !== mine.get(key)?.hasMark)).flatMap((key) => (now.get(key) ?? mine.get(key))!.needs));
  // Or whose columns they have put in another order.
  const orderOf = (diagram: Diagram, id: string) => diagram.entities.find((table) => table.id === id)?.columns.map((column) => column.id).join();
  for (const { id } of after.entities) if (orderOf(current, id) !== orderOf(after, id)) used.add(keyOf(id));
  for (const id of listTurnedKeys(after, current)) {
    used.add(keyOf(id));
    for (const column of after.entities.find((table) => table.id === id)!.columns) if (column.isPrimaryKey) used.add(keyOf(id, column.id));
  }
  const turned = new Set(listKeysOfOthers(after, current));
  /** Whether it is in or at something that my change had added and that others keep. That stays as a whole. */
  const isInKept = ({ needs }: Part) => needs.some((need) => !old.has(need) && mine.has(need) && is.has(need));

  for (const key of new Set([...old, ...mine, ...now, ...is].map(([own]) => own))) {
    const [a, b, c, d] = [old.get(key), mine.get(key), now.get(key), is.get(key)];
    const name = (c ?? b ?? a ?? d)!.name;
    const kind = (c ?? b ?? a ?? d)!.kind;
    if (!a && !b && !c) problems.push(`undo: makes a ${kind} up, ${name}`);
    else if (b && !c) {
      if (d) problems.push(`undo: brings back a ${kind} that somebody has deleted since, ${name}`);
    } else if (!b && c) {
      if (!d && kind === "relation" && !c.values.isConfirmed && answered.has(pairOf(c))) continue;
      if (!d) problems.push(`undo: loses a ${kind} that somebody has added since, ${name}`);
      else if (!isSame(c, d)) problems.push(`undo: changes a ${kind} that somebody has added since, ${name}`);
    } else if (!b && !c) {
      // My change had deleted it.
      const canReturn = a!.needs.every((need) => is.has(need)) && !(kind === "relation" && (a!.values.isConfirmed ? joined : suggested).has(pairOf(a!)));
      if (!d && canReturn) problems.push(`undo: does not bring back a ${kind} that my change deleted, ${name}`);
      else if (d && !isSame(a, d)) problems.push(`undo: brings back a ${kind} with other values, ${name}`);
    } else if (!a) {
      // My change had added it. Where somebody has put a table says nothing about whether it is wanted.
      // A column whose foreign key others have deleted is one that they have touched.
      const isUsed = !isSame(b, c, ["position"]) || b!.hasMark !== c!.hasMark || needed.has(key) || used.has(key);
      if (d && !isUsed && !isInKept(c!)) problems.push(`undo: leaves a ${kind} that my change added, ${name}`);
      if (!d && (!isSame(b, c, ["position"]) || needed.has(key) || turned.has(key))) problems.push(`undo: takes away a ${kind} that somebody has changed or uses since, ${name}`);
      if (d) for (const [property, value] of Object.entries(c!.values)) if (value !== b!.values[property] && d.values[property] !== value) problems.push(`undo: takes back what somebody has changed in a ${kind} since, ${property} of ${name}`);
    } else if (!d) {
      if (c!.needs.every((need) => is.has(need))) problems.push(`undo: loses a ${kind}, ${name}`);
    } else {
      for (const [property, value] of Object.entries(c!.values)) {
        const isTheirs = value !== b!.values[property];
        const wanted = isTheirs ? value : a.values[property];
        // A column of a key is NOT NULL, whoever has said which.
        if (property === "nullable" && (d.values.isPrimaryKey || c!.values.isPrimaryKey !== b!.values.isPrimaryKey)) continue;
        if (d.values[property] !== wanted) problems.push(`undo: ${isTheirs ? "takes back what somebody has changed since" : "does not take back what my change did"}, ${property} of ${name}`);
      }
    }
  }
  for (const { id, name, columns } of result.entities) {
    const [first, second, third] = [before, after, current].map(({ entities }) => entities.find((table) => table.id === id));
    // Others have deleted it, or it is made up.
    if (!third && (second || !first)) continue;
    // If my change had deleted it, it comes back as it was. If it was not there before, nothing in it had an order.
    const none = { columns: [] };
    const lists = [first ?? none, second ?? first ?? none, third ?? first ?? none, { columns }];
    const report = (what: string, fault?: OrderFault) => { if (fault) problems.push(`undo: ${ORDER_FAULTS[fault]}, the order of ${what} of ${name}`); };
    const ids = lists.map((table) => table.columns.map((column) => column.id)) as Orders;
    report("the columns", (hasTurned(ids) ? judgeTurned(ids, true) : judgeKept(ids)) ?? judgePlaces(ids));
    const keys = lists.map((table) => orderOfKey(table));
    report("the key", judgeKey(keys, hasSameOrder(ids[3], keys[3].ids)));
  }
  return problems;
}

/** Everything in a project that a person can see or an export can hold, for a comparison of two versions. The order of relations shows nowhere. */
export function toText({ entities, relations }: Diagram): string {
  const sorted = (value: unknown): unknown => (Array.isArray(value) ? value.map(sorted) : value && typeof value === "object"
    ? Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined && item !== false).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, item]) => [key, sorted(item)])) : value);
  return JSON.stringify([sorted(entities.map(({ width: _width, height: _height, ...table }) => table)), sorted(relations.toSorted((a, b) => (a.id < b.id ? -1 : 1)))]);
}

/**
 * Law: "saved" means that this client has saved its change and it is there, unless somebody has deleted the project
 * since. "Not saved" means that this client has saved nothing, not even the same project again.
 */
export function checkClaim(claim: Claim, { saves, isMade, isThere, isDeletedSince }: { /** How many of its own saves the server took. */ saves: number; isMade: boolean; isThere: boolean; isDeletedSince: boolean }): string[] {
  if (claim === "saved") return saves > 0 && (isMade || (!isThere && isDeletedSince)) ? [] : ["truth: says saved, and it is not"];
  return claim === "not saved" && (isMade || saves > 0) ? ["truth: says not saved, and it is"] : [];
}

/**
 * Whether `now` is `afterLast` without the first of the two changes that lead there, and nothing else, with every place,
 * order and mark. The two must not touch the same table or relation, and the first one deletes none.
 */
export function isWithoutFirst(atStart: Diagram, afterFirst: Diagram, afterLast: Diagram, now: Diagram): boolean {
  const withoutFirst = <T extends { id: string }>(old: T[], first: T[], last: T[]): T[] => {
    const [before, after] = [old, first].map((items) => new Map(items.map((item) => [item.id, item])));
    const isSame = (a?: T, b?: T) => JSON.stringify(a) === JSON.stringify(b);
    const isTouched = (id: string) => !isSame(before.get(id), after.get(id));
    if (old.some(({ id }) => !after.has(id)) || first.some((item) => isTouched(item.id) && !isSame(item, last.find(({ id }) => id === item.id)))) throw new Error("The guard itself has changes that touch the same thing");
    return last.flatMap((item) => (isTouched(item.id) ? before.get(item.id) ?? [] : [item]));
  };
  return toText({
    ...afterLast, entities: withoutFirst(atStart.entities, afterFirst.entities, afterLast.entities), relations: withoutFirst(atStart.relations, afterFirst.relations, afterLast.relations),
  }) === toText(now);
}

// ---- Stories of an undo ----

/** A change of the AI: operations, or SQL that brings tables and columns in and takes some away. */
export type Change = Operation[] | string;
export const show = (change: Change) => (typeof change === "string" ? change : change.map((operation) => JSON.stringify(operation)).join(", "));

/** What a story of an undo consists of. A person picks what fits to what is there, so a shorter story is a story too. */
export type Step = { change: Change } | { seed: number };

type Run = (start: StartName, steps: Step[]) => Promise<{ problems: string[]; undone?: Change; texts: string[] }>;

/**
 * The shortest example of each law that is broken, for each kind of operation whose undo breaks it. While a story gets
 * shorter, the undo of an operation of the same kind has to break the same law, or else one fault would hide another one.
 */
export class Examples {
  private readonly found = new Map<string, string>();
  private readonly seen = new Set<string>();
  private readonly tried = new Set<string>();
  /** The kinds of the examples that take several, by law. */
  private readonly together = new Map<string, string[][]>();
  /** `run` tells a story, up to the undo that breaks a law. */
  constructor(private readonly run: Run) {}

  /** The law, and the property or the kind of table that it is about, without names. */
  private lawOf = (problem: string): string => problem.replace(/, (?:(.*) of )?.*/s, (_all, property?: string) => (property ? `, ${property}` : ""));
  private kindsOf = (change: Change = []): string[] => (typeof change === "string" ? ["SQL"] : [...new Set(change.map(({ op }) => op))].sort());

  async add(start: StartName, steps: Step[], problems: string[], undone: Change = []): Promise<void> {
    for (const law of new Set(problems.map(this.lawOf))) if (this.isNew(this.seen, law, undone, JSON.stringify([start, steps]), true)) await this.explain(start, steps, law, undone);
  }

  /**
   * Whether there is no example yet of this law and these kinds, and `place` has not given one before with this change.
   * What only might break the law is `tried` in its story, and says nothing about another one that has broken it.
   * With `isBroken`, one of several kinds can have broken it alone, also if there is an example of them together.
   */
  private isNew(before: Set<string>, law: string, change: Change, place: string, isBroken = false): boolean {
    const label = `${law} ${show(change)} ${place}`;
    const kinds = this.kindsOf(change);
    const isFound = (own: string[]) => this.found.has(`${law} ${own.join("+")}`);
    if (before.has(label) || (isFound(kinds) && !(isBroken && kinds.some((kind) => !isFound([kind]))))) return false;
    before.add(label);
    return true;
  }

  /** Finds the examples in a story in which the undo of `undone` breaks the law. */
  private async explain(start: StartName, steps: Step[], law: string, undone: Change): Promise<void> {
    const kinds = this.kindsOf(undone);
    if (typeof undone === "string" || kinds.length < 2) return this.keep(start, steps, law, (other) => other.join() === kinds.join());
    const at = this.findCall(steps, undone);
    const place = JSON.stringify([start, steps.toSpliced(at, 1)]);
    let explained = await this.splitUp(start, steps, law, undone);
    if (explained.size === 0) {
      // Only several operations in one call break it. Fewer kinds of them are an example too, if those of no other example are among them.
      const listKnown = (own: string[]) => (this.together.get(law) ?? []).filter((known) => known.every((kind) => own.includes(kind)));
      const isWanted = (own: string[]) => own.length > 0 && own.every((kind) => kinds.includes(kind)) && !this.found.has(`${law} ${own.join("+")}`) && listKnown(own).length === 0;
      let from = isWanted(kinds) ? steps : undefined;
      for (let index = 0; !from && index < undone.length; index++) {
        const fewer = undone.toSpliced(index, 1);
        if (isWanted(this.kindsOf(fewer)) && this.isNew(this.tried, law, fewer, place)) from = await this.pickBroken(start, steps.with(at, { change: fewer }), law, isWanted, 10);
      }
      if (from) await this.keep(start, from, law, isWanted);
      const known = listKnown(kinds).flat();
      explained = new Set(undone.filter(({ op }) => known.includes(op)));
    }
    // The others can break it too, together and without those.
    const rest = undone.filter((operation) => !explained.has(operation));
    if (rest.length < 2 || !this.isNew(this.tried, law, rest, place)) return;
    for (const first of [undone.filter((operation) => explained.has(operation)), []]) {
      const calls = [first, rest].filter((call) => call.length > 0);
      const other = await this.pickBroken(start, steps.toSpliced(at, 1, ...calls.map((change): Step => ({ change }))), law, (own) => own.join() === this.kindsOf(rest).join(), 10);
      if (other) return this.explain(start, other, law, rest);
    }
  }

  private findCall = (steps: Step[], change: Change): number => steps.findLastIndex((step) => "change" in step && show(step.change) === show(change));

  /** Gives each operation of `undone` in turn a call of its own. Those that it returns break the law alone. */
  private async splitUp(start: StartName, steps: Step[], law: string, undone: Operation[]): Promise<Set<Operation>> {
    const at = this.findCall(steps, undone);
    const isFound = (kind: string) => this.found.has(`${law} ${kind}`);
    const explained = new Set<Operation>();
    // First the kinds without an example, because each of them needs one.
    for (const [index, own] of [...undone.entries()].sort(([, a], [, b]) => Number(isFound(a.op)) - Number(isFound(b.op)))) {
      if (isFound(own.op) && explained.size > 0) continue;
      const isSame = (other: string[]) => other.join() === own.op;
      // What comes later is taken back first, and can break the law before this one does.
      for (const later of [undone.slice(index + 1), []]) {
        const calls = [undone.slice(0, index), [own], later].filter((call) => call.length > 0);
        const split = await this.pickBroken(start, steps.toSpliced(at, 1, ...calls.map((change): Step => ({ change }))), law, isSame, 10);
        if (!split) continue;
        explained.add(own);
        if (!isFound(own.op)) await this.keep(start, split, law, isSame);
        break;
      }
    }
    return explained;
  }

  /** The story if it breaks the law. A person picks something else once a story is another one, so other picks get a try too. */
  private async pickBroken(start: StartName, steps: Step[], law: string, isWanted: (kinds: string[]) => boolean, tries = 25): Promise<Step[] | undefined> {
    for (let count = 0; count < tries; count++) {
      const other = steps.map((step) => ("seed" in step ? { seed: step.seed + count } : step));
      const { problems, undone } = await this.run(start, other);
      if (problems.some((problem) => this.lawOf(problem) === law) && isWanted(this.kindsOf(undone))) return other;
      if (!steps.some((step) => "seed" in step)) return undefined;
    }
    return undefined;
  }

  /** Keeps the shortest story whose undo breaks the law with a change of the kinds that are wanted. */
  private async keep(start: StartName, steps: Step[], law: string, isWanted: (kinds: string[]) => boolean): Promise<void> {
    let best = steps;
    const attempt = async (shorter: Step[], tries?: number) => { best = await this.pickBroken(start, shorter, law, isWanted, tries) ?? best; };
    for (let index = best.length - 1; index >= 0; index--) await attempt(best.toSpliced(index, 1));
    for (let index = best.length - 1; index >= 0; index--) {
      const own = best[index];
      if (!("change" in own) || typeof own.change === "string") continue;
      for (let at = own.change.length - 1; at >= 0; at--) {
        const { change } = best[index] as { change: Operation[] };
        if (change.length > 1) await attempt(best.with(index, { change: change.toSpliced(at, 1) }));
      }
    }
    // Then the fields that say nothing about it.
    for (const [index, { length }] of best.map((step) => ("change" in step && typeof step.change !== "string" ? step.change : [])).entries()) {
      for (let at = 0; at < length; at++) {
        const operationOf = () => (best[index] as { change: Operation[] }).change;
        for (const field of Object.keys(operationOf()[at]).filter((own) => own !== "op")) {
          const { [field as "table"]: _left, ...rest } = operationOf()[at];
          await attempt(best.with(index, { change: operationOf().with(at, rest as Operation) }), 1);
        }
      }
    }
    const { problems, undone, texts } = await this.run(start, best);
    const problem = problems.find((other) => this.lawOf(other) === law);
    const kinds = this.kindsOf(undone);
    const key = `${law} ${kinds.join("+")}`;
    if (!problem || this.found.has(key)) return;
    this.found.set(key, [problem, ...texts.map((text) => `    ${text}`)].join("\n"));
    if (kinds.length > 1) this.together.set(law, [...this.together.get(law) ?? [], kinds]);
  }
  list = (): string[] => [...this.found.values()].sort();
}
