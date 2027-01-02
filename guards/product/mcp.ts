/**
 * How the guards of folder `mcp` use the MCP server of ERD Studio: they call its tools like an AI app
 * does, over the network that they make, and look at what the ERD Studio server has stored. This is the
 * only place that knows the words of an answer. If they change, change it here. The guards stay as they are.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { recalcEntityDimensions } from "../../client/src/canvas/measure";
import { mergeChanges } from "../../client/src/core/merge/threeWay";
import { resolveDomains } from "../../client/src/core/model/domains";
import { createColumn, createEntity, createRelation, createSchema } from "../../client/src/core/model/factory";
import { setPrimaryKey } from "../../client/src/core/model/keys";
import type { Cardinality, Column, Entity, ERDSchema, ReferentialAction, Relation } from "../../client/src/core/model/types";
import { parseSharedView } from "../../client/src/core/share/viewUrl";
import { applySharedView } from "../../client/src/diagram/sharedView";
import { ErdApi } from "../../mcp/src/api";
import { createMcpServer } from "../../mcp/src/tools";
import { hashSessionToken } from "../../server/src/auth";
import type { createRandom } from "../lib/random";
import { PASSWORDS, startServer, type Server } from "./server";

/** A project as the server stores it. `relations` have a source and a target, and only the cardinality says which of them refers to the other. */
export type Diagram = ERDSchema;
export type Table = Entity;
export type { Cardinality, Column, ReferentialAction, Relation };
/** To make a stored project by hand. Each gives its part an id. */
export { createColumn, createEntity, createRelation };
export const createDiagram = (name: string, tables: Table[] = [], relations: Relation[] = []): Diagram => ({ ...createSchema({ name }), entities: tables, relations });

type Random = ReturnType<typeof createRandom>;

// The guards have no MCP client of their own. This one is what the tests of the MCP server use.
const fromMcp = createRequire(new URL("../../mcp/package.json", import.meta.url));
type Sdk = typeof import("@modelcontextprotocol/client");
type Transport = Parameters<InstanceType<Sdk["Client"]>["connect"]>[0];
/** The part of `@modelcontextprotocol/client/stdio` that is used here. TypeScript cannot follow a path into another folder's package. */
interface Stdio { StdioClientTransport: new (server: { command: string; args: string[]; env: Record<string, string>; stderr: "pipe" }) => Transport & { stderr: NodeJS.ReadableStream | null; pid: number | null } }
const { Client, InMemoryTransport } = fromMcp("@modelcontextprotocol/client") as Sdk;
const { StdioClientTransport } = fromMcp("@modelcontextprotocol/client/stdio") as Stdio;
type SdkClient = InstanceType<typeof Client>;

// ---- The network between the MCP servers and the ERD Studio servers of this process ----

/** A request on its way. */
export interface Sent {
  method: string;
  path: string;
  /** Whether it stores a project. */
  isSave: boolean;
  /** Whether it signs in with the password. */
  isLogin: boolean;
  /** Whether the password or a session is in it. */
  isSecret: boolean;
}

/** An answer with this status. "a page" is one with 200 that a proxy has made, for people to read. */
export type Refusal = 403 | 413 | 429 | 500 | 503 | "a page";
type Loss = "cut off" | "cut short" | "no ETag";
/** What happens on the way of each request of one client. "cut off" ends the connection there, "cut short" in the middle of the answer, and "late" before a request that still arrives, with `deliverLate`. */
export interface Network {
  /** Before the request arrives. If it is cut off here, the server never sees it. */
  before?: (sent: Sent) => void | "cut off" | "late" | Promise<void | "cut off" | "late">;
  /** The server, or a proxy before it, answers like this and does nothing. */
  instead?: (sent: Sent) => Refusal | void;
  /** A proxy sends the client on to this server, which works only if the client follows. */
  redirect?: (sent: Sent) => ErdServer | void;
  /** After the server has done its work. If it is cut off here, the answer is lost. If it is cut short, status and headers arrive, and half of the body. "no ETag" is a proxy that takes that header away. */
  after?: (sent: Sent, status: number) => void | Loss | Promise<void | Loss>;
}

/** Somebody who sends requests, with an address of their own, because the server counts sign-ins by address. */
interface Caller {
  address: string;
  network: Network;
  /** The last `Cookie` header that it sent. */
  cookie?: string;
  /** Everything secret that it has sent or got. */
  secrets: Set<string>;
  /** Requests that it has given up, and that are still on their way. */
  late: (() => Promise<number>)[];
}

const caller = new AsyncLocalStorage<Caller>();
/** Set while a request is on its way, so that what a `Network` does meanwhile does not wait for its own turn. */
const delivery = new AsyncLocalStorage<true>();
/** Which of those that `mix` runs sends a request. */
const participant = new AsyncLocalStorage<number>();
interface Waiting { by: number; deliver: () => Promise<void> }
const hosts = new Map<string, ErdServer>();
/** What `fetch` is while no server of this process has a network. */
let realFetch = globalThis.fetch;
const ownFetch: typeof fetch = async (input, init = {}) => {
  const url = new URL(input instanceof Request ? input.url : input);
  const host = hosts.get(url.origin);
  if (!host) return realFetch(input, init);
  const from = caller.getStore();
  if (!from) throw new Error(`Somebody unknown asks for ${url.href}`);
  return host.receive(from, url, init);
};

const cutOff = () => new TypeError("fetch failed", { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });
/** Half of a body, and then the end of the connection. */
const cutShort = (body: Uint8Array): ReadableStream<Uint8Array> => {
  let isSent = false;
  return new ReadableStream({
    pull(controller) {
      if (isSent) controller.error(cutOff());
      else controller.enqueue(body.slice(0, body.length >> 1));
      isSent = true;
    },
  });
};
/** The server says in JSON what is wrong, and a proxy in a page of its own. */
const REFUSALS = { 403: "Forbidden", 413: "Payload Too Large", 429: "Too Many Requests", 500: "Internal Server Error" };
const refuseWith = (refusal: Refusal) => (refusal === 503 || refusal === "a page"
  ? new Response(`<html><body><h1>${refusal === 503 ? "503 Service Unavailable" : "Welcome"}</h1></body></html>`, { status: refusal === 503 ? 503 : 200, headers: { "content-type": "text/html" } })
  : Response.json({ statusCode: refusal, error: REFUSALS[refusal], message: "It went wrong" }, { status: refusal }));
