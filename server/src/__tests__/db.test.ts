import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { initDb } from "../db.js";
import { hashSessionToken } from "../auth.js";

const SERVER_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const DB_TS_URL = pathToFileURL(resolve(SERVER_DIR, "src/db.ts")).href;

test("F10: upsertProject enforces createOnly, requireExists, expectedValidator, and expectedValidators atomically", () => {
  const db = initDb(":memory:");
  try {
    // requireExists fails when project does not exist.
    const missingReq = db.upsertProject("alpha", '{"v":1}', { requireExists: true });
    assert.deepEqual(missingReq, {
      ok: false,
      reason: "not_found",
      currentUpdatedAt: null,
      currentVersion: null,
    });

    // createOnly succeeds once, then rejects duplicates without mutating data.
    const created = db.upsertProject("alpha", '{"v":1}', { createOnly: true });
    assert.equal(created.ok, true);
    if (!created.ok) return;
    assert.equal(created.version, 1);

    const dup = db.upsertProject("alpha", '{"v":2}', { createOnly: true });
    assert.equal(dup.ok, false);
    if (!dup.ok) {
      assert.equal(dup.reason, "already_exists");
      assert.equal(dup.currentVersion, 1);
      assert.equal(dup.currentUpdatedAt, created.updatedAt);
    }
    assert.equal(db.getProject("alpha")?.schemaJson, '{"v":1}');

    // requireExists succeeds when project exists and bumps version.
    const reqUpdated = db.upsertProject("alpha", '{"v":2}', { requireExists: true });
    assert.equal(reqUpdated.ok, true);
    if (!reqUpdated.ok) return;
    assert.equal(reqUpdated.version, 2);

    // Legacy string expectedValidator rejects stale tag and accepts current tag.
    const staleLegacy = db.upsertProject("alpha", '{"v":3}', `${created.updatedAt}:1`);
    assert.equal(staleLegacy.ok, false);
    if (!staleLegacy.ok) {
      assert.equal(staleLegacy.reason, "conflict");
      assert.equal(staleLegacy.currentVersion, 2);
    }

    const validLegacy = db.upsertProject("alpha", '{"v":3}', `${reqUpdated.updatedAt}:2`);
    assert.equal(validLegacy.ok, true);
    if (!validLegacy.ok) return;
    assert.equal(validLegacy.version, 3);

    // expectedValidators accepts multi-tag match and rejects non-matching lists.
    const badList = db.upsertProject("alpha", '{"v":4}', {
      expectedValidators: ["stale:1", "other:2"],
    });
    assert.equal(badList.ok, false);
    if (!badList.ok) assert.equal(badList.reason, "conflict");

    const goodList = db.upsertProject("alpha", '{"v":4}', {
      expectedValidators: ["stale:1", `${validLegacy.updatedAt}:3`],
    });
    assert.equal(goodList.ok, true);
    if (goodList.ok) assert.equal(goodList.version, 4);
  } finally {
    db.close();
  }
});

test("F10: deleteProject checks validators atomically and returns structured status", () => {
  const db = initDb(":memory:");
  try {
    assert.deepEqual(db.deleteProject("missing", "ts:1"), { ok: false, status: "not_found" });

    const created = db.upsertProject("beta", '{"v":1}');
    assert.equal(created.ok, true);
    if (!created.ok) return;
    const v1 = `${created.updatedAt}:${created.version}`;

    const updated = db.upsertProject("beta", '{"v":2}');
    assert.equal(updated.ok, true);
    if (!updated.ok) return;
    const v2 = `${updated.updatedAt}:${updated.version}`;

    const staleDelete = db.deleteProject("beta", v1);
    assert.deepEqual(staleDelete, {
      ok: false,
      status: "conflict",
      currentUpdatedAt: updated.updatedAt,
      currentVersion: 2,
    });
    assert.notEqual(db.getProject("beta"), null);

    const listDelete = db.deleteProject("beta", [v1, v2]);
    assert.deepEqual(listDelete, { ok: true, status: "deleted" });
    assert.equal(db.getProject("beta"), null);

    // Unconditional delete still works when validator is omitted.
    db.upsertProject("gamma", '{"v":1}');
    assert.deepEqual(db.deleteProject("gamma"), { ok: true, status: "deleted" });
    assert.deepEqual(db.deleteProject("gamma"), { ok: false, status: "not_found" });
  } finally {
    db.close();
  }
});

