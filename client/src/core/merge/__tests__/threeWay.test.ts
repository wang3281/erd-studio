import { describe, expect, it } from "vitest";
import { createColumn, createEntity, createRelation, createSchema } from "../../model/factory";
import { getColumnPair, getRelationFlow } from "../../model/graph";
import type { Column, Entity, ERDSchema, Relation } from "../../model/types";
import { hasEqualValues, listTableChanges, mergeChanges } from "../threeWay";

const column = (id: string, changes: Partial<Column> = {}): Column => ({ ...createColumn({ name: id, type: "BIGINT" }), id, ...changes });
const table = (name: string, columns = [column(`${name}.id`)]): Entity => ({ ...createEntity({ name, columns }), id: name });
const relation = (id: string, source: string, target: string, changes: Partial<Relation> = {}): Relation => ({
  ...createRelation({
    sourceEntityId: source.split(".")[0],
    sourceColumnId: source,
    targetEntityId: target.split(".")[0],
    targetColumnId: target,
    cardinality: "N:1",
    source: "manual",
  }),
  id,
  ...changes,
});

const base: ERDSchema = {
  ...createSchema({ name: "shop" }),
  entities: [table("users", [column("users.id"), column("users.email")]), table("orders", [column("orders.id"), column("orders.user_id")]), table("logs")],
  relations: [relation("fk", "orders.user_id", "users.id")],
};

type Edit = (schema: ERDSchema) => void;
/** Like the reducer, this leaves everything that is not edited the same object. */
const edit = (schema: ERDSchema, ...edits: Edit[]): ERDSchema => {
  const next = { ...schema, entities: schema.entities.map((entity) => ({ ...entity, columns: entity.columns.map((item) => ({ ...item })) })), relations: schema.relations.map((item) => ({ ...item })) };
  for (const change of edits) change(next);
  return next;
};
const sent = (schema: ERDSchema): ERDSchema => JSON.parse(JSON.stringify(schema));
const find = (schema: ERDSchema, name: string) => schema.entities.find((entity) => entity.id === name)!;
const columnIds = (schema: ERDSchema, name: string) => find(schema, name).columns.map(({ id }) => id);