const pause = async () => { for (let i = 0; i < 4; i++) await new Promise(setImmediate); };

let callers = 0;
/** Each one is in another network too, because those are counted as well. */
const createCaller = (): Caller => {
  callers++;
  return { address: `10.${(callers >> 8) & 255}.${callers & 255}.7`, network: {}, secrets: new Set(), late: [] };
};

/** What is stored of a project. */
export interface Stored {
  diagram: Diagram;
  /** Another one after each save, also after one that changes nothing. */
  version: string;
}

let servers = 0;

/** The ERD Studio server with a database in memory. Start one for each guard file, and give each story a project of its own. */
export class ErdServer {
  /** Requests that wait for `mix` to let one of them through. */
  private waiting: Waiting[] | null = null;
  /** The AIs that work with it. */
  private readonly ais = new Set<AI>();
  /** What happens to requests that a `redirect` has sent here. */
  visitors: Network = {};
  private constructor(private readonly server: Server, readonly origin: string) {}

  /** With `hasPort`, programs in other processes can reach it. Else only `connect` and `openBrowser` can. */
  static async start({ hasPort = false } = {}): Promise<ErdServer> {
    if (hasPort) {
      const server = await startServer();
      return new ErdServer(server, `http://127.0.0.1:${await server.listen()}`);
    }
    const origin = `http://erd-${++servers}.example`;
    const erd = new ErdServer(await startServer({ appBaseUrl: origin }), origin);
    if (hosts.size === 0) {
      realFetch = globalThis.fetch;
      globalThis.fetch = ownFetch;
    }
    hosts.set(origin, erd);
    return erd;
  }

  /** Closes the AIs that have connected to it first. Whatever goes wrong, `fetch` is given back and the server stops. */
  async stop(): Promise<void> {
    try {
      const ends = await Promise.allSettled([...this.ais].map(async (ai) => ai.close()));
      const failed = ends.find((end) => end.status === "rejected");
      if (failed) throw failed.reason;
    } finally {
      this.ais.clear();
      if (hosts.delete(this.origin) && hosts.size === 0) globalThis.fetch = realFetch;
      await this.server.stop();
    }
  }

  /** From now on `stop` closes this AI too. */
  keep(ai: AI): AI {
    this.ais.add(ai);
    return ai;
  }

  /** An AI app that has started an MCP server for this ERD Studio. `password: null` is one without a password. With `beside` it has the address of that other AI. */
  async connect({ password = PASSWORDS.editor as string | null, beside }: { password?: string | null; beside?: AI } = {}): Promise<AI> {
    const appUrl = new URL(this.origin);
    const client = new Client({ name: "guard", version: "1.0.0" });
    const [near, far] = InMemoryTransport.createLinkedPair();
    await createMcpServer(new ErdApi({ appUrl, password: password ?? undefined }), appUrl).connect(far);
    await client.connect(near);
    const own = createCaller();
    if (beside) own.address = beside.address;
    if (password !== null) own.secrets.add(password);
    return this.keep(new AI(client, own, this.server));
  }

  /** A person who has unlocked the app in a browser. */
  openBrowser(): Person {
    return new Person(this, createCaller(), this.server.signIn("editor"));
  }

  /** What is stored, read past the API, as it is. Null if there is no such project. */
  read(name: string): Stored | null {
    const row = this.server.db!.getProject(name);
    return row && { diagram: JSON.parse(row.schemaJson) as Diagram, version: `${row.updatedAt} ${row.version}` };
  }

  /** What somebody else stores, past the API. It replaces what is there. */
  write(diagram: Diagram): void {
    this.server.db!.upsertProject(diagram.name, JSON.stringify(diagram), {});
  }

  /** Somebody else deletes a project. */
  remove(name: string): void {
    this.server.db!.deleteProject(name);
  }

  list(): string[] {
    return this.server.db!.listProjects().map(({ name }) => name);
  }

  /**
   * Runs what several people and AIs do at the same time. Requests arrive one by one, in an order that only depends on
   * `random`: the next one is picked when each of them has sent one or is done, however long that takes. So none of
   * them may wait for another one. If one of them sends several at a time, these may not wait for anything but answers of
   * the server, or else the time that this takes would change the order. Rejects like `Promise.all`, but after all have come to their end.
   */
  async mix(random: Random, actions: (() => Promise<unknown>)[]): Promise<void> {
    const waiting: Waiting[] = this.waiting = [];
    const busy = new Set(actions.keys());
    const ends = actions.map((action, index) => participant.run(index, async () => {
      try { await action(); } finally { busy.delete(index); }
    }));
    const all = Promise.allSettled(ends);
    while (busy.size > 0) {
      if ([...busy].some((index) => !waiting.some(({ by }) => by === index))) {
        await new Promise(setImmediate);
        continue;
      }
      // One of them can send several at a time.
      await pause();
      waiting.sort((a, b) => a.by - b.by);
      const [next] = waiting.splice(random.below(waiting.length), 1);
      await next.deliver();
    }
    this.waiting = null;
    await all;
    await Promise.all(ends);
  }

  /** For the network of this file only. */
  async receive(from: Caller, url: URL, init: RequestInit): Promise<Response> {
    const by = participant.getStore();
    if (!this.waiting || by === undefined || delivery.getStore()) return this.deliver(from, url, init);
    return new Promise((resolve, reject) => {
      this.waiting!.push({ by, deliver: () => this.deliver(from, url, init).then(resolve, reject) });
    });
  }

