import { scryptSync } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { isIP } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Fastify, { type FastifyInstance, type FastifyReply } from "fastify";
import { initDb, type DB, type EditorRole } from "./db.js";
import { registerAuth } from "./auth.js";
import { registerProjectRoutes } from "./routes/projects.js";
import { registerPresenceRoutes } from "./routes/presence.js";
import { registerAIRoutes } from "./routes/ai.js";
import { registerOAuthRoutes } from "./routes/oauth.js";
import {
  assertCodexLocalHost,
  createCodexCompletion,
  parseAIProvider,
  type AIProvider,
  type CodexCompletion,
} from "./codex-provider.js";
import { serializeRequestForLog } from "./logging.js";

export function validateAppBaseUrl(
  rawUrl: string | undefined,
  options: { nodeEnv?: string } = {},
): string | undefined {
  const isProd = options.nodeEnv === "production";
  if (!rawUrl) {
    if (isProd) {
      throw new Error("APP_BASE_URL with https:// is required in production");
    }
    return undefined;
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("APP_BASE_URL must be a valid URL");
  }

  if (parsed.username || parsed.password) {
    throw new Error("APP_BASE_URL must not contain credentials");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("APP_BASE_URL must use http:// or https://");
  }
  if (isProd && parsed.protocol !== "https:") {
    throw new Error("APP_BASE_URL with https:// is required in production");
  }
  if (parsed.search || parsed.hash) {
    throw new Error("APP_BASE_URL must not include query string or fragment");
  }

  const basePath = parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${basePath}`;
}

/**
 * An optional setting. A blank one, as in "HOST=", counts as not set: Node would
 * listen on every interface, and SQLite would use a temporary database. Older
 * copies of .env.example had LITELLM_* placeholders that were not commented out,
 * so one that is still there counts as not set too. A value from a secret file
 * often ends in a line break.
 */
export function readOptionalSetting(raw: string | undefined): string | undefined {
  const value = raw?.trim();
  return value && value !== PASSWORD_PLACEHOLDER ? value : undefined;
}

/**
 * fetch() refuses these only when a request is made, and its message then
 * repeats the value, so they are checked before the server starts.
 */
export function validateLitellmSettings(baseUrl: string | undefined, apiKey: string | undefined): void {
  if (baseUrl) {
    let parsed: URL;
    try {
      parsed = new URL(baseUrl);
    } catch {
      throw new Error("LITELLM_BASE_URL must be a valid URL");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("LITELLM_BASE_URL must use http:// or https://");
    }
    if (parsed.username || parsed.password) {
      throw new Error("LITELLM_BASE_URL must not contain credentials. Use LITELLM_API_KEY.");
    }
  }
  if (apiKey && !/^[\t\x20-\x7e\x80-\xff]+$/.test(apiKey)) {
    throw new Error("LITELLM_API_KEY must not contain line breaks or other characters that a header cannot hold");
  }
}

const TRUSTED_PROXY_NAMES = new Set(["loopback", "linklocal", "uniquelocal"]);

/**
 * The proxies whose X-Forwarded-* headers are believed. "true" and /0 are
 * refused: any client could then choose the address it is rate limited by.
 */
export function parseTrustProxy(raw: string | undefined): string | false | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  if (value.toLowerCase() === "false") return false;
  const proxies = value.split(",").map((part) => part.trim());
  for (const proxy of proxies) {
    if (TRUSTED_PROXY_NAMES.has(proxy)) continue;
    const [address = "", prefix, ...rest] = proxy.split("/");
    const family = isIP(address);
    const validPrefix = prefix === undefined ||
      (/^\d{1,3}$/.test(prefix) && Number(prefix) >= 1 && Number(prefix) <= (family === 4 ? 32 : 128));
    if (family === 0 || !validPrefix || rest.length > 0) {
      throw new Error(
        "TRUST_PROXY must be false or a comma-separated list of proxy addresses, ranges with a prefix length, loopback, linklocal or uniquelocal",
      );
    }
  }
  return proxies.join(",");
}

/** The parts of a TRUST_PROXY that stand for whole networks, not for one address or this machine. */
export function findTrustedNetworks(trustProxy: string | false | undefined): string[] {
  if (!trustProxy) return [];
  return trustProxy.split(",").filter((proxy) => {
    const [address = "", prefix] = proxy.split("/");
    if (isIP(address) === 0) return proxy !== "loopback";
    if (prefix === undefined || (address.startsWith("127.") && Number(prefix) >= 8)) return false;
    return Number(prefix) < (isIP(address) === 4 ? 32 : 128);
  });
}

/** Whether other users can read a file, as far as its own permissions and those of its folder tell. */
function isReadableByOthers(path: string): boolean {
  if (process.platform === "win32") return false;
  const file = statSync(path, { throwIfNoEntry: false });
  if (!file?.isFile() || (file.mode & 0o004) === 0) return false;
  return (statSync(dirname(realpathSync(path))).mode & 0o001) !== 0;
}

export function hashPasswordFingerprint(role: EditorRole, password: string): string {
  return scryptSync(Buffer.from(password, "utf8"), `erd-editor-password-v1:${role}`, 32).toString("hex");
}

/** What .env.example has in place of a password. It is public, so it must not work as one. */
const PASSWORD_PLACEHOLDER = "[SET_LOCALLY]";

export function findPlaceholderPassword(env: Record<string, string | undefined>): string | undefined {
  return ["EDIT_PASSWORD", "ADMIN_PASSWORD"].find((name) => env[name]?.trim() === PASSWORD_PLACEHOLDER);
}

/** better-sqlite3 is built for Node-API 10. Without it the process ends in a segmentation fault. */
export function describeUnsupportedNode(versions: { node: string; napi?: string }): string | undefined {
  return Number(versions.napi) >= 10
    ? undefined
    : `Node.js ${versions.node} is not supported. Use Node.js 22.14 or newer, or 24.`;
}

export function parseOptionalPositiveIntEnv(name: string, raw: string | undefined): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`${name} must be a positive integer`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

export function registerApiSecurityHeaders(app: FastifyInstance): void {
  app.addHook("onSend", async (_req, reply, payload) => {
    reply.header("Cache-Control", "no-store");
    reply.header("X-Content-Type-Options", "nosniff");
    return payload;
  });
  app.setNotFoundHandler((req, reply) =>
    reply.code(404).send({
      message: `Route ${req.method}:${req.url} not found`,
      error: "Not Found",
      statusCode: 404,
    }),
  );
}

function isSqliteBusyError(err: unknown): boolean {
  if (err === null || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  return (
    typeof code === "string" &&
    (code === "SQLITE_BUSY" ||
      code.startsWith("SQLITE_BUSY_") ||
      code === "SQLITE_LOCKED" ||
      code.startsWith("SQLITE_LOCKED_"))
  );
}

export function registerApiErrorHandler(app: FastifyInstance): void {
  const defaultHandler = app.errorHandler;
  app.setErrorHandler((err, req, reply) => {
    if (isSqliteBusyError(err)) {
      req.log.error({ err }, "database temporarily busy");
      reply.header("Retry-After", "1");
      return reply.code(503).send({
        ok: false,
        error: "database temporarily busy; please retry",
      });
    }
    if (err instanceof Error) {
      throw err;
    }
    return defaultHandler(err, req, reply);
  });
}

const DEFAULT_BODY_LIMIT = 64 * 1024;
/** For receiving a whole request. Long enough for the largest project over a slow line. */
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;

export interface ServerAppOptions {
  db?: DB;
  dbPath?: string;
  dbBusyTimeoutMs?: number;
  editPassword: string;
  adminPassword?: string;
  aiProvider?: AIProvider;
  codexModel?: string;
  codexComplete?: CodexCompletion;
  litellmBaseUrl?: string;
  litellmApiKey?: string;
  litellmModel?: string;
  githubOAuthClientId?: string;
  githubOAuthClientSecret?: string;
  appBaseUrl?: string;
  cookieSecure?: boolean;
  projectReadAccess?: "private" | "public";
  editorSessionTtlMs?: number;
  aiUpstreamTimeoutMs?: number;
  aiRateLimitMax?: number;
  aiRateLimitWindowMs?: number;
  aiMaxConcurrentRequests?: number;
  aiMaxTokens?: number;
  oauthRateLimitPoints?: number;
  oauthRateLimitDurationSeconds?: number;
  logLevel?: string;
  logger?: boolean;
  trustProxy?: boolean | string;
  requestTimeoutMs?: number;
}

export async function createServerApp(opts: ServerAppOptions): Promise<{
  app: FastifyInstance;
  db: DB;
  aiShutdownController: AbortController;
}> {
  const aiProvider = opts.aiProvider ?? "litellm";
  const db = opts.db ?? initDb(opts.dbPath ?? "./erd.db", {
    passwordFingerprints: {
      editor: hashPasswordFingerprint("editor", opts.editPassword),
      admin: opts.adminPassword ? hashPasswordFingerprint("admin", opts.adminPassword) : null,
    },
    busyTimeoutMs: opts.dbBusyTimeoutMs,
  });
  const aiShutdownController = new AbortController();
  const codexComplete = opts.codexComplete ?? (
    aiProvider === "codex"
      ? createCodexCompletion({ model: opts.codexModel })
      : undefined
  );

  const app = Fastify({
    logger: opts.logger === false
      ? false
      : {
          level: opts.logLevel ?? "info",
          serializers: { req: serializeRequestForLog },
        },
    // Routes that need more ask for it. See PUT /projects/:name and the AI route.
    bodyLimit: DEFAULT_BODY_LIMIT,
    requestTimeout: opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    routerOptions: { maxParamLength: 256 },
    frameworkErrors: (error, req, reply: FastifyReply) => {
      const rawUrl = req.raw.url ?? req.url ?? "";
      if (rawUrl === "/api" || rawUrl.startsWith("/api/") || rawUrl.startsWith("/api?")) {
        reply.header("Cache-Control", "no-store");
        reply.header("X-Content-Type-Options", "nosniff");
      }
      const statusCode = error.statusCode ?? 500;
      const errorLabel =
        statusCode === 414
          ? "URI Too Long"
          : statusCode === 400
            ? "Bad Request"
            : "Internal Server Error";
      reply.code(statusCode).send({
        error: errorLabel,
        code: error.code,
        message: error.message,
        statusCode,
      });
    },
    // nginx 가 loopback 으로 forward 하므로 기본값은 loopback 발 X-Forwarded-For 만 신뢰한다.
    // proxy 가 다른 주소(컨테이너, 다른 서버)에 있으면 TRUST_PROXY 로 지정한다.
    // 그래야 auth.ts 의 rate limiter 가 실제 client IP 로 카운트한다.
    trustProxy: opts.trustProxy ?? "loopback",
  });

  // A proxy such as nginx asks to close the connection after every answer. When a
  // request is refused before its body has arrived, closing at once makes the proxy
  // report 502 instead of that answer. So Node first throws the rest of the body
  // away, and then the connection is closed.
  app.addHook("onSend", async ({ raw }, reply) => {
    // A request without a body can also count as incomplete when the answer is quick.
    const hasBody = raw.headers["transfer-encoding"] !== undefined || Number(raw.headers["content-length"]) > 0;
    if (!hasBody || raw.complete) return;
    // Fastify asks to close it at once when a body is over the limit.
    reply.removeHeader("connection");
    if (reply.raw.shouldKeepAlive) return;
    reply.raw.shouldKeepAlive = true;
    const { socket } = raw;
    reply.raw.once("finish", () => {
      if (raw.complete) socket.end();
      else raw.once("end", () => socket.end());
    });
  });

  app.get("/healthz", async () => ({ ok: true }));

  await app.register(
    async (instance) => {
      registerApiSecurityHeaders(instance);
      registerApiErrorHandler(instance);
      registerAuth(instance, {
        editPassword: opts.editPassword,
        adminPassword: opts.adminPassword,
        authStore: db,
        editorSessionStore: db,
        editorSessionTtlMs: opts.editorSessionTtlMs,
        secureCookie: opts.cookieSecure,
        appBaseUrl: opts.appBaseUrl,
      });
      registerOAuthRoutes(instance, {
        authStore: db,
        githubClientId: opts.githubOAuthClientId,
        githubClientSecret: opts.githubOAuthClientSecret,
        appBaseUrl: opts.appBaseUrl,
        secureCookie: opts.cookieSecure,
        editorSessionStore: db,
        oauthRateLimitPoints: opts.oauthRateLimitPoints,
        oauthRateLimitDurationSeconds: opts.oauthRateLimitDurationSeconds,
      });
      registerProjectRoutes(instance, {
        db,
        readAccess: opts.projectReadAccess ?? "private",
        appBaseUrl: opts.appBaseUrl,
      });
      registerPresenceRoutes(instance, {
        projectExists: (name) => db.hasProject(name),
        readAccess: opts.projectReadAccess ?? "private",
        appBaseUrl: opts.appBaseUrl,
      });
      registerAIRoutes(instance, {
        aiProvider,
        codexComplete,
        litellmBaseUrl: opts.litellmBaseUrl,
        litellmApiKey: opts.litellmApiKey,
        litellmModel: opts.litellmModel,
        appBaseUrl: opts.appBaseUrl,
        shutdownSignal: aiShutdownController.signal,
        upstreamTimeoutMs: opts.aiUpstreamTimeoutMs,
        rateLimitMax: opts.aiRateLimitMax,
        rateLimitWindowMs: opts.aiRateLimitWindowMs,
        maxConcurrentRequests: opts.aiMaxConcurrentRequests,
        maxTokens: opts.aiMaxTokens,
      });
    },
    { prefix: "/api" },
  );

  return { app, db, aiShutdownController };
}

function isMainEntrypoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(entry) === fileURLToPath(import.meta.url);
  }
}

async function startServerFromEnv(): Promise<void> {
  const unsupportedNode = describeUnsupportedNode(process.versions);
  if (unsupportedNode) {
    console.error(unsupportedNode);
    process.exit(1);
  }

  await import("dotenv/config");

  // Projects and session hashes are for this account only. A database that is
  // already there keeps its permissions, and so do the files SQLite puts next to it.
  process.umask(0o077);

  const NODE_ENV = readOptionalSetting(process.env.NODE_ENV)?.toLowerCase();
  const PORT = Number(readOptionalSetting(process.env.PORT) ?? 3001);
  const HOST = readOptionalSetting(process.env.HOST) ?? "127.0.0.1";
  const DB_PATH = readOptionalSetting(process.env.DB_PATH) ?? "./erd.db";
  // Spaces around a password belong to it, but one of only spaces was left blank.
  const EDIT_PASSWORD = process.env.EDIT_PASSWORD?.trim() ? process.env.EDIT_PASSWORD : "";
  const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD?.trim() ? process.env.ADMIN_PASSWORD : undefined;
  const AI_PROVIDER = parseAIProvider(process.env.AI_PROVIDER);
  const CODEX_MODEL = process.env.CODEX_MODEL || undefined;
  const LITELLM_BASE_URL = readOptionalSetting(process.env.LITELLM_BASE_URL);
  const LITELLM_API_KEY = readOptionalSetting(process.env.LITELLM_API_KEY);
  const LITELLM_MODEL = readOptionalSetting(process.env.LITELLM_MODEL);
  const GITHUB_OAUTH_CLIENT_ID = process.env.GITHUB_OAUTH_CLIENT_ID;
  const GITHUB_OAUTH_CLIENT_SECRET = process.env.GITHUB_OAUTH_CLIENT_SECRET;
  const COOKIE_SECURE = process.env.COOKIE_SECURE === "1" || process.env.COOKIE_SECURE === "true";
  const PROJECT_READ_ACCESS = process.env.PROJECT_READ_ACCESS === "public" ? "public" : "private";
  const EDITOR_SESSION_TTL_HOURS = Number(readOptionalSetting(process.env.EDITOR_SESSION_TTL_HOURS) ?? 8);
  const EDITOR_SESSION_TTL_MS = EDITOR_SESSION_TTL_HOURS * 60 * 60 * 1000;

  assertCodexLocalHost(AI_PROVIDER, HOST);

  if (!EDIT_PASSWORD) {
    console.error("EDIT_PASSWORD env var is required");
    process.exit(1);
  }

  const placeholder = findPlaceholderPassword(process.env);
  if (placeholder) {
    console.error(`${placeholder} is still the placeholder from .env.example. Set a password of your own, or remove an ADMIN_PASSWORD you do not need.`);
    process.exit(1);
  }

  if (!Number.isFinite(EDITOR_SESSION_TTL_HOURS) || EDITOR_SESSION_TTL_HOURS <= 0 || EDITOR_SESSION_TTL_HOURS > 168) {
    console.error("EDITOR_SESSION_TTL_HOURS must be a number between 0 and 168");
    process.exit(1);
  }

  if (ADMIN_PASSWORD && ADMIN_PASSWORD === EDIT_PASSWORD) {
    console.error("ADMIN_PASSWORD must differ from EDIT_PASSWORD (separating editor vs admin grants no value otherwise)");
    process.exit(1);
  }

  if (AI_PROVIDER === "codex" && !ADMIN_PASSWORD) {
    console.error("ADMIN_PASSWORD is required when AI_PROVIDER=codex");
    process.exit(1);
  }

  if (!ADMIN_PASSWORD) {
    console.warn("ADMIN_PASSWORD not set — AI inference requires an enabled OAuth AI access grant.");
  }

  if (DB_PATH === ":memory:") {
    console.warn("DB_PATH=:memory: keeps projects in memory only. All of them are gone when the server stops.");
  } else if (isReadableByOthers(DB_PATH)) {
    console.warn(`Every user of this machine may be able to read the database ${DB_PATH}. To stop that, run chmod 600 on it and on the -wal and -shm files next to it.`);
  }

  let appBaseUrl: string | undefined;
  try {
    appBaseUrl = validateAppBaseUrl(process.env.APP_BASE_URL, { nodeEnv: NODE_ENV });
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }

  if (NODE_ENV === "production") {
    if (!COOKIE_SECURE) {
      console.error("COOKIE_SECURE=true is required in production");
      process.exit(1);
    }
    if ((GITHUB_OAUTH_CLIENT_ID || GITHUB_OAUTH_CLIENT_SECRET) && (!GITHUB_OAUTH_CLIENT_ID || !GITHUB_OAUTH_CLIENT_SECRET)) {
      console.error("Both GITHUB_OAUTH_CLIENT_ID and GITHUB_OAUTH_CLIENT_SECRET are required when OAuth is enabled");
      process.exit(1);
    }
  }

  let aiRateLimitMax: number | undefined;
  let aiRateLimitWindowMs: number | undefined;
  let aiMaxConcurrentRequests: number | undefined;
  let aiMaxTokens: number | undefined;
  let trustProxy: string | false | undefined;
  try {
    trustProxy = parseTrustProxy(process.env.TRUST_PROXY);
    if (AI_PROVIDER === "litellm") validateLitellmSettings(LITELLM_BASE_URL, LITELLM_API_KEY);
    aiRateLimitMax = parseOptionalPositiveIntEnv("AI_RATE_LIMIT_MAX", process.env.AI_RATE_LIMIT_MAX);
    aiRateLimitWindowMs = parseOptionalPositiveIntEnv("AI_RATE_LIMIT_WINDOW_MS", process.env.AI_RATE_LIMIT_WINDOW_MS);
    aiMaxConcurrentRequests = parseOptionalPositiveIntEnv("AI_MAX_CONCURRENT_REQUESTS", process.env.AI_MAX_CONCURRENT_REQUESTS);
    aiMaxTokens = parseOptionalPositiveIntEnv("AI_MAX_TOKENS", process.env.AI_MAX_TOKENS);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }

  const trustedNetworks = findTrustedNetworks(trustProxy);
  if (trustedNetworks.length > 0) {
    console.warn(`TRUST_PROXY names whole networks (${trustedNetworks.join(", ")}). Any machine in them can pretend to be another address and so avoid the login limit. Name only the address of the proxy if you can.`);
  }

  const { app, db, aiShutdownController } = await createServerApp({
    dbPath: DB_PATH,
    editPassword: EDIT_PASSWORD,
    adminPassword: ADMIN_PASSWORD,
    aiProvider: AI_PROVIDER,
    codexModel: CODEX_MODEL,
    litellmBaseUrl: LITELLM_BASE_URL,
    litellmApiKey: LITELLM_API_KEY,
    litellmModel: LITELLM_MODEL,
    githubOAuthClientId: GITHUB_OAUTH_CLIENT_ID,
    githubOAuthClientSecret: GITHUB_OAUTH_CLIENT_SECRET,
    appBaseUrl,
    // Requests that change something must come from appBaseUrl, so with https a
    // browser has no use for cookies that also work without it.
    cookieSecure: COOKIE_SECURE || appBaseUrl?.startsWith("https:"),
    projectReadAccess: PROJECT_READ_ACCESS,
    editorSessionTtlMs: EDITOR_SESSION_TTL_MS,
    aiRateLimitMax,
    aiRateLimitWindowMs,
    aiMaxConcurrentRequests,
    aiMaxTokens,
    logLevel: readOptionalSetting(process.env.LOG_LEVEL) ?? "info",
    trustProxy,
  });

  // systemd(SIGTERM)/로컬 Ctrl+C(SIGINT) 시 in-flight 요청을 마무리하고 종료한다.
  // AI passthrough 가 최대 110s 점유 가능하므로, hung 요청이 종료를 systemd grace 너머로
  // 끌지 않도록 강제 종료 타이머와 race 한다.
  const SHUTDOWN_GRACE_MS = 10_000;
  let shuttingDown = false;
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => {
      if (shuttingDown) return;
      shuttingDown = true;
      app.log.info({ signal }, "shutting down gracefully");
      aiShutdownController.abort();
      const forceExitTimer = setTimeout(() => {
        app.log.error("graceful shutdown timed out — forcing exit");
        try {
          db.close();
        } catch (closeErr) {
          app.log.error(closeErr, "failed to close database during forced shutdown");
        }
        process.exit(1);
      }, SHUTDOWN_GRACE_MS);
      forceExitTimer.unref();

      void (async () => {
        let exitCode = 0;
        try {
          await app.close();
        } catch (err) {
          app.log.error(err);
          exitCode = 1;
        } finally {
          clearTimeout(forceExitTimer);
          try {
            db.close();
          } catch (closeErr) {
            app.log.error(closeErr, "failed to close database");
            exitCode = 1;
          }
        }
        process.exit(exitCode);
      })();
    });
  }

  try {
    await app.listen({ port: PORT, host: HOST });
  } catch (err) {
    app.log.error(err);
    try {
      db.close();
    } catch (closeErr) {
      app.log.error(closeErr, "failed to close database after listen failure");
    }
    process.exit(1);
  }
}

if (isMainEntrypoint()) {
  await startServerFromEnv();
}
