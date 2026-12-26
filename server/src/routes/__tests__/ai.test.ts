import { test } from "node:test";
import assert from "node:assert/strict";
import { request as httpRequest, type ClientRequest, type ServerResponse } from "node:http";
import { Writable } from "node:stream";
import Fastify, { type FastifyInstance } from "fastify";
import { hashSessionToken, registerAuth } from "../../auth.js";
import { CodexRequestError } from "../../codex-provider.js";
import type { EditorSessionStore } from "../../db.js";
import { createServerApp } from "../../index.js";
import { registerAIRoutes, sanitizeUrlForLog } from "../ai.js";

const EDIT_PASSWORD = "edit-secret";
const ADMIN_PASSWORD = "admin-secret";
const EDITOR_SESSION_TOKEN = "test-editor-session";
const ADMIN_SESSION_TOKEN = "test-admin-session";
const sessionRoles = new Map([
  [hashSessionToken(EDITOR_SESSION_TOKEN), "editor" as const],
  [hashSessionToken(ADMIN_SESSION_TOKEN), "admin" as const],
]);
const editorSessionStore: EditorSessionStore = {
  createEditorSession(role, _sessionHash, expiresAt) {
    return { id: "test-session", role, expiresAt };
  },
  getEditorSessionByHash(sessionHash) {
    const role = sessionRoles.get(sessionHash);
    return role
      ? { id: "test-session", role, expiresAt: "2099-01-01T00:00:00.000Z" }
      : null;
  },
  deleteEditorSessionByHash() {
    return true;
  },
};

interface BuildOptions {
  aiProvider?: "litellm" | "codex";
  codexComplete?: (body: Record<string, unknown>, signal: AbortSignal) => Promise<string>;
  litellmModel?: string;
  shutdownSignal?: AbortSignal;
  upstreamTimeoutMs?: number;
  rateLimitMax?: number;
  rateLimitWindowMs?: number;
  maxConcurrentRequests?: number;
  maxTokens?: number;
  maxMessages?: number;
  maxPromptChars?: number;
  maxUpstreamResponseBytes?: number;
  onReply?: (raw: ServerResponse) => void;
  onSend?: (statusCode: number) => void;
}

async function buildApp(opts: BuildOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  registerAuth(app, {
    editPassword: EDIT_PASSWORD,
    adminPassword: ADMIN_PASSWORD,
    editorSessionStore,
  });
  registerAIRoutes(app, {
    aiProvider: opts.aiProvider,
    codexComplete: opts.codexComplete,
    litellmBaseUrl: "http://litellm.test",
    litellmApiKey: "test-api-key",
    litellmModel: opts.litellmModel,
    shutdownSignal: opts.shutdownSignal,
    upstreamTimeoutMs: opts.upstreamTimeoutMs,
    rateLimitMax: opts.rateLimitMax,
    rateLimitWindowMs: opts.rateLimitWindowMs,
    maxConcurrentRequests: opts.maxConcurrentRequests,
    maxTokens: opts.maxTokens,
    maxMessages: opts.maxMessages,
    maxPromptChars: opts.maxPromptChars,
    maxUpstreamResponseBytes: opts.maxUpstreamResponseBytes,
  });
  app.get("/sibling", async () => ({ ok: true }));
  app.addHook("preHandler", (_req, reply, done) => {
    opts.onReply?.(reply.raw);
    done();
  });
  app.addHook("onSend", (_req, reply, payload, done) => {
    opts.onSend?.(reply.statusCode);
    done(null, payload);
  });
  await app.ready();
  return app;
}

function injectChat(app: FastifyInstance, token: string, remoteAddress?: string) {
  const sessionToken = token === ADMIN_PASSWORD ? ADMIN_SESSION_TOKEN : EDITOR_SESSION_TOKEN;
  return app.inject({
    method: "POST",
    url: "/ai/chat/completions",
    headers: {
      cookie: `erd-editor-session=${sessionToken}`,
      host: "localhost:3001",
      origin: "http://localhost:3001",
      "content-type": "application/json",
    },
    payload: { messages: [{ role: "user", content: "hi" }] },
    remoteAddress,
  });
}

test("upstream fetch에 AbortSignal을 전달한다", async () => {
  const originalFetch = globalThis.fetch;
  let capturedSignal: AbortSignal | null | undefined;
  let app: FastifyInstance | undefined;
  try {
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      capturedSignal = init?.signal;
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    app = await buildApp();
    const res = await injectChat(app, ADMIN_PASSWORD);
    assert.equal(res.statusCode, 200);
    assert.ok(capturedSignal instanceof AbortSignal, "fetch가 AbortSignal 없이 호출됨 — 무기한 대기 가능");
  } finally {
    globalThis.fetch = originalFetch;
    await app?.close();
  }
});

test("upstream이 timeout 내 응답하지 않으면 504를 반환한다", async () => {
  const originalFetch = globalThis.fetch;
  let app: FastifyInstance | undefined;
  try {
    globalThis.fetch = ((_url: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        if (init?.signal?.aborted) {
          reject(new DOMException("aborted", "AbortError"));
          return;
        }
        // 수정 전(시그널 부재) 안전망: 테스트가 무한 대기하지 않도록 일반 오류로 reject
        const safetyTimer = setTimeout(() => reject(new Error("stub-safety-timeout")), 500);
        // 수정 후: 라우트의 timeout abort가 이 리스너로 전파되어 즉시 reject
        init?.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(safetyTimer);
            reject(new DOMException("aborted", "AbortError"));
          },
          { once: true },
        );
      })) as typeof fetch;

    app = await buildApp({ upstreamTimeoutMs: 30 });
    const res = await injectChat(app, ADMIN_PASSWORD);
    assert.equal(res.statusCode, 504);
    assert.match(res.body, /timeout/i);
  } finally {
    globalThis.fetch = originalFetch;
    await app?.close();
  }
});

