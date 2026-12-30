import { expect, it } from "vitest";
import { createColumn, createEntity } from "../../core/model/factory";
import { calcEntityWidth } from "../measure";
import { DEFAULT_WIDTH } from "../constants";

it("estimates the size of a table where there is no page, as in the MCP server", () => {
  expect(typeof document).toBe("undefined");
  const widthOf = (name: string, comment?: string) =>
    calcEntityWidth(createEntity({ name: "t", columns: [createColumn({ name, type: "BIGINT", comment })] }));
  expect(widthOf("id")).toBe(DEFAULT_WIDTH);
  // 40 more letters of 13px, 0.6 times as wide.
  expect(widthOf("a".repeat(80)) - widthOf("a".repeat(40))).toBe(312);
  expect(widthOf("a".repeat(40), "주문 상태") - widthOf("a".repeat(40))).toBeGreaterThan(50);
});
