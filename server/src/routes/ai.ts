import type { FastifyInstance } from "fastify";
import rateLimit from "@fastify/rate-limit";
import { isIP } from "node:net";
import { aiUsersOnly, clientAddressKey, sameOriginOnly } from "../auth.js";
import { CodexRequestError, type CodexCompletion } from "../codex-provider.js";

export interface RouteOptions {
  aiProvider?: "litellm" | "codex";
  codexComplete?: CodexCompletion;
  litellmBaseUrl?: string;
  litellmApiKey?: string;
  litellmModel?: string;
  appBaseUrl?: string;
  shutdownSignal?: AbortSignal;
  /** upstream 응답 대기 한도(ms). 기본 110초 — nginx /api proxy_read_timeout(120s)보다 짧게. */
  upstreamTimeoutMs?: number;
  rateLimitMax?: number;
  rateLimitWindowMs?: number;
  maxConcurrentRequests?: number;
  maxTokens?: number;
  maxMessages?: number;
  maxPromptChars?: number;
  maxUpstreamResponseBytes?: number;
}

const DEFAULT_UPSTREAM_TIMEOUT_MS = 110_000;
const DEFAULT_MAX_MESSAGES = 10;
const DEFAULT_MAX_PROMPT_CHARS = 200_000;
const DEFAULT_MAX_MODEL_LENGTH = 128;
const MODEL_ID_RE = /^[A-Za-z0-9._:/-]+$/;
const DEFAULT_MAX_TOKENS_CEILING = 4096;
const DEFAULT_RATE_LIMIT_MAX = 20;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;
const DEFAULT_CODEX_MAX_CONCURRENCY = 2;
const DEFAULT_LITELLM_MAX_CONCURRENCY = 8;
const DEFAULT_MAX_UPSTREAM_RESPONSE_BYTES = 2 * 1024 * 1024;
const ALLOWED_MESSAGE_ROLES = new Set(["system", "user", "assistant"]);

interface SanitizedMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

type ValidatedAIRequest =
  | {
      ok: true;
      codexBody: { messages: SanitizedMessage[] };
      litellmBody: Record<string, unknown>;
    }
  | {
      ok: false;
      statusCode: 400 | 413;
      error: string;
    };

class UpstreamResponseTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`LiteLLM upstream response exceeded ${maxBytes} bytes`);
    this.name = "UpstreamResponseTooLargeError";
  }
}

function resolvePositiveInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value < 1) return fallback;
  return Math.floor(value);
}

function isLoopbackAddress(address: string): boolean {
  if (address === "::1") return true;
  const ipv4 = address.startsWith("::ffff:") ? address.slice("::ffff:".length) : address;
  return isIP(ipv4) === 4 && Number(ipv4.split(".", 1)[0]) === 127;
}

export function sanitizeUrlForLog(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    // "user:password@host" without a scheme parses too, as the scheme "user:".
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "<invalid-url>";
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return "<invalid-url>";
  }
}

/** Why a request failed, without the message, which can repeat the URL or a header value. */
export function describeFetchError(err: unknown): { name: string; code?: string } {
  const name = err instanceof Error ? err.name : "UnknownError";
  const cause = err instanceof Error ? err.cause : undefined;
  const code = [err, cause]
    .map((item) => (item as { code?: unknown } | null | undefined)?.code)
    .find((value) => typeof value === "string" && /^[A-Z][A-Z0-9_]*$/.test(value)) as string | undefined;
  return code ? { name, code } : { name };
}

