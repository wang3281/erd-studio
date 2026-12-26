import assert from "node:assert/strict";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { startMockLiteLLM } from "../helpers/mock-http.mjs";
import { createTempWorkDir, removeTempDir, startTestServer } from "../helpers/server-harness.mjs";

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
        columns: [
          { id: "c1", name: "id", type: "INT", nullable: false, isPrimaryKey: true, isForeignKey: false },
        ],
      },
    ],
    relations: [],
    viewport: { x: 0, y: 0, zoom: 1 },
  };
}

test("T2-F10-01: malformed project schema payloads rejected with 400 without writing to SQLite", async () => {
  const srv = await startTestServer();
  try {
    const auth = await srv.loginAs(srv.editPassword);
    const badBodies = [
      {},
      { schema: null },
      { schema: "not-an-object" },
      { schema: [] },
      { schema: { name: "bad", entities: [] } }, // missing version
      { schema: { version: 2, name: "bad", entities: [] } },
      { schema: { version: "1", name: "bad", entities: [] } },
      { schema: { version: 1, name: "different-name", entities: [] } },
      { schema: { version: 1, name: 123, entities: [] } },
      { schema: { version: 1, name: "bad" } }, // missing entities
      { schema: { version: 1, name: "bad", entities: {} } },
      { schema: { version: 1, name: "bad", entities: [], relations: null } },
      { schema: { version: 1, name: "bad", entities: [], relations: {} } },
    ];

    for (const [idx, payload] of badBodies.entries()) {
      const res = await fetch(`${srv.url}/api/projects/bad`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", Origin: srv.url, Cookie: auth.cookieHeader },
        body: JSON.stringify(payload),
      });
      assert.equal(res.status, 400, `Malformed schema case #${idx} must return 400, got ${res.status}`);
    }

    const check = await fetch(`${srv.url}/api/projects/bad`, { headers: { Cookie: auth.cookieHeader } });
    assert.equal(check.status, 404, "Rejected schemas must never persist rows in SQLite");
  } finally {
    await srv.stop();
  }
});

test("T2-F10-02: viewport: null and malformed viewport objects rejected with 400", async () => {
  const srv = await startTestServer();
  try {
    const auth = await srv.loginAs(srv.editPassword);
    const badViewports = [
      null,
      {},
      [],
      "zoom",
      { x: "0", y: 0, zoom: 1 },
      { x: 0, y: 0 },
    ];

    for (const vp of badViewports) {
      const res = await fetch(`${srv.url}/api/projects/vp-test`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", Origin: srv.url, Cookie: auth.cookieHeader },
        body: JSON.stringify({
          schema: { version: 1, name: "vp-test", entities: [], relations: [], viewport: vp },
        }),
      });
      assert.equal(res.status, 400, `Expected 400 for viewport=${JSON.stringify(vp)}, got ${res.status}`);
    }
  } finally {
    await srv.stop();
  }
});

