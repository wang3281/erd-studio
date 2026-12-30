import { createColumn, createEntity, createRelation, keyOf as orderOfKey, spread, withKeyOrder, type Claim, type Column, type Diagram, type Relation, type Table } from "../product/mcp";
import type { Random } from "./story";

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
    const directed = relation.cardinality === "1:N" ? ends.toReversed() : relation.cardinality === "N:1" ? ends : ends.toSorted();
    parts.set(keyOf("relation", "", relation.id), {
      kind: "relation", name: `the relation ${directed.map((end) => names.get(end)).join(" -> ")}`, needs: [...ends, ...ends.map((end) => keyOf((JSON.parse(end) as string[])[0]))],
      values: { ends: `${directed.join()} ${relation.cardinality.replace("1:N", "N:1")}`, onDelete: relation.onDelete, onUpdate: relation.onUpdate, isConfirmed: isConfirmed(relation) },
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

/** The ids of everything that is not the same in two versions of a project. */
export function listChanged(before: Diagram, after: Diagram): Set<string> {
  const [old, now] = [before, after].map(listParts);
  const keys = [...new Set([...old.keys(), ...now.keys()])].filter((key) => JSON.stringify(old.get(key)) !== JSON.stringify(now.get(key)));
  return new Set(keys.map((key) => (JSON.parse(key) as string[]).at(-1)!));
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
  /** The columns that a relation of others joins already. */
  const joined = new Set([...now].filter(([key, part]) => part.kind === "relation" && !mine.has(key)).map(([, { needs }]) => needs.slice(0, 2).sort().join()));
  /** A table with a column that others have made, changed or deleted. */
  const used = new Set([...now.keys(), ...mine.keys()].filter((key) => (now.get(key) ?? mine.get(key))!.kind === "column" && (!isSame(now.get(key), mine.get(key)) || now.get(key)?.hasMark !== mine.get(key)?.hasMark)).flatMap((key) => (now.get(key) ?? mine.get(key))!.needs));
  // Or whose columns they have put in another order.
  const orderOf = (diagram: Diagram, id: string) => diagram.entities.find((table) => table.id === id)?.columns.map((column) => column.id).join();
  for (const { id } of after.entities) if (orderOf(current, id) !== orderOf(after, id)) used.add(keyOf(id));
  for (const id of listTurnedKeys(after, current)) {
    used.add(keyOf(id));
    for (const column of after.entities.find((table) => table.id === id)!.columns) if (column.isPrimaryKey) used.add(keyOf(id, column.id));
  }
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
      if (!d) problems.push(`undo: loses a ${kind} that somebody has added since, ${name}`);
      else if (!isSame(c, d)) problems.push(`undo: changes a ${kind} that somebody has added since, ${name}`);
    } else if (!b && !c) {
      // My change had deleted it.
      const canReturn = a!.needs.every((need) => is.has(need)) && !(kind === "relation" && joined.has(a!.needs.slice(0, 2).sort().join()));
      if (!d && canReturn) problems.push(`undo: does not bring back a ${kind} that my change deleted, ${name}`);
      else if (d && !isSame(a, d)) problems.push(`undo: brings back a ${kind} with other values, ${name}`);
    } else if (!a) {
      // My change had added it. Where somebody has put a table says nothing about whether it is wanted.
      // A column whose foreign key others have deleted is one that they have touched.
      const isUsed = !isSame(b, c, ["position"]) || b!.hasMark !== c!.hasMark || needed.has(key) || used.has(key);
      if (d && !isUsed && !isInKept(c!)) problems.push(`undo: leaves a ${kind} that my change added, ${name}`);
      if (!d && (!isSame(b, c, ["position"]) || needed.has(key))) problems.push(`undo: takes away a ${kind} that somebody has changed or uses since, ${name}`);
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
  // Two columns that others have put in another order, in the table or in its key, keep that. If others have moved
  // none, all of them go back.
  for (const { id, name, columns } of result.entities) {
    const tables = [before, after, current, result].map(({ entities }) => entities.find((table) => table.id === id));
    if (!tables[0]) continue;
    // My change had deleted it, so it comes back as it was.
    if (!tables[1] && !tables[2]) tables[1] = tables[2] = tables[0];
    const judge = (what: string, lists: (string[] | undefined)[], other?: string[]) => {
      const common = lists[3]!.filter((own) => lists.every((list) => list?.includes(own)));
      const orderIn = (list?: string[]) => list?.filter((own) => common.includes(own)) ?? [];
      const [first, second, third, last] = lists.map(orderIn);
      if (last.join() === orderIn(other).join()) return;
      const isBefore = (list: string[], a: string, b: string) => list.indexOf(a) < list.indexOf(b);
      if (third.join() === second.join()) {
        if (last.join() !== first.join()) problems.push(`undo: does not take back what my change did, the order of ${what} of ${name}`);
      } else if (third.some((a, index) => third.slice(index + 1).some((b) => isBefore(second, b, a) && isBefore(last, b, a)))) {
        problems.push(`undo: takes back what somebody has changed since, the order of ${what} of ${name}`);
      }
    };
    judge("the columns", tables.map((table) => table?.columns.map((column) => column.id)));
    const keys = tables.map((table) => table && orderOfKey(table));
    // A key without an order of its own follows the columns, which others can have moved.
    judge("the key", keys.map((key) => key?.ids), keys[0]!.isOwn || keys[3]!.isOwn ? undefined : columns.map((column) => column.id));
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
