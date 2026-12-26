import { describe, expect, it } from "vitest";
import { createColumn, createEntity } from "../../model/factory";
import { generateSelectTemplate } from "../select";

describe("generateSelectTemplate", () => {
  it("lists every column with its logical name", () => {
    const entity = createEntity({
      name: "orders",
      comment: "주문",
      columns: [
        createColumn({ name: "id", type: "BIGINT", comment: "주문 ID" }),
        createColumn({ name: "status", type: "TEXT" }),
      ],
    });
    expect(generateSelectTemplate(entity, "postgresql")).toBe([
      "-- 주문",
      "SELECT",
      "  id,     -- 주문 ID",
      "  status",
      "FROM orders",
      "LIMIT 100;",
      "",
    ].join("\n"));
  });

  it("quotes names and keeps imported comments from becoming SQL", () => {
    const sql = generateSelectTemplate(createEntity({
      name: "Order Items\"; DROP TABLE users; --",
      comment: "주문\nDROP TABLE users;",
      columns: [createColumn({ name: "select", type: "TEXT", comment: "a\r\nDELETE FROM users;" })],
    }), "postgresql");
    expect(sql).toContain('FROM "Order Items""; DROP TABLE users; --"');
    expect(sql).toContain('"select"');
    for (const line of sql.split(/[\r\n\u2028\u2029]/)) {
      expect(line).not.toMatch(/^\s*(?:DROP|DELETE)/);
    }
  });

  it("selects * from a table without columns", () => {
    expect(generateSelectTemplate(createEntity({ name: "t" }), "postgresql")).toBe("SELECT\n  *\nFROM t\nLIMIT 100;\n");
  });

  it("quotes names the way the chosen database does", () => {
    const entity = createEntity({
      name: "order",
      columns: [createColumn({ name: "userId", type: "INT" }), createColumn({ name: "a\\", type: "INT" }), createColumn({ name: "`b", type: "INT" })],
    });
    expect(generateSelectTemplate(entity, "postgresql")).toBe('SELECT\n  "userId",\n  "a\\",\n  "`b"\nFROM "order"\nLIMIT 100;\n');
    expect(generateSelectTemplate(entity, "mysql")).toBe("SELECT\n  userId,\n  `a\\`,\n  ```b`\nFROM `order`\nLIMIT 100;\n");
  });
});
