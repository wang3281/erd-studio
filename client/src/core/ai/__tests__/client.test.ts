import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { inferRelationsWithAI } from "../client";
import type { AIConfig, AIProgress } from "../types";
import { createEntity, createColumn } from "../../model/factory";
import { createLargeSchema } from "./largeSchema";

const config: AIConfig = { apiUrl: "http://localhost:4000/v1", model: "test-model" };
const eventTarget = new EventTarget();

function makeEntities() {
  const col = createColumn({ name: "id", type: "INT", isPrimaryKey: true });
  return [createEntity({ name: "users", columns: [col] })];
}

function mockFetchResponse(body: unknown, status = 200) {
  return vi.fn().mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? "OK" : "Error",
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

beforeEach(() => {
  vi.restoreAllMocks();
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      dispatchEvent: (event: Event) => eventTarget.dispatchEvent(event),
    },
  });
});

describe("inferRelationsWithAI", () => {
  it("parses a valid response", async () => {
    const apiResponse = {
      choices: [
        {
          message: {
            content: JSON.stringify({
              summary: "Found 1 relation",
              suggestions: [
                {
                  sourceEntityName: "orders",
                  sourceColumnName: "user_id",
                  targetEntityName: "users",
                  targetColumnName: "id",
                  cardinality: "N:1",
                  reasoning: "FK pattern",
                  confidence: "high",
                },
              ],
            }),
          },
        },
      ],
    };

    globalThis.fetch = mockFetchResponse(apiResponse);

    const result = await inferRelationsWithAI(config, makeEntities(), []);

    expect(result.summary).toBe("Found 1 relation");
    expect(result.suggestions).toHaveLength(1);
    expect(result.suggestions[0].sourceEntityName).toBe("orders");
  });

  it("throws on HTTP error", async () => {
    globalThis.fetch = mockFetchResponse({}, 500);

    await expect(inferRelationsWithAI(config, makeEntities(), [])).rejects.toThrow("API error (500)");
  });

  it("throws on rate limit", async () => {
    globalThis.fetch = mockFetchResponse({}, 429);

    await expect(inferRelationsWithAI(config, makeEntities(), [])).rejects.toThrow("Rate limit");
  });

  it("notifies the app with scope 'all' when the AI proxy rejects the cookie session", async () => {
    const dispatchSpy = vi.spyOn(window, "dispatchEvent");
    globalThis.fetch = mockFetchResponse({ error: "bad api key" }, 401);

    await expect(inferRelationsWithAI(config, makeEntities(), [])).rejects.toThrow(
      "Sign in or unlock an editor session to use AI infer.",
    );

    expect(dispatchSpy).toHaveBeenCalledTimes(1);
    const event = dispatchSpy.mock.calls[0][0];
    expect(event).toBeInstanceOf(CustomEvent);
    expect(event.type).toBe("erd-auth-fail");
    expect((event as CustomEvent<{ scope: string }>).detail).toEqual({ scope: "all" });
  });

  it("does not invalidate the editor session when AI proxy requires a stronger permission", async () => {
    const dispatchSpy = vi.spyOn(window, "dispatchEvent");
    globalThis.fetch = mockFetchResponse({ error: "admin required" }, 403);

    await expect(inferRelationsWithAI(config, makeEntities(), [])).rejects.toThrow(
      "Admin or AI access grant required for AI infer.",
    );

    expect(dispatchSpy).not.toHaveBeenCalledWith(expect.objectContaining({ type: "erd-auth-fail" }));
  });

  it("sends credentials without an Authorization header", async () => {
    const fetchMock = mockFetchResponse({
      choices: [{ message: { content: '{"summary":"","suggestions":[]}' } }],
    });
    globalThis.fetch = fetchMock;

    await inferRelationsWithAI({ ...config, apiKey: "must-not-be-sent" }, makeEntities(), []);

    expect(fetchMock).toHaveBeenCalledWith(
      "http://localhost:4000/v1/chat/completions",
      expect.objectContaining({
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
      }),
    );
  });

  it("maps connectivity failures to endpoint guidance", async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new TypeError("fetch failed"));

    await expect(inferRelationsWithAI(config, makeEntities(), [])).rejects.toThrow(
      "Unable to reach the AI endpoint. Check the API URL and network connection.",
    );
  });

  it("maps aborted requests to timeout guidance", async () => {
    const abortError = new DOMException("The user aborted a request.", "AbortError");
    globalThis.fetch = vi.fn().mockRejectedValue(abortError);

    await expect(inferRelationsWithAI(config, makeEntities(), [])).rejects.toThrow(
      "The AI request was cancelled or timed out. Please try again.",
    );
  });

  it("handles malformed JSON in response content", async () => {
    const apiResponse = {
      choices: [{ message: { content: "not json" } }],
    };
    globalThis.fetch = mockFetchResponse(apiResponse);

    await expect(inferRelationsWithAI(config, makeEntities(), [])).rejects.toThrow("parse");
  });

  it("handles missing choices", async () => {
    globalThis.fetch = mockFetchResponse({ choices: [] });

    await expect(inferRelationsWithAI(config, makeEntities(), [])).rejects.toThrow("Unexpected");
  });

  it("filters out invalid suggestions", async () => {
    const apiResponse = {
      choices: [
        {
          message: {
            content: JSON.stringify({
              summary: "test",
              suggestions: [
                { sourceEntityName: "a", sourceColumnName: "b", targetEntityName: "c", targetColumnName: "d", cardinality: "N:1", reasoning: "ok", confidence: "high" },
                { bad: "data" },
                "not an object",
              ],
            }),
          },
        },
      ],
    };
    globalThis.fetch = mockFetchResponse(apiResponse);

    const result = await inferRelationsWithAI(config, makeEntities(), []);
    expect(result.suggestions).toHaveLength(1);
  });

  it("throws clean format error instead of raw SyntaxError on non-JSON HTTP 200 bodies", async () => {
    for (const rawBody of ["<html>502 Bad Gateway</html>", "OK", ""]) {
      globalThis.fetch = vi.fn().mockResolvedValue(
        new Response(rawBody, { status: 200, headers: { "content-type": "text/html" } }),
      );

      await expect(inferRelationsWithAI(config, makeEntities(), [])).rejects.toThrow(
        "Unexpected API response format",
      );
    }
  });

  it("rejects unexpected JSON envelope shapes cleanly", async () => {
    for (const badEnvelope of [
      null,
      [],
      {},
      { choices: null },
      { choices: "bad" },
      { choices: [{ message: { content: 123 } }] },
    ]) {
      globalThis.fetch = mockFetchResponse(badEnvelope);
      await expect(inferRelationsWithAI(config, makeEntities(), [])).rejects.toThrow(
        "Unexpected API response format",
      );
    }
  });

  it("maps mid-body AbortError thrown during response.json() to timeout/cancel guidance", async () => {
    const abortError = new DOMException("The body stream was aborted.", "AbortError");
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: "OK",
      json: () => Promise.reject(abortError),
      text: () => Promise.resolve(""),
    });

    await expect(inferRelationsWithAI(config, makeEntities(), [])).rejects.toThrow(
      "The AI request was cancelled or timed out. Please try again.",
    );
  });

  it("throws clear guidance on HTTP 402 and rejects JSON array content", async () => {
    globalThis.fetch = mockFetchResponse({ error: "disabled" }, 402);
    await expect(inferRelationsWithAI(config, makeEntities(), [])).rejects.toThrow(
      "AI access is not enabled for this account.",
    );

    globalThis.fetch = mockFetchResponse({
      choices: [{ message: { content: "[]" } }],
    });
    await expect(inferRelationsWithAI(config, makeEntities(), [])).rejects.toThrow(
      "AI response is not a valid object",
    );
  });
});

