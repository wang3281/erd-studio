import { describe, expect, it } from "vitest";
import { createRelation } from "../factory";
import { dropSettledGuesses, isGuess } from "../graph";
import type { Relation } from "../types";

type End = readonly [entityId: string, columnId: string];

/** What the app makes of two equal column names, with some changes. */
const relate = ([sourceEntityId, sourceColumnId]: End, [targetEntityId, targetColumnId]: End, changes: Partial<Relation> = {}): Relation => ({
  ...createRelation({ sourceEntityId, sourceColumnId, targetEntityId, targetColumnId, cardinality: "N:1", source: "inferred" }),
  ...changes,
});

const ORDERS: End = ["orders", "user_id"];
const CARTS: End = ["carts", "user_id"];
const USERS: End = ["users", "user_id"];

describe("isGuess", () => {
  it.each<[Partial<Relation>, boolean]>([
    [{}, true],
    [{ name: "fk_orders_user_id" }, true],
    [{ onDelete: undefined, onUpdate: undefined }, true], // an edit that was taken back
    [{ cardinality: "1:1" }, false],
    [{ cardinality: "1:N" }, false],
    [{ cardinality: "N:M" }, false],
    [{ onDelete: "NO ACTION" }, false],
    [{ onUpdate: "CASCADE" }, false],
    [{ source: "ddl" }, false],
    [{ source: "manual" }, false],
    [{ source: "ai" }, false],
  ])("an inferred relation with %o: %s", (changes, expected) => {
    expect(isGuess(relate(ORDERS, USERS, changes))).toBe(expected);
  });
});

describe("dropSettledGuesses", () => {
  it.each([
    ["declared", relate(ORDERS, USERS, { source: "ddl" })],
    ["drawn from the other end", relate(USERS, ORDERS, { source: "manual", cardinality: "1:N" })],
    ["suggested by AI", relate(ORDERS, USERS, { source: "ai" })],
    ["guessed and then edited", relate(ORDERS, USERS, { onDelete: "CASCADE" })],
  ])("drops the guesses between two columns that a relation joins which was %s", (_, confirmed) => {
    const relations = Object.freeze([
      relate(ORDERS, USERS), relate(CARTS, USERS), confirmed, relate(USERS, ORDERS), relate(CARTS, USERS),
    ]);
    // The rest are the same objects in the same order, also two guesses between the same columns.
    expect(dropSettledGuesses(relations).map((relation: Relation) => relations.indexOf(relation))).toEqual([1, 2, 4]);
  });

  it("gives back a copy when there is no guess", () => {
    const relations = [relate(ORDERS, USERS, { source: "ddl" }), relate(ORDERS, USERS, { source: "manual" })];
    const kept = dropSettledGuesses(relations);
    expect(kept.map((relation) => relations.indexOf(relation))).toEqual([0, 1]);
    expect(kept).not.toBe(relations);
  });

  // The ids in a JSON file can be any text.
  it.each(["|", ",", '"', '","', "\\", "\0"])("tells columns apart whose ids contain %j", (text) => {
    const relations = [
      relate([`a${text}b`, "c"], ["d", `e${text}f`]),
      relate(["a", `b${text}c`], ["d", `e${text}f`], { source: "ddl" }),
      relate([`a${text}b`, `c${text}d`], ["e", "f"], { source: "ddl" }),
    ];
    expect(dropSettledGuesses(relations)).toEqual(relations);
  });

  it("tells columns apart whose ids differ in case", () => {
    const relations = [relate(ORDERS, USERS), relate(["Orders", "User_id"], USERS, { source: "ddl" })];
    expect(dropSettledGuesses(relations)).toEqual(relations);
  });

  it("does not take a column of one end for a column of the other", () => {
    // An id of a column is unique in its table only.
    const relations = [relate(["a", "1"], ["b", "2"]), relate(["a", "2"], ["b", "1"], { source: "ddl" })];
    expect(dropSettledGuesses(relations)).toEqual(relations);
  });

  it("does not look at the columns when there is no guess", () => {
    const reads = new Set<PropertyKey>();
    const declared = new Proxy(relate(ORDERS, USERS, { source: "ddl" }), {
      get(relation, key) { reads.add(key); return Reflect.get(relation, key); },
    });
    dropSettledGuesses([declared]);
    expect([...reads].filter((key) => String(key).endsWith("Id"))).toEqual([]);
  });

  it("does not compare every guess with every relation", () => {
    let reads = 0;
    const relations = Array.from({ length: 2_000 }, (_, i) => new Proxy(
      relate([`t${i >> 1}`, "user_id"], USERS, i % 2 ? { source: "ddl" } : {}),
      { get(relation, key) { reads++; return Reflect.get(relation, key); } },
    ));
    expect(dropSettledGuesses(relations)).toHaveLength(1_000);
    expect(reads).toBeLessThan(50 * relations.length);
  });
});
