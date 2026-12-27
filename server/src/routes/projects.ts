import { webcrypto } from "node:crypto";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { ProjectStore, UpsertProjectOptions } from "../db.js";
import { clientAddressKey, createLoginRateLimiter, editorsOnly, ensureEditor, sameOriginOnly } from "../auth.js";
import { applyProjectChange } from "../project-change.js";

interface RouteOptions {
  db: ProjectStore;
  maxSchemaBytes?: number;
  readAccess?: "private" | "public";
  appBaseUrl?: string;
  /** Projects that one address can open per minute without being an editor. */
  maxAnonymousReads?: number;
}

interface PutBody {
  schema: unknown;
  expectedUpdatedAt?: unknown;
}

interface PatchBody {
  change: unknown;
  sha256: unknown;
}

/** Room for 2,000 tables with 40,000 columns and a short comment on each. */
const DEFAULT_MAX_SCHEMA_BYTES = 16_000_000;
/** Room for the rest of the request. Its JSON should be compact, as the client sends it. */
const PROJECT_BODY_HEADROOM = 1024 * 1024;
const DEFAULT_MAX_ANONYMOUS_READS = 120;

export const NAME_RE = /^[\w가-힣 .,_\-()[\]]{1,120}$/u;

function validatorFor(updatedAt: string, version: number): string {
  return `${updatedAt}:${version}`;
}

