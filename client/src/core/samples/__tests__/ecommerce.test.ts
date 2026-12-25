import { describe, expect, it } from "vitest";
import { groupByDomain } from "../../model/domains";
import { createEcommerceSample, SAMPLE_FOCUS_TABLE } from "../ecommerce";

describe("createEcommerceSample", () => {
  it("has the seven tables of the spec in their domains", () => {
    const sample = createEcommerceSample();
    expect(Object.fromEntries(groupByDomain(sample.entities)
      .map((group) => [group.domain.label, group.entities.map((entity) => entity.name)]))).toEqual({
      "인증/회원": ["users", "shipping_addresses"],
      "주문/결제": ["orders", "order_items", "payments"],
      "상품/재고": ["products", "discount_coupons"],
    });
    expect(sample.entities.some((entity) => entity.name === SAMPLE_FOCUS_TABLE)).toBe(true);
  });

  it("connects every foreign key and nothing else", () => {
    const { entities, relations } = createEcommerceSample();
    const foreignKeys = entities.flatMap((entity) => entity.columns.filter((column) => column.isForeignKey));
    expect(new Set(relations.map((relation) => relation.sourceColumnId)))
      .toEqual(new Set(foreignKeys.map((column) => column.id)));
    expect(entities.every((entity) => entity.comment && entity.columns.every((column) => column.comment))).toBe(true);
  });
});
