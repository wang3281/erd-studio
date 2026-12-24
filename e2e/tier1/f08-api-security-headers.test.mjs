import assert from "node:assert/strict";
import { test } from "node:test";
import { startMockLiteLLM } from "../helpers/mock-http.mjs";
import { startTestServer } from "../helpers/server-harness.mjs";

function assertApiSecurityHeaders(res, label) {
  const cc = (res.headers.get("cache-control") ?? "").toLowerCase();
  const xcto = (res.headers.get("x-content-type-options") ?? "").toLowerCase();
  assert.ok(
    cc.includes("no-store"),
    `${label}: expected Cache-Control to include "no-store", got ${JSON.stringify(res.headers.get("cache-control"))}`,
  );
  assert.equal(
    xcto,
    "nosniff",
    `${label}: expected X-Content-Type-Options: nosniff, got ${JSON.stringify(res.headers.get("x-content-type-options"))}`,
  );
}

test("T1-F08-01: /healthz returns 200 { ok: true } without authentication", async () => {
  const srv = await startTestServer();
  try {
    const res = await fetch(`${srv.url}/healthz`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
  } finally {
    await srv.stop();
  }
});

test("T1-F08-02: auth endpoints return Cache-Control: no-store and X-Content-Type-Options: nosniff", async () => {
  const srv = await startTestServer();
  try {
    const meRes = await fetch(`${srv.url}/api/auth/me`);
    assert.equal(meRes.status, 200);
    assertApiSecurityHeaders(meRes, "GET /api/auth/me");

    const login = await srv.loginAs(srv.editPassword);
    assert.equal(login.status, 200);
    assertApiSecurityHeaders(login.res, "POST /api/auth/login");

    const editorLogout = await fetch(`${srv.url}/api/auth/editor/logout`, {
      method: "POST",
      headers: { Origin: srv.url, Cookie: login.cookieHeader },
    });
    assert.equal(editorLogout.status, 200);
    assertApiSecurityHeaders(editorLogout, "POST /api/auth/editor/logout");

    const fullLogout = await fetch(`${srv.url}/api/auth/logout`, {
      method: "POST",
      headers: { Origin: srv.url },
    });
    assert.equal(fullLogout.status, 200);
    assertApiSecurityHeaders(fullLogout, "POST /api/auth/logout");
  } finally {
    await srv.stop();
  }
});

test("T1-F08-03: projects CRUD endpoints return security headers on list, put, get, and delete", async () => {
  const srv = await startTestServer();
  try {
    const auth = await srv.loginAs(srv.editPassword);
    const headers = {
      "Content-Type": "application/json",
      Origin: srv.url,
      Cookie: auth.cookieHeader,
    };

    const putRes = await fetch(`${srv.url}/api/projects/hdr-demo`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        schema: { version: 1, name: "hdr-demo", entities: [], relations: [], viewport: { x: 0, y: 0, zoom: 1 } },
      }),
    });
    assert.equal(putRes.status, 200);
    assertApiSecurityHeaders(putRes, "PUT /api/projects/hdr-demo");
    const etag = putRes.headers.get("etag");
    assert.ok(etag);

    const listRes = await fetch(`${srv.url}/api/projects`, { headers: { Cookie: auth.cookieHeader } });
    assert.equal(listRes.status, 200);
    assertApiSecurityHeaders(listRes, "GET /api/projects");

    const getRes = await fetch(`${srv.url}/api/projects/hdr-demo`, { headers: { Cookie: auth.cookieHeader } });
    assert.equal(getRes.status, 200);
    assertApiSecurityHeaders(getRes, "GET /api/projects/hdr-demo");

    const delRes = await fetch(`${srv.url}/api/projects/hdr-demo`, {
      method: "DELETE",
      headers: { Origin: srv.url, Cookie: auth.cookieHeader, "If-Match": etag },
    });
    assert.equal(delRes.status, 200);
    assertApiSecurityHeaders(delRes, "DELETE /api/projects/hdr-demo");
  } finally {
    await srv.stop();
  }
});

test("T1-F08-04: AI proxy endpoint returns security headers on 200", async () => {
  const mock = await startMockLiteLLM();
  let srv;
  try {
    srv = await startTestServer({ env: { LITELLM_BASE_URL: mock.baseUrl } });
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
        messages: [{ role: "user", content: "hello" }],
      }),
    });
    assert.equal(res.status, 200);
    assertApiSecurityHeaders(res, "POST /api/ai/chat/completions");
  } finally {
    await srv?.stop();
    await mock.close();
  }
});

test("T1-F08-05: OAuth endpoints return security headers on both 302 configured and 503 unconfigured", async () => {
  const configured = await startTestServer({
    env: {
      GITHUB_OAUTH_CLIENT_ID: "cid",
      GITHUB_OAUTH_CLIENT_SECRET: "csecret",
    },
  });
  let unconfigured;
  try {
    unconfigured = await startTestServer();
    const r302 = await fetch(`${configured.url}/api/auth/oauth/github/start`, { redirect: "manual" });
    assert.equal(r302.status, 302);
    assertApiSecurityHeaders(r302, "GET /api/auth/oauth/github/start (302)");

    const r503 = await fetch(`${unconfigured.url}/api/auth/oauth/github/start`, { redirect: "manual" });
    assert.equal(r503.status, 503);
    assertApiSecurityHeaders(r503, "GET /api/auth/oauth/github/start (503)");
  } finally {
    await unconfigured?.stop();
    await configured.stop();
  }
});

test("T1-F08-06: error responses (400, 401, 403, 404) on matched /api/* routes include security headers", async () => {
  const srv = await startTestServer();
  try {
    // 401 anonymous GET /api/projects
    const r401 = await fetch(`${srv.url}/api/projects`);
    assert.equal(r401.status, 401);
    assertApiSecurityHeaders(r401, "401 GET /api/projects");

    // 403 cross-origin POST /api/auth/login
    const r403 = await fetch(`${srv.url}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
      body: JSON.stringify({ password: srv.editPassword }),
    });
    assert.equal(r403.status, 403);
    assertApiSecurityHeaders(r403, "403 POST /api/auth/login");

    const auth = await srv.loginAs(srv.editPassword);

    // 404 on a MATCHED /api/* route (not an unmatched route)
    const r404 = await fetch(`${srv.url}/api/projects/nonexistent-project-id`, {
      headers: { Cookie: auth.cookieHeader },
    });
    assert.equal(r404.status, 404);
    assertApiSecurityHeaders(r404, "404 GET /api/projects/nonexistent-project-id");

    // 400 invalid schema PUT
    const r400 = await fetch(`${srv.url}/api/projects/bad-proj`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Origin: srv.url, Cookie: auth.cookieHeader },
      body: JSON.stringify({ schema: { version: 99, name: "bad-proj", entities: "nope" } }),
    });
    assert.equal(r400.status, 400);
    assertApiSecurityHeaders(r400, "400 PUT /api/projects/bad-proj");
  } finally {
    await srv.stop();
  }
});
