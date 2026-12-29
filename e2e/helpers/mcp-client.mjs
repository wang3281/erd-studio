import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { MCP_DIST_DIR } from "./paths.mjs";

/** Starts the built MCP server as an AI client would, and calls its tools. */
export async function startMcpClient({ appUrl, editPassword }) {
  const program = join(MCP_DIST_DIR, "index.js");
  if (!existsSync(program)) {
    throw new Error(`${program} not found — run npm ci and npm run build in mcp/ before executing MCP E2E tests`);
  }
  const child = spawn(process.execPath, [program], {
    env: { APP_BASE_URL: appUrl, EDIT_PASSWORD: editPassword },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  const waiting = new Map();
  createInterface({ input: child.stdout }).on("line", (line) => {
    const { id, result, error } = JSON.parse(line);
    const settle = waiting.get(id);
    waiting.delete(id);
    if (error) settle?.reject(new Error(error.message));
    else settle?.resolve(result);
  });
  child.once("exit", (code) => {
    for (const { reject } of waiting.values()) reject(new Error(`The MCP server ended with code ${code}`));
  });

  const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  let lastId = 0;
  const request = (method, params) => new Promise((resolve, reject) => {
    lastId += 1;
    waiting.set(lastId, { resolve, reject });
    send({ id: lastId, method, params });
  });

  await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "1.0.0" } });
  send({ method: "notifications/initialized" });
  return {
    async callTool(name, args) {
      const { content, isError } = await request("tools/call", { name, arguments: args });
      const text = content.map((block) => block.text).join("\n");
      if (isError) throw new Error(text);
      return text;
    },
    async stop() {
      child.stdin.end();
      await exited;
    },
  };
}
