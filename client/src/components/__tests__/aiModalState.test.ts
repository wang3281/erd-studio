import { describe, expect, it } from "vitest";
import { createAISettingsDraft, getAutoSelectedSuggestions } from "../aiModalState";
import type { ResolvedSuggestion } from "../../core/ai/types";

describe("getAutoSelectedSuggestions", () => {
  it("중복/미해결이 아닌 항목만 기본 선택한다", () => {
    const resolved = [
      { duplicate: false, unresolvable: false },
      { duplicate: true, unresolvable: false },
      { duplicate: false, unresolvable: true },
      { duplicate: false, unresolvable: false },
    ] as ResolvedSuggestion[];

    expect([...getAutoSelectedSuggestions(resolved)]).toEqual([0, 3]);
  });

  it("selects one target for each column if the suggestions come from several answers", () => {
    const item = (source: string, target: string, confidence: string, cardinality = "N:1", unresolvable = false) => ({
      suggestion: { confidence, cardinality }, duplicate: false, unresolvable,
      sourceEntityId: source, sourceColumnId: "c", targetEntityId: target, targetColumnId: "c",
    }) as ResolvedSuggestion;
    const resolved = [
      item("orders", "a", "medium"),
      item("orders", "b", "high", "N:1", true),
      item("orders", "c", "high"),
      item("orders", "d", "high"),
      item("e", "orders", "low", "1:N"),
      item("carts", "a", "low"),
      item("a", "stock", "low", "1:N"),
      item("a", "carts", "high", "1:N"),
    ];

    expect([...getAutoSelectedSuggestions(resolved, true)].sort()).toEqual([2, 6, 7]);
    expect(getAutoSelectedSuggestions(resolved).size).toBe(7);
  });
});

describe("createAISettingsDraft", () => {
  it("apiKey가 없으면 빈 문자열로 초기화한다", () => {
    expect(createAISettingsDraft({ apiUrl: "http://localhost:4000/v1", model: "gpt-5.4" })).toEqual({
      apiUrl: "http://localhost:4000/v1",
      model: "gpt-5.4",
      apiKey: "",
    });
  });
});
