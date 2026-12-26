import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import Fastify from "fastify";
import rateLimit from "@fastify/rate-limit";
import {
  createServerApp,
  describeUnsupportedNode,
  findPlaceholderPassword,
  hashPasswordFingerprint,
  parseOptionalPositiveIntEnv,
  registerApiErrorHandler,
  registerApiSecurityHeaders,
  validateAppBaseUrl,
} from "../index.js";
import { initDb } from "../db.js";

const SERVER_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const INDEX_TS_PATH = resolve(SERVER_DIR, "src/index.ts");

function buildIsolatedServerEnv(overrides: Record<string, string>): NodeJS.ProcessEnv {
  return {
    ...process.env,
    NODE_ENV: "development",
    PORT: "0",
    HOST: "127.0.0.1",
    EDIT_PASSWORD: "edit-password",
    ADMIN_PASSWORD: "",
    COOKIE_SECURE: "false",
    EDITOR_SESSION_TTL_HOURS: "8",
    PROJECT_READ_ACCESS: "private",
    GITHUB_OAUTH_CLIENT_ID: "",
    GITHUB_OAUTH_CLIENT_SECRET: "",
    LITELLM_BASE_URL: "",
    LITELLM_API_KEY: "",
    LITELLM_MODEL: "",
    CODEX_MODEL: "",
    AI_PROVIDER: "",
    AI_RATE_LIMIT_MAX: "",
    AI_RATE_LIMIT_WINDOW_MS: "",
    AI_MAX_CONCURRENT_REQUESTS: "",
    AI_MAX_TOKENS: "",
    APP_BASE_URL: "",
    TRUST_PROXY: "",
    ...overrides,
  };
}

function waitWithAbort<T>(promise: Promise<T>, signal: AbortSignal, label: string): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(new Error(`Test aborted while waiting for ${label}`));
  }
  return new Promise<T>((resolveWait, rejectWait) => {
    const onAbort = () => rejectWait(new Error(`Test aborted while waiting for ${label}`));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolveWait(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        rejectWait(err);
      },
    );
  });
}

test("passwords left as in .env.example are recognised", () => {
  assert.equal(findPlaceholderPassword({ EDIT_PASSWORD: "[SET_LOCALLY]" }), "EDIT_PASSWORD");
  assert.equal(findPlaceholderPassword({ EDIT_PASSWORD: "own", ADMIN_PASSWORD: " [SET_LOCALLY] " }), "ADMIN_PASSWORD");
  assert.equal(findPlaceholderPassword({ EDIT_PASSWORD: "own", LITELLM_API_KEY: "[SET_LOCALLY]" }), undefined);
});

test("Node.js versions that better-sqlite3 cannot run on are named", () => {
  assert.match(describeUnsupportedNode({ node: "22.13.1", napi: "9" }) ?? "", /22\.13\.1 is not supported.*22\.14/);
  assert.match(describeUnsupportedNode({ node: "22.13.1" }) ?? "", /not supported/);
  assert.equal(describeUnsupportedNode({ node: "22.14.0", napi: "10" }), undefined);
  assert.equal(describeUnsupportedNode(process.versions), undefined);
});

test("F07: validateAppBaseUrl validates URL syntax, credentials, protocol, query/fragment, and production HTTPS", () => {
  assert.equal(validateAppBaseUrl(undefined), undefined);
  assert.equal(validateAppBaseUrl(""), undefined);
  assert.equal(validateAppBaseUrl("http://localhost:3001"), "http://localhost:3001");
  assert.equal(validateAppBaseUrl("https://erd.example.com/"), "https://erd.example.com");
  assert.equal(validateAppBaseUrl("https://erd.example.com:443/"), "https://erd.example.com");
  assert.equal(validateAppBaseUrl("https://erd.example.com/erd/"), "https://erd.example.com/erd");
  assert.equal(
    validateAppBaseUrl("https://erd.example.com", { nodeEnv: "production" }),
    "https://erd.example.com",
  );

  const alwaysInvalid = [
    "https://",
    "not-a-url",
    "   ",
    "https://user:pass@erd.example.com",
    "https://user@erd.example.com",
    "javascript:alert(1)",
    "ftp://erd.example.com",
    "https://erd.example.com?a=1",
    "https://erd.example.com#section",
  ];
  for (const raw of alwaysInvalid) {
    assert.throws(() => validateAppBaseUrl(raw), `expected non-prod rejection for ${raw}`);
    assert.throws(
      () => validateAppBaseUrl(raw, { nodeEnv: "production" }),
      `expected prod rejection for ${raw}`,
    );
  }

  assert.throws(() => validateAppBaseUrl(undefined, { nodeEnv: "production" }));
  assert.throws(() => validateAppBaseUrl("", { nodeEnv: "production" }));
  assert.throws(() => validateAppBaseUrl("http://erd.example.com", { nodeEnv: "production" }));
});

