import type { ERDSchema } from "../model/types";
import { importFromJSON } from "./index";

/**
 * Browser-local backup of changes that have not reached the server yet.
 *
 * Every page session writes to a record of its own, so work done while an older
 * draft is still waiting for an answer is backed up too, and two tabs do not
 * overwrite each other. A record is written while there are unsaved changes and
 * removed once a server save succeeds, so a saved schema does not linger in the
 * browser.
 *
 * Records are in IndexedDB, which has room for large schemas. The last write of
 * a page that is going away is the exception, see `saveDraftOnLeave`.
 */

const DB_NAME = "erd-studio";
const DB_VERSION = 1;
const STORE = "drafts";
const PARTING_PREFIX = "erd-studio:parting-draft:";
/** Drafts that are kept at most, and as many that cannot be opened. Beyond that the oldest go. */
const MAX_DRAFTS = 10;

export interface BrowserDraft {
  /** Identifies the record in browser storage. */
  key: string;
  schema: ERDSchema;
  /** ISO timestamp of the last write. */
  savedAt: string;
  /** True when the draft was based on a project opened from or saved to the server. */
  fromServerProject: boolean;
}

interface StoredDraft {
  format: 1;
  schemaJSON: string;
  savedAt: string;
  fromServerProject: boolean;
}

type Factory = Pick<IDBFactory, "open">;

let factoryOverride: Factory | null | undefined;

/** Test hook: inject an IndexedDB factory (or null to simulate unavailability). */
export function setDraftStorageFactory(factory: Factory | null | undefined): void {
  factoryOverride = factory;
  dbPromise = null;
}

function getFactory(): Factory | null {
  if (factoryOverride !== undefined) return factoryOverride;
  try {
    return typeof indexedDB === "undefined" ? null : indexedDB;
  } catch {
    // Some sandboxed/privacy contexts throw on access.
    return null;
  }
}

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openDB(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise;
  const factory = getFactory();
  if (!factory) return Promise.resolve(null);
  dbPromise = new Promise<IDBDatabase | null>((resolve) => {
    let request: IDBOpenDBRequest;
    try {
      request = factory.open(DB_NAME, DB_VERSION);
    } catch {
      resolve(null);
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    request.onsuccess = () => {
      const db = request.result;
      // Let other tabs upgrade later versions without blocking.
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      // Reset cached connection if the browser closes IndexedDB (e.g. site-data eviction).
      db.onclose = () => {
        dbPromise = null;
      };
      resolve(db);
    };
    request.onerror = () => resolve(null);
    request.onblocked = () => resolve(null);
  });
  // A failed open should not be cached forever.
  void dbPromise.then((db) => {
    if (!db) dbPromise = null;
  });
  return dbPromise;
}

/** Runs `body` in one transaction. The function it returns reads the results once that is complete. */
function run<T>(
  mode: IDBTransactionMode,
  body: (store: IDBObjectStore) => () => T,
): Promise<{ ok: true; value: T } | { ok: false }> {
  return openDB().then((db) => {
    if (!db) return { ok: false as const };
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE, mode);
        const read = body(tx.objectStore(STORE));
        // Without this the browser waits for the requests to report back, which
        // never happens in a page that is being left.
        if (mode === "readwrite") tx.commit?.();
        tx.oncomplete = () => resolve({ ok: true, value: read() });
        tx.onerror = () => resolve({ ok: false });
        tx.onabort = () => resolve({ ok: false });
      } catch {
        resolve({ ok: false });
      }
    });
  });
}

/** Whether IndexedDB can be opened in this browser context. */
export async function isBrowserDraftStorageAvailable(): Promise<boolean> {
  return (await openDB()) !== null;
}

