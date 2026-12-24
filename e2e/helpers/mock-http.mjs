import http from "node:http";

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export function defaultCompletionPayload(suggestions = [], summary = "Mock AI analysis") {
  return {
    id: "chatcmpl-e2e-mock",
    object: "chat.completion",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: JSON.stringify({ summary, suggestions }),
        },
        finish_reason: "stop",
      },
    ],
  };
}

/**
 * Local loopback mock LiteLLM HTTP server supporting:
 *  - full request inspection (method, url, headers, parsed JSON body)
 *  - barrier mode for exact concurrency-cap testing (8-slot saturation)
 *  - oversized Content-Length & chunked streaming responses (gracefully ignoring EPIPE/ECONNRESET)
 *  - hostile HTML/500 secret-leak and 401/403 upstream auth errors
 */
export async function startMockLiteLLM(options = {}) {
  const requests = [];
  let customHandler = options.handler ?? null;
  let inFlight = 0;
  let maxInFlightObserved = 0;

  let barrierActive = false;
  let barrierWaiters = [];
  let inFlightListeners = [];

  const notifyInFlight = () => {
    const listeners = inFlightListeners;
    inFlightListeners = [];
    for (const fn of listeners) fn(inFlight);
  };

  const server = http.createServer(async (req, res) => {
    // Ignore socket reset errors when upstream client aborts oversized/slow responses
    res.on("error", () => {});

    let rawBody = "";
    try {
      rawBody = await readBody(req);
    } catch {
      return;
    }

    let parsedBody = null;
    try {
      parsedBody = rawBody ? JSON.parse(rawBody) : null;
    } catch {
      parsedBody = null;
    }

    const record = {
      method: req.method,
      url: req.url,
      headers: { ...req.headers },
      rawBody,
      body: parsedBody,
      receivedAt: Date.now(),
    };
    requests.push(record);

    inFlight++;
    if (inFlight > maxInFlightObserved) maxInFlightObserved = inFlight;
    notifyInFlight();

    try {
      if (barrierActive) {
        await new Promise((resolve) => {
          const release = () => resolve();
          barrierWaiters.push(release);
          req.once("close", release);
        });
      }

      if (res.writableEnded || res.destroyed) return;

      if (typeof customHandler === "function") {
        await customHandler(req, res, record);
        return;
      }

      const payload = JSON.stringify(defaultCompletionPayload());
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(payload);
    } catch {
      if (!res.writableEnded && !res.destroyed) {
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end("mock internal error");
      }
    } finally {
      inFlight--;
      notifyInFlight();
    }
  });

  server.on("connection", (socket) => {
    socket.on("error", () => {});
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    port,
    url: baseUrl,
    baseUrl,
    requests,
    getInFlight: () => inFlight,
    getMaxInFlightObserved: () => maxInFlightObserved,
    setHandler(fn) {
      customHandler = fn;
    },
    reset() {
      requests.length = 0;
      maxInFlightObserved = 0;
      customHandler = null;
      barrierActive = false;
      const waiters = barrierWaiters;
      barrierWaiters = [];
      for (const w of waiters) w();
    },
    enableBarrier() {
      barrierActive = true;
    },
    releaseBarrier() {
      barrierActive = false;
      const waiters = barrierWaiters;
      barrierWaiters = [];
      for (const w of waiters) w();
    },
    async waitForInFlight(targetCount, timeoutMs = 4_000) {
      const deadline = Date.now() + timeoutMs;
      while (inFlight < targetCount) {
        if (Date.now() >= deadline) {
          throw new Error(`Timed out waiting for ${targetCount} in-flight mock LiteLLM requests (saw ${inFlight})`);
        }
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 25);
          inFlightListeners.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    },
    close() {
      barrierActive = false;
      const waiters = barrierWaiters;
      barrierWaiters = [];
      for (const w of waiters) w();
      if (!server.listening) return Promise.resolve();
      return new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    },
  };
}

/**
 * Writes an oversized JSON response (>2 MB) either with explicit Content-Length
 * or via chunked transfer encoding, ignoring EPIPE/ECONNRESET when client aborts.
 */
export function writeOversizedJsonResponse(res, { totalBytes = 3_500_000, chunked = false } = {}) {
  const prefix = '{"id":"big","choices":[{"message":{"role":"assistant","content":"';
  const suffix = '"}}]}';
  const padSize = Math.max(0, totalBytes - prefix.length - suffix.length);

  if (!chunked) {
    const body = prefix + "A".repeat(padSize) + suffix;
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(body),
    });
    res.end(body);
    return;
  }

  res.writeHead(200, {
    "Content-Type": "application/json",
    "Transfer-Encoding": "chunked",
  });
  res.write(prefix);
  const chunkStr = "B".repeat(65_536);
  let remaining = padSize;
  const pump = () => {
    while (remaining > 0 && !res.destroyed && !res.writableEnded) {
      const slice = remaining >= chunkStr.length ? chunkStr : "B".repeat(remaining);
      remaining -= slice.length;
      if (!res.write(slice)) {
        res.once("drain", pump);
        return;
      }
    }
    if (!res.destroyed && !res.writableEnded) {
      res.end(suffix);
    }
  };
  pump();
}

