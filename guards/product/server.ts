/**
 * Only the files of this folder know how ERD Studio is built. If a function
 * moves or changes its form, change it here. The guards stay as they are.
 */
import { randomBytes } from "node:crypto";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { buildPromptMessages, serializeSchemaForPrompt } from "../../client/src/core/ai/prompt";
import type { ERDSchema } from "../../client/src/core/model/types";
import { getSizeProblem, importFromJSON, loadProject, saveProject } from "../../client/src/core/storage";
import { createLoginRateLimiter, hashSessionToken } from "../../server/src/auth";
import { resolveCodexRuntimePaths } from "../../server/src/codex-provider";
import { initDb, type DB } from "../../server/src/db";
import { createServerApp, type ServerAppOptions } from "../../server/src/index";

const inRepository = (path: string): string => fileURLToPath(new URL(`../../${path}`, import.meta.url));
export const readFromRepository = (path: string): string => readFileSync(inRepository(path), "utf8");

export type Settings = Partial<ServerAppOptions>;
export type Schema = ERDSchema;
type App = Awaited<ReturnType<typeof createServerApp>>["app"];

export interface Route { method: string; url: string; bodyLimit: number }
export interface Call {
  method?: string;
  url: string;
  /** The address that the connection comes from. */
  from?: string;
  headers?: Record<string, string | string[] | undefined>;
  /** Text is sent as it is, anything else as JSON. */
  body?: unknown;
}
export interface Answer { status: number; headers: Record<string, string | undefined>; cookies: string[]; bytes: Buffer; text: string }

/** Everybody except this machine, which counts as the proxy, connects from here unless a call says otherwise. */
export const SOMEBODY = "198.51.100.7";
export const PASSWORDS = { editor: "the editor's password", admin: "the admin's password" };
export const ORIGIN = "http://erd.example";

/** Each Fastify server that starts in this process, with the routes that it registers. */
const started: { app: App; routes: Route[] }[] = [];
subscribe("fastify.initialization", (message) => {
  const { fastify: app } = message as { fastify: App };
  const routes: Route[] = [];
  started.push({ app, routes });
  app.addHook("onRoute", ({ method, url, bodyLimit }) => {
    for (const each of [method].flat()) routes.push({ method: each, url, bodyLimit: bodyLimit ?? app.initialConfig.bodyLimit! });
  });
});

export class Server {
  constructor(readonly app: App, readonly routes: Route[], readonly db?: DB, readonly origin = ORIGIN) {}

  /** A request as the page of the app sends it: the headers name its own origin unless the call says otherwise. */
  async ask({ method = "GET", url, from = SOMEBODY, headers = {}, body }: Call): Promise<Answer> {
    const all: Record<string, string | string[]> = {};
    const own = { host: URL.parse(this.origin)?.host, origin: method === "GET" ? undefined : this.origin, ...(body === undefined ? {} : { "content-type": "application/json" }) };
    for (const [name, value] of Object.entries({ ...own, ...headers })) if (value !== undefined) all[name] = value;
    const payload = typeof body === "string" || Buffer.isBuffer(body) || body === undefined ? body : JSON.stringify(body);
    const answer = await this.app.inject({ method: method as "GET", url, remoteAddress: from, headers: all, payload });
    return {
      status: answer.statusCode,
      headers: Object.fromEntries(Object.entries(answer.headers).map(([name, value]) => [name, value === undefined ? undefined : String(value)])),
      cookies: [answer.headers["set-cookie"] ?? []].flat(),
      bytes: answer.rawPayload,
      get text() { return answer.rawPayload.toString(); },
    };
  }

  /** The `Cookie` header of a new session. The two GitHub accounts differ in whether they may use the AI. */
  signIn(who: "editor" | "admin" | "github" | "github with AI", name: string = who): string {
    const token = randomBytes(16).toString("hex");
    const until = new Date(Date.now() + 3_600_000).toISOString();
    if (who === "editor" || who === "admin") {
      this.db!.createEditorSession(who, hashSessionToken(token), until);
      return `erd-editor-session=${token}`;
    }
    const user = this.db!.upsertOAuthUser({ provider: "github", providerUserId: name, displayName: name });
    if (who === "github with AI") {
      this.db!.setAIAccessGrant({ userId: user.id, provider: "manual", providerGrantId: null, status: "enabled", label: "guard", expiresAt: null });
    }
    this.db!.createSession(user.id, hashSessionToken(token), until);
    return `erd-session=${token}`;
  }

