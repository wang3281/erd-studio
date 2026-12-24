import assert from "node:assert/strict";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createTempWorkDir, removeTempDir, startTestServer } from "../helpers/server-harness.mjs";

function makeSchema(name, entityName = "users") {
  return {
    version: 1,
    name,
    entities: [
      {
        id: "e1",
        name: entityName,
        position: { x: 80, y: 80 },
        width: 220,
        height: 68,
        columns: [
          {
            id: "c1",
            name: "id",
            type: "INT",
            nullable: false,
            isPrimaryKey: true,
            isForeignKey: false,
          },
        ],
      },
    ],
    relations: [],
    viewport: { x: 0, y: 0, zoom: 1 },
  };
}

test("T1-F10-01: full project CRUD lifecycle and ETag version format", async () => {
  const srv = await startTestServer();
  try {
    const auth = await srv.loginAs(srv.editPassword);
    const baseHeaders = { Origin: srv.url, Cookie: auth.cookieHeader };

    // Create v1
    const put1 = await fetch(`${srv.url}/api/projects/demo`, {
      method: "PUT",
      headers: { ...baseHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ schema: makeSchema("demo") }),
    });
    assert.equal(put1.status, 200);
    const body1 = await put1.json();
    assert.equal(body1.ok, true);
    assert.equal(body1.version, 1);
    const etag1 = put1.headers.get("etag");
    assert.equal(etag1, `"${body1.updatedAt}:1"`);

    // List
    const listRes = await fetch(`${srv.url}/api/projects`, { headers: { Cookie: auth.cookieHeader } });
    assert.equal(listRes.status, 200);
    const list = await listRes.json();
    assert.ok(list.projects.some((p) => p.name === "demo" && p.version === 1));

    // Get
    const getRes = await fetch(`${srv.url}/api/projects/demo`, { headers: { Cookie: auth.cookieHeader } });
    assert.equal(getRes.status, 200);
    assert.equal(getRes.headers.get("etag"), etag1);
    const loaded = await getRes.json();
    assert.equal(loaded.schema.name, "demo");
    assert.equal(loaded.version, 1);

    // Update v2 with If-Match
    const put2 = await fetch(`${srv.url}/api/projects/demo`, {
      method: "PUT",
      headers: { ...baseHeaders, "Content-Type": "application/json", "If-Match": etag1 },
      body: JSON.stringify({ schema: makeSchema("demo", "accounts") }),
    });
    assert.equal(put2.status, 200);
    const body2 = await put2.json();
    assert.equal(body2.version, 2);
    const etag2 = put2.headers.get("etag");
    assert.equal(etag2, `"${body2.updatedAt}:2"`);

    // Delete with v2 ETag
    const del = await fetch(`${srv.url}/api/projects/demo`, {
      method: "DELETE",
      headers: { ...baseHeaders, "If-Match": etag2 },
    });
    assert.equal(del.status, 200);

    // Subsequent GET returns 404
    const afterDel = await fetch(`${srv.url}/api/projects/demo`, { headers: { Cookie: auth.cookieHeader } });
    assert.equal(afterDel.status, 404);
  } finally {
    await srv.stop();
  }
});

test("T1-F10-02: minimal valid schema (optional relations and viewport omitted) is accepted", async () => {
  const srv = await startTestServer();
  try {
    const auth = await srv.loginAs(srv.editPassword);
    const minimal = { version: 1, name: "minimal", entities: [] };

    const putRes = await fetch(`${srv.url}/api/projects/minimal`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Origin: srv.url,
        Cookie: auth.cookieHeader,
      },
      body: JSON.stringify({ schema: minimal }),
    });
    assert.equal(putRes.status, 200);

    const getRes = await fetch(`${srv.url}/api/projects/minimal`, {
      headers: { Cookie: auth.cookieHeader },
    });
    assert.equal(getRes.status, 200);
    const data = await getRes.json();
    assert.deepEqual(data.schema, minimal);
  } finally {
    await srv.stop();
  }
});

test("T1-F10-03: Korean and punctuation project names round-trip cleanly", async () => {
  const srv = await startTestServer();
  try {
    const auth = await srv.loginAs(srv.editPassword);
    const name = "한글 프로젝트 [1] (v2)";
    const encoded = encodeURIComponent(name);

    const putRes = await fetch(`${srv.url}/api/projects/${encoded}`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Origin: srv.url,
        Cookie: auth.cookieHeader,
      },
      body: JSON.stringify({ schema: makeSchema(name) }),
    });
    assert.equal(putRes.status, 200);

    const getRes = await fetch(`${srv.url}/api/projects/${encoded}`, {
      headers: { Cookie: auth.cookieHeader },
    });
    assert.equal(getRes.status, 200);
    const body = await getRes.json();
    assert.equal(body.schema.name, name);
  } finally {
    await srv.stop();
  }
});