  private deliver(from: Caller, url: URL, init: RequestInit): Promise<Response> {
    return delivery.run(true, async () => {
      const method = init.method ?? "GET";
      const path = url.pathname + url.search;
      const headers = Object.fromEntries(new Headers(init.headers));
      const isSecret = [...from.secrets].some((secret) => `${String(init.body ?? "")}\n${headers.cookie ?? ""}`.includes(secret));
      const sent: Sent = { method, path, isSave: method !== "GET" && path.startsWith("/api/projects/"), isLogin: path === "/api/auth/login", isSecret };
      from.cookie = headers.cookie;
      const loss = await from.network.before?.(sent);
      if (loss === "late") from.late.push(async () => (await this.server.ask({ method, url: path, from: from.address, headers: { origin: undefined, ...headers }, body: init.body ?? undefined })).status);
      if (loss) throw cutOff();
      const target = from.network.redirect?.(sent);
      if (target) {
        if (init.redirect === "error") throw new TypeError("fetch failed", { cause: new Error("unexpected redirect") });
        // As in Node.js, a session stays behind, and a body goes on.
        const { cookie: _cookie, ...others } = headers;
        return target.deliver({ ...from, network: target.visitors }, new URL(url.pathname + url.search, target.origin), { ...init, headers: others });
      }
      const refusal = from.network.instead?.(sent);
      if (refusal) return refuseWith(refusal);
      const answer = await this.server.ask({ method, url: path, from: from.address, headers: { origin: undefined, ...headers }, body: init.body ?? undefined });
      for (const cookie of answer.cookies) from.secrets.add(cookie.split(";")[0].replace(/^[^=]*=/, ""));
      const trouble = await from.network.after?.(sent, answer.status);
      if (trouble === "cut off") throw cutOff();
      const all = Object.entries(answer.headers).flatMap(([name, value]) => (value === undefined || name === "set-cookie" || (trouble === "no ETag" && name === "etag") ? [] : [[name, value] as [string, string]]));
      const body = new Uint8Array(answer.bytes);
      return new Response([204, 304].includes(answer.status) ? null : trouble === "cut short" ? cutShort(body) : body, {
        status: answer.status, headers: [...all, ...answer.cookies.map((cookie) => ["set-cookie", cookie] as [string, string])],
      });
    });
  }
}

// ---- Who works on a project ----

export type ToolName = "list_projects" | "read_schema" | "search_schema" | "find_join_path" | "export_schema" | "create_project" | "edit_schema" | "import_sql" | "undo_last_change";

/** What the AI gets to read after a call. */
export interface Reply {
  tool: ToolName;
  text: string;
  isError: boolean;
}

export type Tools = Awaited<ReturnType<SdkClient["listTools"]>>["tools"];

/**
 * Whether a secret can be read out of the text, also in the form that some headers and addresses use, or cut short. The
 * start of a password can be an everyday word, so it takes 12 characters of it, and less than 6 are never looked for.
 */
export function holdsSecret(text: string, secrets: readonly string[]): boolean {
  const seen = text.toLowerCase();
  return secrets.map((secret) => secret.trim())
    .some((secret) => [secret, Buffer.from(secret).toString("base64").slice(0, -4), encodeURIComponent(secret), secret.slice(0, 12)].some((form) => form.length >= 6 && seen.includes(form.toLowerCase())));
}

/** An AI app with its own MCP server, which remembers what it can undo. */
export class AI {
  constructor(private readonly client: SdkClient, private readonly own: Caller, private readonly server?: Server) {}

  /** What happens to its requests from now on. `{}` is a network without trouble. */
  set network(network: Network) { this.own.network = network; }
  /** Lets the requests arrive that were "late". Gives the status that the server answers to each of them, which nobody reads. */
  async deliverLate(): Promise<number[]> {
    const statuses: number[] = [];
    for (const arrive of this.own.late.splice(0)) statuses.push(await arrive());
    return statuses;
  }
  /** The password, and every session that the server has given it. */
  get secrets(): string[] { return [...this.own.secrets]; }
  get address(): string { return this.own.address; }
  /** What the server tells every AI at the start. */
  get instructions(): string { return this.client.getInstructions() ?? ""; }

  async listTools(): Promise<Tools> { return (await this.client.listTools()).tools; }

  /**
   * What goes wrong is an answer too. It rejects only if one of its secrets is in the answer, and names just the tool then:
   * what a guard says of an answer often quotes it, and is there for everybody to read.
   */
  async call(tool: ToolName, args: Record<string, unknown> = {}, signal?: AbortSignal): Promise<Reply> {
    const reply = await this.ask(tool, args, signal);
    if (holdsSecret(reply.text, this.secrets)) throw new Error(`A secret is in the answer of ${tool}`);
    return reply;
  }

  private async ask(tool: ToolName, args: Record<string, unknown>, signal?: AbortSignal): Promise<Reply> {
    try {
      const { content, isError } = await caller.run(this.own, () => this.client.callTool({ name: tool, arguments: args }, { signal }));
      return { tool, text: content.map((part) => (part.type === "text" ? part.text : `(${part.type})`)).join("\n"), isError: isError === true };
    } catch (error) {
      return { tool, text: (error as Error).message, isError: true };
    }
  }

  /** The time of its session is over, and it is not told. */
  expireSession(): void {
    const token = /erd-editor-session=([^;]+)/.exec(this.own.cookie ?? "")?.[1];
    if (!token) throw new Error("It has not signed in yet");
    this.server!.db!.deleteEditorSessionByHash(hashSessionToken(token));
  }

  close(): Promise<void> { return this.client.close(); }
}

/**
 * A person with a project open in the browser. As in the app, a save names the version that it was
 * made from. If somebody else has saved since then, both are merged and saved again.
 */
export class Person {
  private base!: Diagram;
  private etag = "";
  /** What is on the canvas. */
  diagram!: Diagram;
  constructor(private readonly erd: ErdServer, private readonly own: Caller, private readonly cookie: string) {}

  private ask(name: string, init: RequestInit = {}): Promise<Response> {
    const headers = { ...init.headers, origin: this.erd.origin, cookie: this.cookie };
    return caller.run(this.own, () => fetch(`${this.erd.origin}/api/projects/${encodeURIComponent(name)}`, { ...init, headers }));
  }
  private async load(name: string): Promise<Diagram> {
    const answer = await this.ask(name);
    if (!answer.ok) throw new Error(`The browser cannot open ${name}: ${answer.status}`);
    this.etag = answer.headers.get("etag")!;
    return (await answer.json() as { schema: Diagram }).schema;
  }

