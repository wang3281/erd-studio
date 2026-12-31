import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify, { type FastifyRequest } from "fastify";
import {
  constantTimeEquals,
  createLoginRateLimiter,
  ensureAdmin,
  ensureEditor,
  isSameOriginRequest,
  parseCookieHeader,
  registerAuth,
  resolveRequestOrigin,
} from "../auth.js";

const SAME_ORIGIN_HEADERS = {
  host: "localhost:3001",
  origin: "http://localhost:3001",
};

test("만료된 다른 IP의 엔트리는 다음 check 호출에서 정리된다 (메모리 누적 방지)", () => {
  let now = 1_000;
  const limiter = createLoginRateLimiter({ windowMs: 100, maxAttempts: 3, now: () => now });

  limiter.check("ip-1");
  assert.equal(limiter.size(), 1);

  now += 101; // ip-1 윈도우 만료, ip-1은 다시 오지 않음
  limiter.check("ip-2");
  assert.equal(limiter.size(), 1, "만료된 ip-1 엔트리가 회수되지 않고 누적됨");
});

test("전역 sweep 게이트와 무관하게 자기 엔트리의 윈도우 만료는 즉시 반영된다 (lazy 만료)", () => {
  // 게이트 주기와 엔트리 만료가 어긋나는 시나리오:
  // t=0 에 게이트가 갱신되고(t=100 예정), t=50 에 만든 엔트리는 t=150 만료 —
  // t=160 시점엔 게이트(t=220)가 아직 멀었어도 만료된 자기 엔트리는 무시돼야 한다.
  let now = 0;
  const limiter = createLoginRateLimiter({ windowMs: 100, maxAttempts: 2, now: () => now });

  limiter.check("ip-a"); // t=0: 게이트 소비 → 다음 sweep 은 t>=100

  now = 50;
  assert.equal(limiter.check("ip-b"), true);
  assert.equal(limiter.check("ip-b"), true);
  assert.equal(limiter.check("ip-b"), false, "maxAttempts 도달 — 차단");

  now = 120; // 게이트 발화(>=100) → sweep, ip-b(만료 t=150 전)는 생존, 게이트 t=220 으로
  limiter.check("ip-a");

  now = 160; // ip-b 만료(150) 지남, 그러나 게이트(220)는 아직
  assert.equal(limiter.check("ip-b"), true, "sweep 이 안 돌아도 만료된 자기 엔트리는 리셋되어야 함");
});

test("rate limit 동작 보존: maxAttempts 초과 차단, 윈도우 경과 후 재허용", () => {
  let now = 1_000;
  const limiter = createLoginRateLimiter({ windowMs: 100, maxAttempts: 3, now: () => now });

  assert.equal(limiter.check("ip-1"), true);
  assert.equal(limiter.check("ip-1"), true);
  assert.equal(limiter.check("ip-1"), true);
  assert.equal(limiter.check("ip-1"), false, "4번째 시도는 차단되어야 함");

  now += 101; // 윈도우 만료
  assert.equal(limiter.check("ip-1"), true, "윈도우 경과 후에는 다시 허용");
});

test("successful logins do not consume the failed-login rate limit", async () => {
  const app = Fastify();
  registerAuth(app, { editPassword: "edit", adminPassword: "admin" });
  await app.ready();
  try {
    for (let i = 0; i < 12; i += 1) {
      const res = await app.inject({
        method: "POST",
        url: "/auth/login",
        headers: SAME_ORIGIN_HEADERS,
        payload: { password: "edit" },
      });
      assert.equal(res.statusCode, 200);
    }
  } finally {
    await app.close();
  }
});

