import { describe, expect, it } from "vitest";
import { isEmptySharedView, mergeSharedView, parseSharedView, serializeSharedView, type SharedView } from "../viewUrl";

describe("shared view URL", () => {
  it("reads the example from the spec", () => {
    expect(parseSharedView("?domain=order&focus=orders&depth=1&zoom=85")).toEqual({
      domains: ["order"], focus: "orders", depth: 1, zoom: 0.85,
    });
  });

  it("round-trips every field, including names with separators and Korean", () => {
    const view: SharedView = {
      project: "쇼핑몰 v2",
      domains: ["order", "인증/회원, 신규"],
      focus: "주문 & 결제=100%",
      depth: 2,
      relation: ["a.b", "id", "c,d", "id"],
      zoom: 0.85,
      center: { x: -420, y: 310 },
      mode: "keys",
      notation: "crow",
      hide: ["a,b", "50%", "c%2Cd"],
      path: { from: "users", to: "discount,coupons" },
      inferred: true,
    };
    expect(parseSharedView(`?${serializeSharedView(view)}`)).toEqual(view);
  });

  it("opens the sample only without a project", () => {
    expect(parseSharedView("?sample=ecommerce&focus=orders")).toEqual({ sample: true, focus: "orders" });
    expect(parseSharedView("?sample=ecommerce&project=shop")).toEqual({ project: "shop" });
    expect(parseSharedView("?sample=other")).toEqual({});
    expect(serializeSharedView({ sample: true })).toBe("sample=ecommerce");
  });

  it("leaves defaults out", () => {
    expect(serializeSharedView({ mode: "auto", notation: "arrow", inferred: false, domains: [], hide: [] })).toBe("");
  });

  it("ignores values that are out of range or malformed", () => {
    expect(parseSharedView(
      "?depth=99&zoom=1e9&x=NaN&y=1&mode=evil&line=zigzag&path=only-one&relation=a,b,c&focus=%20&inferred=yes&project=" + "a".repeat(300),
    )).toEqual({});
    expect(parseSharedView("?zoom=-5&x=99999999&y=0")).toEqual({});
    expect(isEmptySharedView(parseSharedView("?utm_source=mail"))).toBe(true);
  });

  it("survives broken percent encoding", () => {
    expect(() => parseSharedView("?focus=%E0%A4%A&domain=%")).not.toThrow();
  });

  it("replaces its own parameters and keeps the others", () => {
    expect(mergeSharedView("?focus=old&zoom=10&auth=ok", { focus: "orders" })).toBe("?focus=orders&depth=1&auth=ok");
    expect(mergeSharedView("?focus=old", {})).toBe("");
  });
});
