import assert from "node:assert/strict";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { startMockLiteLLM } from "../helpers/mock-http.mjs";
import {
  createTempWorkDir,
  getNonLoopbackIPv4,
  removeTempDir,
  spawnServerExpectExit,
  startTestServer,
} from "../helpers/server-harness.mjs";

function makeSchema(name, tag = "v1") {
  return {
    version: 1,
    name,
    entities: [
      {
        id: `e-${tag}`,
        name: `tbl_${tag}`,
        position: { x: 80, y: 80 },
        width: 220,
        height: 68,
        columns: [{ id: "c1", name: "id", type: "INT", nullable: false, isPrimaryKey: true, isForeignKey: false }],
      },
    ],
    relations: [],
    viewport: { x: 0, y: 0, zoom: 1 },
  };
}

function assertSecHeaders(res, label) {
  assert.ok((res.headers.get("cache-control") ?? "").toLowerCase().includes("no-store"), `${label}: missing no-store`);
  assert.equal((res.headers.get("x-content-type-options") ?? "").toLowerCase(), "nosniff", `${label}: missing nosniff`);
}

test("T3-11 (F06+F07): AI proxy rejects cross-origin + spoofed X-Forwarded-Host with 403 BEFORE auth (loopback APP_BASE_URL & non-loopback)", async () => {
  const nonLoopback = getNonLoopbackIPv4();
  assert.ok(nonLoopback, "Non-loopback IPv4 interface required for direct trustProxy check");

  const mock = await startMockLiteLLM();
  let pinned;
  let direct;

  try {
    pinned = await startTestServer({
      env: { APP_BASE_URL: "https://erd.example.com", LITELLM_BASE_URL: mock.baseUrl },
    });
    direct = await startTestServer({
      host: nonLoopback,
      env: { LITELLM_BASE_URL: mock.baseUrl },
    });

    for (const [label, srv] of [["APP_BASE_URL pinned", pinned], ["non-loopback direct", direct]]) {
      const res = await fetch(`${srv.url}/api/ai/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-Host": "evil.test",
          "X-Forwarded-Proto": "https",
          Origin: "https://evil.test",
        },
        body: JSON.stringify({ model: "gpt-4o-mini", messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(res.status, 403, `${label}: expected 403 same-origin BEFORE 401 auth, got ${res.status}`);
      assert.match((await res.json()).error ?? "", /same-origin/i);
    }
    assert.equal(mock.requests.length, 0);
  } finally {
    await direct?.stop();
    await pinned?.stop();
    await mock.close();
  }
});

test("T3-14 (F09+F10): password rotation across SIGTERM restart invalidates old cookies while preserving SQLite project data", async () => {
  const dir = createTempWorkDir("erd-e2e-t3-14-");
  const dbPath = join(dir, "erd.db");
  let srv1;
  let srv2;

  try {
    srv1 = await startTestServer({
      tempDir: dir,
      dbPath,
      keepDir: true,
      env: { EDIT_PASSWORD: "rot-edit-1", ADMIN_PASSWORD: "rot-adm-1" },
    });
    const ed1 = await srv1.loginAs("rot-edit-1");
    assert.equal(ed1.status, 200);

    const put1 = await fetch(`${srv1.url}/api/projects/v1-proj`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Origin: srv1.url, Cookie: ed1.cookieHeader },
      body: JSON.stringify({ schema: makeSchema("v1-proj", "before_rot") }),
    });
    assert.equal(put1.status, 200);
    const etag1 = put1.headers.get("etag");

    const stop = await srv1.stop({ keepDir: true, signal: "SIGTERM" });
    srv1 = null;
    assert.equal(stop.code, 0);
    assert.equal(existsSync(`${dbPath}-shm`), false, "WAL/SHM must be cleanly closed on SIGTERM");
    assert.equal(existsSync(`${dbPath}-wal`) && statSync(`${dbPath}-wal`).size > 0, false);

    // Restart with rotated EDIT_PASSWORD
    srv2 = await startTestServer({
      tempDir: dir,
      dbPath,
      keepDir: true,
      env: { EDIT_PASSWORD: "rot-edit-2", ADMIN_PASSWORD: "rot-adm-1" },
    });

    // Old session cookie rejected with 401 on PUT
    const stalePut = await fetch(`${srv2.url}/api/projects/v1-proj`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Origin: srv2.url,
        Cookie: ed1.cookieHeader,
        "If-Match": etag1,
      },
      body: JSON.stringify({ schema: makeSchema("v1-proj", "stale_cookie") }),
    });
    assert.equal(stalePut.status, 401);

    // New login with rotated password accesses intact project and updates cleanly
    const ed2 = await srv2.loginAs("rot-edit-2");
    assert.equal(ed2.status, 200);
    const getRes = await fetch(`${srv2.url}/api/projects/v1-proj`, { headers: { Cookie: ed2.cookieHeader } });
    assert.equal(getRes.status, 200);
    assert.equal((await getRes.json()).schema.entities[0].name, "tbl_before_rot");

    const put2 = await fetch(`${srv2.url}/api/projects/v1-proj`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Origin: srv2.url,
        Cookie: ed2.cookieHeader,
        "If-Match": etag1,
      },
      body: JSON.stringify({ schema: makeSchema("v1-proj", "after_rot") }),
    });
    assert.equal(put2.status, 200);
    assert.equal((await put2.json()).version, 2);
  } finally {
    if (srv1) await srv1.stop({ keepDir: true });
    if (srv2) await srv2.stop({ keepDir: true });
    removeTempDir(dir);
  }
});

test("T3-15 (F09+F07): re-login revocation + duplicate cookie first-wins + spoofed OAuth redirect defense", async () => {
  const nonLoopback = getNonLoopbackIPv4();
  assert.ok(nonLoopback);
  const srv = await startTestServer({
    host: nonLoopback,
    env: {
      GITHUB_OAUTH_CLIENT_ID: "cid",
      GITHUB_OAUTH_CLIENT_SECRET: "csecret",
    },
  });
  try {
    const s1 = await srv.loginAs(srv.editPassword);
    assert.equal(s1.status, 200);

    // Re-login carrying s1 cookie revokes s1
    const s2Res = await fetch(`${srv.url}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: srv.url, Cookie: s1.cookieHeader },
      body: JSON.stringify({ password: srv.editPassword }),
    });
    assert.equal(s2Res.status, 200);
    const s2Cookie = s2Res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");

    assert.equal((await fetch(`${srv.url}/api/projects`, { headers: { Cookie: s1.cookieHeader } })).status, 401);
    assert.equal((await fetch(`${srv.url}/api/projects`, { headers: { Cookie: s2Cookie } })).status, 200);

    // Duplicate cookie smuggling: first-wins
    assert.equal(
      (await fetch(`${srv.url}/api/projects`, { headers: { Cookie: `${s2Cookie}; erd-editor-session=evil` } })).status,
      200,
    );
    assert.equal(
      (await fetch(`${srv.url}/api/projects`, { headers: { Cookie: `erd-editor-session=evil; ${s2Cookie}` } })).status,
      401,
    );

    // Spoofed X-Forwarded-Host cannot poison OAuth redirect_uri
    const oauthRes = await fetch(`${srv.url}/api/auth/oauth/github/start`, {
      redirect: "manual",
      headers: { "X-Forwarded-Host": "attacker.com", "X-Forwarded-Proto": "https" },
    });
    assert.equal(oauthRes.status, 302);
    const loc = new URL(oauthRes.headers.get("location"));
    assert.equal(loc.searchParams.get("redirect_uri"), `${srv.url}/api/auth/oauth/github/callback`);
  } finally {
    await srv.stop();
  }
});