test("정상 응답은 상태/본문/content-type을 그대로 전달한다 (회귀)", async () => {
  const originalFetch = globalThis.fetch;
  let app: FastifyInstance | undefined;
  try {
    globalThis.fetch = (async () =>
      new Response('{"choices":[]}', {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;

    app = await buildApp();
    const res = await injectChat(app, ADMIN_PASSWORD);
    assert.equal(res.statusCode, 200);
    // undici Response가 charset을 덧붙여 정규화하므로 미디어 타입만 검증
    assert.match(String(res.headers["content-type"]), /^application\/json/);
    assert.equal(res.body, '{"choices":[]}');
  } finally {
    globalThis.fetch = originalFetch;
    await app?.close();
  }
});

test("Codex provider wraps its final response in the existing chat-completions contract", async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalled = false;
  let capturedBody: Record<string, unknown> | undefined;
  let capturedSignal: AbortSignal | undefined;
  let app: FastifyInstance | undefined;

  try {
    globalThis.fetch = (async () => {
      fetchCalled = true;
      return new Response("unexpected");
    }) as typeof fetch;
    app = await buildApp({
      aiProvider: "codex",
      codexComplete: async (body, signal) => {
        capturedBody = body;
        capturedSignal = signal;
        return '{"summary":"subscription result","suggestions":[]}';
      },
    });

    const res = await injectChat(app, ADMIN_PASSWORD);
    assert.equal(res.statusCode, 200);
    assert.equal(fetchCalled, false);
    assert.deepEqual(capturedBody?.messages, [{ role: "user", content: "hi" }]);
    assert.ok(capturedSignal instanceof AbortSignal);
    assert.deepEqual(JSON.parse(res.body), {
      choices: [
        {
          finish_reason: "stop",
          index: 0,
          message: {
            content: '{"summary":"subscription result","suggestions":[]}',
            role: "assistant",
          },
        },
      ],
    });
  } finally {
    globalThis.fetch = originalFetch;
    await app?.close();
  }
});

test("Codex provider returns 503 when its local runner is unavailable", async () => {
  const app = await buildApp({ aiProvider: "codex" });
  try {
    const res = await injectChat(app, ADMIN_PASSWORD);
    assert.equal(res.statusCode, 503);
    assert.match(res.body, /Codex/i);
  } finally {
    await app.close();
  }
});

test("Codex provider rejects admin-token requests from non-loopback clients", async () => {
  const app = await buildApp({
    aiProvider: "codex",
    codexComplete: async () => '{"summary":"must not run","suggestions":[]}',
  });
  try {
    const res = await injectChat(app, ADMIN_PASSWORD, "203.0.113.10");
    assert.equal(res.statusCode, 403);
    assert.match(res.body, /loopback/i);

    const malformed = await injectChat(app, ADMIN_PASSWORD, "127.invalid");
    assert.equal(malformed.statusCode, 403);
    assert.match(malformed.body, /loopback/i);
  } finally {
    await app.close();
  }
});

test("Codex provider maps an aborted turn to the existing 504 timeout contract", async () => {
  const app = await buildApp({
    aiProvider: "codex",
    upstreamTimeoutMs: 30,
    codexComplete: (_body, signal) =>
      new Promise<string>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      }),
  });
  try {
    const res = await injectChat(app, ADMIN_PASSWORD);
    assert.equal(res.statusCode, 504);
    assert.match(res.body, /timeout/i);
  } finally {
    await app.close();
  }
});

test("client disconnect remains the abort cause after the timeout deadline", {
  timeout: 2_000,
}, async () => {
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  let markAborted!: () => void;
  const aborted = new Promise<void>((resolve) => {
    markAborted = resolve;
  });
  const sentStatuses: number[] = [];
  let rawReply: ServerResponse | undefined;
  const app = await buildApp({
    aiProvider: "codex",
    upstreamTimeoutMs: 30,
    onReply: (raw) => {
      rawReply = raw;
    },
    onSend: (statusCode) => sentStatuses.push(statusCode),
    codexComplete: (_body, signal) =>
      new Promise<string>((_resolve, reject) => {
        markStarted();
        signal.addEventListener("abort", () => {
          markAborted();
          setTimeout(
            () => reject(new DOMException("aborted", "AbortError")),
            60,
          );
        }, { once: true });
      }),
  });

  try {
    void injectChat(app, ADMIN_PASSWORD).catch(() => {});
    await started;
    assert.ok(rawReply);
    rawReply.emit("close");
    await aborted;
    await new Promise((resolve) => setTimeout(resolve, 100));

    assert.equal(sentStatuses.includes(504), false);
  } finally {
    await app.close();
  }
});

test("server shutdown aborts an in-flight Codex request", async () => {
  const shutdown = new AbortController();
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const app = await buildApp({
    aiProvider: "codex",
    shutdownSignal: shutdown.signal,
    codexComplete: (_body, signal) =>
      new Promise<string>((_resolve, reject) => {
        markStarted();
        const safetyTimer = setTimeout(
          () => reject(new Error("shutdown signal was not propagated")),
          500,
        );
        signal.addEventListener("abort", () => {
          clearTimeout(safetyTimer);
          reject(new DOMException("aborted", "AbortError"));
        });
      }),
  });
  try {
    const response = injectChat(app, ADMIN_PASSWORD);
    await started;
    shutdown.abort();
    const res = await response;
    assert.equal(res.statusCode, 503);
    assert.match(res.body, /shutting down/i);
  } finally {
    await app.close();
  }
});

test("editor 토큰은 403, 무토큰은 401 (회귀: admin 게이트)", async () => {
  const app = await buildApp();
  try {
    const asEditor = await injectChat(app, EDIT_PASSWORD);
    assert.equal(asEditor.statusCode, 403);

    const anonymous = await app.inject({
      method: "POST",
      url: "/ai/chat/completions",
      headers: {
        host: "localhost:3001",
        origin: "http://localhost:3001",
        "content-type": "application/json",
      },
      payload: {},
    });
    assert.equal(anonymous.statusCode, 401);
  } finally {
    await app.close();
  }
});

test("same-origin check runs before auth on /ai/chat/completions (returns 403, not 401)", async () => {
  const app = await buildApp();
  try {
    const crossOrigin = await app.inject({
      method: "POST",
      url: "/ai/chat/completions",
      headers: {
        host: "localhost:3001",
        origin: "https://evil.example",
        "content-type": "application/json",
      },
      payload: { messages: [{ role: "user", content: "hi" }] },
    });
    assert.equal(crossOrigin.statusCode, 403);
    assert.match(crossOrigin.body, /same-origin/i);

    const missingOrigin = await app.inject({
      method: "POST",
      url: "/ai/chat/completions",
      headers: {
        host: "localhost:3001",
        "content-type": "application/json",
      },
      payload: { messages: [{ role: "user", content: "hi" }] },
    });
    assert.equal(missingOrigin.statusCode, 403);
    assert.match(missingOrigin.body, /same-origin/i);
  } finally {
    await app.close();
  }
});

