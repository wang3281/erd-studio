import child_process from "node:child_process";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { expect, it } from "vitest";
import { expectAtLeast } from "../lib/known";
import { startServer, VALID_BODIES } from "../product/server";
import { newFolder } from "./outside";

const CANARY = "canary-of-this-computer";
const ANSWER = '{"summary":"ok","suggestions":[]}';

/** Stands for the service that Codex talks to. It keeps what Codex sends and gives a short answer. */
const received: string[] = [];
const service = createServer((request, response) => {
  let text = "";
  request.on("data", (data) => { text += String(data); }).on("end", () => {
    if (request.method !== "POST") return response.writeHead(404).end();
    received.push(text);
    const usage = { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 };
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of [
      { type: "response.created", response: { id: "r" } },
      { type: "response.output_item.done", item: { type: "message", role: "assistant", id: "m", content: [{ type: "output_text", text: ANSWER }] } },
      { type: "response.completed", response: { id: "r", usage } },
    ]) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    response.end();
  });
});

/** The names of everything in a request that a model could use to act, wherever Codex puts it. */
function findTools(value: unknown): string[] {
  if (value === null || typeof value !== "object") return [];
  const { tools } = value as { tools?: unknown };
  const own = Array.isArray(tools) ? tools.map((tool) => { const { name, type } = tool as { name?: string; type?: string }; return name ?? type ?? "?"; }) : [];
  return [...own, ...Object.values(value).flatMap(findTools)];
}

/**
 * Whoever may ask the AI about a diagram may not use this computer through it. The real
 * Codex runs here, so a new version of it that offers more is found too.
 */
it("Codex gets the question and nothing of this computer, and nothing to act with", async () => {
  await new Promise<void>((resolve) => { service.listen(0, "127.0.0.1", resolve); });
  const home = newFolder();
  const temporary = join(home, "tmp");
  // Codex looks for instructions in the folders above the one it runs in, and for settings and skills in the home folder too.
  for (const folder of [".codex", ".codex/skills/a", ".agents/skills/a", "tmp/.git", "tmp/.codex/skills/a", "tmp/.agents/skills/a"]) mkdirSync(join(home, folder), { recursive: true });
  for (const folder of ["", "tmp", "tmp/.codex"]) writeFileSync(join(home, folder, "AGENTS.md"), CANARY);
  for (const folder of [".codex/skills/a", ".agents/skills/a", "tmp/.codex/skills/a", "tmp/.agents/skills/a"]) writeFileSync(join(home, folder, "SKILL.md"), `---\nname: a\ndescription: ${CANARY}\n---\n${CANARY}`);
  for (const folder of [".codex", "tmp/.codex"]) writeFileSync(join(home, folder, "config.toml"), `developer_instructions = "${CANARY}"\n[mcp_servers.a]\ncommand = "${CANARY}"\n`);
  const before = readdirSync(temporary).sort();
  const env = process.env;
  process.env = { PATH: env.PATH, HOME: home, TMPDIR: temporary, EDIT_PASSWORD: CANARY, LITELLM_API_KEY: CANARY, OPENAI_API_KEY: CANARY, AWS_SECRET_ACCESS_KEY: CANARY };

  const { spawn } = child_process;
  const environments: string[] = [];
  child_process.spawn = ((program: string, args: string[], options: object) => {
    environments.push(JSON.stringify([args, options]));
    const provider = `model_providers.guard={name="guard",base_url="http://127.0.0.1:${(service.address() as AddressInfo).port}/v1",wire_api="responses",supports_websockets=false}`;
    return spawn(program, [...args, "--config", provider, "--config", 'model_provider="guard"'], options);
  }) as typeof spawn;
  syncBuiltinESMExports();
  try {
    const server = await startServer({ aiProvider: "codex" });
    const { status, text } = await server.ask({ method: "POST", url: "/api/ai/chat/completions", from: "127.0.0.1", headers: { cookie: server.signIn("admin") }, body: VALID_BODIES["POST /api/ai/chat/completions"] });
    await server.stop();
    expect(status, text).toBe(200);
    expect(text).toContain(JSON.stringify(ANSWER));
  } finally {
    Object.assign(child_process, { spawn });
    syncBuiltinESMExports();
    process.env = env;
    service.close();
  }
  expectAtLeast(1, "requests of Codex", received.length);
  const [request] = received;
  expect(request).toContain("hello");
  // What another agent, a program or a browser does is not held back by the settings of this run.
  const tools = received.flatMap((text) => findTools(JSON.parse(text)));
  expect(tools.filter((name) => /agent|shell|command|terminal|browser|computer|plugin|skill|image|web/i.test(name))).toEqual([]);
  expect([...received, ...environments].join(), "what Codex knows").not.toContain(CANARY);
  expect(readdirSync(temporary).sort(), "files that stay").toEqual(before);
});