test("T3-16 (F06+F09): editor vs admin AI separation + concurrency cap + per-principal rate limit", async () => {
  const mock = await startMockLiteLLM();
  let srv;
  try {
    srv = await startTestServer({ env: { LITELLM_BASE_URL: mock.baseUrl } });
    const editor = await srv.loginAs(srv.editPassword);
    const admin = await srv.loginAs(srv.adminPassword);

    // Editor gets 403
    const edRes = await fetch(`${srv.url}/api/ai/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: srv.url, Cookie: editor.cookieHeader },
      body: JSON.stringify({ model: "gpt-4o-mini", messages: [{ role: "user", content: "ed" }] }),
    });
    assert.equal(edRes.status, 403);

    // Admin hits 8-slot concurrency cap -> 9th rejected 429/503
    mock.enableBarrier();
    const callAi = (tag, signal) =>
      fetch(`${srv.url}/api/ai/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: srv.url, Cookie: admin.cookieHeader },
        body: JSON.stringify({ model: "gpt-4o-mini", messages: [{ role: "user", content: tag }] }),
        signal,
      });

    const slots = Array.from({ length: 8 }, (_, i) => callAi(`c-${i}`));
    try {
      await mock.waitForInFlight(8, 4_000);
      let overflow;
      try {
        overflow = await callAi("overflow", AbortSignal.timeout(1_500));
      } catch (err) {
        assert.fail(
          `9th simultaneous AI request was NOT rejected by concurrency cap (timed out on barrier; inFlight=${mock.getInFlight()}): ${err.message}`,
        );
      }
      assert.ok(overflow.status === 429 || overflow.status === 503);
      mock.releaseBarrier();
      const done = await Promise.all(slots);
      for (const r of done) assert.equal(r.status, 200);
    } finally {
      mock.releaseBarrier();
      await Promise.allSettled(slots);
    }

    // Continue sequential calls up to 20 total allowed -> 21st rejected 429
    let hit429 = false;
    for (let i = 0; i < 15; i++) {
      const r = await callAi(`seq-${i}`);
      if (r.status === 429) {
        hit429 = true;
        break;
      }
      assert.equal(r.status, 200);
    }
    assert.equal(hit429, true, "Expected per-principal AI rate limit (429) to engage after 20 calls/min");
  } finally {
    await srv?.stop();
    await mock.close();
  }
});

