/** Everything outside the server: the internet, and the folder and database on its disk. */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, expect } from "vitest";

export interface Outgoing { url: string; headers: Headers; text: string; signal: AbortSignal }

/** Every request that the server sends from now on, newest last. They go to `internet.answer`. */
export const internet = {
  requests: [] as Outgoing[],
  answer: (_request: Outgoing): Response | Promise<Response> => Response.error(),
};

/** How to end the bodies that are still on their way, for requests that are given up. */
const breakBody = new WeakMap<Response, (reason: unknown) => void>();

globalThis.fetch = async (input, init) => {
  // Refuses the same addresses and headers as fetch, in the same words.
  const request = new Request(input, init);
  // The signal of a request is only linked to this one as long as something else needs the request.
  const signal = init?.signal ?? request.signal;
  const outgoing = { url: request.url, headers: request.headers, text: await request.text(), signal };
  internet.requests.push(outgoing);
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    Promise.resolve().then(() => internet.answer(outgoing)).then((response) => {
      signal.addEventListener("abort", () => breakBody.get(response)?.(signal.reason), { once: true });
      resolve(response);
    }, reject);
  });
};

/** Bodies that nobody has read to the end or given up. Each of them keeps a connection open. */
export const openBodies = new Set<string>();

/** An answer from outside whose body may also stop or break in the middle, or never end. */
export function respond(name: string, status: number, headers: Record<string, string>, body: string, end: "ends" | "stops" | "breaks" | "never ends" = "ends"): Response {
  if ([204, 205, 304].includes(status)) return new Response(null, { status, headers });
  openBodies.add(name);
  let isOpen = true;
  const close = () => { isOpen = false; openBodies.delete(name); };
  const bytes = new TextEncoder().encode(body);
  let isSent = false;
  let stream: ReadableStreamDefaultController<Uint8Array>;
  const response = new Response(new ReadableStream<Uint8Array>({
    start(controller) { stream = controller; },
    async pull(controller) {
      // Without a pause, a body without an end would keep the whole process busy, which no real connection does.
      if (isSent && end === "never ends") await new Promise(setImmediate);
      if (!isSent || end === "never ends") {
        isSent = true;
        if (bytes.length > 0) return controller.enqueue(bytes);
      }
      if (end === "stops") return new Promise(() => {});
      close();
      if (end === "breaks") controller.error(new TypeError("terminated", { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) }));
      else controller.close();
    },
    cancel: close,
  }, { highWaterMark: 0 }), { status, headers });
  breakBody.set(response, (reason) => {
    if (!isOpen) return;
    close();
    stream.error(reason);
  });
  return response;
}

export const unreachable = (code: string) => { throw new TypeError("fetch failed", { cause: Object.assign(new Error(`connect ${code}`), { code }) }); };

/** A folder in memory if there is one. SQLite waits for the disk many times in each new database. */
const FOLDERS = existsSync("/dev/shm") ? "/dev/shm" : tmpdir();
const folders: string[] = [];
afterAll(() => { for (const folder of folders) rmSync(folder, { recursive: true, force: true }); });
export function newFolder(): string {
  folders.push(mkdtempSync(join(FOLDERS, "guards-server-")));
  return folders.at(-1)!;
}

/** What a database file holds, read by SQLite itself. The time of the last visit is left out. */
export function readTables(path: string): Record<string, string[]> {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    const names = database.prepare("select name from sqlite_master where type = 'table' order by name").all().map(({ name }) => String(name));
    return Object.fromEntries(names.map((name) => [name, database.prepare(`select * from "${name}"`).all()
      .map((row) => JSON.stringify({ ...row, last_seen_at: undefined })).sort()]));
  } finally {
    database.close();
  }
}

/** For laws that the server keeps today. The message shows the first faults and how many there are. */
export const expectNoFaults = (faults: Iterable<string>): void => {
  const all = [...new Set(faults)];
  expect(all, `${all.length} faults, such as\n${all.slice(0, 5).join("\n").slice(0, 1_000)}\n`).toEqual([]);
};
