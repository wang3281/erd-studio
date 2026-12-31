import child_process from "node:child_process";
import { EventEmitter } from "node:events";
import { readdirSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { PassThrough } from "node:stream";
import { runProgram, type Server } from "../product/server";
import { internet, newFolder } from "./outside";
import "./work";

export type Env = Record<string, string | undefined>;
/** What somebody can see of a server that runs, or what it printed instead of starting. */
export interface Outcome { refusal?: string; seen: Record<string, string> }

/** The questions that wait for the AI, and how to end each of them. */
let waiting: (() => void)[] = [];
let programs: string[][] = [];
internet.answer = ({ url }) => {
  if (!["github.com", "api.github.com"].includes(new URL(url).hostname)) return new Promise((resolve) => waiting.push(() => resolve(Response.json({ choices: [] }))));
  return Response.json(url.endsWith("/user") ? { id: 1, login: "somebody" } : url.endsWith("/emails") ? [] : { access_token: "token" });
};
child_process.spawn = ((_program: string, args: string[]) => {
  programs.push(args);
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true });
  waiting.push(() => { child.stdout.end(); child.stderr.end(); child.emit("exit", 1, null); child.emit("close", 1, null); });
  return child;
}) as unknown as typeof child_process.spawn;
syncBuiltinESMExports();

/** The peers whose word about where a request comes from the server believes. */
export async function findTrusted(server: Server, peers: string[]): Promise<string[]> {
  const remaining = async (from: string, headers = {}) =>
    Number((await server.ask({ url: "/api/auth/oauth/github/start", from, headers })).headers["x-ratelimit-remaining"]);
  const trusted: string[] = [];
  for (const [index, peer] of peers.entries()) {
    const client = `203.0.113.${index + 100}`;
    const before = await remaining(client);
    await remaining(peer, { "x-forwarded-for": client });
    if (await remaining(client) === before - 2) trusted.push(peer);
  }
  return trusted;
}

const describe = (cookies: string[]) => cookies.map((cookie) => cookie.replace(/=[^;]+/, "=")).join(", ");

/** With these, everything that the server can do is on. */
export const ALL_ON: Env = {
  EDIT_PASSWORD: "editor", ADMIN_PASSWORD: "admin", LITELLM_BASE_URL: "http://ai.example/v1", LITELLM_API_KEY: "key",
  GITHUB_OAUTH_CLIENT_ID: "id", GITHUB_OAUTH_CLIENT_SECRET: "secret",
};

/** Starts the server with these settings and uses all of it once. */
export async function observe(settings: Env, folder = newFolder()): Promise<Outcome> {
  const program = await runProgram(settings, folder);
  const { server, listens } = program;
  try {
    if (!server) return { refusal: program.output, seen: {} };
    const seen: Outcome["seen"] = {
      address: `${listens?.host} port ${listens?.port}`,
      files: readdirSync(folder, { recursive: true }).map(String).filter((name) => !/-(wal|shm)$/.test(name)).sort().join(),
      warnings: String(program.output.split("\n").filter((line) => line && !line.startsWith("{")).length),
      "projects for everybody": String((await server.ask({ url: "/api/projects" })).status),
      "trusted proxies": (await findTrusted(server, ["127.0.0.1", "10.0.0.5", "203.0.113.9"])).join(),
    };
    const cookies: Record<string, string> = {};
    for (const name of ["EDIT_PASSWORD", "ADMIN_PASSWORD"]) {
      const answer = await server.ask({ method: "POST", url: "/api/auth/login", body: { password: settings[name] ?? "" } });
      seen[`login with ${name}`] = `${answer.status} ${describe(answer.cookies)}`;
      cookies[name] = answer.cookies[0]?.split(";")[0] ?? "";
    }
    for (const password of ["editor", "admin"]) seen[`login with "${password}"`] = String((await server.ask({ method: "POST", url: "/api/auth/login", body: { password } })).status);
    seen["login from another page"] = String((await server.ask({ method: "POST", url: "/api/auth/login", headers: { origin: "http://other.example" }, body: { password: settings.EDIT_PASSWORD } })).status);

    internet.requests = [];
    const start = await server.ask({ url: "/api/auth/oauth/github/start" });
    const address = URL.parse(start.headers.location ?? "");
    seen["GitHub sign-in"] = String(start.status);
    if (address) {
      const back = await server.ask({ url: `/api/auth/oauth/github/callback?code=1&state=${address.searchParams.get("state")}`, headers: { cookie: start.cookies[0].split(";")[0] } });
      seen["GitHub sign-in"] = `${address.searchParams.get("client_id")} ${/"client_secret":"(.*?)"/.exec(internet.requests[0].text)?.[1]} ${describe(back.cookies)}`;
      seen["GitHub calls"] = String(address.searchParams.get("redirect_uri"));
      seen["GitHub sign-in ends at"] = String(back.headers.location);
    }

    // More questions at once than run at the same time.
    internet.requests = [];
    programs = [];
    waiting = [];
    let answered = 0;
    const answers = Array.from({ length: 12 }, () => server.ask({
      method: "POST", url: "/api/ai/chat/completions", from: "127.0.0.1", headers: { cookie: cookies.ADMIN_PASSWORD },
      body: { model: "theirs", messages: [{ role: "user", content: "hello" }] },
    }).finally(() => { answered += 1; }));
    while (answered + waiting.length < answers.length) await new Promise(setImmediate);
    seen["AI requests at a time"] = String(waiting.length);
    for (const letGo of waiting) letGo();
    const [first] = await Promise.all(answers);
    seen["AI limit"] = `${first.headers["x-ratelimit-limit"]} in ${first.headers["x-ratelimit-reset"]} s`;
    const [outgoing] = internet.requests;
    if (outgoing) {
      const { model, max_tokens } = JSON.parse(outgoing.text) as Record<string, unknown>;
      Object.assign(seen, { "AI address": outgoing.url, "AI key": String(outgoing.headers.get("authorization")), "AI model": String(model), "AI tokens": String(max_tokens) });
    }
    if (programs[0]) seen["AI model"] = `of the program: ${programs[0][programs[0].indexOf("--model") + 1]}`;
    seen["log levels"] = [...new Set(program.output.match(/(?<="level":)\d+/g))].sort().join();
    return { seen };
  } finally {
    await program.stop();
  }
}

/** Whether a refusal says which setting to look at. */
export const names = (outcome: Outcome, setting: string): boolean => new RegExp(`(?<![A-Z_])${setting}(?![A-Z_])`).test(outcome.refusal ?? "");

const short = (value: string | undefined) => value === undefined ? "nothing" : JSON.stringify(value.length > 60 ? `${value.slice(0, 60)}…` : value);

/** In which way a server differs from the one that it should be. */
export function findDifferences(actual: Outcome, expected: Outcome): string[] {
  if (actual.refusal !== undefined || expected.refusal !== undefined) {
    if (actual.refusal !== undefined && expected.refusal !== undefined) return [];
    return [actual.refusal === undefined ? "it starts" : "it does not start"];
  }
  return Object.keys({ ...expected.seen, ...actual.seen }).filter((what) => actual.seen[what] !== expected.seen[what])
    .map((what) => `${what}: ${short(actual.seen[what])} instead of ${short(expected.seen[what])}`);
}
