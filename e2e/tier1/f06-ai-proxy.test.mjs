import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultCompletionPayload, startMockLiteLLM } from "../helpers/mock-http.mjs";
import { startTestServer } from "../helpers/server-harness.mjs";

const VALID_MESSAGES = [
  { role: "system", content: "Return valid JSON only." },
  { role: "user", content: "Infer relations for users(id PK) and orders(id PK, user_id INT)." },
];

test("T1-F06-01: valid admin AI completion forwards Bearer key and returns JSON without echoing API key", async () => {
  const apiKey = "sk-e2e-litellm-secret-42";
  const mock = await startMockLiteLLM({
    handler(_req, res) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify(
          defaultCompletionPayload(
            [
              {
                sourceEntityName: "orders",
                sourceColumnName: "user_id",
                targetEntityName: "users",
                targetColumnName: "id",
                cardinality: "N:1",
                reasoning: "FK naming match",
                confidence: "high",
              },
            ],
            "Found 1 FK",
          ),
        ),
      );
    },
  });
  let srv;
  try {
    srv = await startTestServer({
      env: {
        LITELLM_BASE_URL: mock.baseUrl,
        LITELLM_API_KEY: apiKey,
      },
    });
    const auth = await srv.loginAs(srv.adminPassword);
    assert.equal(auth.status, 200);

    const res = await fetch(`${srv.url}/api/ai/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: srv.url,
        Cookie: auth.cookieHeader,
      },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        messages: VALID_MESSAGES,
        temperature: 0.2,
        response_format: { type: "json_object" },
      }),
    });

    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /^application\/json\b/i);
    const rawText = await res.text();
    assert.ok(!rawText.includes(apiKey), "API key must never be echoed back to client");
    const data = JSON.parse(rawText);
    assert.ok(Array.isArray(data.choices) && data.choices.length === 1);

    assert.equal(mock.requests.length, 1);
    assert.equal(mock.requests[0].headers.authorization, `Bearer ${apiKey}`);
    assert.equal(mock.requests[0].body.model, "gpt-4o-mini");
  } finally {
    await srv?.stop();
    await mock.close();
  }
});

test("T1-F06-02: LITELLM_MODEL server-side pinning overrides client model", async () => {
  const mock = await startMockLiteLLM();
  let srv;
  try {
    srv = await startTestServer({
      env: {
        LITELLM_BASE_URL: mock.baseUrl,
        LITELLM_MODEL: "pinned-prod-model",
      },
    });
    const auth = await srv.loginAs(srv.adminPassword);
    assert.equal(auth.status, 200);

    const res = await fetch(`${srv.url}/api/ai/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: srv.url,
        Cookie: auth.cookieHeader,
      },
      body: JSON.stringify({
        model: "client-requested-other-model",
        messages: VALID_MESSAGES,
      }),
    });

    assert.equal(res.status, 200);
    assert.equal(mock.requests.length, 1);
    assert.equal(mock.requests[0].body.model, "pinned-prod-model");
  } finally {
    await srv?.stop();
    await mock.close();
  }
});

