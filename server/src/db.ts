import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { mkdirSync, existsSync } from "node:fs";
import { dirname } from "node:path";

export interface ProjectMetaRow {
  name: string;
  updatedAt: string;
  version: number;
}

export interface ProjectRow extends ProjectMetaRow {
  schemaJson: string;
}

export interface ProjectContentRow extends ProjectMetaRow {
  /** Stays when the project is saved. A new project with the name of a deleted one gets another. */
  uid: string;
  /** The stored JSON in UTF-8, as it is. */
  schemaJson: Buffer;
  /** SQLite's opinion. It also refuses JSON that is nested more than 1,000 levels deep. */
  isValidJson: boolean;
}

export interface UpsertProjectOptions {
  expectedValidator?: string;
  expectedValidators?: readonly string[];
  createOnly?: boolean;
  requireExists?: boolean;
}

export type UpsertProjectResult =
  | { ok: true; updatedAt: string; version: number; uid: string }
  | {
      ok: false;
      reason: "already_exists" | "not_found" | "conflict";
      currentUpdatedAt: string | null;
      currentVersion: number | null;
    };

export type DeleteProjectResult =
  | { ok: true; status: "deleted" }
  | { ok: false; status: "not_found" }
  | { ok: false; status: "conflict"; currentUpdatedAt: string; currentVersion: number };

export interface PasswordFingerprints {
  editor?: string | null;
  admin?: string | null;
}

export interface InitDbOptions {
  passwordFingerprints?: PasswordFingerprints;
  busyTimeoutMs?: number;
}

const DEFAULT_BUSY_TIMEOUT_MS = 5_000;

export type AIAccessGrantStatus = "enabled" | "disabled";

export interface AuthenticatedUser {
  id: string;
  provider: string;
  providerUserId: string;
  email: string | null;
  displayName: string | null;
  avatarUrl: string | null;
}

export interface UpsertOAuthUserInput {
  provider: string;
  providerUserId: string;
  email?: string | null;
  displayName?: string | null;
  avatarUrl?: string | null;
}

export interface SessionRow {
  id: string;
  userId: string;
  expiresAt: string;
}

export type EditorRole = "editor" | "admin";

export interface EditorSessionRow {
  id: string;
  role: EditorRole;
  expiresAt: string;
}

export interface EditorSessionStore {
  createEditorSession(role: EditorRole, sessionHash: string, expiresAt: string): EditorSessionRow;
  getEditorSessionByHash(sessionHash: string, nowIso?: string): EditorSessionRow | null;
  deleteEditorSessionByHash(sessionHash: string): boolean;
}

export interface AIAccessGrantRow {
  id: string;
  userId: string;
  provider: string;
  providerGrantId: string | null;
  status: AIAccessGrantStatus;
  label: string;
  expiresAt: string | null;
  updatedAt: string;
}

export interface AuthStore {
  upsertOAuthUser(input: UpsertOAuthUserInput): AuthenticatedUser;
  createOAuthState(stateHash: string, expiresAt: string): void;
  consumeOAuthState(stateHash: string, nowIso: string): boolean;
  createSession(userId: string, sessionHash: string, expiresAt: string): SessionRow;
  getUserBySessionHash(sessionHash: string, nowIso?: string): AuthenticatedUser | null;
  deleteSessionByHash(sessionHash: string): boolean;
  getAIAccessGrantForUser(userId: string): AIAccessGrantRow | null;
  setAIAccessGrant(row: Omit<AIAccessGrantRow, "id" | "updatedAt">): AIAccessGrantRow;
}

export interface ProjectStore {
  listProjects(): ProjectMetaRow[];
  getProject(name: string): ProjectRow | null;
  getProjectMeta(name: string): ProjectMetaRow | null;
  /** For passing a project on. Much faster for large projects than reading, parsing and writing it in JavaScript. */
  getProjectContent(name: string): ProjectContentRow | null;
  /** Changes when another program has written to the database, such as the sqlite3 command. */
  getOutsideChanges(): number;
  hasProject(name: string): boolean;
  upsertProject(
    name: string,
    schemaJson: string,
    expectedOrOptions?: string | UpsertProjectOptions,
  ): UpsertProjectResult;
  deleteProject(
    name: string,
    expectedValidator?: string | readonly string[],
  ): DeleteProjectResult;
}