test("LiteLLM proxy builds strict allowlisted body, clamps parameters, and strips unknown keys", async () => {
  const originalFetch = globalThis.fetch;
  const capturedBodies: Array<Record<string, unknown>> = [];
  let app: FastifyInstance | undefined;
  let pinnedModelApp: FastifyInstance | undefined;

  try {
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      capturedBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response('{"choices":[]}', {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    app = await buildApp();
    pinnedModelApp = await buildApp({ litellmModel: "server-enforced-model", maxTokens: 2048 });
    const res1 = await app.inject({
      method: "POST",
      url: "/ai/chat/completions",
      headers: {
        cookie: `erd-editor-session=${ADMIN_SESSION_TOKEN}`,
        host: "localhost:3001",
        origin: "http://localhost:3001",
        "content-type": "application/json",
      },
      payload: {
        model: "gpt-5.4",
        messages: [
          { role: "system", content: "sys", tool_calls: [{ id: "1" }] },
          { role: "user", content: "hi", name: "evil" },
        ],
        response_format: { type: "json_object" },
        temperature: 2.5,
        max_tokens: 999999,
        stream: true,
        n: 100,
        api_base: "http://169.254.169.254",
        custom_llm_provider: "openai",
        tools: [{ type: "function" }],
        extra_body: { x: 1 },
        metadata: { a: 1 },
        best_of: 5,
      },
    });
    assert.equal(res1.statusCode, 200);
    assert.deepEqual(capturedBodies[0], {
      model: "gpt-5.4",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "hi" },
      ],
      response_format: { type: "json_object" },
      temperature: 1,
      max_tokens: 4096,
      stream: false,
      n: 1,
    });

    const res2 = await app.inject({
      method: "POST",
      url: "/ai/chat/completions",
      headers: {
        cookie: `erd-editor-session=${ADMIN_SESSION_TOKEN}`,
        host: "localhost:3001",
        origin: "http://localhost:3001",
        "content-type": "application/json",
      },
      payload: {
        messages: [{ role: "user", content: "low temp" }],
        temperature: -1,
      },
    });
    assert.equal(res2.statusCode, 200);
    assert.deepEqual(capturedBodies[1], {
      messages: [{ role: "user", content: "low temp" }],
      temperature: 0,
      max_tokens: 4096,
      stream: false,
      n: 1,
    });

    const res3 = await pinnedModelApp.inject({
      method: "POST",
      url: "/ai/chat/completions",
      headers: {
        cookie: `erd-editor-session=${ADMIN_SESSION_TOKEN}`,
        host: "localhost:3001",
        origin: "http://localhost:3001",
        "content-type": "application/json",
      },
      payload: {
        model: "invalid model ignored because server enforces",
        messages: [{ role: "user", content: "override" }],
        max_tokens: 10000,
      },
    });
    assert.equal(res3.statusCode, 200);
    assert.deepEqual(capturedBodies[2], {
      model: "server-enforced-model",
      messages: [{ role: "user", content: "override" }],
      max_tokens: 2048,
      stream: false,
      n: 1,
    });
  } finally {
    globalThis.fetch = originalFetch;
    await Promise.allSettled([app?.close(), pinnedModelApp?.close()]);
  }
});

test("AI proxy rejects invalid and oversized payloads before calling LiteLLM or Codex", async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  let codexCalls = 0;
  let capturedCodexBody: Record<string, unknown> | undefined;
  const apps: FastifyInstance[] = [];

  const adminHeaders = {
    cookie: `erd-editor-session=${ADMIN_SESSION_TOKEN}`,
    host: "localhost:3001",
    origin: "http://localhost:3001",
    "content-type": "application/json",
  };

  try {
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response('{"choices":[]}', { status: 200 });
    }) as typeof fetch;

    const litellmApp = await buildApp({ maxMessages: 3, maxPromptChars: 20, rateLimitMax: 100 });
    apps.push(litellmApp);
    const codexApp = await buildApp({
      aiProvider: "codex",
      maxMessages: 3,
      maxPromptChars: 20,
      rateLimitMax: 100,
      codexComplete: async (body) => {
        codexCalls += 1;
        capturedCodexBody = body;
        return '{"summary":"ok","suggestions":[]}';
      },
    });
    apps.push(codexApp);
    const bad400Payloads: unknown[] = [
      [],
      {},
      { messages: [] },
      { messages: "not-array" },
      {
        messages: [
          { role: "user", content: "1" },
          { role: "user", content: "2" },
          { role: "user", content: "3" },
          { role: "user", content: "4" },
        ],
      },
      { messages: [{ role: "tool", content: "hi" }] },
      { messages: [{ role: "developer", content: "hi" }] },
      { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "http://169.254.169.254" } }] }] },
      { messages: [{ role: "user", content: "hi" }], model: "bad model" },
      { messages: [{ role: "user", content: "hi" }], model: "../secret" },
      { messages: [{ role: "user", content: "hi" }], model: "gpt;rm" },
      { messages: [{ role: "user", content: "hi" }], model: "" },
      { messages: [{ role: "user", content: "hi" }], model: "a".repeat(129) },
      { messages: [{ role: "user", content: "hi" }], model: 123 },
      { messages: [{ role: "user", content: "hi" }], temperature: "0.2" },
      { messages: [{ role: "user", content: "hi" }], temperature: null },
      { messages: [{ role: "user", content: "hi" }], response_format: { type: "text" } },
      { messages: [{ role: "user", content: "hi" }], response_format: { type: "json_object", extra: true } },
      { messages: [{ role: "user", content: "hi" }], response_format: null },
      { messages: [{ role: "user", content: "hi" }], max_tokens: 0 },
      { messages: [{ role: "user", content: "hi" }], max_tokens: -5 },
      { messages: [{ role: "user", content: "hi" }], max_tokens: 1.5 },
      { messages: [{ role: "user", content: "hi" }], max_tokens: "100" },
    ];

    for (const payload of bad400Payloads) {
      const res = await litellmApp.inject({
        method: "POST",
        url: "/ai/chat/completions",
        headers: adminHeaders,
        payload: payload as string | object,
      });
      assert.equal(res.statusCode, 400, `expected 400 for payload ${JSON.stringify(payload)}`);
    }

    const oversizeLitellm = await litellmApp.inject({
      method: "POST",
      url: "/ai/chat/completions",
      headers: adminHeaders,
      payload: { messages: [{ role: "user", content: "x".repeat(21) }] },
    });
    assert.equal(oversizeLitellm.statusCode, 413);

    const oversizeCodex = await codexApp.inject({
      method: "POST",
      url: "/ai/chat/completions",
      headers: adminHeaders,
      payload: { messages: [{ role: "user", content: "x".repeat(21) }] },
    });
    assert.equal(oversizeCodex.statusCode, 413);
    assert.equal(fetchCalls, 0);
    assert.equal(codexCalls, 0);

    const validCodex = await codexApp.inject({
      method: "POST",
      url: "/ai/chat/completions",
      headers: adminHeaders,
      payload: {
        messages: [{ role: "user", content: "hello", extraField: "drop-me" }],
        api_base: "http://evil.internal",
        tools: [{ type: "function" }],
      },
    });
    assert.equal(validCodex.statusCode, 200);
    assert.equal(codexCalls, 1);
    assert.deepEqual(capturedCodexBody, {
      messages: [{ role: "user", content: "hello" }],
    });
  } finally {
    globalThis.fetch = originalFetch;
    await Promise.allSettled(apps.map((instance) => instance.close()));
  }
});

