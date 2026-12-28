import { describe, expect, it } from "vitest";
import { normalizeLineBreaks, summarizeDDL } from "../ddlImportState";

describe("summarizeDDL", () => {
  it("counts bytes and lines, and shows only the first lines", () => {
    const summary = summarizeDDL("-- 회원\n".repeat(200_000));

    expect(summary.size).toBe("1.9 MB");
    expect(summary.lineCount).toBe(200_000);
    expect(summary.firstLines.split("\n")).toHaveLength(8);
  });

  it("cuts a dump that is one long line", () => {
    const summary = summarizeDDL("x".repeat(300_000));

    expect(summary).toMatchObject({ size: "293 KB", lineCount: 1 });
    expect(summary.firstLines).toHaveLength(2_000);
  });
});

it("normalizes line breaks like a text field", () => {
  expect(normalizeLineBreaks("a\r\nb\rc\n\r\n")).toBe("a\nb\nc\n\n");
});
