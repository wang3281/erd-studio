import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createLoginRateLimiter } from "../../server/src/auth.ts";
import {
  createTempWorkDir,
  getNonLoopbackIPv4,
  removeTempDir,
  spawnServerExpectExit,
  startTestServer,
} from "../helpers/server-harness.mjs";

test("T2-F09-01: rotating EDIT_PASSWORD invalidates old editor sessions across restart while keeping admin session valid", async () => {
  const dir = createTempWorkDir("erd-e2e-f09-rot-edit-");
  const dbPath = join(dir, "erd.db");
  let srv1;
  let srv2;

  try {
    srv1 = await startTestServer({
      tempDir: dir,
      dbPath,
      keepDir: true,
      env: { EDIT_PASSWORD: "edit-v1", ADMIN_PASSWORD: "admin-v1" },
    });
    const ed = await srv1.loginAs("edit-v1");
    const adm = await srv1.loginAs("admin-v1");
    assert.equal(ed.status, 200);
    assert.equal(adm.status, 200);
    await srv1.stop({ keepDir: true });
    srv1 = null;

    // Restart with rotated EDIT_PASSWORD, unchanged ADMIN_PASSWORD
    srv2 = await startTestServer({
      tempDir: dir,
      dbPath,
      keepDir: true,
      env: { EDIT_PASSWORD: "edit-v2", ADMIN_PASSWORD: "admin-v1" },
    });

    // Old editor session invalidated
    const edMe = await (await fetch(`${srv2.url}/api/auth/me`, { headers: { Cookie: ed.cookieHeader } })).json();
    assert.equal(edMe.canEdit, false, "Rotated EDIT_PASSWORD must invalidate prior editor session");
    const edProj = await fetch(`${srv2.url}/api/projects`, { headers: { Cookie: ed.cookieHeader } });
    assert.equal(edProj.status, 401);

    // Admin session remains valid
    const admMe = await (await fetch(`${srv2.url}/api/auth/me`, { headers: { Cookie: adm.cookieHeader } })).json();
    assert.equal(admMe.canEdit, true);
    assert.equal(admMe.editorRole, "admin");

    // Old password rejected, new password accepted
    assert.equal((await srv2.loginAs("edit-v1")).status, 401);
    assert.equal((await srv2.loginAs("edit-v2")).status, 200);
  } finally {
    if (srv1) await srv1.stop({ keepDir: true });
    if (srv2) await srv2.stop({ keepDir: true });
    removeTempDir(dir);
  }
});