  async open(name: string): Promise<Diagram> {
    return this.diagram = this.base = await this.load(name);
  }
  /** Changes the canvas. Nothing is saved yet. */
  change(edit: (diagram: Diagram) => Diagram): void {
    this.diagram = edit(this.diagram);
  }
  async save(): Promise<void> {
    for (let attempt = 0; attempt < 20; attempt++) {
      const mine = this.diagram;
      const answer = await this.ask(mine.name, { method: "PUT", headers: { "content-type": "application/json", "if-match": this.etag }, body: JSON.stringify({ schema: mine }) });
      if (answer.ok) {
        this.etag = answer.headers.get("etag")!;
        this.base = mine;
        return;
      }
      if (answer.status !== 409) throw new Error(`The browser cannot save: ${answer.status} ${await answer.text()}`);
      const theirs = await this.load(mine.name);
      this.diagram = mergeChanges(this.base, mine, theirs);
      this.base = theirs;
    }
    throw new Error("The browser cannot save, because others save all the time");
  }
  /** Opens a project, changes it and saves. */
  async edit(name: string, edit: (diagram: Diagram) => Diagram): Promise<void> {
    await this.open(name);
    this.change(edit);
    await this.save();
  }
}

// ---- What is stored ----

export interface Box { left: number; top: number; right: number; bottom: number }

/** The place that a table takes on the canvas, with the size that its texts need. */
export function boxOf(table: Table): Box {
  const { width, height, position: { x, y } } = recalcEntityDimensions(table);
  return { left: x, top: y, right: x + width, bottom: y + height };
}

/**
 * The columns of the primary key in the order of the key, read from what is stored and not with the app. `isOwn` says that
 * somebody has given it an order, and it does not just follow the columns.
 */
export function keyOf({ columns }: Pick<Table, "columns">): { ids: string[]; isOwn: boolean } {
  const key = columns.filter(({ isPrimaryKey }) => isPrimaryKey);
  const placed = key.filter(({ primaryKeyPosition }) => primaryKeyPosition !== undefined).sort((a, b) => a.primaryKeyPosition! - b.primaryKeyPosition!);
  return { ids: [...placed, ...key.filter((column) => !placed.includes(column))].map(({ id }) => id), isOwn: placed.length > 0 };
}
/** The table with its primary key in this order, stored as the app does it. */
export function withKeyOrder(table: Table, ids: readonly string[]): Table {
  const columns = table.columns.map((column) => ({ ...column }));
  setPrimaryKey(columns, ids.map((id) => columns.find((column) => column.id === id)!));
  return { ...table, columns };
}

/** Puts tables that were made by hand beside each other, far enough apart to grow, with the size that they need. */
export function spread(diagram: Diagram): Diagram {
  const entities = diagram.entities.map((table, index) => recalcEntityDimensions({ ...table, position: { x: (index % 40) * 1_500, y: Math.floor(index / 40) * 3_000 } }));
  return { ...diagram, entities };
}

// ---- Reading answers. Each function throws if it does not understand the answer. ----

const refuse = (what: string, text: string): never => {
  throw new Error(`guards/product/mcp.ts does not understand ${what}:\n${text}`);
};
const expectSuccess = (reply: Reply, ...tools: ToolName[]): void => {
  if (reply.isError) refuse(`an error of ${reply.tool}, which has no result`, reply.text);
  if (!tools.includes(reply.tool)) refuse(`${reply.tool} as an answer of ${tools.join(" or ")}`, reply.text);
};
/** The parts of an answer, which have an empty line between them. */
const partsOf = (text: string): string[] => text.split("\n\n");

/** A list in one line, which can end before all are named. A name with a comma in it looks like two names. */
export interface Names {
  names: string[];
  /** How many more there are. */
  more: number;
}
const NO_NAMES: Names = { names: [], more: 0 };
/** The two ends of a relation as an answer names them, the one that refers first. */
export interface Ends { child: string; parent: string }
/** Relations in one line, which can end before all are named. */
export interface EndsList<T extends Ends = Ends> { items: T[]; more: number }
const readEnds = (text: string): Ends => {
  const [child, parent, ...rest] = text.split(" -> ");
  return parent !== undefined && rest.length === 0 ? { child, parent } : refuse("the ends of a relation", text);
};
function readNames(text: string, separator: string | RegExp = ", "): Names {
  const names = text.split(separator);
  const more = /^(?:- )?and (\d+) more$/.exec(names.at(-1)!)?.[1];
  return more ? { names: names.slice(0, -1), more: Number(more) } : { names, more: 0 };
}

/** Whether an answer says that the project was saved, or that it was not. An error that says neither is "unknown". */
export type Claim = "saved" | "not saved" | "unknown";
const ARGUMENT_ERROR = /^Input validation error: /;
const CLAIMS_OF_ERRORS = [
  /^Nothing was saved\b/, /^The project is too large for the server\. Nothing was saved\.$/, /^Others keep saving ".*" at the same time, so nothing was changed\./,
  /^A project named ".*" already exists\./, ARGUMENT_ERROR,
];

