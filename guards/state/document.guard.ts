import { isDeepStrictEqual } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { IDBFactory } from "./world";
import { TIME_LIMIT } from "./explore";
import { Browser, Tab } from "./browser";
import { TEXTS } from "./actions";
import { damage, describeValue } from "./damage";
import { expectAtLeast } from "../lib/known";
import {
  createColumn, createEntity, exportToJSON, importFromJSON, importFromJSONFile, loadApp, readProxyConfig, startServer,
  type App, type Entity, type ERDSchema, type Relation, type Server,
} from "../product/state";

type Column = Entity["columns"][number];
const COLUMN: Required<Column> = {
  id: "c", name: "Id", unquotedName: "Id", type: "INT", nullable: false, isPrimaryKey: true, primaryKeyPosition: 1, isForeignKey: true,
  isUnique: true, isAutoIncrement: true, defaultValue: "1", comment: "note",
};
const ENTITY: Required<Entity> = {
  id: "e", name: "Users", unquotedName: "Users", comment: "note", headerColor: "#123abc", status: "modified", domain: "주문/결제",
  columns: [COLUMN], position: { x: 10.5, y: -20 }, width: 300, height: 200,
};
const RELATION: Required<Relation> = {
  id: "r", name: "Fk", unquotedName: "Fk", sourceEntityId: "e", sourceColumnId: "c", targetEntityId: "e", targetColumnId: "c",
  cardinality: "N:1", source: "manual", onDelete: "CASCADE", onUpdate: "SET NULL",
};
/** A document in which every field has a value. The types see to it that a new field is added here too. */
const WHOLE: ERDSchema = { version: 1, name: "Shop", entities: [ENTITY], relations: [RELATION], viewport: { x: 5, y: -6.5, zoom: 0.5 } };

/** Whether something at `x` can be drawn, moved by a pixel, and hit where it is drawn. */
function isUsable(x: number, { offset, zoom }: { offset: number; zoom: number }): boolean {
  const screen = x * zoom + offset;
  return Math.abs((screen - offset) / zoom - x) < 1 && x + 1 !== x && Math.abs(((400 - offset) / zoom) * zoom + offset - 400) < 1;
}

function findUnusable({ entities, viewport }: ERDSchema): string | null {
  const views = [{ x: 0, y: 0, zoom: 0.1 }, { x: 0, y: 0, zoom: 3 }, viewport];
  const fits = views.every(({ x, y, zoom }) => entities.every(({ position, width, height }) =>
    [position.x, position.x + width].every((side) => isUsable(side, { offset: x, zoom })) &&
    [position.y, position.y + height].every((side) => isUsable(side, { offset: y, zoom }))));
  return fits ? null : "opens with a place that cannot be drawn";
}

/** What is the same from a file and from the server. Cards are measured again when they are drawn, and a project has the name that the server keeps it under. */
const comparable = (schema: ERDSchema) => ({ ...schema, name: "stored", entities: schema.entities.map((entity) => ({ ...entity, width: 0, height: 0 })) });

/** The first field whose value is of another kind than in the whole document. */
function findOddField(value: unknown, whole: unknown, path = ""): string | null {
  if (Array.isArray(value) && Array.isArray(whole)) return value.map((item) => findOddField(item, whole[0], `${path}[]`)).find(Boolean) ?? null;
  if (Array.isArray(value) !== Array.isArray(whole) || value === null || typeof value !== typeof whole) return path;
  if (typeof value !== "object") return null;
  return Object.entries(value).filter(([, part]) => part !== undefined)
    .map(([key, part]) => findOddField(part, (whole as Record<string, unknown>)[key], `${path}.${key}`)).find(Boolean) ?? null;
}

/** The largest of the whole numbers that `isAccepted` takes. */
async function findLargest(high: number, step: number, isAccepted: (size: number) => boolean | Promise<boolean>): Promise<number> {
  let low = 0;
  while (high - low > step) {
    const middle = Math.floor((low + high) / 2);
    if (await isAccepted(middle)) low = middle;
    else high = middle;
  }
  return low;
}
const MEGABYTE = 1024 * 1024;
const createFile = (text: string) => ({ size: Buffer.byteLength(text), text: async () => text });

