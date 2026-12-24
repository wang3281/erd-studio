import { describe, expect, it } from "vitest";
import { createColumn, createEntity } from "../../core/model/factory";
import { filterEntityNavigatorResults } from "../entityNavigatorSearch";

const entities = [
  createEntity({
    name: "customers",
    columns: [
      createColumn({ name: "id", type: "uuid" }),
      createColumn({ name: "billing_email", type: "text" }),
    ],
  }),
  createEntity({
    name: "orders",
    columns: [
      createColumn({ name: "id", type: "uuid" }),
      createColumn({ name: "customer_id", type: "uuid" }),
    ],
  }),
];

describe("filterEntityNavigatorResults", () => {
  it("테이블 이름으로 검색한다", () => {
    expect(filterEntityNavigatorResults(entities, "ORDER").map((result) => result.entity.name))
      .toEqual(["orders"]);
  });

  it("컬럼 이름으로 테이블을 찾고 일치 컬럼을 보존한다", () => {
    const results = filterEntityNavigatorResults(entities, "billing");

    expect(results).toHaveLength(1);
    expect(results[0].entity.name).toBe("customers");
    expect(results[0].matchingColumns.map((column) => column.name)).toEqual(["billing_email"]);
  });

  it("논리명과 컬럼 설명으로도 찾고, 테이블이 직접 일치하면 먼저 보여준다", () => {
    const korean = [
      createEntity({ name: "order_items", columns: [createColumn({ name: "coupon_id", type: "INT", comment: "적용 쿠폰 ID" })] }),
      createEntity({ name: "discount_coupons", comment: "할인쿠폰" }),
      createEntity({ name: "users", comment: "회원" }),
    ];
    const results = filterEntityNavigatorResults(korean, " 쿠폰 ");
    expect(results.map((result) => [result.entity.name, result.matchesTable]))
      .toEqual([["discount_coupons", true], ["order_items", false]]);
    expect(results[1].matchingColumns.map((column) => column.name)).toEqual(["coupon_id"]);
  });
});