test("successful editor login does not clear failed admin attempts", async () => {
  const app = Fastify();
  registerAuth(app, { editPassword: "edit", adminPassword: "admin" });
  await app.ready();
  try {
    const remoteAddress = "198.51.100.10";
    for (let i = 0; i < 9; i += 1) {
      const bad = await app.inject({
        method: "POST",
        url: "/auth/login",
        headers: SAME_ORIGIN_HEADERS,
        payload: { password: `admin-guess-${i}` },
        remoteAddress,
      });
      assert.equal(bad.statusCode, 401);
    }

    const editor = await app.inject({
      method: "POST",
      url: "/auth/login",
      headers: SAME_ORIGIN_HEADERS,
      payload: { password: "edit" },
      remoteAddress,
    });
    assert.equal(editor.statusCode, 200);
    assert.deepEqual(JSON.parse(editor.body), { ok: true, role: "editor" });

    const finalAllowedGuess = await app.inject({
      method: "POST",
      url: "/auth/login",
      headers: SAME_ORIGIN_HEADERS,
      payload: { password: "admin-guess-final" },
      remoteAddress,
    });
    assert.equal(finalAllowedGuess.statusCode, 401);

    const locked = await app.inject({
      method: "POST",
      url: "/auth/login",
      headers: SAME_ORIGIN_HEADERS,
      payload: { password: "admin-guess-locked" },
      remoteAddress,
    });
    assert.equal(locked.statusCode, 429);
  } finally {
    await app.close();
  }
});

test("rate-limited IP cannot bypass lockout with the correct password", async () => {
  const app = Fastify();
  registerAuth(app, { editPassword: "edit", adminPassword: "admin" });
  await app.ready();
  try {
    for (let i = 0; i < 10; i += 1) {
      const bad = await app.inject({
        method: "POST",
        url: "/auth/login",
        headers: SAME_ORIGIN_HEADERS,
        payload: { password: "wrong" },
      });
      assert.equal(bad.statusCode, 401);
    }
    const locked = await app.inject({
      method: "POST",
      url: "/auth/login",
      headers: SAME_ORIGIN_HEADERS,
      payload: { password: "wrong" },
    });
    assert.equal(locked.statusCode, 429);

    const good = await app.inject({
      method: "POST",
      url: "/auth/login",
      headers: SAME_ORIGIN_HEADERS,
      payload: { password: "edit" },
    });
    assert.equal(good.statusCode, 429);
  } finally {
    await app.close();
  }
});

test("password login returns no reusable secret and only the opaque session cookie authorizes editing", async () => {
  const app = Fastify();
  registerAuth(app, { editPassword: "edit", adminPassword: "admin" });
  app.get("/protected", async (req, reply) => {
    if (!ensureEditor(req, reply)) return;
    return { ok: true };
  });
  await app.ready();
  try {
    const login = await app.inject({
      method: "POST",
      url: "/auth/login",
      headers: { host: "localhost:3001", origin: "http://localhost:3001" },
      payload: { password: "edit" },
    });
    assert.equal(login.statusCode, 200);
    assert.deepEqual(login.json(), { ok: true, role: "editor" });
    const setCookie = String(login.headers["set-cookie"]);
    assert.match(setCookie, /^erd-editor-session=/);
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Strict/);
    const sessionValue = /^erd-editor-session=([^;]+)/.exec(setCookie)?.[1];
    assert.ok(sessionValue);
    assert.notEqual(sessionValue, "edit");

    const cookie = setCookie.split(";")[0];
    const authorized = await app.inject({
      method: "GET",
      url: "/protected",
      headers: { cookie },
    });
    assert.equal(authorized.statusCode, 200);

    const replayedPassword = await app.inject({
      method: "GET",
      url: "/protected",
      headers: { authorization: "Bearer edit" },
    });
    assert.equal(replayedPassword.statusCode, 401);
  } finally {
    await app.close();
  }
});

test("cross-origin password login is rejected before a session is created", async () => {
  const app = Fastify();
  registerAuth(app, { editPassword: "edit", adminPassword: "admin" });
  await app.ready();
  try {
    const response = await app.inject({
      method: "POST",
      url: "/auth/login",
      headers: { host: "localhost:3001", origin: "https://attacker.example" },
      payload: { password: "edit" },
    });
    assert.equal(response.statusCode, 403);
    assert.equal(response.headers["set-cookie"], undefined);
  } finally {
    await app.close();
  }
});

