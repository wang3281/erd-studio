import "../../test/stubDocument";
import { describe, expect, it } from "vitest";
import { resolveDomains } from "../../core/model/domains";
import { createEcommerceSample } from "../../core/samples/ecommerce";
import { createColumn, createEntity } from "../../core/model/factory";
import { recalcEntityDimensions } from "../measure";
import { buildDisplaySchema, detailLevelForZoom, getDomainBoxes, isStatusColumn, resolveDetailLevel } from "../display";

const sample = createEcommerceSample();
const entities = sample.entities.map(recalcEntityDimensions);
const orders = entities.find((entity) => entity.name === "orders")!;

describe("semantic zoom", () => {
  it.each([
    [0.1, "overview"], [0.494, "overview"], [0.495, "keys"], [0.5, "keys"],
    [1, "keys"], [1.004, "keys"], [1.01, "full"], [3, "full"],
  ] as const)("zoom %s shows %s", (zoom, level) => {
    expect(detailLevelForZoom(zoom)).toBe(level);
  });

  it("can be pinned to one level", () => {
    expect(resolveDetailLevel("full", 0.2)).toBe("full");
    expect(resolveDetailLevel("auto", 0.2)).toBe("overview");
  });
});

describe("buildDisplaySchema", () => {
  const at = (level: "overview" | "keys" | "full") =>
    buildDisplaySchema(entities, sample.relations, level).entities.find((entity) => entity.id === orders.id)!;

  it("shows keys and status columns only at the middle level", () => {
    expect(at("keys").columns.map((column) => column.name)).toEqual(["id", "user_id", "shipping_address_id", "status"]);
    expect(at("keys").hiddenColumnCount).toBe(3);
    expect(at("overview").columns).toEqual([]);
    expect(at("full")).toBe(orders);
  });

  it("only ever makes cards shorter", () => {
    expect(at("overview").height).toBeLessThan(at("keys").height);
    expect(at("keys").height).toBeLessThan(orders.height);
    expect(at("keys").width).toBe(orders.width);
    expect(at("keys").position).toBe(orders.position);
  });

  it("keeps a plain column that a relation is attached to", () => {
    const table = createEntity({ name: "t", columns: [createColumn({ name: "code", type: "TEXT" }), createColumn({ name: "x", type: "TEXT" })] });
    const relation = { ...sample.relations[0], sourceEntityId: table.id, sourceColumnId: table.columns[0].id, targetEntityId: orders.id };
    const [shown] = buildDisplaySchema([table, orders], [relation], "keys").entities;
    expect(shown.columns.map((column) => column.name)).toEqual(["code"]);
  });

  it("drops hidden tables together with their relations", () => {
    const shown = buildDisplaySchema(entities, sample.relations, "full", new Set([orders.id]));
    expect(shown.entities).toHaveLength(6);
    expect(shown.relations.some((relation) =>
      relation.sourceEntityId === orders.id || relation.targetEntityId === orders.id)).toBe(false);
  });
});

it.each([
  ["status", true], ["order_status", true], ["orderStatus", true], ["pay_status_cd", true], ["use_state", true],
  ["statement", false], ["estate", false], ["stateful", false], ["created_at", false],
])("isStatusColumn(%s) is %s", (name, expected) => {
  expect(isStatusColumn({ name })).toBe(expected);
});

describe("getDomainBoxes", () => {
  it("surrounds each domain, or only the selected ones", () => {
    const domains = resolveDomains(entities);
    expect(getDomainBoxes(entities, domains).map((box) => box.key).sort()).toEqual(["member", "order", "product"]);
    expect(getDomainBoxes(entities, domains, new Set(["order"])).map((box) => box.label)).toEqual(["주문/결제"]);
  });
});