export interface DB extends AuthStore, EditorSessionStore, ProjectStore {
  close(): void;
}

const SLEEP_LOCK = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(SLEEP_LOCK, 0, 0, ms);
}

function isSqliteBusyOrLocked(err: unknown): boolean {
  if (err === null || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  return (
    typeof code === "string" &&
    (code === "SQLITE_BUSY" ||
      code.startsWith("SQLITE_BUSY_") ||
      code === "SQLITE_LOCKED" ||
      code.startsWith("SQLITE_LOCKED_"))
  );
}

export function initDb(dbPath: string, options?: InitDbOptions): DB {
  if (!dbPath.trim()) {
    throw new Error("The database path must not be blank. SQLite would use a temporary database.");
  }
  if (dbPath !== ":memory:") {
    const dir = dirname(dbPath);
    if (dir && dir !== "." && !existsSync(dir)) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
  }

  let busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS;
  if (options?.busyTimeoutMs !== undefined) {
    if (
      typeof options.busyTimeoutMs !== "number" ||
      !Number.isSafeInteger(options.busyTimeoutMs) ||
      options.busyTimeoutMs < 0
    ) {
      throw new RangeError("busyTimeoutMs must be a non-negative safe integer");
    }
    busyTimeoutMs = options.busyTimeoutMs;
  }

  const passwordFingerprints = options?.passwordFingerprints;
  const db = new Database(dbPath, { timeout: busyTimeoutMs });
  try {
    db.pragma(`busy_timeout = ${busyTimeoutMs}`);
    if (dbPath === ":memory:") {
      db.pragma("journal_mode = WAL");
    } else {
      const deadline = Date.now() + busyTimeoutMs;
      let attempt = 0;
      for (;;) {
        try {
          const mode = db.pragma("journal_mode = WAL", { simple: true });
          if (typeof mode === "string" && mode.toLowerCase() === "wal") {
            break;
          }
          const remaining = deadline - Date.now();
          if (remaining <= 0) {
            break;
          }
          const delay = Math.min(
            remaining,
            5 + Math.floor(Math.random() * 20) + Math.min(attempt * 5, 25),
          );
          attempt += 1;
          sleepSync(delay);
        } catch (err) {
          const remaining = deadline - Date.now();
          if (!isSqliteBusyOrLocked(err) || remaining <= 0) {
            throw err;
          }
          const delay = Math.min(
            remaining,
            5 + Math.floor(Math.random() * 20) + Math.min(attempt * 5, 25),
          );
          attempt += 1;
          sleepSync(delay);
        }
      }
    }
    db.pragma("foreign_keys = ON");

    const initializeSchemaAndMigrations = db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS projects (
          name TEXT PRIMARY KEY,
          schema_json TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
          updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
          version INTEGER NOT NULL DEFAULT 1,
          uid TEXT
        );

        CREATE TABLE IF NOT EXISTS users (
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

        CREATE TABLE IF NOT EXISTS sessions (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          session_hash TEXT NOT NULL UNIQUE,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
          expires_at TEXT NOT NULL,
          last_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        );

        CREATE TABLE IF NOT EXISTS editor_sessions (
          id TEXT PRIMARY KEY,
          session_hash TEXT NOT NULL UNIQUE,
          role TEXT NOT NULL CHECK (role IN ('editor', 'admin')),
          password_fingerprint TEXT,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
          expires_at TEXT NOT NULL,
          last_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        );

        CREATE TABLE IF NOT EXISTS oauth_states (
          state_hash TEXT PRIMARY KEY,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
          expires_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS ai_access_grants (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          provider TEXT NOT NULL,
          provider_grant_id TEXT,
          status TEXT NOT NULL,
          label TEXT NOT NULL DEFAULT 'default',
          expires_at TEXT,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
          updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
          UNIQUE(user_id)
        );

        CREATE INDEX IF NOT EXISTS idx_sessions_hash ON sessions(session_hash);
        CREATE INDEX IF NOT EXISTS idx_editor_sessions_hash ON editor_sessions(session_hash);
        CREATE INDEX IF NOT EXISTS idx_ai_access_grants_user ON ai_access_grants(user_id);
      `);

      const hasLegacySubscriptions = db
        .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'subscriptions'`)
        .get();
      if (hasLegacySubscriptions) {
        db.exec(`
          INSERT OR IGNORE INTO ai_access_grants (
            id, user_id, provider, provider_grant_id, status, label, expires_at, created_at, updated_at
          )
          SELECT
            'grant_' || substr(id, 5),
            user_id,
            provider,
            provider_subscription_id,
            CASE WHEN status IN ('active', 'trialing') THEN 'enabled' ELSE 'disabled' END,
            tier,
            current_period_end,
            created_at,
            updated_at
          FROM subscriptions
        `);
      }

      const projectCols = db
        .prepare(`PRAGMA table_info(projects)`)
        .all() as Array<{ name: string }>;
      if (!projectCols.some((col) => col.name === "version")) {
        try {
          db.exec(`ALTER TABLE projects ADD COLUMN version INTEGER NOT NULL DEFAULT 1`);
        } catch (err) {
          if (!(err instanceof Error) || !err.message.includes("duplicate column")) throw err;
        }
      }
      if (!projectCols.some((col) => col.name === "uid")) {
        try {
          db.exec(`ALTER TABLE projects ADD COLUMN uid TEXT`);
        } catch (err) {
          if (!(err instanceof Error) || !err.message.includes("duplicate column")) throw err;
        }
      }
      // Older servers and other programs insert projects without a uid.
      db.exec(`
        UPDATE projects SET uid = lower(hex(randomblob(16))) WHERE uid IS NULL;
        CREATE TRIGGER IF NOT EXISTS projects_uid AFTER INSERT ON projects WHEN NEW.uid IS NULL
        BEGIN
          UPDATE projects SET uid = lower(hex(randomblob(16))) WHERE rowid = NEW.rowid;
        END;
      `);
      // updated_at and version come after the schema in a row, so listing the
      // projects without this reads through all schemas.
      db.exec(`CREATE INDEX IF NOT EXISTS idx_projects_meta ON projects(name, updated_at, version)`);

      const editorSessionCols = db
        .prepare(`PRAGMA table_info(editor_sessions)`)
        .all() as Array<{ name: string }>;
      if (!editorSessionCols.some((col) => col.name === "password_fingerprint")) {
        try {
          db.exec(`ALTER TABLE editor_sessions ADD COLUMN password_fingerprint TEXT`);
        } catch (err) {
          if (!(err instanceof Error) || !err.message.includes("duplicate column")) throw err;
        }
      }

      if (passwordFingerprints) {
        const purgeRoleAllStmt = db.prepare(`DELETE FROM editor_sessions WHERE role = ?`);
        const purgeRoleMismatchedStmt = db.prepare(
          `DELETE FROM editor_sessions WHERE role = ? AND (password_fingerprint IS NULL OR password_fingerprint != ?)`,
        );
        for (const role of ["editor", "admin"] as const) {
          const fp = passwordFingerprints[role];
          if (fp === undefined) continue;
          if (fp === null || fp === "") {
            purgeRoleAllStmt.run(role);
          } else {
            purgeRoleMismatchedStmt.run(role, fp);
          }
        }
      }
    });
    initializeSchemaAndMigrations.immediate();

  const listStmt = db.prepare(
    `SELECT name, updated_at AS updatedAt, version FROM projects ORDER BY updated_at DESC`,
  );
  const getStmt = db.prepare(
    `SELECT name, schema_json AS schemaJson, updated_at AS updatedAt, version
       FROM projects WHERE name = ?`,
  );
  const getContentStmt = db.prepare(
    `SELECT name, CAST(schema_json AS BLOB) AS schemaJson, json_valid(schema_json) AS isValidJson,
            updated_at AS updatedAt, version, uid
       FROM projects WHERE name = ?`,
  );
  const dataVersionStmt = db.prepare(`PRAGMA data_version`).pluck();
  const existsStmt = db.prepare(`SELECT 1 FROM projects WHERE name = ?`);
  const upsertStmt = db.prepare(`
    INSERT INTO projects (name, schema_json, updated_at, version, uid)
    VALUES (@name, @schemaJson, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 1, lower(hex(randomblob(16))))
    ON CONFLICT(name) DO UPDATE SET
      schema_json = excluded.schema_json,
      updated_at  = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
      version     = projects.version + 1
  `);
  const updatedAtStmt = db.prepare(
    `SELECT updated_at AS updatedAt, version FROM projects WHERE name = ?`,
  );
  // Not in the statement above, which reads only the index.
  const uidStmt = db.prepare(`SELECT uid FROM projects WHERE name = ?`).pluck();
  const upsertWithOptions = db.transaction(
    (name: string, schemaJson: string, upsertOpts: UpsertProjectOptions): UpsertProjectResult => {
      const needsCheck = Boolean(
        upsertOpts.createOnly ||
        upsertOpts.requireExists ||
        upsertOpts.expectedValidator !== undefined ||
        upsertOpts.expectedValidators !== undefined,
      );
      if (needsCheck) {
        const current = updatedAtStmt.get(name) as { updatedAt: string; version: number } | undefined;
        if (upsertOpts.createOnly && current) {
          return {
            ok: false,
            reason: "already_exists",
            currentUpdatedAt: current.updatedAt,
            currentVersion: current.version,
          };
        }
        if (upsertOpts.requireExists && !current) {
          return {
            ok: false,
            reason: "not_found",
            currentUpdatedAt: null,
            currentVersion: null,
          };
        }
        const currentValidator = current ? `${current.updatedAt}:${current.version}` : null;
        if (upsertOpts.expectedValidator !== undefined && currentValidator !== upsertOpts.expectedValidator) {
          return {
            ok: false,
            reason: "conflict",
            currentUpdatedAt: current?.updatedAt ?? null,
            currentVersion: current?.version ?? null,
          };
        }
        if (
          upsertOpts.expectedValidators !== undefined &&
          (currentValidator === null || !upsertOpts.expectedValidators.includes(currentValidator))
        ) {
          return {
            ok: false,
            reason: "conflict",
            currentUpdatedAt: current?.updatedAt ?? null,
            currentVersion: current?.version ?? null,
          };
        }
      }

      upsertStmt.run({ name, schemaJson });
      const row = updatedAtStmt.get(name) as { updatedAt: string; version: number };
      return { ok: true, updatedAt: row.updatedAt, version: row.version, uid: uidStmt.get(name) as string };
    },
  );
  const deleteStmt = db.prepare(`DELETE FROM projects WHERE name = ?`);
  const deleteWithCondition = db.transaction(
    (name: string, expectedValidator?: string | readonly string[]): DeleteProjectResult => {
      const current = updatedAtStmt.get(name) as { updatedAt: string; version: number } | undefined;
      if (!current) {
        return { ok: false, status: "not_found" };
      }
      if (expectedValidator !== undefined) {
        const currentValidator = `${current.updatedAt}:${current.version}`;
        const matches = typeof expectedValidator === "string"
          ? currentValidator === expectedValidator
          : expectedValidator.includes(currentValidator);
        if (!matches) {
          return {
            ok: false,
            status: "conflict",
            currentUpdatedAt: current.updatedAt,
            currentVersion: current.version,
          };
        }
      }
      const info = deleteStmt.run(name);
      return info.changes > 0 ? { ok: true, status: "deleted" } : { ok: false, status: "not_found" };
    },
  );

  const selectUserStmt = db.prepare(`
    SELECT id, provider, provider_user_id AS providerUserId, email, display_name AS displayName, avatar_url AS avatarUrl
      FROM users WHERE provider = ? AND provider_user_id = ?
  `);
  const getUserByIdStmt = db.prepare(`
    SELECT id, provider, provider_user_id AS providerUserId, email, display_name AS displayName, avatar_url AS avatarUrl
      FROM users WHERE id = ?
  `);
  const insertUserStmt = db.prepare(`
    INSERT INTO users (id, provider, provider_user_id, email, display_name, avatar_url)
    VALUES (@id, @provider, @providerUserId, @email, @displayName, @avatarUrl)
  `);
  const updateUserStmt = db.prepare(`
    UPDATE users
       SET email = @email,
           display_name = @displayName,
           avatar_url = @avatarUrl,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     WHERE id = @id
  `);
  const createSessionStmt = db.prepare(`
    INSERT INTO sessions (id, user_id, session_hash, expires_at)
    VALUES (@id, @userId, @sessionHash, @expiresAt)
  `);
  const createOAuthStateStmt = db.prepare(`
    INSERT OR REPLACE INTO oauth_states (state_hash, expires_at)
    VALUES (?, ?)
  `);
  const consumeOAuthStateStmt = db.prepare(`
    DELETE FROM oauth_states WHERE state_hash = ? AND expires_at > ?
  `);
  const deleteExpiredOAuthStatesStmt = db.prepare(`DELETE FROM oauth_states WHERE expires_at <= ?`);
  const getSessionUserStmt = db.prepare(`
    SELECT u.id, u.provider, u.provider_user_id AS providerUserId, u.email, u.display_name AS displayName, u.avatar_url AS avatarUrl
      FROM sessions s
      JOIN users u ON u.id = s.user_id
     WHERE s.session_hash = ? AND s.expires_at > ?
  `);
  const touchSessionStmt = db.prepare(`
    UPDATE sessions SET last_seen_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE session_hash = ?
  `);
  const deleteExpiredSessionsStmt = db.prepare(`DELETE FROM sessions WHERE expires_at <= ?`);
  const deleteSessionStmt = db.prepare(`DELETE FROM sessions WHERE session_hash = ?`);
  const createEditorSessionStmt = db.prepare(`
    INSERT INTO editor_sessions (id, session_hash, role, password_fingerprint, expires_at)
    VALUES (@id, @sessionHash, @role, @passwordFingerprint, @expiresAt)
  `);
  const getEditorSessionStmt = db.prepare(`
    SELECT id, role, expires_at AS expiresAt, password_fingerprint AS passwordFingerprint
      FROM editor_sessions
     WHERE session_hash = ? AND expires_at > ?
  `);
  const touchEditorSessionStmt = db.prepare(`
    UPDATE editor_sessions
       SET last_seen_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     WHERE session_hash = ?
  `);
  const deleteExpiredEditorSessionsStmt = db.prepare(`DELETE FROM editor_sessions WHERE expires_at <= ?`);
  const deleteEditorSessionStmt = db.prepare(`DELETE FROM editor_sessions WHERE session_hash = ?`);
  const getAIAccessGrantStmt = db.prepare(`
    SELECT id, user_id AS userId, provider, provider_grant_id AS providerGrantId,
           status, label, expires_at AS expiresAt, updated_at AS updatedAt
      FROM ai_access_grants WHERE user_id = ?
  `);
  const upsertAIAccessGrantStmt = db.prepare(`
    INSERT INTO ai_access_grants (
      id, user_id, provider, provider_grant_id, status, label, expires_at, updated_at
    ) VALUES (
      @id, @userId, @provider, @providerGrantId, @status, @label, @expiresAt,
      strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    )
    ON CONFLICT(user_id) DO UPDATE SET
      provider = excluded.provider,
      provider_grant_id = excluded.provider_grant_id,
      status = excluded.status,
      label = excluded.label,
      expires_at = excluded.expires_at,
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  `);

  function normalizeUser(row: unknown): AuthenticatedUser {
    const user = row as AuthenticatedUser;
    return {
      id: user.id,
      provider: user.provider,
      providerUserId: user.providerUserId,
      email: user.email ?? null,
      displayName: user.displayName ?? null,
      avatarUrl: user.avatarUrl ?? null,
    };
  }

  function getAIAccessGrant(userId: string): AIAccessGrantRow | null {
    const row = getAIAccessGrantStmt.get(userId) as AIAccessGrantRow | undefined;
    return row ?? null;
  }

  const upsertOAuthUserTx = db.transaction((input: UpsertOAuthUserInput): AuthenticatedUser => {
    const existing = selectUserStmt.get(input.provider, input.providerUserId) as AuthenticatedUser | undefined;
    if (existing) {
      updateUserStmt.run({
        id: existing.id,
        email: input.email === undefined ? existing.email : input.email,
        displayName: input.displayName ?? null,
        avatarUrl: input.avatarUrl ?? null,
      });
      return normalizeUser(getUserByIdStmt.get(existing.id));
    }
    const id = `usr_${randomUUID()}`;
    insertUserStmt.run({
      id,
      provider: input.provider,
      providerUserId: input.providerUserId,
      email: input.email ?? null,
      displayName: input.displayName ?? null,
      avatarUrl: input.avatarUrl ?? null,
    });
    return normalizeUser(getUserByIdStmt.get(id));
  });

  return {
    upsertOAuthUser(input) {
      return upsertOAuthUserTx.immediate(input);
    },
    createOAuthState(stateHash, expiresAt) {
      deleteExpiredOAuthStatesStmt.run(new Date().toISOString());
      createOAuthStateStmt.run(stateHash, expiresAt);
    },
    consumeOAuthState(stateHash, nowIso) {
      const info = consumeOAuthStateStmt.run(stateHash, nowIso);
      deleteExpiredOAuthStatesStmt.run(nowIso);
      return info.changes === 1;
    },
    createSession(userId, sessionHash, expiresAt) {
      deleteExpiredSessionsStmt.run(new Date().toISOString());
      const id = `sess_${randomUUID()}`;
      createSessionStmt.run({ id, userId, sessionHash, expiresAt });
      return { id, userId, expiresAt };
    },
    getUserBySessionHash(sessionHash, nowIso = new Date().toISOString()) {
      const row = getSessionUserStmt.get(sessionHash, nowIso);
      if (!row) return null;
      touchSessionStmt.run(sessionHash);
      return normalizeUser(row);
    },
    deleteSessionByHash(sessionHash) {
      const info = deleteSessionStmt.run(sessionHash);
      return info.changes > 0;
    },
    createEditorSession(role, sessionHash, expiresAt) {
      deleteExpiredEditorSessionsStmt.run(new Date().toISOString());
      const id = `edit_sess_${randomUUID()}`;
      const configuredFp = passwordFingerprints?.[role];
      const passwordFingerprint = typeof configuredFp === "string" && configuredFp.length > 0
        ? configuredFp
        : null;
      createEditorSessionStmt.run({ id, role, sessionHash, passwordFingerprint, expiresAt });
      return { id, role, expiresAt };
    },
    getEditorSessionByHash(sessionHash, nowIso = new Date().toISOString()) {
      const row = getEditorSessionStmt.get(sessionHash, nowIso) as
        | (EditorSessionRow & { passwordFingerprint: string | null })
        | undefined;
      if (!row) return null;
      if (passwordFingerprints) {
        const expectedFp = passwordFingerprints[row.role];
        if (expectedFp !== undefined) {
          if (expectedFp === null || expectedFp === "" || row.passwordFingerprint !== expectedFp) {
            deleteEditorSessionStmt.run(sessionHash);
            return null;
          }
        }
      }
      touchEditorSessionStmt.run(sessionHash);
      return { id: row.id, role: row.role, expiresAt: row.expiresAt };
    },
    deleteEditorSessionByHash(sessionHash) {
      const info = deleteEditorSessionStmt.run(sessionHash);
      return info.changes > 0;
    },
    getAIAccessGrantForUser(userId) {
      return getAIAccessGrant(userId);
    },
    setAIAccessGrant(row) {
      const id = `grant_${randomUUID()}`;
      upsertAIAccessGrantStmt.run({
        id,
        userId: row.userId,
        provider: row.provider,
        providerGrantId: row.providerGrantId ?? null,
        status: row.status,
        label: row.label,
        expiresAt: row.expiresAt ?? null,
      });
      return getAIAccessGrant(row.userId)!;
    },
    listProjects() {
      return listStmt.all() as ProjectMetaRow[];
    },
    getProject(name) {
      const row = getStmt.get(name) as ProjectRow | undefined;
      return row ?? null;
    },
    getProjectMeta(name) {
      const row = updatedAtStmt.get(name) as Omit<ProjectMetaRow, "name"> | undefined;
      return row ? { name, ...row } : null;
    },
    getProjectContent(name) {
      const row = getContentStmt.get(name) as
        | (Omit<ProjectContentRow, "isValidJson"> & { isValidJson: number })
        | undefined;
      return row ? { ...row, isValidJson: row.isValidJson === 1 } : null;
    },
    getOutsideChanges() {
      return dataVersionStmt.get() as number;
    },
    hasProject(name) {
      return existsStmt.get(name) !== undefined;
    },
    upsertProject(name, schemaJson, expectedOrOptions) {
      const upsertOpts: UpsertProjectOptions = typeof expectedOrOptions === "string"
        ? { expectedValidator: expectedOrOptions }
        : (expectedOrOptions ?? {});
      return upsertWithOptions.immediate(name, schemaJson, upsertOpts);
    },
    deleteProject(name, expectedValidator) {
      return deleteWithCondition.immediate(name, expectedValidator);
    },
    close() {
      if (db.open) {
        db.close();
      }
    },
  };
  } catch (err) {
    if (db.open) {
      db.close();
    }
    throw err;
  }
}
