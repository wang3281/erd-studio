import { takeStartupProject } from "../startup/index";
import { MAX_DOMAIN_LENGTH } from "../model/domains";
import { REFERENTIAL_ACTIONS } from "../model/types";
import { createProjectChange } from "./projectChange";
import type {
  Cardinality, Column, ERDSchema, Entity, EntityStatus, ReferentialAction, Relation,
} from "../model/types";

/**
 * What the server saves (16 MB) has to come back from its own JSON export, whose
 * line breaks and indentation add up to about 7 MB at the limits below.
 */
export const MAX_IMPORT_FILE_BYTES = 25 * 1024 * 1024;

// Numbers beyond these limits are brought back into range instead of refused. The
// app can write such numbers itself, for example after a link that points far away
// or with a very long comment, and a project or draft must not be lost over them.
const MAX_COORDINATE = 1_000_000;
const MAX_ENTITY_DIMENSION = 100_000;
const MIN_VIEWPORT_ZOOM = 1e-6;
const MAX_VIEWPORT_ZOOM = 1_000;

// What can be added to a diagram: by import, or in the editor. Work that the app
// stored itself is opened whatever its size, because versions before
// 0.1.0-alpha.3 had no such limits.
const MAX_ENTITIES = 2_000;
export const MAX_COLUMNS_PER_ENTITY = 500;
const MAX_TOTAL_COLUMNS = 40_000;
const MAX_RELATIONS = 10_000;

const HEADER_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const ENTITY_STATUS_VALUES = new Set<EntityStatus>(["new", "existing", "modified", "deprecated"]);
const CARDINALITY_VALUES = new Set<Cardinality>(["1:1", "1:N", "N:1", "N:M"]);
const RELATION_SOURCE_VALUES = new Set<Relation["source"]>(["ddl", "manual", "inferred", "ai"]);

export interface ProjectMeta {
  name: string;
  updatedAt: string;
  version?: number;
}

interface AnswerOptions {
  /**
   * Whether the document that was asked for, or sent, is the one on the screen when
   * the answer is here. If not, the answer changes nothing of what later saves build on.
   */
  isCurrent?: () => boolean;
}

export interface SaveProjectOptions extends AnswerOptions {
  createOnly?: boolean;
}

export class StorageAuthError extends Error {
  constructor(message = "editor permission required") {
    super(message);
    this.name = "StorageAuthError";
  }
}

export class StorageSizeError extends Error {
  constructor(message = "project is too large for the server") {
    super(message);
    this.name = "StorageSizeError";
  }
}

export class StorageConflictError extends Error {
  readonly currentUpdatedAt: string | null;

  constructor(currentUpdatedAt: string | null, message = "project was modified by another editor") {
    super(message);
    this.name = "StorageConflictError";
    this.currentUpdatedAt = currentUpdatedAt;
  }
}

/** For deleting a project that is not open. */
const listedProjectVersions = new Map<string, string>();
/** How often a project of this name was deleted here. An answer to a question from before that is about one that is gone. */
const deletions = new Map<string, number>();

/** The version of a project that the server has. */
interface ProjectVersion {
  name: string;
  /** Missing if the server did not say it. Such a project cannot be saved. */
  validator: string | undefined;
  /** Another one if a new project has got the name of a deleted one. Older servers do not send it. */
  uid: string | undefined;
  /** One more after each save. */
  version: number | undefined;
  /** Stays the same while the document on the screen is saved and merged. */
  origin: object;
  /** What the server has in it. A save then sends only what changed. Null if the next one should send everything. */
  lists: Pick<ERDSchema, "entities" | "relations"> | null;
}

/**
 * What the document on the screen builds on. It stays when the project is gone,
 * so that the same one is known again if it comes back.
 */
let attached: ProjectVersion | null = null;

function attach(project: ProjectVersion, { isCreated = false } = {}): void {
  attached = project;
  // The list may still ask about deleting the project that had the name of a created one before.
  if (project.validator && listedProjectVersions.has(project.name) && !isCreated) {
    listedProjectVersions.set(project.name, project.validator);
  }
}

/**
 * After this many failed changes in a row, every save sends the whole project until
 * the page is loaded again. An older server does not know PATCH, and a proxy or
 * firewall may not let it through.
 */