test("F07: same-origin check trusts X-Forwarded-* only from trusted loopback proxies and validates protocol/host", async () => {
  const proxyApp = Fastify({ trustProxy: "loopback" });
  registerAuth(proxyApp, { editPassword: "edit", adminPassword: "admin" });

  const noProxyApp = Fastify({ trustProxy: false });
  registerAuth(noProxyApp, { editPassword: "edit", adminPassword: "admin" });

  const pinnedApp = Fastify({ trustProxy: "loopback" });
  registerAuth(pinnedApp, {
    editPassword: "edit",
    adminPassword: "admin",
    appBaseUrl: "https://erd.example.com",
  });

  try {
    await Promise.all([proxyApp.ready(), noProxyApp.ready(), pinnedApp.ready()]);
    // Untrusted external client cannot spoof X-Forwarded-Host / X-Forwarded-Proto.
    for (const remoteAddress of ["203.0.113.10", "::ffff:203.0.113.10"]) {
      const spoofed = await proxyApp.inject({
        method: "POST",
        url: "/auth/login",
        remoteAddress,
        headers: {
          host: "localhost:3001",
          "x-forwarded-host": "evil.example",
          "x-forwarded-proto": "https",
          origin: "https://evil.example",
        },
        payload: { password: "edit" },
      });
      assert.equal(spoofed.statusCode, 403);
    }

    // With trustProxy: false, X-Forwarded-* is ignored even from 127.0.0.1.
    const ignoredProxy = await noProxyApp.inject({
      method: "POST",
      url: "/auth/login",
      remoteAddress: "127.0.0.1",
      headers: {
        host: "localhost:3001",
        "x-forwarded-host": "evil.example",
        "x-forwarded-proto": "https",
        origin: "https://evil.example",
      },
      payload: { password: "edit" },
    });
    assert.equal(ignoredProxy.statusCode, 403);

    // Trusted loopback proxy (Nginx style: empty X-Forwarded-Host falls back to Host, X-Forwarded-Proto: https).
    const trustedNginx = await proxyApp.inject({
      method: "POST",
      url: "/auth/login",
      remoteAddress: "127.0.0.1",
      headers: {
        host: "erd.example.com",
        "x-forwarded-host": "",
        "x-forwarded-proto": "https",
        origin: "https://erd.example.com",
      },
      payload: { password: "edit" },
    });
    assert.equal(trustedNginx.statusCode, 200);

    // Malformed X-Forwarded-Proto / X-Forwarded-Host from loopback fails closed (403).
    const badForwardedCases = [
      { "x-forwarded-proto": "javascript", origin: "http://erd.example.com" },
      { "x-forwarded-host": "evil.com/path", origin: "http://evil.com" },
      { "x-forwarded-host": "user@evil.com", origin: "http://evil.com" },
      { "x-forwarded-host": "   ", origin: "http://erd.example.com" },
    ];
    for (const badHeaders of badForwardedCases) {
      const res = await proxyApp.inject({
        method: "POST",
        url: "/auth/login",
        remoteAddress: "127.0.0.1",
        headers: {
          host: "erd.example.com",
          ...badHeaders,
        },
        payload: { password: "edit" },
      });
      assert.equal(res.statusCode, 403, `expected 403 for ${JSON.stringify(badHeaders)}`);
    }

    // Explicit appBaseUrl overrides even loopback forwarded headers.
    const overrideDenied = await pinnedApp.inject({
      method: "POST",
      url: "/auth/login",
      remoteAddress: "127.0.0.1",
      headers: {
        host: "other.example.com",
        "x-forwarded-proto": "https",
        origin: "https://other.example.com",
      },
      payload: { password: "edit" },
    });
    assert.equal(overrideDenied.statusCode, 403);

    const overrideAllowed = await pinnedApp.inject({
      method: "POST",
      url: "/auth/login",
      remoteAddress: "127.0.0.1",
      headers: {
        host: "other.example.com",
        "x-forwarded-proto": "http",
        origin: "https://erd.example.com",
      },
      payload: { password: "edit" },
    });
    assert.equal(overrideAllowed.statusCode, 200);

    // Direct unit checks for resolveRequestOrigin edge cases.
    assert.throws(() =>
      resolveRequestOrigin({ protocol: "http", host: "" } as unknown as FastifyRequest),
    );
    assert.throws(() =>
      resolveRequestOrigin({ protocol: "ftp", host: "example.com" } as unknown as FastifyRequest),
    );
    assert.throws(() =>
      resolveRequestOrigin(
        { protocol: "http", host: "example.com" } as unknown as FastifyRequest,
        "https://user:pass@erd.example.com",
      ),
    );
  } finally {
    await Promise.allSettled([proxyApp.close(), noProxyApp.close(), pinnedApp.close()]);
  }
});

