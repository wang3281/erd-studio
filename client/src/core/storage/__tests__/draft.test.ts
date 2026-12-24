import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import {
  clearBrowserDraft,
  loadBrowserDraft,
  saveBrowserDraft,
  setDraftStorageFactory,
} from "../draft";
import { createColumn, createEntity, createSchema } from "../../model/factory";
import type { ERDSchema } from "../../model/types";

function sampleSchema(): ERDSchema {
  const users = createEntity({ name: "users", position: { x: 40, y: 60 } });
  users.columns.push(createColumn({ name: "id", type: "bigint", isPrimaryKey: true }));
  return { ...createSchema({ name: "shop" }), entities: [users], viewport: { x: 10, y: 20, zoom: 0.5 } };
}

let factory: IDBFactory;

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

  it("discards corrupt or invalid records instead of restoring them", async () => {
    await saveBrowserDraft(sampleSchema(), { fromServerProject: false });
    const db = await new Promise<IDBDatabase>((resolve) => {
      const req = factory.open("erd-studio", 1);
      req.onsuccess = () => resolve(req.result);
    });
    await new Promise<void>((resolve) => {
      const tx = db.transaction("drafts", "readwrite");
      tx.objectStore("drafts").put(
        { format: 1, schemaJSON: JSON.stringify({ version: 1, name: "", entities: "nope" }), savedAt: "x", fromServerProject: false },
        "current",
      );
      tx.oncomplete = () => resolve();
    });
    db.close();
    setDraftStorageFactory(factory);

    expect(await loadBrowserDraft()).toBeNull();
    // The invalid record was removed.
    setDraftStorageFactory(factory);
    expect(await loadBrowserDraft()).toBeNull();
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
