import { once } from "node:events";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { emptyProject, ORIGIN, startServer, type Server } from "../product/server";
import { expectNoFaults, internet, newFolder } from "./outside";
import "./work";

let server: Server;
let port: number;
beforeAll(async () => {
  server = await startServer({ dbPath: join(newFolder(), "erd.db"), litellmBaseUrl: "http://ai.example/v1" });
  port = await server.listen();
});
afterAll(() => server.stop());

/** The answers that come over a connection, one after the other, until it ends. */
class Connection {
  readonly socket: Socket;
  private text = "";
  private hasEnded = false;
  constructor(to = port) {
    this.socket = connect(to, "127.0.0.1");
    this.socket.on("data", (data) => { this.text += data.toString("latin1"); });
    this.socket.on("close", () => { this.hasEnded = true; });
    // Writing to a connection that the other side has just closed is part of the test.
    this.socket.on("error", () => { this.hasEnded = true; });
  }
  /** The answer to HEAD names the length of a body that never comes. */
  async next(isHead = false): Promise<{ status: number; headers: string; body: string } | undefined> {
    for (;;) {
      const [, head, rest] = /^([^]*?)\r\n\r\n([^]*)$/.exec(this.text) ?? [];
      const length = isHead ? 0 : Number(/^content-length: (\d+)/im.exec(head ?? "")?.[1] ?? 0);
      if (head !== undefined && rest.length >= length) {
        this.text = rest.slice(length);
        const status = Number(head.split(" ")[1]);
        if (status !== 100) return { status, headers: head, body: rest.slice(0, length) };
        continue;
      }
      if (this.hasEnded) return undefined;
      await Promise.race([once(this.socket, "data"), once(this.socket, "close")]).catch(() => {});
    }
  }
}

/** Client and server share one event loop, so after a few turns of it both have done what they had to do. */
const settle = async () => { for (let turn = 0; turn < 20; turn++) await new Promise(setImmediate); };