/** A new record key for this page session. `randomUUID` is missing on plain http, so it is not used. */
export function createDraftKey(): string {
  return `draft-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

interface SaveOptions {
  fromServerProject: boolean;
  now?: Date;
}

function createRecord(schema: ERDSchema, { fromServerProject, now = new Date() }: SaveOptions): StoredDraft {
  return { format: 1, schemaJSON: JSON.stringify(schema), savedAt: now.toISOString(), fromServerProject };
}

async function putRecord(key: string, record: StoredDraft): Promise<boolean> {
  const result = await run("readwrite", (store) => {
    store.put(record, key);
    return () => undefined;
  });
  return result.ok;
}

/** Write a draft record. Resolves false when browser storage is unavailable. */
export function saveBrowserDraft(key: string, schema: ERDSchema, options: SaveOptions): Promise<boolean> {
  return putRecord(key, createRecord(schema, options));
}

/**
 * Write a draft while the page is going away. Browsers abort transactions that
 * are not finished by then, and on a busy machine many are not. localStorage is
 * synchronous, so it holds the draft until the next visit moves it over.
 * Returns false when it does not fit there.
 */
export function saveDraftOnLeave(key: string, schema: ERDSchema, options: SaveOptions): boolean {
  try {
    window.localStorage.setItem(PARTING_PREFIX + key, JSON.stringify(createRecord(schema, options)));
    return true;
  } catch {
    return false;
  }
}

/** For a page that comes back after all. */
export function forgetDraftOnLeave(key: string): void {
  try {
    window.localStorage.removeItem(PARTING_PREFIX + key);
  } catch {
    // Then there was nothing to forget.
  }
}

/** Move what pages wrote on their way out to where the other drafts are. */
async function collectPartingDrafts(inUse?: ReadonlySet<string>): Promise<void> {
  let keys: string[];
  try {
    keys = Object.keys(window.localStorage).filter((name) => name.startsWith(PARTING_PREFIX))
      .map((name) => name.slice(PARTING_PREFIX.length)).filter((key) => !inUse?.has(key));
  } catch {
    return;
  }
  for (const key of keys) {
    let record: StoredDraft | null = null;
    try {
      record = JSON.parse(window.localStorage.getItem(PARTING_PREFIX + key) ?? "null") as StoredDraft | null;
    } catch {
      // Unreadable. Nothing can be done with it.
    }
    const stored = await loadBrowserDraft(key);
    // What cannot be opened is still kept, but it does not replace a draft that can.
    const isNews = hasContent(record) &&
      !(stored && (stored.savedAt >= record.savedAt || parseDraft(key, record) === null));
    if (!isNews || await putRecord(key, record!)) forgetDraftOnLeave(key);
  }
}

/** An empty canvas is not worth keeping, unless it is a saved project that was emptied. */
export function isBlankDraft({ schema, fromServerProject }: Pick<BrowserDraft, "schema" | "fromServerProject">): boolean {
  return schema.entities.length === 0 && !fromServerProject;
}

/** Whether a record holds somebody's work, even if this version cannot open it. */
function hasContent(value: unknown): value is StoredDraft {
  const stored = (value ?? {}) as Record<string, unknown>;
  return typeof stored.schemaJSON === "string" && stored.schemaJSON !== "" && typeof stored.savedAt === "string";
}

function parseDraft(key: string, value: unknown): BrowserDraft | null {
  if (!hasContent(value) || value.format !== 1) return null;
  const { schema, error } = importFromJSON(value.schemaJSON, { limitSize: false });
  return error ? null : { key, schema, savedAt: value.savedAt, fromServerProject: value.fromServerProject === true };
}

/** Read one draft. Resolves null when it is gone or unusable. */
export async function loadBrowserDraft(key: string): Promise<BrowserDraft | null> {
  const result = await run("readonly", (store) => {
    const request = store.get(key);
    return () => request.result as unknown;
  });
  return result.ok ? parseDraft(key, result.value) : null;
}

interface LoadOptions {
  /** Drafts that open tabs are writing to. They are not touched. */
  inUse?: ReadonlySet<string>;
  /** The draft to put before the newer ones. */
  first?: string | null;
}

/**
 * Read all drafts, newest first, using the same validation as JSON import except
 * for its size limits. Empty records are removed. One that cannot be opened is
 * left out but stays in the browser, because it is the only copy of that work and
 * another version of the app may read it.
 */
export async function loadBrowserDrafts({ inUse, first }: LoadOptions = {}): Promise<BrowserDraft[]> {
  await collectPartingDrafts(inUse);
  const result = await run("readonly", (store) => {
    const keys = store.getAllKeys();
    const values = store.getAll();
    return () => keys.result.map((key, index) => ({ key: String(key), value: values.result[index] as unknown }));
  });
  if (!result.ok) return [];

  const drafts: BrowserDraft[] = [];
  const unreadable: { key: string; savedAt: string }[] = [];
  const unusable: string[] = [];
  for (const { key, value } of result.value) {
    if (inUse?.has(key)) continue;
    const draft = parseDraft(key, value);
    if (draft && !isBlankDraft(draft)) drafts.push(draft);
    else if (!draft && hasContent(value)) unreadable.push({ key, savedAt: value.savedAt });
    else unusable.push(key);
  }
  drafts.sort((a, b) =>
    Number(b.key === first) - Number(a.key === first) || b.savedAt.localeCompare(a.savedAt));
  unreadable.sort((a, b) => b.savedAt.localeCompare(a.savedAt));
  unusable.push(...[...drafts.splice(MAX_DRAFTS), ...unreadable.splice(MAX_DRAFTS)].map(({ key }) => key));
  await Promise.all(unusable.map(deleteBrowserDraft));
  return drafts;
}

/** Remove a draft record. Resolves false when browser storage is unavailable. */
export async function deleteBrowserDraft(key: string): Promise<boolean> {
  const result = await run("readwrite", (store) => {
    store.delete(key);
    return () => undefined;
  });
  return result.ok;
}
