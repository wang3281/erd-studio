import { hasEqualValues, mergeChanges } from "../../client/src/core/merge/threeWay";
import type { ERDSchema } from "../../client/src/core/model/types";
import { PROJECT_NAME_RE } from "../../client/src/core/share/linkText";
import { getSizeProblem, readStoredSchema } from "../../client/src/core/storage/index";
import type { Config } from "./config";
import { suggestNames } from "./names";

const TIMEOUT_MS = 30_000;
const MAX_SAVE_ATTEMPTS = 10;
/** A URL takes "." and ".." for a folder. */
const isProjectName = (name: string) => PROJECT_NAME_RE.test(name) && !/^\.{1,2}$/.test(name);

export interface ProjectMeta {
  name: string;
  updatedAt: string;
}

export interface SavedChange {
  before: ERDSchema;
  after: ERDSchema;
  /** False if the change left everything as it was. */
  isSaved: boolean;
}

const toPath = (name: string) => `/api/projects/${encodeURIComponent(name)}`;
const pickLists = ({ entities, relations }: ERDSchema) => ({ entities, relations });

interface StoredProject {
  name: string;
  etag: string;
  schema: ERDSchema;
}

/** Talks to the ERD Studio server like the browser does, so that the same rules hold for people and AI. */
export class ErdApi {
  readonly #origin: string;
  readonly #password: string | undefined;
  #cookie = "";
  #isPasswordRejected = false;
  #login: Promise<void> | null = null;
  /** The project that was read or saved last. */
  #latest: StoredProject | null = null;

  constructor({ appUrl, password }: Config) {
    this.#origin = appUrl.origin;
    this.#password = password;
  }

  async listProjects(): Promise<ProjectMeta[]> {
    const { projects } = await this.#readJson<{ projects: ProjectMeta[] }>(await this.#request("/api/projects"));
    return projects;
  }

  async loadProject(name: string): Promise<ERDSchema> {
    return (await this.#load(name)).schema;
  }

  async createProject(schema: ERDSchema): Promise<void> {
    if (!isProjectName(schema.name)) {
      throw new Error("A project name has 1 to 120 characters: letters, digits, Hangul, spaces and . , _ - ( ) [ ]");
    }
    if (!await this.#save(schema, { "If-None-Match": "*" })) {
      throw new Error(`A project named "${schema.name}" already exists. Change it with edit_schema or import_sql, or choose another name.`);
    }
  }

  /**
   * Applies `change` to the newest version. If somebody else saves at the same moment,
   * it is applied again to what they saved, so nobody's work is overwritten.
   */
  async updateProject(name: string, change: (schema: ERDSchema) => ERDSchema): Promise<SavedChange> {
    for (let attempt = 0; attempt < MAX_SAVE_ATTEMPTS; attempt += 1) {
      const { schema: before, etag } = await this.#load(name);
      const after = change(before);
      if (hasEqualValues(before, after)) return { before, after: before, isSaved: false };
      if (await this.#save(after, { "If-Match": etag })) return { before, after, isSaved: true };
    }
    throw new Error(`Others keep saving "${name}" at the same time, so nothing was changed. Try again in a moment.`);
  }

  async #load(name: string): Promise<StoredProject> {
    const known = this.#latest?.name === name ? this.#latest : null;
    const res = isProjectName(name)
      ? await this.#request(toPath(name), { headers: known ? { "If-None-Match": known.etag } : {} })
      : null;
    if (known && res?.status === 304) return known;
    if (!res || res.status === 404) {
      const names = (await this.listProjects()).map((project) => project.name);
      throw new Error(`There is no project named "${name}". ${suggestNames(name, names, "list_projects shows all.")}`);
    }
    const { schema: stored } = await this.#readJson<{ schema: unknown }>(res);
    const schema = { ...readStoredSchema(stored), name };
    // Tables that are still the same stay the same objects, so that many versions for undo take little memory.
    return this.#remember(name, res, known ? { ...schema, ...pickLists(mergeChanges(known.schema, known.schema, schema)) } : schema);
  }

  #remember(name: string, res: Response, schema: ERDSchema): StoredProject {
    const etag = res.headers.get("ETag");
    if (!etag) throw new Error("The server sent no ETag header. A proxy in front of it must not remove that.");
    this.#latest = { name, etag, schema };
    return this.#latest;
  }

  /** Resolves to false if the condition in `headers` does not hold. */
  async #save(schema: ERDSchema, headers: Record<string, string>): Promise<boolean> {
    const problem = getSizeProblem(schema);
    if (problem) throw new Error(problem);
    const res = await this.#request(toPath(schema.name), {
      method: "PUT",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ schema }),
    });
    if (res.status === 409) return false;
    if (res.status === 413) throw new Error("The project is too large for the server. Nothing was saved.");
    await this.#readJson(res);
    this.#remember(schema.name, res, schema);
    return true;
  }

  async #request(path: string, init: RequestInit = {}): Promise<Response> {
    const res = await this.#send(path, init);
    if (res.status !== 401) return res;
    // The session has ended, or there was none yet. Calls at the same time share one login.
    this.#login ??= this.#logIn().finally(() => {
      this.#login = null;
    });
    await this.#login;
    return this.#send(path, init);
  }

  async #logIn(): Promise<void> {
    if (this.#password === undefined) {
      throw new Error("This needs the editor password. Set EDIT_PASSWORD for this MCP server, for example with node --env-file=/path/to/server/.env, and restart it.");
    }
    if (!this.#isPasswordRejected) {
      const res = await this.#send("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: this.#password }),
      });
      if (res.status === 429) throw new Error("There were too many wrong passwords from this address. Wait a minute and try again.");
      if (res.status !== 401) {
        await this.#readJson(res);
        this.#cookie = res.headers.getSetCookie().map((cookie) => cookie.split(";", 1)[0]).join("; ");
        return;
      }
      this.#isPasswordRejected = true;
    }
    // Once is enough: ten wrong attempts a minute would keep the person at this address out too.
    throw new Error(`EDIT_PASSWORD is not the editor password of ${this.#origin}. Correct it and restart this MCP server.`);
  }

  async #send(path: string, init: RequestInit): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("Origin", this.#origin);
    if (this.#cookie) headers.set("Cookie", this.#cookie);
    try {
      return await fetch(`${this.#origin}${path}`, {
        ...init,
        headers,
        // The password must not follow a redirect to another address.
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      const cause = err instanceof Error && err.cause instanceof Error ? err.cause : err;
      const reason = cause instanceof Error ? ("code" in cause && String(cause.code)) || cause.message : String(cause);
      throw new Error(
        `ERD Studio does not answer at ${this.#origin} (${reason}). Start its server and its app, or set APP_BASE_URL to the address where the app is opened.`,
      );
    }
  }

  async #readJson<T>(res: Response): Promise<T> {
    const body = await res.json().catch(() => null) as (T & { error?: unknown }) | null;
    if (res.ok && body) return body;
    if (res.status === 403) {
      throw new Error(`The server refused a request from ${this.#origin}. APP_BASE_URL of this MCP server and of the ERD Studio server must be the same.`);
    }
    if (body && typeof body.error === "string") throw new Error(`The server refused this: ${body.error}`);
    throw new Error(`${this.#origin} gave an unexpected answer (${res.status}). Is the ERD Studio server running behind it?`);
  }
}
