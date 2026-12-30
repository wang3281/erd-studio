import { vi } from "vitest";

/**
 * A browser, as far as the parts of the app without a picture can tell: tabs
 * that are opened, reloaded, left and closed, storage that they share, locks,
 * the address bar, a clock and a network. Nothing in here knows the app.
 *
 * One page runs at a time. `settle` waits until it has nothing left to do.
 */

const START = Date.UTC(2030, 0, 1);
const realTimers = { setImmediate: globalThis.setImmediate };
const { subtle } = globalThis.crypto;

class MemoryStorage {
  /** Set to make every write fail, as with a full disk or blocked site data. */
  isFull = false;
  [name: string]: unknown;
  getItem(name: string): string | null { return typeof this[name] === "string" ? this[name] : null; }
  setItem(name: string, value: string): void {
    if (this.isFull) throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
    this[name] = String(value);
  }
  removeItem(name: string): void { delete this[name]; }
}
const createStorage = () => {
  const storage = new MemoryStorage();
  Object.defineProperty(storage, "isFull", { enumerable: false, writable: true });
  return storage;
};

interface Lock { name: string; page: Page; release: () => void }

/** Web Locks, which the browser takes back from a page that is gone. */
class Locks {
  private held: Lock[] = [];
  private waiting: { name: string; page: Page; start: () => void }[] = [];

  constructor(private readonly currentPage: () => Page) {}

  async query() { return { held: this.held.map(({ name }) => ({ name, mode: "exclusive" })), pending: this.waiting.map(({ name }) => ({ name })) }; }

  request(name: string, ...rest: unknown[]): Promise<unknown> {
    const run = rest.at(-1) as (lock: { name: string }) => unknown;
    const { signal } = (rest.length > 1 ? rest[0] : {}) as { signal?: AbortSignal };
    const page = this.currentPage();
    return new Promise((resolve, reject) => {
      const start = () => {
        const lock: Lock = { name, page, release: () => this.release(lock) };
        this.held.push(lock);
        Promise.resolve(run({ name })).then(resolve, reject).finally(lock.release);
      };
      if (!this.held.some((lock) => lock.name === name)) return start();
      const entry = { name, page, start };
      this.waiting.push(entry);
      signal?.addEventListener("abort", () => {
        this.waiting = this.waiting.filter((other) => other !== entry);
        reject(signal.reason as Error);
      });
    });
  }

  private release(lock: Lock): void {
    this.held = this.held.filter((other) => other !== lock);
    const next = this.waiting.find(({ name }) => name === lock.name);
    this.waiting = this.waiting.filter((other) => other !== next);
    next?.start();
  }

  releaseAll(page: Page): void {
    this.waiting = this.waiting.filter((other) => other.page !== page);
    this.held.filter((lock) => lock.page === page).forEach((lock) => lock.release());
  }
}

type Answer = (forward: () => Promise<Response>) => Promise<Response>;
const LOST = () => new TypeError("Failed to fetch");
const page = (status: number): Answer => async () =>
  new Response(`<!doctype html><title>${status}</title>`, { status, headers: { "Content-Type": "text/html" } });

/** What can become of one request on its way to the server and back. `slow` is held back until the page is told to go on. */
export const TROUBLES = {
  "no connection": async () => { throw LOST(); },
  "answer lost": async (forward) => { await forward(); throw LOST(); },
  "gateway gives up, server goes on": async (forward) => { await forward(); return page(504)(forward); },
  "server down": page(502),
  "sign-in page of the network": page(200),
  "refused by a firewall": page(403),
  "too many requests": page(429),
  "slow": (forward) => forward(),
} satisfies Record<string, Answer>;
export type Trouble = keyof typeof TROUBLES;

/** What a proxy does with every answer. The first one does nothing. */
export const PROXIES: Record<string, Answer> = {
  "no proxy": (forward) => forward(),
  "a proxy that compresses": async (forward) => {
    const answer = await forward();
    const etag = answer.headers.get("ETag");
    if (etag && !etag.startsWith("W/")) answer.headers.set("ETag", `W/${etag}`);
    return answer;
  },
  "a proxy that drops ETags": async (forward) => {
    const answer = await forward();
    answer.headers.delete("ETag");
    return answer;
  },
};

interface Timer { id: number; due: number; run: () => void; period?: number }

/** One loaded page. Its code keeps running until the page is gone. */
export class Page {
  readonly window: EventTarget & { location: { search: string } };
  readonly document: EventTarget & { visibilityState: string };
  private timers: Timer[] = [];
  private transactions = new Set<IDBTransaction>();
  readonly databases = new Set<IDBDatabase>();
  /** For the next request, and gone after it. */
  trouble: Trouble | null = null;
  private held: (() => void)[] = [];
  running = 0;
  activity = 0;