  /** Opens a port of this machine, for what `ask` cannot show. */
  async listen(): Promise<number> {
    await this.app.listen({ port: 0, host: "127.0.0.1" });
    return (this.app.server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    await this.app.close();
    this.db?.close();
  }
}

/** The server without the settings file, with a database in memory unless `dbPath` names one. */
export async function startServer(settings: Settings = {}): Promise<Server> {
  const { app, db } = await createServerApp({
    dbPath: ":memory:", editPassword: PASSWORDS.editor, adminPassword: PASSWORDS.admin, logger: false, ...settings,
  });
  await app.ready();
  return new Server(app, started.at(-1)!.routes, db, settings.appBaseUrl ? new URL(settings.appBaseUrl).origin : ORIGIN);
}

/** The project in the smallest form that the server takes. */
export const emptyProject = (name: string, more: object = {}) => ({ version: 1, name, entities: [], relations: [], ...more });

/** What each route needs to do its work. A route that is not in here gets a request without a body. */
export const VALID_BODIES: Record<string, unknown> = {
  "POST /api/auth/login": { password: PASSWORDS.editor },
  "PUT /api/projects/:name": { schema: emptyProject("shop") },
  "PATCH /api/projects/:name": { change: emptyProject("shop"), sha256: "0".repeat(64) },
  "POST /api/presence/:name": { clientId: "0123456789abcdef" },
  "POST /api/ai/chat/completions": { messages: [{ role: "user", content: "hello" }] },
};

export const createLimiter = createLoginRateLimiter;
export const openStorage = initDb;

interface Connection { exec(sql: string): unknown; prepare(sql: string): { all(): Record<string, unknown>[] }; close(): void }
const Database = createRequire(inRepository("server/src/db.ts"))("better-sqlite3") as new (path: string, options?: object) => Connection;
/**
 * Another program that uses the database of a server, which never waits for it. It has the SQLite
 * of the server: two copies of SQLite in one process do not see the locks of each other.
 */
export const connectTo = (path: string): Connection => new Database(path, { timeout: 0 });

const query = { isNext: () => {} };
const statements = Object.getPrototypeOf(new Database(":memory:").prepare("SELECT 1")) as Record<string, (...args: unknown[]) => unknown>;
for (const name of ["run", "get", "all"]) {
  const original = statements[name];
  statements[name] = function (...args) {
    query.isNext();
    return original.apply(this, args);
  };
}
/** Calls `isNext` each time that a server in this process is about to ask its database something, also to begin or to end a transaction. */
export async function watchQueries<T>(isNext: () => void, action: () => Promise<T>): Promise<T> {
  query.isNext = isNext;
  try { return await action(); } finally { query.isNext = () => {}; }
}

// The client.
export const describeSizeProblem = getSizeProblem;
export const readProjectFile = (text: string) => importFromJSON(text);
/** The page of the app in a browser that is signed in with `cookie`. All pages share what the app remembers of its last save. */
export class Page {
  readonly methods: string[] = [];
  private readonly server: Server;
  private readonly cookie: string;
  constructor(server: Server, cookie: string) { this.server = server; this.cookie = cookie; }

