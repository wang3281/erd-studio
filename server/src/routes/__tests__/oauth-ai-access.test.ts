import { test } from "node:test";
import assert from "node:assert/strict";
import { Writable } from "node:stream";
import Fastify, { type FastifyInstance } from "fastify";
import { registerAuth, hashSessionToken } from "../../auth.js";
import { registerAIRoutes } from "../ai.js";
import { registerOAuthRoutes, timingSafeStringEquals } from "../oauth.js";
import { registerApiErrorHandler, registerApiSecurityHeaders } from "../../index.js";
import { initDb } from "../../db.js";
import type { AuthStore, AuthenticatedUser, AIAccessGrantRow, UpsertOAuthUserInput } from "../../db.js";

const EDIT_PASSWORD = "edit-secret";
const ADMIN_PASSWORD = "admin-secret";

test("creating a session purges expired session rows", () => {
  const db = initDb(":memory:");
  try {
    const user = db.upsertOAuthUser({ provider: "github", providerUserId: "expired-session-user" });
    db.createSession(user.id, "reusable-session-hash", "2000-01-01T00:00:00.000Z");

    assert.doesNotThrow(() => {
      db.createSession(user.id, "reusable-session-hash", "2100-01-01T00:00:00.000Z");
    });
    assert.equal(db.getUserBySessionHash("reusable-session-hash", "2099-01-01T00:00:00.000Z")?.id, user.id);
  } finally {
    db.close();
  }
});

test("editor sessions store only hashes, enforce expiry, and can be revoked", () => {
  const db = initDb(":memory:");
  try {
    const sessionHash = hashSessionToken("opaque-editor-session");
    db.createEditorSession("admin", sessionHash, "2099-01-01T00:00:00.000Z");

    assert.equal(
      db.getEditorSessionByHash(sessionHash, "2098-01-01T00:00:00.000Z")?.role,
      "admin",
    );
    assert.equal(db.getEditorSessionByHash("opaque-editor-session"), null);
    assert.equal(db.deleteEditorSessionByHash(sessionHash), true);
    assert.equal(db.getEditorSessionByHash(sessionHash), null);

    db.createEditorSession("editor", sessionHash, "2000-01-01T00:00:00.000Z");
    assert.equal(db.getEditorSessionByHash(sessionHash), null);
    assert.doesNotThrow(() => {
      db.createEditorSession("editor", sessionHash, "2099-01-01T00:00:00.000Z");
    });
  } finally {
    db.close();
  }
});

test("expired OAuth states cannot be consumed", () => {
  const db = initDb(":memory:");
  try {
    db.createOAuthState(hashSessionToken("expired-oauth-state"), "2026-01-01T00:00:00.000Z");

    assert.equal(
      db.consumeOAuthState(hashSessionToken("expired-oauth-state"), "2026-01-01T00:00:00.001Z"),
      false,
    );
  } finally {
    db.close();
  }
});

test("OAuth user updates preserve an existing email when the provider lookup is inconclusive", () => {
  const db = initDb(":memory:");
  try {
    const original = db.upsertOAuthUser({
      provider: "github",
      providerUserId: "email-preserve-user",
      email: "kept@example.com",
    });
    const updated = db.upsertOAuthUser({
      provider: "github",
      providerUserId: "email-preserve-user",
      email: undefined,
      displayName: "Updated Name",
    });

    assert.equal(updated.id, original.id);
    assert.equal(updated.email, "kept@example.com");
  } finally {
    db.close();
  }
});

function createAuthStore(aiAccessStatus: AIAccessGrantRow["status"] | null): AuthStore {
  const user: AuthenticatedUser = {
    id: "usr_1",
    provider: "github",
    providerUserId: "42",
    email: "sub@example.com",
    displayName: "OSS Contributor",
    avatarUrl: null,
  };
  const aiAccessGrants = new Map<string, AIAccessGrantRow>();
  const oauthStates = new Map<string, string>();
  const sessionHashes = new Set<string>([hashSessionToken("session-token")]);
  if (aiAccessStatus) {
    aiAccessGrants.set(user.id, {
      id: "grant_1",
      userId: user.id,
      provider: "test",
      providerGrantId: "provider-grant-1",
      status: aiAccessStatus,
      label: "default",
      expiresAt: "2099-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
  }

  return {
    upsertOAuthUser(_input: UpsertOAuthUserInput): AuthenticatedUser {
      return user;
    },
    createOAuthState(stateHash: string, expiresAt: string): void {
      oauthStates.set(stateHash, expiresAt);
    },
    consumeOAuthState(stateHash: string, nowIso: string): boolean {
      const expiresAt = oauthStates.get(stateHash);
      const consumed = expiresAt !== undefined && expiresAt > nowIso;
      if (consumed) oauthStates.delete(stateHash);
      for (const [hash, expiry] of oauthStates) {
        if (expiry <= nowIso) oauthStates.delete(hash);
      }
      return consumed;
    },
    createSession(_userId: string, sessionHash: string, _expiresAt: string) {
      sessionHashes.add(sessionHash);
      return { id: "sess_1", userId: user.id, expiresAt: _expiresAt };
    },
    getUserBySessionHash(sessionHash: string): AuthenticatedUser | null {
      return sessionHashes.has(sessionHash) ? user : null;
    },
    deleteSessionByHash(_sessionHash: string): boolean {
      return true;
    },
    getAIAccessGrantForUser(userId: string): AIAccessGrantRow | null {
      return aiAccessGrants.get(userId) ?? null;
    },
    setAIAccessGrant(row: Omit<AIAccessGrantRow, "id" | "updatedAt">): AIAccessGrantRow {
      const next = { ...row, id: "grant_1", updatedAt: "2026-01-01T00:00:00.000Z" };
      aiAccessGrants.set(row.userId, next);
      return next;
    },
  };
}

function extractOAuthFlow(
  location: unknown,
  setCookie: unknown,
  secureCookie = false,
): { state: string; cookie: string } {
  const state = new URL(String(location)).searchParams.get("state");
  assert.ok(state, "OAuth redirect state was not set");
  const cookieName = secureCookie ? "__Host-erd-flow" : "erd-flow";
  const match = new RegExp(`${cookieName}=([^;]+)`).exec(String(setCookie));
  const encodedHash = match?.[1];
  assert.ok(encodedHash, "OAuth flow cookie was not set");
  const stateHash = decodeURIComponent(encodedHash);
  assert.equal(stateHash, hashSessionToken(state));
  assert.notEqual(stateHash, state);
  return {
    state,
    cookie: `${cookieName}=${encodedHash}`,
  };
}

async function buildApp(
  aiAccessStatus: AIAccessGrantRow["status"] | null,
  aiProvider: "litellm" | "codex" = "litellm",
): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  const authStore = createAuthStore(aiAccessStatus);
  registerAuth(app, { editPassword: EDIT_PASSWORD, adminPassword: ADMIN_PASSWORD, authStore });
  registerOAuthRoutes(app, { authStore });
  registerAIRoutes(app, {
    aiProvider,
    codexComplete: async () => '{"summary":"should not run","suggestions":[]}',
    litellmBaseUrl: "http://litellm.test",
  });
  await app.ready();
  return app;
}

function injectChat(app: FastifyInstance, cookie = "erd-session=session-token") {
  return app.inject({
    method: "POST",
    url: "/ai/chat/completions",
    headers: {
      cookie,
      host: "localhost:3001",
      origin: "http://localhost:3001",
      "content-type": "application/json",
    },
    payload: { messages: [{ role: "user", content: "hi" }] },
  });
}

test("enabled OAuth AI access grant can use the AI proxy without admin password", async () => {
  const originalFetch = globalThis.fetch;
  let app: FastifyInstance | undefined;
  try {
    globalThis.fetch = (async () => new Response('{"choices":[]}', { status: 200 })) as typeof fetch;
    app = await buildApp("enabled");
    const res = await injectChat(app);
    assert.equal(res.statusCode, 200);
  } finally {
    globalThis.fetch = originalFetch;
    await app?.close();
  }
});

test("Codex subscription provider is restricted to the local admin token", async () => {
  const app = await buildApp("enabled", "codex");
  try {
    const res = await injectChat(app);
    assert.equal(res.statusCode, 403);
    assert.match(res.body, /local admin/i);
  } finally {
    await app.close();
  }
});

test("logged-in OAuth user without an enabled AI access grant gets 402", async () => {
  const app = await buildApp("disabled");
  try {
    const res = await injectChat(app);
    assert.equal(res.statusCode, 402);
    assert.match(res.body, /AI access/i);
  } finally {
    await app.close();
  }
});

test("cookie-auth AI proxy rejects cross-origin POST requests", async () => {
  const app = await buildApp("enabled");
  try {
    const res = await app.inject({
      method: "POST",
      url: "/ai/chat/completions",
      headers: {
        cookie: "erd-session=session-token",
        origin: "https://evil.example",
        "content-type": "application/json",
      },
      payload: { messages: [{ role: "user", content: "hi" }] },
    });
    assert.equal(res.statusCode, 403);
    assert.match(res.body, /same-origin/i);
  } finally {
    await app.close();
  }
});

test("tokenless cross-origin logout is rejected without clearing the cookie", async () => {
  const app = await buildApp("enabled");
  try {
    const res = await app.inject({
      method: "POST",
      url: "/auth/logout",
      headers: { host: "localhost:3001", origin: "https://evil.example" },
    });
    assert.equal(res.statusCode, 403);
    assert.equal(res.headers["set-cookie"], undefined);
  } finally {
    await app.close();
  }
});

test("same-origin logout still clears the session cookie", async () => {
  const app = await buildApp("enabled");
  try {
    const res = await app.inject({
      method: "POST",
      url: "/auth/logout",
      headers: {
        host: "localhost:3001",
        origin: "http://localhost:3001",
        cookie: "erd-session=session-token",
      },
    });
    assert.equal(res.statusCode, 200);
    assert.match(String(res.headers["set-cookie"]), /erd-session=/);
  } finally {
    await app.close();
  }
});

test("/auth/me exposes OAuth user AI access grant", async () => {
  const app = await buildApp("enabled");
  try {
    const res = await app.inject({ method: "GET", url: "/auth/me", headers: { cookie: "erd-session=session-token" } });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body) as { user: { email: string } | null; aiAccessGrant: { status: string } | null; canUseAI: boolean };
    assert.equal(body.user?.email, "sub@example.com");
    assert.equal(body.aiAccessGrant?.status, "enabled");
    assert.equal(body.canUseAI, true);
  } finally {
    await app.close();
  }
});

