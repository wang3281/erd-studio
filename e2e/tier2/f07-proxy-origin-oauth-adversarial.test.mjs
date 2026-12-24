import assert from "node:assert/strict";
import { test } from "node:test";
import {
  getNonLoopbackIPv4,
  spawnServerExpectExit,
  startTestServer,
} from "../helpers/server-harness.mjs";

test("T2-F07-01: non-loopback X-Forwarded-Host spoof is rejected on CSRF origin check (403)", async () => {
  const nonLoopback = getNonLoopbackIPv4();
  assert.ok(nonLoopback, "Non-loopback IPv4 interface required for trustProxy: loopback test");

  const srv = await startTestServer({ host: nonLoopback });
  try {
    const res = await fetch(`${srv.url}/api/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-Host": "evil.example",
        Origin: "http://evil.example",
      },
      body: JSON.stringify({ password: srv.editPassword }),
    });
    assert.equal(
      res.status,
      403,
      "Non-loopback client must not bypass CSRF check by spoofing X-Forwarded-Host",
    );
  } finally {
    await srv.stop();
  }
});

test("T2-F07-02: non-loopback X-Forwarded-Proto spoof is rejected on CSRF origin check (403)", async () => {
  const nonLoopback = getNonLoopbackIPv4();
  assert.ok(nonLoopback, "Non-loopback IPv4 interface required for trustProxy: loopback test");

  const srv = await startTestServer({ host: nonLoopback });
  try {
    const res = await fetch(`${srv.url}/api/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-Proto": "https",
        Origin: `https://${nonLoopback}:${srv.port}`,
      },
      body: JSON.stringify({ password: srv.editPassword }),
    });
    assert.equal(
      res.status,
      403,
      "Non-loopback client must not bypass CSRF check by spoofing X-Forwarded-Proto",
    );
  } finally {
    await srv.stop();
  }
});

test("T2-F07-03: non-loopback spoofed X-Forwarded-Host/Proto do NOT poison OAuth redirect_uri", async () => {
  const nonLoopback = getNonLoopbackIPv4();
  assert.ok(nonLoopback, "Non-loopback IPv4 interface required for trustProxy: loopback test");

  const srv = await startTestServer({
    host: nonLoopback,
    env: {
      GITHUB_OAUTH_CLIENT_ID: "cid",
      GITHUB_OAUTH_CLIENT_SECRET: "csecret",
    },
  });
  try {
    const res = await fetch(`${srv.url}/api/auth/oauth/github/start`, {
      redirect: "manual",
      headers: {
        "X-Forwarded-Host": "evil.example",
        "X-Forwarded-Proto": "https",
      },
    });
    assert.equal(res.status, 302);
    const loc = new URL(res.headers.get("location"));
    assert.equal(
      loc.searchParams.get("redirect_uri"),
      `${srv.url}/api/auth/oauth/github/callback`,
      "Spoofed proxy headers from non-loopback client must not poison OAuth redirect_uri",
    );
  } finally {
    await srv.stop();
  }
});

test("T2-F07-04: APP_BASE_URL defeats spoofed X-Forwarded-Host/Proto even from loopback", async () => {
  const srv = await startTestServer({
    env: {
      APP_BASE_URL: "https://erd.example.com",
      GITHUB_OAUTH_CLIENT_ID: "cid",
      GITHUB_OAUTH_CLIENT_SECRET: "csecret",
    },
  });
  try {
    const spoofedLogin = await fetch(`${srv.url}/api/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-Host": "evil.example",
        "X-Forwarded-Proto": "http",
        Origin: "http://evil.example",
      },
      body: JSON.stringify({ password: srv.editPassword }),
    });
    assert.equal(spoofedLogin.status, 403);

    const loopbackOrigin = await fetch(`${srv.url}/api/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: srv.url,
      },
      body: JSON.stringify({ password: srv.editPassword }),
    });
    assert.equal(loopbackOrigin.status, 403, "Localhost Origin must be rejected when APP_BASE_URL pins another origin");

    const oauthRes = await fetch(`${srv.url}/api/auth/oauth/github/start`, {
      redirect: "manual",
      headers: {
        "X-Forwarded-Host": "evil.example",
        "X-Forwarded-Proto": "http",
      },
    });
    assert.equal(oauthRes.status, 302);
    const loc = new URL(oauthRes.headers.get("location"));
    assert.equal(
      loc.searchParams.get("redirect_uri"),
      "https://erd.example.com/api/auth/oauth/github/callback",
    );
  } finally {
    await srv.stop();
  }
});