/**
 * Lightweight reverse proxy in front of a real server that can strip response
 * headers (e.g. ETag for F15/T3-06/T4-06) or intercept selected paths.
 */
export async function startReverseProxy(targetBaseUrl, { stripResponseHeaders = [], intercept } = {}) {
  const target = new URL(targetBaseUrl);
  const stripSet = new Set(stripResponseHeaders.map((h) => h.toLowerCase()));
  const log = [];

  const server = http.createServer(async (req, res) => {
    const bodyChunks = [];
    req.on("data", (c) => bodyChunks.push(c));
    await new Promise((resolve) => req.on("end", resolve));
    const reqBody = Buffer.concat(bodyChunks);

    if (typeof intercept === "function") {
      const handled = await intercept(req, res, reqBody);
      if (handled) {
        log.push({ method: req.method, url: req.url, intercepted: true });
        return;
      }
    }

    const fwdHeaders = { ...req.headers };
    // Preserve host if explicitly forwarding to a server configured with APP_BASE_URL,
    // otherwise align Host with target when target is loopback without APP_BASE_URL.
    if (!fwdHeaders.host) fwdHeaders.host = target.host;

    const upstreamReq = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        method: req.method,
        path: req.url,
        headers: fwdHeaders,
      },
      (upstreamRes) => {
        const resHeaders = {};
        for (const [k, v] of Object.entries(upstreamRes.headers)) {
          if (stripSet.has(k.toLowerCase())) continue;
          resHeaders[k] = v;
        }
        log.push({
          method: req.method,
          url: req.url,
          status: upstreamRes.statusCode,
          stripped: [...stripSet],
        });
        res.writeHead(upstreamRes.statusCode ?? 502, resHeaders);
        upstreamRes.pipe(res);
      },
    );

    upstreamReq.on("error", (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: `proxy error: ${err.message}` }));
      }
    });

    if (reqBody.length > 0) upstreamReq.write(reqBody);
    upstreamReq.end();
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  const { port } = server.address();
  const url = `http://127.0.0.1:${port}`;

  return {
    port,
    url,
    log,
    close() {
      if (!server.listening) return Promise.resolve();
      return new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    },
  };
}

/**
 * Cookie-jar + same-origin fetch adapter allowing client/src/core/{storage,auth,ai}
 * modules (which call fetch("/api/...")) to talk directly to a real spawned server.
 */
export function createClientFetchAdapter(baseUrl, options = {}) {
  const realFetch = globalThis.fetch.bind(globalThis);
  const cookies = new Map();
  const origin = options.origin ?? baseUrl;
  const omitOrigin = options.omitOrigin === true;
  const calls = [];

  const updateCookiesFromResponse = (res) => {
    const setCookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
    for (const raw of setCookies) {
      const parts = raw.split(";").map((p) => p.trim());
      const [pair, ...attrs] = parts;
      const eq = pair.indexOf("=");
      if (eq === -1) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      const maxAgeAttr = attrs.find((a) => /^max-age=/i.test(a));
      const maxAge = maxAgeAttr ? Number(maxAgeAttr.split("=")[1]) : null;
      if (value === "" || (maxAge !== null && maxAge <= 0)) {
        cookies.delete(name);
      } else {
        cookies.set(name, value);
      }
    }
  };

  const wrappedFetch = async (input, init = {}) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const resolvedUrl = rawUrl.startsWith("/") ? `${baseUrl}${rawUrl}` : rawUrl;

    const headers = new Headers(init.headers ?? {});
    if (!omitOrigin && !headers.has("origin")) {
      headers.set("origin", origin);
    }
    if (!headers.has("cookie") && cookies.size > 0) {
      const cookieStr = [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
      headers.set("cookie", cookieStr);
    }

    const callRecord = {
      url: resolvedUrl,
      path: rawUrl,
      method: (init.method ?? "GET").toUpperCase(),
      requestHeaders: Object.fromEntries(headers.entries()),
    };
    calls.push(callRecord);

    const res = await realFetch(resolvedUrl, { ...init, headers });
    callRecord.status = res.status;
    callRecord.responseHeaders = Object.fromEntries(res.headers.entries());
    updateCookiesFromResponse(res);
    return res;
  };

  return {
    fetch: wrappedFetch,
    cookies,
    calls,
    clearCookies() {
      cookies.clear();
    },
    getCookie(name) {
      return cookies.get(name);
    },
    install() {
      const previous = globalThis.fetch;
      globalThis.fetch = wrappedFetch;
      return () => {
        globalThis.fetch = previous;
      };
    },
  };
}