test("AI route enforces scoped @fastify/rate-limit without leaking to sibling routes or cross-principal buckets", async () => {
  const originalFetch = globalThis.fetch;
  const apps: FastifyInstance[] = [];
  try {
    globalThis.fetch = (async () =>
      new Response('{"choices":[]}', {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;

    const app = await buildApp({ rateLimitMax: 2, rateLimitWindowMs: 60_000 });
    apps.push(app);
    for (let i = 0; i < 2; i += 1) {
      const anon = await app.inject({
        method: "POST",
        url: "/ai/chat/completions",
        headers: {
          host: "localhost:3001",
          origin: "http://localhost:3001",
          "content-type": "application/json",
        },
        payload: { messages: [{ role: "user", content: "hi" }] },
      });
      assert.equal(anon.statusCode, 401);
    }
    const anonLimited = await app.inject({
      method: "POST",
      url: "/ai/chat/completions",
      headers: {
        host: "localhost:3001",
        origin: "http://localhost:3001",
        "content-type": "application/json",
      },
      payload: { messages: [{ role: "user", content: "hi" }] },
    });
    assert.equal(anonLimited.statusCode, 429);
    assert.ok(Number(anonLimited.headers["retry-after"]) > 0);
    assert.equal(anonLimited.json().statusCode, 429);
    assert.match(String(anonLimited.json().error), /Too many AI requests/i);

    // Anonymous spam on the same IP must not exhaust the authenticated admin bucket.
    assert.equal((await injectChat(app, ADMIN_PASSWORD)).statusCode, 200);
    assert.equal((await injectChat(app, ADMIN_PASSWORD)).statusCode, 200);
    const adminLimited = await injectChat(app, ADMIN_PASSWORD);
    assert.equal(adminLimited.statusCode, 429);
    assert.ok(Number(adminLimited.headers["retry-after"]) > 0);

    // Sibling routes on the parent Fastify instance must not be rate-limited.
    for (let i = 0; i < 5; i += 1) {
      const sibling = await app.inject({ method: "GET", url: "/sibling" });
      assert.equal(sibling.statusCode, 200);
      assert.equal(sibling.headers["x-ratelimit-limit"], undefined);
    }
  } finally {
    globalThis.fetch = originalFetch;
    await Promise.allSettled(apps.map((instance) => instance.close()));
  }
});

function createCallTracker(label: string) {
  let count = 0;
  const waiters: Array<{
    target: number;
    resolve: () => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  function record(): number {
    count += 1;
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      const waiter = waiters[i]!;
      if (count >= waiter.target) {
        clearTimeout(waiter.timer);
        waiters.splice(i, 1);
        waiter.resolve();
      }
    }
    return count;
  }

  function waitFor(target: number, timeoutMs = 5_000): Promise<void> {
    if (count >= target) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.findIndex((w) => w.timer === timer);
        if (idx !== -1) waiters.splice(idx, 1);
        reject(
          new Error(
            `Timed out after ${timeoutMs}ms waiting for ${label} calls >= ${target} (actual: ${count})`,
          ),
        );
      }, timeoutMs);
      waiters.push({ target, resolve, reject, timer });
    });
  }

  function clearWaiters(): void {
    while (waiters.length > 0) {
      clearTimeout(waiters.pop()!.timer);
    }
  }

  return {
    get count() {
      return count;
    },
    record,
    waitFor,
    clearWaiters,
  };
}