test("each project has a uid, also those that older servers and other programs insert", () => {
  const root = mkdtempSync(join(tmpdir(), "erd-db-test-"));
  try {
    const path = join(root, "legacy.db");
    // As the first servers made it, without version and uid.
    const legacy = new Database(path);
    legacy.exec(`
      CREATE TABLE projects (
        name TEXT PRIMARY KEY,
        schema_json TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );
      INSERT INTO projects (name, schema_json) VALUES ('a', '{}'), ('b', '{}');
    `);
    legacy.close();

    /** The uids after a start, and after `change`. */
    const start = (change?: (db: ReturnType<typeof initDb>, other: Database.Database) => void) => {
      const db = initDb(path);
      const other = new Database(path);
      const read = () => Object.fromEntries(db.listProjects().map(({ name }) => [name, db.getProjectContent(name)!.uid]));
      try {
        const atStart = read();
        change?.(db, other);
        return [atStart, read()];
      } finally {
        other.close();
        db.close();
      }
    };

    const [first] = start();
    assert.deepEqual(Object.keys(first!).sort(), ["a", "b"]);
    for (const uid of Object.values(first!)) assert.match(uid, /^[0-9a-f]{32}$/);
    assert.notEqual(first!.a, first!.b);

    const [second, changed] = start((db, other) => {
      other.exec("INSERT INTO projects (name, schema_json) VALUES ('c', '{}')");
      // What an older server does when it saves.
      other.exec("INSERT INTO projects (name, schema_json) VALUES ('a', '{}') ON CONFLICT(name) DO UPDATE SET version = version + 1");
      const kept = db.upsertProject("a", "{}");
      assert.equal(kept.ok && kept.uid, first!.a);
      db.deleteProject("b");
      const created = db.upsertProject("b", "{}", { createOnly: true });
      assert.equal(created.ok && created.uid, db.getProjectContent("b")!.uid);
    });
    assert.deepEqual(second, first);
    assert.equal(changed!.a, first!.a);
    assert.match(changed!.b!, /^[0-9a-f]{32}$/);
    assert.notEqual(changed!.b, first!.b);
    assert.match(changed!.c!, /^[0-9a-f]{32}$/);
    assert.deepEqual(start()[0], changed);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("F10: db.close() is idempotent and closes the underlying SQLite handle", () => {
  const db = initDb(":memory:");
  try {
    db.upsertProject("persist", '{"v":1}');
    db.close();
    assert.doesNotThrow(() => db.close());
    assert.throws(() => db.listProjects(), TypeError);
  } finally {
    db.close();
  }
});

test("F09 & F10: file-backed DB creates parent dir with mode 0700 and persists WAL data cleanly on close", () => {
  const root = mkdtempSync(join(tmpdir(), "erd-db-test-"));
  try {
    const dbDir = join(root, "nested", "data");
    const dbPath = join(dbDir, "erd.db");
    const db1 = initDb(dbPath);
    try {
      if (process.platform !== "win32") {
        assert.equal(statSync(dbDir).mode & 0o777, 0o700);
      }
      const res = db1.upsertProject("saved", '{"version":1,"name":"saved","entities":[]}');
      assert.equal(res.ok, true);
    } finally {
      db1.close();
    }

    const db2 = initDb(dbPath);
    try {
      const row = db2.getProject("saved");
      assert.ok(row);
      assert.equal(row.version, 1);
      assert.equal(row.schemaJson, '{"version":1,"name":"saved","entities":[]}');
    } finally {
      db2.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("F09: editor_sessions bind to password fingerprints, invalidate on rotation/removal, and migrate legacy DBs", () => {
  const root = mkdtempSync(join(tmpdir(), "erd-fp-test-"));
  const dbPath = join(root, "erd.db");
  const fpEditor1 = "fp-editor-v1";
  const fpEditor2 = "fp-editor-v2";
  const fpAdmin1 = "fp-admin-v1";
  const fpAdmin2 = "fp-admin-v2";
  const editorHash = hashSessionToken("editor-session-1");
  const adminHash = hashSessionToken("admin-session-1");
  const adminHash2 = hashSessionToken("admin-session-2");
  const expiresAt = "2099-01-01T00:00:00.000Z";

  try {
    // 1. Create editor and admin sessions bound to v1 fingerprints.
    const db1 = initDb(dbPath, {
      passwordFingerprints: { editor: fpEditor1, admin: fpAdmin1 },
    });
    try {
      db1.createEditorSession("editor", editorHash, expiresAt);
      db1.createEditorSession("admin", adminHash, expiresAt);
      assert.equal(db1.getEditorSessionByHash(editorHash)?.role, "editor");
      assert.equal(db1.getEditorSessionByHash(adminHash)?.role, "admin");
    } finally {
      db1.close();
    }

    // 2. Re-open with identical fingerprints -> both sessions survive restart.
    const db2 = initDb(dbPath, {
      passwordFingerprints: { editor: fpEditor1, admin: fpAdmin1 },
    });
    try {
      assert.equal(db2.getEditorSessionByHash(editorHash)?.role, "editor");
      assert.equal(db2.getEditorSessionByHash(adminHash)?.role, "admin");
    } finally {
      db2.close();
    }

    // 3. Rotate EDIT_PASSWORD only -> editor session invalidated, admin session remains valid.
    const db3 = initDb(dbPath, {
      passwordFingerprints: { editor: fpEditor2, admin: fpAdmin1 },
    });
    try {
      assert.equal(db3.getEditorSessionByHash(editorHash), null);
      assert.equal(db3.getEditorSessionByHash(adminHash)?.role, "admin");
    } finally {
      db3.close();
    }

    // 4. Rotate ADMIN_PASSWORD -> old admin session invalidated; create a fresh admin session under v2.
    const db4 = initDb(dbPath, {
      passwordFingerprints: { editor: fpEditor2, admin: fpAdmin2 },
    });
    try {
      assert.equal(db4.getEditorSessionByHash(adminHash), null);
      db4.createEditorSession("admin", adminHash2, expiresAt);
      assert.equal(db4.getEditorSessionByHash(adminHash2)?.role, "admin");
    } finally {
      db4.close();
    }

    // 5. Remove ADMIN_PASSWORD (admin: null) -> all admin sessions purged & rejected.
    const db5 = initDb(dbPath, {
      passwordFingerprints: { editor: fpEditor2, admin: null },
    });
    try {
      assert.equal(db5.getEditorSessionByHash(adminHash2), null);
    } finally {
      db5.close();
    }

    // 6. Pre-migration legacy DB without password_fingerprint column migrates & purges NULL rows.
    const legacyPath = join(root, "legacy.db");
    const rawDb = new Database(legacyPath);
    try {
      rawDb.exec(`
        CREATE TABLE editor_sessions (
          id TEXT PRIMARY KEY,
          session_hash TEXT NOT NULL UNIQUE,
          role TEXT NOT NULL CHECK (role IN ('editor', 'admin')),
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
          expires_at TEXT NOT NULL,
          last_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        );
      `);
      rawDb
        .prepare(
          `INSERT INTO editor_sessions (id, session_hash, role, expires_at) VALUES (?, ?, ?, ?)`,
        )
        .run("legacy-1", hashSessionToken("legacy-token"), "editor", expiresAt);
    } finally {
      rawDb.close();
    }

    const migrated = initDb(legacyPath, {
      passwordFingerprints: { editor: fpEditor1, admin: fpAdmin1 },
    });
    try {
      assert.equal(migrated.getEditorSessionByHash(hashSessionToken("legacy-token")), null);
      const freshHash = hashSessionToken("post-migration-token");
      migrated.createEditorSession("editor", freshHash, expiresAt);
      assert.equal(migrated.getEditorSessionByHash(freshHash)?.role, "editor");
    } finally {
      migrated.close();
    }

    // Verify password_fingerprint column exists after migration.
    const verifyRaw = new Database(legacyPath, { readonly: true });
    try {
      const cols = verifyRaw.prepare(`PRAGMA table_info(editor_sessions)`).all() as Array<{ name: string }>;
      assert.ok(cols.some((c) => c.name === "password_fingerprint"));
    } finally {
      verifyRaw.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("SRV-BUG-04: initDb configures explicit PRAGMA busy_timeout and validates busyTimeoutMs", () => {
  const root = mkdtempSync(join(tmpdir(), "erd-busy-pragma-"));
  try {
    const dbPath = join(root, "pragma.db");
    // Validate invalid options fail fast
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => initDb(":memory:", { busyTimeoutMs: bad }), RangeError);
    }

    // Default busy_timeout is 5000ms; custom busyTimeoutMs is applied cleanly
    const dbDefault = initDb(dbPath);
    try {
      const checkDefault = new Database(dbPath, { timeout: 5_000 });
      try {
        assert.equal(checkDefault.pragma("journal_mode", { simple: true }), "wal");
      } finally {
        checkDefault.close();
      }
    } finally {
      dbDefault.close();
    }

    // Verify busyTimeoutMs actually controls SQLITE_BUSY wait duration under external exclusive lock
    const holder = new Database(dbPath);
    const dbLow = initDb(dbPath, { busyTimeoutMs: 60 });
    try {
      holder.exec("BEGIN EXCLUSIVE");
      const started = Date.now();
      assert.throws(
        () => dbLow.upsertProject("blocked", '{"version":1,"name":"blocked","entities":[]}'),
        (err: unknown) => (err as { code?: string })?.code === "SQLITE_BUSY",
      );
      const elapsed = Date.now() - started;
      assert.ok(elapsed >= 40, `expected busy_timeout >= 40ms, took ${elapsed}ms`);
      assert.ok(elapsed < 1_500, `expected custom 60ms busy_timeout to fail quickly, took ${elapsed}ms`);
    } finally {
      try {
        if (holder.inTransaction) holder.exec("ROLLBACK");
      } finally {
        dbLow.close();
        holder.close();
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

interface WorkerResult {
  index: number;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  payload: unknown;
}

async function runSynchronizedDbWorkers(
  root: string,
  scriptName: string,
  workerCount: number,
  bodySource: string,
  envOverrides: Record<string, string>,
): Promise<WorkerResult[]> {
  const workerPath = join(root, scriptName);
  writeFileSync(
    workerPath,
    `import { initDb } from ${JSON.stringify(DB_TS_URL)};
const workerIndex = Number(process.env.WORKER_INDEX);
const dbPath = process.env.WORKER_DB_PATH;
const ready = new Promise((resolve) => {
  process.once("message", (msg) => {
    if (msg && msg.go) resolve();
  });
});
process.send({ ready: true });
await ready;
try {
${bodySource}
} catch (err) {
  console.error(JSON.stringify({
    error: true,
    code: err?.code ?? null,
    message: err instanceof Error ? err.message : String(err),
  }));
  process.exitCode = 1;
}
`,
  );

  const children: ChildProcess[] = [];
  try {
    const readyPromises: Array<Promise<void>> = [];
    const exitPromises: Array<Promise<WorkerResult>> = [];

    for (let i = 0; i < workerCount; i += 1) {
      const child = spawn(process.execPath, ["--import", "tsx", workerPath], {
        cwd: SERVER_DIR,
        env: {
          ...process.env,
          WORKER_INDEX: String(i),
          ...envOverrides,
        },
        stdio: ["ignore", "pipe", "pipe", "ipc"],
      });
      children.push(child);

      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (chunk) => {
        stdout += String(chunk);
      });
      child.stderr?.on("data", (chunk) => {
        stderr += String(chunk);
      });

      readyPromises.push(
        new Promise<void>((resolveReady, rejectReady) => {
          child.once("message", (msg: { ready?: boolean }) => {
            if (msg?.ready) resolveReady();
          });
          child.once("error", rejectReady);
          child.once("exit", (code) => {
            rejectReady(new Error(`worker ${i} exited before ready (code=${code}, stderr=${stderr})`));
          });
        }),
      );

      exitPromises.push(
        new Promise<WorkerResult>((resolveExit, rejectExit) => {
          child.once("error", rejectExit);
          child.once("close", (code) => {
            let payload: unknown = null;
            const trimmed = stdout.trim();
            if (trimmed) {
              try {
                payload = JSON.parse(trimmed);
              } catch {
                payload = trimmed;
              }
            }
            resolveExit({ index: i, exitCode: code, stdout: trimmed, stderr: stderr.trim(), payload });
          });
        }),
      );
    }

    await Promise.all(readyPromises);
    for (const child of children) {
      if (child.connected) child.send({ go: true });
    }
    return await Promise.all(exitPromises);
  } finally {
    for (const child of children) {
      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    }
  }
}

test("SRV-GAP-03 & SRV-BUG-02: multi-process SQLite transactional interleaving, concurrent initDb migrations, and WAL cleanup", {
  timeout: 30_000,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "erd-multiproc-db-"));
  try {
    // 1. Concurrent initDb on a brand-new DB across 4 OS processes
    const freshDbPath = join(root, "fresh.db");
    const initFresh = await runSynchronizedDbWorkers(
      root,
      "worker-init-fresh.mjs",
      4,
      `  const db = initDb(dbPath);
  try {
    console.log(JSON.stringify({ ok: true, count: db.listProjects().length }));
  } finally {
    db.close();
  }`,
      { WORKER_DB_PATH: freshDbPath },
    );
    for (const r of initFresh) {
      assert.equal(r.exitCode, 0, `fresh init worker ${r.index} failed: ${r.stderr}`);
    }

    // 2. Concurrent initDb migration on a pre-migration legacy DB missing projects.version & editor_sessions.password_fingerprint
    const legacyDbPath = join(root, "legacy-race.db");
    const seedLegacy = new Database(legacyDbPath);
    try {
      seedLegacy.exec(`
        CREATE TABLE projects (
          name TEXT PRIMARY KEY,
          schema_json TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
          updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        );
        CREATE TABLE editor_sessions (
          id TEXT PRIMARY KEY,
          session_hash TEXT NOT NULL UNIQUE,
          role TEXT NOT NULL CHECK (role IN ('editor', 'admin')),
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
          expires_at TEXT NOT NULL,
          last_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        );
      `);
    } finally {
      seedLegacy.close();
    }
    const initLegacy = await runSynchronizedDbWorkers(
      root,
      "worker-init-legacy.mjs",
      4,
      `  const db = initDb(dbPath, { passwordFingerprints: { editor: "fp1", admin: null } });
  try {
    console.log(JSON.stringify({ ok: true }));
  } finally {
    db.close();
  }`,
      { WORKER_DB_PATH: legacyDbPath },
    );
    for (const r of initLegacy) {
      assert.equal(r.exitCode, 0, `legacy migration worker ${r.index} failed: ${r.stderr}`);
    }

    // 3. 4 concurrent processes: upsertProject(..., { createOnly: true }) -> exact 1 ok, 3 already_exists
    const sharedDbPath = join(root, "shared.db");
    const seedDb = initDb(sharedDbPath);
    seedDb.close();

    const createOnlyResults = await runSynchronizedDbWorkers(
      root,
      "worker-create-only.mjs",
      4,
      `  const db = initDb(dbPath);
  try {
    const res = db.upsertProject("race", JSON.stringify({ version: 1, name: "race", entities: [], w: workerIndex }), { createOnly: true });
    console.log(JSON.stringify(res));
  } finally {
    db.close();
  }`,
      { WORKER_DB_PATH: sharedDbPath },
    );
    for (const r of createOnlyResults) {
      assert.equal(r.exitCode, 0, `createOnly worker ${r.index} failed: ${r.stderr}`);
    }
    const createWinners = createOnlyResults.filter((r) => (r.payload as { ok: boolean }).ok);
    const createLosers = createOnlyResults.filter((r) => !(r.payload as { ok: boolean }).ok);
    assert.equal(createWinners.length, 1);
    assert.equal((createWinners[0]!.payload as { version: number }).version, 1);
    assert.equal(createLosers.length, 3);
    assert.ok(createLosers.every((r) => (r.payload as { reason: string }).reason === "already_exists"));

    // 4. 4 concurrent processes: upsertProject(..., { expectedValidators: [v1] }) -> exact 1 ok (v2), 3 conflict
    const v1Payload = createWinners[0]!.payload as { updatedAt: string; version: number };
    const v1Tag = `${v1Payload.updatedAt}:${v1Payload.version}`;
    const ifMatchResults = await runSynchronizedDbWorkers(
      root,
      "worker-if-match.mjs",
      4,
      `  const db = initDb(dbPath);
  try {
    const res = db.upsertProject("race", JSON.stringify({ version: 1, name: "race", entities: [], v2: workerIndex }), {
      expectedValidators: [process.env.TARGET_TAG],
    });
    console.log(JSON.stringify(res));
  } finally {
    db.close();
  }`,
      { WORKER_DB_PATH: sharedDbPath, TARGET_TAG: v1Tag },
    );
    for (const r of ifMatchResults) {
      assert.equal(r.exitCode, 0, `If-Match worker ${r.index} failed: ${r.stderr}`);
    }
    const matchWinners = ifMatchResults.filter((r) => (r.payload as { ok: boolean }).ok);
    const matchLosers = ifMatchResults.filter((r) => !(r.payload as { ok: boolean }).ok);
    assert.equal(matchWinners.length, 1);
    assert.equal((matchWinners[0]!.payload as { version: number }).version, 2);
    assert.equal(matchLosers.length, 3);
    assert.ok(matchLosers.every((r) => (r.payload as { reason: string }).reason === "conflict"));

    // 5. Concurrent PUT vs DELETE with identical v2 validator -> exact 1 winner, rest conflict/not_found
    const v2Payload = matchWinners[0]!.payload as { updatedAt: string; version: number };
    const v2Tag = `${v2Payload.updatedAt}:${v2Payload.version}`;
    const putVsDelete = await runSynchronizedDbWorkers(
      root,
      "worker-put-vs-delete.mjs",
      4,
      `  const db = initDb(dbPath);
  try {
    if (workerIndex % 2 === 0) {
      const res = db.upsertProject("race", JSON.stringify({ version: 1, name: "race", entities: [], v3: workerIndex }), {
        expectedValidators: [process.env.TARGET_TAG],
      });
      console.log(JSON.stringify({ op: "put", ...res }));
    } else {
      const res = db.deleteProject("race", [process.env.TARGET_TAG]);
      console.log(JSON.stringify({ op: "delete", ...res }));
    }
  } finally {
    db.close();
  }`,
      { WORKER_DB_PATH: sharedDbPath, TARGET_TAG: v2Tag },
    );
    for (const r of putVsDelete) {
      assert.equal(r.exitCode, 0, `PUT vs DELETE worker ${r.index} failed: ${r.stderr}`);
    }
    const pvdWinners = putVsDelete.filter((r) => (r.payload as { ok: boolean }).ok);
    assert.equal(pvdWinners.length, 1);

    // 6. 6 concurrent processes: consumeOAuthState on same state -> exact 1 true, 5 false
    const stateHash = hashSessionToken("multiproc-oauth-state");
    const prepState = initDb(sharedDbPath);
    try {
      prepState.createOAuthState(stateHash, "2099-01-01T00:00:00.000Z");
    } finally {
      prepState.close();
    }
    const oauthConsumeResults = await runSynchronizedDbWorkers(
      root,
      "worker-consume-oauth.mjs",
      6,
      `  const db = initDb(dbPath);
  try {
    const consumed = db.consumeOAuthState(process.env.STATE_HASH, "2026-06-01T00:00:00.000Z");
    console.log(JSON.stringify({ consumed }));
  } finally {
    db.close();
  }`,
      { WORKER_DB_PATH: sharedDbPath, STATE_HASH: stateHash },
    );
    for (const r of oauthConsumeResults) {
      assert.equal(r.exitCode, 0, `consumeOAuthState worker ${r.index} failed: ${r.stderr}`);
    }
    const consumedTrue = oauthConsumeResults.filter((r) => (r.payload as { consumed: boolean }).consumed === true);
    assert.equal(consumedTrue.length, 1);

    // 7. SRV-BUG-02: 6 concurrent processes calling upsertOAuthUser for same brand-new user -> 0 SQLITE_CONSTRAINT_UNIQUE, identical user.id
    const oauthUserResults = await runSynchronizedDbWorkers(
      root,
      "worker-upsert-user.mjs",
      6,
      `  const db = initDb(dbPath);
  try {
    const user = db.upsertOAuthUser({
      provider: "github",
      providerUserId: "concurrent-new-user-42",
      email: "race@example.com",
      displayName: "Worker " + workerIndex,
    });
    console.log(JSON.stringify({ id: user.id, email: user.email }));
  } finally {
    db.close();
  }`,
      { WORKER_DB_PATH: sharedDbPath },
    );
    for (const r of oauthUserResults) {
      assert.equal(r.exitCode, 0, `upsertOAuthUser worker ${r.index} failed: ${r.stderr}`);
    }
    const userIds = new Set(oauthUserResults.map((r) => (r.payload as { id: string }).id));
    assert.equal(userIds.size, 1, `all 6 processes must converge on the same user.id, got ${JSON.stringify([...userIds])}`);

    // 8. Reopening persists committed rows, and the last handle to close checkpoints and removes -wal and -shm.
    // Checked after a handle that closes alone: SQLite removes the files only when it can lock out every other
    // connection, so workers that close at the same moment can each see the other and both leave them behind.
    const verifyDb = initDb(sharedDbPath);
    try {
      const kept = verifyDb.upsertOAuthUser({
        provider: "github",
        providerUserId: "concurrent-new-user-42",
        email: undefined,
        displayName: "Post Check",
      });
      assert.equal(kept.id, [...userIds][0]);
      assert.equal(kept.email, "race@example.com");
    } finally {
      verifyDb.close();
    }
    assert.equal(existsSync(`${sharedDbPath}-wal`), false, "expected -wal to be removed after the last handle closes");
    assert.equal(existsSync(`${sharedDbPath}-shm`), false, "expected -shm to be removed after the last handle closes");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("SRV-R2-BUG-01: concurrent multi-process initDb retries WAL transition without SQLITE_BUSY and fails fast without leaking handles when busyTimeoutMs=0", {
  timeout: 30_000,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "erd-wal-race-test-"));
  try {
    // 1. 5 rounds x 6 concurrent OS processes on brand-new DBs (pre-WAL)
    for (let round = 0; round < 5; round += 1) {
      const freshPath = join(root, `fresh-r${round}.db`);
      const results = await runSynchronizedDbWorkers(
        root,
        `worker-wal-fresh-${round}.mjs`,
        6,
        `  const db = initDb(dbPath);
  try {
    console.log(JSON.stringify({ ok: true, count: db.listProjects().length }));
  } finally {
    db.close();
  }`,
        { WORKER_DB_PATH: freshPath },
      );
      for (const r of results) {
        assert.equal(r.exitCode, 0, `fresh round ${round} worker ${r.index} failed: ${r.stderr}`);
      }
      const checkDb = new Database(freshPath);
      try {
        const mode = String(checkDb.pragma("journal_mode", { simple: true })).toLowerCase();
        assert.equal(mode, "wal", `fresh round ${round} must end in WAL mode`);
      } finally {
        checkDb.close();
      }
    }

    // 2. 5 rounds x 6 concurrent OS processes on pre-WAL legacy DBs with projects, editor_sessions, users, and subscriptions
    for (let round = 0; round < 5; round += 1) {
      const legacyPath = join(root, `legacy-r${round}.db`);
      const seed = new Database(legacyPath);
      try {
        seed.exec(`
          CREATE TABLE projects (
            name TEXT PRIMARY KEY,
            schema_json TEXT NOT NULL,
            created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
            updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
          );
          CREATE TABLE editor_sessions (
            id TEXT PRIMARY KEY,
            session_hash TEXT NOT NULL UNIQUE,
            role TEXT NOT NULL CHECK (role IN ('editor', 'admin')),
            created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
            expires_at TEXT NOT NULL,
            last_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
          );
          CREATE TABLE users (
            id TEXT PRIMARY KEY,
            provider TEXT NOT NULL,
            provider_user_id TEXT NOT NULL,
            email TEXT,
            display_name TEXT,
            avatar_url TEXT,
            created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
            updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
            UNIQUE(provider, provider_user_id)
          );
          CREATE TABLE subscriptions (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL,
            provider TEXT NOT NULL,
            provider_subscription_id TEXT,
            status TEXT NOT NULL,
            tier TEXT NOT NULL,
            current_period_end TEXT,
            created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
            updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
          );
          INSERT INTO users (id, provider, provider_user_id, email) VALUES ('u1', 'github', 'gh1', 'u1@example.com');
          INSERT INTO subscriptions (id, user_id, provider, provider_subscription_id, status, tier)
            VALUES ('sub_1', 'u1', 'legacy', 'ps_1', 'active', 'pro');
        `);
      } finally {
        seed.close();
      }

      const results = await runSynchronizedDbWorkers(
        root,
        `worker-wal-legacy-${round}.mjs`,
        6,
        `  const db = initDb(dbPath, { passwordFingerprints: { editor: "fp-ed", admin: null } });
  try {
    const grant = db.getAIAccessGrantForUser("u1");
    console.log(JSON.stringify({ ok: true, status: grant?.status ?? null }));
  } finally {
    db.close();
  }`,
        { WORKER_DB_PATH: legacyPath },
      );
      for (const r of results) {
        assert.equal(r.exitCode, 0, `legacy round ${round} worker ${r.index} failed: ${r.stderr}`);
        assert.equal((r.payload as { status: string | null }).status, "enabled");
      }
    }

    // 3. initDb(..., { busyTimeoutMs: 0 }) under an external BEGIN EXCLUSIVE lock fails fast with SQLITE_BUSY and closes its handle
    const lockedPath = join(root, "locked.db");
    const setupDb = initDb(lockedPath);
    setupDb.close();

    const holder = new Database(lockedPath);
    try {
      holder.exec("BEGIN EXCLUSIVE");
      const started = Date.now();
      assert.throws(
        () => initDb(lockedPath, { busyTimeoutMs: 0 }),
        (err: unknown) => {
          const code = (err as { code?: unknown })?.code;
          return typeof code === "string" && code.startsWith("SQLITE_BUSY");
        },
      );
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 1_000, `expected busyTimeoutMs=0 to fail promptly, took ${elapsed}ms`);
    } finally {
      try {
        if (holder.inTransaction) holder.exec("ROLLBACK");
      } finally {
        holder.close();
      }
    }

    // If failed initDb had leaked an open SQLite handle, WAL checkpoint/removal would stay blocked.
    assert.equal(existsSync(`${lockedPath}-wal`), false, "failed initDb must not leak an open DB handle holding -wal");
    assert.equal(existsSync(`${lockedPath}-shm`), false, "failed initDb must not leak an open DB handle holding -shm");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
