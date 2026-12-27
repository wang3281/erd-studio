import type { Cardinality } from "../model/types";

export interface AIConfig {
  apiUrl: string;
  model: string;
  apiKey?: string;
}

export interface AIRelationSuggestion {
  sourceEntityName: string;
  sourceColumnName: string;
  targetEntityName: string;
  targetColumnName: string;
  cardinality: Cardinality;
  reasoning: string;
  confidence: "high" | "medium" | "low";
}

export interface AIInferenceResult {
  suggestions: AIRelationSuggestion[];
  summary: string;
  /** What the person should know about suggestions that can be missing. */
  warnings: string[];
  /** Joined from several answers. They can name different targets for one column, because not every request lists all keys. */
  joined?: boolean;
}

/** How many requests of a schema that needs several are finished. */
export interface AIProgress {
  done: number;
  total: number;
  /** A request has to wait until the server takes it. */
  waiting: boolean;
}

export type AIRequestState =
  | { status: "idle" }
  | { status: "loading"; progress?: AIProgress }
  | { status: "success"; result: AIInferenceResult }
  | { status: "error"; message: string };

export interface ResolvedSuggestion {
  suggestion: AIRelationSuggestion;
  sourceEntityId: string;
  sourceColumnId: string;
  targetEntityId: string;
  targetColumnId: string;
  duplicate: boolean;
  unresolvable: boolean;
  unresolvableReason?: string;
}