test("AI route enforces in-flight concurrency semaphore and always releases slots in finally", async () => {
  const shutdown = new AbortController();
  const codexTracker = createCallTracker("codexComplete");
  const fetchTracker = createCallTracker("fetch");
  const codexDeferreds: Array<{
    resolve: (value: string) => void;
    reject: (err: Error) => void;
  }> = [];
  const fetchDeferreds: Array<{
    resolve: (res: Response) => void;
    reject: (err: Error) => void;
  }> = [];
  const pendingRequests: Array<Promise<unknown>> = [];
  const trackRequest = <T>(promise: Promise<T>): Promise<T> => {
    pendingRequests.push(promise);
    // Prevent unhandledRejection if an earlier assertion throws before this promise is awaited.
    promise.catch(() => {});
    return promise;
  };
  const originalFetch = globalThis.fetch;

  let codexApp: FastifyInstance | undefined;
  let litellmApp: FastifyInstance | undefined;

  try {
    codexApp = await buildApp({
      aiProvider: "codex",
      maxConcurrentRequests: 2,
      rateLimitMax: 50,
      upstreamTimeoutMs: 5_000,
      shutdownSignal: shutdown.signal,
      codexComplete: (_body, signal) =>
        new Promise<string>((resolve, reject) => {
          if (signal.aborted) {
            reject(new DOMException("aborted", "AbortError"));
            return;
          }
          const onAbort = () => reject(new DOMException("aborted", "AbortError"));
          signal.addEventListener("abort", onAbort, { once: true });
          codexDeferreds.push({
            resolve: (value) => {
              signal.removeEventListener("abort", onAbort);
              resolve(value);
            },
            reject: (err) => {
              signal.removeEventListener("abort", onAbort);
              reject(err);
            },
          });
          codexTracker.record();
        }),
    });

    globalThis.fetch = ((_url: unknown, init?: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) {
          reject(new DOMException("aborted", "AbortError"));
          return;
        }
        const onAbort = () => reject(new DOMException("aborted", "AbortError"));
        signal?.addEventListener("abort", onAbort, { once: true });
        fetchDeferreds.push({
          resolve: (res) => {
            signal?.removeEventListener("abort", onAbort);
            resolve(res);
          },
          reject: (err) => {
            signal?.removeEventListener("abort", onAbort);
            reject(err);
          },
        });
        fetchTracker.record();
      })) as typeof fetch;

    litellmApp = await buildApp({
      maxConcurrentRequests: 1,
      rateLimitMax: 50,
      upstreamTimeoutMs: 5_000,
      shutdownSignal: shutdown.signal,
    });

    const req1 = trackRequest(injectChat(codexApp, ADMIN_PASSWORD));
    await codexTracker.waitFor(1);

    const req2 = trackRequest(injectChat(codexApp, ADMIN_PASSWORD));
    await codexTracker.waitFor(2);
    assert.equal(codexTracker.count, 2);

    const req3 = await injectChat(codexApp, ADMIN_PASSWORD);
    assert.equal(req3.statusCode, 503);
    assert.ok(Number(req3.headers["retry-after"]) > 0);
    assert.equal(codexTracker.count, 2);

    // Release one via rejection (502) and one via success (200) — both must free their slots.
    codexDeferreds[0]!.reject(new Error("boom"));
    const res1 = await req1;
    assert.equal(res1.statusCode, 502);

    const req4 = trackRequest(injectChat(codexApp, ADMIN_PASSWORD));
    await codexTracker.waitFor(3);
    assert.equal(codexTracker.count, 3);

    codexDeferreds[1]!.resolve('{"summary":"2","suggestions":[]}');
    codexDeferreds[2]!.resolve('{"summary":"4","suggestions":[]}');
    assert.equal((await req2).statusCode, 200);
    assert.equal((await req4).statusCode, 200);

    // Verify LiteLLM semaphore as well.
    const l1 = trackRequest(injectChat(litellmApp, ADMIN_PASSWORD));
    await fetchTracker.waitFor(1);
    assert.equal(fetchTracker.count, 1);

    const l2 = await injectChat(litellmApp, ADMIN_PASSWORD);
    assert.equal(l2.statusCode, 503);
    assert.ok(Number(l2.headers["retry-after"]) > 0);
    assert.equal(fetchTracker.count, 1);

    fetchDeferreds[0]!.resolve(
      new Response('{"choices":[]}', {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    assert.equal((await l1).statusCode, 200);

    const l3Promise = trackRequest(injectChat(litellmApp, ADMIN_PASSWORD));
    await fetchTracker.waitFor(2);
    assert.equal(fetchTracker.count, 2);

    fetchDeferreds[1]!.resolve(
      new Response('{"choices":[]}', {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    assert.equal((await l3Promise).statusCode, 200);
  } finally {
    codexTracker.clearWaiters();
    fetchTracker.clearWaiters();
    shutdown.abort();
    const cleanupError = new Error("test cleanup");
    for (const deferred of codexDeferreds) {
      deferred.reject(cleanupError);
    }
    for (const deferred of fetchDeferreds) {
      deferred.reject(cleanupError);
    }
    await Promise.allSettled(pendingRequests);
    globalThis.fetch = originalFetch;
    await Promise.allSettled([codexApp?.close(), litellmApp?.close()]);
  }
});

test("LiteLLM proxy bounds upstream response size, handles UTF-8 stream chunks, forces JSON content-type, and sanitizes upstream errors", async () => {
  const originalFetch = globalThis.fetch;
  let currentHandler!: (init?: RequestInit) => Promise<Response>;
  let app: FastifyInstance | undefined;
  try {
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => currentHandler(init)) as typeof fetch;

    app = await buildApp({ maxUpstreamResponseBytes: 64, rateLimitMax: 100 });
    // 1. Oversized chunked stream (no Content-Length) aborts signal, cancels stream, returns sanitized 502.
    let streamCancelled = false;
    let signalAborted = false;
    currentHandler = async (init) => {
      init?.signal?.addEventListener("abort", () => {
        signalAborted = true;
      });
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new Uint8Array(40).fill(0x61));
        },
        cancel() {
          streamCancelled = true;
        },
      });
      return new Response(stream, { status: 200 });
    };
    const oversizeStream = await injectChat(app, ADMIN_PASSWORD);
    assert.equal(oversizeStream.statusCode, 502);
    assert.match(oversizeStream.body, /too large/i);
    assert.equal(signalAborted, true);
    assert.equal(streamCancelled, true);

    // 2. Oversized Content-Length header fast-path returns 502 without reading chunks.
    let pulled = false;
    let headerCancelled = false;
    let headerAborted = false;
    currentHandler = async (init) => {
      init?.signal?.addEventListener("abort", () => {
        headerAborted = true;
      });
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            pulled = true;
            controller.enqueue(new Uint8Array(10));
          },
          cancel() {
            headerCancelled = true;
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(stream, { status: 200, headers: { "content-length": "9999" } });
    };
    const oversizeHeader = await injectChat(app, ADMIN_PASSWORD);
    assert.equal(oversizeHeader.statusCode, 502);
    assert.match(oversizeHeader.body, /too large/i);
    assert.equal(pulled, false);
    assert.equal(headerCancelled, true);
    assert.equal(headerAborted, true);

    // 3. Multi-byte UTF-8 (Korean) split across two stream chunks decodes cleanly.
    currentHandler = async () => {
      const fullBytes = Buffer.from('{"summary":"한글테스트"}', "utf8");
      const splitAt = fullBytes.indexOf(0xed) + 1; // mid-character split
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(fullBytes.subarray(0, splitAt));
          controller.enqueue(fullBytes.subarray(splitAt));
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "text/html" } });
    };
    const splitUtf8 = await injectChat(app, ADMIN_PASSWORD);
    assert.equal(splitUtf8.statusCode, 200);
    assert.equal(splitUtf8.headers["content-type"], "application/json; charset=utf-8");
    assert.deepEqual(splitUtf8.json(), { summary: "한글테스트" });

    // 4. Upstream 200 with HTML or JSON array returns sanitized 502 without reflecting upstream body.
    currentHandler = async () => new Response("<html>internal-secret</html>", { status: 200 });
    const html200 = await injectChat(app, ADMIN_PASSWORD);
    assert.equal(html200.statusCode, 502);
    assert.equal(html200.body.includes("internal-secret"), false);

    currentHandler = async () => new Response("[]", { status: 200 });
    const array200 = await injectChat(app, ADMIN_PASSWORD);
    assert.equal(array200.statusCode, 502);

    // 5. Upstream 401/403 returns sanitized auth error 502 with zero body reflection.
    currentHandler = async () =>
      new Response('{"error":"sk-secret-key invalid"}', { status: 401 });
    const auth401 = await injectChat(app, ADMIN_PASSWORD);
    assert.equal(auth401.statusCode, 502);
    assert.deepEqual(auth401.json(), { error: "LiteLLM upstream auth error" });
    assert.equal(auth401.body.includes("sk-secret-key"), false);

    // 6. Upstream 500/400/429 returns generic sanitized 502 with zero upstream body reflection.
    for (const status of [400, 429, 500]) {
      currentHandler = async () =>
        new Response('{"error":"internal http://10.0.0.1 sk-secret"}', { status });
      const errRes = await injectChat(app, ADMIN_PASSWORD);
      assert.equal(errRes.statusCode, 502);
      assert.deepEqual(errRes.json(), { error: "LiteLLM upstream error" });
      assert.equal(errRes.body.includes("10.0.0.1"), false);
      assert.equal(errRes.body.includes("sk-secret"), false);
    }
  } finally {
    globalThis.fetch = originalFetch;
    await app?.close();
  }
});

test("app.close() preClose hook aborts in-flight AI requests and clears default 110s timeout timer immediately", {
  timeout: 5_000,
}, async () => {
  const tracker = createCallTracker("preCloseCodex");
  let aborted = false;
  let rejectFallback: ((err: Error) => void) | undefined;
  let app: FastifyInstance | undefined;
  let inFlightReq: Promise<Awaited<ReturnType<typeof injectChat>>> | undefined;

  try {
    // Deliberately omit shutdownSignal and upstreamTimeoutMs (inherits 110_000ms default)
    // to verify preClose clears active timers and aborts in-flight requests on app.close().
    app = await buildApp({
      aiProvider: "codex",
      codexComplete: (_body, signal) =>
        new Promise<string>((_resolve, reject) => {
          rejectFallback = reject;
          const onAbort = () => {
            aborted = true;
            reject(new DOMException("aborted", "AbortError"));
          };
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener("abort", onAbort, { once: true });
          tracker.record();
        }),
    });

    inFlightReq = injectChat(app, ADMIN_PASSWORD);
    inFlightReq.catch(() => {});
    await tracker.waitFor(1);

    await app.close();
    app = undefined;

    assert.equal(aborted, true, "expected app.close() preClose hook to abort in-flight request signal");
    const res = await inFlightReq;
    assert.equal(res.statusCode, 503);
    assert.match(res.body, /shutting down/i);
  } finally {
    tracker.clearWaiters();
    rejectFallback?.(new Error("test cleanup"));
    await inFlightReq?.catch(() => {});
    await app?.close();
  }
});