  private async run<T>(action: () => Promise<T>): Promise<T> {
    const { fetch } = globalThis;
    globalThis.fetch = async (url, init = {}) => {
      this.methods.push(init.method ?? "GET");
      const headers = { ...Object.fromEntries(new Headers(init.headers)), cookie: this.cookie };
      const { status, headers: answered, bytes } = await this.server.ask({ method: init.method, url: String(url), headers, body: init.body ?? undefined });
      return new Response(new Uint8Array(bytes), { status, headers: Object.entries(answered).flatMap(([name, value]) => value === undefined ? [] : [[name, value] as [string, string]]) });
    };
    try { return await action(); } finally { globalThis.fetch = fetch; }
  }
  save(schema: Schema, createOnly = false): Promise<void> { return this.run(() => saveProject(schema, { createOnly })); }
  load(name: string): Promise<Schema | null> { return this.run(() => loadProject(name)); }
}
export const askAIWithApp = (schema: Schema) => ({
  model: "any", messages: buildPromptMessages(serializeSchemaForPrompt(schema.entities, schema.relations)), response_format: { type: "json_object" }, temperature: 0.2,
});

/** What servers print in this process. Their log goes past the console, straight to the standard output. */
export const printed: string[] = [];
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = ((data: string | Uint8Array, ...rest: []) => {
  if (!String(data).startsWith('{"level"')) return write(data, ...rest);
  printed.push(String(data));
  return true;
}) as typeof write;

export interface Program { server?: Server; listens?: { host?: string; port?: number }; /** Everything that it has printed so far. */ readonly output: string; stop(): Promise<void> }

const PROGRAM = inRepository("server/src/index.ts");
let starts = 0;

/**
 * Runs the server program in this process with these settings and `folder` as
 * its working directory. A process of its own takes a third of a second, and there are
 * hundreds of settings to try. It does not open the port, but it says which one it wants.
 */
export async function runProgram(settings: Record<string, string | undefined>, folder: string): Promise<Program> {
  const before = { env: process.env, exit: process.exit, program: process.argv[1], cwd: process.cwd(), umask: process.umask(0o022), warn: console.warn, error: console.error };
  const signals = ["SIGTERM", "SIGINT"] as const;
  const handlers = new Set(signals.flatMap((signal) => process.listeners(signal)));
  const firstLine = printed.length;
  let listens: Program["listens"];
  const wantPort = (message: unknown) => {
    const { fastify: app } = message as { fastify: App };
    const { listen } = app;
    app.listen = (async (options: { host?: string; port: number }) => {
      if (!(Number.isInteger(options.port) && options.port >= 0 && options.port < 65_536)) return (listen as (options: object) => Promise<string>).call(app, options);
      listens = { host: options.host, port: options.port };
      await app.ready();
      return "";
    }) as typeof listen;
  };
  process.env = { PATH: before.env.PATH, HOME: folder, TMPDIR: folder, ...Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== undefined)) };
  process.argv[1] = PROGRAM;
  process.chdir(folder);
  console.warn = console.error = (...values) => { printed.push(`${values.join(" ")}\n`); };
  process.exit = (() => { throw new Error("exit"); }) as typeof process.exit;
  subscribe("fastify.initialization", wantPort);
  let isRunning = true;
  try {
    await import(/* @vite-ignore */ `${PROGRAM}?start=${++starts}`);
  } catch (error) {
    isRunning = false;
    // What Node prints before it ends.
    if ((error as Error).message !== "exit") printed.push(String((error as Error).stack));
  } finally {
    unsubscribe("fastify.initialization", wantPort);
    process.exit = before.exit;
    process.env = before.env;
    process.argv[1] = before.program;
    process.chdir(before.cwd);
    process.umask(before.umask);
    Object.assign(console, { warn: before.warn, error: before.error });
  }
  const added = signals.flatMap((signal) => process.listeners(signal).filter((handler) => !handlers.has(handler)).map((handler) => ({ signal, handler })));
  for (const { signal, handler } of added) process.removeListener(signal, handler);
  const { app, routes } = started.at(-1) ?? {};
  return {
    server: isRunning ? new Server(app!, routes!, undefined, URL.parse(settings.APP_BASE_URL ?? "")?.origin ?? ORIGIN) : undefined,
    listens,
    get output() { return stripVTControlCharacters(printed.slice(firstLine).join("")); },
    async stop() {
      if (!isRunning) return;
      await new Promise<void>((resolve) => {
        process.exit = (() => resolve()) as typeof process.exit;
        for (const { signal, handler } of added) handler(signal);
      });
      process.exit = before.exit;
    },
  };
}

/** The server program in a process of its own, for signals. */
export async function startProcess(settings: Record<string, string>, folder: string): Promise<{ child: ChildProcess; port: number }> {
  const child = spawn(process.execPath, ["--import", inRepository("server/node_modules/tsx/dist/loader.mjs"), PROGRAM], {
    cwd: folder, env: { PATH: process.env.PATH, HOME: folder, HOST: "127.0.0.1", PORT: "0", ...settings }, stdio: ["ignore", "pipe", "inherit"],
  });
  return new Promise((resolve, reject) => {
    child.stdout!.on("data", (data: Buffer) => {
      const port = /http:\/\/127\.0\.0\.1:(\d+)/.exec(String(data))?.[1];
      if (port) resolve({ child, port: Number(port) });
    });
    child.on("exit", () => reject(new Error("The server has ended at once.")));
  });
}

/** The program between the server and Codex, here in front of `program`. */
export const startCodexWrapper = (program: string, env: Record<string, string>): ChildProcess =>
  spawn(process.execPath, [resolveCodexRuntimePaths().wrapperPath, "exec"], { env: { PATH: process.env.PATH, ERD_CODEX_REAL_PATH: program, ...env }, stdio: ["ignore", "pipe", "ignore"] });