function validateAndBuildAIRequest(
  rawBody: unknown,
  limits: {
    litellmModel?: string;
    maxMessages: number;
    maxPromptChars: number;
    maxTokensCeiling: number;
  },
): ValidatedAIRequest {
  if (rawBody === null || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    return { ok: false, statusCode: 400, error: "Request body must be a JSON object" };
  }
  const raw = rawBody as Record<string, unknown>;

  if (!Array.isArray(raw.messages) || raw.messages.length === 0) {
    return { ok: false, statusCode: 400, error: "messages must be a non-empty array" };
  }
  if (raw.messages.length > limits.maxMessages) {
    return {
      ok: false,
      statusCode: 400,
      error: `messages exceeds maximum count of ${limits.maxMessages}`,
    };
  }

  const sanitizedMessages: SanitizedMessage[] = [];
  let totalChars = 0;
  for (let i = 0; i < raw.messages.length; i += 1) {
    const item = raw.messages[i];
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, statusCode: 400, error: "Each message must be an object" };
    }
    const msg = item as Record<string, unknown>;
    if (typeof msg.role !== "string" || !ALLOWED_MESSAGE_ROLES.has(msg.role)) {
      return {
        ok: false,
        statusCode: 400,
        error: "Message role must be one of system, user, or assistant",
      };
    }
    if (typeof msg.content !== "string") {
      return { ok: false, statusCode: 400, error: "Message content must be a string" };
    }
    totalChars += msg.content.length;
    if (totalChars > limits.maxPromptChars) {
      return {
        ok: false,
        statusCode: 413,
        error: `Total prompt length exceeds maximum of ${limits.maxPromptChars} characters`,
      };
    }
    sanitizedMessages.push({
      role: msg.role as SanitizedMessage["role"],
      content: msg.content,
    });
  }

  let resolvedModel: string | undefined;
  // LITELLM_MODEL 이 설정되면 서버가 모델을 강제(진실의 소스)하고, 미설정이면
  // 안전한 형식의 model 식별자만 허용한다.
  if (limits.litellmModel) {
    resolvedModel = limits.litellmModel;
  } else if (raw.model !== undefined) {
    if (
      typeof raw.model !== "string" ||
      raw.model.length < 1 ||
      raw.model.length > DEFAULT_MAX_MODEL_LENGTH ||
      !MODEL_ID_RE.test(raw.model) ||
      raw.model.includes("..")
    ) {
      return { ok: false, statusCode: 400, error: "Invalid model identifier" };
    }
    resolvedModel = raw.model;
  }

  let resolvedTemperature: number | undefined;
  if (raw.temperature !== undefined) {
    if (typeof raw.temperature !== "number" || !Number.isFinite(raw.temperature)) {
      return { ok: false, statusCode: 400, error: "temperature must be a finite number" };
    }
    resolvedTemperature = Math.min(1, Math.max(0, raw.temperature));
  }

  let resolvedResponseFormat: { type: "json_object" } | undefined;
  if (raw.response_format !== undefined) {
    if (
      raw.response_format === null ||
      typeof raw.response_format !== "object" ||
      Array.isArray(raw.response_format)
    ) {
      return { ok: false, statusCode: 400, error: 'response_format must be { type: "json_object" }' };
    }
    const rf = raw.response_format as Record<string, unknown>;
    if (Object.keys(rf).length !== 1 || rf.type !== "json_object") {
      return { ok: false, statusCode: 400, error: 'response_format must be { type: "json_object" }' };
    }
    resolvedResponseFormat = { type: "json_object" };
  }

  let resolvedMaxTokens = limits.maxTokensCeiling;
  if (raw.max_tokens !== undefined) {
    if (
      typeof raw.max_tokens !== "number" ||
      !Number.isInteger(raw.max_tokens) ||
      raw.max_tokens < 1
    ) {
      return { ok: false, statusCode: 400, error: "max_tokens must be a positive integer" };
    }
    resolvedMaxTokens = Math.min(raw.max_tokens, limits.maxTokensCeiling);
  }

  const litellmBody: Record<string, unknown> = {
    messages: sanitizedMessages,
    stream: false,
    n: 1,
    max_tokens: resolvedMaxTokens,
  };
  if (resolvedModel !== undefined) litellmBody.model = resolvedModel;
  if (resolvedTemperature !== undefined) litellmBody.temperature = resolvedTemperature;
  if (resolvedResponseFormat !== undefined) litellmBody.response_format = resolvedResponseFormat;

  return {
    ok: true,
    codexBody: { messages: sanitizedMessages },
    litellmBody,
  };
}

function createAbortError(): DOMException {
  return new DOMException("aborted", "AbortError");
}