test("F06: parseOptionalPositiveIntEnv accepts positive integers and rejects invalid values", () => {
  assert.equal(parseOptionalPositiveIntEnv("AI_MAX_TOKENS", undefined), undefined);
  assert.equal(parseOptionalPositiveIntEnv("AI_MAX_TOKENS", ""), undefined);
  assert.equal(parseOptionalPositiveIntEnv("AI_MAX_TOKENS", "1"), 1);
  assert.equal(parseOptionalPositiveIntEnv("AI_MAX_TOKENS", " 4096 "), 4096);

  for (const bad of ["0", "-1", "1.5", "abc", "10px", "Infinity"]) {
    assert.throws(() => parseOptionalPositiveIntEnv("AI_MAX_TOKENS", bad));
  }
});

test("F08: all /api/* responses (200, 302, 401, 403, 404, 429) carry Cache-Control: no-store and X-Content-Type-Options: nosniff", async () => {
  const { app, db } = await createServerApp({
    dbPath: ":memory:",
    editPassword: "edit-secret",
    adminPassword: "admin-secret",
    githubOAuthClientId: "cid",
    githubOAuthClientSecret: "csec",
    oauthRateLimitPoints: 1,
    oauthRateLimitDurationSeconds: 60,
    aiRateLimitMax: 1,
    aiRateLimitWindowMs: 60_000,
    logger: false,
  });

  try {
    await app.ready();
    const assertApiHeaders = (res: { statusCode: number; headers: Record<string, unknown> }, label: string) => {
      assert.equal(res.headers["cache-control"], "no-store", `${label}: missing Cache-Control: no-store`);
      assert.equal(
        res.headers["x-content-type-options"],
        "nosniff",
        `${label}: missing X-Content-Type-Options: nosniff`,
      );
    };

    const me = await app.inject({ method: "GET", url: "/api/auth/me" });
    assert.equal(me.statusCode, 200);
    assertApiHeaders(me, "GET /api/auth/me (200)");

    const projects401 = await app.inject({ method: "GET", url: "/api/projects" });
    assert.equal(projects401.statusCode, 401);
    assertApiHeaders(projects401, "GET /api/projects (401)");

    const login403 = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      headers: { host: "localhost:3001", origin: "https://evil.example" },
      payload: { password: "edit-secret" },
    });
    assert.equal(login403.statusCode, 403);
    assertApiHeaders(login403, "POST /api/auth/login (403)");

    const login401 = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      headers: { host: "localhost:3001", origin: "http://localhost:3001" },
      payload: { password: "wrong" },
    });
    assert.equal(login401.statusCode, 401);
    assertApiHeaders(login401, "POST /api/auth/login (401)");

    const login200 = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      headers: { host: "localhost:3001", origin: "http://localhost:3001" },
      payload: { password: "edit-secret" },
    });
    assert.equal(login200.statusCode, 200);
    assertApiHeaders(login200, "POST /api/auth/login (200)");

    const oauth302 = await app.inject({ method: "GET", url: "/api/auth/oauth/github/start" });
    assert.equal(oauth302.statusCode, 302);
    assertApiHeaders(oauth302, "GET /api/auth/oauth/github/start (302)");

    const oauth429 = await app.inject({ method: "GET", url: "/api/auth/oauth/github/start" });
    assert.equal(oauth429.statusCode, 429);
    assertApiHeaders(oauth429, "GET /api/auth/oauth/github/start (429)");

    const ai403 = await app.inject({
      method: "POST",
      url: "/api/ai/chat/completions",
      headers: { host: "localhost:3001", origin: "https://evil.example", "content-type": "application/json" },
      payload: { messages: [{ role: "user", content: "hi" }] },
    });
    assert.equal(ai403.statusCode, 403);
    assertApiHeaders(ai403, "POST /api/ai/chat/completions (403)");

    const ai429 = await app.inject({
      method: "POST",
      url: "/api/ai/chat/completions",
      headers: { host: "localhost:3001", origin: "https://evil.example", "content-type": "application/json" },
      payload: { messages: [{ role: "user", content: "hi" }] },
    });
    assert.equal(ai429.statusCode, 429);
    assertApiHeaders(ai429, "POST /api/ai/chat/completions (429)");

    const api404 = await app.inject({ method: "GET", url: "/api/nonexistent-endpoint" });
    assert.equal(api404.statusCode, 404);
    assertApiHeaders(api404, "GET /api/nonexistent-endpoint (404)");

    // /healthz sits outside the /api scope.
    const health = await app.inject({ method: "GET", url: "/healthz" });
    assert.equal(health.statusCode, 200);
    assert.deepEqual(health.json(), { ok: true });
    assert.equal(health.headers["cache-control"], undefined);
  } finally {
    try {
      await app.close();
    } finally {
      db.close();
    }
  }
});