test("T3-18 (F10+F09): two independent editor sessions race atomic PUT/DELETE with zero SQLite inconsistency", async () => {
  const srv = await startTestServer();
  try {
    const edA = await srv.loginAs(srv.editPassword);
    const edB = await srv.loginAs(srv.editPassword);

    const [rA, rB] = await Promise.all([
      fetch(`${srv.url}/api/projects/shared-race`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", Origin: srv.url, Cookie: edA.cookieHeader, "If-None-Match": "*" },
        body: JSON.stringify({ schema: makeSchema("shared-race", "from_A") }),
      }),
      fetch(`${srv.url}/api/projects/shared-race`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", Origin: srv.url, Cookie: edB.cookieHeader, "If-None-Match": "*" },
        body: JSON.stringify({ schema: makeSchema("shared-race", "from_B") }),
      }),
    ]);

    const sorted = [rA.status, rB.status].sort((a, b) => a - b);
    assert.deepEqual(sorted, [200, 409], `Expected exact [200, 409] on concurrent create, got ${JSON.stringify(sorted)}`);
    const etag = (rA.status === 200 ? rA : rB).headers.get("etag");

    // Concurrent PUT (A) vs DELETE (B) using same ETag
    const [updA, delB] = await Promise.all([
      fetch(`${srv.url}/api/projects/shared-race`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", Origin: srv.url, Cookie: edA.cookieHeader, "If-Match": etag },
        body: JSON.stringify({ schema: makeSchema("shared-race", "upd_A") }),
      }),
      fetch(`${srv.url}/api/projects/shared-race`, {
        method: "DELETE",
        headers: { Origin: srv.url, Cookie: edB.cookieHeader, "If-Match": etag },
      }),
    ]);
    const outcome = [updA.status, delB.status].sort((a, b) => a - b);
    assert.equal(outcome[0], 200);
    assert.ok(outcome[1] === 409 || outcome[1] === 404);
  } finally {
    await srv.stop();
  }
});

test("T3-19 (F07+F08): APP_BASE_URL startup guard fails closed while valid server enforces /api security headers vs /healthz", async () => {
  for (const badUrl of ["https://", "https://user:pass@erd.example.com"]) {
    const exit = await spawnServerExpectExit({ APP_BASE_URL: badUrl });
    assert.equal(exit.timedOut, false);
    assert.notEqual(exit.code, 0);
  }

  const srv = await startTestServer({
    env: {
      NODE_ENV: "production",
      APP_BASE_URL: "https://erd.example.com",
      COOKIE_SECURE: "true",
    },
  });
  try {
    const health = await fetch(`${srv.url}/healthz`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true });

    const me = await fetch(`${srv.url}/api/auth/me`);
    assert.equal(me.status, 200);
    assertSecHeaders(me, "200 /api/auth/me");

    const unauth = await fetch(`${srv.url}/api/projects`);
    assert.equal(unauth.status, 401);
    assertSecHeaders(unauth, "401 /api/projects");

    const cross = await fetch(`${srv.url}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
      body: JSON.stringify({ password: srv.editPassword }),
    });
    assert.equal(cross.status, 403);
    assertSecHeaders(cross, "403 /api/auth/login");
  } finally {
    await srv.stop();
  }
});
