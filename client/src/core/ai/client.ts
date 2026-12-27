import type { Entity, Relation } from "../model/types";
import type { AIConfig, AIInferenceResult, AIProgress, AIRelationSuggestion } from "./types";
import { buildInferencePrompts } from "./prompt";
import type { PromptMessage } from "./prompt";
import { normName } from "./resolve";

/** The server runs two requests at the same time with Codex, and with LiteLLM eight for all people together. */
const PARALLEL_REQUESTS = 2;
/** How often one request waits for a place, and how long at most, before it counts as failed. */
const MAX_WAITS = 6;
const MAX_WAIT_SECONDS = 120;

const INVALID_JSON_MESSAGE = "Failed to parse AI response as JSON";
const CUT_ANSWER_WARNING = "The AI answer was cut off, so only its complete suggestions are shown. Apply them and run AI Infer again to look for more.";
const REDUCED_SCHEMA_WARNING = "This schema is too large to send as a whole, so AI only looked for relations from columns that have none yet to primary and unique columns of a matching type.";

/** The person cannot use AI at all, so other requests would fail as well. */
class AIAccessError extends Error {}

/** The server had no place for the request, also after all waits. */
class AIBusyError extends Error {}

function getAIRequestErrorMessage(error: unknown): string {
  if (error instanceof DOMException && error.name === "AbortError") {
    return "The AI request was cancelled or timed out. Please try again.";
  }

  if (error instanceof TypeError) {
    return "Unable to reach the AI endpoint. Check the API URL and network connection.";
  }

  if (error instanceof Error) {
    return error.message;
  }

  return "The AI request failed. Please try again.";
}

export async function inferRelationsWithAI(
  config: AIConfig,
  entities: Entity[],
  existingRelations: Relation[],
  signal?: AbortSignal,
  onProgress?: (progress: AIProgress) => void,
): Promise<AIInferenceResult> {
  const { prompts, reduced } = buildInferencePrompts(entities, existingRelations);
  const result = prompts.length === 1
    ? await requestSuggestions(config, prompts[0], signal)
    : await requestAllSuggestions(config, prompts, signal, onProgress);
  return reduced ? { ...result, warnings: [REDUCED_SCHEMA_WARNING, ...result.warnings] } : result;
}

/** Sends the parts of a large schema and joins what comes back. Fails only if nothing does. */
async function requestAllSuggestions(
  config: AIConfig,
  prompts: PromptMessage[][],
  signal?: AbortSignal,
  onProgress?: (progress: AIProgress) => void,
): Promise<AIInferenceResult> {
  const total = prompts.length;
  const answers = new Map<number, AIInferenceResult>();
  const errors: unknown[] = [];
  const remaining = prompts.map((_, index) => index);
  let senders = PARALLEL_REQUESTS;
  let waiting = 0;
  const report = () => onProgress?.({ done: answers.size + errors.length, total, waiting: waiting > 0 });
  const onWait = (isWaiting: boolean) => {
    waiting += isWaiting ? 1 : -1;
    report();
  };

  const sendRemaining = async () => {
    for (let index = remaining.shift(); index !== undefined; index = remaining.shift()) {
      try {
        answers.set(index, await requestSuggestions(config, prompts[index], signal, onWait));
      } catch (error) {
        if (signal?.aborted) throw error;
        // The other sender can hold the only free place all the time, so it takes over this part.
        if (error instanceof AIBusyError && senders > 1) {
          remaining.push(index);
          break;
        }
        errors.push(error);
        if (error instanceof AIAccessError) remaining.length = 0;
        // As long as nothing has come back, all requests can have the same problem.
        if (answers.size === 0) break;
      }
      report();
    }
    senders--;
  };
  report();
  await Promise.all(Array.from({ length: PARALLEL_REQUESTS }, sendRemaining));
  if (answers.size === 0) throw errors[0];

  const inOrder = [...answers].sort(([a], [b]) => a - b).map(([, answer]) => answer);
  const warnings = new Set(inOrder.flatMap((answer) => answer.warnings));
  if (answers.size < total) {
    const reasons = new Set(errors.map((error) => (error as Error).message));
    warnings.add(`${total - answers.size} of ${total} parts of the schema could not be checked: ${[...reasons].join(" ")}`);
  }
  const pairs = new Set<string>();
  return {
    summary: [...new Set(inOrder.map(({ summary }) => summary).filter(Boolean))].join(" "),
    suggestions: inOrder.flatMap(({ suggestions }) => suggestions).filter((suggestion) => {
      const pair = columnPair(suggestion);
      if (pairs.has(pair)) return false;
      pairs.add(pair);
      return true;
    }),
    warnings: [...warnings],
    joined: true,
  };
}

/** The same for both directions, as in resolveAISuggestions. */
function columnPair(suggestion: AIRelationSuggestion): string {
  const source = JSON.stringify([normName(suggestion.sourceEntityName), normName(suggestion.sourceColumnName)]);
  const target = JSON.stringify([normName(suggestion.targetEntityName), normName(suggestion.targetColumnName)]);
  return [source, target].sort().join();
}

/** Seconds until the server takes requests again, or 0 if it does not say so or it takes too long. */
function secondsToWait(response: Response): number {
  if (response.status !== 429 && response.status !== 503) return 0;
  const seconds = Number(response.headers.get("retry-after"));
  return seconds > 0 && seconds <= MAX_WAIT_SECONDS ? seconds : 0;
}