test("F09: rotating EDIT_PASSWORD across server restarts invalidates editor sessions while preserving admin sessions", async () => {
  const root = mkdtempSync(join(tmpdir(), "erd-rotate-test-"));
  const dbPath = join(root, "erd.db");

  try {
    assert.notEqual(
      hashPasswordFingerprint("editor", "same-value"),
      hashPasswordFingerprint("admin", "same-value"),
    );

    let editorCookie = "";
    let adminCookie = "";
    const server1 = await createServerApp({
      dbPath,
      editPassword: "edit-v1",
      adminPassword: "admin-v1",
      logger: false,
    });
    try {
      await server1.app.ready();
      const eLogin = await server1.app.inject({
        method: "POST",
        url: "/api/auth/login",
        headers: { host: "localhost:3001", origin: "http://localhost:3001" },
        payload: { password: "edit-v1" },
      });
      assert.equal(eLogin.statusCode, 200);
      editorCookie = String(eLogin.headers["set-cookie"]).split(";")[0]!;

      const aLogin = await server1.app.inject({
        method: "POST",
        url: "/api/auth/login",
        headers: { host: "localhost:3001", origin: "http://localhost:3001" },
        payload: { password: "admin-v1" },
      });
      assert.equal(aLogin.statusCode, 200);
      adminCookie = String(aLogin.headers["set-cookie"]).split(";")[0]!;
    } finally {
      try {
        await server1.app.close();
      } finally {
        server1.db.close();
      }
    }

    // Restart with rotated EDIT_PASSWORD and unchanged ADMIN_PASSWORD.
    const server2 = await createServerApp({
      dbPath,
      editPassword: "edit-v2",
      adminPassword: "admin-v1",
      logger: false,
    });
    try {
      await server2.app.ready();
      const editorMe = await server2.app.inject({
        method: "GET",
        url: "/api/auth/me",
        headers: { cookie: editorCookie },
      });
      assert.equal(editorMe.json().canEdit, false);
      assert.equal(editorMe.json().editorRole, null);

      const adminMe = await server2.app.inject({
        method: "GET",
        url: "/api/auth/me",
        headers: { cookie: adminCookie },
      });
      assert.equal(adminMe.json().canEdit, true);
      assert.equal(adminMe.json().editorRole, "admin");
    } finally {
      try {
        await server2.app.close();
      } finally {
        server2.db.close();
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("F07 & F10: server entrypoint fails fast on invalid APP_BASE_URL before creating DB and shuts down cleanly on SIGTERM", {
  timeout: 15_000,
}, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "erd-proc-test-"));
  let activeChild: ReturnType<typeof spawn> | null = null;
  let activeClosePromise: Promise<unknown> | null = null;
  let cleanedUp = false;

  const cleanup = async () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (
      activeChild &&
      activeChild.pid !== undefined &&
      activeChild.exitCode === null &&
      activeChild.signalCode === null
    ) {
      activeChild.kill("SIGKILL");
      await activeClosePromise?.catch(() => {});
    }
    activeChild = null;
    activeClosePromise = null;
    rmSync(root, { recursive: true, force: true });
  };
  t.after(cleanup);

  // 1. Malformed / credential-bearing APP_BASE_URL must exit non-zero before initDb creates the file.
  const badDbPath = join(root, "never-created", "erd.db");
  const badChild = spawn(process.execPath, ["--import", "tsx", INDEX_TS_PATH], {
    cwd: SERVER_DIR,
    env: buildIsolatedServerEnv({
      DB_PATH: badDbPath,
      APP_BASE_URL: "https://user:pass@erd.example.com",
    }),
    stdio: ["ignore", "ignore", "pipe"],
  });
  let badStderr = "";
  badChild.stderr.on("data", (chunk) => {
    badStderr += String(chunk);
  });
  const badClosePromise = new Promise<{ code: number | null; stderr: string }>((resolveClose, rejectClose) => {
    badChild.once("error", rejectClose);
    badChild.once("close", (code) => resolveClose({ code, stderr: badStderr }));
  });
  badClosePromise.catch(() => {});
  activeChild = badChild;
  activeClosePromise = badClosePromise;

  const badExit = await waitWithAbort(badClosePromise, t.signal, "invalid APP_BASE_URL child exit");
  activeChild = null;
  activeClosePromise = null;

  assert.equal(badExit.code, 1);
  assert.match(badExit.stderr, /APP_BASE_URL/i);
  assert.equal(existsSync(badDbPath), false);

  // 2. Valid startup on PORT=0 responds to SIGTERM with exit code 0 and closes SQLite cleanly.
  const goodDbPath = join(root, "runtime", "erd.db");
  const goodChild = spawn(process.execPath, ["--import", "tsx", INDEX_TS_PATH], {
    cwd: SERVER_DIR,
    env: buildIsolatedServerEnv({
      DB_PATH: goodDbPath,
      LOG_LEVEL: "info",
    }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let goodStdout = "";
  let goodStderr = "";
  let signaled = false;
  goodChild.stdout.on("data", (chunk) => {
    goodStdout += String(chunk);
    if (!signaled && goodStdout.includes("Server listening")) {
      signaled = true;
      goodChild.kill("SIGTERM");
    }
  });
  goodChild.stderr.on("data", (chunk) => {
    goodStderr += String(chunk);
  });
  const goodClosePromise = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    stderr: string;
  }>((resolveClose, rejectClose) => {
    goodChild.once("error", rejectClose);
    goodChild.once("close", (code, signal) => resolveClose({ code, signal, stderr: goodStderr }));
  });
  goodClosePromise.catch(() => {});
  activeChild = goodChild;
  activeClosePromise = goodClosePromise;

  const goodExit = await waitWithAbort(goodClosePromise, t.signal, "SIGTERM graceful shutdown");
  activeChild = null;
  activeClosePromise = null;

  assert.equal(
    goodExit.code,
    0,
    `expected exit code 0, got code=${goodExit.code} signal=${goodExit.signal} stderr=${goodExit.stderr}`,
  );
  assert.equal(
    goodExit.signal,
    null,
    `expected signal null, got ${goodExit.signal} stderr=${goodExit.stderr}`,
  );
  assert.equal(existsSync(goodDbPath), true);

  const reopen = initDb(goodDbPath);
  try {
    assert.deepEqual(reopen.listProjects(), []);
  } finally {
    reopen.close();
  }
});

test("F10: duplicate SIGTERM during graceful shutdown still drains cleanly, closes SQLite WAL, and persists writes", {
  timeout: 15_000,
}, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "erd-double-sigterm-"));
  const dbPath = join(root, "runtime", "erd.db");
  let inFlightSocket: Socket | null = null;
  let child: ReturnType<typeof spawn> | null = null;
  let exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }> | null = null;
  let onTestAbort: (() => void) | null = null;
  let cleanedUp = false;

  const cleanup = async () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (onTestAbort) {
      t.signal.removeEventListener("abort", onTestAbort);
      onTestAbort = null;
    }
    inFlightSocket?.destroy();
    inFlightSocket = null;
    if (
      child &&
      child.pid !== undefined &&
      child.exitCode === null &&
      child.signalCode === null
    ) {
      child.kill("SIGKILL");
      await exitPromise?.catch(() => {});
    }
    rmSync(root, { recursive: true, force: true });
  };
  t.after(cleanup);

  child = spawn(process.execPath, ["--import", "tsx", INDEX_TS_PATH], {
    cwd: SERVER_DIR,
    env: buildIsolatedServerEnv({
      DB_PATH: dbPath,
      LOG_LEVEL: "info",
    }),
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  let resolveListening!: (url: string) => void;
  let rejectListening!: (err: Error) => void;
  const listeningPromise = new Promise<string>((res, rej) => {
    resolveListening = res;
    rejectListening = rej;
  });
  listeningPromise.catch(() => {});

  let resolveShuttingDown!: () => void;
  let rejectShuttingDown!: (err: Error) => void;
  const shuttingDownPromise = new Promise<void>((res, rej) => {
    resolveShuttingDown = res;
    rejectShuttingDown = rej;
  });
  shuttingDownPromise.catch(() => {});

  let listeningSettled = false;
  let shuttingDownSettled = false;

  const failListening = (err: Error) => {
    if (listeningSettled) return;
    listeningSettled = true;
    rejectListening(err);
  };
  const failShuttingDown = (err: Error) => {
    if (shuttingDownSettled) return;
    shuttingDownSettled = true;
    rejectShuttingDown(err);
  };

  onTestAbort = () => {
    const err = new Error(`Test aborted before server lifecycle completed (stderr=${stderr})`);
    failListening(err);
    failShuttingDown(err);
  };
  if (t.signal.aborted) {
    onTestAbort();
  } else {
    t.signal.addEventListener("abort", onTestAbort, { once: true });
  }

  exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit, rejectExit) => {
    child!.once("error", (err) => {
      failListening(err);
      failShuttingDown(err);
      rejectExit(err);
    });
    child!.once("close", (code, signal) => {
      const earlyErr = new Error(`Server exited early (code=${code}, signal=${signal}): ${stderr}`);
      failListening(earlyErr);
      failShuttingDown(earlyErr);
      resolveExit({ code, signal });
    });
  });
  exitPromise.catch(() => {});

  child.stdout?.on("data", (chunk) => {
    stdout += String(chunk);
    if (!listeningSettled) {
      const match = stdout.match(/Server listening at (http:\/\/127\.0\.0\.1:\d+)/);
      if (match) {
        listeningSettled = true;
        resolveListening(match[1]!);
      }
    }
    if (!shuttingDownSettled && stdout.includes("shutting down gracefully")) {
      shuttingDownSettled = true;
      resolveShuttingDown();
    }
  });
  child.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });

  const baseUrl = await listeningPromise;
  const port = Number(new URL(baseUrl).port);

  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: baseUrl,
    },
    body: JSON.stringify({ password: "edit-password" }),
    signal: t.signal,
  });
  const loginBody = await loginRes.text();
  assert.equal(loginRes.status, 200, `login failed: ${loginBody}`);
  const setCookie = loginRes.headers.get("set-cookie");
  assert.ok(setCookie, "expected session cookie from login");
  const cookie = setCookie.split(";")[0]!;

  const expectedSchema = { version: 1, name: "shutdown-smoke", entities: [], relations: [] };
  const putRes = await fetch(`${baseUrl}/api/projects/shutdown-smoke`, {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      origin: baseUrl,
      cookie,
    },
    body: JSON.stringify({ schema: expectedSchema }),
    signal: t.signal,
  });
  const putBody = await putRes.text();
  assert.equal(putRes.status, 200, `PUT failed: ${putBody}`);

  // Hold an in-flight HTTP request open deterministically via Expect: 100-continue:
  // receiving "100 Continue" proves the child server accepted the request and is waiting for the body.
  inFlightSocket = await new Promise<Socket>((resolveSocket, rejectSocket) => {
    const sock = createConnection({ host: "127.0.0.1", port });
    let responseBuf = "";
    let settled = false;

    const cleanupListeners = () => {
      sock.removeListener("connect", onConnect);
      sock.removeListener("data", onData);
      sock.removeListener("error", onError);
      sock.removeListener("end", onEnd);
      sock.removeListener("close", onClose);
      t.signal.removeEventListener("abort", onAbort);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      sock.destroy();
      rejectSocket(err);
    };

    const onConnect = () => {
      const requestHead = [
        "POST /api/auth/login HTTP/1.1",
        `Host: 127.0.0.1:${port}`,
        `Origin: ${baseUrl}`,
        "Content-Type: application/json",
        "Content-Length: 100",
        "Expect: 100-continue",
        "",
        "",
      ].join("\r\n");
      sock.write(requestHead, (err) => {
        if (err) fail(err);
      });
    };

    const onData = (chunk: Buffer) => {
      responseBuf += chunk.toString("latin1");
      if (responseBuf.includes("100 Continue")) {
        if (settled) return;
        settled = true;
        cleanupListeners();
        resolveSocket(sock);
      }
    };

    const onError = (err: Error) => fail(err);
    const onEnd = () =>
      fail(new Error(`Socket ended before 100 Continue (received: ${JSON.stringify(responseBuf)})`));
    const onClose = () =>
      fail(new Error(`Socket closed before 100 Continue (received: ${JSON.stringify(responseBuf)})`));
    const onAbort = () => fail(new Error("Test aborted while waiting for 100 Continue"));

    if (t.signal.aborted) {
      onAbort();
      return;
    }

    sock.once("connect", onConnect);
    sock.on("data", onData);
    sock.once("error", onError);
    sock.once("end", onEnd);
    sock.once("close", onClose);
    t.signal.addEventListener("abort", onAbort, { once: true });
  });
  inFlightSocket.on("error", () => {
    // Expected when the server closes the connection during shutdown.
  });

  child.kill("SIGTERM");
  await shuttingDownPromise;

  assert.equal(
    child.exitCode,
    null,
    `server exited before duplicate SIGTERM could be delivered (exitCode=${child.exitCode}, stderr=${stderr})`,
  );
  assert.equal(
    child.signalCode,
    null,
    `server terminated by signal before duplicate SIGTERM (signalCode=${child.signalCode}, stderr=${stderr})`,
  );
  assert.equal(child.kill("SIGTERM"), true, "expected second SIGTERM to be delivered to running child");

  // Wait briefly so an unhandled second SIGTERM would terminate the process mid-drain.
  let dwellTimer: ReturnType<typeof setTimeout> | undefined;
  const dwell = new Promise<"dwell">((resolveDwell) => {
    dwellTimer = setTimeout(() => resolveDwell("dwell"), 50);
    dwellTimer.unref();
  });
  try {
    await Promise.race([
      dwell,
      waitWithAbort(exitPromise, t.signal, "second SIGTERM dwell"),
    ]);
  } finally {
    if (dwellTimer !== undefined) clearTimeout(dwellTimer);
  }

  assert.equal(
    child.exitCode,
    null,
    `server exited prematurely after duplicate SIGTERM (exitCode=${child.exitCode}, signalCode=${child.signalCode}, stderr=${stderr})`,
  );
  assert.equal(
    child.signalCode,
    null,
    `server was terminated by duplicate SIGTERM mid-drain (signalCode=${child.signalCode}, stderr=${stderr})`,
  );

  // Release the in-flight connection so app.close() completes gracefully.
  inFlightSocket.destroy();
  inFlightSocket = null;

  const exit = await waitWithAbort(exitPromise, t.signal, "graceful exit");
  assert.equal(exit.code, 0, `expected exit code 0, got code=${exit.code} signal=${exit.signal} stderr=${stderr}`);
  assert.equal(exit.signal, null, `expected signal null, got ${exit.signal}`);
  assert.equal(existsSync(dbPath), true, "expected SQLite database file to exist");
  assert.equal(existsSync(`${dbPath}-wal`), false, "expected SQLite -wal file to be checkpointed and removed");
  assert.equal(existsSync(`${dbPath}-shm`), false, "expected SQLite -shm file to be removed");

  const reopen = initDb(dbPath);
  try {
    const saved = reopen.getProject("shutdown-smoke");
    assert.ok(saved, "expected shutdown-smoke project to persist across graceful shutdown");
    assert.deepEqual(JSON.parse(saved.schemaJson), expectedSchema);
  } finally {
    reopen.close();
  }
});

