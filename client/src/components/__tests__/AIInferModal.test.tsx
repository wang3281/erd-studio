import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { AIRelationSuggestion, AIRequestState } from "../../core/ai/types";
import { createColumn, createEntity } from "../../core/model/factory";
import type { Entity } from "../../core/model/types";
import { AppDispatchContext, AppStateContext } from "../../state/context";
import { createInitialState } from "../../state/reducer";
import { AIInferModal } from "../AIInferModal";

function renderModal(aiInference: AIRequestState, entities: Entity[] = []): string {
  const initial = createInitialState();
  const state = { ...initial, schema: { ...initial.schema, entities } };
  return renderToStaticMarkup(
    <AppStateContext.Provider value={{ ...state, aiInference, ui: { ...state.ui, showAIModal: true } }}>
      <AppDispatchContext.Provider value={() => {}}>
        <AIInferModal />
      </AppDispatchContext.Provider>
    </AppStateContext.Provider>,
  );
}

describe("AIInferModal", () => {
  it("counts the parts of a schema that needs several requests", () => {
    const progress = { done: 2, total: 5, waiting: false };
    expect(renderModal({ status: "loading", progress })).toContain("2 of 5 parts of the schema are done.</p>");
    expect(renderModal({ status: "loading", progress: { ...progress, waiting: true } })).toContain("are done. Waiting until the server takes more requests.</p>");
    expect(renderModal({ status: "loading" })).not.toContain('role="status"');
  });

  it("shows warnings next to the summary, also without suggestions", () => {
    const html = renderModal({ status: "success", result: { summary: "Nothing", suggestions: [], warnings: ["1 of 5 parts were not checked"] } });
    expect(html).toContain("1 of 5 parts were not checked");
    expect(html).toContain("No relationships found.");
    expect(html).toContain('aria-describedby="ai-infer-description"');
  });

  it("says that only one target is preselected if several answers name different ones", () => {
    const entities = ["orders", "users", "members"].map((name) =>
      createEntity({ name, columns: [createColumn({ name: "id", type: "INT" })] }));
    const suggestions = ["users", "members"].map((targetEntityName): AIRelationSuggestion => ({
      sourceEntityName: "orders", sourceColumnName: "id", targetEntityName, targetColumnName: "id",
      cardinality: "N:1", reasoning: "", confidence: "high",
    }));
    const result = { summary: "", suggestions, warnings: [] };

    const joined = renderModal({ status: "success", result: { ...result, joined: true } }, entities);
    expect(joined).toContain("the most confident one, or the first one if they are equally confident.");
    expect(joined).toContain("Apply (1)");
    const single = renderModal({ status: "success", result }, entities);
    expect(single).not.toContain("preselected");
    expect(single).toContain("Apply (2)");
  });
});
