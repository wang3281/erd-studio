import assert from "node:assert/strict";
import { test } from "node:test";
import { getNonLoopbackIPv4, startTestServer } from "../helpers/server-harness.mjs";

test("T1-F07-01: same-origin login succeeds via Origin header on loopback", async () => {
  const srv = await startTestServer();
  try {
    const res = await fetch(`${srv.url}/api/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: srv.url,
      },
      body: JSON.stringify({ password: srv.editPassword }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body, { ok: true, role: "editor" });
  } finally {
    await srv.stop();
  }
});

test("T1-F07-02: same-origin login falls back to Referer header when Origin is absent", async () => {
  const srv = await startTestServer();
  try {
    const res = await fetch(`${srv.url}/api/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Referer: `${srv.url}/workspace/editor`,
      },
      body: JSON.stringify({ password: srv.editPassword }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.role, "editor");
  } finally {
    await srv.stop();
  }
});

test("T1-F07-03: APP_BASE_URL pins same-origin verification for Origin and Referer", async () => {
  const srv = await startTestServer({
    env: { APP_BASE_URL: "https://erd.example.com" },
  });
  try {
    const byOrigin = await fetch(`${srv.url}/api/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://erd.example.com",
      },
      body: JSON.stringify({ password: srv.editPassword }),
    });
    assert.equal(byOrigin.status, 200);

    const byReferer = await fetch(`${srv.url}/api/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Referer: "https://erd.example.com/app",
      },
      body: JSON.stringify({ password: srv.editPassword }),
    });
    assert.equal(byReferer.status, 200);
  } finally {
    await srv.stop();
  }
});

test("T1-F07-04: OAuth /start uses APP_BASE_URL for redirect_uri and normalizes trailing slash", async () => {
  const srv = await startTestServer({
    env: {
      APP_BASE_URL: "https://erd.example.com/",
      GITHUB_OAUTH_CLIENT_ID: "e2e-client-id",
      GITHUB_OAUTH_CLIENT_SECRET: "e2e-client-secret",
    },
  });
  try {
    const res = await fetch(`${srv.url}/api/auth/oauth/github/start`, {
      redirect: "manual",
    });
    assert.equal(res.status, 302);
    const location = res.headers.get("location");
    assert.ok(location, "OAuth start must set Location header");

    const redirectUrl = new URL(location);
    assert.equal(redirectUrl.origin, "https://github.com");
    assert.equal(redirectUrl.pathname, "/login/oauth/authorize");
    assert.equal(
      redirectUrl.searchParams.get("redirect_uri"),
      "https://erd.example.com/api/auth/oauth/github/callback",
    );

    const setCookies = res.headers.getSetCookie();
    assert.ok(
      setCookies.some((c) => c.startsWith("__Host-erd-flow=") && c.includes("; Secure")),
      `Expected a Secure erd-flow cookie on OAuth start, got ${JSON.stringify(setCookies)}`,
    );
  } finally {
    await srv.stop();
  }
});

test("T1-F07-05: production startup succeeds with valid HTTPS APP_BASE_URL and COOKIE_SECURE=true", async () => {
  const srv = await startTestServer({
    env: {
      NODE_ENV: "production",
      APP_BASE_URL: "https://erd.example.com",
      COOKIE_SECURE: "true",
    },
  });
  try {
    const res = await fetch(`${srv.url}/healthz`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
  } finally {
    await srv.stop();
  }
});

test("T1-F07-06: non-loopback bound server accepts genuine same-origin and builds matching OAuth redirect_uri", async () => {
  const nonLoopback = getNonLoopbackIPv4();
  assert.ok(nonLoopback, "Expected a non-loopback IPv4 interface on host for trustProxy verification");

  const srv = await startTestServer({
    host: nonLoopback,
    env: {
      GITHUB_OAUTH_CLIENT_ID: "e2e-client-id",
      GITHUB_OAUTH_CLIENT_SECRET: "e2e-client-secret",
    },
  });
  try {
    const loginRes = await fetch(`${srv.url}/api/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: srv.url,
      },
      body: JSON.stringify({ password: srv.editPassword }),
    });
    assert.equal(loginRes.status, 200);

    const oauthRes = await fetch(`${srv.url}/api/auth/oauth/github/start`, {
      redirect: "manual",
    });
    assert.equal(oauthRes.status, 302);
    const location = new URL(oauthRes.headers.get("location"));
    assert.equal(
      location.searchParams.get("redirect_uri"),
      `${srv.url}/api/auth/oauth/github/callback`,
    );
  } finally {
    await srv.stop();
  }
});