const HOST = new URL(ORIGIN).host;
const write = (first: string, version: string, connection: string | undefined, headers: Record<string, string> = {}, body = "") =>
  [`${first} HTTP/${version}`, `Host: ${HOST}`, `Origin: ${ORIGIN}`, ...connection === undefined ? [] : [`Connection: ${connection}`], ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`), "", body].join("\r\n");

/** RFC 9112, 9.3: whether both sides go on using the connection after this request. */
const isKept = (version: string, connection = "") => {
  const options = connection.toLowerCase().split(",").map((option) => option.trim());
  return !options.includes("close") && (version === "1.1" || options.includes("keep-alive"));
};

it("A connection lives as long as HTTP says, and the answer arrives whole before it ends", async () => {
  const cookie = server.signIn("editor");
  const json = { "Content-Type": "application/json" };
  const save = JSON.stringify({ schema: emptyProject("shop") });
  const long = JSON.stringify({ password: "x".repeat(300_000) });
  const requests: Record<string, [first: string, headers?: Record<string, string>, body?: string]> = {
    "a page that is not there": ["GET /nothing"],
    "a read": ["GET /api/auth/me"],
    "a refused read": ["GET /api/projects"],
    "a read of only the headers": ["HEAD /api/auth/me"],
    "a request without a body": ["POST /api/auth/logout"],
    "an empty body": ["POST /api/auth/logout", { "Content-Length": "0" }],
    "a save": ["PUT /api/projects/shop", { ...json, Cookie: cookie, "Content-Length": String(save.length) }, save],
    "a save in chunks": ["PUT /api/projects/shop", { ...json, Cookie: cookie, "Transfer-Encoding": "chunked" }, `${save.length.toString(16)}\r\n${save}\r\n0\r\n\r\n`],
    "a save that nobody may make": ["PUT /api/projects/shop", { ...json, "Content-Length": String(save.length) }, save],
    "a body that is too long": ["POST /api/auth/login", { ...json, "Content-Length": String(long.length) }, long],
    "a body in chunks that is too long": ["POST /api/auth/login", { ...json, "Transfer-Encoding": "chunked" }, `${long.length.toString(16)}\r\n${long}\r\n0\r\n\r\n`],
    "a long body that nobody reads": ["PUT /api/nothing", { ...json, "Content-Length": String(long.length) }, long],
  };
  const faults: string[] = [];
  const unsaid = new Set<string>();
  let count = 0;
  for (const version of ["1.1", "1.0"]) {
    for (const option of [undefined, "close", "Close", "keep-alive", "x, close", "x"]) {
      for (const [what, [first, headers, body]] of Object.entries(requests)) {
        if (version === "1.0" && headers?.["Transfer-Encoding"]) continue;
        count++;
        const label = `${what}, HTTP/${version}, Connection: ${option}`;
        const connection = new Connection();
        // Half of the body comes when the server has already seen the rest, as it does over a slow line.
        const text = write(first, version, option, headers, body);
        const half = text.length - Math.floor((body?.length ?? 0) / 2);
        const isSeen = once(server.app.server, "request");
        connection.socket.write(text.slice(0, half));
        await isSeen;
        await settle();
        if (half < text.length) connection.socket.write(text.slice(half));
        const answer = await connection.next(first.startsWith("HEAD"));
        const usual = await server.ask({ method: first.split(" ")[0], url: first.split(" ")[1], headers: { "content-type": headers?.["Content-Type"], cookie: headers?.Cookie }, body: body && headers?.["Transfer-Encoding"] ? body.split("\r\n")[1] : body });
        if (!answer) faults.push(`${label}: no answer`);
        else if (answer.status !== usual.status) faults.push(`${label}: ${answer.status} instead of ${usual.status}`);
        // Whoever still answers has not closed the connection. That is easier to see than a connection where nothing happens.
        await settle();
        connection.socket.write(write("GET /healthz", "1.1", "close"));
        const next = await connection.next();
        if ((next !== undefined) !== isKept(version, option)) faults.push(`${label}: the connection ${next ? "stays open" : "ends"}`);
        if (/^connection: .*close/im.test(answer?.headers ?? "") === isKept(version, option)) unsaid.add(`${what}: the answer does not say whether the connection ends`);
        connection.socket.destroy();
      }
    }
  }
  expectAtLeast(100, "requests", count);
  expectNoFaults(faults);
  await expectOnlyKnown("connections", [...unsaid]);
});

/** Whoever stops the server waits for the last answers, not for browsers that keep their connection for later. */
it("A server that ends closes each connection after its last answer", async () => {
  const other = await startServer();
  const body = JSON.stringify({ password: "wrong" });
  const text = write("POST /api/auth/login", "1.1", undefined, { "Content-Type": "application/json", "Content-Length": String(body.length) }, body);
  const connection = new Connection(await other.listen());
  connection.socket.write(text.slice(0, -5));
  await once(other.app.server, "request");
  const ended = other.stop();
  connection.socket.write(text.slice(-5));
  expect((await connection.next())?.status).toBe(401);
  await settle();
  connection.socket.write(write("GET /healthz", "1.1", "close"));
  const next = await connection.next();
  await ended;
  await expectOnlyKnown("connections-at-the-end", next ? [`the connection of the last save stays open, so the server waits for it: ${next.status} for the next request`] : []);
});

/** An answer of the AI costs money, so nobody waits for one that nobody reads. */
it("A question to the AI ends when its asker goes away", async () => {
  const asked = new Promise<AbortSignal>((resolve) => { internet.answer = ({ signal }) => { resolve(signal); return new Promise(() => {}); }; });
  const { socket } = new Connection();
  const body = JSON.stringify({ messages: [{ role: "user", content: "hello" }] });
  socket.write(write("POST /api/ai/chat/completions", "1.1", undefined, { "Content-Type": "application/json", Cookie: server.signIn("admin"), "Content-Length": String(body.length) }, body));
  const signal = await asked;
  expect(signal.aborted).toBe(false);
  socket.destroy();
  if (!signal.aborted) await once(signal, "abort");
});