/** What nginx lets through to an address. The longest location that fits counts, or what is around it. */
function readBodyLimit(config: string, address: string): number {
  const open: { path: string; limit: number }[] = [{ path: "", limit: MEGABYTE }]; // nginx's own default
  let best = open[0];
  for (const [, location, start, limit, unit, end] of config.matchAll(/location\s+(?:[=^~*]+\s+)?(\S+)\s*\{|(\{)|client_max_body_size\s+(\d+)([km]?)|(\})/gi)) {
    if (location ?? start) open.push({ path: location ?? open.at(-1)!.path, limit: open.at(-1)!.limit });
    if (limit) open.at(-1)!.limit = Number(limit) * (unit ? unit.toLowerCase() === "m" ? MEGABYTE : 1024 : 1);
    if (!end) continue;
    const block = open.pop()!;
    if (address.startsWith(block.path) && block.path.length >= best.path.length) best = block;
  }
  return best.limit;
}

describe("Documents", () => {
  let server: Server;
  let app: App;
  let browser: Browser;
  const tab = new Tab();
  const cookies = new Map<string, string>();
  beforeAll(async () => {
    server = await startServer();
    server.addEditorSession(cookies);
    browser = new Browser(new IDBFactory(), (path, init) => server.serve(cookies, path, init));
    await load();
  });
  afterAll(() => server.stop());

  const load = () => browser.load(tab, "/", async () => { app = await loadApp(); });
  /** Puts a document on the server, past the API, and opens it in the app. */
  async function openStored(schema: unknown): Promise<{ told: string; schema: ERDSchema }> {
    server.write("stored", schema as ERDSchema);
    const told = await app.open("stored").catch(() => "an error that nobody expects");
    await tab.page!.settle();
    return { told, schema: app.state.schema };
  }

  it("come back from a file and from the server with everything that is in them", async () => {
    for (const text of TEXTS) {
      const label = text.trim().slice(0, 40).trim(); // How the editor takes a domain.
      const schema: ERDSchema = {
        ...WHOLE,
        entities: [{ ...ENTITY, name: text, unquotedName: text, comment: text, domain: label || "a", columns: [{ ...COLUMN, name: text, unquotedName: text, type: text, defaultValue: text, comment: text }] }],
        relations: [{ ...RELATION, name: text, unquotedName: text }],
      };
      expect(importFromJSON(exportToJSON(schema)), text).toEqual({ schema, error: null });
      const stored = await openStored(schema);
      expect(stored.told).toBe("done");
      expect(comparable(stored.schema)).toEqual(comparable(schema));
    }
  });

  it("open whole or not at all, whatever is in a field, and the reason is told", async () => {
    const findings = new Set<string>();
    const broken = importFromJSON("{").error;
    let count = 0;
    for (const { path, value, damaged } of damage(WHOLE)) {
      count++;
      const report = (problem: string) => findings.add(`${path} ${describeValue(value)}: ${problem}`);
      const { schema, error } = importFromJSON(JSON.stringify(damaged));
      if (error === null) {
        const odd = findOddField(schema, WHOLE);
        if (odd) report(`opens with an odd value in ${odd}`);
        const unusable = findUnusable(schema);
        if (unusable) report(unusable);
        if (JSON.stringify(importFromJSON(exportToJSON(schema)).schema) !== JSON.stringify(schema)) report("opens as something else the second time");
      } else if (error === broken) report("is refused as if the file were not JSON");

      const stored = await openStored(damaged);
      if (stored.told !== (error === null ? "done" : "failed")) report(`opening it from the server ends in: ${stored.told}`);
      else if (error === null && !isDeepStrictEqual(comparable(stored.schema), comparable(schema))) report("opens from the server as something else than from a file");
    }
    expectAtLeast(500, "damaged documents", count);
    expect([...findings]).toEqual([]);
  }, TIME_LIMIT);

  /** The limits of a file are for what comes from outside. Work that was stored before there were limits has to open. */
  it("that are stored open whatever their size", async () => {
    const bare = (tables: number, columns: number, relations: number): ERDSchema => {
      const list = Array.from({ length: columns }, (_, index) => ({ ...createColumn({ name: `c${index}`, type: "INT" }), id: `c${index}` }));
      const entities = Array.from({ length: tables }, (_, index) => ({ ...createEntity({ name: `t${index}`, columns: list }), id: `e${index}` }));
      return {
        ...WHOLE, entities,
        relations: Array.from({ length: relations }, (_, index) => ({ ...RELATION, id: `r${index}`, sourceEntityId: "e0", targetEntityId: "e1", sourceColumnId: "c0", targetColumnId: "c0" })),
      };
    };
    const shapes: Record<string, (size: number) => ERDSchema> = {
      "tables": (size) => bare(size, 1, 0), "columns in one table": (size) => bare(1, size, 0),
      "columns in all": (size) => bare(size / 100, 100, 0), "relations": (size) => bare(2, 1, size),
    };
    for (const [name, make] of Object.entries(shapes)) {
      let size = 500;
      while (size < 100_000 && !importFromJSON(JSON.stringify(make(size))).error) size *= 2;
      expect(size, `a file with any number of ${name} is taken`).toBeLessThan(100_000);
      const schema = make(size);
      const { told, schema: { entities, relations } } = await openStored(schema);
      expect(told, `${size} ${name}`).toBe("done");
      const sizes = [schema.entities.length, schema.entities[0].columns.length, schema.relations.length];
      expect([entities.length, entities[0].columns.length, relations.length], name).toEqual(sizes);

      // The same as a draft: somebody goes on working on it, and loads the page again.
      app.dispatch({ type: "MOVE_ENTITY", entityId: entities[0].id, position: { x: 1, y: 1 } });
      await tab.page!.pass(3_000);
      await browser.leave(tab);
      await load();
      const [draft] = app.offers;
      expect(draft && [draft.schema.entities.length, draft.schema.entities[0].columns.length, draft.schema.relations.length], `a draft with ${size} ${name}`).toEqual(sizes);
      app.discard(0);
      await tab.page!.settle();
    }
  });

  it("that the server takes get through the proxy, and into a file and back", async () => {
    const largestFile = await findLargest(200 * MEGABYTE, 1, async (size) => (await importFromJSONFile({ size, text: async () => exportToJSON(WHOLE) })).error === null);
    const largestProject = await findLargest(64 * MEGABYTE, MEGABYTE / 8, async (size) => {
      const body = JSON.stringify({ schema: { ...WHOLE, entities: [{ ...ENTITY, comment: "x".repeat(size) }] } });
      return (await server.serve(cookies, "/api/projects/Shop", { method: "PUT", body, headers: { "Content-Type": "application/json" } })).ok;
    });
    expect(largestProject).toBeGreaterThan(MEGABYTE);
    expect(readBodyLimit(readProxyConfig(), "/api/projects/Shop")).toBeGreaterThan(largestProject);
    expect(largestFile).toBeGreaterThan(largestProject);

    // The more fields, the more of a file are line breaks and names. Comments fill the rest, in letters of one to three bytes.
    for (const [tables, columns, letter] of [[2, 5, "x"], [80, 500, "x"], [2_000, 20, "é"], [2_000, 20, "가"]] as const) {
      const make = (comment: string): ERDSchema => ({
        ...WHOLE, relations: [],
        entities: Array.from({ length: tables }, (_, index) => ({ ...ENTITY, id: `e${index}`, columns: Array.from({ length: columns }, (_, place) => ({ ...COLUMN, id: `c${place}`, comment })) })),
      });
      const room = largestFile * 0.98 - Buffer.byteLength(JSON.stringify(make("")));
      const schema = make(letter.repeat(Math.floor(room / tables / columns / Buffer.byteLength(letter))));
      const { schema: opened, error } = await importFromJSONFile(createFile(exportToJSON(schema)));
      expect(error, `${tables} tables with ${columns} columns`).toBeNull();
      expect(opened.entities.at(-1)).toEqual(schema.entities.at(-1));
    }
  }, TIME_LIMIT);
});