test("attempts that do not count take no place from another address", () => {
  const limiter = createLoginRateLimiter({ windowMs: 100, maxAttempts: 1, maxEntries: 3, now: () => 0 });
  assert.equal(limiter.check("blocked"), true);
  for (let i = 0; i < 10; i++) {
    assert.equal(limiter.check(`other-${i}`), true);
    limiter.release(`other-${i}`);
  }
  assert.equal(limiter.size(), 1);
  assert.equal(limiter.check("blocked"), false);
});

test("F09: createLoginRateLimiter enforces maxEntries eviction cap and refreshes expired entries cleanly", () => {
  const now = 1_000;
  const limiter = createLoginRateLimiter({
    windowMs: 100,
    maxAttempts: 2,
    maxEntries: 3,
    now: () => now,
  });

  // Fill to capacity (ip-1 blocked at 2 attempts).
  assert.equal(limiter.check("ip-1"), true);
  assert.equal(limiter.check("ip-1"), true);
  assert.equal(limiter.isBlocked("ip-1"), true);
  assert.equal(limiter.check("ip-2"), true);
  assert.equal(limiter.check("ip-3"), true);
  assert.equal(limiter.size(), 3);

  // Inserting ip-4 must evict oldest entry (ip-1) and stay bounded at 3.
  assert.equal(limiter.check("ip-4"), true);
  assert.equal(limiter.size(), 3);
  assert.equal(limiter.isBlocked("ip-1"), false);

  // Re-inserting an expired key moves it to newest position without evicting unrelated active keys.
  let now2 = 0;
  const limiter2 = createLoginRateLimiter({
    windowMs: 100,
    maxAttempts: 1,
    maxEntries: 2,
    now: () => now2,
  });
  limiter2.check("a"); // t=0 (expires 100, nextSweep=100)
  now2 = 50;
  limiter2.check("b"); // t=50 (expires 150)
  now2 = 120;
  limiter2.check("c"); // sweep removes "a", inserts "c" (expires 220, nextSweep=220). Map: [b(150), c(220)]
  now2 = 160;
  // "b" is expired (150 < 160), sweep not due until 220; re-inserting "b" must NOT evict "c".
  assert.equal(limiter2.check("b"), true); // Map: [c(220), b(260)]
  assert.equal(limiter2.size(), 2);
  assert.equal(limiter2.isBlocked("c"), true);

  // Non-positive maxEntries clamps safely to 1.
  const clamped = createLoginRateLimiter({
    windowMs: 100,
    maxAttempts: 1,
    maxEntries: 0,
    now: () => now,
  });
  assert.equal(clamped.check("x"), true);
  assert.equal(clamped.check("y"), true);
  assert.equal(clamped.size(), 1);
});

