/**
 * Only the files of this folder know how ERD Studio is built. If a function
 * moves or changes its form, change it here. The guards stay as they are.
 */
import { createColumn, createEntity, createRelation } from "../../client/src/core/model/factory";
import { serializeSharedView } from "../../client/src/core/share/viewUrl";
import { importFromJSON } from "../../client/src/core/storage";

interface Answer { statusCode: number; headers: Record<string, unknown> }
interface Server {
  createServerApp(options: Record<string, unknown>): Promise<{
    app: {
      ready(): Promise<unknown>;
      close(): Promise<unknown>;
      hasRoute(route: { method: string; url: string }): boolean;
      inject(request: { method: string; url: string; headers: Record<string, string>; payload: unknown }): Promise<Answer>;
    };
    db: { close(): void };
  }>;
}

// The server is checked with its own settings of TypeScript, which are not the ones of the guards. So these are not static imports.
const source = (path: string): Promise<unknown> => import(/* @vite-ignore */ new URL(`../../server/src/${path}`, import.meta.url).href);
const { createServerApp } = (await source("index.ts")) as Server;
const { NAME_RE } = (await source("routes/projects.ts")) as { NAME_RE: RegExp };

/** The path and query of a link that hides these tables. */
export const linkThatHides = (tables: string[]) => `/?${serializeSharedView({ project: "shop", hide: tables })}`;

export const isProjectName = (name: string) => NAME_RE.test(name);

/** A project with this many tables, columns and relations, and a short comment on each column. */
export function makeProject(tables: number, columns: number, relations: number): string {
  const entities = Array.from({ length: tables }, (_, table) => createEntity({
    name: `customer_order_${table}`,
    columns: Array.from({ length: Math.ceil(columns / tables) }, (_, column) =>
      createColumn({ name: `delivery_address_${column}`, type: "VARCHAR(255)", isPrimaryKey: column === 0, defaultValue: "'unknown'", comment: "where the parcel goes" })),
  }));
  const links = Array.from({ length: relations }, (_, index) => {
    const [source, target] = [entities[index % tables]!, entities[(index + 1) % tables]!];
    return createRelation({
      sourceEntityId: source.id, sourceColumnId: source.columns[index % source.columns.length]!.id,
      targetEntityId: target.id, targetColumnId: target.columns[0]!.id, cardinality: "N:1", source: "ddl", name: `fk_customer_order_${index}`,
    });
  });
  return JSON.stringify({ version: 1, name: "shop", entities, relations: links, viewport: { x: 0, y: 0, zoom: 1 } });
}

/** Whether the app takes this project from a file. */
export const canImport = (json: string) => importFromJSON(json).error === null;

export interface Api {
  has(method: string, path: string): boolean;
  /** The status when an editor saves this project. */
  save(json: string): Promise<number>;
  /** The status for a request of an admin with a body of this many bytes. */
  send(method: string, path: string, bytes: number): Promise<number>;
  close(): Promise<void>;
}

/** The server with a database in memory. No request leaves the process. */
export async function startApi(): Promise<Api> {
  const { app, db } = await createServerApp({ dbPath: ":memory:", editPassword: "editor-password", adminPassword: "admin-password", litellmBaseUrl: "http://127.0.0.1:9", logger: false });
  await app.ready();
  const origin = { host: "erd.test", origin: "http://erd.test", "content-type": "application/json" };
  const login = await app.inject({ method: "POST", url: "/api/auth/login", headers: origin, payload: { password: "admin-password" } });
  const cookie = String(login.headers["set-cookie"]).split(";")[0]!;
  return {
    save: async (json) => (await app.inject({ method: "PUT", url: "/api/projects/shop", headers: { ...origin, cookie, "if-none-match": "*" }, payload: `{"schema":${json}}` })).statusCode,
    has: (method, path) => app.hasRoute({ method, url: path }),
    send: async (method, path, bytes) =>
      (await app.inject({ method, url: path, headers: { ...origin, cookie }, payload: `{"x":"${"x".repeat(bytes - 8)}"}` })).statusCode,
    close: async () => { await app.close(); db.close(); },
  };
}