test("T1-F06-03: allowlisted body normalization enforces stream=false, n=1, and preserves valid fields", async () => {
  const mock = await startMockLiteLLM();
  let srv;
  try {
    srv = await startTestServer({
      env: { LITELLM_BASE_URL: mock.baseUrl },
    });
    const auth = await srv.loginAs(srv.adminPassword);
    const res = await fetch(`${srv.url}/api/ai/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: srv.url,
        Cookie: auth.cookieHeader,
      },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        messages: VALID_MESSAGES,
        temperature: 0.5,
        max_tokens: 256,
        response_format: { type: "json_object" },
      }),
    });

    assert.equal(res.status, 200);
    assert.equal(mock.requests.length, 1);
    const fwd = mock.requests[0].body;
    assert.equal(fwd.stream, false, "Proxy must force stream: false");
    assert.equal(fwd.n, 1, "Proxy must force n: 1");
    assert.equal(fwd.temperature, 0.5);
    assert.equal(fwd.max_tokens, 256);
    assert.deepEqual(fwd.response_format, { type: "json_object" });
    assert.deepEqual(fwd.messages, VALID_MESSAGES);
  } finally {
    await srv?.stop();
    await mock.close();
  }
});

test("T1-F06-04: unknown extra body keys are stripped before forwarding to LiteLLM", async () => {
  const mock = await startMockLiteLLM();
  let srv;
  try {
    srv = await startTestServer({
      env: { LITELLM_BASE_URL: mock.baseUrl },
    });
    const auth = await srv.loginAs(srv.adminPassword);
    const res = await fetch(`${srv.url}/api/ai/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: srv.url,
        Cookie: auth.cookieHeader,
      },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        messages: VALID_MESSAGES,
        api_base: "http://169.254.169.254/latest",
        api_key: "sk-hijack",
        tools: [{ type: "function", function: { name: "pwn" } }],
        tool_choice: "auto",
        extra_body: { evil: true },
        custom_llm_provider: "openai",
        metadata: { inject: 1 },
      }),
    });

    assert.equal(res.status, 200);
    assert.equal(mock.requests.length, 1);
    const fwd = mock.requests[0].body;
    for (const forbidden of [
      "api_base",
      "api_key",
      "tools",
      "tool_choice",
      "extra_body",
      "custom_llm_provider",
      "metadata",
    ]) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(fwd, forbidden),
        false,
        `Upstream body must not contain stripped field "${forbidden}"`,
      );
    }
  } finally {
    await srv?.stop();
    await mock.close();
  }
});

test("T1-F06-05: 20 sequential valid requests within default rate limit all succeed with 200", async () => {
  const mock = await startMockLiteLLM();
  let srv;
  try {
    srv = await startTestServer({
      env: { LITELLM_BASE_URL: mock.baseUrl },
    });
    const auth = await srv.loginAs(srv.adminPassword);
    for (let i = 1; i <= 20; i++) {
      const res = await fetch(`${srv.url}/api/ai/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: srv.url,
          Cookie: auth.cookieHeader,
        },
        body: JSON.stringify({
          model: "gpt-4o-mini",
          messages: [{ role: "user", content: `req-${i}` }],
        }),
      });
      assert.equal(res.status, 200, `Expected request ${i}/20 to succeed with 200, got ${res.status}`);
    }
    assert.equal(mock.requests.length, 20);
  } finally {
    await srv?.stop();
    await mock.close();
  }
});

test("T1-F06-06: 8 simultaneous requests within default LiteLLM concurrency cap complete cleanly", async () => {
  const mock = await startMockLiteLLM();
  let srv;
  try {
    srv = await startTestServer({
      env: { LITELLM_BASE_URL: mock.baseUrl },
    });
    const auth = await srv.loginAs(srv.adminPassword);
    mock.enableBarrier();

    const batch = Array.from({ length: 8 }, (_, idx) =>
      fetch(`${srv.url}/api/ai/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: srv.url,
          Cookie: auth.cookieHeader,
        },
        body: JSON.stringify({
          model: "gpt-4o-mini",
          messages: [{ role: "user", content: `concurrent-${idx}` }],
        }),
      }),
    );

    await mock.waitForInFlight(8, 4_000);
    assert.equal(mock.getInFlight(), 8);
    mock.releaseBarrier();

    const responses = await Promise.all(batch);
    for (const [idx, res] of responses.entries()) {
      assert.equal(res.status, 200, `Concurrent request ${idx} should return 200`);
    }

    // Confirm slots were released cleanly after batch completion
    const followUp = await fetch(`${srv.url}/api/ai/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: srv.url,
        Cookie: auth.cookieHeader,
      },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: "after-batch" }],
      }),
    });
    assert.equal(followUp.status, 200);
  } finally {
    await srv?.stop();
    await mock.close();
  }
});