function wait(milliseconds: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cancel = () => {
      clearTimeout(timer);
      reject(new DOMException("aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", cancel);
      resolve();
    }, milliseconds);
    signal?.addEventListener("abort", cancel, { once: true });
  });
}

/** With `onWait`, a request that the server does not take yet is sent again later. */
async function requestSuggestions(
  config: AIConfig,
  messages: PromptMessage[],
  signal?: AbortSignal,
  onWait?: (isWaiting: boolean) => void,
): Promise<AIInferenceResult> {
  const url = `${config.apiUrl.replace(/\/+$/, "")}/chat/completions`;

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  const send = () => fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: config.model,
      messages,
      response_format: { type: "json_object" },
      temperature: 0.2,
    }),
    credentials: "same-origin",
    signal,
  });
  let response: Response;
  try {
    response = await send();
    for (let waits = 1; onWait && waits <= MAX_WAITS; waits++) {
      const seconds = secondsToWait(response);
      if (seconds === 0) break;
      onWait(true);
      await wait(Math.max(seconds, waits * 5) * 1000, signal);
      onWait(false);
      response = await send();
    }
  } catch (error) {
    throw new Error(getAIRequestErrorMessage(error), { cause: error });
  }

  if (!response.ok) {
    if (response.status === 401) {
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("erd-auth-fail", { detail: { scope: "all" } }));
      }
      throw new AIAccessError("Sign in or unlock an editor session to use AI infer.");
    }
    if (response.status === 403) {
      throw new AIAccessError("Admin or AI access grant required for AI infer.");
    }
    if (response.status === 402) {
      throw new AIAccessError("AI access is not enabled for this account.");
    }
    const RequestError = onWait && secondsToWait(response) > 0 ? AIBusyError : Error;
    if (response.status === 429) {
      throw new RequestError("Rate limit exceeded. Please try again later.");
    }
    const text = await response.text().catch(() => "");
    throw new RequestError(`API error (${response.status}): ${text || response.statusText}`);
  }

  let data: unknown;
  try {
    data = await response.json();
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw new Error(getAIRequestErrorMessage(error), { cause: error });
    }
    throw new Error("Unexpected API response format", { cause: error });
  }

  const choices =
    typeof data === "object" && data !== null && "choices" in data
      ? (data as { choices?: unknown }).choices
      : undefined;
  const firstChoice = Array.isArray(choices) ? choices[0] : undefined;
  const message =
    typeof firstChoice === "object" && firstChoice !== null && "message" in firstChoice
      ? (firstChoice as { message?: unknown }).message
      : undefined;
  const content =
    typeof message === "object" && message !== null && "content" in message
      ? (message as { content?: unknown }).content
      : undefined;
  if (typeof content !== "string") {
    throw new Error("Unexpected API response format");
  }

  return parseAIResponse(content);
}

/**
 * An answer has a length limit, and one that reaches it ends anywhere. This reads
 * it up to its last complete suggestion. Undefined if there is none, or if the
 * answer is not JSON for another reason.
 */
function parseCutAnswer(content: string): unknown {
  let depth = 0;
  let inString = false;
  let end = -1;
  for (let i = 0; i < content.length; i++) {
    const char = content[i];
    if (inString) {
      if (char === "\\") i++;
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
    } else if (char === "{" || char === "[") {
      depth++;
    } else if (char === "}" || char === "]") {
      depth--;
      if (depth <= 0) return undefined;
      // Inside the answer object and its list.
      if (depth === 2 && char === "}") end = i + 1;
    }
  }
  if (end === -1) return undefined;
  try {
    return JSON.parse(`${content.slice(0, end)}]}`);
  } catch {
    return undefined;
  }
}

function parseAIResponse(content: string): AIInferenceResult {
  let parsed: unknown;
  let cut = false;
  try {
    parsed = JSON.parse(content);
  } catch {
    parsed = parseCutAnswer(content);
    if (parsed === undefined) throw new Error(INVALID_JSON_MESSAGE);
    cut = true;
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("AI response is not a valid object");
  }

  const obj = parsed as Record<string, unknown>;
  const summary = typeof obj.summary === "string" ? obj.summary : "";
  const rawSuggestions = Array.isArray(obj.suggestions) ? obj.suggestions : [];

  const validCardinalities = new Set(["1:1", "1:N", "N:1", "N:M"]);
  const validConfidences = new Set(["high", "medium", "low"]);

  const suggestions: AIRelationSuggestion[] = rawSuggestions
    .filter((s): s is Record<string, unknown> => typeof s === "object" && s !== null)
    .filter(
      (s) =>
        typeof s.sourceEntityName === "string" &&
        typeof s.sourceColumnName === "string" &&
        typeof s.targetEntityName === "string" &&
        typeof s.targetColumnName === "string",
    )
    .map((s) => ({
      sourceEntityName: s.sourceEntityName as string,
      sourceColumnName: s.sourceColumnName as string,
      targetEntityName: s.targetEntityName as string,
      targetColumnName: s.targetColumnName as string,
      cardinality: validCardinalities.has(s.cardinality as string)
        ? (s.cardinality as AIRelationSuggestion["cardinality"])
        : "N:1",
      reasoning: typeof s.reasoning === "string" ? s.reasoning : "",
      confidence: validConfidences.has(s.confidence as string)
        ? (s.confidence as AIRelationSuggestion["confidence"])
        : "medium",
    }));

  if (cut && suggestions.length === 0) throw new Error(INVALID_JSON_MESSAGE);
  return { summary, suggestions, warnings: cut ? [CUT_ANSWER_WARNING] : [] };
}