function postChatHttp(
  address: string,
  token: string,
): { req: ClientRequest; response: Promise<{ statusCode: number; body: string }> } {
  const url = new URL("/ai/chat/completions", address);
  const sessionToken = token === ADMIN_PASSWORD ? ADMIN_SESSION_TOKEN : EDITOR_SESSION_TOKEN;
  const payload = JSON.stringify({ messages: [{ role: "user", content: "hi" }] });
  let req!: ClientRequest;
  const response = new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
    req = httpRequest(
      url,
      {
        method: "POST",
        agent: false,
        headers: {
          cookie: `erd-editor-session=${sessionToken}`,
          host: url.host,
          origin: url.origin,
          connection: "close",
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(payload)),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer | string) => {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
        });
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
  return { req, response };
}

test("app.close() preClose closing latch rejects in-transit requests entering handler after preClose", {
  timeout: 5_000,
}, async () => {
  let markInPreHandler!: () => void;
  const inPreHandler = new Promise<void>((resolve) => {
    markInPreHandler = resolve;
  });
  let releasePreHandler!: () => void;
  const preHandlerGate = new Promise<void>((resolve) => {
    releasePreHandler = resolve;
  });
  let markPreCloseRan!: () => void;
  const preCloseRan = new Promise<void>((resolve) => {
    markPreCloseRan = resolve;
  });

  let codexCalls = 0;
  let app: FastifyInstance | undefined;
  let clientReq: ClientRequest | undefined;
  let responsePromise: Promise<{ statusCode: number; body: string }> | undefined;
  let closePromise: Promise<void> | undefined;

  try {
    app = Fastify({ logger: false });
    registerAuth(app, {
      editPassword: EDIT_PASSWORD,
      adminPassword: ADMIN_PASSWORD,
      editorSessionStore,
    });
    app.addHook("preHandler", async () => {
      markInPreHandler();
      await preHandlerGate;
    });
    // Deliberately omit shutdownSignal and upstreamTimeoutMs (default 110_000ms)
    // to prove preClose's sticky closing latch prevents starting upstream work and hanging close().
    registerAIRoutes(app, {
      aiProvider: "codex",
      codexComplete: async () => {
        codexCalls += 1;
        return new Promise<string>(() => {});
      },
    });
    // Registered after registerAIRoutes so this preClose hook runs strictly after aiApp's preClose.
    app.register(async (afterApp) => {
      afterApp.addHook("preClose", async () => {
        markPreCloseRan();
      });
    });

    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    const sent = postChatHttp(address, ADMIN_PASSWORD);
    clientReq = sent.req;
    responsePromise = sent.response;
    responsePromise.catch(() => {});

    await inPreHandler;

    const closeStart = Date.now();
    closePromise = app.close();
    closePromise.catch(() => {});
    await preCloseRan;
    releasePreHandler();

    const res = await responsePromise;
    await closePromise;
    const closeElapsedMs = Date.now() - closeStart;
    app = undefined;

    assert.equal(res.statusCode, 503);
    assert.match(res.body, /shutting down/i);
    assert.equal(codexCalls, 0, "expected codexComplete never to be invoked after preClose");
    assert.ok(
      closeElapsedMs < 1_000,
      `expected app.close() to settle promptly (< 1000ms), took ${closeElapsedMs}ms`,
    );
  } finally {
    releasePreHandler();
    clientReq?.destroy();
    await responsePromise?.catch(() => {});
    if (closePromise) {
      await closePromise.catch(() => {});
    } else {
      await app?.close();
    }
  }
});