describe("an answer that was cut off", () => {
  const suggestion = (name: string) => ({
    sourceEntityName: name, sourceColumnName: "user_id", targetEntityName: "users", targetColumnName: "id",
    cardinality: "N:1", reasoning: 'Says "\\u00e9 }]" and\n more', confidence: "high",
  });
  const ask = (content: string) => {
    globalThis.fetch = mockFetchResponse({ choices: [{ finish_reason: "length", message: { content } }] });
    return inferRelationsWithAI(config, makeEntities(), []);
  };

  it("keeps the complete suggestions and says so, wherever it ends", async () => {
    const whole = JSON.stringify({ summary: 'Two "["', suggestions: [suggestion("orders"), { bad: { nested: "data" } }, suggestion("carts")] });
    const firstEnd = whole.indexOf('},{"bad"') + 1;
    expect((await ask(whole)).warnings).toEqual([]);

    for (let end = firstEnd; end < whole.length; end++) {
      const result = await ask(whole.slice(0, end));
      expect(result.summary).toBe('Two "["');
      expect(result.suggestions).toEqual([suggestion("orders"), suggestion("carts")].slice(0, end >= whole.length - 2 ? 2 : 1));
      expect(result.warnings).toEqual([expect.stringContaining("cut off")]);
    }
  });

  it("still fails without a complete suggestion", async () => {
    const whole = JSON.stringify({ summary: "One", suggestions: [suggestion("orders")] });
    for (const content of [whole.slice(0, -3), whole.slice(0, 12), `${whole} and more`, '{"suggestions":[{"bad":"data"}']) {
      await expect(ask(content)).rejects.toThrow("Failed to parse AI response as JSON");
    }
  });
});