test("GitHub OAuth callback rejects a matching state that was not issued by the server", async () => {
  const originalFetch = globalThis.fetch;
  let callCount = 0;
  let app: FastifyInstance | undefined;

  try {
    globalThis.fetch = (async () => {
      callCount += 1;
      return new Response("unexpected upstream call", { status: 500 });
    }) as typeof fetch;

    app = Fastify({ logger: false });
    const authStore = createAuthStore("enabled");
    registerAuth(app, { editPassword: EDIT_PASSWORD, adminPassword: ADMIN_PASSWORD, authStore });
    registerOAuthRoutes(app, {
      authStore,
      githubClientId: "client-id",
      githubClientSecret: "client-secret",
      appBaseUrl: "https://erd.example.com",
    });
    await app.ready();

    const res = await app.inject({
      method: "GET",
      url: "/auth/oauth/github/callback?code=abc&state=attacker-state",
      headers: { cookie: `erd-flow=${hashSessionToken("attacker-state")}` },
    });
    assert.equal(res.statusCode, 400);
    assert.deepEqual(JSON.parse(res.body), { ok: false, error: "invalid OAuth state" });
    assert.equal(callCount, 0);
  } finally {
    globalThis.fetch = originalFetch;
    await app?.close();
  }
});

test("GitHub OAuth callback creates a session and rejects reuse of the issued state", async () => {
  const originalFetch = globalThis.fetch;
  let callCount = 0;
  let app: FastifyInstance | undefined;

  try {
    globalThis.fetch = (async (url: string | URL | Request) => {
      callCount += 1;
      const textUrl = String(url);
      if (textUrl.includes("access_token")) {
        return new Response(JSON.stringify({ access_token: "gh-token" }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (textUrl.endsWith("/user")) {
        return new Response(JSON.stringify({ id: 42, login: "sub", name: "OSS Contributor", email: "sub@example.com" }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;

    app = Fastify({ logger: false });
    const authStore = createAuthStore("enabled");
    registerAuth(app, { editPassword: EDIT_PASSWORD, adminPassword: ADMIN_PASSWORD, authStore });
    registerOAuthRoutes(app, {
      authStore,
      githubClientId: "client-id",
      githubClientSecret: "client-secret",
      appBaseUrl: "https://erd.example.com",
    });
    await app.ready();

    const start = await app.inject({ method: "GET", url: "/auth/oauth/github/start" });
    assert.equal(start.statusCode, 302);
    const { state, cookie } = extractOAuthFlow(start.headers.location, start.headers["set-cookie"]);
    const res = await app.inject({
      method: "GET",
      url: `/auth/oauth/github/callback?code=abc&state=${encodeURIComponent(state)}`,
      headers: { cookie },
    });
    assert.equal(res.statusCode, 302);
    assert.match(String(res.headers["set-cookie"]), /erd-session=/);
    assert.equal(callCount, 2);

    const replay = await app.inject({
      method: "GET",
      url: `/auth/oauth/github/callback?code=replay&state=${encodeURIComponent(state)}`,
      headers: { cookie },
    });
    assert.equal(replay.statusCode, 400);
    assert.deepEqual(JSON.parse(replay.body), { ok: false, error: "invalid OAuth state" });
    assert.equal(callCount, 2);
  } finally {
    globalThis.fetch = originalFetch;
    await app?.close();
  }
});

test("GitHub OAuth callback clears state cookie when token exchange fails", async () => {
  const originalFetch = globalThis.fetch;
  let app: FastifyInstance | undefined;

  try {
    globalThis.fetch = (async () => new Response("upstream failure", { status: 500 })) as typeof fetch;

    app = Fastify({ logger: false });
    const authStore = createAuthStore("enabled");
    registerAuth(app, { editPassword: EDIT_PASSWORD, adminPassword: ADMIN_PASSWORD, authStore });
    registerOAuthRoutes(app, {
      authStore,
      githubClientId: "client-id",
      githubClientSecret: "client-secret",
      appBaseUrl: "https://erd.example.com",
    });
    await app.ready();

    const start = await app.inject({ method: "GET", url: "/auth/oauth/github/start" });
    assert.equal(start.statusCode, 302);
    const { state, cookie } = extractOAuthFlow(start.headers.location, start.headers["set-cookie"]);
    const res = await app.inject({
      method: "GET",
      url: `/auth/oauth/github/callback?code=abc&state=${encodeURIComponent(state)}`,
      headers: { cookie },
    });
    assert.equal(res.statusCode, 502);
    assert.match(String(res.headers["set-cookie"]), /erd-flow=;/);
    assert.match(String(res.headers["set-cookie"]), /Max-Age=0/);
  } finally {
    globalThis.fetch = originalFetch;
    await app?.close();
  }
});

test("GitHub OAuth callback aborts stalled upstream requests", async () => {
  const originalFetch = globalThis.fetch;
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();
  let app: FastifyInstance | undefined;

  try {
    globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        if (init?.signal?.aborted) {
          reject(init.signal.reason ?? new Error("aborted"));
          return;
        }
        // Keep timer ref'd: AbortSignal.timeout() is unref'd in Node.js, so this fallback keeps
        // the event loop alive while oauthTimeoutMs fires and clears the timer on abort.
        const timer = setTimeout(() => {
          activeTimers.delete(timer);
          resolve(new Response(JSON.stringify({ access_token: "late-token" }), { status: 200 }));
        }, 500);
        activeTimers.add(timer);
        init?.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            activeTimers.delete(timer);
            reject(init.signal?.reason ?? new Error("aborted"));
          },
          { once: true },
        );
      })) as typeof fetch;

    app = Fastify({ logger: false });
    const authStore = createAuthStore("enabled");
    registerAuth(app, { editPassword: EDIT_PASSWORD, adminPassword: ADMIN_PASSWORD, authStore });
    registerOAuthRoutes(app, {
      authStore,
      githubClientId: "client-id",
      githubClientSecret: "client-secret",
      appBaseUrl: "https://erd.example.com",
      oauthTimeoutMs: 5,
    });
    await app.ready();

    const start = await app.inject({ method: "GET", url: "/auth/oauth/github/start" });
    assert.equal(start.statusCode, 302);
    const { state, cookie } = extractOAuthFlow(start.headers.location, start.headers["set-cookie"]);
    const res = await app.inject({
      method: "GET",
      url: `/auth/oauth/github/callback?code=abc&state=${encodeURIComponent(state)}`,
      headers: { cookie },
    });
    assert.equal(res.statusCode, 504);
    assert.match(res.body, /timeout/i);
  } finally {
    for (const timer of activeTimers) {
      clearTimeout(timer);
    }
    activeTimers.clear();
    globalThis.fetch = originalFetch;
    await app?.close();
  }
});

test("secureCookie uses __Host- prefixed cookies for the whole session lifecycle", async () => {
  const originalFetch = globalThis.fetch;
  let app: FastifyInstance | undefined;

  try {
    globalThis.fetch = (async (url: string | URL | Request) => {
      const textUrl = String(url);
      if (textUrl.includes("access_token")) {
        return new Response(JSON.stringify({ access_token: "gh-token" }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (textUrl.endsWith("/user")) {
        return new Response(JSON.stringify({ id: 42, login: "sub", name: "OSS Contributor", email: "sub@example.com" }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;

    app = Fastify({ logger: false });
    const authStore = createAuthStore("enabled");
    registerAuth(app, { editPassword: EDIT_PASSWORD, adminPassword: ADMIN_PASSWORD, authStore, secureCookie: true });
    registerOAuthRoutes(app, {
      authStore,
      githubClientId: "client-id",
      githubClientSecret: "client-secret",
      appBaseUrl: "https://erd.example.com",
      secureCookie: true,
    });
    await app.ready();

    const start = await app.inject({ method: "GET", url: "/auth/oauth/github/start" });
    assert.equal(start.statusCode, 302);
    const startCookie = String(start.headers["set-cookie"]);
    const { state, cookie } = extractOAuthFlow(start.headers.location, startCookie, true);
    assert.match(startCookie, /Secure/);
    assert.match(startCookie, /Path=\//);
    assert.doesNotMatch(startCookie, /Domain=/i);

    const cb = await app.inject({
      method: "GET",
      url: `/auth/oauth/github/callback?code=abc&state=${encodeURIComponent(state)}`,
      headers: { cookie },
    });
    assert.equal(cb.statusCode, 302);
    const cbCookies = String(cb.headers["set-cookie"]);
    const sessionValue = /__Host-erd-session=([^;]+)/.exec(cbCookies)?.[1];
    assert.ok(sessionValue, "session cookie must use the __Host- prefix");
    assert.match(cbCookies, /__Host-erd-flow=;/);
    assert.doesNotMatch(cbCookies, /(^|[^-])erd-session=/);

    const me = await app.inject({
      method: "GET",
      url: "/auth/me",
      headers: { cookie: `__Host-erd-session=${sessionValue}` },
    });
    assert.equal(me.statusCode, 200);
    assert.equal(JSON.parse(me.body).canUseAI, true);

    const logout = await app.inject({
      method: "POST",
      url: "/auth/logout",
      headers: { cookie: `__Host-erd-session=${sessionValue}`, origin: "https://erd.example.com" },
    });
    assert.equal(logout.statusCode, 200);
    const logoutCookie = String(logout.headers["set-cookie"]);
    assert.match(logoutCookie, /__Host-erd-session=;/);
    assert.match(logoutCookie, /Max-Age=0/);
    assert.match(logoutCookie, /Secure/);
  } finally {
    globalThis.fetch = originalFetch;
    await app?.close();
  }
});

test("without secureCookie the cookie names stay unprefixed", async () => {
  const app = Fastify({ logger: false });
  const authStore = createAuthStore("enabled");
  registerAuth(app, { editPassword: EDIT_PASSWORD, adminPassword: ADMIN_PASSWORD, authStore });
  registerOAuthRoutes(app, {
    authStore,
    githubClientId: "client-id",
    githubClientSecret: "client-secret",
    appBaseUrl: "https://erd.example.com",
  });
  await app.ready();

  try {
    const start = await app.inject({ method: "GET", url: "/auth/oauth/github/start" });
    const startCookie = String(start.headers["set-cookie"]);
    assert.match(startCookie, /^erd-flow=/);
    assert.doesNotMatch(startCookie, /__Host-/);
  } finally {
    await app.close();
  }
});

test("GitHub OAuth start and callback are rate-limited per app instance", async () => {
  let startApp: FastifyInstance | undefined;
  let callbackApp: FastifyInstance | undefined;

  try {
    const authStore = createAuthStore("enabled");
    startApp = Fastify({ logger: false });
    registerOAuthRoutes(startApp, {
      authStore,
      githubClientId: "client-id",
      githubClientSecret: "client-secret",
      oauthRateLimitPoints: 1,
      oauthRateLimitDurationSeconds: 60,
    });
    await startApp.ready();

    callbackApp = Fastify({ logger: false });
    registerOAuthRoutes(callbackApp, {
      authStore: createAuthStore("enabled"),
      githubClientId: "client-id",
      githubClientSecret: "client-secret",
      oauthRateLimitPoints: 1,
      oauthRateLimitDurationSeconds: 60,
    });
    await callbackApp.ready();

    assert.equal((await startApp.inject({ method: "GET", url: "/auth/oauth/github/start" })).statusCode, 302);
    const blockedStart = await startApp.inject({ method: "GET", url: "/auth/oauth/github/start" });
    assert.equal(blockedStart.statusCode, 429);
    assert.ok(Number(blockedStart.headers["retry-after"]) > 0);

    const invalidCallback = {
      method: "GET" as const,
      url: "/auth/oauth/github/callback?code=abc&state=attacker-state",
      headers: { cookie: `erd-flow=${hashSessionToken("attacker-state")}` },
    };
    assert.equal((await callbackApp.inject(invalidCallback)).statusCode, 400);
    const blockedCallback = await callbackApp.inject(invalidCallback);
    assert.equal(blockedCallback.statusCode, 429);
    assert.ok(Number(blockedCallback.headers["retry-after"]) > 0);
  } finally {
    await Promise.allSettled([startApp?.close(), callbackApp?.close()]);
  }
});

test("F06: cross-origin disabled-grant OAuth user gets 403 (not 402) and OAuth/AI rate limits are isolated per user", async () => {
  const originalFetch = globalThis.fetch;
  let disabledApp: FastifyInstance | undefined;
  let sharedApp: FastifyInstance | undefined;
  let db: ReturnType<typeof initDb> | undefined;

  try {
    globalThis.fetch = (async () =>
      new Response('{"choices":[]}', {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;

    disabledApp = await buildApp("disabled");
    db = initDb(":memory:");
    sharedApp = Fastify({ logger: false });
    const user1 = db.upsertOAuthUser({ provider: "github", providerUserId: "u1", email: "u1@example.com" });
    const user2 = db.upsertOAuthUser({ provider: "github", providerUserId: "u2", email: "u2@example.com" });
    db.setAIAccessGrant({
      userId: user1.id,
      provider: "test",
      providerGrantId: "g1",
      status: "enabled",
      label: "default",
      expiresAt: "2099-01-01T00:00:00.000Z",
    });
    db.setAIAccessGrant({
      userId: user2.id,
      provider: "test",
      providerGrantId: "g2",
      status: "enabled",
      label: "default",
      expiresAt: "2099-01-01T00:00:00.000Z",
    });
    db.createSession(user1.id, hashSessionToken("u1-token"), "2099-01-01T00:00:00.000Z");
    db.createSession(user2.id, hashSessionToken("u2-token"), "2099-01-01T00:00:00.000Z");

    registerAuth(sharedApp, { editPassword: EDIT_PASSWORD, adminPassword: ADMIN_PASSWORD, authStore: db });
    registerOAuthRoutes(sharedApp, {
      authStore: db,
      githubClientId: "client-id",
      githubClientSecret: "client-secret",
      oauthRateLimitPoints: 1,
      oauthRateLimitDurationSeconds: 60,
    });
    registerAIRoutes(sharedApp, {
      litellmBaseUrl: "http://litellm.test",
      rateLimitMax: 2,
      rateLimitWindowMs: 60_000,
    });
    await sharedApp.ready();

    // Cross-origin request from disabled-grant OAuth user must fail with 403 before 402.
    const crossOriginDisabled = await disabledApp.inject({
      method: "POST",
      url: "/ai/chat/completions",
      headers: {
        cookie: "erd-session=session-token",
        host: "localhost:3001",
        origin: "https://evil.example",
        "content-type": "application/json",
      },
      payload: { messages: [{ role: "user", content: "hi" }] },
    });
    assert.equal(crossOriginDisabled.statusCode, 403);
    assert.match(crossOriginDisabled.body, /same-origin/i);

    // Exhaust OAuth rate limit (1 req) — must NOT affect AI rate limit.
    assert.equal((await sharedApp.inject({ method: "GET", url: "/auth/oauth/github/start" })).statusCode, 302);
    assert.equal((await sharedApp.inject({ method: "GET", url: "/auth/oauth/github/start" })).statusCode, 429);

    // User 1 gets 2 AI calls then 429; User 2 on the SAME IP still gets its own 2 AI calls!
    assert.equal((await injectChat(sharedApp, "erd-session=u1-token")).statusCode, 200);
    assert.equal((await injectChat(sharedApp, "erd-session=u1-token")).statusCode, 200);
    assert.equal((await injectChat(sharedApp, "erd-session=u1-token")).statusCode, 429);

    assert.equal((await injectChat(sharedApp, "erd-session=u2-token")).statusCode, 200);
    assert.equal((await injectChat(sharedApp, "erd-session=u2-token")).statusCode, 200);
    assert.equal((await injectChat(sharedApp, "erd-session=u2-token")).statusCode, 429);
  } finally {
    globalThis.fetch = originalFetch;
    try {
      await Promise.allSettled([disabledApp?.close(), sharedApp?.close()]);
    } finally {
      db?.close();
    }
  }
});

test("F07: OAuth redirect_uri ignores untrusted X-Forwarded-* headers and returns 400 on malformed origin", async () => {
  let createdStates = 0;
  const baseStore = createAuthStore("enabled");
  const authStore: AuthStore = {
    ...baseStore,
    createOAuthState(stateHash, expiresAt) {
      createdStates += 1;
      baseStore.createOAuthState(stateHash, expiresAt);
    },
  };

  const app = Fastify({ logger: false, trustProxy: "loopback" });
  registerOAuthRoutes(app, {
    authStore,
    githubClientId: "client-id",
    githubClientSecret: "client-secret",
  });
  await app.ready();

  try {
    // Untrusted external client cannot spoof redirect_uri via X-Forwarded-Host/Proto.
    const spoofed = await app.inject({
      method: "GET",
      url: "/auth/oauth/github/start",
      remoteAddress: "203.0.113.10",
      headers: {
        host: "localhost:3001",
        "x-forwarded-host": "attacker.example",
        "x-forwarded-proto": "https",
      },
    });
    assert.equal(spoofed.statusCode, 302);
    const redirectUri = new URL(String(spoofed.headers.location)).searchParams.get("redirect_uri");
    assert.equal(redirectUri, "http://localhost:3001/api/auth/oauth/github/callback");
    assert.equal(createdStates, 1);

    // Malformed X-Forwarded-Proto from loopback returns 400 without creating an OAuth state row.
    const badProto = await app.inject({
      method: "GET",
      url: "/auth/oauth/github/start",
      remoteAddress: "127.0.0.1",
      headers: {
        host: "localhost:3001",
        "x-forwarded-proto": "javascript",
      },
    });
    assert.equal(badProto.statusCode, 400);
    assert.deepEqual(badProto.json(), { ok: false, error: "invalid request origin" });
    assert.equal(createdStates, 1);

    // Malformed origin on /callback returns 400 (not 502) and does not invoke upstream fetch.
    const { state, cookie } = extractOAuthFlow(spoofed.headers.location, spoofed.headers["set-cookie"]);
    const badCallback = await app.inject({
      method: "GET",
      url: `/auth/oauth/github/callback?code=abc&state=${encodeURIComponent(state)}`,
      remoteAddress: "127.0.0.1",
      headers: {
        host: "localhost:3001",
        "x-forwarded-host": "evil.example/path",
        cookie,
      },
    });
    assert.equal(badCallback.statusCode, 400);
    assert.deepEqual(badCallback.json(), { ok: false, error: "invalid request origin" });
  } finally {
    await app.close();
  }
});

test("F09: OAuth callback revokes prior session cookie on re-login and uses timing-safe state comparison", async () => {
  const originalFetch = globalThis.fetch;
  let db: ReturnType<typeof initDb> | undefined;
  const apps: FastifyInstance[] = [];

  try {
    globalThis.fetch = (async (url: string | URL | Request) => {
      const textUrl = String(url);
      if (textUrl.includes("access_token")) {
        return new Response(JSON.stringify({ access_token: "gh-token" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (textUrl.endsWith("/user")) {
        return new Response(
          JSON.stringify({ id: 42, login: "sub", name: "OSS Contributor", email: "sub@example.com" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;

    db = initDb(":memory:");
    const app = Fastify({ logger: false });
    apps.push(app);
    registerAuth(app, { editPassword: EDIT_PASSWORD, adminPassword: ADMIN_PASSWORD, authStore: db });
    registerOAuthRoutes(app, {
      authStore: db,
      githubClientId: "client-id",
      githubClientSecret: "client-secret",
      appBaseUrl: "https://erd.example.com",
    });
    await app.ready();

    // Timing-safe state comparison edge cases (short, UTF-8, hex+non-hex suffix).
    const start0 = await app.inject({ method: "GET", url: "/auth/oauth/github/start" });
    const flow0 = extractOAuthFlow(start0.headers.location, start0.headers["set-cookie"]);
    const validStateHash = hashSessionToken(flow0.state);
    for (const badCookieValue of ["short", "한글-상태", `${validStateHash}zz`]) {
      const badRes = await app.inject({
        method: "GET",
        url: `/auth/oauth/github/callback?code=abc&state=${encodeURIComponent(flow0.state)}`,
        headers: { cookie: `erd-flow=${encodeURIComponent(badCookieValue)}` },
      });
      assert.equal(badRes.statusCode, 400);
      assert.deepEqual(badRes.json(), { ok: false, error: "invalid OAuth state" });
    }

    // Complete OAuth login #1.
    const cb1 = await app.inject({
      method: "GET",
      url: `/auth/oauth/github/callback?code=abc&state=${encodeURIComponent(flow0.state)}`,
      headers: { cookie: flow0.cookie },
    });
    assert.equal(cb1.statusCode, 302);
    const session1 = /erd-session=([^;]+)/.exec(String(cb1.headers["set-cookie"]))?.[1];
    assert.ok(session1);

    const me1 = await app.inject({
      method: "GET",
      url: "/auth/me",
      headers: { cookie: `erd-session=${session1}` },
    });
    assert.equal(me1.json().user?.email, "sub@example.com");

    // Complete OAuth login #2 carrying session1 cookie -> must revoke session1 in SQLite.
    const start2 = await app.inject({ method: "GET", url: "/auth/oauth/github/start" });
    const flow2 = extractOAuthFlow(start2.headers.location, start2.headers["set-cookie"]);
    const cb2 = await app.inject({
      method: "GET",
      url: `/auth/oauth/github/callback?code=def&state=${encodeURIComponent(flow2.state)}`,
      headers: { cookie: `${flow2.cookie}; erd-session=${session1}` },
    });
    assert.equal(cb2.statusCode, 302);
    const session2 = /erd-session=([^;]+)/.exec(String(cb2.headers["set-cookie"]))?.[1];
    assert.ok(session2);
    assert.notEqual(session2, session1);

    const me2 = await app.inject({
      method: "GET",
      url: "/auth/me",
      headers: { cookie: `erd-session=${session2}` },
    });
    assert.equal(me2.json().user?.email, "sub@example.com");

    const meOld = await app.inject({
      method: "GET",
      url: "/auth/me",
      headers: { cookie: `erd-session=${session1}` },
    });
    assert.equal(meOld.json().user, null);
  } finally {
    globalThis.fetch = originalFetch;
    try {
      await Promise.allSettled(apps.map((instance) => instance.close()));
    } finally {
      db?.close();
    }
  }
});

test("SRV-GAP-01: OAuth state timingSafeStringEquals covers same-length hex/non-hex/UTF-8 mismatches and UTF-16 vs UTF-8 byte divergence", async () => {
  const db = initDb(":memory:");
  const app = Fastify({ logger: false });
  try {
    registerAuth(app, { editPassword: EDIT_PASSWORD, adminPassword: ADMIN_PASSWORD, authStore: db });
    registerOAuthRoutes(app, {
      authStore: db,
      githubClientId: "client-id",
      githubClientSecret: "client-secret",
      appBaseUrl: "https://erd.example.com",
    });
    await app.ready();

    const start = await app.inject({ method: "GET", url: "/auth/oauth/github/start" });
    assert.equal(start.statusCode, 302);
    const flow = extractOAuthFlow(start.headers.location, start.headers["set-cookie"]);
    const validHash = hashSessionToken(flow.state);
    assert.equal(Buffer.byteLength(validHash, "utf8"), 64);

    // Flip 1 character while keeping exact 64-byte length -> exercises timingSafeEqual(...) === false
    const flippedFirst = (validHash[0] === "a" ? "b" : "a") + validHash.slice(1);
    const flippedLast = validHash.slice(0, 63) + (validHash[63] === "a" ? "b" : "a");
    const nonHex64 = "z".repeat(64);
    const korean64Bytes = "가".repeat(21) + "a"; // 21 * 3 + 1 = 64 UTF-8 bytes
    const utf16Len64Bytes66 = "a".repeat(63) + "한"; // 64 UTF-16 code units, 66 UTF-8 bytes

    assert.equal(Buffer.byteLength(flippedFirst, "utf8"), 64);
    assert.equal(Buffer.byteLength(nonHex64, "utf8"), 64);
    assert.equal(Buffer.byteLength(korean64Bytes, "utf8"), 64);
    assert.equal(utf16Len64Bytes66.length, 64);
    assert.equal(Buffer.byteLength(utf16Len64Bytes66, "utf8"), 66);

    // Direct unit checks
    assert.equal(timingSafeStringEquals(validHash, validHash), true);
    assert.equal(timingSafeStringEquals(validHash, flippedFirst), false);
    assert.equal(timingSafeStringEquals(validHash, flippedLast), false);
    assert.equal(timingSafeStringEquals(validHash, nonHex64), false);
    assert.equal(timingSafeStringEquals(validHash, korean64Bytes), false);
    assert.equal(timingSafeStringEquals(validHash, utf16Len64Bytes66), false);

    // Route-level checks through callback (including empty erd-flow=)
    for (const badCookieValue of [
      flippedFirst,
      flippedLast,
      nonHex64,
      korean64Bytes,
      utf16Len64Bytes66,
      "",
    ]) {
      const res = await app.inject({
        method: "GET",
        url: `/auth/oauth/github/callback?code=valid-code&state=${encodeURIComponent(flow.state)}`,
        headers: { cookie: `erd-flow=${encodeURIComponent(badCookieValue)}` },
      });
      assert.equal(res.statusCode, 400, `expected 400 for cookie value ${JSON.stringify(badCookieValue)}`);
      assert.deepEqual(res.json(), { ok: false, error: "invalid OAuth state" });
    }
  } finally {
    try {
      await app.close();
    } finally {
      db.close();
    }
  }
});

test("SRV-BUG-03 & SRV-GAP-02: OAuth callback validates code/state, upstream contracts, /user/emails fallbacks, timeouts, secureCookie revocation, subpath redirect, Pino err log, and /auth/logout dual revocation", async () => {
  const originalFetch = globalThis.fetch;
  let db: ReturnType<typeof initDb> | undefined;
  const apps: FastifyInstance[] = [];

  try {
    // 1. Unconfigured OAuth returns 503 on both /start and /callback
    const unconfDb = initDb(":memory:");
    const unconfApp = Fastify({ logger: false });
    apps.push(unconfApp);
    registerOAuthRoutes(unconfApp, { authStore: unconfDb });
    await unconfApp.ready();
    try {
      const unconfStart = await unconfApp.inject({ method: "GET", url: "/auth/oauth/github/start" });
      assert.equal(unconfStart.statusCode, 503);
      const unconfCb = await unconfApp.inject({
        method: "GET",
        url: "/auth/oauth/github/callback?code=abc&state=def",
      });
      assert.equal(unconfCb.statusCode, 503);
    } finally {
      await unconfApp.close();
      unconfDb.close();
      apps.pop();
    }

    // 2. Main SQLite-backed app with Pino Writable stream to verify { err: error } logging
    db = initDb(":memory:");
    const logLines: string[] = [];
    const logStream = new Writable({
      write(chunk, _enc, cb) {
        logLines.push(String(chunk));
        cb();
      },
    });
    const app = Fastify({
      logger: { level: "error", stream: logStream },
    });
    apps.push(app);
    registerAuth(app, {
      editPassword: EDIT_PASSWORD,
      adminPassword: ADMIN_PASSWORD,
      authStore: db,
      editorSessionStore: db,
      appBaseUrl: "https://erd.example.com/erd",
    });
    registerOAuthRoutes(app, {
      authStore: db,
      editorSessionStore: db,
      githubClientId: "gh-client-id",
      githubClientSecret: "gh-client-secret",
      appBaseUrl: "https://erd.example.com/erd",
      oauthTimeoutMs: 60,
      oauthRateLimitPoints: 200,
    });
    await app.ready();

    const startFlow = async (targetApp: FastifyInstance = app) => {
      const start = await targetApp.inject({ method: "GET", url: "/auth/oauth/github/start" });
      assert.equal(start.statusCode, 302);
      return {
        location: String(start.headers.location),
        ...extractOAuthFlow(start.headers.location, start.headers["set-cookie"]),
      };
    };

    // 3. Empty/whitespace code, empty state, missing/array query params -> 400 BEFORE consuming state or calling fetch
    let fetchCount = 0;
    globalThis.fetch = (async () => {
      fetchCount += 1;
      return new Response("{}", { status: 500 });
    }) as typeof fetch;

    const flowEmpty = await startFlow();
    assert.equal(
      new URL(flowEmpty.location).searchParams.get("redirect_uri"),
      "https://erd.example.com/erd/api/auth/oauth/github/callback",
    );
    for (const qs of [
      `code=&state=${encodeURIComponent(flowEmpty.state)}`,
      `code=%20%20%09&state=${encodeURIComponent(flowEmpty.state)}`,
      `code=abc&state=`,
      `state=${encodeURIComponent(flowEmpty.state)}`,
      `code=a&code=b&state=${encodeURIComponent(flowEmpty.state)}`,
      `code=abc&state=${encodeURIComponent(flowEmpty.state)}&state=extra`,
    ]) {
      const bad = await app.inject({
        method: "GET",
        url: `/auth/oauth/github/callback?${qs}`,
        headers: { cookie: flowEmpty.cookie },
      });
      assert.equal(bad.statusCode, 400, `expected 400 for query ${qs}`);
      assert.deepEqual(bad.json(), { ok: false, error: "invalid OAuth state" });
    }
    assert.equal(fetchCount, 0, "empty/malformed code or state must not invoke upstream fetch");

    // Verify flowEmpty's state was NOT consumed by completing login + checking exact upstream request contract
    // + /user/emails verified-primary selection + user.name=null fallback to login + subpath redirect /erd/
    const capturedCalls: Array<{ url: string; method: string; headers: Record<string, string>; body: string | null }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => {
        headers[k] = v;
      });
      capturedCalls.push({
        url,
        method: init?.method ?? "GET",
        headers,
        body: typeof init?.body === "string" ? init.body : null,
      });
      if (url === "https://github.com/login/oauth/access_token") {
        return new Response(JSON.stringify({ access_token: "gh-tok-1" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url === "https://api.github.com/user") {
        return new Response(
          JSON.stringify({ id: 777, login: "octocat", name: null, email: null, avatar_url: "https://avatars.example/777" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://api.github.com/user/emails") {
        return new Response(
          JSON.stringify([
            { email: "unverified-primary@example.com", primary: true, verified: false },
            { email: "verified-secondary@example.com", primary: false, verified: true },
            { email: "verified-primary@example.com", primary: true, verified: true },
          ]),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const okCb = await app.inject({
      method: "GET",
      url: `/auth/oauth/github/callback?code=code-777&state=${encodeURIComponent(flowEmpty.state)}`,
      headers: { cookie: flowEmpty.cookie },
    });
    assert.equal(okCb.statusCode, 302);
    assert.equal(okCb.headers.location, "/erd/");
    assert.equal(capturedCalls.length, 3);
    assert.equal(capturedCalls[0]!.url, "https://github.com/login/oauth/access_token");
    assert.equal(capturedCalls[0]!.method, "POST");
    assert.deepEqual(JSON.parse(capturedCalls[0]!.body!), {
      client_id: "gh-client-id",
      client_secret: "gh-client-secret",
      code: "code-777",
      redirect_uri: "https://erd.example.com/erd/api/auth/oauth/github/callback",
    });
    assert.equal(capturedCalls[1]!.headers.authorization, "Bearer gh-tok-1");
    assert.equal(capturedCalls[2]!.headers.authorization, "Bearer gh-tok-1");

    const sessionToken1 = /erd-session=([^;]+)/.exec(String(okCb.headers["set-cookie"]))?.[1];
    assert.ok(sessionToken1);
    const storedUser1 = db.getUserBySessionHash(hashSessionToken(sessionToken1));
    assert.ok(storedUser1);
    assert.equal(storedUser1.email, "verified-primary@example.com");
    assert.equal(storedUser1.displayName, "octocat");
    assert.equal(storedUser1.avatarUrl, "https://avatars.example/777");

    // 4. /user/emails fallback edge cases:
    // (a) non-2xx cancels body and preserves existing email
    let emailsNon2xxCancelled = false;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("access_token")) return new Response(JSON.stringify({ access_token: "tok" }), { status: 200 });
      if (url.endsWith("/user")) return new Response(JSON.stringify({ id: 777, login: "octocat", name: "Octo", email: null }), { status: 200 });
      const stream = new ReadableStream({
        start(ctrl) { ctrl.enqueue(new Uint8Array([1, 2, 3])); },
        cancel() { emailsNon2xxCancelled = true; },
      });
      return new Response(stream, { status: 403 });
    }) as typeof fetch;

    const flow4a = await startFlow();
    const cb4a = await app.inject({
      method: "GET",
      url: `/auth/oauth/github/callback?code=c4a&state=${encodeURIComponent(flow4a.state)}`,
      headers: { cookie: flow4a.cookie },
    });
    assert.equal(cb4a.statusCode, 302);
    assert.equal(emailsNon2xxCancelled, true);
    const tok4a = /erd-session=([^;]+)/.exec(String(cb4a.headers["set-cookie"]))?.[1]!;
    assert.equal(db.getUserBySessionHash(hashSessionToken(tok4a))?.email, "verified-primary@example.com");

    // (b) 200 non-array {} on /user/emails does NOT throw TypeError and preserves existing email
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("access_token")) return new Response(JSON.stringify({ access_token: "tok" }), { status: 200 });
      if (url.endsWith("/user")) return new Response(JSON.stringify({ id: 777, login: "octocat", email: null }), { status: 200 });
      return new Response(JSON.stringify({ message: "unexpected object" }), { status: 200 });
    }) as typeof fetch;

    const flow4b = await startFlow();
    const cb4b = await app.inject({
      method: "GET",
      url: `/auth/oauth/github/callback?code=c4b&state=${encodeURIComponent(flow4b.state)}`,
      headers: { cookie: flow4b.cookie },
    });
    assert.equal(cb4b.statusCode, 302);
    const tok4b = /erd-session=([^;]+)/.exec(String(cb4b.headers["set-cookie"]))?.[1]!;
    assert.equal(db.getUserBySessionHash(hashSessionToken(tok4b))?.email, "verified-primary@example.com");

    // (c) 200 [null] or unverified-only emails on /user/emails -> does NOT throw TypeError, sets email: null
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("access_token")) return new Response(JSON.stringify({ access_token: "tok" }), { status: 200 });
      if (url.endsWith("/user")) return new Response(JSON.stringify({ id: 888, login: "noemail", email: null }), { status: 200 });
      return new Response(JSON.stringify([null, { email: "nope@example.com", primary: true, verified: false }]), { status: 200 });
    }) as typeof fetch;

    const flow4c = await startFlow();
    const cb4c = await app.inject({
      method: "GET",
      url: `/auth/oauth/github/callback?code=c4c&state=${encodeURIComponent(flow4c.state)}`,
      headers: { cookie: flow4c.cookie },
    });
    assert.equal(cb4c.statusCode, 302);
    const tok4c = /erd-session=([^;]+)/.exec(String(cb4c.headers["set-cookie"]))?.[1]!;
    assert.equal(db.getUserBySessionHash(hashSessionToken(tok4c))?.email, null);

    // 5. Upstream error / malformed / body-cancel / failed-callback-preserves-existing-session cases
    let tokenNon2xxCancelled = false;
    let userNon2xxCancelled = false;
    const failureCases: Array<{
      name: string;
      expectedStatus: number;
      expectedError?: string;
      handler: typeof fetch;
    }> = [
      {
        name: "token non-2xx cancels body",
        expectedStatus: 502,
        expectedError: "GitHub OAuth token exchange failed",
        handler: (async () => {
          const stream = new ReadableStream({
            start(ctrl) { ctrl.enqueue(new Uint8Array([9])); },
            cancel() { tokenNon2xxCancelled = true; },
          });
          return new Response(stream, { status: 500 });
        }) as typeof fetch,
      },
      {
        name: "token 200 { error: 'bad_verification_code' }",
        expectedStatus: 502,
        expectedError: "GitHub OAuth token missing",
        handler: (async () => new Response(JSON.stringify({ error: "bad_verification_code" }), { status: 200 })) as typeof fetch,
      },
      {
        name: "token 200 empty access_token",
        expectedStatus: 502,
        expectedError: "GitHub OAuth token missing",
        handler: (async () => new Response(JSON.stringify({ access_token: "   " }), { status: 200 })) as typeof fetch,
      },
      {
        name: "token 200 JSON null",
        expectedStatus: 502,
        expectedError: "GitHub OAuth token missing",
        handler: (async () => new Response("null", { status: 200 })) as typeof fetch,
      },
      {
        name: "token 200 non-JSON",
        expectedStatus: 502,
        handler: (async () => new Response("<html>not json</html>", { status: 200 })) as typeof fetch,
      },
      {
        name: "/user non-2xx cancels body",
        expectedStatus: 502,
        handler: (async (input: string | URL | Request) => {
          if (String(input).includes("access_token")) return new Response(JSON.stringify({ access_token: "tok" }), { status: 200 });
          const stream = new ReadableStream({
            start(ctrl) { ctrl.enqueue(new Uint8Array([9])); },
            cancel() { userNon2xxCancelled = true; },
          });
          return new Response(stream, { status: 401 });
        }) as typeof fetch,
      },
      {
        name: "/user 200 non-JSON",
        expectedStatus: 502,
        handler: (async (input: string | URL | Request) => {
          if (String(input).includes("access_token")) return new Response(JSON.stringify({ access_token: "tok" }), { status: 200 });
          return new Response("not-json", { status: 200 });
        }) as typeof fetch,
      },
      {
        name: "/user 200 JSON null",
        expectedStatus: 502,
        handler: (async (input: string | URL | Request) => {
          if (String(input).includes("access_token")) return new Response(JSON.stringify({ access_token: "tok" }), { status: 200 });
          return new Response("null", { status: 200 });
        }) as typeof fetch,
      },
      {
        name: "/user 200 empty string id",
        expectedStatus: 502,
        handler: (async (input: string | URL | Request) => {
          if (String(input).includes("access_token")) return new Response(JSON.stringify({ access_token: "tok" }), { status: 200 });
          return new Response(JSON.stringify({ id: "  ", login: "bad" }), { status: 200 });
        }) as typeof fetch,
      },
      {
        name: "/user 200 missing id",
        expectedStatus: 502,
        handler: (async (input: string | URL | Request) => {
          if (String(input).includes("access_token")) return new Response(JSON.stringify({ access_token: "tok" }), { status: 200 });
          return new Response(JSON.stringify({ login: "missing-id" }), { status: 200 });
        }) as typeof fetch,
      },
      {
        name: "/user/emails 200 non-JSON",
        expectedStatus: 502,
        handler: (async (input: string | URL | Request) => {
          const url = String(input);
          if (url.includes("access_token")) return new Response(JSON.stringify({ access_token: "tok" }), { status: 200 });
          if (url.endsWith("/user")) return new Response(JSON.stringify({ id: 999, login: "u", email: null }), { status: 200 });
          return new Response("<html>bad</html>", { status: 200 });
        }) as typeof fetch,
      },
      {
        name: "network TypeError rejection logs err.message via Pino",
        expectedStatus: 502,
        handler: (async () => {
          throw new TypeError("fetch failed: connection reset");
        }) as typeof fetch,
      },
      {
        name: "timeout on 2nd fetch (/user) -> 504",
        expectedStatus: 504,
        handler: (async (input: string | URL | Request, init?: RequestInit) => {
          if (String(input).includes("access_token")) return new Response(JSON.stringify({ access_token: "tok" }), { status: 200 });
          return new Promise<Response>((_resolve, reject) => {
            const keepAlive = setTimeout(() => {}, 500);
            init?.signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(keepAlive);
                reject(init.signal!.reason);
              },
              { once: true },
            );
          });
        }) as typeof fetch,
      },
      {
        name: "timeout on 3rd fetch (/user/emails) -> 504",
        expectedStatus: 504,
        handler: (async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input);
          if (url.includes("access_token")) return new Response(JSON.stringify({ access_token: "tok" }), { status: 200 });
          if (url.endsWith("/user")) return new Response(JSON.stringify({ id: 999, login: "u", email: null }), { status: 200 });
          return new Promise<Response>((_resolve, reject) => {
            const keepAlive = setTimeout(() => {}, 500);
            init?.signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(keepAlive);
                reject(init.signal!.reason);
              },
              { once: true },
            );
          });
        }) as typeof fetch,
      },
    ];

    for (const tc of failureCases) {
      globalThis.fetch = tc.handler;
      const flow = await startFlow();
      const res: Awaited<ReturnType<typeof app.inject>> = await app.inject({
        method: "GET",
        url: `/auth/oauth/github/callback?code=fail&state=${encodeURIComponent(flow.state)}`,
        headers: { cookie: `${flow.cookie}; erd-session=${sessionToken1}` },
      });
      assert.equal(res.statusCode, tc.expectedStatus, `${tc.name}: unexpected status ${res.statusCode}`);
      if (tc.expectedError) {
        assert.equal(res.json().error, tc.expectedError, tc.name);
      }
      // Failed callback MUST preserve existing active sessionToken1
      assert.notEqual(
        db.getUserBySessionHash(hashSessionToken(sessionToken1)),
        null,
        `${tc.name}: failed callback must not revoke existing active session`,
      );
    }
    assert.equal(tokenNon2xxCancelled, true, "non-2xx token response body must be cancelled");
    assert.equal(userNon2xxCancelled, true, "non-2xx /user response body must be cancelled");

    // Verify Pino error log serialized { err: error } cleanly (not empty {})
    const parsedLogs = logLines
      .flatMap((chunk) => chunk.trim().split("\n"))
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { err?: { message?: string }; msg?: string });
    assert.ok(
      parsedLogs.some(
        (entry) =>
          entry.msg === "GitHub OAuth upstream request failed" &&
          typeof entry.err?.message === "string" &&
          entry.err.message.includes("fetch failed: connection reset"),
      ),
      `expected Pino err.message to be populated, saw: ${JSON.stringify(parsedLogs)}`,
    );

    // 6. Prior-session revocation under secureCookie: true (__Host-erd-session) & root redirect Location: /
    const secureApp = Fastify({ logger: false });
    apps.push(secureApp);
    registerAuth(secureApp, {
      editPassword: EDIT_PASSWORD,
      adminPassword: ADMIN_PASSWORD,
      authStore: db,
      editorSessionStore: db,
      secureCookie: true,
    });
    registerOAuthRoutes(secureApp, {
      authStore: db,
      editorSessionStore: db,
      githubClientId: "gh-client-id",
      githubClientSecret: "gh-client-secret",
      appBaseUrl: "https://erd.example.com",
      secureCookie: true,
    });
    await secureApp.ready();

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("access_token")) return new Response(JSON.stringify({ access_token: "sec-tok" }), { status: 200 });
      return new Response(JSON.stringify({ id: "sec-user-1", login: "sec", email: "sec@example.com" }), { status: 200 });
    }) as typeof fetch;

    const secStart1 = await secureApp.inject({ method: "GET", url: "/auth/oauth/github/start" });
    const secFlow1 = extractOAuthFlow(secStart1.headers.location, secStart1.headers["set-cookie"], true);
    const secCb1 = await secureApp.inject({
      method: "GET",
      url: `/auth/oauth/github/callback?code=s1&state=${encodeURIComponent(secFlow1.state)}`,
      headers: { cookie: secFlow1.cookie },
    });
    assert.equal(secCb1.statusCode, 302);
    assert.equal(secCb1.headers.location, "/");
    const secTok1 = /__Host-erd-session=([^;]+)/.exec(String(secCb1.headers["set-cookie"]))?.[1];
    assert.ok(secTok1);

    const secStart2 = await secureApp.inject({ method: "GET", url: "/auth/oauth/github/start" });
    const secFlow2 = extractOAuthFlow(secStart2.headers.location, secStart2.headers["set-cookie"], true);
    const secCb2 = await secureApp.inject({
      method: "GET",
      url: `/auth/oauth/github/callback?code=s2&state=${encodeURIComponent(secFlow2.state)}`,
      headers: { cookie: `${secFlow2.cookie}; __Host-erd-session=${secTok1}` },
    });
    assert.equal(secCb2.statusCode, 302);
    const secTok2 = /__Host-erd-session=([^;]+)/.exec(String(secCb2.headers["set-cookie"]))?.[1];
    assert.ok(secTok2);
    assert.notEqual(secTok2, secTok1);
    assert.equal(db.getUserBySessionHash(hashSessionToken(secTok1)), null);
    assert.notEqual(db.getUserBySessionHash(hashSessionToken(secTok2)), null);

    // 7. POST /auth/logout revokes BOTH erd-session (authStore) AND erd-editor-session (editorSessionStore)
    const editorLogin = await app.inject({
      method: "POST",
      url: "/auth/login",
      headers: { host: "erd.example.com", origin: "https://erd.example.com" },
      payload: { password: EDIT_PASSWORD },
    });
    assert.equal(editorLogin.statusCode, 200);
    const editorToken = /erd-editor-session=([^;]+)/.exec(String(editorLogin.headers["set-cookie"]))?.[1];
    assert.ok(editorToken);
    assert.notEqual(db.getUserBySessionHash(hashSessionToken(sessionToken1)), null);
    assert.notEqual(db.getEditorSessionByHash(hashSessionToken(editorToken)), null);

    // Cross-origin logout must reject 403 without revoking either session
    const badLogout = await app.inject({
      method: "POST",
      url: "/auth/logout",
      headers: {
        host: "erd.example.com",
        origin: "https://evil.example",
        cookie: `erd-session=${sessionToken1}; erd-editor-session=${editorToken}`,
      },
    });
    assert.equal(badLogout.statusCode, 403);
    assert.notEqual(db.getUserBySessionHash(hashSessionToken(sessionToken1)), null);
    assert.notEqual(db.getEditorSessionByHash(hashSessionToken(editorToken)), null);

    // Same-origin logout revokes both sessions and clears both cookies
    const logoutRes = await app.inject({
      method: "POST",
      url: "/auth/logout",
      headers: {
        host: "erd.example.com",
        origin: "https://erd.example.com",
        cookie: `erd-session=${sessionToken1}; erd-editor-session=${editorToken}`,
      },
    });
    assert.equal(logoutRes.statusCode, 200);
    assert.equal(db.getUserBySessionHash(hashSessionToken(sessionToken1)), null);
    assert.equal(db.getEditorSessionByHash(hashSessionToken(editorToken)), null);
    const setCookies = Array.isArray(logoutRes.headers["set-cookie"])
      ? logoutRes.headers["set-cookie"]
      : [String(logoutRes.headers["set-cookie"])];
    assert.ok(setCookies.some((c) => c.startsWith("erd-session=;") && c.includes("Max-Age=0")));
    assert.ok(setCookies.some((c) => c.startsWith("erd-editor-session=;") && c.includes("Max-Age=0")));
  } finally {
    globalThis.fetch = originalFetch;
    try {
      await Promise.allSettled(apps.map((instance) => instance.close()));
    } finally {
      db?.close();
    }
  }
});

test("#47: OAuth callback filters whitespace-only emails and maps post-fetch SQLITE_BUSY to 503 with Retry-After", async () => {
  const originalFetch = globalThis.fetch;
  const db = initDb(":memory:");
  let failUpsertBusy = false;
  const wrappedStore: AuthStore = {
    upsertOAuthUser(input: UpsertOAuthUserInput) {
      if (failUpsertBusy) {
        throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
      }
      return db.upsertOAuthUser(input);
    },
    createOAuthState: (h, exp) => db.createOAuthState(h, exp),
    consumeOAuthState: (h, now) => db.consumeOAuthState(h, now),
    createSession: (u, h, exp) => db.createSession(u, h, exp),
    getUserBySessionHash: (h, now) => db.getUserBySessionHash(h, now),
    deleteSessionByHash: (h) => db.deleteSessionByHash(h),
    getAIAccessGrantForUser: (u) => db.getAIAccessGrantForUser(u),
    setAIAccessGrant: (r) => db.setAIAccessGrant(r),
  };

  const app = Fastify({ logger: false });
  registerApiSecurityHeaders(app);
  registerApiErrorHandler(app);
  registerOAuthRoutes(app, {
    authStore: wrappedStore,
    githubClientId: "cid",
    githubClientSecret: "csec",
    appBaseUrl: "https://erd.example.com",
    secureCookie: false,
  });

  try {
    await app.ready();

    // 1. Blank/whitespace email from /user and /user/emails must not be stored as "" or "   "
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/login/oauth/access_token")) {
        return new Response(JSON.stringify({ access_token: "tok-blank" }), { status: 200 });
      }
      if (url.endsWith("/user")) {
        return new Response(JSON.stringify({ id: 9001, login: "blankuser", email: "   " }), { status: 200 });
      }
      if (url.endsWith("/user/emails")) {
        return new Response(
          JSON.stringify([
            { email: "   ", primary: true, verified: true },
            { email: "", primary: true, verified: true },
          ]),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    }) as typeof fetch;

    const start1 = await app.inject({ method: "GET", url: "/auth/oauth/github/start" });
    assert.equal(start1.statusCode, 302);
    const state1 = new URL(String(start1.headers.location)).searchParams.get("state")!;
    const flowCookie1 = String(start1.headers["set-cookie"]).split(";")[0]!;

    const cb1 = await app.inject({
      method: "GET",
      url: `/auth/oauth/github/callback?code=ok&state=${encodeURIComponent(state1)}`,
      headers: { cookie: flowCookie1 },
    });
    assert.equal(cb1.statusCode, 302);
    const storedUser = db.upsertOAuthUser({ provider: "github", providerUserId: "9001", email: undefined });
    assert.equal(storedUser.email, null, "whitespace-only GitHub emails must resolve to null");

    // 2. Post-fetch SQLITE_BUSY during upsertOAuthUser returns sanitized 503 + Retry-After (not 502)
    failUpsertBusy = true;
    const start2 = await app.inject({ method: "GET", url: "/auth/oauth/github/start" });
    assert.equal(start2.statusCode, 302);
    const state2 = new URL(String(start2.headers.location)).searchParams.get("state")!;
    const flowCookie2 = String(start2.headers["set-cookie"]).split(";")[0]!;

    const cb2 = await app.inject({
      method: "GET",
      url: `/auth/oauth/github/callback?code=ok&state=${encodeURIComponent(state2)}`,
      headers: { cookie: flowCookie2 },
    });
    assert.equal(cb2.statusCode, 503);
    assert.equal(cb2.headers["retry-after"], "1");
    assert.equal(cb2.headers["cache-control"], "no-store");
    assert.equal(cb2.headers["x-content-type-options"], "nosniff");
    assert.deepEqual(cb2.json(), { ok: false, error: "database temporarily busy; please retry" });
  } finally {
    globalThis.fetch = originalFetch;
    try {
      await app.close();
    } finally {
      db.close();
    }
  }
});
