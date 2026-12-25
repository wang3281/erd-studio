import { describe, expect, it } from "vitest";
import { resolveDomains } from "../../core/model/domains";
import { createEcommerceSample } from "../../core/samples/ecommerce";
import { resolveEmphasis, type EmphasisInput } from "../emphasis";

const sample = createEcommerceSample();
const id = (name: string) => sample.entities.find((entity) => entity.name === name)!.id;
const names = (ids: Iterable<string>) =>
  [...ids].map((entityId) => sample.entities.find((entity) => entity.id === entityId)!.name).sort();

function resolve(input: Partial<EmphasisInput>) {
  return resolveEmphasis({
    schema: sample,
    selection: { type: "none" },
    depth: 1,
    path: null,
    domainKeys: new Set(),
    domains: resolveDomains(sample.entities),
    showInferredRelations: true,
    ...input,
  });
}

describe("resolveEmphasis", () => {
  it("singles nothing out while idle", () => {
    expect(resolve({}).emphasis).toBeNull();
  });

  it("lights the selected table and its direct neighbours", () => {
    const { emphasis, focusIds } = resolve({ selection: { type: "entity", entityId: id("payments") } });
    expect(emphasis!.kind).toBe("focus");
    expect(names(emphasis!.entityIds)).toEqual(["orders", "payments"]);
    expect(names(focusIds)).toEqual(["payments"]);
  });

  it("puts a join path above a selection and a domain filter", () => {
    const { emphasis, focusIds, joinPath } = resolve({
      selection: { type: "entity", entityId: id("payments") },
      domainKeys: new Set(["member"]),
      path: { fromId: id("users"), toId: id("discount_coupons") },
    });
    expect(emphasis!.kind).toBe("path");
    expect(names(emphasis!.entityIds)).toEqual(["discount_coupons", "order_items", "orders", "users"]);
    expect(names(focusIds)).toEqual(["discount_coupons", "users"]);
    expect(joinPath!.relationIds.size).toBe(3);
  });

  it("marks only the start while the second table is still to be picked", () => {
    const { emphasis, focusIds } = resolve({ path: { fromId: id("users"), toId: null } });
    expect(emphasis).toBeNull();
    expect(names(focusIds)).toEqual(["users"]);
  });

  it("ignores a path or selection that names a deleted table", () => {
    expect(resolve({ path: { fromId: "gone", toId: id("users") } }).focusIds.size).toBe(0);
    expect(resolve({ selection: { type: "entity", entityId: "gone" } }).emphasis).toBeNull();
  });

  it("keeps relations inside the chosen domains", () => {
    const { emphasis } = resolve({ domainKeys: new Set(["order"]) });
    expect(names(emphasis!.entityIds)).toEqual(["order_items", "orders", "payments"]);
    expect(emphasis!.relationIds.size).toBe(2);
  });

  it("lets go of a selected relation that is no longer shown", () => {
    const [relation, ...others] = sample.relations;
    const inferred = { ...sample, relations: [{ ...relation, source: "inferred" as const }, ...others] };
    const selection = { type: "relation" as const, relationId: relation.id };
    expect(resolve({ schema: inferred, selection, showInferredRelations: true }).emphasis?.relationIds).toEqual(new Set([relation.id]));
    expect(resolve({ schema: inferred, selection, showInferredRelations: false }).emphasis).toBeNull();
  });
});