describe("a schema that needs several requests", () => {
  const entities = createLargeSchema(1_000);
  const firstTable = (body: string) => Number(/TABLES TO CHECK:\\nTABLE table_(\d+) /.exec(body)?.[1]);
  const answer = (body: string, extra: object[] = []) => {
    const table = firstTable(body);
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
      summary: "Found some",
      suggestions: [{ sourceEntityName: `table_${table}`, sourceColumnName: `column_${table}_0`, targetEntityName: "table_1", targetColumnName: "code" }, ...extra],
    }) } }] }));
  };
  /** Answers each request with `respond` one macrotask later, and counts them. */
  const serve = (respond: (body: string, index: number) => Response) => {
    const calls = { sent: 0, active: 0, most: 0 };
    globalThis.fetch = vi.fn((_url, init) => new Promise<Response>((resolve, reject) => {
      const index = calls.sent++;
      calls.most = Math.max(calls.most, ++calls.active);
      init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      setTimeout(() => {
        calls.active--;
        resolve(respond(init.body, index));
      }, 1);
    })) as typeof fetch;
    return calls;
  };
  const refuse = (status: number, headers?: Record<string, string>) => new Response("{}", { status, headers });

  afterEach(() => vi.useRealTimers());

  it("sends two at a time, reports progress and merges repeated suggestions", async () => {
    const calls = serve((body) => answer(body, [
      { sourceEntityName: "table_5", sourceColumnName: "code", targetEntityName: "table_1", targetColumnName: "code" },
      { sourceEntityName: "TABLE_1", sourceColumnName: "code", targetEntityName: "table_5", targetColumnName: "code" },
    ]));
    const progress: AIProgress[] = [];

    const result = await inferRelationsWithAI(config, entities, [], undefined, (value) => progress.push(value));

    expect(calls.sent).toBeGreaterThan(2);
    expect(calls.most).toBe(2);
    expect(progress).toEqual(Array.from({ length: calls.sent + 1 }, (_, done) => ({ done, total: calls.sent, waiting: false })));
    expect(result.summary).toBe("Found some");
    expect(result.suggestions).toHaveLength(calls.sent + 1);
    expect(result.joined).toBe(true);
    expect(result.warnings).toEqual([expect.stringContaining("too large to send as a whole")]);
  });

  it("shows what came back and says what failed", async () => {
    const calls = serve((body, index) => index === 1 ? refuse(502) : answer(body));

    const result = await inferRelationsWithAI(config, entities, []);

    expect(result.suggestions).toHaveLength(calls.sent - 1);
    expect(result.warnings[1]).toBe(`1 of ${calls.sent} parts of the schema could not be checked: API error (502): {}`);
  });

  it("stops early if nothing works or if the person has no access", async () => {
    const calls = serve(() => refuse(502));
    await expect(inferRelationsWithAI(config, entities, [])).rejects.toThrow("API error (502)");
    expect(calls.sent).toBe(2);

    const revoked = serve((body, index) => index === 0 ? answer(body) : refuse(403));
    const result = await inferRelationsWithAI(config, createLargeSchema(1_500), []);
    expect(revoked.sent).toBeLessThanOrEqual(3);
    expect(result.suggestions).toHaveLength(1);
    expect(result.warnings[1]).toMatch(/^[3-9] of [4-9] parts .* Admin or AI access grant required/);
  });

  it("waits as long as the server says, tells the person, and then sends the part again", async () => {
    vi.useFakeTimers();
    let progress: AIProgress | undefined;
    const calls = serve((body, index) => index < 4 ? refuse(429, { "retry-after": "30" }) : answer(body));
    const result = inferRelationsWithAI(config, entities, [], undefined, (value) => { progress = value; });

    await vi.advanceTimersByTimeAsync(29_000);
    expect(calls.sent).toBe(2);
    expect(progress).toMatchObject({ done: 0, waiting: true });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(calls.sent).toBe(4);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(progress?.waiting).toBe(false);
    expect((await result).suggestions).toHaveLength(calls.sent - 4);
    expect((await result).warnings).toHaveLength(1);
  });

  it("finishes every part if the server has one place and the model is slow", async () => {
    vi.useFakeTimers();
    const start = Date.now();
    const refusedAt: number[] = [];
    let busy = false;
    let answered = 0;
    globalThis.fetch = vi.fn(async (_url, init) => {
      if (busy) {
        refusedAt.push((Date.now() - start) / 1000);
        return refuse(503, { "retry-after": "5" });
      }
      busy = true;
      await new Promise((resolve) => setTimeout(resolve, 40_000));
      busy = false;
      answered++;
      return answer(init.body);
    }) as typeof fetch;
    const result = inferRelationsWithAI(config, createLargeSchema(1_500), []);

    await vi.advanceTimersByTimeAsync(600_000);
    // The second sender waits longer each time, and then leaves its part to the first one.
    expect(refusedAt).toEqual([0, 5, 15, 30, 50, 75, 105]);
    expect(answered).toBeGreaterThan(3);
    expect((await result).suggestions).toHaveLength(answered);
    expect((await result).warnings).toHaveLength(1);
  });

  it("gives up on the other parts if the server stays full", async () => {
    vi.useFakeTimers();
    const calls = serve((body, index) => index === 0 ? answer(body) : refuse(503, { "retry-after": "5" }));
    let progress: AIProgress | undefined;
    const result = inferRelationsWithAI(config, entities, [], undefined, (value) => { progress = value; });

    await vi.advanceTimersByTimeAsync(3_600_000);
    const { suggestions, warnings } = await result;
    const total = progress!.total;
    expect(progress).toEqual({ done: total, total, waiting: false });
    expect(suggestions).toHaveLength(1);
    expect(warnings[1]).toBe(`${total - 1} of ${total} parts of the schema could not be checked: API error (503): {}`);
    // Seven tries for each part, and seven more for the one that was handed over.
    expect(calls.sent).toBe(1 + 7 * total);
  });

  it("does not wait for longer than two minutes", async () => {
    const calls = serve((body, index) => index === 1 ? refuse(429, { "retry-after": "121" }) : answer(body));
    const result = await inferRelationsWithAI(config, entities, []);
    expect(result.warnings[1]).toBe(`1 of ${calls.sent} parts of the schema could not be checked: Rate limit exceeded. Please try again later.`);
  });

  it("cancels running and waiting requests, and sends no more", async () => {
    vi.useFakeTimers();
    const calls = serve((body, index) => index === 0 ? refuse(503, { "retry-after": "5" }) : answer(body));
    const controller = new AbortController();
    const result = inferRelationsWithAI(config, entities, [], controller.signal);
    const rejected = expect(result).rejects.toThrow("cancelled");
    await vi.advanceTimersByTimeAsync(1);
    const { sent } = calls;
    controller.abort();
    await vi.advanceTimersByTimeAsync(60_000);
    await rejected;
    expect(calls.sent).toBe(sent);
  });
});
