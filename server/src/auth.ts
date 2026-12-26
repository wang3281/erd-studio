import { createHash, randomBytes, scrypt, scryptSync, timingSafeEqual } from "node:crypto";
import rateLimit from "@fastify/rate-limit";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type {
  AuthenticatedUser,
  AuthStore,
  AIAccessGrantRow,
  EditorRole,
  EditorSessionRow,
  EditorSessionStore,
} from "./db.js";

declare module "fastify" {
  interface FastifyRequest {
    isEditor: boolean;
    isAdmin: boolean;
    currentUser: AuthenticatedUser | null;
    currentAIAccessGrant: AIAccessGrantRow | null;
  }
}

interface AuthOptions {
  editPassword: string;
  adminPassword?: string;
  authStore?: AuthStore;
  sessionCookieName?: string;
  editorSessionStore?: EditorSessionStore;
  editorSessionCookieName?: string;
  editorSessionTtlMs?: number;
  secureCookie?: boolean;
  appBaseUrl?: string;
  now?: () => Date;
}

export const DEFAULT_SESSION_COOKIE_NAME = "erd-session";
export const DEFAULT_EDITOR_SESSION_COOKIE_NAME = "erd-editor-session";
const DEFAULT_EDITOR_SESSION_TTL_MS = 8 * 60 * 60 * 1000;

// HTTPS(secure cookie) 운영에서는 __Host- 프리픽스를 붙인다. 브라우저가
// Secure + Path=/ + Domain 없음 조건을 강제하므로, 서브도메인이나 비보안
// origin이 심은 동명 쿠키로 세션이 덮이는 것을 막는다. 평문 HTTP 로컬
// 개발에서는 프리픽스 없는 이름을 유지한다(브라우저가 거부하므로).
export function cookieNameFor(baseName: string, secureCookie: boolean | undefined): string {
  return secureCookie ? `__Host-${baseName}` : baseName;
}
const LOGIN_WINDOW_MS = 60_000;
const LOGIN_MAX_ATTEMPTS = 10;
/** Per IPv6 /48, which is what one site often gets and can move around in. */
const LOGIN_MAX_ATTEMPTS_PER_NETWORK = 50;
/** Each comparison holds a core for tens of milliseconds, so only a few run at a time. */
const LOGIN_MAX_CONCURRENT_HASHES = 2;
const LOGIN_MAX_WAITING_HASHES = 40;
const DEFAULT_LOGIN_RATE_LIMIT_MAX_ENTRIES = 10_000;
const COMPARE_KDF_SALT = randomBytes(32);
const COMPARE_KDF_KEYLEN = 32;

function derivePasswordDigest(value: string): Buffer {
  return scryptSync(Buffer.from(value, "utf8"), COMPARE_KDF_SALT, COMPARE_KDF_KEYLEN);
}

function derivePasswordDigestAsync(value: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(Buffer.from(value, "utf8"), COMPARE_KDF_SALT, COMPARE_KDF_KEYLEN, (err, digest) => {
      if (err) reject(err);
      else resolve(digest);
    });
  });
}

/** Runs a few tasks at a time and keeps the rest waiting. Null when too many wait already. */
export function createTaskGate(maxRunning: number, maxWaiting: number) {
  let running = 0;
  const waiting: Array<() => void> = [];
  return async function run<T>(task: () => Promise<T>): Promise<T | null> {
    if (running < maxRunning) {
      running += 1;
    } else {
      if (waiting.length >= maxWaiting) return null;
      // The task that ends hands its place over, so `running` stays as it is.
      await new Promise<void>((resolve) => waiting.push(resolve));
    }
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running -= 1;
    }
  };
}

/**
 * The key that rate limits count a client under. An IPv6 client can use every
 * address of its /64, so the whole block counts as one.
 */
export function clientAddressKey(ip: string | undefined): string {
  return rateLimit.normalizeIP(ip || "unknown", 64);
}

function clientNetworkKey(ip: string | undefined): string | null {
  const key = rateLimit.normalizeIP(ip || "unknown", 48);
  return key.includes(":") ? key : null;
}