export function readClaim(reply: Reply): Claim {
  if (reply.isError) return CLAIMS_OF_ERRORS.some((claim) => claim.test(reply.text)) ? "not saved" : "unknown";
  const says = (saved: RegExp, unsaved: RegExp, text: string): Claim => (saved.test(text) ? "saved" : unsaved.test(text) ? "not saved" : refuse(`whether ${reply.tool} has saved`, reply.text));
  switch (reply.tool) {
    case "create_project": return says(/^Created (?:the empty project )?"/, /^$/, reply.text);
    // First come the relations that went with a table, a line for each.
    case "edit_schema": return says(/^(?:The relation .*\n|and \d+ more\n|\n)*Saved\.\n/, /^Nothing to save\. "/, reply.text);
    case "import_sql": return says(/^Saved\.\n/, /^(?:Nothing to save\.|Preview\. (?:Nothing is saved|This SQL changes nothing)\.)(?:\n|$)/, reply.text);
    case "undo_last_change": return says(/^Taken back\. /, /^(?:Nothing was saved|There is nothing to undo in ".*"|Nothing (?:more )?was taken back)\. /, reply.text);
    default: return refuse(`${reply.tool} as something that saves`, reply.text);
  }
}

/** Whether a tool refuses what it was given, because its schema does not allow it. */
export const isArgumentError = ({ isError, text }: Reply): boolean => isError && ARGUMENT_ERROR.test(text);

/** Whether `undo_last_change` says that this server has changed nothing that it could take back. */
export function readsNothingToUndo(reply: Reply): boolean {
  if (reply.tool !== "undo_last_change") refuse(`${reply.tool} as an undo`, reply.text);
  return !reply.isError && /^There is nothing to undo in "/.test(reply.text);
}

const OMITTED = "SQL exports leave out these default values, .*? A text needs single quotes: (.*)";
function readOmitted(parts: string[]): Names {
  const list = parts.map((part) => new RegExp(`^${OMITTED}$`).exec(part)?.[1]).find((found) => found !== undefined);
  return list === undefined ? NO_NAMES : readNames(list);
}

/** What `edit_schema` and `undo_last_change` say that they changed. */
export interface Changes {
  added: Names;
  changed: Names;
  deleted: Names;
  /** It says that nothing but places changed. */
  isOnlyPlaces: boolean;
  /** Relations that went with a deleted table or column, with ends such as `orders.user_id`. */
  lostRelations: EndsList;
  /** Columns whose default no SQL export will have, such as `orders.status (active)`. */
  withoutDefault: Names;
}

export function readChanges(reply: Reply): Changes {
  expectSuccess(reply, "edit_schema", "undo_last_change");
  if (readClaim(reply) !== "saved") refuse("changes that were not saved", reply.text);
  const parts = partsOf(reply.text);
  const at = parts.findIndex((part) => /^(?:Saved\.|Taken back\. .*)(?:\n|$)/.test(part));
  // A note is one line, and the list of them is one part.
  const notes = at > 0 ? readNames(parts.slice(0, at).join("\n"), "\n") : NO_NAMES;
  const items = notes.names.map((line) => readEnds(/^The relation (.*) went with the (?:table|column) ".*"\.$/.exec(line)?.[1] ?? refuse("a note", line)));
  const changes: Changes = { added: NO_NAMES, changed: NO_NAMES, deleted: NO_NAMES, isOnlyPlaces: false, lostRelations: { items, more: notes.more }, withoutDefault: readOmitted(parts) };
  for (const line of parts[at].split("\n").slice(1)) {
    const [, label, list] = /^(New|Changed|Deleted) tables: (.*)$/.exec(line) ?? [];
    if (label) {
      const kind = ({ New: "added", Changed: "changed", Deleted: "deleted" } as const)[label as "New"];
      if (changes[kind] !== NO_NAMES) refuse("a list that comes twice", reply.text);
      changes[kind] = readNames(list);
    }
    else if (line === "Only the places of tables changed.") changes.isOnlyPlaces = true;
    else refuse("a change", line);
  }
  return changes;
}

/** What `create_project` says that it made. */
export interface Creation {
  tables: number;
  relations: number;
  skipped: number;
  warnings: Names;
}

export function readCreation(reply: Reply): Creation {
  expectSuccess(reply, "create_project");
  const [, tables = 0, relations = 0] = /^Created ".*" with (\d+) tables? and (\d+) relations?\./.exec(reply.text) ?? [];
  if (!tables && !/^Created the empty project "/.test(reply.text)) refuse("what was created", reply.text);
  return { tables: Number(tables), relations: Number(relations), skipped: countSkipped(reply.text), warnings: readWarnings(reply.text) };
}

const SKIPPED = "Parts of the SQL that were skipped or changed:";
/** How many parts of the SQL an answer says it skipped or changed. */
function countSkipped(text: string): number {
  const part = partsOf(text).find((candidate) => candidate.startsWith(SKIPPED));
  if (!part) return 0;
  const { names, more } = readNames(part, "\n");
  return names.length - 1 + more;
}
function readWarnings(text: string): Names {
  const lines = /^Warnings:\n((?:(?:- |and \d+ more).*(?:\n|$))+)/m.exec(text)?.[1].trimEnd();
  if (!lines) return NO_NAMES;
  const { names, more } = readNames(lines, "\n");
  return { names: names.map((line) => line.slice(2)), more };
}

/** What `import_sql` says that it changes, also in a preview. */
export interface ImportReport {
  isPreview: boolean;
  /** Whether it says that the SQL changes something. */
  isChange: boolean;
  added: Names;
  /** The tables that change, each with what changes in it, in the words of the answer. */
  changed: { name: string; text: string }[];
  deleted: Names;
  /** The foreign keys that change, with the names of tables and columns as in `orders.user_id`. */
  foreignKeys: { kind: "added" | "modified" | "removed"; child: string; parent: string; text: string }[];
  /** Relations that go with a deleted column or table. */
  lostRelations: { child: string; parent: string; text: string }[];
  /** Tables that the SQL does not mention, which stay. */
  notMentioned: Names;
  /** How many of the lines above were cut, because the answer would be too long. */
  more: number;
  /** How many parts of the SQL it says that it skipped or changed. */
  skipped: number;
  warnings: Names;
  /** The part of the answer that a preview and the import after it share, as it is. */
  body: string;
}

const readKey = (line: string) => {
  const [, child, parent] = /^(.*)->(.*?) {2}\S+:\S+(?: .*)?$/.exec(line) ?? refuse("a foreign key", line);
  return { child, parent, text: line };
};

/** The ends in an import report are in drawing order, also for a hand-drawn 1:N. */
export function readImportCardinality({ text }: ImportReport["lostRelations"][number]): Cardinality {
  const match = /  (1:N|N:1|1:1|N:M)(?: |$)/.exec(text);
  return match ? match[1] as Cardinality : refuse("the cardinality of an import", text);
}

export function readImport(reply: Reply): ImportReport {
  expectSuccess(reply, "import_sql");
  const claim = readClaim(reply);
  const [title] = partsOf(reply.text);
  const body = partsOf(reply.text).slice(1).filter((part) => !part.startsWith("Link: ")).join("\n\n");
  const report: ImportReport = {
    isPreview: title.startsWith("Preview."), isChange: claim === "saved" || title === "Preview. Nothing is saved.",
    added: NO_NAMES, changed: [], deleted: NO_NAMES, foreignKeys: [], lostRelations: [], notMentioned: NO_NAMES, more: 0,
    skipped: countSkipped(reply.text), warnings: readWarnings(reply.text), body,
  };
  let add: ((line: string) => void) | null = null;
  for (const line of body.split("\n")) {
    const names = /^(New tables|Deleted tables|Tables that the SQL does not mention, which stay as they are): (.*)$/.exec(line);
    if (names) report[names[1] === "New tables" ? "added" : names[1] === "Deleted tables" ? "deleted" : "notMentioned"] = readNames(names[2]);
    else if (line === "Changed tables:") add = (text) => { report.changed.push({ name: text.split(": ")[0], text }); };
    else if (line === "Foreign keys:") {
      add = (text) => {
        const [, kind, key] = /^(added|modified|removed): (.*)$/.exec(text) ?? refuse("a foreign key", text);
        report.foreignKeys.push({ kind: kind as "added", ...readKey(key) });
      };
    } else if (line === "Relations that go with deleted columns or tables:") add = (text) => { report.lostRelations.push(readKey(text)); };
    else if (line === "Warnings:" || line === SKIPPED) add = () => {};
    else if (line.startsWith("- ") && add) add(line.slice(2));
    else if (/^and \d+ more$/.test(line) && add) report.more += Number(line.split(" ")[1]);
    else if (line !== "") refuse("a line of an import", line);
  }
  return report;
}

export type LineKind = "blank" | "project" | "table" | "item" | "referrers" | "not shown" | "link" | "changes" | "other";
const LINE_KINDS: [LineKind, RegExp][] = [
  ["blank", /^$/], ["project", /^Project ".*": \d+ tables?, \d+ relations?$/], ["table", /^## /], ["item", /^- /], ["referrers", /^Referenced by /],
  ["not shown", /^Not shown, because this would be too long: /], ["link", /^Link: /], ["changes", /^(?:New|Changed|Deleted) tables: /],
];
/** What each line of any answer or error is, by how it starts. A line of another form is "other", and does not throw. Only real line ends count. */
export function readLines({ text }: Reply): { kind: LineKind; text: string }[] {
  return text.split("\n").map((line) => ({ kind: LINE_KINDS.find(([, pattern]) => pattern.test(line))?.[0] ?? "other", text: line }));
}

/** A column as `read_schema` shows it. */
export interface ShownColumn {
  name: string;
  type: string;
  /** Place in the primary key, from 1. */
  keyPlace?: number;
  isRequired: boolean;
  isUnique: boolean;
  isCounter: boolean;
  defaultValue?: string;
  /** A foreign key that is not drawn. */
  isLooseKey: boolean;
  references: { to: string; cardinality: "N:1" | "1:1" | "N:M"; onDelete?: string; onUpdate?: string; isSuggestion: boolean }[];
  comment?: string;
  text: string;
}
export interface ShownTable {
  name: string;
  comment?: string;
  domain: string;
  status?: string;
  columns: ShownColumn[];
  /** What refers to it: `child` names table and column, and `parent` the column of this table. */
  referrers: EndsList<Ends & { isSuggestion: boolean }>;
}
/** What `read_schema`, and `edit_schema` and `undo_last_change` after a change, show of the tables. */
export interface Description {
  /** Numbers of the whole project. Only `read_schema` gives them. */
  counts?: { tables: number; relations: number };
  tables: ShownTable[];
  /** Tables that it says it left out for their length. */
  notShown: Names;
  /** If the project is too large to show: its tables by domain. */
  overview?: { domain: string; count: number; tables: Names }[];
}

const ACTIONS = "(?:CASCADE|RESTRICT|NO ACTION|SET NULL|SET DEFAULT)";
const REFERENCE = `-> (?:.+?) \\((?:N:1|1:1|N:M)(?:, ON DELETE ${ACTIONS})?(?:, ON UPDATE ${ACTIONS})?(?:, suggestion, not confirmed)?\\)`;
const COLUMN_REST = new RegExp("^(?<type>.*?)(?<key> PK(?:\\((?<place>\\d+) of \\d+\\))?)?(?<required> NOT NULL)?(?<unique> UNIQUE)?(?<counter> AUTO_INCREMENT)?(?: DEFAULT (?<value>.*?))?" +
  `(?<loose> FK)?(?<references>(?: ${REFERENCE})*)(?: "(?<comment>.*)")?$`);

/** The longest of `names` that a line starts with. */
const startOf = (line: string, names: readonly string[]) => names.filter((name) => line.startsWith(`${name} `)).sort((a, b) => b.length - a.length)[0] as string | undefined;

function readColumn(line: string, names: readonly string[]): ShownColumn {
  const name = startOf(line, names) ?? /^"(?:[^"\\]|\\.)*"(?= )/.exec(line)?.[0] ?? line.split(" ")[0];
  const found = COLUMN_REST.exec(line.slice(name.length + 1))?.groups ?? refuse("a column", line);
  const references = [...found.references.matchAll(new RegExp(REFERENCE, "g"))].map(([text]) => {
    const [, to, details] = /^-> (.*) \((.*?)\)$/.exec(text)!;
    const action = (event: string) => new RegExp(`ON ${event} (${ACTIONS})`).exec(details)?.[1];
    return { to, cardinality: details.slice(0, 3) as "N:1", onDelete: action("DELETE"), onUpdate: action("UPDATE"), isSuggestion: details.endsWith("suggestion, not confirmed") };
  });
  return {
    name, type: found.type, keyPlace: found.key ? Number(found.place ?? 1) : undefined, isRequired: !!(found.required ?? found.key), isUnique: !!found.unique,
    isCounter: !!found.counter, defaultValue: found.value, isLooseKey: !!found.loose, references, comment: found.comment, text: line,
  };
}

/** What to send for a name as `read_schema` shows it. In quotes it is a JSON string, unless the quotes belong to one of `names`. */
export function inputOf(shown: string, names: readonly string[]): string {
  return !names.includes(shown) && /^"(?:[^"\\]|\\.)*"$/.test(shown) ? JSON.parse(shown) as string : shown;
}

