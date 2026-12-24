import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { startMockLiteLLM, writeOversizedJsonResponse } from "../helpers/mock-http.mjs";
import { allocateFreePort, startTestServer } from "../helpers/server-harness.mjs";

const VALID_BODY = {
  model: "gpt-4o-mini",
  messages: [{ role: "user", content: "Analyze schema" }],
};

function postJsonExpectingEarlyResponse(
  urlStr,
  { headers = {}, payload, fallbackWriteDelayMs = 500, timeoutMs = 10_000 },
) {
  const url = new URL(urlStr);
  const bodyBuf = Buffer.from(JSON.stringify(payload), "utf8");
  return new Promise((resolve, reject) => {
    let settled = false;
    let gotResponse = false;
    let stopWriting = false;
    let pumpTimer = null;
    let pumpImmediate = null;
    let overallTimer = null;
    let req;

    const clearPump = () => {
      stopWriting = true;
      if (pumpTimer !== null) {
        clearTimeout(pumpTimer);
        pumpTimer = null;
      }
      if (pumpImmediate !== null) {
        clearImmediate(pumpImmediate);
        pumpImmediate = null;
      }
      if (req) {
        req.off("drain", pump);
      }
    };

    const cleanup = () => {
      clearPump();
      if (overallTimer !== null) {
        clearTimeout(overallTimer);
        overallTimer = null;
      }
      if (req && !req.destroyed) {
        req.destroy();
      }
    };

    const settleResolve = (value) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };

    const settleReject = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    let offset = 0;
    const CHUNK_SIZE = 32 * 1024;
    const pump = () => {
      pumpImmediate = null;
      if (stopWriting || gotResponse || req.destroyed || req.writableEnded) return;
      if (offset >= bodyBuf.length) {
        req.end();
        return;
      }
      const next = bodyBuf.subarray(offset, Math.min(offset + CHUNK_SIZE, bodyBuf.length));
      offset += next.length;
      if (req.write(next)) {
        pumpImmediate = setImmediate(pump);
      } else {
        req.once("drain", pump);
      }
    };

    req = http.request(
      {
        hostname: url.hostname,
        port: url.port ? Number(url.port) : undefined,
        path: `${url.pathname}${url.search}`,
        method: "POST",
        agent: false,
        headers: {
          "Content-Type": "application/json",
          ...headers,
          "Content-Length": String(bodyBuf.length),
          Connection: "close",
        },
      },
      (res) => {
        gotResponse = true;
        clearPump();
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          settleResolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
        res.on("close", () => {
          if (!settled && !res.complete) {
            settleReject(
              new Error(`HTTP response closed before completion (status=${res.statusCode ?? 0})`),
            );
          }
        });
        res.on("error", (err) => {
          settleReject(err);
        });
      },
    );

    overallTimer = setTimeout(() => {
      const timeoutErr = new Error(`Timed out after ${timeoutMs}ms waiting for HTTP response`);
      req.destroy(timeoutErr);
      settleReject(timeoutErr);
    }, timeoutMs);

    req.on("error", (err) => {
      if (gotResponse && (err.code === "EPIPE" || err.code === "ECONNRESET")) {
        // Server already began replying early (e.g. 413 with Connection: close) while
        // the write side closed; keep waiting for res "end" (or res "close"/"error")
        // so we strictly assert the actual HTTP status code and response body.
        return;
      }
      settleReject(err);
    });

    // Flush HTTP headers first (RFC 9112 §9.6) so servers enforcing Content-Length
    // bodyLimit can immediately reply 413 with a clean TCP FIN before unread body
    // bytes accumulate in the server receive buffer and trigger RST/EPIPE.
    req.flushHeaders();

    // Fallback for servers that read the request body before rejecting:
    // stream in chunks and stop immediately once response headers arrive.
    pumpTimer = setTimeout(() => {
      pumpTimer = null;
      pump();
    }, fallbackWriteDelayMs);
  });
}

