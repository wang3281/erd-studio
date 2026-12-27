import type { AIConfig, ResolvedSuggestion } from "../core/ai/types";

export interface AISettingsDraft {
  apiUrl: string;
  model: string;
  apiKey: string;
}

const CONFIDENCE_ORDER = ["low", "medium", "high"];

/** With `onePerColumn`, only one of several targets for the same column is selected: the most confident one, or the first of equals. */
export function getAutoSelectedSuggestions(resolved: ResolvedSuggestion[], onePerColumn = false): Set<number> {
  const selected = new Set<number>();
  const selectedByColumn = new Map<string, number>();

  resolved.forEach((item, index) => {
    if (item.unresolvable || item.duplicate) return;
    if (onePerColumn) {
      const { cardinality, confidence } = item.suggestion;
      // The column with the foreign key, as in createSuggestedRelation.
      const column = JSON.stringify(cardinality === "1:N"
        ? [item.targetEntityId, item.targetColumnId]
        : [item.sourceEntityId, item.sourceColumnId]);
      const other = selectedByColumn.get(column);
      if (other !== undefined) {
        const isBetter = CONFIDENCE_ORDER.indexOf(confidence) > CONFIDENCE_ORDER.indexOf(resolved[other].suggestion.confidence);
        if (!isBetter) return;
        selected.delete(other);
      }
      selectedByColumn.set(column, index);
    }
    selected.add(index);
  });

  return selected;
}

export function createAISettingsDraft(config: AIConfig): AISettingsDraft {
  const { apiUrl, model, apiKey = "" } = config;
  return {
    apiUrl,
    model,
    apiKey,
  };
}