const MAX_FAILED_CHANGES = 2;
let failedChanges = 0;

/** Browsers wait for minutes, and a save may wait for this answer. */
const CHECK_TIMEOUT_MS = 60_000;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function etagFor(updatedAt: string): string {
  return `"${updatedAt.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function parseETag(value: string | null): string | undefined {
  if (!value) return undefined;
  let trimmed = value.trim();
  if (!trimmed || trimmed === "*") return undefined;
  const isWeak = trimmed.startsWith("W/");
  if (isWeak) {
    trimmed = trimmed.slice(2).trim();
    if (!trimmed.startsWith('"')) return undefined;
  }
  if (trimmed.startsWith('"') || trimmed.endsWith('"')) {
    if (trimmed.length < 2 || !trimmed.startsWith('"') || !trimmed.endsWith('"')) {
      return undefined;
    }
    const inner = trimmed.slice(1, -1);
    let unescaped = "";
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i];
      if (ch === "\\") {
        if (i + 1 >= inner.length) return undefined;
        unescaped += inner[i + 1];
        i++;
      } else if (ch === '"') {
        return undefined;
      } else {
        unescaped += ch;
      }
    }
    return unescaped.trim().length > 0 ? unescaped : undefined;
  }
  if (/\s/.test(trimmed) || trimmed.includes('"') || trimmed === "*") {
    return undefined;
  }
  return trimmed;
}

function validatorFromMeta(updatedAt: unknown, version: unknown): string | undefined {
  if (typeof updatedAt !== "string" || updatedAt.trim().length === 0) return undefined;
  if (typeof version === "number" && Number.isFinite(version)) {
    return `${updatedAt}:${version}`;
  }
  return updatedAt;
}

function validatorFromResponse(
  res: Response,
  data: { updatedAt?: unknown; version?: unknown } | null,
): string | undefined {
  return parseETag(res.headers.get("ETag")) ?? validatorFromMeta(data?.updatedAt, data?.version);
}

async function request(path: string, init: RequestInit = {}, announceAuthFailure = true): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.body !== undefined && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const res = await fetch(path, { ...init, headers, credentials: "same-origin" });
  if (res.status === 401 && announceAuthFailure) {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("erd-auth-fail", { detail: { scope: "editor" } }));
    }
  }
  return res;
}

export async function listProjects(): Promise<ProjectMeta[]> {
  const res = await request("/api/projects");
  if (!res.ok) throw new Error(`Failed to list projects (${res.status})`);
  const data = (await res.json().catch(() => null)) as { projects?: unknown } | null;
  const rawProjects = Array.isArray(data?.projects) ? data.projects : [];
  const projects: ProjectMeta[] = [];
  listedProjectVersions.clear();
  for (const project of rawProjects) {
    if (!isPlainObject(project) || typeof project.name !== "string") continue;
    const updatedAt = typeof project.updatedAt === "string" ? project.updatedAt : "";
    const meta: ProjectMeta = {
      name: project.name,
      updatedAt,
      ...(typeof project.version === "number" && Number.isFinite(project.version)
        ? { version: project.version }
        : {}),
    };
    projects.push(meta);
    const validator = validatorFromMeta(meta.updatedAt, meta.version);
    if (validator) {
      listedProjectVersions.set(meta.name, validator);
    }
  }
  return projects;
}

export interface LoadProjectOptions extends AnswerOptions {
  /**
   * For the project that the address bar named at the start. Uses the answer that
   * is on its way since then, and reports a missing session only to the caller,
   * because people who open a link may never have had one.
   */
  quietAuthFailure?: boolean;
}

export async function loadProject(name: string, options: LoadProjectOptions = {}): Promise<ERDSchema | null> {
  const deletionsBefore = deletions.get(name);
  const early = options.quietAuthFailure ? takeStartupProject(name) : undefined;
  const res = await (early ?? request(`/api/projects/${encodeURIComponent(name)}`, {}, !options.quietAuthFailure));
  if (res.status === 401 && options.quietAuthFailure) throw new StorageAuthError();
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Failed to load project (${res.status})`);
  const opened = await readProject(name, res);
  if (!opened || deletions.get(name) !== deletionsBefore) return null;
  if (options.isCurrent?.() !== false) attach(opened.project);
  return opened.schema;
}