test("T2-F06-01: cross-origin rejected (403) BEFORE auth (401/403 admin), while same-origin enforces auth", async () => {
  const mock = await startMockLiteLLM();
  let srv;
  try {
    srv = await startTestServer({ env: { LITELLM_BASE_URL: mock.baseUrl } });
    // 1. Unauthenticated cross-origin -> 403 same-origin (NOT 401!)
    const crossUnauth = await fetch(`${srv.url}/api/ai/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
      body: JSON.stringify(VALID_BODY),
    });
    assert.equal(crossUnauth.status, 403, "Cross-origin unauthenticated AI request must return 403 before auth");
    const crossBody = await crossUnauth.json();
    assert.match(crossBody.error ?? "", /same-origin/i);

    // 2. Unauthenticated missing Origin & Referer -> 403 same-origin
    const noOrigin = await fetch(`${srv.url}/api/ai/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(VALID_BODY),
    });
    assert.equal(noOrigin.status, 403);

    // 3. Editor session cross-origin -> 403 same-origin (not admin error)
    const editor = await srv.loginAs(srv.editPassword);
    const crossEditor = await fetch(`${srv.url}/api/ai/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://evil.example",
        Cookie: editor.cookieHeader,
      },
      body: JSON.stringify(VALID_BODY),
    });
    assert.equal(crossEditor.status, 403);
    assert.match((await crossEditor.json()).error ?? "", /same-origin/i);

    // 4. Same-origin unauthenticated -> 401; same-origin editor -> 403 admin/grant required
    const sameUnauth = await fetch(`${srv.url}/api/ai/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: srv.url },
      body: JSON.stringify(VALID_BODY),
    });
    assert.equal(sameUnauth.status, 401);

    const sameEditor = await fetch(`${srv.url}/api/ai/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: srv.url, Cookie: editor.cookieHeader },
      body: JSON.stringify(VALID_BODY),
    });
    assert.equal(sameEditor.status, 403);
    assert.match((await sameEditor.json()).error ?? "", /admin|grant/i);

    assert.equal(mock.requests.length, 0, "Mock LiteLLM must receive zero requests from rejected calls");
  } finally {
    await srv?.stop();
    await mock.close();
  }
});

test("T2-F06-02: malicious AI parameters (stream, n, temperature, max_tokens, response_format, unknown keys) are each independently blocked or clamped", async () => {
  const mock = await startMockLiteLLM();
  let srv;
  try {
    srv = await startTestServer({ env: { LITELLM_BASE_URL: mock.baseUrl } });
    const admin = await srv.loginAs(srv.adminPassword);
    const post = (extra) =>
      fetch(`${srv.url}/api/ai/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: srv.url, Cookie: admin.cookieHeader },
        body: JSON.stringify({
          model: "gpt-4o-mini",
          messages: [{ role: "user", content: "hi" }],
          ...extra,
        }),
      });

    // 1. stream: true -> must either reject 400 or force stream: false
    const rStream = await post({ stream: true });
    assert.ok(rStream.status === 400 || rStream.status === 200, `stream:true expected 400 or 200, got ${rStream.status}`);
    if (rStream.status === 200) {
      assert.equal(mock.requests.at(-1).body.stream, false, "Upstream stream must be forced false");
    }

    // 2. n: 50 -> must either reject 400 or force n: 1
    const rN = await post({ n: 50 });
    assert.ok(rN.status === 400 || rN.status === 200, `n:50 expected 400 or 200, got ${rN.status}`);
    if (rN.status === 200) {
      assert.equal(mock.requests.at(-1).body.n, 1, "Upstream n must be forced 1");
    }

    // 3. temperature: 99 -> must either reject 400 or clamp into [0, 2]
    const rTempHigh = await post({ temperature: 99 });
    assert.ok(rTempHigh.status === 400 || rTempHigh.status === 200, `temperature:99 expected 400 or 200, got ${rTempHigh.status}`);
    if (rTempHigh.status === 200) {
      const t = mock.requests.at(-1).body.temperature;
      assert.ok(typeof t === "number" && t >= 0 && t <= 2, `Expected clamped temperature in [0,2], got ${t}`);
    }

    // 4. temperature: -5 -> must either reject 400 or clamp to 0
    const rTempNeg = await post({ temperature: -5 });
    assert.ok(rTempNeg.status === 400 || rTempNeg.status === 200, `temperature:-5 expected 400 or 200, got ${rTempNeg.status}`);
    if (rTempNeg.status === 200) {
      assert.equal(mock.requests.at(-1).body.temperature, 0, "Negative temperature must be clamped to 0");
    }

    // 5. max_tokens: 999_999 -> must either reject 400 or clamp to server ceiling (<= 32,768)
    const rMaxTok = await post({ max_tokens: 999_999 });
    assert.ok(rMaxTok.status === 400 || rMaxTok.status === 200, `max_tokens:999999 expected 400 or 200, got ${rMaxTok.status}`);
    if (rMaxTok.status === 200) {
      const mt = mock.requests.at(-1).body.max_tokens;
      assert.ok(typeof mt === "number" && mt > 0 && mt <= 32_768, `Expected clamped max_tokens <= 32768, got ${mt}`);
    }

    // 6. response_format: { type: "json_schema", ... } -> must reject 400 or drop/strip json_schema
    const rFmt = await post({ response_format: { type: "json_schema", json_schema: { name: "x" } } });
    assert.ok(rFmt.status === 400 || rFmt.status === 200, `response_format json_schema expected 400 or 200, got ${rFmt.status}`);
    if (rFmt.status === 200) {
      assert.notEqual(mock.requests.at(-1).body.response_format?.type, "json_schema");
    }

    // 7. Unknown/SSRF/tool-injection keys (api_base, tools) -> must reject 400 or strip completely
    const rUnknown = await post({
      api_base: "http://169.254.169.254",
      tools: [{ type: "function", function: { name: "exfiltrate" } }],
    });
    assert.ok(rUnknown.status === 400 || rUnknown.status === 200, `unknown keys expected 400 or 200, got ${rUnknown.status}`);
    if (rUnknown.status === 200) {
      const fwd = mock.requests.at(-1).body;
      assert.equal(Object.prototype.hasOwnProperty.call(fwd, "api_base"), false, "Unknown key api_base must be stripped");
      assert.equal(Object.prototype.hasOwnProperty.call(fwd, "tools"), false, "Unknown key tools must be stripped");
    }
  } finally {
    await srv?.stop();
    await mock.close();
  }
});

