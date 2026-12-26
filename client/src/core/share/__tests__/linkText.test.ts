import { describe, expect, it } from "vitest";
import { projectNameFromLink, tableNameFromLink } from "../linkText";

describe("names from a link", () => {
  it.each(["shop", "주문 관리 (v2)", "a.b-c_d, [1]"])("shows the project name %s", (name) => {
    expect(projectNameFromLink(name)).toBe(name);
  });

  it.each(["", "a\u202eb", "a\nb", "call +1 now!", "https://example.com", "a".repeat(121)])("does not show %j", (text) => {
    expect(projectNameFromLink(text)).toBeNull();
    expect(tableNameFromLink(text)).toBeNull();
  });

  it("shortens long names", () => {
    expect(projectNameFromLink("a".repeat(120))).toBe(`${"a".repeat(40)}…`);
  });

  it("does not take a sentence for a table name", () => {
    expect(tableNameFromLink("public.order_items")).toBe("public.order_items");
    expect(tableNameFromLink("please sign in again")).toBeNull();
  });
});