test("F09: successful re-login revokes prior editor session cookie while failed login keeps it active", async () => {
  for (const secureCookie of [false, true]) {
    const app = Fastify();
    const expectedCookiePrefix = secureCookie ? "__Host-erd-editor-session=" : "erd-editor-session=";
    registerAuth(app, { editPassword: "edit", adminPassword: "admin", secureCookie });
    app.get("/protected", async (req, reply) => {
      if (!ensureEditor(req, reply)) return;
      return { role: req.isAdmin ? "admin" : "editor" };
    });
    app.get("/admin-only", async (req, reply) => {
      if (!ensureAdmin(req, reply)) return;
      return { ok: true };
    });
    await app.ready();

    try {
      const login1 = await app.inject({
        method: "POST",
        url: "/auth/login",
        headers: SAME_ORIGIN_HEADERS,
        payload: { password: "edit" },
      });
      assert.equal(login1.statusCode, 200);
      const cookie1 = String(login1.headers["set-cookie"]).split(";")[0]!;
      assert.ok(cookie1.startsWith(expectedCookiePrefix));

      const beforeRelogin = await app.inject({
        method: "GET",
        url: "/protected",
        headers: { cookie: cookie1 },
      });
      assert.equal(beforeRelogin.statusCode, 200);
      assert.deepEqual(beforeRelogin.json(), { role: "editor" });

      // Re-login as admin sending prior editor session cookie -> revokes cookie1.
      const login2 = await app.inject({
        method: "POST",
        url: "/auth/login",
        headers: { ...SAME_ORIGIN_HEADERS, cookie: cookie1 },
        payload: { password: "admin" },
      });
      assert.equal(login2.statusCode, 200);
      const cookie2 = String(login2.headers["set-cookie"]).split(";")[0]!;
      assert.notEqual(cookie2, cookie1);

      const replayOld = await app.inject({
        method: "GET",
        url: "/protected",
        headers: { cookie: cookie1 },
      });
      assert.equal(replayOld.statusCode, 401);

      const useNew = await app.inject({
        method: "GET",
        url: "/admin-only",
        headers: { cookie: cookie2 },
      });
      assert.equal(useNew.statusCode, 200);

      // Failed login sending valid cookie2 must NOT revoke cookie2.
      const badLogin = await app.inject({
        method: "POST",
        url: "/auth/login",
        headers: { ...SAME_ORIGIN_HEADERS, cookie: cookie2 },
        payload: { password: "wrong" },
      });
      assert.equal(badLogin.statusCode, 401);

      const stillValid = await app.inject({
        method: "GET",
        url: "/admin-only",
        headers: { cookie: cookie2 },
      });
      assert.equal(stillValid.statusCode, 200);
    } finally {
      await app.close();
    }
  }
});

test("F09: constantTimeEquals handles varied lengths/UTF-8 and parseCookieHeader uses first-wins precedence", () => {
  assert.equal(constantTimeEquals("secret", "secret"), true);
  assert.equal(constantTimeEquals("한글비밀번호", "한글비밀번호"), true);
  assert.equal(constantTimeEquals("", ""), true);
  assert.equal(constantTimeEquals("secret", "secreX"), false);
  assert.equal(constantTimeEquals("short", "much-longer-secret"), false);
  assert.equal(constantTimeEquals("", "non-empty"), false);

  const dup = parseCookieHeader("erd-session=first; other=1; erd-session=second");
  assert.equal(dup.get("erd-session"), "first");
  assert.equal(dup.get("other"), "1");

  const emptyFirst = parseCookieHeader("erd-session=; erd-session=second");
  assert.equal(emptyFirst.get("erd-session"), "");
});

test("SRV-GAP-01: constantTimeEquals and parseCookieHeader cover multi-byte, NUL, large-input, and malformed-cookie edge cases", () => {
  // First-character diff
  assert.equal(constantTimeEquals("Xecret", "secret"), false);
  // Embedded NUL bytes
  assert.equal(constantTimeEquals("a\0b", "a\0c"), false);
  assert.equal(constantTimeEquals("a\0b", "a\0b"), true);
  // Equal UTF-16 code unit length (3) with differing UTF-8 byte lengths (3 vs 7)
  assert.equal("abc".length, "한글!".length);
  assert.equal(constantTimeEquals("abc", "한글!"), false);
  assert.equal(constantTimeEquals("한글!", "한글!"), true);
  // 4-byte UTF-8 emoji
  assert.equal(constantTimeEquals("🔑", "🔒"), false);
  assert.equal(constantTimeEquals("🔑", "🔑"), true);
  // 4 KiB inputs matching vs single-byte differences at start, middle, and end
  const base4k = "k".repeat(4096);
  assert.equal(constantTimeEquals(base4k, "k".repeat(4096)), true);
  assert.equal(constantTimeEquals(base4k, "x" + base4k.slice(1)), false);
  assert.equal(constantTimeEquals(base4k, base4k.slice(0, 2048) + "x" + base4k.slice(2049)), false);
  assert.equal(constantTimeEquals(base4k, base4k.slice(0, 4095) + "x"), false);

  // parseCookieHeader edge cases
  assert.equal(parseCookieHeader(undefined).size, 0);
  assert.equal(parseCookieHeader("").size, 0);

  // Malformed percent-encoding falls back to raw value without throwing
  const malformed = parseCookieHeader("a=%ZZ; b=%E0%A4%A");
  assert.equal(malformed.get("a"), "%ZZ");
  assert.equal(malformed.get("b"), "%E0%A4%A");

  // Values containing '=' keep everything after the first '='
  const withEquals = parseCookieHeader("tok=abc==; k=1=2=3");
  assert.equal(withEquals.get("tok"), "abc==");
  assert.equal(withEquals.get("k"), "1=2=3");

  // Empty keys and tokens without '=' are skipped cleanly
  const skipped = parseCookieHeader("=ignored; orphan;   ; a=1");
  assert.equal(skipped.size, 1);
  assert.equal(skipped.get("a"), "1");

  // Valid percent-encoding is decoded
  const decoded = parseCookieHeader("c=%2B%2F");
  assert.equal(decoded.get("c"), "+/");
});