test("T1-F10-04: If-None-Match: *, comma-separated If-Match list, and If-Match: * on existing project succeed", async () => {
  const srv = await startTestServer();
  try {
    const auth = await srv.loginAs(srv.editPassword);
    const common = {
      "Content-Type": "application/json",
      Origin: srv.url,
      Cookie: auth.cookieHeader,
    };

    const p1 = await fetch(`${srv.url}/api/projects/precond`, {
      method: "PUT",
      headers: { ...common, "If-None-Match": "*" },
      body: JSON.stringify({ schema: makeSchema("precond") }),
    });
    assert.equal(p1.status, 200);
    const etag1 = p1.headers.get("etag");

    const p2 = await fetch(`${srv.url}/api/projects/precond`, {
      method: "PUT",
      headers: { ...common, "If-Match": `"2020-01-01T00:00:00.000Z:0", ${etag1}` },
      body: JSON.stringify({ schema: makeSchema("precond", "v2_tbl") }),
    });
    assert.equal(p2.status, 200);
    assert.equal((await p2.json()).version, 2);

    const p3 = await fetch(`${srv.url}/api/projects/precond`, {
      method: "PUT",
      headers: { ...common, "If-Match": "*" },
      body: JSON.stringify({ schema: makeSchema("precond", "v3_tbl") }),
    });
    assert.equal(p3.status, 200);
    assert.equal((await p3.json()).version, 3);
  } finally {
    await srv.stop();
  }
});

test("T1-F10-05: PROJECT_READ_ACCESS=private vs public enforces read permissions while always gating writes", async () => {
  const privSrv = await startTestServer();
  let pubSrv;

  try {
    pubSrv = await startTestServer({ env: { PROJECT_READ_ACCESS: "public" } });
    const anonPriv = await fetch(`${privSrv.url}/api/projects`);
    assert.equal(anonPriv.status, 401);

    const auth = await pubSrv.loginAs(pubSrv.editPassword);
    const put = await fetch(`${pubSrv.url}/api/projects/pub-doc`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Origin: pubSrv.url, Cookie: auth.cookieHeader },
      body: JSON.stringify({ schema: makeSchema("pub-doc") }),
    });
    assert.equal(put.status, 200);

    // Anonymous reads succeed in public mode
    const anonList = await fetch(`${pubSrv.url}/api/projects`);
    assert.equal(anonList.status, 200);
    const anonGet = await fetch(`${pubSrv.url}/api/projects/pub-doc`);
    assert.equal(anonGet.status, 200);

    // Anonymous writes still fail 401
    const anonPut = await fetch(`${pubSrv.url}/api/projects/pub-doc`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Origin: pubSrv.url },
      body: JSON.stringify({ schema: makeSchema("pub-doc") }),
    });
    assert.equal(anonPut.status, 401);
  } finally {
    await pubSrv?.stop();
    await privSrv.stop();
  }
});

test("T1-F10-06: graceful SIGTERM exits 0, checkpoints/cleans SQLite WAL sidecars, and persists data", async () => {
  const dir = createTempWorkDir("erd-e2e-f10-wal-");
  const dbPath = join(dir, "erd.db");
  let srv1;
  let srv2;

  try {
    srv1 = await startTestServer({ tempDir: dir, dbPath, keepDir: true });
    const auth = await srv1.loginAs(srv1.editPassword);

    const put = await fetch(`${srv1.url}/api/projects/wal-check`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Origin: srv1.url, Cookie: auth.cookieHeader },
      body: JSON.stringify({ schema: makeSchema("wal-check", "orders") }),
    });
    assert.equal(put.status, 200);

    const stopResult = await srv1.stop({ keepDir: true, signal: "SIGTERM" });
    srv1 = null;

    assert.equal(stopResult.code, 0, `Expected clean exit code 0 on SIGTERM, got ${stopResult.code}`);
    assert.equal(stopResult.signal, null);

    // When db.close() runs cleanly in WAL mode, -wal and -shm sidecar files are checkpointed and removed
    const walExists = existsSync(`${dbPath}-wal`) && statSync(`${dbPath}-wal`).size > 0;
    const shmExists = existsSync(`${dbPath}-shm`);
    assert.equal(walExists, false, "Expected SQLite -wal file to be cleanly checkpointed/removed on SIGTERM");
    assert.equal(shmExists, false, "Expected SQLite -shm file to be cleanly removed on SIGTERM");

    // Restart second server on same DB and confirm data survives intact
    srv2 = await startTestServer({ tempDir: dir, dbPath, keepDir: true });
    const auth2 = await srv2.loginAs(srv2.editPassword);
    const get = await fetch(`${srv2.url}/api/projects/wal-check`, {
      headers: { Cookie: auth2.cookieHeader },
    });
    assert.equal(get.status, 200);
    const loaded = await get.json();
    assert.equal(loaded.schema.entities[0].name, "orders");
    assert.equal(loaded.version, 1);
  } finally {
    if (srv1) await srv1.stop({ keepDir: true });
    if (srv2) await srv2.stop({ keepDir: true });
    removeTempDir(dir);
  }
});
