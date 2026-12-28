import "../../../test/stubDocument";
import { describe, expect, it } from "vitest";
import { recalcEntityDimensions } from "../../../canvas/measure";
import { getDomainBoxes } from "../../../canvas/display";
import { createColumn, createEntity, createRelation } from "../../model/factory";
import { resolveDomains } from "../../model/domains";
import type { Entity } from "../../model/types";
import { createEcommerceSample } from "../../samples/ecommerce";
import { layoutByDomain } from "../domain";

const overlaps = (a: { x: number; y: number; width: number; height: number }, b: typeof a) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

function expectNoOverlap(boxes: Array<{ x: number; y: number; width: number; height: number }>) {
  boxes.forEach((a, index) => boxes.slice(index + 1).forEach((b) => expect(overlaps(a, b)).toBe(false)));
}

const relate = (source: Entity, target: Entity) => createRelation({
  sourceEntityId: source.id,
  sourceColumnId: "",
  targetEntityId: target.id,
  targetColumnId: "",
  cardinality: "N:1",
});

describe("layoutByDomain", () => {
  it("separates the domains of the sample, and the tables inside them", () => {
    const sample = createEcommerceSample();
    const laid = layoutByDomain(sample.entities.map(recalcEntityDimensions), sample.relations);
    expectNoOverlap(getDomainBoxes(laid, resolveDomains(laid)));
    expectNoOverlap(laid.map((entity) => ({ ...entity.position, width: entity.width, height: entity.height })));
    expect(laid.map((entity) => entity.id)).toEqual(sample.entities.map((entity) => entity.id));
  });

  it("does not stack many domains into one long column or row", () => {
    const entities = Array.from({ length: 40 }, (_, index) => recalcEntityDimensions(createEntity({
      name: `t${index}`,
      domain: `d${index % 10}`,
      columns: [createColumn({ name: "id", type: "INT" })],
    })));
    const laid = layoutByDomain(entities, []);
    const boxes = getDomainBoxes(laid, resolveDomains(laid));
    expect(boxes).toHaveLength(10);
    expectNoOverlap(boxes);
    const right = Math.max(...boxes.map((box) => box.x + box.width));
    const bottom = Math.max(...boxes.map((box) => box.y + box.height));
    expect(right / bottom).toBeGreaterThan(0.6);
    expect(right / bottom).toBeLessThan(2.5);
  });

  it("starts with the domain that has the most links, then follows the links to those already placed", () => {
    const tables = Object.fromEntries([..."abcdefz"].map((domain) => [domain, createEntity({ name: domain, domain })]));
    const relations = ["de", "ed", "dz", "bf", "fb"].map(([source, target]) => relate(tables[source], tables[target]));
    const order = layoutByDomain(Object.values(tables), relations)
      .sort((a, b) => a.position.y - b.position.y || a.position.x - b.position.x)
      .map((entity) => entity.name);
    expect(order.join("")).toBe("dezabfc");
  });

  it("does not go through all relations again for each domain", () => {
    const entities = Array.from({ length: 120 }, (_, index) => createEntity({ name: `t${index}`, domain: `d${index % 60}` }));
    let reads = 0;
    const relations = entities.map((entity, index) => Object.defineProperty(
      relate(entity, entities[(index * 7 + 1) % entities.length]),
      "sourceEntityId",
      { get: () => { reads += 1; return entity.id; } },
    ));
    layoutByDomain(entities, relations);
    expect(reads).toBeLessThan(relations.length * 10);
  });

  it("arranges 2,000 tables in a domain each in a fraction of a second", () => {
    const entities = Array.from({ length: 2_000 }, (_, index) => createEntity({ name: `t${index}`, domain: `d${index}` }));
    const relations = entities.map((entity, index) => relate(entity, entities[(index * 7 + 1) % entities.length]));
    const startedAt = performance.now();
    layoutByDomain(entities, relations);
    const elapsed = performance.now() - startedAt;
    // About 0.1 s on a busy machine where this was written, against more than 5 s before.
    expect(elapsed).toBeLessThan(1_500);
  });

  it("keeps an empty schema empty", () => {
    expect(layoutByDomain([], [])).toEqual([]);
  });
});