test("SRV-GAP-05: resolveRequestOrigin and isSameOriginRequest handle IPv6 hosts, port mismatches, Referer fallback, and Origin precedence", async () => {
  // Direct unit checks for IPv6 hosts
  assert.equal(
    resolveRequestOrigin({ protocol: "http", host: "[::1]:3001" } as unknown as FastifyRequest),
    "http://[::1]:3001",
  );
  assert.equal(
    resolveRequestOrigin({ protocol: "http", host: "[::1]" } as unknown as FastifyRequest),
    "http://[::1]",
  );
  assert.equal(
    resolveRequestOrigin({ protocol: "https", host: "[2001:db8::1]:443" } as unknown as FastifyRequest),
    "https://[2001:db8::1]",
  );

  // Direct isSameOriginRequest checks
  assert.equal(
    isSameOriginRequest({
      protocol: "http",
      host: "[::1]:3001",
      headers: { origin: "http://[::1]:3001" },
    } as unknown as FastifyRequest),
    true,
  );
  assert.equal(
    isSameOriginRequest({
      protocol: "http",
      host: "[::1]:3001",
      headers: { origin: "http://[::1]:3002" },
    } as unknown as FastifyRequest),
    false,
  );
  assert.equal(
    isSameOriginRequest({
      protocol: "https",
      host: "[2001:db8::1]:443",
      headers: { origin: "https://[2001:db8::1]" },
    } as unknown as FastifyRequest),
    true,
  );
  assert.equal(
    isSameOriginRequest({
      protocol: "http",
      host: "localhost:3001",
      headers: { referer: "http://localhost:3001/editor?tab=1" },
    } as unknown as FastifyRequest),
    true,
  );
  assert.equal(
    isSameOriginRequest({
      protocol: "http",
      host: "localhost:3001",
      headers: {
        origin: "https://evil.example",
        referer: "http://localhost:3001/editor",
      },
    } as unknown as FastifyRequest),
    false,
  );
  assert.equal(
    isSameOriginRequest({
      protocol: "http",
      host: "localhost:3001",
      headers: { origin: "null", referer: "http://localhost:3001/editor" },
    } as unknown as FastifyRequest),
    false,
  );

  // Route-level verification via Fastify inject
  const app = Fastify({ logger: false });
  registerAuth(app, { editPassword: "edit", adminPassword: "admin" });
  await app.ready();
  try {
    const ipv6Ok = await app.inject({
      method: "POST",
      url: "/auth/login",
      headers: { host: "[::1]:3001", origin: "http://[::1]:3001" },
      payload: { password: "edit" },
    });
    assert.equal(ipv6Ok.statusCode, 200);

    const portMismatch = await app.inject({
      method: "POST",
      url: "/auth/login",
      headers: { host: "localhost:3001", origin: "http://localhost:3002" },
      payload: { password: "edit" },
    });
    assert.equal(portMismatch.statusCode, 403);

    const refererOnlyOk = await app.inject({
      method: "POST",
      url: "/auth/login",
      headers: { host: "localhost:3001", referer: "http://localhost:3001/projects" },
      payload: { password: "edit" },
    });
    assert.equal(refererOnlyOk.statusCode, 200);

    const originOverridesReferer = await app.inject({
      method: "POST",
      url: "/auth/login",
      headers: {
        host: "localhost:3001",
        origin: "https://evil.example",
        referer: "http://localhost:3001/projects",
      },
      payload: { password: "edit" },
    });
    assert.equal(originOverridesReferer.statusCode, 403);
  } finally {
    await app.close();
  }
});