export function readAlternatives(reply: Reply): string[] {
  const list = /^Several names look alike\. Use one of these exact names: (.+)$/.exec(reply.text);
  return list ? JSON.parse("[" + list[1] + "]") : [];
}

/**
 * `names` are the tables and columns that the guard knows, for names with a space or a quote in them, which do not show
 * where they end. The name of another column ends at its first space, and that of another table where a comment can start.
 */
export function readDescription(reply: Reply, names: readonly string[] = []): Description {
  expectSuccess(reply, "read_schema", "edit_schema", "undo_last_change", "create_project");
  const description: Description = { tables: [], notShown: NO_NAMES };
  const isRead = reply.tool === "read_schema";
  let table: ShownTable | undefined;
  for (const { kind, text } of readLines(reply)) {
    if (kind === "project") {
      const [, tables, relations] = /": (\d+) tables?, (\d+) relations?$/.exec(text)!;
      description.counts = { tables: Number(tables), relations: Number(relations) };
    } else if (kind === "table") {
      const known = startOf(text.slice(3), names) ?? "";
      const [, rest, comment, domain, status] = /^(.*?)(?: "(.*)")? \[(.*?)(?:, (new|existing|modified|deprecated))?\]$/s.exec(text.slice(3 + known.length)) ?? refuse("the head of a table", text);
      const name = known + rest;
      description.tables.push(table = { name, comment, domain, status, columns: [], referrers: { items: [], more: 0 } });
    } else if (kind === "item" && table) table.columns.push(readColumn(text.slice(2), names));
    else if (kind === "referrers" && table) {
      const { names: items, more } = readNames(text.slice("Referenced by ".length), /, (?!not confirmed\))/);
      const suggestion = " (suggestion, not confirmed)";
      table.referrers = { items: items.map((item) => ({ ...readEnds(item.replace(suggestion, "")), isSuggestion: item.endsWith(suggestion) })), more };
    }
    else if (kind === "not shown") description.notShown = readNames(text.slice(text.indexOf(": ") + 2));
    else if (kind === "blank") table = undefined;
    else if (text.startsWith("The project is too large to show at once.")) description.overview = [];
    else if (description.overview && kind !== "link") {
      const [, domain, count, list] = /^(.*) \((\d+)\): (.*)$/.exec(text) ?? refuse("a domain", text);
      description.overview.push({ domain, count: Number(count), tables: readNames(list) });
    } else if (isRead && kind !== "link" && text !== "The project has no tables yet.") refuse("a line of read_schema", text);
  }
  return description;
}