test("T2-F09-02: rotating ADMIN_PASSWORD invalidates old admin sessions across restart", async () => {
  const dir = createTempWorkDir("erd-e2e-f09-rot-adm-");
  const dbPath = join(dir, "erd.db");
  let srv1;
  let srv2;

  try {
    srv1 = await startTestServer({
      tempDir: dir,
      dbPath,
      keepDir: true,
      env: { EDIT_PASSWORD: "edit-v1", ADMIN_PASSWORD: "admin-v1" },
    });
    const adm = await srv1.loginAs("admin-v1");
    assert.equal(adm.status, 200);
    await srv1.stop({ keepDir: true });
    srv1 = null;

    srv2 = await startTestServer({
      tempDir: dir,
      dbPath,
      keepDir: true,
      env: { EDIT_PASSWORD: "edit-v1", ADMIN_PASSWORD: "admin-v2" },
    });

    const me = await (await fetch(`${srv2.url}/api/auth/me`, { headers: { Cookie: adm.cookieHeader } })).json();
    assert.equal(me.canEdit, false, "Rotated ADMIN_PASSWORD must invalidate prior admin session");
    assert.equal(me.canUseAI, false);

    const proj = await fetch(`${srv2.url}/api/projects`, { headers: { Cookie: adm.cookieHeader } });
    assert.equal(proj.status, 401);

    const ai = await fetch(`${srv2.url}/api/ai/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: srv2.url, Cookie: adm.cookieHeader },
      body: JSON.stringify({ model: "gpt-4o-mini", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(ai.status, 401);
  } finally {
    if (srv1) await srv1.stop({ keepDir: true });
    if (srv2) await srv2.stop({ keepDir: true });
    removeTempDir(dir);
  }
});

test("T2-F09-03: legacy editor_sessions SQLite table migration rejects un-fingerprinted legacy sessions", async () => {
  const dir = createTempWorkDir("erd-e2e-f09-legacy-");
  const dbPath = join(dir, "erd.db");
  const legacyToken = "legacy-pre-migration-token-1234567890abcdef";
  const legacyHash = createHash("sha256").update(legacyToken).digest("hex");
  let srv;

  try {
    // Seed exact pre-F09 editor_sessions table (without password_fingerprint column)
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE editor_sessions (
        id TEXT PRIMARY KEY,
        session_hash TEXT NOT NULL UNIQUE,
        role TEXT NOT NULL CHECK (role IN ('editor', 'admin')),
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        expires_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );
    `);
    db.prepare(
      `INSERT INTO editor_sessions (id, session_hash, role, expires_at) VALUES (?, ?, 'editor', ?)`,
    ).run("legacy-1", legacyHash, "2099-01-01T00:00:00.000Z");
    db.close();

    srv = await startTestServer({
      tempDir: dir,
      dbPath,
      keepDir: true,
      env: { EDIT_PASSWORD: "edit-v1" },
    });

    // Legacy un-fingerprinted session must be rejected
    const projRes = await fetch(`${srv.url}/api/projects`, {
      headers: { Cookie: `erd-editor-session=${legacyToken}` },
    });
    assert.equal(
      projRes.status,
      401,
      "Legacy editor session without matching password fingerprint must be rejected after migration",
    );

    // Fresh login succeeds cleanly on migrated DB
    const fresh = await srv.loginAs("edit-v1");
    assert.equal(fresh.status, 200);
    const okProj = await fetch(`${srv.url}/api/projects`, { headers: { Cookie: fresh.cookieHeader } });
    assert.equal(okProj.status, 200);
  } finally {
    if (srv) await srv.stop({ keepDir: true });
    removeTempDir(dir);
  }
});

test("T2-F09-04: duplicate Cookie header obeys strict first-wins precedence", async () => {
  const srv = await startTestServer();
  try {
    const auth = await srv.loginAs(srv.editPassword);
    assert.equal(auth.status, 200);
    const validPair = auth.cookieHeader; // "erd-editor-session=<good>"

    // Good first, poison second -> authenticated
    const goodFirst = await fetch(`${srv.url}/api/projects`, {
      headers: { Cookie: `${validPair}; erd-editor-session=poisoned-second` },
    });
    assert.equal(goodFirst.status, 200, "First-wins cookie parser must accept valid first cookie");

    // Poison first, good second -> rejected
    const poisonFirst = await fetch(`${srv.url}/api/projects`, {
      headers: { Cookie: `erd-editor-session=poisoned-first; ${validPair}` },
    });
    assert.equal(poisonFirst.status, 401, "First-wins cookie parser must reject poisoned first cookie");
  } finally {
    await srv.stop();
  }
});

test("T2-F09-05: login brute-force locks out on 11th attempt (429) even with valid password on 12th", async () => {
  const srv = await startTestServer();
  try {
    for (let i = 1; i <= 10; i++) {
      const r = await srv.loginAs("wrong-pw");
      assert.equal(r.status, 401, `Attempt ${i} should return 401`);
    }

    const r11 = await srv.loginAs("wrong-pw");
    assert.equal(r11.status, 429, "11th attempt must trigger 429 rate limit");

    const r12 = await srv.loginAs(srv.editPassword);
    assert.equal(r12.status, 429, "Valid password must remain blocked with 429 while locked out");
  } finally {
    await srv.stop();
  }
});