test("readBoundedResponseText cancels non-signal-aware ReadableStream on timeout and preClose without leaking inFlight", {
  timeout: 5_000,
}, async () => {
  const originalFetch = globalThis.fetch;
  let timeoutApp: FastifyInstance | undefined;
  let closeApp: FastifyInstance | undefined;
  let clientReq: ClientRequest | undefined;
  let closeResponsePromise: Promise<{ statusCode: number; body: string }> | undefined;

  try {
    // Part 1: Timeout (upstreamTimeoutMs: 40, maxConcurrentRequests: 1) cancels stalled stream and releases inFlight.
    let timeoutCancelCalled = false;
    let fetchAttempt = 0;
    globalThis.fetch = (async () => {
      fetchAttempt += 1;
      if (fetchAttempt === 1) {
        // Deliberately ignore init?.signal to exercise readBoundedResponseText's own abort listener.
        const stalled = new ReadableStream<Uint8Array>(
          {
            start() {},
            cancel() {
              timeoutCancelCalled = true;
            },
          },
          { highWaterMark: 0 },
        );
        return new Response(stalled, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response('{"choices":[]}', {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    timeoutApp = await buildApp({
      upstreamTimeoutMs: 40,
      maxConcurrentRequests: 1,
      rateLimitMax: 50,
    });

    const timeoutRes = await injectChat(timeoutApp, ADMIN_PASSWORD);
    assert.equal(timeoutRes.statusCode, 504);
    assert.match(timeoutRes.body, /timeout/i);
    assert.equal(timeoutCancelCalled, true, "expected stalled ReadableStream to be cancelled on timeout");

    const recoveryRes = await injectChat(timeoutApp, ADMIN_PASSWORD);
    assert.equal(recoveryRes.statusCode, 200, "expected inFlight semaphore slot to be released after stream timeout");
    assert.equal(recoveryRes.body, '{"choices":[]}');

    await timeoutApp.close();
    timeoutApp = undefined;

    // Part 2: app.close() preClose (default 110s timeout, no shutdownSignal) cancels stalled stream and resolves promptly.
    let closeCancelCalled = false;
    let markReading!: () => void;
    const readingStarted = new Promise<void>((resolve) => {
      markReading = resolve;
    });

    globalThis.fetch = (async () => {
      // Deliberately ignore init?.signal; pull() with highWaterMark: 0 fires once reader.read() begins.
      const stalled = new ReadableStream<Uint8Array>(
        {
          pull() {
            markReading();
          },
          cancel() {
            closeCancelCalled = true;
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(stalled, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    closeApp = Fastify({ logger: false });
    registerAuth(closeApp, {
      editPassword: EDIT_PASSWORD,
      adminPassword: ADMIN_PASSWORD,
      editorSessionStore,
    });
    registerAIRoutes(closeApp, {
      litellmBaseUrl: "http://litellm.test",
      litellmApiKey: "test-api-key",
    });

    const address = await closeApp.listen({ port: 0, host: "127.0.0.1" });
    const sent = postChatHttp(address, ADMIN_PASSWORD);
    clientReq = sent.req;
    closeResponsePromise = sent.response;
    closeResponsePromise.catch(() => {});

    await readingStarted;

    const closeStart = Date.now();
    await closeApp.close();
    const closeElapsedMs = Date.now() - closeStart;
    closeApp = undefined;

    const closeRes = await closeResponsePromise;
    assert.equal(closeCancelCalled, true, "expected stalled ReadableStream to be cancelled on app.close() preClose");
    assert.ok(
      closeElapsedMs < 1_000,
      `expected app.close() to resolve promptly (< 1000ms), took ${closeElapsedMs}ms`,
    );
    assert.equal(closeRes.statusCode, 503);
    assert.match(closeRes.body, /shutting down/i);
  } finally {
    globalThis.fetch = originalFetch;
    clientReq?.destroy();
    await closeResponsePromise?.catch(() => {});
    await Promise.allSettled([timeoutApp?.close(), closeApp?.close()]);
  }
});

test("SRV-GAP-04: real-HTTP AI_PROVIDER=codex enforces default 2-slot cap, runs origin/validation before slot acquisition, and releases slots on TCP disconnect, CodexRequestError 400, and timeout 504", {
  timeout: 15_000,
}, async () => {
  type Deferred = {
    resolve: (value: string) => void;
    reject: (err: Error) => void;
    aborted: Promise<void>;
  };

  let mode: "defer" | "codex-error" | "instant" = "defer";
  const deferreds: Deferred[] = [];
  const callTracker = createCallTracker("realHttpCodex");
  const activeRequests: ClientRequest[] = [];
  const pendingPromises: Array<Promise<unknown>> = [];

  const postRealHttp = (
    baseUrl: string,
    cookie: string,
    options: { origin?: string; body?: unknown } = {},
  ): {
    req: ClientRequest;
    response: Promise<{ statusCode: number; headers: Record<string, string | string[] | undefined>; body: string }>;
  } => {
    const url = new URL("/api/ai/chat/completions", baseUrl);
    const payload = JSON.stringify(options.body ?? { messages: [{ role: "user", content: "hi" }] });
    let req!: ClientRequest;
    const response = new Promise<{
      statusCode: number;
      headers: Record<string, string | string[] | undefined>;
      body: string;
    }>((resolve, reject) => {
      req = httpRequest(
        url,
        {
          method: "POST",
          agent: false,
          headers: {
            cookie,
            host: url.host,
            origin: options.origin ?? url.origin,
            connection: "close",
            "content-type": "application/json",
            "content-length": String(Buffer.byteLength(payload)),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer | string) => {
            chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
          });
          res.on("end", () => {
            resolve({
              statusCode: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks).toString("utf8"),
            });
          });
          res.on("error", reject);
        },
      );
      req.on("error", reject);
      req.end(payload);
    });
    activeRequests.push(req);
    pendingPromises.push(response);
    response.catch(() => {});
    return { req, response };
  };

  let mainServer: Awaited<ReturnType<typeof createServerApp>> | undefined;
  let rateLimitedServer: Awaited<ReturnType<typeof createServerApp>> | undefined;

  try {
    // Deliberately omit aiMaxConcurrentRequests so DEFAULT_CODEX_MAX_CONCURRENCY = 2 is exercised via createServerApp.
    mainServer = await createServerApp({
      dbPath: ":memory:",
      editPassword: EDIT_PASSWORD,
      adminPassword: ADMIN_PASSWORD,
      aiProvider: "codex",
      aiUpstreamTimeoutMs: 5_000,
      aiRateLimitMax: 50,
      aiRateLimitWindowMs: 60_000,
      logger: false,
      codexComplete: (_body, signal) => {
        callTracker.record();
        if (mode === "instant") {
          return Promise.resolve('{"summary":"ok","suggestions":[]}');
        }
        if (mode === "codex-error") {
          return Promise.reject(new CodexRequestError("unsupported codex prompt"));
        }
        let markAborted!: () => void;
        const aborted = new Promise<void>((res) => {
          markAborted = res;
        });
        return new Promise<string>((resolve, reject) => {
          const onAbort = () => {
            markAborted();
            reject(new DOMException("aborted", "AbortError"));
          };
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener("abort", onAbort, { once: true });
          deferreds.push({
            resolve: (value) => {
              signal.removeEventListener("abort", onAbort);
              resolve(value);
            },
            reject: (err) => {
              signal.removeEventListener("abort", onAbort);
              reject(err);
            },
            aborted,
          });
        });
      },
    });

    const mainUrl = await mainServer.app.listen({ port: 0, host: "127.0.0.1" });
    const mainLogin = await fetch(`${mainUrl}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: mainUrl },
      body: JSON.stringify({ password: ADMIN_PASSWORD }),
    });
    assert.equal(mainLogin.status, 200);
    const mainCookie = String(mainLogin.headers.get("set-cookie")).split(";")[0]!;

    const req1 = postRealHttp(mainUrl, mainCookie);
    await callTracker.waitFor(1);
    const req2 = postRealHttp(mainUrl, mainCookie);
    await callTracker.waitFor(2);
    assert.equal(callTracker.count, 2);

    // 3rd simultaneous request hits default 2-slot cap -> 503 + Retry-After: 5 + security headers
    const req3 = await postRealHttp(mainUrl, mainCookie).response;
    assert.equal(req3.statusCode, 503);
    assert.equal(req3.headers["retry-after"], "5");
    assert.equal(req3.headers["cache-control"], "no-store");
    assert.equal(req3.headers["x-content-type-options"], "nosniff");
    assert.equal(callTracker.count, 2);

    // While both slots are full, invalid payload returns 400 (NOT 503) and cross-origin returns 403 (NOT 503)
    const invalidWhileFull = await postRealHttp(mainUrl, mainCookie, { body: { messages: [] } }).response;
    assert.equal(invalidWhileFull.statusCode, 400);

    const crossOriginWhileFull = await postRealHttp(mainUrl, mainCookie, { origin: "https://evil.example" }).response;
    assert.equal(crossOriginWhileFull.statusCode, 403);
    assert.equal(callTracker.count, 2);

    // Destroying client #1 TCP socket aborts call #1's AbortSignal and frees slot for call #4
    req1.req.destroy();
    await deferreds[0]!.aborted;

    mode = "instant";
    const req4 = await postRealHttp(mainUrl, mainCookie).response;
    assert.equal(req4.statusCode, 200);
    assert.equal(callTracker.count, 3);

    // CodexRequestError maps to 400 { error } and releases its slot cleanly
    mode = "codex-error";
    const badReq = await postRealHttp(mainUrl, mainCookie).response;
    assert.equal(badReq.statusCode, 400);
    assert.deepEqual(JSON.parse(badReq.body), { error: "unsupported codex prompt" });

    // Release slot #2 and prove both slots are usable again
    deferreds[1]!.resolve('{"summary":"slot2","suggestions":[]}');
    assert.equal((await req2.response).statusCode, 200);

    mode = "instant";
    const afterErr = await postRealHttp(mainUrl, mainCookie).response;
    assert.equal(afterErr.statusCode, 200);

    await mainServer.app.close();
    mainServer.db.close();
    mainServer = undefined;

    // 2. Timeout (504) releases Codex slot AND rate limit (429) triggers before handler
    let timeoutAttempt = 0;
    rateLimitedServer = await createServerApp({
      dbPath: ":memory:",
      editPassword: EDIT_PASSWORD,
      adminPassword: ADMIN_PASSWORD,
      aiProvider: "codex",
      aiUpstreamTimeoutMs: 50,
      aiRateLimitMax: 2,
      aiRateLimitWindowMs: 60_000,
      logger: false,
      codexComplete: (_body, signal) => {
        timeoutAttempt += 1;
        if (timeoutAttempt === 1) {
          return new Promise<string>((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
          });
        }
        return Promise.resolve('{"summary":"recovered","suggestions":[]}');
      },
    });
    const rlUrl = await rateLimitedServer.app.listen({ port: 0, host: "127.0.0.1" });
    const rlLogin = await fetch(`${rlUrl}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: rlUrl },
      body: JSON.stringify({ password: ADMIN_PASSWORD }),
    });
    const rlCookie = String(rlLogin.headers.get("set-cookie")).split(";")[0]!;

    const timedOut = await postRealHttp(rlUrl, rlCookie).response;
    assert.equal(timedOut.statusCode, 504);

    const recovered = await postRealHttp(rlUrl, rlCookie).response;
    assert.equal(recovered.statusCode, 200);

    // 3rd request hits rateLimitMax: 2 -> 429 before invoking codexComplete
    const rateLimited = await postRealHttp(rlUrl, rlCookie).response;
    assert.equal(rateLimited.statusCode, 429);
    assert.equal(timeoutAttempt, 2);
  } finally {
    callTracker.clearWaiters();
    for (const deferred of deferreds) {
      deferred.reject(new Error("cleanup"));
    }
    for (const req of activeRequests) {
      req.destroy();
    }
    await Promise.allSettled(pendingPromises);
    if (rateLimitedServer) {
      try {
        await rateLimitedServer.app.close();
      } finally {
        rateLimitedServer.db.close();
      }
    }
    if (mainServer) {
      try {
        await mainServer.app.close();
      } finally {
        mainServer.db.close();
      }
    }
  }
});

test("#47: sanitizeUrlForLog strips embedded credentials and query strings from LiteLLM error/timeout logs", async () => {
  assert.equal(
    sanitizeUrlForLog("https://alice:supersecret@litellm.internal:4000/v1/chat/completions?api_key=leak#frag"),
    "https://litellm.internal:4000/v1/chat/completions",
  );
  assert.equal(sanitizeUrlForLog("not a url"), "<invalid-url>");
  assert.equal(sanitizeUrlForLog("alice:supersecret@litellm.internal:4000/v1"), "<invalid-url>");

  const originalFetch = globalThis.fetch;
  const loggedLines: string[] = [];
  const logStream = new Writable({
    write(chunk, _encoding, callback) {
      loggedLines.push(String(chunk));
      callback();
    },
  });

  const app = Fastify({ logger: { level: "info", stream: logStream } });
  registerAuth(app, { editPassword: EDIT_PASSWORD, adminPassword: ADMIN_PASSWORD, editorSessionStore });
  registerAIRoutes(app, {
    litellmBaseUrl: "http://alice:supersecret@127.0.0.1:19999/v1",
    litellmApiKey: "bearer-secret",
    upstreamTimeoutMs: 40,
  });

  globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(new DOMException("aborted", "AbortError"));
      });
    })) as typeof fetch;

  try {
    await app.ready();
    const res = await app.inject({
      method: "POST",
      url: "/ai/chat/completions",
      headers: {
        host: "localhost:3001",
        origin: "http://localhost:3001",
        cookie: `erd-editor-session=${ADMIN_SESSION_TOKEN}`,
      },
      payload: { messages: [{ role: "user", content: "hello" }] },
    });
    assert.equal(res.statusCode, 504);

    const combined = loggedLines.join("\n");
    assert.match(combined, /127\.0\.0\.1:19999\/v1\/chat\/completions/);
    assert.equal(combined.includes("alice"), false, "embedded username must not be logged");
    assert.equal(combined.includes("supersecret"), false, "embedded password must not be logged");
    assert.equal(combined.includes("bearer-secret"), false, "API key must not be logged");
  } finally {
    globalThis.fetch = originalFetch;
    await app.close();
  }
});

test("a LiteLLM request that cannot be sent logs neither the URL credentials nor the API key", async () => {
  // The real fetch: its own error messages are what must not reach the log.
  const cases = [
    { litellmBaseUrl: "http://alice:supersecret@127.0.0.1:19999/v1", litellmApiKey: "sk-secret-key" },
    { litellmBaseUrl: "http://127.0.0.1:1/v1", litellmApiKey: "sk-secret-key\nsecond-line" },
    { litellmBaseUrl: "http://127.0.0.1:1/v1", litellmApiKey: "sk-secret-key" },
  ];
  for (const options of cases) {
    const loggedLines: string[] = [];
    const logStream = new Writable({
      write(chunk, _encoding, callback) {
        loggedLines.push(String(chunk));
        callback();
      },
    });
    const app = Fastify({ logger: { level: "info", stream: logStream } });
    registerAuth(app, { editPassword: EDIT_PASSWORD, adminPassword: ADMIN_PASSWORD, editorSessionStore });
    registerAIRoutes(app, options);
    try {
      const res = await app.inject({
        method: "POST",
        url: "/ai/chat/completions",
        headers: {
          host: "localhost:3001",
          origin: "http://localhost:3001",
          cookie: `erd-editor-session=${ADMIN_SESSION_TOKEN}`,
        },
        payload: { messages: [{ role: "user", content: "hello" }] },
      });
      assert.equal(res.statusCode, 502);
      const combined = loggedLines.join("\n");
      assert.match(combined, /LiteLLM upstream error/);
      assert.match(combined, /"reason":\{"name":"TypeError"/);
      assert.doesNotMatch(combined, /alice|supersecret|sk-secret-key|second-line/);
    } finally {
      await app.close();
    }
  }
});