/** The link in an answer or error. `search` is the part of the address that the app reads the view from. */
export interface Link { url: string; origin: string; search: string; project: string | null; table: string | null }
export function readLink({ text }: Reply): Link {
  const url = /(?:^Link: |export it in the app: )(\S+)$/m.exec(text)?.[1] ?? refuse("an answer without a link", text);
  const { origin, search, searchParams } = new URL(url);
  return { url, origin, search, project: searchParams.get("project"), table: searchParams.get("focus") };
}

/** Which table the app selects when a person opens the link. */
export function selectedByLink(search: string, diagram: Diagram) {
  const view = parseSharedView(search);
  const { selection } = applySharedView(view, diagram, resolveDomains(diagram.entities));
  return { project: view.project, id: selection.type === "entity" ? selection.entityId : undefined };
}

/** The projects that `list_projects` names, in its order. */
export function readProjects(reply: Reply): { name: string; savedAt: string }[] {
  expectSuccess(reply, "list_projects");
  if (/^There are no projects yet\./.test(reply.text)) return [];
  return reply.text.split("\n").map((line) => {
    const [, name, savedAt] = /^- (.*) \(saved (.*?)\)$/.exec(line) ?? refuse("a project", line);
    return { name, savedAt };
  });
}

/** What `search_schema` found. */
export interface SearchResult {
  /** How many it says there are, of which `found` can be the first ones. */
  count: number;
  /** A column reads `orders.status varchar(20) …`, where `name` is up to the first space. */
  found: { kind: "table" | "column"; name: string; text: string }[];
}
export function readSearch(reply: Reply): SearchResult {
  expectSuccess(reply, "search_schema");
  const [title, ...lines] = reply.text.split("\n");
  if (/^Nothing contains "/.test(title) && title.endsWith('".')) return { count: 0, found: [] };
  const [, count, , shown = count] = /^(\d+) found(:|\. These are the first (\d+)\. .*:)$/.exec(title) ?? refuse("a search", reply.text);
  if (lines.length !== Number(shown)) refuse(`${shown} results in ${lines.length} lines`, reply.text);
  return {
    count: Number(count),
    found: lines.map((text) => {
      const table = /^(.*?)(?: ".*")? \(table, \d+ columns?\)$/.exec(text)?.[1];
      return table === undefined ? { kind: "column", name: text.split(" ")[0], text } : { kind: "table", name: table, text };
    }),
  };
}

/** What `export_schema` wrote, without what the answer says about it. */
export interface ExportResult {
  text: string;
  /** Relations that it says it left out, because only one of their tables was chosen, with ends such as `orders.user_id`. */
  cutRelations: EndsList;
  /** Columns whose default it says it left out, such as `orders.status (active)`. */
  withoutDefault: Names;
}
export function readExport(reply: Reply): ExportResult {
  expectSuccess(reply, "export_schema");
  const [all, cut, omitted] = new RegExp(`(?:\\n\\nLeft out, because only one of their two tables was chosen: (.*))?(?:\\n\\n${OMITTED})?$`).exec(reply.text)!;
  const { names, more } = cut ? readNames(cut) : NO_NAMES;
  return {
    text: reply.text.slice(0, reply.text.length - all.length),
    cutRelations: { items: names.map(readEnds), more }, withoutDefault: omitted ? readNames(omitted) : NO_NAMES,
  };
}

/** One way to join, as SQL from FROM on. Names are as PostgreSQL stores them, without quotes. */
export interface JoinBlock {
  /** Runs behind `SELECT 1` unless a condition is missing. */
  sql: string;
  /** The table to start at. `remark` is the name that the project knows it by, if another table has the same name. */
  start: { table: string; remark?: string };
  joins: { table: string; remark?: string; condition?: { left: [table: string, column: string]; right: [table: string, column: string] } }[];
  /** It says that a step has no condition, because an N:M relation has no join table. */
  hasMissingCondition: boolean;
  /** It says, in the block or for the whole answer, that nobody confirmed a relation that it uses. */
  saysSuggested: boolean;
}
export interface JoinAnswer {
  /** The first one is the answer, and the others are other ways. Empty if it says that no relations connect the tables. */
  blocks: JoinBlock[];
  /** It says that there are more ways than it shows. */
  isCut: boolean;
  /** Conditions that could stand in the place of another one. */
  alternatives: { condition: string; insteadOf: string }[];
}

const NAME = /"(?:[^"]|"")*"|[^\s."]+/.source;
/** PostgreSQL ignores the capitals of a name without quotes. */
const storedName = (text: string) => (text.startsWith('"') ? text.slice(1, -1).replaceAll('""', '"') : text.toLowerCase());
const JOIN_LINE = new RegExp(`^JOIN (${NAME})(?: ON (${NAME})\\.(${NAME}) = (${NAME})\\.(${NAME})(?: -- (.*))?| -- no condition: N:M needs a join table, and the project has none for it(?: \\((.*)\\))?)$`);