describe("mergeChanges", () => {
  it("keeps mine as it is while the other side has changed nothing", () => {
    const mine = edit(base, (schema) => { find(schema, "users").comment = "People"; });
    const merged = mergeChanges(base, mine, sent(base));
    expect(merged.entities).toBe(mine.entities);
    expect(merged.relations).toBe(mine.relations);
  });

  it("takes over what the other side changed, and leaves the other tables the same objects", () => {
    const theirs = sent(edit(base, (schema) => {
      find(schema, "users").columns.push(column("users.phone"));
      schema.entities.push(table("coupons"));
      schema.relations.push(relation("log", "logs.id", "users.id"));
    }));
    const merged = mergeChanges(base, base, theirs);
    expect(hasEqualValues(merged, theirs)).toBe(true);
    expect(find(merged, "orders")).toBe(find(base, "orders"));
    expect(merged.relations[0]).toBe(base.relations[0]);
  });

  it("brings changes of the same table and column together", () => {
    const mine = edit(base, (schema) => {
      find(schema, "users").position = { x: 700, y: 20 };
      find(schema, "users").columns[1].type = "VARCHAR(320)";
      find(schema, "users").columns.push(column("users.mine"));
    });
    const theirs = sent(edit(base, (schema) => {
      find(schema, "users").comment = "People";
      find(schema, "users").columns[1].comment = "Login";
      find(schema, "users").columns.splice(1, 0, column("users.theirs"));
    }));
    const merged = find(mergeChanges(base, mine, theirs), "users");
    expect(merged).toMatchObject({ comment: "People", position: { x: 700, y: 20 } });
    expect(merged.columns.map(({ id }) => id)).toEqual(["users.id", "users.theirs", "users.email", "users.mine"]);
    expect(merged.columns[2]).toMatchObject({ type: "VARCHAR(320)", comment: "Login" });
  });

  it("prefers mine where both sides changed the same property, also when it was cleared", () => {
    const withComment = edit(base, (schema) => { find(schema, "users").comment = "People"; });
    const theirs = sent(edit(withComment, (schema) => {
      find(schema, "users").comment = "Accounts";
      find(schema, "logs").name = "events";
    }));
    const mine = edit(withComment, (schema) => {
      delete find(schema, "users").comment;
      find(schema, "logs").name = "audit";
    });
    const merged = mergeChanges(withComment, mine, theirs);
    expect(find(merged, "users").comment).toBeUndefined();
    expect(find(merged, "logs").name).toBe("audit");
  });

  it("deletes what one side deleted, unless the other side changed it", () => {
    const withoutLogs: Edit = (schema) => { schema.entities = schema.entities.filter(({ id }) => id !== "logs"); };
    const movesLogs: Edit = (schema) => { find(schema, "logs").position = { x: 1, y: 1 }; };
    const editsLogs: Edit = (schema) => { find(schema, "logs").columns.push(column("logs.at")); };
    for (const [mine, theirs] of [[base, sent(edit(base, withoutLogs))], [edit(base, withoutLogs), sent(base)]]) {
      expect(find(mergeChanges(base, mine, theirs), "logs")).toBeUndefined();
    }
    expect(find(mergeChanges(base, edit(base, movesLogs), edit(base, withoutLogs)), "logs")).toBeUndefined();
    expect(columnIds(mergeChanges(base, edit(base, editsLogs), edit(base, withoutLogs)), "logs")).toEqual(["logs.id", "logs.at"]);
    expect(columnIds(mergeChanges(base, edit(base, withoutLogs), edit(base, editsLogs)), "logs")).toEqual(["logs.id", "logs.at"]);
  });

  it("keeps the relations of a table or column that one side deleted and the other side changed", () => {
    const withoutOrders = edit(base, (schema) => { schema.entities.splice(1, 1); schema.relations = []; });
    const withoutColumn = edit(base, (schema) => { find(schema, "orders").columns.pop(); schema.relations = []; });
    const changed = edit(base, (schema) => { find(schema, "orders").columns[1].comment = "Buyer"; });
    const onlyDeleted = edit(base, (schema) => { schema.relations = []; });
    for (const deleted of [withoutOrders, withoutColumn]) {
      expect(mergeChanges(base, changed, sent(deleted)).relations).toEqual(base.relations);
      expect(mergeChanges(base, deleted, sent(changed)).relations).toEqual(base.relations);
      expect(mergeChanges(base, deleted, sent(base)).relations).toBe(deleted.relations);
    }
    expect(mergeChanges(base, onlyDeleted, sent(changed)).relations).toEqual([]);
    expect(mergeChanges(base, changed, sent(onlyDeleted)).relations).toEqual([]);
  });

  it("drops relations whose table or column is gone", () => {
    const withoutUsers = edit(base, (schema) => {
      schema.entities = schema.entities.filter(({ id }) => id !== "users");
      schema.relations = [];
    });
    const drawn = edit(base, (schema) => { schema.relations.push(relation("log", "logs.id", "users.id")); });
    expect(mergeChanges(base, drawn, withoutUsers).relations).toEqual([]);
    expect(mergeChanges(base, withoutUsers, drawn).relations).toEqual([]);

    const withoutColumn = edit(base, (schema) => { find(schema, "logs").columns = [column("logs.other")]; });
    expect(mergeChanges(base, drawn, withoutColumn).relations.map(({ id }) => id)).toEqual(["fk"]);
  });

  it("keeps one relation where both sides drew the same", () => {
    const mine = edit(base, (schema) => { schema.relations.push(relation("mine", "logs.id", "users.id")); });
    const theirs = edit(base, (schema) => { schema.relations.push(relation("theirs", "logs.id", "users.id", { cardinality: "1:1" })); });
    expect(mergeChanges(base, mine, theirs).relations.map(({ id }) => id)).toEqual(["fk", "theirs"]);
  });

  it("keeps a relation that one side deleted and drew again", () => {
    const redraw = (changes: Partial<Relation>): Edit => (schema) => { schema.relations = [relation("again", "orders.user_id", "users.id", changes)]; };
    const redrawn = edit(base, redraw({ cardinality: "1:1" }));
    const commented = edit(base, (schema) => { find(schema, "logs").comment = "Log"; });
    expect(mergeChanges(base, redrawn, commented).relations).toBe(redrawn.relations);
    expect(mergeChanges(base, commented, redrawn).relations).toEqual(redrawn.relations);

    // The other side changed the old one, or drew it again too. One of them is left, with what both changed.
    const cascades = edit(base, (schema) => { schema.relations[0].onDelete = "CASCADE"; });
    expect(mergeChanges(base, redrawn, cascades).relations).toMatchObject([{ id: "fk", cardinality: "1:1", onDelete: "CASCADE" }]);
    expect(mergeChanges(base, cascades, redrawn).relations).toMatchObject([{ id: "again", cardinality: "1:1", onDelete: "CASCADE" }]);

    // Somebody confirms a suggestion while it is edited here.
    const suggested = edit(base, (schema) => { schema.relations[0].source = "ai"; });
    const edited = edit(suggested, (schema) => { schema.relations[0].onDelete = "CASCADE"; });
    expect(mergeChanges(suggested, edited, edit(suggested, redraw({}))).relations).toMatchObject([{ id: "again", source: "manual", onDelete: "CASCADE" }]);
  });

  it("keeps what I set in a relation that the other side drew too", () => {
    const empty = edit(base, (schema) => { schema.relations = []; });
    const guessed = edit(base, (schema) => { schema.relations[0].source = "inferred"; });
    const draw = (id: string, changes: Partial<Relation>) => edit(empty, (schema) => { schema.relations = [relation(id, "orders.user_id", "users.id", changes)]; });
    const mine = draw("mine", { cardinality: "1:1", onDelete: "CASCADE" });
    for (const [start, source] of [[empty, "manual"], [empty, "ai"], [guessed, "manual"], [guessed, "ai"]] as const) {
      expect(mergeChanges(start, mine, draw("theirs", { source })).relations, source)
        .toMatchObject([{ id: "theirs", source: "manual", cardinality: "1:1", onDelete: "CASCADE" }]);
    }
    // A suggestion takes nothing from what somebody has drawn.
    expect(mergeChanges(empty, draw("mine", { source: "ai" }), draw("theirs", { cardinality: "1:1", onDelete: "CASCADE" })).relations)
      .toMatchObject([{ id: "theirs", source: "manual", cardinality: "1:1", onDelete: "CASCADE" }]);
  });

  it("does not turn a relation that both sides drew or changed in their own way", () => {
    const ends = ["orders.user_id", "users.id"] as const;
    const forms = [
      relation("", ...ends), relation("", "users.id", "orders.user_id", { cardinality: "1:N" }),
      relation("", ...ends, { cardinality: "1:1" }), relation("", "users.id", "orders.user_id", { cardinality: "1:1", source: "ddl" }),
      relation("", ...ends, { cardinality: "1:N" }), relation("", ...ends, { cardinality: "N:M" }),
    ];
    const childOf = (schema: ERDSchema) => getRelationFlow(schema.relations[0], schema).childEntityId;
    const put = (form: Relation, id: string) => edit(base, (schema) => { schema.relations = [{ ...form, id }]; });
    for (const before of forms) {
      for (const my of forms) {
        for (const their of forms) {
          for (const [myId, theirId] of [["fk", "fk"], ["mine", "theirs"]]) {
            const [mine, theirs] = [put(my, myId), put(their, theirId)];
            const merged = mergeChanges(put(before, "fk"), mine, theirs);
            expect(merged.relations.length).toBe(1);
            expect([childOf(mine), childOf(theirs)]).toContain(childOf(merged));
            if (childOf(mine) === childOf(theirs)) expect(childOf(merged)).toBe(childOf(mine));
          }
        }
      }
    }
  });

  it("keeps the mark of a name without quotes when a table gets its old name back", () => {
    const named = (name: string, unquotedName?: string) => edit(base, (schema) => { Object.assign(schema.entities[0], { name, unquotedName }); });
    const renamed = named("Members", "Users");
    const moved = sent(edit(named("Members"), (schema) => { schema.entities[0].position = { x: 5, y: 5 }; }));
    expect(mergeChanges(renamed, named("Users", "Users"), moved).entities[0]).toMatchObject({ name: "Users", unquotedName: "Users", position: { x: 5, y: 5 } });
  });

  it("keeps what both sides did to a table that the base does not know", () => {
    const withoutLogs = edit(base, (schema) => { schema.entities.pop(); });
    const mine = edit(base, (schema) => { find(schema, "logs").comment = "Log"; });
    const theirs = sent(edit(base, (schema) => { Object.assign(find(schema, "logs"), { domain: "ops" }).columns.push(column("logs.at")); }));
    const merged = mergeChanges(withoutLogs, mine, theirs);
    expect(find(merged, "logs")).toMatchObject({ comment: "Log", domain: "ops" });
    expect(columnIds(merged, "logs")).toEqual(["logs.id", "logs.at"]);
  });

  it("drops a guess that the other side settled, but not one that a side has kept next to a relation", () => {
    const relationIds = ({ relations }: ERDSchema) => relations.map(({ id }) => id);
    const guess = relation("guess", "logs.id", "users.id", { source: "inferred" });
    const guessed = edit(base, (schema) => { schema.relations.push(guess); });
    const settled = edit(base, (schema) => { schema.relations.push(relation("drawn", "users.id", "logs.id")); });
    expect(relationIds(mergeChanges(guessed, guessed, settled))).toEqual(["fk", "drawn"]);
    expect(relationIds(mergeChanges(guessed, settled, sent(guessed)))).toEqual(["fk", "drawn"]);
    expect(relationIds(mergeChanges(base, guessed, settled))).toEqual(["fk", "drawn"]);

    // A file, or a project of an older version, can hold both.
    const both = edit(settled, (schema) => { schema.relations.push(guess); });
    const commented = sent(edit(both, (schema) => { find(schema, "users").comment = "People"; }));
    expect(hasEqualValues(mergeChanges(both, both, commented), commented)).toBe(true);
    expect(mergeChanges(both, both, sent(both)).relations).toBe(both.relations);
    expect(relationIds(mergeChanges(base, base, sent(both)))).toEqual(["fk", "drawn", "guess"]);
  });

  it("keeps the order that one side gave the columns", () => {
    const reversed = edit(base, (schema) => { find(schema, "users").columns.reverse(); });
    const added = edit(base, (schema) => { find(schema, "users").columns.push(column("users.phone")); });
    expect(columnIds(mergeChanges(base, reversed, added), "users")).toEqual(["users.email", "users.phone", "users.id"]);
    expect(columnIds(mergeChanges(base, added, reversed), "users")).toEqual(["users.email", "users.phone", "users.id"]);
  });

  it("holds for random changes of both sides", () => {
    // mulberry32
    let seed = 20261229;
    const random = () => {
      seed = (seed + 0x6D2B79F5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T,>(list: T[]): T => list[Math.floor(random() * list.length)];
    let count = 0;
    const change = (schema: ERDSchema, side: string): ERDSchema => edit(schema, ...Array.from({ length: Math.floor(random() * 6) }, (): Edit => (next) => {
      const entity = pick(next.entities);
      const id = `${side}${count++}`;
      const kind = Math.floor(random() * 10);
      const known = pick(next.relations);
      if (kind === 0 || !entity) next.entities.splice(Math.floor(random() * 9), 0, table(id));
      else if (kind === 1) {
        next.entities = next.entities.filter((item) => item !== entity);
        next.relations = next.relations.filter((item) => item.sourceEntityId !== entity.id && item.targetEntityId !== entity.id);
      } else if (kind === 2) entity.columns.push(column(`${entity.id}.${id}`));
      else if (kind === 3) {
        const [gone] = entity.columns.splice(Math.floor(random() * entity.columns.length), 1);
        next.relations = next.relations.filter((item) => item.sourceColumnId !== gone?.id && item.targetColumnId !== gone?.id);
      } else if (kind === 4) entity.comment = id;
      else if (kind === 5) entity.position = { x: count, y: count };
      else if (kind === 6 && entity.columns.length > 0) pick(entity.columns).type = id;
      else if (kind === 7 && known) known.onDelete = known.onDelete ? undefined : "CASCADE";
      else if (kind === 8 && known) next.relations = [...next.relations.filter((item) => item !== known), { ...known, id, cardinality: "1:1" }];
      else if (entity.columns.length > 0) {
        const target = pick(next.entities.filter(({ columns }) => columns.length > 0));
        next.relations.push({ ...relation(id, pick(entity.columns).id, pick(target.columns).id), sourceEntityId: entity.id, targetEntityId: target.id });
      }
    }));

    for (let round = 0; round < 3_000; round += 1) {
      const start = change(change(base, "a"), "b");
      const mine = change(start, "m");
      const theirs = sent(change(start, "t"));
      const label = `round ${round}`;
      expect(hasEqualValues(mergeChanges(start, start, theirs), theirs), label).toBe(true);
      expect(mergeChanges(start, mine, sent(start)).entities, label).toBe(mine.entities);
      expect(mergeChanges(start, mine, sent(start)).relations, label).toBe(mine.relations);
      expect(hasEqualValues(mergeChanges(start, mine, sent(mine)), mine), label).toBe(true);

      const merged = mergeChanges(start, mine, theirs);
      // Nothing is left to take over after a merge.
      expect(hasEqualValues(mergeChanges(theirs, merged, theirs), merged), label).toBe(true);
      const ids = merged.entities.flatMap((entity) => [entity.id, ...entity.columns.map(({ id }) => id)]);
      expect(new Set(ids).size, label).toBe(ids.length);
      const columnsOf = new Map(merged.entities.map((entity) => [entity.id, entity.columns.map(({ id }) => id)]));
      for (const item of merged.relations) {
        expect(columnsOf.get(item.sourceEntityId), label).toContain(item.sourceColumnId);
        expect(columnsOf.get(item.targetEntityId), label).toContain(item.targetColumnId);
      }
      const [joined, ...joinedBySide] = [merged, mine, theirs].map(({ relations }) => relations.map(getColumnPair));
      const isUnique = (pairs: string[]) => new Set(pairs).size === pairs.length;
      if (joinedBySide.every(isUnique)) expect(isUnique(joined), label).toBe(true);
      // What a side added is there, unless its table was deleted by the other side.
      for (const [added, other] of [[mine, theirs], [theirs, mine]]) {
        for (const entity of added.entities) {
          if (!start.entities.some(({ id }) => id === entity.id)) expect(columnsOf.has(entity.id), label).toBe(true);
          const drawn = added.relations.filter(({ id, sourceEntityId }) => sourceEntityId === entity.id && !start.relations.some((item) => item.id === id));
          for (const item of drawn) {
            const hasEnds = columnsOf.get(entity.id)?.includes(item.sourceColumnId) && columnsOf.get(item.targetEntityId)?.includes(item.targetColumnId);
            if (hasEnds) expect(joined, label).toContain(getColumnPair(item));
          }
          if (!other.entities.some(({ id }) => id === entity.id)) continue;
          const old = start.entities.find(({ id }) => id === entity.id);
          for (const { id } of entity.columns) {
            if (!old?.columns.some((item) => item.id === id)) expect(columnsOf.get(entity.id), label).toContain(id);
          }
        }
      }
    }
  });
});

describe("hasEqualValues", () => {
  it("does not see what opening a project leaves out", () => {
    const renamed = edit(base, (schema) => {
      Object.assign(find(schema, "users"), { unquotedName: "Users" });
      Object.assign(find(schema, "users").columns[1], { unquotedName: "Email", primaryKeyPosition: 1 });
    });
    expect(hasEqualValues(renamed, base)).toBe(true);
    expect(hasEqualValues(edit(base, (schema) => { schema.entities[0].unquotedName = "users"; }), base)).toBe(false);
  });

  it("sees every edit, but not the size of a card", () => {
    expect(hasEqualValues(base, sent(edit(base, (schema) => { schema.entities[0].width = 999; })))).toBe(true);
    expect(hasEqualValues(base, sent(edit(base, (schema) => { schema.relations[0].onDelete = "CASCADE"; })))).toBe(false);
  });
});

describe("listTableChanges", () => {
  const namesOf = ({ added, changed, removed }: ReturnType<typeof listTableChanges>) =>
    Object.fromEntries(Object.entries({ added, changed, removed }).map(([kind, tables]) => [kind, tables.map(({ name }) => name)]));

  it("names tables with other content, and a relation at its child table", () => {
    const after = sent(edit(base, (schema) => {
      schema.entities = schema.entities.filter(({ id }) => id !== "logs");
      schema.entities.push(table("coupons"));
      schema.relations[0].onDelete = "CASCADE";
    }));
    expect(namesOf(listTableChanges(base, after))).toEqual({ added: ["coupons"], changed: ["orders"], removed: ["logs"] });

    // The same relation, drawn from the parent.
    const drawn = (onDelete?: "CASCADE") => edit(base, (schema) => { schema.relations = [relation("fk", "users.id", "orders.user_id", { cardinality: "1:N", onDelete })]; });
    expect(namesOf(listTableChanges(drawn(), drawn("CASCADE"))).changed).toEqual(["orders"]);
  });

  it("leaves out what only moved", () => {
    const after = sent(edit(base, (schema) => { find(schema, "users").position = { x: 5, y: 5 }; }));
    expect(listTableChanges(base, after)).toEqual({ added: [], changed: [], removed: [] });
    expect(hasEqualValues(base, after)).toBe(false);
  });
});