// timing-safe 문자열 비교. 프로세스별 랜덤 솔트 기반 scrypt KDF 다이제스트를
// 비교해 입력 길이에 따른 분기·타이밍 leak 과 고속 오프라인 추측을 모두 차단한다.
export function constantTimeEquals(a: string, b: string): boolean {
  const ah = derivePasswordDigest(a);
  const bh = derivePasswordDigest(b);
  return timingSafeEqual(ah, bh);
}

interface LoginRateLimiterOptions {
  windowMs: number;
  maxAttempts: number;
  /** 추적할 최대 IP 엔트리 수. 기본 10,000. 초과 시 가장 오래된 엔트리부터 O(1) 퇴거. */
  maxEntries?: number;
  /** 테스트에서 시간을 주입하기 위한 hook. 기본 Date.now. */
  now?: () => number;
}

// 다시 오지 않는 IP 의 만료 엔트리가 무한히 누적되지 않도록 정리(sweep)한다.
// 단 매 호출 전체 순회는 분산 폭주 시 O(N^2) 증폭 벡터가 되므로 윈도우당 1회로 게이트하고,
// 정확성(만료 후 재허용)은 키별 lazy 만료 검사로 보장해 check 를 평균 O(1) 로 유지한다.
export function createLoginRateLimiter({
  windowMs,
  maxAttempts,
  maxEntries = DEFAULT_LOGIN_RATE_LIMIT_MAX_ENTRIES,
  now = Date.now,
}: LoginRateLimiterOptions) {
  const attempts = new Map<string, { count: number; resetAt: number }>();
  const capacity = Number.isFinite(maxEntries)
    ? Math.max(1, Math.floor(maxEntries))
    : DEFAULT_LOGIN_RATE_LIMIT_MAX_ENTRIES;
  let nextSweepAt = 0;

  function sweepExpired(ts: number): void {
    if (ts < nextSweepAt) return;
    for (const [key, entry] of attempts) {
      if (ts > entry.resetAt) attempts.delete(key);
    }
    nextSweepAt = ts + windowMs;
  }

  function getActiveEntry(ip: string): { count: number; resetAt: number } | undefined {
    const ts = now();
    sweepExpired(ts);
    const entry = attempts.get(ip);
    if (!entry) return undefined;
    if (ts > entry.resetAt) {
      attempts.delete(ip);
      return undefined;
    }
    return entry;
  }

  function isBlocked(ip: string): boolean {
    const entry = getActiveEntry(ip);
    return !!entry && entry.count >= maxAttempts;
  }

  function check(ip: string): boolean {
    const ts = now();
    sweepExpired(ts);
    const entry = attempts.get(ip);
    if (entry && ts <= entry.resetAt) {
      if (entry.count >= maxAttempts) return false;
      entry.count += 1;
      return true;
    }
    if (entry) {
      // 만료된 키를 재삽입할 때 Map 의 최신 위치로 이동시키고 무관한 활성 엔트리 퇴거를 방지한다.
      attempts.delete(ip);
    }
    while (attempts.size >= capacity) {
      const oldestKey = attempts.keys().next().value;
      if (oldestKey === undefined) break;
      attempts.delete(oldestKey);
    }
    attempts.set(ip, { count: 1, resetAt: ts + windowMs });
    return true;
  }

  function reset(ip: string): void {
    attempts.delete(ip);
  }

  /** Takes back one `check`, for an attempt that should not count. */
  function release(ip: string): void {
    const entry = attempts.get(ip);
    if (!entry) return;
    entry.count -= 1;
    // An empty entry would take the place of another address when the map is full.
    if (entry.count <= 0) attempts.delete(ip);
  }

  return { check, isBlocked, release, reset, size: () => attempts.size };
}

export function createSessionToken(): string {
  return randomBytes(32).toString("base64url");
}