test("T2-F06-03: invalid messages structure, disallowed roles, excessive count, and oversized chars rejected", async () => {
  const mock = await startMockLiteLLM();
  let srv;
  try {
    srv = await startTestServer({ env: { LITELLM_BASE_URL: mock.baseUrl } });
    const admin = await srv.loginAs(srv.adminPassword);
    const post = (payload) =>
      fetch(`${srv.url}/api/ai/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: srv.url, Cookie: admin.cookieHeader },
        body: JSON.stringify(payload),
      });

    const badPayloads = [
      { model: "gpt-4o-mini" },
      { model: "gpt-4o-mini", messages: [] },
      { model: "gpt-4o-mini", messages: [{ role: "tool", content: "x" }] },
      { model: "gpt-4o-mini", messages: [{ role: "function", content: "x" }] },
      { model: "gpt-4o-mini", messages: [{ role: "user", content: [{ type: "text", text: "x" }] }] },
      { model: "gpt-4o-mini", messages: Array.from({ length: 200 }, (_, i) => ({ role: "user", content: `m${i}` })) },
    ];

    for (const [idx, payload] of badPayloads.entries()) {
      const res = await post(payload);
      assert.equal(res.status, 400, `Payload #${idx} should return 400, got ${res.status}`);
    }

    // Layer 1: Application-level maxPromptChars cap (200,000 chars, below 1 MiB routeBodyLimit)
    const overPromptRes = await post({
      model: "gpt-4o-mini",
      messages: [{ role: "user", content: "X".repeat(250_000) }],
    });
    assert.equal(
      overPromptRes.status,
      413,
      `Oversized prompt (250k chars > 200k maxPromptChars) must return 413, got ${overPromptRes.status}`,
    );
    const overPromptBody = await overPromptRes.json();
    assert.ok(
      typeof overPromptBody?.error === "string" && overPromptBody.error.length > 0,
      "413 prompt rejection must return non-empty JSON error message",
    );

    // Layer 2: Fastify route bodyLimit (1 MiB) early rejection for 1.5 MB payload
    // Uses flushHeaders + response-gated fallback pump so we always receive and strictly
    // assert the real HTTP 413 response (never silently passing on socket EPIPE/ECONNRESET).
    const overBodyLimitRes = await postJsonExpectingEarlyResponse(`${srv.url}/api/ai/chat/completions`, {
      headers: { Origin: srv.url, Cookie: admin.cookieHeader },
      payload: {
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: "X".repeat(1_500_000) }],
      },
    });
    assert.equal(
      overBodyLimitRes.statusCode,
      413,
      `Oversized request body (1.5 MB > 1 MiB routeBodyLimit) must return 413, got ${overBodyLimitRes.statusCode}`,
    );
    assert.doesNotThrow(
      () => JSON.parse(overBodyLimitRes.body),
      `413 routeBodyLimit response must return valid JSON, got: ${overBodyLimitRes.body.slice(0, 120)}`,
    );
    assert.equal(mock.requests.length, 0);
  } finally {
    await srv?.stop();
    await mock.close();
  }
});

