import type { FastifyInstance } from "fastify";
import type { ProjectStore } from "../db.js";
import { editorsOnly, ensureEditor, sameOriginOnly } from "../auth.js";

interface RouteOptions {
  db: ProjectStore;
  maxSchemaBytes?: number;
  readAccess?: "private" | "public";
  appBaseUrl?: string;
}

interface PutBody {
  schema: unknown;
  expectedUpdatedAt?: unknown;
}

/** Room for the largest project the client imports: 2,000 tables with 40,000 columns. */
const DEFAULT_MAX_SCHEMA_BYTES = 16_000_000;
/** Room for the rest of the request and for the white space of indented JSON. */
const MIN_PROJECT_BODY_LIMIT = 8 * 1024 * 1024;
const PROJECT_BODY_HEADROOM = 1024 * 1024;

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

export function registerProjectRoutes(
  app: FastifyInstance,
  { db, maxSchemaBytes = DEFAULT_MAX_SCHEMA_BYTES, readAccess = "private", appBaseUrl }: RouteOptions,
): void {
  app.get("/projects", async (req, reply) => {
    if (readAccess === "private" && !ensureEditor(req, reply)) return;
    return { projects: db.listProjects() };
  });

  app.get<{ Params: { name: string } }>("/projects/:name", async (req, reply) => {
    if (readAccess === "private" && !ensureEditor(req, reply)) return;
    const name = req.params.name;
    const row = db.getProject(name);
    if (!row) {
      return reply.code(404).send({ ok: false, error: "not found" });
    }
    let schema: unknown;
    try {
      schema = JSON.parse(row.schemaJson);
    } catch {
      return reply.code(500).send({ ok: false, error: "corrupt schema" });
    }
    reply.header("ETag", etagFor(row.updatedAt, row.version));
    return { schema, updatedAt: row.updatedAt, version: row.version };
  });

  app.put<{ Params: { name: string }; Body: PutBody }>(
    "/projects/:name",
    {
      // The one route that takes a large body, and only from a signed-in editor.
      bodyLimit: Math.max(MIN_PROJECT_BODY_LIMIT, maxSchemaBytes + PROJECT_BODY_HEADROOM),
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

      const schemaError = validateProjectSchema(body.schema, name);
      if (schemaError) {
        return reply.code(400).send({ ok: false, error: schemaError });
      }

      const schemaJson = JSON.stringify(body.schema);
      if (Buffer.byteLength(schemaJson, "utf8") > maxSchemaBytes) {
        return reply.code(413).send({ ok: false, error: "schema too large" });
      }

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

      const result = db.upsertProject(name, schemaJson, {
        createOnly,
        requireExists: wildcardIfMatch,
        expectedValidators,
        expectedValidator,
      });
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
      reply.header("ETag", etagFor(result.updatedAt, result.version));
      return { ok: true, updatedAt: result.updatedAt, version: result.version };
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
      return { ok: true };
    },
  );
}
