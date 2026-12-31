import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { askAIWithApp, describeSizeProblem, Page, readFromRepository, readProjectFile, startServer, VALID_BODIES, type Schema, type Server } from "../product/server";
import { expectNoFaults, internet, newFolder } from "./outside";
import { resetWork, work } from "./work";

// The app, the server and nginx each have limits of their own. These guards compare them with each other, not with numbers.

/** Tables with names and comments as people write them. */
const makeProject = (tables: number, columns: number, relations = 0): Schema => ({
  version: 1, name: "largest", viewport: { x: 0, y: 0, zoom: 1 },
  entities: Array.from({ length: tables }, (_, t) => ({
    id: `entity_${t}`, name: `customer_order_${t}`, comment: "One row for each order of a customer", position: { x: t, y: 0 }, width: 240, height: 300,
    columns: Array.from({ length: columns }, (_, c) => ({
      id: `column_${t}_${c}`, name: `delivery_address_${c}`, type: "varchar(255)", nullable: true, isPrimaryKey: c === 0, isForeignKey: false, comment: "Where the goods are sent to, if it is not the address of the customer",
    })),
  })),
  relations: Array.from({ length: relations }, (_, r) => ({
    id: `relation_${r}`, sourceEntityId: `entity_${r % tables}`, sourceColumnId: `column_${r % tables}_0`, targetEntityId: `entity_${(r + 1) % tables}`, targetColumnId: `column_${(r + 1) % tables}_0`, cardinality: "1:N", source: "manual",
  })),
});
/** The largest count that the app still takes. */
function findMost(make: (count: number) => Schema): number {
  let [taken, refused] = [1, 2];
  while (describeSizeProblem(make(refused)) === null) [taken, refused] = [refused, refused * 2];
  while (refused - taken > 1) {
    const middle = Math.floor((taken + refused) / 2);
    if (describeSizeProblem(make(middle)) === null) taken = middle; else refused = middle;
  }
  return taken;
}
const BYTES = { "": 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 };
/** The value that nginx uses for an address: the one of the longest location that fits, or of the block around it. */
function readNginx(directive: string, url: string): string | undefined {
  const blocks: { path: string; value?: string }[] = [{ path: "" }];
  let found = { path: "", value: undefined as string | undefined };
  for (const line of readFromRepository("deploy/nginx/erd.conf").split("\n").map((text) => text.replace(/#.*/, "").trim())) {
    const value = new RegExp(`^${directive}\\s+(.+);$`).exec(line)?.[1];
    if (value) blocks.at(-1)!.value = value;
    if (line.endsWith("{")) blocks.push({ path: /^location (\/\S*)/.exec(line)?.[1] ?? blocks.at(-1)!.path, value: blocks.at(-1)!.value });
    if (line === "}") {
      const block = blocks.pop()!;
      if (url.startsWith(block.path) && (found.value === undefined || block.path.length > found.path.length)) found = { path: block.path, value: block.value };
    }
  }
  return found.value;
}

let server: Server;
let largest: Schema;
beforeAll(async () => {
  const tables = findMost((count) => makeProject(count, 0));
  const columns = findMost((count) => makeProject(tables, count));
  largest = makeProject(tables, columns, findMost((count) => makeProject(tables, 1, count)));
  server = await startServer({ dbPath: join(newFolder(), "erd.db"), projectReadAccess: "public", litellmBaseUrl: "http://ai.example/v1", aiRateLimitMax: 1e6 });
}, 60_000);
afterAll(() => server.stop());

it("The largest project that the app takes can be saved and read again, and nothing of it is worked through for a reader", async () => {
  const page = new Page(server, server.signIn("editor"));
  const reads = ["/api/projects/largest", "/api/projects", "/api/auth/me"];
  const cost = async () => {
    const costs: number[] = [];
    for (const url of reads) {
      resetWork();
      expect((await server.ask({ url })).status, url).toBe(200);
      costs.push(work.json);
    }
    return costs;
  };
  await page.save({ ...makeProject(1, 1), name: "largest" });
  const small = await cost();
  await page.save(largest);
  expect(page.methods.length).toBeGreaterThan(1);
  // As text: comparing the objects takes longer than everything else here.
  expect(JSON.stringify(await page.load("largest")) === JSON.stringify(readProjectFile(JSON.stringify(largest)).schema), "the project is the same").toBe(true);
  const large = await cost();
  for (const [index, url] of reads.entries()) expect(large[index] - small[index], `more characters of JSON for ${url}`).toBeLessThan(10_000);
}, 60_000);

it("nginx passes everything on that the server takes, and waits as long as the server does", async () => {
  const faults: string[] = [];
  let count = 0;
  for (const { method, url, bodyLimit } of server.routes) {
    if (!url.startsWith("/api") || method === "GET" || method === "HEAD") continue;
    count++;
    const [, number, unit] = /^(\d+)([kmg]?)$/i.exec(readNginx("client_max_body_size", url) ?? "1m")!;
    const limit = Number(number) * BYTES[unit.toLowerCase() as keyof typeof BYTES];
    if (limit < bodyLimit) faults.push(`${method} ${url}: nginx stops at ${limit} bytes, the server at ${bodyLimit}`);
  }
  expectAtLeast(6, "routes with a body", count);
  expectNoFaults(faults);

  // The server has to give up first, or its message never arrives.
  const { url } = server.routes.find((route) => route.url.includes("/ai/"))!;
  const seconds = Number(/^(\d+)s$/.exec(readNginx("proxy_read_timeout", url)!)![1]);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    internet.requests = [];
    internet.answer = () => new Promise(() => {});
    let status = 0;
    const answer = server.ask({ method: "POST", url, body: VALID_BODIES[`POST ${url}`], headers: { cookie: server.signIn("admin") } }).then((result) => { status = result.status; });
    while (internet.requests.length === 0) await new Promise(setImmediate);
    await vi.advanceTimersByTimeAsync((seconds - 1) * 1_000);
    for (let i = 0; i < 20; i++) await new Promise(setImmediate);
    expect(status, "the server has answered before nginx gives up").toBe(504);
    await answer;
  } finally {
    vi.useRealTimers();
  }
});

/** Whoever may draw a project may also ask the AI about it. */
it("The AI can be asked about every project that the app takes", async () => {
  internet.answer = () => Response.json({ choices: [] });
  const cookie = server.signIn("admin");
  const faults: string[] = [];
  for (const [tables, columns] of [[1, 1], [100, 20], [200, 20], [400, 20], [1_000, 20], [2_000, 20], [100, 400]]) {
    const { status } = await server.ask({ method: "POST", url: "/api/ai/chat/completions", headers: { cookie }, body: askAIWithApp(makeProject(tables, columns)) });
    if (status !== 200) faults.push(`${tables} tables of ${columns} columns: ${status}`);
  }
  await expectOnlyKnown("questions-to-the-ai", faults);
});
