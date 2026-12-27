import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import {
  createDraftKey,
  deleteBrowserDraft,
  forgetDraftOnLeave,
  loadBrowserDraft as loadOne,
  loadBrowserDrafts,
  saveBrowserDraft as saveRecord,
  saveDraftOnLeave,
  setDraftStorageFactory,
} from "../draft";
import { createColumn, createEntity, createSchema } from "../../model/factory";
import type { ERDSchema } from "../../model/types";

function sampleSchema(): ERDSchema {
  const users = createEntity({ name: "users", position: { x: 40, y: 60 } });
  users.columns.push(createColumn({ name: "id", type: "bigint", isPrimaryKey: true }));
  return { ...createSchema({ name: "shop" }), entities: [users], viewport: { x: 10, y: 20, zoom: 0.5 } };
}

const KEY = "draft-1";
const saveBrowserDraft = (schema: ERDSchema, options: Parameters<typeof saveRecord>[2]) => saveRecord(KEY, schema, options);
const loadBrowserDraft = async () => (await loadBrowserDrafts())[0] ?? null;
const clearBrowserDraft = () => deleteBrowserDraft(KEY);

let factory: IDBFactory;

/** A connection past the module, to see and write what it would not. */
function openRaw(): Promise<IDBDatabase> {
  return new Promise((resolve) => {
    const request = factory.open("erd-studio", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("drafts");
    request.onsuccess = () => resolve(request.result);
  });
}

beforeEach(() => {
  factory = new IDBFactory();
  setDraftStorageFactory(factory);
});

afterEach(() => {
  setDraftStorageFactory(undefined);
});

describe("browser draft storage", () => {
  it("returns null when no draft exists", async () => {
    expect(await loadBrowserDraft()).toBeNull();
  });

  it("round-trips the schema, timestamp and origin", async () => {
    const schema = sampleSchema();
    const now = new Date("2026-11-01T13:00:00.000Z");
    expect(await saveBrowserDraft(schema, { fromServerProject: true, now })).toBe(true);

    const draft = await loadBrowserDraft();
    expect(draft).not.toBeNull();
    expect(draft!.savedAt).toBe("2026-11-01T13:00:00.000Z");
    expect(draft!.fromServerProject).toBe(true);
    expect(draft!.schema.name).toBe("shop");
    expect(draft!.schema.viewport).toEqual({ x: 10, y: 20, zoom: 0.5 });
    expect(draft!.schema.entities[0].columns[0].name).toBe("id");
  });

  it("keeps only the latest write", async () => {
    await saveBrowserDraft(sampleSchema(), { fromServerProject: false });
    await saveBrowserDraft({ ...sampleSchema(), name: "second" }, { fromServerProject: false });
    expect((await loadBrowserDraft())!.schema.name).toBe("second");
  });

  it("keeps sessions apart and offers the newest first", async () => {
    const at = (minute: number) => new Date(Date.UTC(2026, 10, 1, 13, minute));
    // `current` is the only record that versions before this one wrote.
    await saveRecord("current", { ...sampleSchema(), name: "old" }, { fromServerProject: false, now: at(1) });
    await saveRecord("b", { ...sampleSchema(), name: "newest" }, { fromServerProject: true, now: at(3) });
    await saveRecord("a", { ...sampleSchema(), name: "middle" }, { fromServerProject: false, now: at(2) });
    expect((await loadBrowserDrafts()).map(({ key, schema }) => [key, schema.name]))
      .toEqual([["b", "newest"], ["a", "middle"], ["current", "old"]]);

    await deleteBrowserDraft("b");
    expect((await loadBrowserDrafts()).map(({ key }) => key)).toEqual(["a", "current"]);
    expect(createDraftKey()).not.toBe(createDraftKey());
  });

  it("drops the oldest drafts when there are too many", async () => {
    for (let minute = 0; minute < 12; minute++) {
      await saveRecord(`k${minute}`, sampleSchema(), { fromServerProject: false, now: new Date(Date.UTC(2026, 10, 1, 13, minute)) });
    }
    expect((await loadBrowserDrafts()).map(({ key }) => key)[0]).toBe("k11");
    const left = (await loadBrowserDrafts()).map(({ key }) => key);
    expect(left).toHaveLength(10);
    expect(left).not.toContain("k1");
  });

  it("leaves the drafts of open tabs alone and puts the requested one first", async () => {
    const at = (minute: number) => new Date(Date.UTC(2026, 10, 1, 13, minute));
    for (let minute = 0; minute < 12; minute++) {
      await saveRecord(`k${minute}`, sampleSchema(), { fromServerProject: false, now: at(minute) });
    }
    const drafts = await loadBrowserDrafts({ inUse: new Set(["k0", "k11"]), first: "k5" });
    expect(drafts.map(({ key }) => key)).toEqual(["k5", "k10", "k9", "k8", "k7", "k6", "k4", "k3", "k2", "k1"]);
    expect((await loadOne("k0"))?.key).toBe("k0");
    expect((await loadOne("k11"))?.key).toBe("k11");
  });

  it("reads one draft as it is now", async () => {
    await saveRecord("a", sampleSchema(), { fromServerProject: true });
    await saveRecord("a", { ...sampleSchema(), name: "newer" }, { fromServerProject: true });
    expect((await loadOne("a"))?.schema.name).toBe("newer");
    expect(await loadOne("b")).toBeNull();
  });

  it("does not offer an empty canvas, unless it is a saved project that was emptied", async () => {
    const empty = { ...sampleSchema(), entities: [] };
    await saveRecord("blank", empty, { fromServerProject: false });
    await saveRecord("emptied", empty, { fromServerProject: true });
    expect((await loadBrowserDrafts()).map(({ key }) => key)).toEqual(["emptied"]);
    expect(await loadOne("blank")).toBeNull();
  });

  describe("on the way out of a page", () => {
    const at = (minute: number) => new Date(Date.UTC(2026, 10, 1, 13, minute));
    const named = (name: string) => ({ ...sampleSchema(), name });
    const options = { fromServerProject: false };
    let items: Record<string, string>;

    beforeEach(() => {
      items = {};
      const methods = {
        getItem: (name: string) => items[name] ?? null,
        setItem: (name: string, value: string) => {
          if (value.includes("huge")) throw new DOMException("full", "QuotaExceededError");
          items[name] = value;
        },
        removeItem: (name: string) => { delete items[name]; },
      };
      vi.stubGlobal("window", {
        localStorage: new Proxy(methods, { ownKeys: () => Object.keys(items), getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }) }),
      });
    });
    afterEach(() => vi.unstubAllGlobals());

    it("keeps the last edits until the next visit moves them to the other drafts", async () => {
      await saveRecord("a", named("before"), { ...options, now: at(1) });
      expect(saveDraftOnLeave("a", named("last"), { ...options, now: at(2) })).toBe(true);
      expect(saveDraftOnLeave("b", named("only here"), { ...options, now: at(3) })).toBe(true);
      expect((await loadBrowserDrafts()).map(({ key, schema }) => [key, schema.name])).toEqual([["b", "only here"], ["a", "last"]]);
      expect(items).toEqual({});
      expect((await loadOne("a"))?.schema.name).toBe("last");
    });

    it("does not bring back an older version, or touch what an open tab wrote", async () => {
      saveDraftOnLeave("a", named("older"), { ...options, now: at(1) });
      await saveRecord("a", named("newer"), { ...options, now: at(2) });
      saveDraftOnLeave("open", named("open"), { ...options, now: at(3) });
      expect((await loadBrowserDrafts({ inUse: new Set(["open"]) })).map(({ schema }) => schema.name)).toEqual(["newer"]);
      expect(Object.keys(items)).toHaveLength(1);
      forgetDraftOnLeave("open");
      expect(items).toEqual({});
    });

    it("says when a draft does not fit, and drops what cannot be read", async () => {
      expect(saveDraftOnLeave("a", named("huge"), options)).toBe(false);
      saveDraftOnLeave("b", named("fine"), options);
      items[Object.keys(items)[0]] = "{";
      expect(await loadBrowserDrafts()).toEqual([]);
      expect(items).toEqual({});
    });
  });

  it("keeps work from the last visit that it cannot open, but not over a draft that it can", async () => {
    const items: Record<string, string> = {};
    vi.stubGlobal("window", {
      localStorage: Object.defineProperties(items, {
        getItem: { value: (name: string) => items[name] ?? null },
        removeItem: { value: (name: string) => { delete items[name]; } },
      }),
    });
    const record = JSON.stringify({
      format: 1, schemaJSON: JSON.stringify({ ...sampleSchema(), version: 2 }), savedAt: "2027-01-01T00:00:00.000Z",
    });
    await saveRecord("a", sampleSchema(), { fromServerProject: false });
    items["erd-studio:parting-draft:a"] = record;
    items["erd-studio:parting-draft:b"] = record;

    expect((await loadBrowserDrafts()).map(({ key }) => key)).toEqual(["a"]);
    expect(Object.keys(items)).toEqual([]);
    const db = await openRaw();
    const stored = db.transaction("drafts").objectStore("drafts").get("b");
    await new Promise((resolve) => { stored.onsuccess = resolve; });
    expect(stored.result).toEqual(JSON.parse(record));
    db.close();
    vi.unstubAllGlobals();
  });

  it("clears the slot", async () => {
    await saveBrowserDraft(sampleSchema(), { fromServerProject: false });
    expect(await clearBrowserDraft()).toBe(true);
    expect(await loadBrowserDraft()).toBeNull();
  });

  it("survives a new connection, as after a page reload", async () => {
    await saveBrowserDraft(sampleSchema(), { fromServerProject: false });
    // Re-inject the same factory to drop the cached connection.
    setDraftStorageFactory(factory);
    expect((await loadBrowserDraft())!.schema.name).toBe("shop");
  });

  it("offers a draft whose view a link has moved out of range", async () => {
    const far = { x: -2_999_430, y: -2_999_430, zoom: 3 };
    await saveBrowserDraft({ ...sampleSchema(), viewport: far }, { fromServerProject: true });
    const draft = await loadBrowserDraft();
    expect(draft?.schema.entities.map(({ name }) => name)).toEqual(["users"]);
    expect(draft?.schema.viewport).toEqual({ x: 0, y: 0, zoom: 1 });
  });

  it("does not offer records that it cannot open, and keeps the newest ones that hold work", async () => {
    const newerVersion = (minute: number) => ({
      format: 1, schemaJSON: JSON.stringify({ ...sampleSchema(), version: 2 }), savedAt: `2026-11-01T13:${minute}:00.000Z`,
    });
    const db = await openRaw();
    const write = db.transaction("drafts", "readwrite").objectStore("drafts");
    write.put({ format: 1 }, "no content");
    write.put(null, "nothing");
    for (let minute = 10; minute < 22; minute++) write.put(newerVersion(minute), `k${minute}`);
    await new Promise((resolve) => { write.transaction.oncomplete = resolve; });

    expect(await loadBrowserDrafts()).toEqual([]);
    const keys = db.transaction("drafts").objectStore("drafts").getAllKeys();
    await new Promise((resolve) => { keys.onsuccess = resolve; });
    expect(keys.result).toEqual(["k12", "k13", "k14", "k15", "k16", "k17", "k18", "k19", "k20", "k21"]);
    db.close();
  });

  it("keeps a draft that is larger than what can be imported", async () => {
    const entities = Array.from({ length: 1_001 }, (_, i) => createEntity({ name: `t${i}` }));
    await saveBrowserDraft({ ...sampleSchema(), entities }, { fromServerProject: false });
    expect((await loadBrowserDraft())?.schema.entities).toHaveLength(1_001);
    expect((await loadBrowserDraft())?.schema.entities).toHaveLength(1_001);
  });

  it("degrades to a no-op when IndexedDB is unavailable", async () => {
    setDraftStorageFactory(null);
    expect(await saveBrowserDraft(sampleSchema(), { fromServerProject: false })).toBe(false);
    expect(await loadBrowserDraft()).toBeNull();
    expect(await clearBrowserDraft()).toBe(false);
  });

  it("degrades to a no-op when opening the database throws", async () => {
    setDraftStorageFactory({
      open: () => {
        throw new DOMException("blocked", "SecurityError");
      },
    });
    expect(await saveBrowserDraft(sampleSchema(), { fromServerProject: false })).toBe(false);
    expect(await loadBrowserDraft()).toBeNull();
  });

  it("CLI-GAP-04: resets failed open cache on request.onerror so subsequent opens retry cleanly", async () => {
    let openCalls = 0;
    const realFactory = new IDBFactory();
    setDraftStorageFactory({
      open: (name, version) => {
        openCalls += 1;
        if (openCalls === 1) {
          const req = {} as IDBOpenDBRequest;
          queueMicrotask(() => {
            req.onerror?.(new Event("error"));
          });
          return req;
        }
        return realFactory.open(name, version);
      },
    });

    expect(await saveBrowserDraft(sampleSchema(), { fromServerProject: false })).toBe(false);
    expect(openCalls).toBe(1);

    // Cached promise was cleared on failed open, so the second attempt opens the healthy DB
    expect(await saveBrowserDraft(sampleSchema(), { fromServerProject: true })).toBe(true);
    expect(openCalls).toBe(2);
    const loaded = await loadBrowserDraft();
    expect(loaded?.fromServerProject).toBe(true);
  });

  it("CLI-GAP-04: degrades cleanly without hanging on request.onblocked", async () => {
    let openCalls = 0;
    setDraftStorageFactory({
      open: () => {
        openCalls += 1;
        const req = {} as IDBOpenDBRequest;
        queueMicrotask(() => {
          req.onblocked?.(new Event("blocked") as IDBVersionChangeEvent);
        });
        return req;
      },
    });

    expect(await saveBrowserDraft(sampleSchema(), { fromServerProject: false })).toBe(false);
    expect(await loadBrowserDraft()).toBeNull();
    expect(openCalls).toBe(2);
  });

  it("CLI-GAP-04: resolves false cleanly on tx.onerror and tx.onabort (QuotaExceededError)", async () => {
    for (const eventKind of ["onerror", "onabort"] as const) {
      setDraftStorageFactory({
        open: () => {
          const fakeDb = {
            transaction: () => {
              const tx = {
                objectStore: () => ({
                  put: () => ({ result: undefined }) as IDBRequest,
                }),
                oncomplete: null as ((ev: Event) => void) | null,
                onerror: null as ((ev: Event) => void) | null,
                onabort: null as ((ev: Event) => void) | null,
                error: new DOMException("Quota exceeded", "QuotaExceededError"),
              };
              queueMicrotask(() => {
                tx[eventKind]?.(new Event(eventKind === "onerror" ? "error" : "abort"));
              });
              return tx as unknown as IDBTransaction;
            },
            close: () => {},
            onversionchange: null as ((ev: IDBVersionChangeEvent) => void) | null,
          } as unknown as IDBDatabase;
          const req = { result: fakeDb } as unknown as IDBOpenDBRequest;
          queueMicrotask(() => {
            req.onsuccess?.(new Event("success"));
          });
          return req;
        },
      });

      expect(await saveBrowserDraft(sampleSchema(), { fromServerProject: false })).toBe(false);
    }
  });

  it("CLI-GAP-04: closes DB and re-opens cleanly after db.onversionchange", async () => {
    let openCalls = 0;
    const closeSpy = vi.fn();
    let capturedDb: IDBDatabase | null = null;
    const realFactory = new IDBFactory();

    setDraftStorageFactory({
      open: (name, version) => {
        openCalls += 1;
        const req = realFactory.open(name, version);
        const callIndex = openCalls;
        req.addEventListener("success", () => {
          if (callIndex === 1) {
            capturedDb = req.result;
            const origClose = capturedDb.close.bind(capturedDb);
            capturedDb.close = () => {
              closeSpy();
              origClose();
            };
          }
        });
        return req;
      },
    });

    expect(await saveBrowserDraft(sampleSchema(), { fromServerProject: false })).toBe(true);
    expect(openCalls).toBe(1);
    expect(capturedDb).not.toBeNull();

    // Simulate another tab upgrading the database version
    capturedDb!.onversionchange?.(new Event("versionchange") as IDBVersionChangeEvent);
    expect(closeSpy).toHaveBeenCalledTimes(1);

    // Next write must open a fresh connection
    expect(await saveBrowserDraft({ ...sampleSchema(), name: "after-upgrade" }, { fromServerProject: true })).toBe(true);
    expect(openCalls).toBe(2);
    expect((await loadBrowserDraft())?.schema.name).toBe("after-upgrade");
  });

  it("CLI-GAP-04: resolves false cleanly when db.transaction() throws synchronously (InvalidStateError)", async () => {
    setDraftStorageFactory({
      open: () => {
        const fakeDb = {
          transaction: () => {
            throw new DOMException("The database connection is closing.", "InvalidStateError");
          },
          close: () => {},
          onversionchange: null,
        } as unknown as IDBDatabase;
        const req = { result: fakeDb } as unknown as IDBOpenDBRequest;
        queueMicrotask(() => {
          req.onsuccess?.(new Event("success"));
        });
        return req;
      },
    });

    expect(await saveBrowserDraft(sampleSchema(), { fromServerProject: false })).toBe(false);
    expect(await loadBrowserDraft()).toBeNull();
    expect(await clearBrowserDraft()).toBe(false);
  });

  it("resets cached DB connection and re-opens cleanly after unexpected db.onclose", async () => {
    let openCalls = 0;
    let capturedDb: IDBDatabase | null = null;
    const realFactory = new IDBFactory();

    setDraftStorageFactory({
      open: (name, version) => {
        openCalls += 1;
        const req = realFactory.open(name, version);
        const callIndex = openCalls;
        req.addEventListener("success", () => {
          if (callIndex === 1) {
            capturedDb = req.result;
          }
        });
        return req;
      },
    });

    expect(await saveBrowserDraft(sampleSchema(), { fromServerProject: false })).toBe(true);
    expect(openCalls).toBe(1);
    expect(capturedDb).not.toBeNull();

    // Simulate browser closing IndexedDB unexpectedly (e.g. site-data eviction)
    capturedDb!.onclose?.(new Event("close"));

    expect(await saveBrowserDraft({ ...sampleSchema(), name: "after-onclose" }, { fromServerProject: false })).toBe(true);
    expect(openCalls).toBe(2);
    expect((await loadBrowserDraft())?.schema.name).toBe("after-onclose");
  });
});