  constructor(readonly browser: Browser, readonly tab: Tab, url: string) {
    const { pathname, search, origin, hash } = new URL(url, browser.origin);
    const location = { pathname, search, origin, hash };
    const context = { font: "", measureText: (text: string) => ({ width: text.length * 7 }) };
    this.document = Object.assign(new EventTarget(), {
      visibilityState: "visible", nodeType: 9, defaultView: null, activeElement: null, body: null,
      fonts: Object.assign(new Set(), { addEventListener() {} }),
      createElement: () => ({ getContext: () => context }),
    });
    this.window = Object.assign(new EventTarget(), {
      location, document: this.document, HTMLIFrameElement: class {},
      history: { state: null, replaceState: (_: unknown, __: string, next: string) => { location.search = new URL(next, browser.origin).search; } },
      setTimeout: (run: () => void, ms = 0) => this.addTimer(run, ms),
      setInterval: (run: () => void, ms: number) => this.addTimer(run, ms, ms),
      clearTimeout: (id: number) => this.removeTimer(id),
      clearInterval: (id: number) => this.removeTimer(id),
    });
    Object.assign(this.document, { defaultView: this.window });
    const isBlocked = browser.kind === "a browser that blocks storage";
    Object.defineProperty(this.window, "localStorage", { get: () => isBlocked ? refuse() : browser.localStorage });
    Object.defineProperty(this.window, "sessionStorage", { get: () => isBlocked ? refuse() : tab.sessionStorage });
  }

  private addTimer(run: () => void, ms: number, period?: number): number {
    const id = ++this.browser.lastTimer;
    this.timers.push({ id, due: this.browser.now + ms, run, period });
    return id;
  }
  private removeTimer(id: number): void { this.timers = this.timers.filter((timer) => timer.id !== id); }

  /** Runs what is due until then, in order. */
  async pass(ms: number): Promise<void> {
    await this.settle();
    const end = this.browser.now + ms;
    for (;;) {
      const next = this.timers.filter(({ due }) => due <= end).sort((a, b) => a.due - b.due || a.id - b.id)[0];
      if (!next) break;
      if (next.period) next.due += next.period;
      else this.removeTimer(next.id);
      this.browser.setClock(Math.max(next.due, this.browser.now));
      next.run();
      await this.settle();
    }
    this.browser.setClock(end);
    await this.settle();
  }

  async fetch(input: string, init: RequestInit = {}): Promise<Response> {
    const trouble = this.trouble;
    this.trouble = null;
    this.running++;
    try {
      const forward = () => this.browser.proxy(() => this.browser.serve(input, init));
      const answer = await TROUBLES[trouble ?? "slow"](forward);
      if (trouble !== "slow") return answer;
      this.running--;
      await new Promise<void>((resolve) => this.held.push(resolve));
      this.running++;
      return answer;
    } finally {
      this.running--;
      this.activity++;
    }
  }

  /** Work that the browser does beside the page. */
  async track<T>(work: Promise<T>): Promise<T> {
    this.running++;
    try {
      return await work;
    } finally {
      this.running--;
      this.activity++;
    }
  }

  get isWaiting(): boolean { return this.held.length > 0; }

  /** Lets the slow answers arrive. */
  async receive(): Promise<void> {
    this.held.splice(0).forEach((release) => release());
    await this.settle();
  }

  openDatabase(name: string, version?: number): IDBOpenDBRequest {
    const request = this.browser.indexedDB.open(name, version);
    request.addEventListener("success", () => {
      const database = request.result;
      this.databases.add(database);
      const begin = database.transaction.bind(database);
      database.transaction = (...args: Parameters<IDBDatabase["transaction"]>) => {
        const transaction = begin(...args);
        const getStore = transaction.objectStore.bind(transaction);
        transaction.objectStore = (name) => { // On a full disk, things can still be read and deleted.
          const store = getStore(name);
          if (this.browser.isDiskFull) store.put = store.add = () => { throw new DOMException("The quota has been exceeded.", "QuotaExceededError"); };
          return store;
        };
        this.transactions.add(transaction);
        const done = () => { this.transactions.delete(transaction); this.activity++; };
        transaction.addEventListener("complete", done);
        transaction.addEventListener("abort", done);
        return transaction;
      };
    });
    return request;
  }

  /** Waits until nothing moves any more, apart from timers and answers that are held back. */
  async settle(): Promise<void> {
    for (let quiet = 0, last = -1; quiet < 6; quiet++) {
      await new Promise((resolve) => realTimers.setImmediate(resolve));
      if (this.running > 0 || this.transactions.size > 0 || this.activity !== last) quiet = 0;
      last = this.activity;
    }
  }

  /** The page stops here and now. A transaction that was not told to finish is rolled back. */
  kill(): void {
    this.timers = [];
    this.held = [];
    for (const transaction of this.transactions) {
      Object.assign(transaction, { oncomplete: null, onerror: null, onabort: null });
      try { transaction.abort(); } catch { /* It is being committed. */ }
    }
    this.databases.forEach((database) => database.close());
    this.browser.locks.releaseAll(this);
  }
}

