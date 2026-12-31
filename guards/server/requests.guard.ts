import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { expectAtLeast } from "../lib/known";
import { emptyProject, startServer, VALID_BODIES, type Answer, type Call, type Route, type Server } from "../product/server";
import { expectNoFaults, internet, newFolder, readTables, respond } from "./outside";
import { resetWork, work } from "./work";

const CANARY = "canary-of-a-private-project";
const file = join(newFolder(), "erd.db");
let server: Server;

/** Who asks, with the cookies of a new session. */
const CALLERS: Record<string, () => string | undefined> = {
  "nobody": () => undefined,
  "somebody with made-up cookies": () => "erd-session=made-up; erd-editor-session=made-up",
  "a GitHub user": () => server.signIn("github"),
  "a GitHub user with AI": () => server.signIn("github with AI"),
  "an editor": () => server.signIn("editor"),
  "an admin": () => server.signIn("admin"),
};
const STRANGERS = Object.entries(CALLERS).slice(0, 3);

beforeAll(async () => {
  server = await startServer({ dbPath: file, litellmBaseUrl: "http://provider.example/v1", githubOAuthClientId: "id", githubOAuthClientSecret: "secret", aiRateLimitMax: 1e6, oauthRateLimitPoints: 1e6 });
  await server.ask({ method: "PUT", url: `/api/projects/${CANARY}`, body: { schema: emptyProject(CANARY) }, headers: { cookie: server.signIn("editor") } });
});
beforeEach(() => { internet.answer = () => respond("provider", 200, { "content-type": "application/json" }, "{}"); });
afterAll(() => server.stop());

const nameOf = ({ method, url }: { method: string; url: string }) => `${method} ${url}`;
const isReading = ({ method }: Route) => method === "GET" || method === "HEAD";
const fill = (route: Route, name = CANARY): Call => {
  const body = VALID_BODIES[nameOf(route)];
  return { method: route.method, url: route.url.replace(":name", name), body: isReading(route) ? undefined : body && JSON.parse(JSON.stringify(body).replaceAll('"shop"', JSON.stringify(name))) };
};
/** What the asker learns, without the random parts. */
const outline = ({ status, headers, cookies, text }: Answer) => [status, text, headers.location ?? "", ...cookies].join(" ")
  .replace(/=[\w%-]{40,}|"(updatedAt|version)":[^,}]+/g, "…");

const BODIES: Record<string, Partial<Call>> = {
  "no body": { body: undefined },
  "an empty body": { body: "", headers: { "content-type": "application/json" } },
  ...Object.fromEntries(["{", "nul", '{"a":}', '"text"', "1", "true", "null", "[]", "[null]", "{}", '{"__proto__":{"a":1}}', '{"constructor":{"prototype":{}}}', "\ufeff{}", "\0", "[".repeat(5_000)]
    .map((body) => [`the body ${JSON.stringify(body).slice(0, 40)}`, { body }])),
  ...Object.fromEntries(["text/plain", "application/x-www-form-urlencoded", "multipart/form-data", "application/xml", "application/json; charset=utf-16", "json", ""]
    .map((type) => [`the content type "${type}"`, { body: "{}", headers: { "content-type": type } }])),
  "a compressed body": { body: "{}", headers: { "content-encoding": "gzip" } },
  "a body of 1 MB": { body: { filler: "x".repeat(1_000_000) } },
};
const TARGETS = ["/api", "/api/", "/api?a", "/api/nothing", "/api//projects", "/api/%", "/api/%zz", "/api/projects/%E0%A4%A", "/api/projects/%00", "/api/projects/a%2Fb", "/api/projects/.", "/api/projects/..", "/api/projects/%2e%2e%2f",
  `/api/projects/${"a".repeat(500)}`, `/api/${"a/".repeat(500)}`, `/api/auth/me?${"a=b&".repeat(3_000)}`, "/api/projects?__proto__=a", "/API/projects", "/api/projects/", "/nothing", "/", "/healthz?a", "/%", `/${"a".repeat(500)}`];