export function hashSessionToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function parseCookieHeader(header: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!header) return out;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (!key || out.has(key)) continue;
    try {
      out.set(key, decodeURIComponent(value));
    } catch {
      out.set(key, value);
    }
  }
  return out;
}

function readCookies(req: FastifyRequest): Map<string, string> {
  const cookieHeader = Array.isArray(req.headers.cookie)
    ? req.headers.cookie.join("; ")
    : req.headers.cookie;
  return parseCookieHeader(cookieHeader);
}

export function serializeCookie(name: string, value: string, options: { maxAge?: number; httpOnly?: boolean; secure?: boolean; sameSite?: "Lax" | "Strict" | "None"; path?: string } = {}): string {
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${options.path ?? "/"}`];
  if (options.maxAge !== undefined) parts.push(`Max-Age=${Math.max(0, Math.floor(options.maxAge))}`);
  if (options.httpOnly ?? true) parts.push("HttpOnly");
  if (options.secure) parts.push("Secure");
  parts.push(`SameSite=${options.sameSite ?? "Lax"}`);
  return parts.join("; ");
}

export function isActiveAIAccessGrant(grant: AIAccessGrantRow | null, now = new Date()): boolean {
  if (!grant || grant.status !== "enabled") return false;
  if (!grant.expiresAt) return true;
  return Date.parse(grant.expiresAt) > now.getTime();
}

export function hasAIAccess(req: FastifyRequest): boolean {
  return req.isAdmin || isActiveAIAccessGrant(req.currentAIAccessGrant);
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export function resolveRequestOrigin(req: FastifyRequest, appBaseUrl?: string): string {
  if (appBaseUrl) {
    const parsed = new URL(appBaseUrl);
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.username ||
      parsed.password
    ) {
      throw new Error("invalid appBaseUrl");
    }
    return parsed.origin;
  }
  // Fastify 의 trustProxy 설정이 반영된 req.protocol / req.host 만 사용한다.
  const rawProto = typeof req.protocol === "string" ? req.protocol.trim().toLowerCase() : "";
  if (rawProto !== "http" && rawProto !== "https") {
    throw new Error("invalid request protocol");
  }
  const rawHost = typeof req.host === "string" ? req.host.trim() : "";
  if (!rawHost || /[\s/@?#\\]/.test(rawHost)) {
    throw new Error("invalid request host");
  }
  const parsed = new URL(`${rawProto}://${rawHost}`);
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== "/" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw new Error("invalid request host");
  }
  return parsed.origin;
}

function sourceOrigin(req: FastifyRequest): string | null {
  const origin = firstHeader(req.headers.origin);
  if (origin) return new URL(origin).origin;
  const referer = firstHeader(req.headers.referer);
  if (referer) return new URL(referer).origin;
  return null;
}

export function isSameOriginRequest(req: FastifyRequest, appBaseUrl?: string): boolean {
  try {
    const source = sourceOrigin(req);
    return !!source && source === resolveRequestOrigin(req, appBaseUrl);
  } catch {
    return false;
  }
}

export function ensureSameOriginRequest(req: FastifyRequest, reply: FastifyReply, appBaseUrl?: string): boolean {
  if (isSameOriginRequest(req, appBaseUrl)) return true;
  reply.code(403).send({ ok: false, error: "same-origin request required" });
  return false;
}

// Route hooks for `onRequest`, which runs before the request body is read. A
// request that is refused here never gets its body parsed.
export function sameOriginOnly(appBaseUrl?: string) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    if (!ensureSameOriginRequest(req, reply, appBaseUrl)) return reply;
  };
}

export async function editorsOnly(req: FastifyRequest, reply: FastifyReply) {
  if (!ensureEditor(req, reply)) return reply;
}

export async function aiUsersOnly(req: FastifyRequest, reply: FastifyReply) {
  if (!ensureAIAccess(req, reply)) return reply;
}

