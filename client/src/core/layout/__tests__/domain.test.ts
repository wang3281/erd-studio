import "../../../test/stubDocument";
import { describe, expect, it } from "vitest";
import { recalcEntityDimensions } from "../../../canvas/measure";
import { getDomainBoxes } from "../../../canvas/display";
import { createColumn, createEntity } from "../../model/factory";
import { resolveDomains } from "../../model/domains";
import { createEcommerceSample } from "../../samples/ecommerce";
import { layoutByDomain } from "../domain";

const overlaps = (a: { x: number; y: number; width: number; height: number }, b: typeof a) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

function expectNoOverlap(boxes: Array<{ x: number; y: number; width: number; height: number }>) {
  boxes.forEach((a, index) => boxes.slice(index + 1).forEach((b) => expect(overlaps(a, b)).toBe(false)));
}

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

  it("keeps an empty schema empty", () => {
    expect(layoutByDomain([], [])).toEqual([]);
  });
});