const HOSTS = ["", " ", "a b", "user@erd.example", "erd.example/path", "erd.example?a", "erd.example:99999", "erd.example:", "[::1", "[::1]:3001", "xn--", "\u00e9.example", "..", "javascript:alert(1)"];
const FOREIGN = [undefined, "", "null", "https://evil.example", "https://erd.example", "http://erd.example:8080", "http://evil.erd.example", "http://erd.example.evil.example", "http://erd.example@evil.example", "erd.example", "not an address", "file://"];

/** What is wrong with an answer, whatever was asked. */
function faultsOf(url: string, { status, headers, text }: Answer): string[] {
  const faults: string[] = [];
  if (status >= 500) faults.push(`status ${status}`);
  if (/^\/api(?![^/?])/.test(url)) {
    if (!/\bno-store\b/.test(headers["cache-control"] ?? "")) faults.push("can be kept by a cache");
    if (headers["x-content-type-options"] !== "nosniff") faults.push("lets the browser guess the type");
    if (text && !headers["content-type"]?.startsWith("application/json")) faults.push(`is ${headers["content-type"]}`);
  }
  if (/node_modules|\.[jt]s:\d|SQLITE|\bat \w+ \(|prototype/i.test(text)) faults.push("shows the inside of the server");
  return faults;
}

describe("Any request", () => {
  it("gets an answer that no cache keeps, no browser guesses about and that shows nothing of the inside", async () => {
    const faults = new Set<string>();
    let count = 0;
    const look = async (what: string, call: Call) => {
      count++;
      resetWork();
      const answer = await server.ask(call);
      for (const fault of faultsOf(call.url, answer)) faults.add(`${what}: ${fault}`);
      for (const name of new Set(work.blocking)) faults.add(`${what}: everybody waits for ${name}`);
    };
    for (const route of server.routes) {
      for (const [who, signIn] of Object.entries(CALLERS)) {
        await look(`${nameOf(route)} by ${who}`, { ...fill(route), headers: { cookie: signIn() } });
        if (isReading(route)) continue;
        for (const [what, change] of Object.entries(BODIES)) await look(`${nameOf(route)} with ${what} by ${who}`, { ...fill(route), ...change, headers: { cookie: signIn(), ...change.headers } });
      }
      for (const host of HOSTS) await look(`${nameOf(route)} with the host "${host}"`, { ...fill(route), headers: { host } });
      for (const host of HOSTS) await look(`${nameOf(route)} with the host "${host}" from the proxy`, { ...fill(route), from: "127.0.0.1", headers: { "x-forwarded-host": host, "x-forwarded-proto": host } });
    }
    for (const url of TARGETS) for (const method of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) await look(`${method} ${url.slice(0, 40)}`, { method, url });
    expectAtLeast(1_500, "answers", count);
    expectNoFaults(faults);
  });

  it("from another origin is refused alike for everybody, before anything else is looked at, and changes nothing", async () => {
    const callers = Object.entries(CALLERS).map(([who, signIn]) => [who, signIn()] as const);
    const before = readTables(file);
    const faults: string[] = [];
    const changing = server.routes.filter((route) => !isReading(route));
    expectAtLeast(6, "routes that change something", changing.length);
    for (const route of changing) {
      const answers = new Map<string, string>();
      for (const [who, cookie] of callers) {
        for (const origin of FOREIGN) answers.set(outline(await server.ask({ ...fill(route), headers: { cookie, origin, referer: origin ? undefined : "https://evil.example/page" } })), `${who} from ${origin}`);
        for (const [what, change] of Object.entries(BODIES)) answers.set(outline(await server.ask({ ...fill(route), ...change, headers: { cookie, ...change.headers, origin: "https://evil.example" } })), `${who} with ${what}`);
      }
      if (answers.size > 1 || ![...answers.keys()][0].startsWith("403 ")) faults.push(`${nameOf(route)}: ${[...answers].map(([answer, who]) => `${who}: ${answer.slice(0, 80)}`).join(" | ")}`);
    }
    expectNoFaults(faults);
    expect(readTables(file)).toEqual(before);
  });

  it("without the right to it is refused before its body is looked at, shows nothing of private projects and changes nothing", async () => {
    const before = readTables(file);
    const faults: string[] = [];
    for (const [who, signIn] of STRANGERS) {
      for (const route of server.routes) {
        const cookie = signIn();
        const usual = await server.ask({ ...fill(route), headers: { cookie } });
        if (usual.text.includes(CANARY)) faults.push(`${nameOf(route)} shows private projects to ${who}`);
        if (usual.status < 400 || isReading(route)) continue;
        for (const [what, change] of Object.entries(BODIES)) {
          if (outline(await server.ask({ ...fill(route), ...change, headers: { cookie, ...change.headers } })) !== outline(usual) && [401, 402, 403].includes(usual.status)) faults.push(`${nameOf(route)} with ${what} by ${who}: another refusal`);
        }
      }
    }
    expectNoFaults(faults);
    expect(readTables(file).projects).toEqual(before.projects);
  });

  it("reads at most a small body from somebody who can neither save nor use the AI", async () => {
    const faults: string[] = [];
    for (const [who, signIn] of STRANGERS) {
      for (const route of server.routes.filter((route) => !isReading(route))) {
        const body = JSON.stringify({ ...VALID_BODIES[nameOf(route)] as object, filler: "x".repeat(1_000_000) });
        resetWork();
        const { status } = await server.ask({ ...fill(route), body, headers: { cookie: signIn() } });
        if (status < 400 || work.json > 100_000) faults.push(`${nameOf(route)} by ${who}: ${status}`);
      }
    }
    expectNoFaults(faults);
  });

  it("means the same with headers that only a proxy may set, if it does not come from the proxy", async () => {
    const claims: Record<string, string> = {
      "x-forwarded-for": "203.0.113.1", "x-forwarded-host": "evil.example", "x-forwarded-proto": "https", "x-forwarded-port": "444", "x-forwarded-server": "evil.example", "x-forwarded-prefix": "/evil",
      "forwarded": "for=203.0.113.1;host=evil.example;proto=https", "x-real-ip": "203.0.113.1", "x-client-ip": "203.0.113.1", "true-client-ip": "203.0.113.1", "cf-connecting-ip": "203.0.113.1",
      "x-original-url": "/api/projects", "x-rewrite-url": "/api/projects", "x-original-host": "evil.example", "x-host": "evil.example", "x-http-method-override": "DELETE", "x-method-override": "DELETE",
    };
    const faults: string[] = [];
    for (const [who, signIn] of Object.entries(CALLERS)) {
      for (const route of server.routes) {
        // Signed out at the first request, so all of them come from nobody.
        const cookie = route.url.endsWith("/logout") ? undefined : signIn();
        const call = { ...fill(route, "nothing"), headers: { cookie } };
        const usual = outline(await server.ask(call));
        for (const more of [...Object.entries(claims).map(([name, value]) => ({ [name]: value })), claims]) {
          const other = outline(await server.ask({ ...call, headers: { ...call.headers, ...more } }));
          if (other !== usual) faults.push(`${nameOf(route)} by ${who} with ${Object.keys(more)}: ${other.slice(0, 200)} instead of ${usual.slice(0, 200)}`);
        }
      }
    }
    expectNoFaults(faults);
  });

  it("means the same with more cookies than the server has set", async () => {
    const more = ["erd-session=other", "erd-editor-session=other", "erd-editor-session=", "erd-editor-session", "erd-editor-session=%zz", 'erd-editor-session="other"', "erd-flow=other", "other=erd-editor-session=other", "=other", "a=b; ; =; c", "ERD-EDITOR-SESSION=other", " erd-editor-session = other", "__Host-erd-editor-session=other", "\u00e9=\u00e9", "a".repeat(5_000)];
    for (const [who, signIn] of Object.entries(CALLERS).slice(2)) {
      const cookie = signIn();
      const usual = (await server.ask({ url: "/api/auth/me", headers: { cookie } })).text;
      expect(usual, who).toMatch(/"(user":\{|canEdit":true)/);
      for (const pair of [...more, more.join("; ")]) expect((await server.ask({ url: "/api/auth/me", headers: { cookie: `${cookie}; ${pair}` } })).text, `${who} with ${pair}`).toBe(usual);
    }
  });
});