export type ServerFinding =
  | { kind: "gone" }
  | {
    /** "back" is the same project after it was gone. "replaced" is another one, or an older backup. */
    kind: "newer" | "replaced" | "back";
    schema: ERDSchema;
    /** Call this when the schema is on the screen. The next save then builds on it. */
    attach: () => void;
  };

/**
 * What has become of the project that was opened or saved here last. Null if it is
 * as it was, or if nobody knows. `isLost` says that it was gone the last time.
 */
export async function checkProject({ isLost }: { isLost: boolean }): Promise<ServerFinding | null> {
  const known = attached;
  if (!known?.validator) return null;
  const res = await request(`/api/projects/${encodeURIComponent(known.name)}`, {
    headers: isLost ? {} : { "If-None-Match": etagFor(known.validator) },
    signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
  }, false);
  const isGone = await isGoneAnswer(res);
  const found = res.ok ? await readProject(known.name, res) : null;
  // Opened or saved again while this answer was on its way.
  if (attached !== known) return null;
  if (isGone) return { kind: "gone" };
  if (!found?.project.validator) return null;
  const { schema, project } = found;
  const kind = isReplaced(known, project) ? "replaced" : isLost ? "back" : "newer";
  if (kind === "newer" && project.validator === known.validator) return null;
  return { kind, schema, attach: () => attach(kind === "newer" ? { ...project, origin: known.origin } : project) };
}

/** Null for anything that the server does not send, such as the page of a proxy or a sign-in page. */
function readAnswer(res: Response): Promise<Record<string, unknown> | null> {
  return res.json().then((data: unknown) => isPlainObject(data) ? data : null, () => null);
}

/** Whether the server itself says that there is no such project. A proxy can answer 404 as well. */
async function isGoneAnswer(res: Response): Promise<boolean> {
  if (res.status !== 404) return false;
  const data = await readAnswer(res);
  return data?.ok === false && data.error === "not found";
}

function isReplaced(known: ProjectVersion, theirs: ProjectVersion): boolean {
  if (known.uid && theirs.uid && known.uid !== theirs.uid) return true;
  return known.version !== undefined && theirs.version !== undefined && theirs.version < known.version;
}

function readVersion(name: string, res: Response, data: Record<string, unknown>, lists: ProjectVersion["lists"]): ProjectVersion {
  return {
    name,
    validator: validatorFromResponse(res, data),
    uid: typeof data.uid === "string" ? data.uid : undefined,
    version: typeof data.version === "number" ? data.version : undefined,
    origin: {},
    lists,
  };
}

async function readProject(name: string, res: Response): Promise<{ schema: ERDSchema; project: ProjectVersion } | null> {
  const data = await readAnswer(res);
  if (!data?.schema) return null;
  const { entities, relations = [] } = data.schema as ERDSchema;
  return {
    // A row that somebody copied in the database can have another name in its schema.
    schema: { ...readStoredSchema(data.schema), name },
    // Not the sanitized lists, because what they left out is still on the server.
    project: readVersion(name, res, data, { entities, relations }),
  };
}

/** A project from the server, whatever its size. Throws if it is not one. */
export function readStoredSchema(schema: unknown): ERDSchema {
  const structureError = validateSchemaStructure(schema, { limitSize: false });
  if (structureError) throw new Error(`Invalid project schema: ${structureError}`);
  return sanitizeSchema(schema as ERDSchema);
}

/** The answer to a change, or null if the whole project should be sent instead. */
async function sendChange(path: string, headers: Headers, body: string): Promise<Response | null> {
  failedChanges++;
  const res = await request(path, { method: "PATCH", headers, body });
  // Errors that a PUT would get as well.
  if (res.ok || res.status === 401 || res.status === 409 || res.status === 413) {
    failedChanges = 0;
    return res;
  }
  // The database is busy, or a gateway gave up although the server may have stored
  // the change. Another request would only wait again, or report a conflict with it.
  return res.status >= 502 ? res : null;
}

/**
 * Saves the open project over the version that it builds on, and only over that one.
 * With `createOnly`, or if no project of this name is open, there must be none on the server.
 */