export function registerAuth(
  app: FastifyInstance,
  {
    editPassword,
    adminPassword,
    authStore,
    editorSessionStore = createMemoryEditorSessionStore(),
    secureCookie,
    sessionCookieName = cookieNameFor(DEFAULT_SESSION_COOKIE_NAME, secureCookie),
    editorSessionCookieName = cookieNameFor(DEFAULT_EDITOR_SESSION_COOKIE_NAME, secureCookie),
    editorSessionTtlMs = DEFAULT_EDITOR_SESSION_TTL_MS,
    appBaseUrl,
    now = () => new Date(),
  }: AuthOptions,
): void {
  const loginRateLimiter = createLoginRateLimiter({
    windowMs: LOGIN_WINDOW_MS,
    maxAttempts: LOGIN_MAX_ATTEMPTS,
  });
  const networkRateLimiter = createLoginRateLimiter({
    windowMs: LOGIN_WINDOW_MS,
    maxAttempts: LOGIN_MAX_ATTEMPTS_PER_NETWORK,
  });
  const hashGate = createTaskGate(LOGIN_MAX_CONCURRENT_HASHES, LOGIN_MAX_WAITING_HASHES);
  /** Comparisons that are not finished, by address. */
  const pendingLogins = new Map<string, number>();
  const editPasswordDigest = derivePasswordDigest(editPassword);
  const adminPasswordDigest = adminPassword ? derivePasswordDigest(adminPassword) : null;
  app.decorateRequest("isEditor", false);
  app.decorateRequest("isAdmin", false);
  app.decorateRequest("currentUser", null);
  app.decorateRequest("currentAIAccessGrant", null);

  // Before the body is read, so that routes can refuse a request without parsing it.
  app.addHook("onRequest", async (req) => {
    req.isEditor = false;
    req.isAdmin = false;
    req.currentUser = null;
    req.currentAIAccessGrant = null;

    const cookies = readCookies(req);
    const editorSessionToken = cookies.get(editorSessionCookieName);
    if (editorSessionToken) {
      const editorSession = editorSessionStore.getEditorSessionByHash(
        hashSessionToken(editorSessionToken),
        now().toISOString(),
      );
      if (editorSession) {
        req.isEditor = true;
        req.isAdmin = editorSession.role === "admin";
      }
    }

    if (!authStore) return;
    const sessionToken = cookies.get(sessionCookieName);
    if (!sessionToken) return;
    const user = authStore.getUserBySessionHash(hashSessionToken(sessionToken));
    if (!user) return;
    req.currentUser = user;
    req.currentAIAccessGrant = authStore.getAIAccessGrantForUser(user.id);
  });

  app.post("/auth/login", { bodyLimit: 4096, onRequest: sameOriginOnly(appBaseUrl) }, async (req, reply) => {
    const body = req.body as { password?: unknown } | null;
    if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.password !== "string") {
      return reply.code(400).send({ ok: false, error: "password required" });
    }
    const password = body.password;
    // Counted before the comparison, so that requests sent at the same moment
    // get no more guesses than ones sent in a row.
    const address = clientAddressKey(req.ip);
    const network = clientNetworkKey(req.ip);
    const refuseAsBusy = () => {
      reply.header("Retry-After", "2");
      return reply.code(503).send({ ok: false, error: "too many logins at the moment; please retry" });
    };
    const pending = pendingLogins.get(address) ?? 0;
    if (!loginRateLimiter.check(address)) {
      // Correct passwords stop counting once they are compared, so there may be room again in a moment.
      return pending > 0 ? refuseAsBusy() : reply.code(429).send({ ok: false, error: "too many login attempts" });
    }
    if (network !== null && !networkRateLimiter.check(network)) {
      // No password is compared here, so this is not an attempt of the address.
      loginRateLimiter.release(address);
      return reply.code(429).send({ ok: false, error: "too many login attempts" });
    }
    const releaseAttempt = () => {
      loginRateLimiter.release(address);
      if (network !== null) networkRateLimiter.release(network);
    };
    pendingLogins.set(address, pending + 1);
    let candidateDigest: Buffer | null;
    try {
      candidateDigest = await hashGate(() => derivePasswordDigestAsync(password));
    } finally {
      const left = pendingLogins.get(address)! - 1;
      if (left > 0) pendingLogins.set(address, left);
      else pendingLogins.delete(address);
    }
    if (!candidateDigest) {
      releaseAttempt();
      return refuseAsBusy();
    }
    let role: EditorRole | null = null;
    if (adminPasswordDigest && timingSafeEqual(candidateDigest, adminPasswordDigest)) {
      role = "admin";
    } else if (timingSafeEqual(candidateDigest, editPasswordDigest)) {
      role = "editor";
    }
    if (role) {
      releaseAttempt();
      // Not for an editor, who could otherwise go on guessing the admin password.
      if (role === "admin") loginRateLimiter.reset(address);
      const previousToken = readCookies(req).get(editorSessionCookieName);
      if (previousToken) {
        editorSessionStore.deleteEditorSessionByHash(hashSessionToken(previousToken));
      }
      const token = createSessionToken();
      const expiresAt = new Date(now().getTime() + editorSessionTtlMs);
      editorSessionStore.createEditorSession(role, hashSessionToken(token), expiresAt.toISOString());
      reply.header("set-cookie", serializeCookie(editorSessionCookieName, token, {
        httpOnly: true,
        maxAge: Math.floor(editorSessionTtlMs / 1000),
        sameSite: "Strict",
        secure: secureCookie,
      }));
      return { ok: true, role };
    }
    return reply.code(401).send({ ok: false, error: "invalid password" });
  });

  app.post("/auth/editor/logout", { onRequest: sameOriginOnly(appBaseUrl) }, async (req, reply) => {
    const token = readCookies(req).get(editorSessionCookieName);
    if (token) editorSessionStore.deleteEditorSessionByHash(hashSessionToken(token));
    reply.header("set-cookie", serializeCookie(editorSessionCookieName, "", {
      httpOnly: true,
      maxAge: 0,
      sameSite: "Strict",
      secure: secureCookie,
    }));
    return { ok: true };
  });
}