function etagFor(updatedAt: string, version: number): string {
  const validator = validatorFor(updatedAt, version);
  return `"${validator.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

type ParsedPrecondition =
  | { kind: "wildcard" }
  | { kind: "tags"; tags: string[] }
  | { kind: "invalid" };

function splitPreconditionTokens(raw: string): string[] | null {
  const parts: string[] = [];
  let current = "";
  let inQuotes = false;
  let escaped = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (inQuotes) {
      current += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inQuotes = false;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
      current += ch;
    } else if (ch === ",") {
      const trimmed = current.trim();
      if (trimmed.length > 0) parts.push(trimmed);
      current = "";
    } else {
      current += ch;
    }
  }

  if (inQuotes || escaped) return null;
  const trimmed = current.trim();
  if (trimmed.length > 0) parts.push(trimmed);
  return parts;
}

function parsePreconditionTag(part: string): string | null {
  if (part === "*") return null;

  let candidate = part;
  if (candidate.startsWith("W/")) {
    candidate = candidate.slice(2);
    if (!candidate.startsWith('"')) return null;
  }

  if (candidate.startsWith('"') || candidate.endsWith('"')) {
    if (candidate.length < 2 || !candidate.startsWith('"') || !candidate.endsWith('"')) {
      return null;
    }
    let unescaped = "";
    for (let i = 1; i < candidate.length - 1; i++) {
      const ch = candidate[i]!;
      if (ch === "\\") {
        if (i + 1 >= candidate.length - 1) return null;
        unescaped += candidate[i + 1]!;
        i++;
      } else if (ch === '"') {
        return null;
      } else {
        unescaped += ch;
      }
    }
    return unescaped.trim().length > 0 ? unescaped : null;
  }

  if (candidate.length === 0 || candidate.includes('"') || /\s/.test(candidate)) {
    return null;
  }
  return candidate;
}

function parseIfMatch(value: string | string[] | undefined): ParsedPrecondition | undefined {
  if (value === undefined) return undefined;
  const raw = Array.isArray(value) ? value.join(",") : value;
  const trimmedRaw = raw.trim();
  if (trimmedRaw.length === 0) return { kind: "invalid" };
  if (trimmedRaw === "*") return { kind: "wildcard" };

  const parts = splitPreconditionTokens(raw);
  if (!parts || parts.length === 0) return { kind: "invalid" };

  const tags: string[] = [];
  for (const part of parts) {
    const parsed = parsePreconditionTag(part);
    if (parsed === null) return { kind: "invalid" };
    tags.push(parsed);
  }
  return { kind: "tags", tags };
}

function validateProjectSchema(schemaValue: unknown, expectedName: string): string | null {
  if (schemaValue === null || typeof schemaValue !== "object" || Array.isArray(schemaValue)) {
    return "invalid schema";
  }
  const schema = schemaValue as Record<string, unknown>;
  if (schema.version !== 1) {
    return "invalid schema version";
  }
  if (typeof schema.name !== "string") {
    return "invalid schema name";
  }
  if (schema.name !== expectedName) {
    return "schema name does not match project name";
  }
  if (!Array.isArray(schema.entities)) {
    return "invalid schema entities";
  }
  if (schema.relations !== undefined && !Array.isArray(schema.relations)) {
    return "invalid schema relations";
  }
  if (schema.viewport !== undefined) {
    const viewport = schema.viewport;
    if (viewport === null || typeof viewport !== "object" || Array.isArray(viewport)) {
      return "invalid schema viewport";
    }
    const { x, y, zoom } = viewport as Record<string, unknown>;
    if (
      typeof x !== "number" ||
      typeof y !== "number" ||
      typeof zoom !== "number" ||
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      !Number.isFinite(zoom) ||
      zoom <= 0
    ) {
      return "invalid schema viewport";
    }
  }
  return null;
}

/** Computed on another thread, so that a large project does not keep the server busy for longer. */
async function sha256(text: string): Promise<string> {
  return Buffer.from(await webcrypto.subtle.digest("SHA-256", Buffer.from(text))).toString("hex");
}

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

export function registerProjectRoutes(
  app: FastifyInstance,
  {
    db,
    maxSchemaBytes = DEFAULT_MAX_SCHEMA_BYTES,
    readAccess = "private",
    appBaseUrl,
    maxAnonymousReads = DEFAULT_MAX_ANONYMOUS_READS,
  }: RouteOptions,
): void {
  const anonymousReads = createLoginRateLimiter({ windowMs: 60_000, maxAttempts: maxAnonymousReads });
  // The answer for the last project that was opened. Many requests for one large
  // project share it, instead of each keeping the server busy and a copy in memory.
  let lastRead: { name: string; etag: string; outsideChanges: number; body: Buffer } | undefined;

  // Both ways to save go through these two, so that they accept and store the same.
  /** The JSON to store, or undefined after answering why the schema is not accepted. */
  const toSchemaJson = (schema: unknown, name: string, reply: FastifyReply): string | undefined => {
    const schemaError = validateProjectSchema(schema, name);
    if (schemaError) {
      reply.code(400).send({ ok: false, error: schemaError });
      return undefined;
    }
    const schemaJson = JSON.stringify(schema);
    if (Buffer.byteLength(schemaJson, "utf8") > maxSchemaBytes) {
      reply.code(413).send({ ok: false, error: "schema too large" });
      return undefined;
    }
    return schemaJson;
  };
  const save = (name: string, schemaJson: string, options: UpsertProjectOptions, reply: FastifyReply) => {
    const result = db.upsertProject(name, schemaJson, options);
    if (!result.ok) {
      return reply.code(409).send({
        ok: false,
        error: result.reason === "already_exists"
          ? "project already exists"
          : "project was modified by another editor",
        currentUpdatedAt: result.currentUpdatedAt,
        currentVersion: result.currentVersion,
      });
    }
    lastRead = undefined;
    reply.header("ETag", etagFor(result.updatedAt, result.version));
    return { ok: true, updatedAt: result.updatedAt, version: result.version };
  };

  app.get("/projects", async (req, reply) => {
    if (readAccess === "private" && !ensureEditor(req, reply)) return;
    return { projects: db.listProjects() };
  });

  app.get<{ Params: { name: string } }>("/projects/:name", async (req, reply) => {
    if (readAccess === "private" && !ensureEditor(req, reply)) return;
    if (!req.isEditor && !anonymousReads.check(clientAddressKey(req.ip))) {
      reply.header("Retry-After", "60");
      return reply.code(429).send({ ok: false, error: "too many requests; please try again later" });
    }
    const name = req.params.name;
    const current = db.getProjectMeta(name);
    if (!current) {
      return reply.code(404).send({ ok: false, error: "not found" });
    }
    const outsideChanges = db.getOutsideChanges();
    if (
      lastRead?.name !== name ||
      lastRead.etag !== etagFor(current.updatedAt, current.version) ||
      lastRead.outsideChanges !== outsideChanges
    ) {
      const row = db.getProjectContent(name);
      if (!row) {
        return reply.code(404).send({ ok: false, error: "not found" });
      }
      if (!row.isValidJson && !isJson(row.schemaJson.toString())) {
        return reply.code(500).send({ ok: false, error: "corrupt schema" });
      }
      const { updatedAt, version } = row;
      lastRead = {
        name,
        etag: etagFor(updatedAt, version),
        outsideChanges,
        body: Buffer.concat([
          Buffer.from('{"schema":'),
          row.schemaJson,
          Buffer.from(`,${JSON.stringify({ updatedAt, version }).slice(1)}`),
        ]),
      };
    }
    reply.header("ETag", lastRead.etag);
    return reply.type("application/json; charset=utf-8").send(lastRead.body);
  });

  app.put<{ Params: { name: string }; Body: PutBody }>(
    "/projects/:name",
    {
      // A body this large is only taken from a signed-in editor.
      bodyLimit: maxSchemaBytes + PROJECT_BODY_HEADROOM,
      onRequest: [sameOriginOnly(appBaseUrl), editorsOnly],
    },
    async (req, reply) => {
      const name = req.params.name;
      if (!NAME_RE.test(name)) {
        return reply.code(400).send({ ok: false, error: "invalid name" });
      }

      const body = req.body;
      if (!body || typeof body !== "object" || Array.isArray(body) || body.schema === undefined) {
        return reply.code(400).send({ ok: false, error: "schema required" });
      }

      const schemaJson = toSchemaJson(body.schema, name, reply);
      if (schemaJson === undefined) return reply;

      const ifMatch = parseIfMatch(req.headers["if-match"]);
      if (ifMatch?.kind === "invalid") {
        return reply.code(400).send({ ok: false, error: "invalid If-Match header" });
      }
      const ifNoneMatch = parseIfMatch(req.headers["if-none-match"]);
      if (ifNoneMatch?.kind === "invalid") {
        return reply.code(400).send({ ok: false, error: "invalid If-None-Match header" });
      }
      if (ifNoneMatch?.kind === "tags") {
        return reply.code(400).send({ ok: false, error: "If-None-Match only supports *" });
      }

      const wildcardIfMatch = ifMatch?.kind === "wildcard";
      const createOnly = ifNoneMatch?.kind === "wildcard";
      const expectedValidators = ifMatch?.kind === "tags" ? ifMatch.tags : undefined;
      const expectedValidator = !ifMatch && typeof body.expectedUpdatedAt === "string"
        ? body.expectedUpdatedAt
        : undefined;

      return save(name, schemaJson, {
        createOnly,
        requireExists: wildcardIfMatch,
        expectedValidators,
        expectedValidator,
      }, reply);
    },
  );

  // Changes a stored project. After an answer that a PUT would not get, the client
  // sends the whole project instead.
  app.patch<{ Params: { name: string }; Body: PatchBody }>(
    "/projects/:name",
    {
      bodyLimit: maxSchemaBytes + PROJECT_BODY_HEADROOM,
      onRequest: [sameOriginOnly(appBaseUrl), editorsOnly],
    },
    async (req, reply) => {
      const name = req.params.name;
      if (!NAME_RE.test(name)) {
        return reply.code(400).send({ ok: false, error: "invalid name" });
      }
      const body = req.body;
      if (!body || typeof body !== "object" || typeof body.sha256 !== "string") {
        return reply.code(400).send({ ok: false, error: "change and sha256 required" });
      }
      const ifMatch = parseIfMatch(req.headers["if-match"]);
      if (ifMatch?.kind === "invalid") {
        return reply.code(400).send({ ok: false, error: "invalid If-Match header" });
      }
      if (!ifMatch || ifMatch.kind === "wildcard") {
        return reply.code(428).send({ ok: false, error: "specific If-Match required" });
      }

      const stored = db.getProject(name);
      const validator = stored ? validatorFor(stored.updatedAt, stored.version) : undefined;
      if (!stored || !validator || !ifMatch.tags.includes(validator)) {
        return reply.code(409).send({
          ok: false,
          error: "project was modified by another editor",
          currentUpdatedAt: stored?.updatedAt ?? null,
          currentVersion: stored?.version ?? null,
        });
      }
      const schema = applyProjectChange(stored.schemaJson, body.change);
      const schemaJson = schema && toSchemaJson(schema, name, reply);
      if (schemaJson === undefined) return reply;
      if (schemaJson === null || await sha256(schemaJson) !== body.sha256) {
        return reply.code(422).send({ ok: false, error: "change does not fit the stored project" });
      }
      // Checks the version again, because other requests were served in the meantime.
      return save(name, schemaJson, { expectedValidators: [validator] }, reply);
    },
  );

  app.delete<{ Params: { name: string } }>(
    "/projects/:name",
    { onRequest: [sameOriginOnly(appBaseUrl), editorsOnly] },
    async (req, reply) => {
      const name = req.params.name;
      if (!NAME_RE.test(name)) {
        return reply.code(400).send({ ok: false, error: "invalid name" });
      }
      const ifMatch = parseIfMatch(req.headers["if-match"]);
      if (ifMatch?.kind === "invalid") {
        return reply.code(400).send({ ok: false, error: "invalid If-Match header" });
      }
      if (!ifMatch || ifMatch.kind === "wildcard") {
        return reply.code(428).send({ ok: false, error: "specific If-Match required" });
      }
      const result = db.deleteProject(name, ifMatch.tags);
      if (result.status === "not_found") {
        return reply.code(404).send({ ok: false, error: "not found" });
      }
      if (result.status === "conflict") {
        return reply.code(409).send({
          ok: false,
          error: "project was modified by another editor",
          currentUpdatedAt: result.currentUpdatedAt,
          currentVersion: result.currentVersion,
        });
      }
      lastRead = undefined;
      return { ok: true };
    },
  );
}