test("T2-F10-03: invalid project names rejected with 400 on PUT and DELETE", async () => {
  const srv = await startTestServer();
  try {
    const auth = await srv.loginAs(srv.editPassword);
    const badNames = ["a%b", "bad<script>", "bad;drop", "a".repeat(121)];

    for (const bad of badNames) {
      const enc = encodeURIComponent(bad);
      const isOverlongParam = bad.length > 100;
      const putRes = await fetch(`${srv.url}/api/projects/${enc}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", Origin: srv.url, Cookie: auth.cookieHeader },
        body: JSON.stringify({ schema: makeSchema(bad) }),
      });
      if (isOverlongParam) {
        assert.ok(
          putRes.status === 400 || putRes.status === 414,
          `Expected 400 or 414 for overlong PUT name, got ${putRes.status}`,
        );
      } else {
        assert.equal(putRes.status, 400, `Expected 400 for PUT invalid name "${bad}"`);
      }

      const delRes = await fetch(`${srv.url}/api/projects/${enc}`, {
        method: "DELETE",
        headers: { Origin: srv.url, Cookie: auth.cookieHeader, "If-Match": '"2026-01-01T00:00:00.000Z:1"' },
      });
      if (isOverlongParam) {
        assert.ok(
          delRes.status === 400 || delRes.status === 414,
          `Expected 400 or 414 for overlong DELETE name, got ${delRes.status}`,
        );
      } else {
        assert.equal(delRes.status, 400, `Expected 400 for DELETE invalid name "${bad}"`);
      }
    }
  } finally {
    await srv.stop();
  }
});

test("T2-F10-04: UTF-8 byte size limit (>16,000,000 bytes via multi-byte chars) returns 413", async () => {
  const srv = await startTestServer();
  try {
    const auth = await srv.loginAs(srv.editPassword);
    // 5,500,000 Korean chars = 16,500,000 UTF-8 bytes (>16 MB schema cap, <17 MB route bodyLimit)
    const oversized = makeSchema("utf8-big");
    oversized.entities[0].comment = "가".repeat(5_500_000);

    const res = await fetch(`${srv.url}/api/projects/utf8-big`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Origin: srv.url, Cookie: auth.cookieHeader },
      body: JSON.stringify({ schema: oversized }),
    });
    assert.equal(res.status, 413, `Expected 413 for 16.5 MB UTF-8 schema, got ${res.status}`);

    const getRes = await fetch(`${srv.url}/api/projects/utf8-big`, { headers: { Cookie: auth.cookieHeader } });
    assert.equal(getRes.status, 404);

    // 15 MB is room for 2,000 tables with 40,000 commented columns, and must be saved
    const large = makeSchema("utf8-large");
    large.entities[0].comment = "가".repeat(5_000_000);
    const largeRes = await fetch(`${srv.url}/api/projects/utf8-large`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Origin: srv.url, Cookie: auth.cookieHeader },
      body: JSON.stringify({ schema: large }),
    });
    assert.equal(largeRes.status, 200, `Expected 200 for 15 MB UTF-8 schema, got ${largeRes.status}`);
  } finally {
    await srv.stop();
  }
});

test("T2-F10-05: PUT precondition conflicts (If-None-Match: * duplicate, If-Match: * missing -> 409, stale If-Match -> 409)", async () => {
  const srv = await startTestServer();
  try {
    const auth = await srv.loginAs(srv.editPassword);
    const common = { "Content-Type": "application/json", Origin: srv.url, Cookie: auth.cookieHeader };

    // If-Match: * on missing project MUST return 409 (NOT 404)
    const missingWildcard = await fetch(`${srv.url}/api/projects/missing-wild`, {
      method: "PUT",
      headers: { ...common, "If-Match": "*" },
      body: JSON.stringify({ schema: makeSchema("missing-wild") }),
    });
    assert.equal(missingWildcard.status, 409, "PUT with If-Match: * on missing project must return 409");
    const mwBody = await missingWildcard.json();
    assert.equal(mwBody.currentUpdatedAt, null);

    // Create v1
    const put1 = await fetch(`${srv.url}/api/projects/conf-proj`, {
      method: "PUT",
      headers: { ...common, "If-None-Match": "*" },
      body: JSON.stringify({ schema: makeSchema("conf-proj", "v1") }),
    });
    assert.equal(put1.status, 200);
    const etag1 = put1.headers.get("etag");

    // Duplicate If-None-Match: * -> 409 preserving v1
    const dup = await fetch(`${srv.url}/api/projects/conf-proj`, {
      method: "PUT",
      headers: { ...common, "If-None-Match": "*" },
      body: JSON.stringify({ schema: makeSchema("conf-proj", "overwrite") }),
    });
    assert.equal(dup.status, 409);

    // Bump to v2, then retry stale etag1 -> 409
    const put2 = await fetch(`${srv.url}/api/projects/conf-proj`, {
      method: "PUT",
      headers: { ...common, "If-Match": etag1 },
      body: JSON.stringify({ schema: makeSchema("conf-proj", "v2") }),
    });
    assert.equal(put2.status, 200);

    const stale = await fetch(`${srv.url}/api/projects/conf-proj`, {
      method: "PUT",
      headers: { ...common, "If-Match": etag1 },
      body: JSON.stringify({ schema: makeSchema("conf-proj", "stale") }),
    });
    assert.equal(stale.status, 409);

    const verify = await (await fetch(`${srv.url}/api/projects/conf-proj`, { headers: { Cookie: auth.cookieHeader } })).json();
    assert.equal(verify.schema.entities[0].name, "tbl_v2");
  } finally {
    await srv.stop();
  }
});

test("T2-F10-06: DELETE preconditions enforce 428 on existing project, 409 on stale ETag, and 404 on missing project", async () => {
  const srv = await startTestServer();
  try {
    const auth = await srv.loginAs(srv.editPassword);
    const put = await fetch(`${srv.url}/api/projects/del-target`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Origin: srv.url, Cookie: auth.cookieHeader },
      body: JSON.stringify({ schema: makeSchema("del-target") }),
    });
    assert.equal(put.status, 200);

    // Missing If-Match on existing project -> 428
    const noIfMatch = await fetch(`${srv.url}/api/projects/del-target`, {
      method: "DELETE",
      headers: { Origin: srv.url, Cookie: auth.cookieHeader },
    });
    assert.equal(noIfMatch.status, 428);

    // If-Match: * on existing project -> 428
    const starIfMatch = await fetch(`${srv.url}/api/projects/del-target`, {
      method: "DELETE",
      headers: { Origin: srv.url, Cookie: auth.cookieHeader, "If-Match": "*" },
    });
    assert.equal(starIfMatch.status, 428);

    // Stale specific If-Match on existing project -> 409 (row kept)
    const staleDel = await fetch(`${srv.url}/api/projects/del-target`, {
      method: "DELETE",
      headers: { Origin: srv.url, Cookie: auth.cookieHeader, "If-Match": '"2020-01-01T00:00:00.000Z:0"' },
    });
    assert.equal(staleDel.status, 409);
    assert.equal((await fetch(`${srv.url}/api/projects/del-target`, { headers: { Cookie: auth.cookieHeader } })).status, 200);

    // Missing project WITH specific If-Match -> 404
    const missingDel = await fetch(`${srv.url}/api/projects/no-such-project`, {
      method: "DELETE",
      headers: { Origin: srv.url, Cookie: auth.cookieHeader, "If-Match": '"2026-01-01T00:00:00.000Z:1"' },
    });
    assert.equal(missingDel.status, 404);
  } finally {
    await srv.stop();
  }
});

test("T2-F10-07: atomic concurrent races via Promise.all produce exact single winner and zero corruption", async () => {
  const srv = await startTestServer();
  try {
    const auth = await srv.loginAs(srv.editPassword);
    const common = { "Content-Type": "application/json", Origin: srv.url, Cookie: auth.cookieHeader };

    // 1. 5 simultaneous If-None-Match: * creates -> exact 1x 200, 4x 409
    const createRace = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        fetch(`${srv.url}/api/projects/race-create`, {
          method: "PUT",
          headers: { ...common, "If-None-Match": "*" },
          body: JSON.stringify({ schema: makeSchema("race-create", `c${i}`) }),
        }),
      ),
    );
    assert.equal(createRace.filter((r) => r.status === 200).length, 1);
    assert.equal(createRace.filter((r) => r.status === 409).length, 4);

    const winner = createRace.find((r) => r.status === 200);
    const etag1 = winner.headers.get("etag");

    // 2. 5 simultaneous If-Match updates with same etag1 -> exact 1x 200 (v2), 4x 409
    const updateRace = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        fetch(`${srv.url}/api/projects/race-create`, {
          method: "PUT",
          headers: { ...common, "If-Match": etag1 },
          body: JSON.stringify({ schema: makeSchema("race-create", `u${i}`) }),
        }),
      ),
    );
    assert.equal(updateRace.filter((r) => r.status === 200).length, 1);
    assert.equal(updateRace.filter((r) => r.status === 409).length, 4);

    const updWinner = updateRace.find((r) => r.status === 200);
    const etag2 = updWinner.headers.get("etag");
    assert.equal((await updWinner.json()).version, 2);

    // 3. Simultaneous PUT + DELETE with same etag2 -> exact 1x 200 and 1x (409 or 404)
    const [putRes, delRes] = await Promise.all([
      fetch(`${srv.url}/api/projects/race-create`, {
        method: "PUT",
        headers: { ...common, "If-Match": etag2 },
        body: JSON.stringify({ schema: makeSchema("race-create", "final") }),
      }),
      fetch(`${srv.url}/api/projects/race-create`, {
        method: "DELETE",
        headers: { Origin: srv.url, Cookie: auth.cookieHeader, "If-Match": etag2 },
      }),
    ]);
    const statuses = [putRes.status, delRes.status].sort((a, b) => a - b);
    assert.equal(statuses[0], 200, `Expected exactly one winner (200), got ${JSON.stringify(statuses)}`);
    assert.ok(statuses[1] === 409 || statuses[1] === 404, `Expected loser 409 or 404, got ${statuses[1]}`);
  } finally {
    await srv.stop();
  }
});

test("T2-F10-08: SIGTERM and SIGINT abort in-flight AI request, exit 0, and cleanly close SQLite WAL", async () => {
  const dir = createTempWorkDir("erd-e2e-f10-sigterm-");
  const dbPath = join(dir, "erd.db");
  let mock;
  let srv1;
  let srv2;
  let srv3;

  try {
    mock = await startMockLiteLLM();
    srv1 = await startTestServer({
      tempDir: dir,
      dbPath,
      keepDir: true,
      env: { LITELLM_BASE_URL: mock.baseUrl },
    });
    const admin = await srv1.loginAs(srv1.adminPassword);

    // Save a project before shutting down
    const put = await fetch(`${srv1.url}/api/projects/sigterm-proj`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Origin: srv1.url, Cookie: admin.cookieHeader },
      body: JSON.stringify({ schema: makeSchema("sigterm-proj", "persisted") }),
    });
    assert.equal(put.status, 200);

    // Start a slow hung AI request (drain body & avoid keep-alive holding server.close())
    mock.enableBarrier();
    const aiPromise = fetch(`${srv1.url}/api/ai/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: srv1.url,
        Cookie: admin.cookieHeader,
        Connection: "close",
      },
      body: JSON.stringify({ model: "gpt-4o-mini", messages: [{ role: "user", content: "hang" }] }),
    }).then(
      async (res) => {
        await res.text().catch(() => "");
        return { ok: true, status: res.status };
      },
      (err) => ({ ok: false, error: err.message }),
    );

    await mock.waitForInFlight(1, 3_000);

    // 1. Send SIGTERM while AI call is in-flight
    const stopRes = await srv1.stop({ keepDir: true, signal: "SIGTERM", graceMs: 5_000 });
    srv1 = null;
    mock.releaseBarrier();

    const aiResult = await aiPromise;
    if (aiResult.ok) {
      assert.equal(aiResult.status, 503, `Expected 503 for AI call aborted by SIGTERM, got ${aiResult.status}`);
    }
    assert.equal(stopRes.code, 0, `Expected clean exit code 0 on SIGTERM, got ${stopRes.code}`);

    const walNonEmptyAfterTerm = existsSync(`${dbPath}-wal`) && statSync(`${dbPath}-wal`).size > 0;
    const shmExistsAfterTerm = existsSync(`${dbPath}-shm`);
    assert.equal(walNonEmptyAfterTerm, false, "WAL sidecar should be checkpointed on SIGTERM");
    assert.equal(shmExistsAfterTerm, false, "SHM sidecar should be removed on SIGTERM");

    // 2. Restart, verify SIGTERM persistence, save a second project, and verify SIGINT graceful DB close
    srv2 = await startTestServer({ tempDir: dir, dbPath, keepDir: true });
    const auth2 = await srv2.loginAs(srv2.editPassword);
    const get = await fetch(`${srv2.url}/api/projects/sigterm-proj`, { headers: { Cookie: auth2.cookieHeader } });
    assert.equal(get.status, 200);
    assert.equal((await get.json()).schema.entities[0].name, "tbl_persisted");

    const put2 = await fetch(`${srv2.url}/api/projects/sigint-proj`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Origin: srv2.url, Cookie: auth2.cookieHeader },
      body: JSON.stringify({ schema: makeSchema("sigint-proj", "sigint_persisted") }),
    });
    assert.equal(put2.status, 200);

    const stopResInt = await srv2.stop({ keepDir: true, signal: "SIGINT", graceMs: 5_000 });
    srv2 = null;
    assert.equal(stopResInt.code, 0, `Expected clean exit code 0 on SIGINT, got ${stopResInt.code}`);

    const walNonEmptyAfterInt = existsSync(`${dbPath}-wal`) && statSync(`${dbPath}-wal`).size > 0;
    const shmExistsAfterInt = existsSync(`${dbPath}-shm`);
    assert.equal(walNonEmptyAfterInt, false, "WAL sidecar should be checkpointed on SIGINT");
    assert.equal(shmExistsAfterInt, false, "SHM sidecar should be removed on SIGINT");

    // 3. Restart once more to verify both SIGTERM & SIGINT projects survived cleanly
    srv3 = await startTestServer({ tempDir: dir, dbPath, keepDir: true });
    const auth3 = await srv3.loginAs(srv3.editPassword);
    const getInt = await fetch(`${srv3.url}/api/projects/sigint-proj`, { headers: { Cookie: auth3.cookieHeader } });
    assert.equal(getInt.status, 200);
    assert.equal((await getInt.json()).schema.entities[0].name, "tbl_sigint_persisted");
  } finally {
    if (srv1) await srv1.stop({ keepDir: true });
    if (srv2) await srv2.stop({ keepDir: true });
    if (srv3) await srv3.stop({ keepDir: true });
    await mock?.close();
    removeTempDir(dir);
  }
});
