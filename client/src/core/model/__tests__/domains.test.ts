import { describe, expect, it } from "vitest";
import { createEntity } from "../factory";
import { domainFromLabel, groupByDomain, MAX_DOMAIN_LENGTH, resolveDomains, tokenizeName } from "../domains";

function labelsOf(tables: Array<{ name: string; comment?: string; domain?: string }>): string[] {
  const entities = tables.map((table) => createEntity(table));
  const domains = resolveDomains(entities);
  return entities.map((entity) => domains.get(entity.id)!.label);
}

describe("resolveDomains", () => {
  it.each([
    ["users", "인증/회원"],
    ["orders", "주문/결제"],
    ["order_items", "주문/결제"],
    ["tb_product_categories", "상품/재고"],
    ["shipments", "배송/정산"],
    ["auditLogs", "시스템/운영"],
    ["user_orders", "주문/결제"],
    ["order_status_logs", "주문/결제"],
    ["zzz", "기타"],
  ])("places %s in %s", (name, label) => {
    expect(labelsOf([{ name }])).toEqual([label]);
  });

  it("falls back to the logical name, then to a prefix that tables share", () => {
    expect(labelsOf([{ name: "T100", comment: "회원 기본" }])).toEqual(["인증/회원"]);
    expect(labelsOf([{ name: "tb_lms_course" }, { name: "tb_lms_lesson" }, { name: "tb_misc" }]))
      .toEqual(["lms", "lms", "기타"]);
  });

  it("lets a person's choice win, by label or by key", () => {
    expect(labelsOf([
      { name: "users", domain: "주문/결제" },
      { name: "orders", domain: "product" },
      { name: "orders2", domain: " 물류센터 " },
    ])).toEqual(["주문/결제", "상품/재고", "물류센터"]);
  });

  it("keeps the color of a custom domain stable and bounds its length", () => {
    expect(domainFromLabel("물류센터")).toEqual(domainFromLabel("물류센터"));
    expect(domainFromLabel("가".repeat(200)).key).toHaveLength(MAX_DOMAIN_LENGTH);
  });

  it("splits names on case, digits stay attached, plurals collapse", () => {
    expect(tokenizeName("orderStatusHistories")).toEqual(["order", "status", "history"]);
    expect(tokenizeName("TB_주문_items")).toEqual(["tb", "주문", "item"]);
  });
});

describe("groupByDomain", () => {
  it("orders presets first, custom domains next and 기타 last", () => {
    const entities = [
      createEntity({ name: "zzz" }),
      createEntity({ name: "x", domain: "커스텀" }),
      createEntity({ name: "orders" }),
      createEntity({ name: "users" }),
    ];
    expect(groupByDomain(entities).map((group) => group.domain.label))
      .toEqual(["인증/회원", "주문/결제", "커스텀", "기타"]);
  });
});
