import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import rateLimit from "@fastify/rate-limit";
import type { AuthStore, EditorSessionStore, UpsertOAuthUserInput } from "../db.js";
import {
  DEFAULT_EDITOR_SESSION_COOKIE_NAME,
  DEFAULT_SESSION_COOKIE_NAME,
  cookieNameFor,
  createSessionToken,
  ensureSameOriginRequest,
  hashSessionToken,
  hasAIAccess,
  isActiveAIAccessGrant,
  parseCookieHeader,
  resolveRequestOrigin,
  serializeCookie,
} from "../auth.js";

interface OAuthRouteOptions {
  authStore: AuthStore;
  githubClientId?: string;
  githubClientSecret?: string;
  appBaseUrl?: string;
  sessionCookieName?: string;
  editorSessionCookieName?: string;
  editorSessionStore?: EditorSessionStore;
  sessionTtlMs?: number;
  secureCookie?: boolean;
  oauthTimeoutMs?: number;
  oauthRateLimitPoints?: number;
  oauthRateLimitDurationSeconds?: number;
}

interface GitHubTokenResponse {
  access_token?: unknown;
  error?: unknown;
}

interface GitHubUserResponse {
  id?: unknown;
  login?: unknown;
  name?: unknown;
  email?: unknown;
  avatar_url?: unknown;
}

interface GitHubEmailResponse {
  email?: unknown;
  primary?: unknown;
  verified?: unknown;
}

const FLOW_COOKIE_BASENAME = "erd-flow";
const DEFAULT_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_OAUTH_TIMEOUT_MS = 15_000;
const DEFAULT_OAUTH_RATE_LIMIT_POINTS = 30;
const DEFAULT_OAUTH_RATE_LIMIT_DURATION_SECONDS = 60;

export function timingSafeStringEquals(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, "utf8");
  const bBuf = Buffer.from(b, "utf8");
  if (aBuf.length !== bBuf.length) return false;
  return timingSafeEqual(aBuf, bBuf);
}