test("T2-F09-06: non-loopback X-Forwarded-For spoofing cannot bypass login brute-force lockout", async () => {
  const nonLoopback = getNonLoopbackIPv4();
  assert.ok(nonLoopback, "Non-loopback IPv4 interface required");

  const srv = await startTestServer({ host: nonLoopback });
  try {
    for (let i = 1; i <= 10; i++) {
      const r = await fetch(`${srv.url}/api/auth/login`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: srv.url,
          "X-Forwarded-For": `10.0.0.${i}`,
        },
        body: JSON.stringify({ password: "wrong-password" }),
      });
      assert.equal(r.status, 401);
    }

    const r11 = await fetch(`${srv.url}/api/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: srv.url,
        "X-Forwarded-For": "10.0.0.99",
      },
      body: JSON.stringify({ password: "wrong-password" }),
    });
    assert.equal(r11.status, 429, "Spoofed X-Forwarded-For from non-loopback peer must not reset rate limit bucket");
  } finally {
    await srv.stop();
  }
});

test("T2-F09-07: timing-safe length mismatches on login and OAuth callback never throw 500; raw Bearer password rejected", async () => {
  const srv = await startTestServer({
    env: {
      GITHUB_OAUTH_CLIENT_ID: "cid",
      GITHUB_OAUTH_CLIENT_SECRET: "csecret",
    },
  });
  try {
    // Malformed login types -> 400
    for (const payload of [{}, { password: 123 }]) {
      const r = await fetch(`${srv.url}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: srv.url },
        body: JSON.stringify(payload),
      });
      assert.equal(r.status, 400);
    }

    // Varied byte-length passwords (empty, 1-byte, multi-byte UTF-8 emoji/Korean, 500-char) -> 401, never 500
    for (const pw of ["", "a", "비밀번호🔑", "x".repeat(500)]) {
      const r = await fetch(`${srv.url}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: srv.url },
        body: JSON.stringify({ password: pw }),
      });
      assert.equal(r.status, 401, `Password length ${pw.length} must return 401, not 500`);
    }

    // OAuth callback state hash length mismatch -> 400, never 500 RangeError
    for (const flowCookie of ["short", "a".repeat(200)]) {
      const r = await fetch(`${srv.url}/api/auth/oauth/github/callback?code=abc&state=xyz`, {
        headers: { Cookie: `erd-flow=${flowCookie}` },
      });
      assert.equal(r.status, 400, `OAuth flow cookie len=${flowCookie.length} must return 400, not 500`);
    }

    // Raw password in Authorization: Bearer header rejected 401
    const bearerRes = await fetch(`${srv.url}/api/projects`, {
      headers: { Authorization: `Bearer ${srv.editPassword}` },
    });
    assert.equal(bearerRes.status, 401);
  } finally {
    await srv.stop();
  }
});

test("T2-F09-08: startup password/TTL/codex guards fail closed and COOKIE_SECURE=true rejects unprefixed cookie", async () => {
  const badEnvs = [
    { label: "missing EDIT_PASSWORD", env: { EDIT_PASSWORD: undefined } },
    { label: "ADMIN_PASSWORD === EDIT_PASSWORD", env: { EDIT_PASSWORD: "dup", ADMIN_PASSWORD: "dup" } },
    { label: "EDIT_PASSWORD left as in .env.example", env: { EDIT_PASSWORD: "[SET_LOCALLY]" } },
    { label: "ADMIN_PASSWORD left as in .env.example", env: { ADMIN_PASSWORD: "[SET_LOCALLY]" } },
    { label: "AI_PROVIDER=codex without ADMIN_PASSWORD", env: { AI_PROVIDER: "codex", ADMIN_PASSWORD: undefined } },
    { label: "AI_PROVIDER=codex on 0.0.0.0", env: { AI_PROVIDER: "codex", ADMIN_PASSWORD: "adm", HOST: "0.0.0.0" } },
    { label: "EDITOR_SESSION_TTL_HOURS=0", env: { EDITOR_SESSION_TTL_HOURS: "0" } },
    { label: "EDITOR_SESSION_TTL_HOURS=169", env: { EDITOR_SESSION_TTL_HOURS: "169" } },
    { label: "EDITOR_SESSION_TTL_HOURS=NaN", env: { EDITOR_SESSION_TTL_HOURS: "not-a-number" } },
  ];

  for (const c of badEnvs) {
    const res = await spawnServerExpectExit(c.env);
    assert.equal(res.timedOut, false, `${c.label}: server must exit quickly`);
    assert.notEqual(res.code, 0, `${c.label}: expected non-zero exit`);
  }

  // COOKIE_SECURE=true ignores unprefixed erd-editor-session cookie
  const srv = await startTestServer({ env: { COOKIE_SECURE: "true" } });
  try {
    const auth = await srv.loginAs(srv.editPassword);
    const token = auth.cookieHeader.split("=")[1];
    const rUnprefixed = await fetch(`${srv.url}/api/projects`, {
      headers: { Cookie: `erd-editor-session=${token}` },
    });
    assert.equal(rUnprefixed.status, 401, "COOKIE_SECURE=true must ignore unprefixed erd-editor-session cookie");
  } finally {
    await srv.stop();
  }
});

test("T2-F09-09: createLoginRateLimiter enforces maxEntries eviction cap across 50 distinct IPs while tracking recent IPs", () => {
  let fakeNow = 1_000_000;
  const maxEntries = 5;
  const maxAttempts = 10;
  const limiter = createLoginRateLimiter({
    windowMs: 60_000,
    maxAttempts,
    maxEntries,
    now: () => fakeNow,
  });

  // Exhaust ip-0 so it becomes blocked before eviction pressure
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    assert.equal(limiter.check("198.51.100.0"), true, `ip-0 attempt ${attempt + 1} should be allowed`);
  }
  assert.equal(limiter.isBlocked("198.51.100.0"), true, "ip-0 must be blocked after maxAttempts failures");
  assert.equal(limiter.check("198.51.100.0"), false, "ip-0 check must return false once blocked");

  // Flood 50 distinct IPs — map size must stay bounded <= maxEntries and evict oldest entries
  for (let i = 1; i <= 50; i++) {
    assert.equal(limiter.check(`198.51.100.${i}`), true);
    if (typeof limiter.size === "function") {
      assert.ok(
        limiter.size() <= maxEntries,
        `createLoginRateLimiter exceeded maxEntries=${maxEntries} (size=${limiter.size()}) at IP #${i}`,
      );
    }
  }

  // Oldest IP (ip-0) was evicted cleanly and is no longer blocked
  assert.equal(
    limiter.isBlocked("198.51.100.0"),
    false,
    "Oldest IP must be evicted once distinct IP count exceeds maxEntries",
  );

  // Recent 5 IPs (ip-46..ip-50) retained their failure count (1 each) and block after 9 more failures
  for (let i = 46; i <= 50; i++) {
    const ip = `198.51.100.${i}`;
    for (let attempt = 2; attempt <= maxAttempts; attempt++) {
      assert.equal(limiter.check(ip), true, `${ip} attempt ${attempt}/${maxAttempts} should be allowed`);
    }
    assert.equal(limiter.isBlocked(ip), true, `Recent IP ${ip} must remain tracked and block at maxAttempts`);
    assert.equal(limiter.check(ip), false, `Recent IP ${ip} must reject attempt ${maxAttempts + 1}`);
  }
  if (typeof limiter.size === "function") {
    assert.equal(limiter.size(), maxEntries, `Expected exactly ${maxEntries} tracked active entries`);
  }

  // One more distinct IP evicts only oldest retained entry (ip-46) while keeping ip-47..ip-50 blocked
  assert.equal(limiter.check("203.0.113.1"), true);
  assert.equal(limiter.isBlocked("198.51.100.46"), false, "Oldest retained IP (ip-46) should be evicted next");
  for (let i = 47; i <= 50; i++) {
    assert.equal(limiter.isBlocked(`198.51.100.${i}`), true, `Newer active IP ip-${i} must stay blocked`);
  }
  if (typeof limiter.size === "function") {
    assert.equal(limiter.size(), maxEntries);
  }

  // After window expires, blocked recent IPs recover cleanly
  fakeNow += 60_001;
  assert.equal(limiter.isBlocked("198.51.100.50"), false, "Expired window must unblock recent IP");
});
