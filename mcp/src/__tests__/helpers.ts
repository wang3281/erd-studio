import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { ErdApi } from "../api";
import { createMcpServer } from "../tools";

export const PASSWORD = "test-password";
const SERVER_DIR = fileURLToPath(new URL("../../../server/", import.meta.url));

async function findFreePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => { probe.listen(0, "127.0.0.1", resolve); });
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => { probe.close(resolve); });
  return port;
}

export interface ErdServer {
  url: URL;
  stop: () => Promise<void>;
}

/** The real ERD Studio server with a new database. */
export async function startErdServer(env: Record<string, string> = {}): Promise<ErdServer> {
  const folder = mkdtempSync(join(tmpdir(), "erd-mcp-"));
  const port = await findFreePort();
  const url = new URL(`http://127.0.0.1:${port}`);
  const child: ChildProcess = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
    cwd: SERVER_DIR,
    env: {
      PATH: process.env.PATH,
      EDIT_PASSWORD: PASSWORD,
      APP_BASE_URL: url.origin,
      DB_PATH: join(folder, "erd.db"),
      PORT: String(port),
      LOG_LEVEL: "error",
      ...env,
    },
    stdio: ["ignore", "ignore", "inherit"],
  });
  const exited = new Promise<void>((resolve) => { child.once("exit", () => resolve()); });
  const stop = async () => {
    child.kill();
    await exited;
    rmSync(folder, { recursive: true, force: true });
  };
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (child.exitCode !== null) break;
    if (await fetch(new URL("/healthz", url)).then((res) => res.ok, () => false)) return { url, stop };
    await new Promise((resolve) => { setTimeout(resolve, 100); });
  }
  await stop();
  throw new Error("The ERD Studio server did not start. Did you run npm ci in server/?");
}

export interface ToolCaller {
  /** The text of the answer. Fails if the tool reports an error. */
  call: (name: string, args?: Record<string, unknown>) => Promise<string>;
  /** The text of the error that a tool has to report. */
  fail: (name: string, args?: Record<string, unknown>) => Promise<string>;
}

export function createToolCaller(client: Client): ToolCaller {
  const run = async (name: string, args: Record<string, unknown> = {}) => {
    const { content, isError } = await client.callTool({ name, arguments: args });
    const text = content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
    return { text, isError: isError === true };
  };
  return {
    call: async (name, args) => {
      const { text, isError } = await run(name, args);
      assert.equal(isError, false, text);
      return text;
    },
    fail: async (name, args) => {
      const { text, isError } = await run(name, args);
      assert.equal(isError, true, text);
      return text;
    },
  };
}

/** An AI client that is connected to a new MCP server within this process. */
export async function connect(appUrl: URL, password: string | null = PASSWORD): Promise<ToolCaller & { client: Client }> {
  const client = new Client({ name: "test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await createMcpServer(new ErdApi({ appUrl, password: password ?? undefined }), appUrl).connect(serverTransport);
  await client.connect(clientTransport);
  return { client, ...createToolCaller(client) };
}