test("SRV-BUG-04: transient SQLite lock retries to 200, sustained SQLITE_BUSY returns sanitized 503 with Retry-After, and default 400/413/414/415/429 handling stays intact", {
  timeout: 15_000,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "erd-busy-http-"));
  const dbPath = join(root, "busy.db");
  const lockState: { child: ReturnType<typeof spawn> | null } = { child: null };

  const spawnExclusiveLock = async (holdMs: number): Promise<void> => {
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import Database from "better-sqlite3";
const db = new Database(process.env.LOCK_DB_PATH);
db.exec("BEGIN EXCLUSIVE");
process.send({ locked: true });
setTimeout(() => {
  try { db.exec("ROLLBACK"); } finally { db.close(); }
}, Number(process.env.HOLD_MS));
`,
      ],
      {
        cwd: SERVER_DIR,
        env: { ...process.env, LOCK_DB_PATH: dbPath, HOLD_MS: String(holdMs) },
        stdio: ["ignore", "ignore", "pipe", "ipc"],
      },
    );
    lockState.child = child;
    await new Promise<void>((resolveLock, rejectLock) => {
      let stderr = "";
      child.stderr?.on("data", (chunk) => { stderr += String(chunk); });
      child.once("message", (msg: { locked?: boolean }) => {
        if (msg?.locked) resolveLock();
      });
      child.once("error", rejectLock);
      child.once("exit", (code) => {
        rejectLock(new Error(`lock helper exited early (code=${code}): ${stderr}`));
      });
    });
  };

  const waitLockChildDone = async (): Promise<void> => {
    if (!lockState.child) return;
    const child = lockState.child;
    lockState.child = null;
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolveExit) => {
        child.once("close", () => resolveExit());
      });
    }
  };

  try {
    // 1. Transient cross-process exclusive lock (120ms < default 5000ms busy_timeout) retries cleanly and returns 200
    const transientServer = await createServerApp({
      dbPath,
      editPassword: "edit-password",
      logger: false,
    });
    let cookie = "";
    try {
      await transientServer.app.ready();
      const login = await transientServer.app.inject({
        method: "POST",
        url: "/api/auth/login",
        headers: { host: "localhost:3001", origin: "http://localhost:3001" },
        payload: { password: "edit-password" },
      });
      assert.equal(login.statusCode, 200);
      cookie = String(login.headers["set-cookie"]).split(";")[0]!;

      await spawnExclusiveLock(120);
      const retryPut = await transientServer.app.inject({
        method: "PUT",
        url: "/api/projects/transient-ok",
        headers: { host: "localhost:3001", origin: "http://localhost:3001", cookie },
        payload: { schema: { version: 1, name: "transient-ok", entities: [] } },
      });
      assert.equal(retryPut.statusCode, 200);
      await waitLockChildDone();
    } finally {
      try {
        await transientServer.app.close();
      } finally {
        transientServer.db.close();
      }
    }

    // 2. Sustained lock (> 50ms dbBusyTimeoutMs) returns sanitized 503 + Retry-After + security headers
    const busyServer = await createServerApp({
      dbPath,
      dbBusyTimeoutMs: 50,
      editPassword: "edit-password",
      githubOAuthClientId: "cid",
      githubOAuthClientSecret: "csec",
      oauthRateLimitPoints: 1,
      oauthRateLimitDurationSeconds: 60,
      logger: false,
    });
    try {
      await busyServer.app.ready();
      const holder = new Database(dbPath);
      try {
        holder.exec("BEGIN EXCLUSIVE");
        const started = Date.now();
        const busyRes = await busyServer.app.inject({
          method: "PUT",
          url: "/api/projects/sustained-busy",
          headers: { host: "localhost:3001", origin: "http://localhost:3001", cookie },
          payload: { schema: { version: 1, name: "sustained-busy", entities: [] } },
        });
        const elapsed = Date.now() - started;
        assert.equal(busyRes.statusCode, 503);
        assert.ok(elapsed < 1_500, `expected 50ms timeout to return promptly, took ${elapsed}ms`);
        assert.equal(busyRes.headers["retry-after"], "1");
        assert.equal(busyRes.headers["cache-control"], "no-store");
        assert.equal(busyRes.headers["x-content-type-options"], "nosniff");
        assert.deepEqual(busyRes.json(), {
          ok: false,
          error: "database temporarily busy; please retry",
        });
        assert.equal(busyRes.body.includes("SQLITE_BUSY"), false);
        assert.equal(busyRes.body.includes("database is locked"), false);
      } finally {
        try {
          if (holder.inTransaction) holder.exec("ROLLBACK");
        } finally {
          holder.close();
        }
      }

      // 3. Verify non-SQLite Fastify errors (400 malformed JSON, 413 bodyLimit, 414 param > 256, 415 media type, 429 rateLimit) remain intact
      const badJson = await busyServer.app.inject({
        method: "POST",
        url: "/api/auth/login",
        headers: {
          host: "localhost:3001",
          origin: "http://localhost:3001",
          "content-type": "application/json",
        },
        payload: "{not-json",
      });
      assert.equal(badJson.statusCode, 400);
      assert.equal(badJson.headers["cache-control"], "no-store");
      assert.equal(badJson.headers["x-content-type-options"], "nosniff");

      const tooLargeBody = await busyServer.app.inject({
        method: "POST",
        url: "/api/auth/login",
        headers: {
          host: "localhost:3001",
          origin: "http://localhost:3001",
          "content-type": "application/json",
        },
        payload: `{"password":"${"x".repeat(8 * 1024 * 1024 + 1024)}"}`,
      });
      assert.equal(tooLargeBody.statusCode, 413);
      assert.equal(tooLargeBody.headers["cache-control"], "no-store");
      assert.equal(tooLargeBody.headers["x-content-type-options"], "nosniff");

      const paramTooLong = await busyServer.app.inject({
        method: "GET",
        url: `/api/projects/${"a".repeat(257)}`,
        headers: { cookie },
      });
      assert.equal(paramTooLong.statusCode, 414);
      assert.equal(paramTooLong.headers["cache-control"], "no-store");
      assert.equal(paramTooLong.headers["x-content-type-options"], "nosniff");

      const loginOver4k = await busyServer.app.inject({
        method: "POST",
        url: "/api/auth/login",
        headers: {
          host: "localhost:3001",
          origin: "http://localhost:3001",
          "content-type": "application/json",
        },
        payload: `{"password":"${"x".repeat(5 * 1024)}"}`,
      });
      assert.equal(loginOver4k.statusCode, 413);
      assert.equal(loginOver4k.headers["cache-control"], "no-store");
      assert.equal(loginOver4k.headers["x-content-type-options"], "nosniff");

      const unsupportedMedia = await busyServer.app.inject({
        method: "POST",
        url: "/api/auth/login",
        headers: {
          host: "localhost:3001",
          origin: "http://localhost:3001",
          "content-type": "application/xml",
        },
        payload: "<login/>",
      });
      assert.equal(unsupportedMedia.statusCode, 415);
      assert.equal(unsupportedMedia.headers["cache-control"], "no-store");
      assert.equal(unsupportedMedia.headers["x-content-type-options"], "nosniff");

      const rl1 = await busyServer.app.inject({ method: "GET", url: "/api/auth/oauth/github/start" });
      assert.equal(rl1.statusCode, 302);
      const rl2 = await busyServer.app.inject({ method: "GET", url: "/api/auth/oauth/github/start" });
      assert.equal(rl2.statusCode, 429);
      assert.equal(rl2.headers["cache-control"], "no-store");
      assert.equal(rl2.headers["x-content-type-options"], "nosniff");
    } finally {
      try {
        await busyServer.app.close();
      } finally {
        busyServer.db.close();
      }
    }
  } finally {
    const child = lockState.child;
    if (child && child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("SRV-R2-BUG-02 / REV2-01: registerApiErrorHandler logs every error path (503, 500, 400, 413, 415, 429 Error & plain-object) exactly once", async () => {
  const records: Array<Record<string, unknown>> = [];
  const logStream = new Writable({
    write(chunk, _encoding, callback) {
      for (const line of String(chunk).split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        records.push(JSON.parse(trimmed) as Record<string, unknown>);
      }
      callback();
    },
  });

  const app = Fastify({
    logger: { level: "info", stream: logStream },
    bodyLimit: 128,
  });

  await app.register(
    async (instance) => {
      registerApiSecurityHeaders(instance);
      registerApiErrorHandler(instance);

      instance.get("/busy", async () => {
        const err = Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
        throw err;
      });
      instance.get("/boom", async () => {
        throw new Error("unexpected-500-boom");
      });
      instance.post("/echo", async (req) => ({ ok: true, body: req.body }));

      await instance.register(async (oauthScope) => {
        await oauthScope.register(rateLimit, {
          max: 1,
          timeWindow: "1 minute",
        });
        oauthScope.get("/rl-error", async () => ({ ok: true }));
      });

      await instance.register(async (aiScope) => {
        await aiScope.register(rateLimit, {
          max: 1,
          timeWindow: "1 minute",
          errorResponseBuilder: (_req, context) => ({
            statusCode: 429,
            error: `Too many AI requests; retry after ${context.after}`,
          }),
        });
        aiScope.get("/rl-plain", async () => ({ ok: true }));
      });
    },
    { prefix: "/api" },
  );

  const countErrorLogs = (startIndex: number): Array<Record<string, unknown>> =>
    records.slice(startIndex).filter((r) => r.err !== undefined);

  try {
    await app.ready();

    // 1. 503 SQLITE_BUSY
    let mark = records.length;
    const busyRes = await app.inject({ method: "GET", url: "/api/busy" });
    assert.equal(busyRes.statusCode, 503);
    assert.equal(busyRes.headers["retry-after"], "1");
    assert.equal(busyRes.headers["cache-control"], "no-store");
    assert.equal(busyRes.headers["x-content-type-options"], "nosniff");
    assert.equal(countErrorLogs(mark).length, 1, "503 SQLITE_BUSY must log err exactly once");

    // 2. 500 thrown Error
    mark = records.length;
    const boomRes = await app.inject({ method: "GET", url: "/api/boom" });
    assert.equal(boomRes.statusCode, 500);
    assert.equal(boomRes.headers["cache-control"], "no-store");
    assert.equal(boomRes.headers["x-content-type-options"], "nosniff");
    const boomLogs = countErrorLogs(mark);
    assert.equal(boomLogs.length, 1, "500 Error must log err exactly once");
    assert.equal(boomLogs[0]!.level, 50);

    // 3. 400 malformed JSON
    mark = records.length;
    const badJsonRes = await app.inject({
      method: "POST",
      url: "/api/echo",
      headers: { "content-type": "application/json" },
      payload: "{bad",
    });
    assert.equal(badJsonRes.statusCode, 400);
    assert.equal(badJsonRes.headers["cache-control"], "no-store");
    assert.equal(badJsonRes.headers["x-content-type-options"], "nosniff");
    assert.equal(countErrorLogs(mark).length, 1, "400 malformed JSON must log err exactly once");

    // 4. 413 bodyLimit
    mark = records.length;
    const largeRes = await app.inject({
      method: "POST",
      url: "/api/echo",
      headers: { "content-type": "application/json" },
      payload: JSON.stringify({ data: "x".repeat(512) }),
    });
    assert.equal(largeRes.statusCode, 413);
    assert.equal(largeRes.headers["cache-control"], "no-store");
    assert.equal(largeRes.headers["x-content-type-options"], "nosniff");
    assert.equal(countErrorLogs(mark).length, 1, "413 bodyLimit must log err exactly once");

    // 5. 415 unsupported media type
    mark = records.length;
    const xmlRes = await app.inject({
      method: "POST",
      url: "/api/echo",
      headers: { "content-type": "application/xml" },
      payload: "<x/>",
    });
    assert.equal(xmlRes.statusCode, 415);
    assert.equal(xmlRes.headers["cache-control"], "no-store");
    assert.equal(xmlRes.headers["x-content-type-options"], "nosniff");
    assert.equal(countErrorLogs(mark).length, 1, "415 unsupported media must log err exactly once");

    // 6. 429 @fastify/rate-limit default Error path
    const rlErr1 = await app.inject({ method: "GET", url: "/api/rl-error" });
    assert.equal(rlErr1.statusCode, 200);
    mark = records.length;
    const rlErr2 = await app.inject({ method: "GET", url: "/api/rl-error" });
    assert.equal(rlErr2.statusCode, 429);
    assert.equal(rlErr2.headers["cache-control"], "no-store");
    assert.equal(rlErr2.headers["x-content-type-options"], "nosniff");
    assert.equal(countErrorLogs(mark).length, 1, "429 default rate-limit Error must log err exactly once");

    // 7. 429 @fastify/rate-limit plain-object errorResponseBuilder path
    const rlPlain1 = await app.inject({ method: "GET", url: "/api/rl-plain" });
    assert.equal(rlPlain1.statusCode, 200);
    mark = records.length;
    const rlPlain2 = await app.inject({ method: "GET", url: "/api/rl-plain" });
    assert.equal(rlPlain2.statusCode, 429);
    assert.ok(rlPlain2.headers["retry-after"], "expected Retry-After on plain-object 429");
    assert.equal(rlPlain2.headers["cache-control"], "no-store");
    assert.equal(rlPlain2.headers["x-content-type-options"], "nosniff");
    assert.equal(rlPlain2.json().statusCode, 429);
    assert.equal(countErrorLogs(mark).length, 1, "429 plain-object errorResponseBuilder must log err exactly once");
  } finally {
    await app.close();
  }
});