test("T2-F06-04: unsafe model names rejected with 400 when LITELLM_MODEL is unset", async () => {
  const mock = await startMockLiteLLM();
  let srv;
  try {
    srv = await startTestServer({ env: { LITELLM_BASE_URL: mock.baseUrl } });
    const admin = await srv.loginAs(srv.adminPassword);
    for (const badModel of [
      "../../etc/passwd",
      "gpt-4\r\nX-Inject: 1",
      "bad model with spaces",
      "a".repeat(300),
    ]) {
      const res = await fetch(`${srv.url}/api/ai/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: srv.url, Cookie: admin.cookieHeader },
        body: JSON.stringify({ model: badModel, messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(res.status, 400, `Expected 400 for unsafe model "${badModel.slice(0, 40)}", got ${res.status}`);
    }
    assert.equal(mock.requests.length, 0);
  } finally {
    await srv?.stop();
    await mock.close();
  }
});

test("T2-F06-05: per-principal/IP rate limit rejects 21st request within 1 minute with 429", async () => {
  const mock = await startMockLiteLLM();
  let srv;
  try {
    srv = await startTestServer({ env: { LITELLM_BASE_URL: mock.baseUrl } });
    const admin = await srv.loginAs(srv.adminPassword);
    for (let i = 1; i <= 20; i++) {
      const res = await fetch(`${srv.url}/api/ai/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: srv.url, Cookie: admin.cookieHeader },
        body: JSON.stringify({ model: "gpt-4o-mini", messages: [{ role: "user", content: `n-${i}` }] }),
      });
      assert.equal(res.status, 200, `Expected req ${i}/20 to succeed`);
    }

    const r21 = await fetch(`${srv.url}/api/ai/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: srv.url, Cookie: admin.cookieHeader },
      body: JSON.stringify({ model: "gpt-4o-mini", messages: [{ role: "user", content: "n-21" }] }),
    });
    assert.equal(r21.status, 429, `Expected 21st request to be rate-limited (429), got ${r21.status}`);
    assert.equal(mock.requests.length, 20, "Rate-limited 21st request must not reach LiteLLM");
  } finally {
    await srv?.stop();
    await mock.close();
  }
});

test("T2-F06-06: concurrency cap rejects 9th simultaneous request (429/503) and releases slots on completion/error", async () => {
  const mock = await startMockLiteLLM();
  let srv;
  try {
    srv = await startTestServer({ env: { LITELLM_BASE_URL: mock.baseUrl } });
    const admin = await srv.loginAs(srv.adminPassword);
    mock.enableBarrier();

    const makeReq = (tag, signal) =>
      fetch(`${srv.url}/api/ai/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: srv.url, Cookie: admin.cookieHeader },
        body: JSON.stringify({ model: "gpt-4o-mini", messages: [{ role: "user", content: tag }] }),
        signal,
      });

    const inflight = Array.from({ length: 8 }, (_, i) => makeReq(`slot-${i}`));
    try {
      await mock.waitForInFlight(8, 4_000);

      // 9th concurrent request must fail fast with 429 or 503 (never reach barrier and hang)
      let ninth;
      try {
        ninth = await makeReq("slot-overflow", AbortSignal.timeout(1_500));
      } catch (err) {
        assert.fail(
          `9th simultaneous AI request was NOT rejected by concurrency cap (timed out on upstream barrier; inFlight=${mock.getInFlight()}): ${err.message}`,
        );
      }
      assert.ok(
        ninth.status === 429 || ninth.status === 503,
        `Expected 9th simultaneous AI request to return 429 or 503, got ${ninth.status}`,
      );
      assert.equal(mock.getInFlight(), 8, "9th request must not reach upstream LiteLLM");

      mock.releaseBarrier();
      const settled = await Promise.all(inflight);
      for (const r of settled) assert.equal(r.status, 200);

      const tenth = await makeReq("after-release");
      assert.equal(tenth.status, 200, "Concurrency slots must be released after completion");
    } finally {
      mock.releaseBarrier();
      await Promise.allSettled(inflight);
    }
  } finally {
    await srv?.stop();
    await mock.close();
  }
});

