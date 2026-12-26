import assert from "node:assert/strict";
import { test } from "node:test";
import { startMockLiteLLM } from "../helpers/mock-http.mjs";
import { startTestServer } from "../helpers/server-harness.mjs";

function assertSecurityHeaders(res, ctx) {
  const cc = (res.headers.get("cache-control") ?? "").toLowerCase();
  const xcto = (res.headers.get("x-content-type-options") ?? "").toLowerCase();
  assert.ok(cc.includes("no-store"), `${ctx}: expected Cache-Control: no-store, got ${res.headers.get("cache-control")}`);
  assert.equal(xcto, "nosniff", `${ctx}: expected X-Content-Type-Options: nosniff, got ${res.headers.get("x-content-type-options")}`);
}

test("T2-F08-01: 429 login rate-limit responses carry Cache-Control: no-store and X-Content-Type-Options: nosniff", async () => {
  const srv = await startTestServer();
  try {
    for (let i = 0; i < 10; i++) {
      const r = await fetch(`${srv.url}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: srv.url },
        body: JSON.stringify({ password: "wrong-password" }),
      });
      assert.equal(r.status, 401);
    }
    const r429 = await fetch(`${srv.url}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: srv.url },
      body: JSON.stringify({ password: "wrong-password" }),
    });
    assert.equal(r429.status, 429);
    assertSecurityHeaders(r429, "429 POST /api/auth/login");
  } finally {
    await srv.stop();
  }
});

test("T2-F08-02: 409 conflict and 428 precondition-required project responses carry security headers", async () => {
  const srv = await startTestServer();
  try {
    const auth = await srv.loginAs(srv.editPassword);
    const schema = { version: 1, name: "hdr-conf", entities: [] };
    const put1 = await fetch(`${srv.url}/api/projects/hdr-conf`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Origin: srv.url, Cookie: auth.cookieHeader, "If-None-Match": "*" },
      body: JSON.stringify({ schema }),
    });
    assert.equal(put1.status, 200);

    const r409 = await fetch(`${srv.url}/api/projects/hdr-conf`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Origin: srv.url, Cookie: auth.cookieHeader, "If-None-Match": "*" },
      body: JSON.stringify({ schema }),
    });
    assert.equal(r409.status, 409);
    assertSecurityHeaders(r409, "409 PUT /api/projects/hdr-conf");

    const r428 = await fetch(`${srv.url}/api/projects/hdr-conf`, {
      method: "DELETE",
      headers: { Origin: srv.url, Cookie: auth.cookieHeader },
    });
    assert.equal(r428.status, 428);
    assertSecurityHeaders(r428, "428 DELETE /api/projects/hdr-conf");
  } finally {
    await srv.stop();
  }
});

test("T2-F08-03: 413 payload-too-large response on PUT /api/projects/:name carries security headers", async () => {
  const srv = await startTestServer();
  try {
    const auth = await srv.loginAs(srv.editPassword);
    const bigSchema = {
      version: 1,
      name: "big-hdr",
      entities: [{ id: "e1", name: "t", comment: "A".repeat(16_100_000), position: { x: 0, y: 0 }, width: 220, height: 60, columns: [] }],
    };
    const r413 = await fetch(`${srv.url}/api/projects/big-hdr`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Origin: srv.url, Cookie: auth.cookieHeader },
      body: JSON.stringify({ schema: bigSchema }),
    });
    assert.equal(r413.status, 413);
    assertSecurityHeaders(r413, "413 PUT /api/projects/big-hdr");
  } finally {
    await srv.stop();
  }
});

test("T2-F08-04: 502 upstream failure and 503 unconfigured AI proxy responses carry security headers", async () => {
  const mock = await startMockLiteLLM({
    handler(_req, res) {
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end("boom");
    },
  });
  let srv502;
  let srv503;
  try {
    srv502 = await startTestServer({ env: { LITELLM_BASE_URL: mock.baseUrl } });
    srv503 = await startTestServer();
    const a1 = await srv502.loginAs(srv502.adminPassword);
    const r502 = await fetch(`${srv502.url}/api/ai/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: srv502.url, Cookie: a1.cookieHeader },
      body: JSON.stringify({ model: "gpt-4o-mini", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(r502.status, 502);
    assertSecurityHeaders(r502, "502 POST /api/ai/chat/completions");

    const a2 = await srv503.loginAs(srv503.adminPassword);
    const r503 = await fetch(`${srv503.url}/api/ai/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: srv503.url, Cookie: a2.cookieHeader },
      body: JSON.stringify({ model: "gpt-4o-mini", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(r503.status, 503);
    assertSecurityHeaders(r503, "503 POST /api/ai/chat/completions");
  } finally {
    await srv503?.stop();
    await srv502?.stop();
    await mock.close();
  }
});

test("T2-F08-05: OAuth 400 invalid-state callback carries security headers", async () => {
  const srv = await startTestServer({
    env: {
      GITHUB_OAUTH_CLIENT_ID: "cid",
      GITHUB_OAUTH_CLIENT_SECRET: "csecret",
    },
  });
  try {
    const res = await fetch(`${srv.url}/api/auth/oauth/github/callback?code=abc&state=xyz`);
    assert.equal(res.status, 400);
    assertSecurityHeaders(res, "400 GET /api/auth/oauth/github/callback");
  } finally {
    await srv.stop();
  }
});

test("T2-F08-06: /api/auth/me never emits cacheable directives (public/max-age) on GET or HEAD", async () => {
  const srv = await startTestServer();
  try {
    for (const method of ["GET", "HEAD"]) {
      const res = await fetch(`${srv.url}/api/auth/me`, { method });
      assert.equal(res.status, 200);
      const cc = (res.headers.get("cache-control") ?? "").toLowerCase();
      assert.ok(cc.includes("no-store"), `${method} /api/auth/me must include no-store`);
      assert.ok(!cc.includes("public"), `${method} /api/auth/me must never set public caching`);
      assert.ok(!/max-age=[1-9]/.test(cc), `${method} /api/auth/me must never set positive max-age`);
      assert.equal((res.headers.get("x-content-type-options") ?? "").toLowerCase(), "nosniff");
    }
  } finally {
    await srv.stop();
  }
});