/** What a browser may not have: some of it on a page without HTTPS, or all storage where a person has blocked it. */
export type Kind = "a browser with everything" | "a page without HTTPS" | "a browser that blocks storage";
const refuse = () => { throw new DOMException("The operation is insecure.", "SecurityError"); };

export interface StoredRecord { database: string; version: number; store: string; key: IDBValidKey; value: unknown }
const finish = <T>(request: IDBRequest<T>): Promise<T> => new Promise((resolve, reject) => {
  request.addEventListener("success", () => resolve(request.result));
  request.addEventListener("error", () => reject(new Error(String(request.error))));
});

export class Tab {
  readonly sessionStorage = createStorage();
  page: Page | null = null;
  /** Pages that the back button would bring back as they were left. */
  cached: Page | null = null;
}

export class Browser {
  readonly origin = "https://erd.example";
  readonly localStorage = createStorage();
  readonly locks = new Locks(() => this.current!);
  current: Page | null = null;
  now = START;
  lastTimer = 0;
  isDiskFull = false;
  proxy: Answer = PROXIES["no proxy"];

  constructor(
    readonly indexedDB: IDBFactory,
    readonly serve: (path: string, init: RequestInit) => Promise<Response>,
    readonly kind: Kind = "a browser with everything",
  ) {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: START });
    const own = {
      window: () => this.current?.window,
      document: () => this.current?.document,
      localStorage: () => (this.current!.window as unknown as Window).localStorage,
      navigator: () => ({ locks: kind === "a page without HTTPS" ? undefined : this.locks }),
      indexedDB: () => ({ open: kind === "a browser that blocks storage" ? refuse : (name: string, version?: number) => this.current!.openDatabase(name, version) }),
      crypto: () => ({ subtle: kind === "a page without HTTPS" ? undefined : { digest: (...args: Parameters<SubtleCrypto["digest"]>) => this.current!.track(subtle.digest(...args)) } }),
      fetch: () => (input: string, init?: RequestInit) => this.current!.fetch(input, init),
    };
    for (const [name, get] of Object.entries(own)) Object.defineProperty(globalThis, name, { configurable: true, get });
  }

  /** Everything in the databases of the site, however the app has arranged it. */
  async readRecords(): Promise<StoredRecord[]> {
    const records: StoredRecord[] = [];
    for (const { name = "", version } of await this.indexedDB.databases()) {
      const database = await finish(this.indexedDB.open(name, version));
      for (const store of database.objectStoreNames) {
        const content = database.transaction(store).objectStore(store);
        const [keys, values] = await Promise.all([finish(content.getAllKeys()), finish(content.getAll())]);
        records.push(...keys.map((key, index) => ({ database: name, version: version!, store, key, value: values[index] as unknown })));
      }
      database.close();
    }
    return records;
  }

  /** Puts records where another visit left them. */
  async writeRecords(records: StoredRecord[]): Promise<void> {
    for (const { database: name, version, store, key, value } of records) {
      const request = this.indexedDB.open(name, version);
      request.addEventListener("upgradeneeded", () => request.result.createObjectStore(store));
      const database = await finish(request);
      await finish(database.transaction(store, "readwrite").objectStore(store).put(value, key));
      database.close();
    }
  }

  setClock(now: number): void {
    this.now = now;
    vi.setSystemTime(now);
  }

  /** Loads the app in a tab. `start` runs its code. */
  async load(tab: Tab, url: string, start: (page: Page) => Promise<void>): Promise<Page> {
    this.setClock(this.now + 10);
    const page = new Page(this, tab, url);
    tab.page = page;
    this.current = page;
    await start(page);
    await page.settle();
    if (vi.getTimerCount() > 0) { // The app gives up waiting for a page that does not answer.
      await vi.advanceTimersByTimeAsync(5_000);
      this.setClock(this.now + 5_000);
      await page.settle();
    }
    return page;
  }

  /** What a page notices when it is left. It has no time for anything that is not done at once. */
  async leave(tab: Tab, { keep = false, crash = false } = {}): Promise<void> {
    const { page } = tab;
    if (!page) return;
    this.current = page;
    if (!crash) {
      page.window.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: keep }));
      page.document.visibilityState = "hidden";
      page.document.dispatchEvent(new Event("visibilitychange"));
    }
    if (keep) {
      await page.settle();
      tab.cached = page;
    } else page.kill();
    tab.page = null;
    await new Promise((resolve) => realTimers.setImmediate(resolve));
  }

  /** The back button, to a page that was kept as it was. */
  async goBack(tab: Tab): Promise<void> {
    if (!tab.cached) return;
    await this.leave(tab);
    [tab.page, tab.cached] = [tab.cached, null];
    this.current = tab.page;
    tab.page.document.visibilityState = "visible";
    tab.page.window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    await tab.page.settle();
  }
}