test("T2-F06-07: oversized upstream response (>2 MB) rejected with 502 JSON for both Content-Length and chunked", async () => {
  const mock = await startMockLiteLLM();
  let srv;
  try {
    srv = await startTestServer({ env: { LITELLM_BASE_URL: mock.baseUrl } });
    const admin = await srv.loginAs(srv.adminPassword);

    for (const chunked of [false, true]) {
      mock.setHandler((_req, res) => {
        writeOversizedJsonResponse(res, { totalBytes: 5_500_000, chunked });
      });

      const res = await fetch(`${srv.url}/api/ai/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: srv.url, Cookie: admin.cookieHeader },
        body: JSON.stringify(VALID_BODY),
      });

      assert.equal(
        res.status,
        502,
        `Oversized upstream response (chunked=${chunked}) must return 502, got ${res.status}`,
      );
      assert.match(res.headers.get("content-type") ?? "", /^application\/json\b/i);
    }
  } finally {
    await srv?.stop();
    await mock.close();
  }
});

test("T2-F06-08: upstream HTML/500 secret leak sanitization, 401/403 mapping, and unreachable upstream handling", async () => {
  const mock = await startMockLiteLLM();
  let srv;
  try {
    srv = await startTestServer({ env: { LITELLM_BASE_URL: mock.baseUrl } });
    const admin = await srv.loginAs(srv.adminPassword);
    const send = () =>
      fetch(`${srv.url}/api/ai/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: srv.url, Cookie: admin.cookieHeader },
        body: JSON.stringify(VALID_BODY),
      });

    // 1. Upstream 500, 400, and 422 secret leaks must all be sanitized to JSON without reflecting secrets
    for (const upstreamCode of [500, 400, 422]) {
      mock.setHandler((_req, res) => {
        res.writeHead(upstreamCode, { "Content-Type": "text/plain" });
        res.end(
          `Upstream error ${upstreamCode}: SECRET_UPSTREAM_400_KEY SECRET_UPSTREAM_KEY_999 at http://10.99.88.77:4000/internal`,
        );
      });
      const rErr = await send();
      assert.equal(rErr.status, 502, `Upstream ${upstreamCode} must map to sanitized 502, got ${rErr.status}`);
      assert.match(rErr.headers.get("content-type") ?? "", /^application\/json\b/i);
      const textErr = await rErr.text();
      assert.doesNotThrow(() => JSON.parse(textErr), `Upstream ${upstreamCode} response must be valid JSON`);
      assert.ok(!textErr.includes("SECRET_UPSTREAM_400_KEY"), `Upstream ${upstreamCode} leaked SECRET_UPSTREAM_400_KEY`);
      assert.ok(!textErr.includes("SECRET_UPSTREAM_KEY_999"), `Upstream ${upstreamCode} leaked upstream secret`);
      assert.ok(!textErr.includes("10.99.88.77"), `Upstream ${upstreamCode} leaked internal upstream IP`);
    }

    // 2. Upstream 200 text/html XSS -> must return valid sanitized JSON without raw HTML
    mock.setHandler((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<html><body><script>alert(1)</script></body></html>");
    });
    const rHtml = await send();
    assert.match(rHtml.headers.get("content-type") ?? "", /^application\/json\b/i);
    const textHtml = await rHtml.text();
    assert.doesNotThrow(
      () => JSON.parse(textHtml),
      `Sanitized 200 text/html proxy response must be valid JSON, got: ${textHtml.slice(0, 120)}`,
    );
    assert.ok(!textHtml.includes("<script>"), "Proxy must never reflect raw upstream HTML/script");

    // 3. Upstream 401 and 403 -> 502 auth error
    for (const upstreamCode of [401, 403]) {
      mock.setHandler((_req, res) => {
        res.writeHead(upstreamCode, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "bad key" }));
      });
      const rAuth = await send();
      assert.equal(rAuth.status, 502);
      const bodyAuth = await rAuth.json();
      assert.match(bodyAuth.error ?? "", /auth/i);
    }
  } finally {
    await srv?.stop();
    await mock.close();
  }

  // 4. Unreachable upstream port -> 502 JSON
  const deadPort = await allocateFreePort("127.0.0.1");
  const srvDead = await startTestServer({ env: { LITELLM_BASE_URL: `http://127.0.0.1:${deadPort}` } });
  try {
    const admin = await srvDead.loginAs(srvDead.adminPassword);
    const rDead = await fetch(`${srvDead.url}/api/ai/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: srvDead.url, Cookie: admin.cookieHeader },
      body: JSON.stringify(VALID_BODY),
    });
    assert.equal(rDead.status, 502);
    assert.match(rDead.headers.get("content-type") ?? "", /^application\/json\b/i);
  } finally {
    await srvDead.stop();
  }
});