function createMemoryEditorSessionStore(): EditorSessionStore {
  const sessions = new Map<string, EditorSessionRow>();
  return {
    createEditorSession(role, sessionHash, expiresAt) {
      const row = { id: `memory_${createSessionToken()}`, role, expiresAt };
      sessions.set(sessionHash, row);
      return row;
    },
    getEditorSessionByHash(sessionHash, nowIso = new Date().toISOString()) {
      const row = sessions.get(sessionHash);
      if (!row) return null;
      if (row.expiresAt <= nowIso) {
        sessions.delete(sessionHash);
        return null;
      }
      return row;
    },
    deleteEditorSessionByHash(sessionHash) {
      return sessions.delete(sessionHash);
    },
  };
}

export function ensureEditor(req: FastifyRequest, reply: FastifyReply): boolean {
  if (!req.isEditor) {
    reply.code(401).send({ ok: false, error: "editor permission required" });
    return false;
  }
  return true;
}

export function ensureAdmin(req: FastifyRequest, reply: FastifyReply): boolean {
  if (!req.isAdmin) {
    // 편집자 권한은 있지만 admin 이 아닌 경우는 403 (인증은 됐지만 권한 부족) 으로 구분.
    // 토큰 자체가 없는 경우는 401 — 클라이언트가 logout 으로 해석해야 함.
    const status = req.isEditor ? 403 : 401;
    reply.code(status).send({ ok: false, error: "admin permission required" });
    return false;
  }
  return true;
}

export function ensureAIAccess(req: FastifyRequest, reply: FastifyReply): boolean {
  if (req.isAdmin) return true;
  if (!req.currentUser) {
    const status = req.isEditor ? 403 : 401;
    reply.code(status).send({ ok: false, error: req.isEditor ? "admin or AI access grant required" : "login required" });
    return false;
  }
  if (!isActiveAIAccessGrant(req.currentAIAccessGrant)) {
    reply.code(402).send({ ok: false, error: "AI access is not enabled for this account" });
    return false;
  }
  return true;
}