export async function saveProject(schema: ERDSchema, options: SaveProjectOptions = {}): Promise<void> {
  const known = !options.createOnly && attached?.name === schema.name ? attached : null;
  const validator = known?.validator;
  if (known && !validator) throw new Error("Failed to save project: its version on the server is unknown");
  const headers = new Headers(validator ? { "If-Match": etagFor(validator) } : { "If-None-Match": "*" });

  const deletionsBefore = deletions.get(schema.name);
  const path = `/api/projects/${encodeURIComponent(schema.name)}`;
  const schemaJson = JSON.stringify(schema);
  const pendingChange = failedChanges < MAX_FAILED_CHANGES && known?.lists
    ? createProjectChange(known.lists, schema, schemaJson)
    : null;
  // Unless this save succeeds, the next one sends the whole project.
  if (known) known.lists = null;
  const change = await pendingChange;
  let res = change && await sendChange(path, headers, change);
  if (!res) {
    const expected = validator ? `,"expectedUpdatedAt":${JSON.stringify(validator)}` : "";
    res = await request(path, { method: "PUT", headers, body: `{"schema":${schemaJson}${expected}}` });
  }
  if (res.status === 401) throw new StorageAuthError();
  if (res.status === 409) {
    const data = (await res.json().catch(() => null)) as {
      currentUpdatedAt?: unknown;
      error?: unknown;
    } | null;
    const currentUpdatedAt = typeof data?.currentUpdatedAt === "string" ? data.currentUpdatedAt : null;
    const message = typeof data?.error === "string" && data.error.length > 0 ? data.error : undefined;
    throw new StorageConflictError(currentUpdatedAt, message);
  }
  if (res.status === 413) throw new StorageSizeError();
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Failed to save project (${res.status}): ${text}`);
  }
  const data = await readAnswer(res);
  const saved = data && readVersion(schema.name, res, data, schema);
  // Nothing says that the server has stored it.
  if (!saved?.validator) throw new Error("Failed to save project: unexpected answer");
  if (deletions.get(schema.name) !== deletionsBefore) throw new Error("Failed to save project: it was deleted meanwhile");
  if (options.isCurrent?.() === false) return;
  if (known) attach({ ...saved, origin: known.origin });
  else attach(saved, { isCreated: true });
}

/** Returns whether the document on the screen is still of that project. A new one can have been saved under its name meanwhile. */
export async function deleteProject(name: string): Promise<boolean> {
  const open = attached?.name === name ? attached : null;
  if (!open?.validator && !listedProjectVersions.has(name)) {
    const projects = await listProjects();
    if (!projects.some((project) => project?.name === name)) return open !== null && open.origin === attached?.origin;
  }
  const expectedValidator = listedProjectVersions.get(name) ?? open?.validator;
  if (!expectedValidator) throw new Error("Project validator is unavailable");
  const headers = new Headers({ "If-Match": etagFor(expectedValidator) });
  const res = await request(`/api/projects/${encodeURIComponent(name)}`, {
    method: "DELETE",
    headers,
  });
  if (res.status === 401) throw new StorageAuthError();
  if (res.status === 409) {
    const data = (await res.json().catch(() => null)) as {
      currentUpdatedAt?: unknown;
      error?: unknown;
    } | null;
    const currentUpdatedAt = typeof data?.currentUpdatedAt === "string" ? data.currentUpdatedAt : null;
    const message = typeof data?.error === "string" && data.error.length > 0 ? data.error : undefined;
    throw new StorageConflictError(currentUpdatedAt, message);
  }
  const isDeleted = res.ok ? (await readAnswer(res))?.ok === true : await isGoneAnswer(res);
  if (!isDeleted) throw new Error(`Failed to delete project (${res.status})`);
  listedProjectVersions.delete(name);
  deletions.set(name, (deletions.get(name) ?? 0) + 1);
  return open !== null && open.origin === attached?.origin;
}

export function exportToJSON(schema: ERDSchema): string {
  const readable = JSON.stringify(schema, null, 2);
  // Without the spaces a very large project is about a quarter smaller, and can be imported again.
  return new Blob([readable]).size > MAX_IMPORT_FILE_BYTES ? JSON.stringify(schema) : readable;
}

export function importFromJSON(
  json: string,
  options: { limitSize: boolean } = { limitSize: true },
): { schema: ERDSchema; error: string | null } {
  try {
    const parsed = JSON.parse(json) as unknown;
    const structureError = validateSchemaStructure(parsed, options);
    if (structureError) {
      return { schema: null as unknown as ERDSchema, error: structureError };
    }
    return {
      schema: sanitizeSchema(parsed as ERDSchema),
      error: null,
    };
  } catch {
    return { schema: null as unknown as ERDSchema, error: "Invalid JSON" };
  }
}

function fileSizeLimitError(limitBytes: number): string {
  return limitBytes === MAX_IMPORT_FILE_BYTES
    ? "File exceeds the 25 MB size limit"
    : `File exceeds the ${limitBytes} byte size limit`;
}

export async function importFromJSONFile(
  file: Pick<File, "size" | "text">,
  maxBytes: number = MAX_IMPORT_FILE_BYTES,
): Promise<{ schema: ERDSchema; error: string | null }> {
  const effectiveMaxBytes =
    typeof maxBytes === "number" && Number.isFinite(maxBytes) && maxBytes >= 0
      ? maxBytes
      : MAX_IMPORT_FILE_BYTES;
  if (typeof file.size !== "number" || !Number.isFinite(file.size) || file.size < 0) {
    return {
      schema: null as unknown as ERDSchema,
      error: "Invalid file size",
    };
  }
  if (file.size > effectiveMaxBytes) {
    return {
      schema: null as unknown as ERDSchema,
      error: fileSizeLimitError(effectiveMaxBytes),
    };
  }
  let text: string;
  try {
    text = await file.text();
  } catch {
    return {
      schema: null as unknown as ERDSchema,
      error: "Failed to read file",
    };
  }
  if (typeof text !== "string") {
    return {
      schema: null as unknown as ERDSchema,
      error: "Failed to read file",
    };
  }
  if (text.length > effectiveMaxBytes || new TextEncoder().encode(text).byteLength > effectiveMaxBytes) {
    return {
      schema: null as unknown as ERDSchema,
      error: fileSizeLimitError(effectiveMaxBytes),
    };
  }
  return importFromJSON(text, { limitSize: true });
}

/** Why a schema is larger than what can be imported, or null. */
export function getSizeProblem({ entities, relations }: Pick<ERDSchema, "entities" | "relations">): string | null {
  if (entities.length > MAX_ENTITIES) return `Too many entities (maximum ${MAX_ENTITIES})`;
  if (relations.length > MAX_RELATIONS) return `Too many relations (maximum ${MAX_RELATIONS})`;
  const wide = entities.find((entity) => entity.columns.length > MAX_COLUMNS_PER_ENTITY);
  if (wide) return `Too many columns in entity ${wide.name} (maximum ${MAX_COLUMNS_PER_ENTITY})`;
  const totalColumns = entities.reduce((total, entity) => total + entity.columns.length, 0);
  return totalColumns > MAX_TOTAL_COLUMNS ? `Too many total columns (maximum ${MAX_TOTAL_COLUMNS})` : null;
}

function validateSchemaStructure(value: unknown, { limitSize }: { limitSize: boolean }): string | null {
  if (!isPlainObject(value)) return "Invalid schema structure";
  if (value.version !== 1) return "Unsupported schema version";
  if (typeof value.name !== "string" || value.name.length === 0 || !Array.isArray(value.entities)) {
    return "Invalid schema structure";
  }
  if (value.relations !== undefined && !Array.isArray(value.relations)) {
    return "Invalid schema relations";
  }
  if (limitSize && value.entities.length > MAX_ENTITIES) {
    return `Too many entities (maximum ${MAX_ENTITIES})`;
  }
  if (limitSize && Array.isArray(value.relations) && value.relations.length > MAX_RELATIONS) {
    return `Too many relations (maximum ${MAX_RELATIONS})`;
  }
  if (value.viewport !== undefined) {
    if (!isPlainObject(value.viewport)) return "Invalid viewport geometry";
    const { x, y, zoom } = value.viewport;
    if (!isFiniteNumber(x) || !isFiniteNumber(y) || !isFiniteNumber(zoom) || zoom <= 0) {
      return "Invalid viewport geometry";
    }
  }

  let totalColumns = 0;
  const entityIds = new Set<string>();
  for (const valueEntity of value.entities) {
    if (!isPlainObject(valueEntity)) return "Invalid entity structure";
    if (typeof valueEntity.id !== "string" || typeof valueEntity.name !== "string" || !Array.isArray(valueEntity.columns)) {
      return "Invalid entity structure";
    }
    if (entityIds.has(valueEntity.id)) return `Duplicate entity id: ${valueEntity.id}`;
    entityIds.add(valueEntity.id);
    const pos = valueEntity.position;
    if (
      !isPlainObject(pos) || !isFiniteNumber(pos.x) || !isFiniteNumber(pos.y) ||
      !isFiniteNumber(valueEntity.width) || valueEntity.width <= 0 ||
      !isFiniteNumber(valueEntity.height) || valueEntity.height <= 0
    ) {
      return `Invalid entity geometry: ${valueEntity.name}`;
    }
    if (limitSize && valueEntity.columns.length > MAX_COLUMNS_PER_ENTITY) {
      return `Too many columns in entity ${valueEntity.name} (maximum ${MAX_COLUMNS_PER_ENTITY})`;
    }
    totalColumns += valueEntity.columns.length;
    if (limitSize && totalColumns > MAX_TOTAL_COLUMNS) {
      return `Too many total columns (maximum ${MAX_TOTAL_COLUMNS})`;
    }
    const columnIds = new Set<string>();
    for (const valueColumn of valueEntity.columns) {
      if (!isPlainObject(valueColumn)) return `Invalid column structure: ${valueEntity.name}`;
      if (typeof valueColumn.id !== "string" || typeof valueColumn.name !== "string" || typeof valueColumn.type !== "string") {
        return `Invalid column structure: ${valueEntity.name}`;
      }
      if (columnIds.has(valueColumn.id)) return `Duplicate column id: ${valueColumn.id}`;
      columnIds.add(valueColumn.id);
    }
  }
  const relationIds = new Set<string>();
  if (Array.isArray(value.relations)) {
    for (const relation of value.relations) {
      if (!isRelation(relation)) continue;
      if (relationIds.has(relation.id)) return `Duplicate relation id: ${relation.id}`;
      relationIds.add(relation.id);
    }
  }
  return null;
}

function isSameData(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  let count = 0;
  for (const key in b) {
    if (!isSameData((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])) return false;
    count++;
  }
  return Object.keys(a).length === count;
}

/** Prefers the object that was read, so that a save can tell that the server already has it. */
function keepIfClean<T extends object>(read: T, sanitized: T): T {
  return isSameData(read, sanitized) ? read : sanitized;
}

function sanitizeSchema(schema: ERDSchema): ERDSchema {
  const entities = Array.isArray(schema.entities)
    ? schema.entities.map((entity) => keepIfClean(entity, sanitizeEntity(entity)))
    : [];
  const columnIdsByEntity = new Map(entities.map((entity) => [
    entity.id,
    new Set(entity.columns.map((column) => column.id)),
  ]));
  const relations: Relation[] = [];
  if (Array.isArray(schema.relations)) {
    for (const relation of schema.relations) {
      if (!isRelation(relation)) continue;
      const sourceColumns = columnIdsByEntity.get(relation.sourceEntityId);
      const targetColumns = columnIdsByEntity.get(relation.targetEntityId);
      if (sourceColumns?.has(relation.sourceColumnId) === true && targetColumns?.has(relation.targetColumnId) === true) {
        relations.push(keepIfClean(relation, sanitizeRelation(relation)));
      }
    }
  }

  return {
    version: 1,
    name: schema.name,
    entities,
    relations,
    viewport: sanitizeViewport(schema.viewport),
  };
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function clampCoordinate(value: number): number {
  return Math.min(MAX_COORDINATE, Math.max(-MAX_COORDINATE, value));
}

function sanitizeViewport(viewport: ERDSchema["viewport"] | undefined): ERDSchema["viewport"] {
  if (
    !viewport ||
    Math.abs(viewport.x) > MAX_COORDINATE || Math.abs(viewport.y) > MAX_COORDINATE ||
    viewport.zoom < MIN_VIEWPORT_ZOOM || viewport.zoom > MAX_VIEWPORT_ZOOM
  ) {
    return { x: 0, y: 0, zoom: 1 };
  }
  return { x: viewport.x, y: viewport.y, zoom: viewport.zoom };
}

function isRelation(value: unknown): value is Relation {
  if (!isPlainObject(value)) return false;
  return typeof value.id === "string" &&
    typeof value.sourceEntityId === "string" &&
    typeof value.sourceColumnId === "string" &&
    typeof value.targetEntityId === "string" &&
    typeof value.targetColumnId === "string" &&
    typeof value.cardinality === "string" &&
    CARDINALITY_VALUES.has(value.cardinality as Cardinality) &&
    typeof value.source === "string" &&
    RELATION_SOURCE_VALUES.has(value.source as Relation["source"]);
}

function sanitizeColumn(column: Column): Column {
  const sanitized: Column = {
    id: column.id,
    name: column.name,
    type: column.type,
    nullable: typeof column.nullable === "boolean" ? column.nullable : true,
    isPrimaryKey: column.isPrimaryKey === true,
    isForeignKey: column.isForeignKey === true,
  };
  if (column.unquotedName === column.name) {
    sanitized.unquotedName = column.name;
  }
  const position = column.primaryKeyPosition;
  if (column.isPrimaryKey === true && Number.isInteger(position) && position! >= 1 && position! <= MAX_COLUMNS_PER_ENTITY) {
    sanitized.primaryKeyPosition = position;
  }
  if (typeof column.isUnique === "boolean") {
    sanitized.isUnique = column.isUnique;
  }
  if (typeof column.isAutoIncrement === "boolean") {
    sanitized.isAutoIncrement = column.isAutoIncrement;
  }
  if (typeof column.defaultValue === "string") {
    sanitized.defaultValue = column.defaultValue;
  }
  if (typeof column.comment === "string") {
    sanitized.comment = column.comment;
  }
  return sanitized;
}

function sanitizeEntity(entity: Entity): Entity {
  const sanitized: Entity = {
    id: entity.id,
    name: entity.name,
    columns: Array.isArray(entity.columns) ? entity.columns.map(sanitizeColumn) : [],
    position: {
      x: clampCoordinate(entity.position.x),
      y: clampCoordinate(entity.position.y),
    },
    width: Math.min(entity.width, MAX_ENTITY_DIMENSION),
    height: Math.min(entity.height, MAX_ENTITY_DIMENSION),
  };
  if (entity.unquotedName === entity.name) {
    sanitized.unquotedName = entity.name;
  }
  if (typeof entity.comment === "string") {
    sanitized.comment = entity.comment;
  }
  if (typeof entity.headerColor === "string" && HEADER_COLOR_RE.test(entity.headerColor)) {
    sanitized.headerColor = entity.headerColor;
  }
  if (isEntityStatus(entity.status)) {
    sanitized.status = entity.status;
  }
  if (typeof entity.domain === "string" && entity.domain.trim()) {
    sanitized.domain = entity.domain.trim().slice(0, MAX_DOMAIN_LENGTH);
  }
  return sanitized;
}

function sanitizeRelation(relation: Relation): Relation {
  const sanitized: Relation = {
    id: relation.id,
    sourceEntityId: relation.sourceEntityId,
    sourceColumnId: relation.sourceColumnId,
    targetEntityId: relation.targetEntityId,
    targetColumnId: relation.targetColumnId,
    cardinality: relation.cardinality,
    source: relation.source,
  };
  if (typeof relation.name === "string") {
    sanitized.name = relation.name;
    if (relation.unquotedName === relation.name) sanitized.unquotedName = relation.name;
  }
  if (isReferentialAction(relation.onDelete)) sanitized.onDelete = relation.onDelete;
  if (isReferentialAction(relation.onUpdate)) sanitized.onUpdate = relation.onUpdate;
  return sanitized;
}

function isReferentialAction(value: unknown): value is ReferentialAction {
  return (REFERENTIAL_ACTIONS as readonly unknown[]).includes(value);
}

function isEntityStatus(value: unknown): value is EntityStatus {
  return typeof value === "string" && ENTITY_STATUS_VALUES.has(value as EntityStatus);
}
