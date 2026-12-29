import { describe, it, expect } from "vitest";
import { getRelationFlow } from "../../model/graph";
import { createSuggestedRelation, resolveAISuggestions } from "../resolve";
import { createEntity, createColumn } from "../../model/factory";
import type { AIRelationSuggestion } from "../types";
import type { Relation } from "../../model/types";

function makeSuggestion(overrides: Partial<AIRelationSuggestion> = {}): AIRelationSuggestion {
  return {
    sourceEntityName: "orders",
    sourceColumnName: "user_id",
    targetEntityName: "users",
    targetColumnName: "id",
    cardinality: "N:1",
    reasoning: "FK pattern",
    confidence: "high",
    ...overrides,
  };
}

function buildEntities() {
  const userIdCol = createColumn({ name: "id", type: "INT", isPrimaryKey: true });
  const users = createEntity({ name: "users", columns: [userIdCol] });

  const orderUserIdCol = createColumn({ name: "user_id", type: "INT" });
  const orders = createEntity({ name: "orders", columns: [orderUserIdCol] });

  return { users, userIdCol, orders, orderUserIdCol };
}

describe("resolveAISuggestions", () => {
  it("resolves valid suggestions to entity/column IDs", () => {
    const { users, userIdCol, orders, orderUserIdCol } = buildEntities();
    const suggestions = [makeSuggestion()];

    const result = resolveAISuggestions(suggestions, [users, orders], []);

    expect(result).toHaveLength(1);
    expect(result[0].unresolvable).toBe(false);
    expect(result[0].sourceEntityId).toBe(orders.id);
    expect(result[0].sourceColumnId).toBe(orderUserIdCol.id);
    expect(result[0].targetEntityId).toBe(users.id);
    expect(result[0].targetColumnId).toBe(userIdCol.id);
  });

  it("marks as unresolvable when entity not found", () => {
    const { users, orders } = buildEntities();
    const suggestions = [makeSuggestion({ sourceEntityName: "nonexistent" })];

    const result = resolveAISuggestions(suggestions, [users, orders], []);

    expect(result[0].unresolvable).toBe(true);
    expect(result[0].unresolvableReason).toContain("nonexistent");
  });

  it("marks as unresolvable when column not found", () => {
    const { users, orders } = buildEntities();
    const suggestions = [makeSuggestion({ sourceColumnName: "bad_col" })];

    const result = resolveAISuggestions(suggestions, [users, orders], []);

    expect(result[0].unresolvable).toBe(true);
    expect(result[0].unresolvableReason).toContain("bad_col");
  });

  it("detects duplicates against existing relations", () => {
    const { users, userIdCol, orders, orderUserIdCol } = buildEntities();
    const existing: Relation[] = [
      {
        id: "r1",
        sourceEntityId: orders.id,
        sourceColumnId: orderUserIdCol.id,
        targetEntityId: users.id,
        targetColumnId: userIdCol.id,
        cardinality: "N:1",
        source: "ddl",
      },
    ];
    const suggestions = [makeSuggestion()];

    const result = resolveAISuggestions(suggestions, [users, orders], existing);

    expect(result[0].duplicate).toBe(true);
  });

  it("detects reverse-direction duplicates", () => {
    const { users, userIdCol, orders, orderUserIdCol } = buildEntities();
    const existing: Relation[] = [
      {
        id: "r1",
        sourceEntityId: users.id,
        sourceColumnId: userIdCol.id,
        targetEntityId: orders.id,
        targetColumnId: orderUserIdCol.id,
        cardinality: "1:N",
        source: "ddl",
      },
    ];
    const suggestions = [makeSuggestion()];

    const result = resolveAISuggestions(suggestions, [users, orders], existing);

    expect(result[0].duplicate).toBe(true);
  });

  it("marks repeated suggestions in the same response as duplicates", () => {
    const { users, orders } = buildEntities();

    const result = resolveAISuggestions([makeSuggestion(), makeSuggestion()], [users, orders], []);

    expect(result.map((item) => item.duplicate)).toEqual([false, true]);
  });

  it("lets one suggestion confirm a relation that was only guessed", () => {
    const { users, userIdCol, orders, orderUserIdCol } = buildEntities();
    const guess: Relation = {
      id: "r1",
      sourceEntityId: orders.id,
      sourceColumnId: orderUserIdCol.id,
      targetEntityId: users.id,
      targetColumnId: userIdCol.id,
      cardinality: "N:1",
      source: "inferred",
    };
    const findDuplicates = (existing: Relation) =>
      resolveAISuggestions([makeSuggestion(), makeSuggestion()], [users, orders], [existing]).map((item) => item.duplicate);

    expect(findDuplicates(guess)).toEqual([false, true]);
    expect(findDuplicates({ ...guess, source: "ai" })).toEqual([true, true]);
    // Somebody has edited this one.
    expect(findDuplicates({ ...guess, onDelete: "CASCADE" })).toEqual([true, true]);

    // A drawn relation comes after the guesses.
    const drawn: Relation = { ...guess, id: "r2", source: "manual" };
    expect(resolveAISuggestions([makeSuggestion()], [users, orders], [guess, drawn])[0].duplicate).toBe(true);
  });

  it("case-insensitive name matching", () => {
    const { users, orders } = buildEntities();
    const suggestions = [makeSuggestion({ sourceEntityName: "ORDERS", targetEntityName: "USERS" })];

    const result = resolveAISuggestions(suggestions, [users, orders], []);

    expect(result[0].unresolvable).toBe(false);
  });

  it("matches visually identical NFC and NFD names", () => {
    const { users, orders } = buildEntities();
    orders.name = "cafe\u0301_orders";
    const suggestion = makeSuggestion({ sourceEntityName: "café_orders" });

    expect(resolveAISuggestions([suggestion], [users, orders], [])[0].unresolvable).toBe(false);
  });

  it("does not suffer pairKey delimiter collisions when entity or column IDs contain ':' or '->'", () => {
    const col1 = { ...createColumn({ name: "c1", type: "INT" }), id: "b:c" };
    const col2 = { ...createColumn({ name: "c2", type: "INT" }), id: "c" };
    const colTarget = { ...createColumn({ name: "id", type: "INT", isPrimaryKey: true }), id: "tcol" };
    const ent1 = { ...createEntity({ name: "ent1", columns: [col1] }), id: "a" };
    const ent2 = { ...createEntity({ name: "ent2", columns: [col2] }), id: "a:b" };
    const target = { ...createEntity({ name: "target", columns: [colTarget] }), id: "t" };

    const existing: Relation[] = [
      {
        id: "r1",
        sourceEntityId: ent1.id, // "a"
        sourceColumnId: col1.id, // "b:c" -> old key "a:b:c->t:tcol"
        targetEntityId: target.id,
        targetColumnId: colTarget.id,
        cardinality: "N:1",
        source: "ddl",
      },
    ];

    // Suggestion references ent2 ("a:b") + col2 ("c") -> old key would also be "a:b:c->t:tcol"
    const suggestion = makeSuggestion({
      sourceEntityName: "ent2",
      sourceColumnName: "c2",
      targetEntityName: "target",
      targetColumnName: "id",
    });

    const result = resolveAISuggestions([suggestion], [ent1, ent2, target], existing);
    expect(result[0].unresolvable).toBe(false);
    expect(result[0].duplicate).toBe(false);
  });
});

describe("createSuggestedRelation", () => {
  it.each(["N:1", "1:N"] as const)("keeps the direction of %s, also after a change to 1:1", (cardinality) => {
    const { users, userIdCol, orders, orderUserIdCol } = buildEntities();
    const suggestion = makeSuggestion(cardinality === "N:1" ? {} : {
      sourceEntityName: users.name, sourceColumnName: userIdCol.name,
      targetEntityName: orders.name, targetColumnName: orderUserIdCol.name, cardinality,
    });
    const relation = createSuggestedRelation(resolveAISuggestions([suggestion], [users, orders], [])[0]);
    expect(relation.source).toBe("ai");
    for (const changed of [relation, { ...relation, cardinality: "1:1" as const }]) {
      expect(getRelationFlow(changed, { entities: [users, orders], relations: [] })).toMatchObject({
        parentEntityId: users.id, childEntityId: orders.id, childColumnId: orderUserIdCol.id,
      });
    }
  });
});