function absoluteUrl(req: FastifyRequest, path: string, appBaseUrl?: string): string {
  if (appBaseUrl) {
    const parsed = new URL(appBaseUrl);
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    ) {
      throw new Error("invalid appBaseUrl");
    }
    const basePath = parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${basePath}${path}`;
  }
  return `${resolveRequestOrigin(req)}${path}`;
}

function callbackRedirectPath(appBaseUrl?: string): string {
  if (!appBaseUrl) return "/";
  try {
    const parsed = new URL(appBaseUrl);
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    ) {
      return "/";
    }
    const basePath = parsed.pathname.replace(/\/+$/, "");
    if (!basePath || basePath === "/") return "/";
    const stripped = basePath.replace(/^\/+/, "");
    return stripped.length > 0 ? `/${stripped}/` : "/";
  } catch {
    return "/";
  }
}

function clearCookie(
  name: string,
  secureCookie?: boolean,
  sameSite: "Lax" | "Strict" = "Lax",
): string {
  return serializeCookie(name, "", { maxAge: 0, httpOnly: true, sameSite, secure: secureCookie });
}

function getSessionToken(req: FastifyRequest, cookieName: string): string | undefined {
  const cookieHeader = Array.isArray(req.headers.cookie) ? req.headers.cookie.join("; ") : req.headers.cookie;
  return parseCookieHeader(cookieHeader).get(cookieName);
}

function aiAccessGrantBody(req: FastifyRequest) {
  return req.currentAIAccessGrant
    ? {
        status: req.currentAIAccessGrant.status,
        label: req.currentAIAccessGrant.label,
        expiresAt: req.currentAIAccessGrant.expiresAt,
      }
    : null;
}

function userBody(req: FastifyRequest) {
  return req.currentUser
    ? {
        id: req.currentUser.id,
        email: req.currentUser.email,
        displayName: req.currentUser.displayName,
        avatarUrl: req.currentUser.avatarUrl,
      }
    : null;
}

async function fetchGitHubUser(accessToken: string, signal: AbortSignal): Promise<UpsertOAuthUserInput> {
  const userRes = await fetch("https://api.github.com/user", {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${accessToken}`,
      "user-agent": "erd-studio-oauth",
    },
    signal,
  });
  if (!userRes.ok) {
    await userRes.body?.cancel().catch(() => {});
    throw new Error("GitHub userinfo failed");
  }
  const rawUser = (await userRes.json()) as unknown;
  if (rawUser === null || typeof rawUser !== "object" || Array.isArray(rawUser)) {
    throw new Error("GitHub user id missing");
  }
  const user = rawUser as GitHubUserResponse;
  const hasValidId =
    (typeof user.id === "number" && Number.isSafeInteger(user.id)) ||
    (typeof user.id === "string" && user.id.trim().length > 0);
  if (!hasValidId) {
    throw new Error("GitHub user id missing");
  }

  let email: string | null | undefined =
    typeof user.email === "string" && user.email.trim().length > 0 ? user.email.trim() : null;
  if (!email) {
    const emailsRes = await fetch("https://api.github.com/user/emails", {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${accessToken}`,
        "user-agent": "erd-studio-oauth",
      },
      signal,
    });
    if (emailsRes.ok) {
      const emails = (await emailsRes.json()) as unknown;
      if (Array.isArray(emails)) {
        const primary = emails.find(
          (item): item is GitHubEmailResponse =>
            item !== null &&
            typeof item === "object" &&
            (item as GitHubEmailResponse).primary === true &&
            (item as GitHubEmailResponse).verified === true &&
            typeof (item as GitHubEmailResponse).email === "string" &&
            ((item as GitHubEmailResponse).email as string).trim().length > 0,
        );
        email = typeof primary?.email === "string" ? primary.email.trim() : null;
      } else {
        email = undefined;
      }
    } else {
      await emailsRes.body?.cancel().catch(() => {});
      email = undefined;
    }
  }

  return {
    provider: "github",
    providerUserId: String(user.id),
    email,
    displayName: typeof user.name === "string" ? user.name : (typeof user.login === "string" ? user.login : null),
    avatarUrl: typeof user.avatar_url === "string" ? user.avatar_url : null,
  };
}

export function registerOAuthRoutes(app: FastifyInstance, opts: OAuthRouteOptions): void {
  const sessionCookieName = opts.sessionCookieName ?? cookieNameFor(DEFAULT_SESSION_COOKIE_NAME, opts.secureCookie);
  const editorSessionCookieName = opts.editorSessionCookieName
    ?? cookieNameFor(DEFAULT_EDITOR_SESSION_COOKIE_NAME, opts.secureCookie);
  const flowCookieName = cookieNameFor(FLOW_COOKIE_BASENAME, opts.secureCookie);
  const sessionTtlMs = opts.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
  const oauthRateLimitDurationSeconds = opts.oauthRateLimitDurationSeconds
    ?? DEFAULT_OAUTH_RATE_LIMIT_DURATION_SECONDS;
  const oauthRateLimit = {
    max: opts.oauthRateLimitPoints ?? DEFAULT_OAUTH_RATE_LIMIT_POINTS,
    timeWindow: oauthRateLimitDurationSeconds * 1000,
  };

  app.get("/auth/me", async (req) => ({
    ok: true,
    user: userBody(req),
    aiAccessGrant: aiAccessGrantBody(req),
    canUseAI: hasAIAccess(req),
    canEdit: req.isEditor,
    editorRole: req.isAdmin ? "admin" : req.isEditor ? "editor" : null,
  }));

  app.post("/auth/logout", async (req, reply) => {
    const token = getSessionToken(req, sessionCookieName);
    const editorToken = getSessionToken(req, editorSessionCookieName);
    if (!ensureSameOriginRequest(req, reply, opts.appBaseUrl)) return;
    if (token) opts.authStore.deleteSessionByHash(hashSessionToken(token));
    if (editorToken) opts.editorSessionStore?.deleteEditorSessionByHash(hashSessionToken(editorToken));
    reply.header("set-cookie", [
      clearCookie(sessionCookieName, opts.secureCookie),
      clearCookie(editorSessionCookieName, opts.secureCookie, "Strict"),
    ]);
    return { ok: true };
  });

  app.register(async (oauthApp) => {
    await oauthApp.register(rateLimit, { global: false });

    oauthApp.get("/auth/oauth/github/start", { config: { rateLimit: oauthRateLimit } }, async (req, reply) => {
      if (!opts.githubClientId || !opts.githubClientSecret) {
        return reply.code(503).send({ ok: false, error: "GitHub OAuth is not configured" });
      }
      let callbackUrl: string;
      try {
        callbackUrl = absoluteUrl(req, "/api/auth/oauth/github/callback", opts.appBaseUrl);
      } catch {
        return reply.code(400).send({ ok: false, error: "invalid request origin" });
      }
      const state = createSessionToken();
      const stateHash = hashSessionToken(state);
      const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
      opts.authStore.createOAuthState(stateHash, expiresAt);
      const params = new URLSearchParams({
        client_id: opts.githubClientId,
        redirect_uri: callbackUrl,
        scope: "read:user user:email",
        state,
      });
      reply.header("set-cookie", serializeCookie(flowCookieName, stateHash, {
        httpOnly: true,
        maxAge: 10 * 60,
        sameSite: "Lax",
        secure: opts.secureCookie,
      }));
      return reply.redirect(`https://github.com/login/oauth/authorize?${params.toString()}`);
    });

    oauthApp.get("/auth/oauth/github/callback", { config: { rateLimit: oauthRateLimit } }, async (req, reply) => {
      reply.header("set-cookie", clearCookie(flowCookieName, opts.secureCookie));
      if (!opts.githubClientId || !opts.githubClientSecret) {
        return reply.code(503).send({ ok: false, error: "GitHub OAuth is not configured" });
      }
      const query = req.query as { code?: unknown; state?: unknown };
      const cookieStateHash = getSessionToken(req, flowCookieName);
      if (
        typeof query.code !== "string" ||
        query.code.trim().length === 0 ||
        typeof query.state !== "string" ||
        query.state.length === 0 ||
        !cookieStateHash
      ) {
        return reply.code(400).send({ ok: false, error: "invalid OAuth state" });
      }
      const queryStateHash = hashSessionToken(query.state);
      if (!timingSafeStringEquals(queryStateHash, cookieStateHash)) {
        return reply.code(400).send({ ok: false, error: "invalid OAuth state" });
      }
      let callbackUrl: string;
      try {
        callbackUrl = absoluteUrl(req, "/api/auth/oauth/github/callback", opts.appBaseUrl);
      } catch {
        return reply.code(400).send({ ok: false, error: "invalid request origin" });
      }
      if (!opts.authStore.consumeOAuthState(queryStateHash, new Date().toISOString())) {
        return reply.code(400).send({ ok: false, error: "invalid OAuth state" });
      }

      const signal = AbortSignal.timeout(opts.oauthTimeoutMs ?? DEFAULT_OAUTH_TIMEOUT_MS);
      let userInput: UpsertOAuthUserInput;
      try {
        const tokenRes = await fetch("https://github.com/login/oauth/access_token", {
          method: "POST",
          headers: { accept: "application/json", "content-type": "application/json" },
          body: JSON.stringify({
            client_id: opts.githubClientId,
            client_secret: opts.githubClientSecret,
            code: query.code,
            redirect_uri: callbackUrl,
          }),
          signal,
        });
        if (!tokenRes.ok) {
          await tokenRes.body?.cancel().catch(() => {});
          return reply.code(502).send({ ok: false, error: "GitHub OAuth token exchange failed" });
        }
        const rawTokenData = (await tokenRes.json()) as unknown;
        const accessToken =
          rawTokenData !== null &&
          typeof rawTokenData === "object" &&
          typeof (rawTokenData as GitHubTokenResponse).access_token === "string"
            ? ((rawTokenData as GitHubTokenResponse).access_token as string)
            : "";
        if (accessToken.trim().length === 0) {
          return reply.code(502).send({ ok: false, error: "GitHub OAuth token missing" });
        }

        userInput = await fetchGitHubUser(accessToken, signal);
      } catch (error) {
        if (signal.aborted) {
          return reply.code(504).send({ ok: false, error: "GitHub OAuth upstream timeout" });
        }
        oauthApp.log.error({ err: error }, "GitHub OAuth upstream request failed");
        return reply.code(502).send({ ok: false, error: "GitHub OAuth upstream request failed" });
      }

      const user = opts.authStore.upsertOAuthUser(userInput);
      const previousSessionToken = getSessionToken(req, sessionCookieName);
      if (previousSessionToken) {
        opts.authStore.deleteSessionByHash(hashSessionToken(previousSessionToken));
      }
      const sessionToken = createSessionToken();
      const expiresAt = new Date(Date.now() + sessionTtlMs).toISOString();
      opts.authStore.createSession(user.id, hashSessionToken(sessionToken), expiresAt);
      reply.header("set-cookie", [
        clearCookie(flowCookieName, opts.secureCookie),
        serializeCookie(sessionCookieName, sessionToken, {
          httpOnly: true,
          maxAge: sessionTtlMs / 1000,
          sameSite: "Lax",
          secure: opts.secureCookie,
        }),
      ]);
      return reply.redirect(callbackRedirectPath(opts.appBaseUrl));
    });
  });
}

export { isActiveAIAccessGrant };