async function readBoundedResponseText(
  upstream: Response,
  maxBytes: number,
  onOverflow: () => void,
  signal: AbortSignal,
): Promise<string> {
  const rawContentLength = upstream.headers.get("content-length");
  if (rawContentLength !== null) {
    const trimmed = rawContentLength.trim();
    if (/^\d+$/.test(trimmed) && Number(trimmed) > maxBytes) {
      onOverflow();
      await upstream.body?.cancel().catch(() => {});
      throw new UpstreamResponseTooLargeError(maxBytes);
    }
  }

  if (signal.aborted) {
    await upstream.body?.cancel().catch(() => {});
    throw createAbortError();
  }

  if (!upstream.body || typeof upstream.body.getReader !== "function") {
    const text = await upstream.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      onOverflow();
      throw new UpstreamResponseTooLargeError(maxBytes);
    }
    if (signal.aborted) {
      throw createAbortError();
    }
    return text;
  }

  const reader = upstream.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const chunks: string[] = [];
  let totalBytes = 0;

  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", onAbort, { once: true });

  try {
    if (signal.aborted) {
      onAbort();
      throw createAbortError();
    }
    for (;;) {
      if (signal.aborted) {
        onAbort();
        throw createAbortError();
      }
      const { done, value } = await reader.read();
      if (signal.aborted) {
        throw createAbortError();
      }
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        signal.removeEventListener("abort", onAbort);
        onOverflow();
        await reader.cancel().catch(() => {});
        throw new UpstreamResponseTooLargeError(maxBytes);
      }
      chunks.push(decoder.decode(value, { stream: true }));
    }
    const tail = decoder.decode();
    if (tail) chunks.push(tail);
    return chunks.join("");
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
}