test("T2-F07-05: non-HTTP X-Forwarded-Proto (javascript/ftp) is sanitized or rejected even on loopback", async () => {
  const srv = await startTestServer({
    env: {
      GITHUB_OAUTH_CLIENT_ID: "cid",
      GITHUB_OAUTH_CLIENT_SECRET: "csecret",
    },
  });
  try {
    const oauthRes = await fetch(`${srv.url}/api/auth/oauth/github/start`, {
      redirect: "manual",
      headers: { "X-Forwarded-Proto": "javascript" },
    });
    if (oauthRes.status === 302) {
      const loc = new URL(oauthRes.headers.get("location"));
      const redir = loc.searchParams.get("redirect_uri") ?? "";
      assert.ok(
        /^https?:\/\//i.test(redir) && !redir.toLowerCase().startsWith("javascript:"),
        `OAuth redirect_uri must never adopt javascript: scheme, got "${redir}"`,
      );
    } else {
      assert.equal(oauthRes.status, 400);
    }

    const ftpLogin = await fetch(`${srv.url}/api/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-Proto": "ftp",
        Origin: `ftp://127.0.0.1:${srv.port}`,
      },
      body: JSON.stringify({ password: srv.editPassword }),
    });
    assert.equal(ftpLogin.status, 403, "Non-HTTP X-Forwarded-Proto must not match ftp:// Origin");
  } finally {
    await srv.stop();
  }
});

test("T2-F07-06: missing, null, malformed, or cross-origin Origin/Referer rejected with 403 across mutating routes", async () => {
  const srv = await startTestServer();
  try {
    const auth = await srv.loginAs(srv.editPassword);
    const badHeaderSets = [
      {},
      { Origin: "null" },
      { Origin: "not-a-valid-url" },
      { Referer: "https://evil.example/attack" },
    ];

    const targets = [
      { method: "POST", path: "/api/auth/login", body: JSON.stringify({ password: srv.editPassword }) },
      { method: "POST", path: "/api/auth/editor/logout", body: undefined },
      { method: "PUT", path: "/api/projects/x", body: JSON.stringify({ schema: { version: 1, name: "x", entities: [] } }) },
      { method: "DELETE", path: "/api/projects/x", body: undefined },
    ];

    for (const target of targets) {
      for (const badHeaders of badHeaderSets) {
        const headers = { Cookie: auth.cookieHeader, ...badHeaders };
        if (target.body) headers["Content-Type"] = "application/json";
        const res = await fetch(`${srv.url}${target.path}`, {
          method: target.method,
          headers,
          body: target.body,
        });
        assert.equal(
          res.status,
          403,
          `${target.method} ${target.path} with headers ${JSON.stringify(badHeaders)} must return 403, got ${res.status}`,
        );
      }
    }
  } finally {
    await srv.stop();
  }
});

test("T2-F07-07: startup rejects malformed APP_BASE_URL and embedded credentials in dev and prod", async () => {
  const invalidUrls = [
    "https://",
    "https://user:pass@erd.example.com",
    "http://user@127.0.0.1:3001",
    "javascript:alert(1)",
    "not-a-url",
  ];

  for (const badUrl of invalidUrls) {
    const res = await spawnServerExpectExit({ APP_BASE_URL: badUrl });
    assert.equal(res.timedOut, false, `Server should exit immediately for invalid APP_BASE_URL="${badUrl}"`);
    assert.notEqual(res.code, 0, `Expected non-zero exit for APP_BASE_URL="${badUrl}"`);
    assert.ok(res.stderr.trim().length > 0, `Expected diagnostic stderr for APP_BASE_URL="${badUrl}"`);
  }

  // Also test "https://" specifically in NODE_ENV=production (was bypassed by baseline startsWith("https://"))
  const prodMalformed = await spawnServerExpectExit({
    NODE_ENV: "production",
    APP_BASE_URL: "https://",
    COOKIE_SECURE: "true",
  });
  assert.equal(prodMalformed.timedOut, false);
  assert.notEqual(prodMalformed.code, 0);
});

test("T2-F07-08: production startup rejects HTTP APP_BASE_URL, COOKIE_SECURE=false, and half-configured OAuth", async () => {
  const cases = [
    {
      label: "HTTP APP_BASE_URL in production",
      env: { NODE_ENV: "production", APP_BASE_URL: "http://erd.example.com", COOKIE_SECURE: "true" },
    },
    {
      label: "COOKIE_SECURE=false in production",
      env: { NODE_ENV: "production", APP_BASE_URL: "https://erd.example.com", COOKIE_SECURE: "false" },
    },
    {
      label: "half-configured GitHub OAuth in production",
      env: {
        NODE_ENV: "production",
        APP_BASE_URL: "https://erd.example.com",
        COOKIE_SECURE: "true",
        GITHUB_OAUTH_CLIENT_ID: "only-id-no-secret",
      },
    },
  ];

  for (const c of cases) {
    const res = await spawnServerExpectExit(c.env);
    assert.equal(res.timedOut, false, `${c.label}: server must exit immediately`);
    assert.notEqual(res.code, 0, `${c.label}: expected non-zero exit code`);
  }
});