/** The two columns of a condition offered in place of another one. */
export function readJoinCondition(text: string): NonNullable<JoinBlock["joins"][number]["condition"]> {
  const [, a, b, c, d] = new RegExp(`^(${NAME})\\.(${NAME}) = (${NAME})\\.(${NAME})$`).exec(text) ?? refuse("a join condition", text);
  return { left: [storedName(a), storedName(b)], right: [storedName(c), storedName(d)] };
}

function readJoinBlock(sql: string, saysAll: boolean): JoinBlock {
  const [first, ...lines] = sql.split("\n");
  const [, table, remark] = new RegExp(`^FROM (${NAME})(?: -- (.*))?$`).exec(first) ?? refuse("the start of a join", first);
  const isNote = (line: string) => /^-- Uses suggested relations that nobody confirmed/.test(line);
  const joins = lines.filter((line) => !isNote(line)).map((line) => {
    const [, name, a, b, c, d, joinRemark, missingRemark] = JOIN_LINE.exec(line) ?? refuse("a join", line);
    if (a === undefined) return { table: storedName(name), remark: missingRemark };
    const [left, right] = [[a, b], [c, d]].map((pair) => pair.map(storedName) as [string, string]);
    return { table: storedName(name), remark: joinRemark, condition: { left, right } };
  });
  return { sql, start: { table: storedName(table), remark }, joins, hasMissingCondition: joins.some(({ condition }) => !condition), saysSuggested: saysAll || lines.some(isNote) };
}

export function readJoin(reply: Reply): JoinAnswer {
  expectSuccess(reply, "find_join_path");
  if (/^No relations connect .* and .*\.$/.test(reply.text)) return { blocks: [], isCut: false, alternatives: [] };
  const parts = partsOf(reply.text);
  const saysAll = parts.some((part) => /^This uses relations that the app suggested and nobody confirmed/.test(part));
  const answer: JoinAnswer = { blocks: [], isCut: false, alternatives: [] };
  for (const part of parts) {
    if (part.startsWith("FROM ")) answer.blocks.push(readJoinBlock(part, saysAll));
    else if (/^There are more than \d+ other ways/.test(part)) answer.isCut = true;
    else if (part.startsWith("Some of these tables are connected in more than one way.")) {
      answer.alternatives = part.split("\n").slice(1).map((line) => {
        const [, condition, insteadOf] = /^- (.*) instead of (.*)$/.exec(line) ?? refuse("another condition", line);
        return { condition, insteadOf };
      });
    } else if (!/^(?:Other ways |Some names are in quotes for PostgreSQL\.|This uses relations that the app suggested)/.test(part)) refuse("a part of a join", part);
  }
  if (answer.blocks.length === 0) refuse("a join without SQL", reply.text);
  return answer;
}

// ---- The program that people register in their AI app ----

const PROGRAM = fileURLToPath(new URL("../../mcp/src/index.ts", import.meta.url));
const ARGUMENTS = ["--import", pathToFileURL(fromMcp.resolve("tsx")).href];
const environment = (settings: Record<string, string>): Record<string, string> => ({ PATH: process.env.PATH!, ...settings });

/** Long enough for a slow computer. A program that takes longer is ended, so that none stays behind. */
const PROGRAM_MS = 30_000;

/** Runs the MCP server with these settings and without an AI app. It ends when it reads the end of its input. */
export async function runMcpProgram(settings: Record<string, string>, { program = PROGRAM, patience = PROGRAM_MS } = {}): Promise<{ output: string; errors: string; exitCode: number | null }> {
  const child = spawn(process.execPath, [...ARGUMENTS, program], { env: environment(settings), stdio: ["pipe", "pipe", "pipe"], timeout: patience, killSignal: "SIGKILL" });
  const texts = { output: "", errors: "" };
  child.stdout.on("data", (data: Buffer) => { texts.output += String(data); });
  child.stderr.on("data", (data: Buffer) => { texts.errors += String(data); });
  child.stdin.on("error", () => {});
  child.stdin.end();
  const exitCode = await new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  if (exitCode === null) throw new Error(`The MCP server did not end within ${patience} ms after the end of its input`);
  return { ...texts, exitCode };
}

/** Starts the MCP server in a process of its own, as an AI app does. The ERD Studio server needs a port. */
export async function startMcpProgram(
  erd: ErdServer, settings: Record<string, string> = {}, { program = PROGRAM, patience = PROGRAM_MS } = {},
): Promise<{ ai: AI; /** All that it has printed for people so far. */ errors(): string }> {
  const env = environment({ APP_BASE_URL: erd.origin, EDIT_PASSWORD: PASSWORDS.editor, ...settings });
  const transport = new StdioClientTransport({ command: process.execPath, args: [...ARGUMENTS, program], stderr: "pipe", env });
  let errors = "";
  transport.stderr!.on("data", (data: Buffer) => { errors += String(data); });
  const client = new Client({ name: "guard", version: "1.0.0" });
  const connected = client.connect(transport, { timeout: patience });
  const { pid } = transport;
  try {
    await connected;
  } catch (error) {
    await transport.close();
    // The client gives a program some seconds to end by itself. This one had its time.
    try { if (pid) process.kill(pid, "SIGKILL"); } catch { /* It has ended. */ }
    // What the program has printed can hold a secret, so it is not in here.
    throw new Error(`The MCP server does not answer over its standard output: ${(error as Error).name}`);
  }
  const own = createCaller();
  own.secrets.add(env.EDIT_PASSWORD);
  return { ai: erd.keep(new AI(client, own)), errors: () => errors };
}