export function registerAIRoutes(app: FastifyInstance, opts: RouteOptions): void {
  const aiProvider = opts.aiProvider ?? "litellm";
  const maxMessages = resolvePositiveInt(opts.maxMessages, DEFAULT_MAX_MESSAGES);
  const maxPromptChars = resolvePositiveInt(opts.maxPromptChars, DEFAULT_MAX_PROMPT_CHARS);
  const maxTokensCeiling = resolvePositiveInt(opts.maxTokens, DEFAULT_MAX_TOKENS_CEILING);
  const rateLimitMax = resolvePositiveInt(opts.rateLimitMax, DEFAULT_RATE_LIMIT_MAX);
  const rateLimitWindowMs = resolvePositiveInt(opts.rateLimitWindowMs, DEFAULT_RATE_LIMIT_WINDOW_MS);
  const maxConcurrentRequests = resolvePositiveInt(
    opts.maxConcurrentRequests,
    aiProvider === "codex" ? DEFAULT_CODEX_MAX_CONCURRENCY : DEFAULT_LITELLM_MAX_CONCURRENCY,
  );
  const maxUpstreamResponseBytes = resolvePositiveInt(
    opts.maxUpstreamResponseBytes,
    DEFAULT_MAX_UPSTREAM_RESPONSE_BYTES,
  );
  const routeBodyLimit = Math.max(1024 * 1024, maxPromptChars * 4 + 64 * 1024);

  let inFlight = 0;
  let closing = false;
  const activeAborters = new Set<() => void>();

  app.register(async (aiApp) => {
    await aiApp.register(rateLimit, { global: false });
    aiApp.addHook("preClose", async () => {
      closing = true;
      for (const abort of activeAborters) {
        abort();
      }
      activeAborters.clear();
    });

    const limitRate = aiApp.rateLimit({
      max: rateLimitMax,
      timeWindow: rateLimitWindowMs,
      keyGenerator: (req) => {
        if (req.currentUser?.id) return `user:${req.currentUser.id}`;
        const address = clientAddressKey(req.ip);
        if (req.isAdmin) return `admin:${address}`;
        if (req.isEditor) return `editor:${address}`;
        return `ip:${address}`;
      },
      errorResponseBuilder: (_req, context) => ({
        statusCode: context.statusCode,
        error: "Too many AI requests; please try again later",
      }),
    });

    aiApp.post(
      "/ai/chat/completions",
      {
        bodyLimit: routeBodyLimit,
        // 교차 출처 요청을 인증 상태 확인보다 먼저 차단해 인증/권한 상태를 누출하지 않는다.
        // AI 호출은 비용 발생 + 외부 네트워크 — 관리자 fallback 또는 OAuth AI access grant 보유자만 허용.
        onRequest: [limitRate, sameOriginOnly(opts.appBaseUrl), aiUsersOnly],
      },
      async (req, reply) => {
        if (aiProvider === "codex" && !req.isAdmin) {
          return reply.code(403).send({ error: "Codex subscription provider requires a local admin token" });
        }
        if (aiProvider === "codex" && !isLoopbackAddress(req.ip)) {
          return reply.code(403).send({ error: "Codex subscription provider requires a loopback client" });
        }
        const base = opts.litellmBaseUrl;
        if (aiProvider === "litellm" && !base) {
          return reply
            .code(503)
            .send({ error: "LITELLM_BASE_URL not configured on server" });
        }
        if (aiProvider === "codex" && !opts.codexComplete) {
          return reply.code(503).send({ error: "Codex provider not configured on server" });
        }
        if (closing || opts.shutdownSignal?.aborted) {
          return reply.code(503).send({ error: "AI provider is shutting down" });
        }

        const validated = validateAndBuildAIRequest(req.body, {
          litellmModel: opts.litellmModel,
          maxMessages,
          maxPromptChars,
          maxTokensCeiling,
        });
        if (!validated.ok) {
          return reply.code(validated.statusCode).send({ error: validated.error });
        }

        if (inFlight >= maxConcurrentRequests) {
          reply.header("retry-after", "5");
          return reply.code(503).send({ error: "Too many concurrent AI requests; please try again later" });
        }
        inFlight += 1;

        const controller = new AbortController();
        let abortCause: "disconnect" | "timeout" | "shutdown" | "oversize" | undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let onClientClose: (() => void) | undefined;
        let onServerShutdown: (() => void) | undefined;

        try {
          const url = aiProvider === "litellm"
            ? `${base!.replace(/\/+$/, "")}/chat/completions`
            : "codex://local";
          const safeLogUrl = sanitizeUrlForLog(url);
          const headers: Record<string, string> = {
            "Content-Type": "application/json",
          };
          if (opts.litellmApiKey) {
            headers["Authorization"] = `Bearer ${opts.litellmApiKey}`;
          }

          // 느린/멈춘 upstream 이 요청을 무기한 점유하지 않도록 timeout, 클라이언트가 끊으면
          // upstream 호출(=비용)도 함께 취소되도록 disconnect 를 abort 로 전파한다.
          timer = setTimeout(() => {
            if (abortCause !== undefined) return;
            abortCause = "timeout";
            controller.abort();
          }, opts.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS);
          // 응답이 완료되기 전에 연결이 닫히면( = 클라이언트 disconnect) upstream 호출을 취소.
          // 정상 완료 시에도 close 는 발생하므로 writableEnded 로 구분한다.
          onClientClose = () => {
            if (reply.raw.writableEnded) return;
            if (timer !== undefined) clearTimeout(timer);
            if (abortCause !== undefined) return;
            abortCause = "disconnect";
            controller.abort();
          };
          reply.raw.once("close", onClientClose);
          onServerShutdown = () => {
            if (timer !== undefined) clearTimeout(timer);
            if (abortCause !== undefined) return;
            abortCause = "shutdown";
            controller.abort();
          };
          activeAborters.add(onServerShutdown);
          opts.shutdownSignal?.addEventListener("abort", onServerShutdown, { once: true });

          const onUpstreamOverflow = () => {
            if (abortCause === undefined) abortCause = "oversize";
            if (timer !== undefined) clearTimeout(timer);
            controller.abort();
          };

          if (aiProvider === "codex") {
            try {
              const content = await opts.codexComplete!(validated.codexBody, controller.signal);
              return reply.send({
                choices: [
                  {
                    finish_reason: "stop",
                    index: 0,
                    message: { content, role: "assistant" },
                  },
                ],
              });
            } catch (err) {
              if (controller.signal.aborted) {
                if (abortCause === "shutdown") {
                  aiApp.log.info("server shutdown — Codex call aborted");
                  return reply.code(503).send({ error: "Codex provider is shutting down" });
                }
                if (abortCause === "timeout") {
                  aiApp.log.error("Codex provider timeout");
                  return reply.code(504).send({ error: "Codex provider timeout" });
                }
                aiApp.log.info("client disconnected — Codex call aborted");
                return;
              }
              if (err instanceof CodexRequestError) {
                return reply.code(400).send({ error: err.message });
              }
              aiApp.log.error({ err }, "Codex provider error");
              return reply.code(502).send({ error: "Codex provider failed" });
            }
          }

          let upstream: Response;
          try {
            upstream = await fetch(url, {
              method: "POST",
              headers,
              body: JSON.stringify(validated.litellmBody),
              signal: controller.signal,
            });
          } catch (err) {
            if (controller.signal.aborted) {
              if (abortCause === "shutdown") {
                aiApp.log.info({ url: safeLogUrl }, "server shutdown — LiteLLM call aborted");
                return reply.code(503).send({ error: "AI provider is shutting down" });
              }
              if (abortCause === "timeout") {
                aiApp.log.error({ url: safeLogUrl }, "LiteLLM upstream timeout");
                return reply.code(504).send({ error: "LiteLLM upstream timeout" });
              }
              // 클라이언트가 먼저 끊은 경우 — 응답을 보낼 곳이 없으므로 조용히 종료
              aiApp.log.info("client disconnected — LiteLLM call aborted");
              return;
            }
            aiApp.log.error({ url: safeLogUrl, reason: describeFetchError(err) }, "LiteLLM upstream error");
            return reply.code(502).send({ error: "LiteLLM unreachable" });
          }

          // upstream 의 auth 실패가 클라이언트의 자동 logout 으로 잘못 해석되지 않게 502 로 매핑.
          // (클라는 401/403 을 자기 토큰 만료로 해석함)
          if (upstream.status === 401 || upstream.status === 403) {
            await upstream.body?.cancel().catch(() => {});
            aiApp.log.error(
              { status: upstream.status },
              "LiteLLM rejected the server credentials — check LITELLM_API_KEY",
            );
            return reply.code(502).send({ error: "LiteLLM upstream auth error" });
          }

          if (!upstream.ok) {
            await upstream.body?.cancel().catch(() => {});
            aiApp.log.error({ status: upstream.status }, "LiteLLM upstream returned non-2xx status");
            return reply.code(502).send({ error: "LiteLLM upstream error" });
          }

          // 본문 수신도 signal 및 최대 바이트 한도의 보호를 받는다.
          let text: string;
          try {
            text = await readBoundedResponseText(
              upstream,
              maxUpstreamResponseBytes,
              onUpstreamOverflow,
              controller.signal,
            );
          } catch (err) {
            if (err instanceof UpstreamResponseTooLargeError || abortCause === "oversize") {
              aiApp.log.error(
                { url: safeLogUrl, maxBytes: maxUpstreamResponseBytes },
                "LiteLLM upstream response exceeded size limit",
              );
              return reply.code(502).send({ error: "LiteLLM upstream response too large" });
            }
            if (controller.signal.aborted) {
              if (abortCause === "shutdown") {
                aiApp.log.info({ url: safeLogUrl }, "server shutdown while reading LiteLLM body");
                return reply.code(503).send({ error: "AI provider is shutting down" });
              }
              if (abortCause === "timeout") {
                aiApp.log.error({ url: safeLogUrl }, "LiteLLM upstream body timeout");
                return reply.code(504).send({ error: "LiteLLM upstream timeout" });
              }
              aiApp.log.info("client disconnected while reading LiteLLM body");
              return;
            }
            aiApp.log.error({ url: safeLogUrl, reason: describeFetchError(err) }, "LiteLLM body read error");
            return reply.code(502).send({ error: "LiteLLM unreachable" });
          }

          let parsed: unknown;
          try {
            parsed = JSON.parse(text);
          } catch {
            aiApp.log.error({ status: upstream.status }, "LiteLLM upstream returned invalid JSON");
            return reply.code(502).send({ error: "LiteLLM upstream returned invalid JSON" });
          }
          if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
            aiApp.log.error({ status: upstream.status }, "LiteLLM upstream returned non-object JSON");
            return reply.code(502).send({ error: "LiteLLM upstream returned invalid JSON" });
          }

          return reply
            .code(upstream.status)
            .type("application/json; charset=utf-8")
            .send(JSON.stringify(parsed));
        } finally {
          inFlight -= 1;
          if (timer !== undefined) clearTimeout(timer);
          if (onClientClose) reply.raw.removeListener("close", onClientClose);
          if (onServerShutdown) {
            activeAborters.delete(onServerShutdown);
            opts.shutdownSignal?.removeEventListener("abort", onServerShutdown);
          }
        }
      },
    );
  });
}
