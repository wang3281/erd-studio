import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expectAtLeast } from "../lib/known";
import { createRandom } from "../lib/random";
import { createLimiter, emptyProject, PASSWORDS, startServer, VALID_BODIES, type Call, type Route, type Server } from "../product/server";
import { expectNoFaults, internet, respond } from "./outside";
import { resetWork, work } from "./work";

/** More than anybody needs in a minute, and more than one client may cost. */
const MANY = 700;
const LARGE = 100_000;
let server: Server;
let isProviderSlow = false;
let running = 0;
let mostRunning = 0;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-01-01T00:00:00Z") });
  server = await startServer({ projectReadAccess: "public", litellmBaseUrl: "http://provider.example/v1", githubOAuthClientId: "id", githubOAuthClientSecret: "secret" });
  for (const name of ["shop", "large"]) {
    await server.ask({ method: "PUT", url: `/api/projects/${name}`, body: { schema: emptyProject(name, { note: name === "large" ? "x".repeat(LARGE) : "" }) }, headers: { cookie: server.signIn("editor") } });
  }
  isProviderSlow = false;
  mostRunning = 0;
  internet.requests.length = 0;
  internet.answer = async () => {
    mostRunning = Math.max(mostRunning, ++running);
    if (isProviderSlow) for (let i = 0; i < 50; i++) await new Promise(setImmediate);
    running--;
    return respond("provider", 200, { "content-type": "application/json" }, "{}");
  };
});
afterEach(async () => { await server.stop(); vi.useRealTimers(); });

const CALLERS = ["nobody", "github with AI", "editor", "admin"] as const;
const nameOf = ({ method, url }: Route) => `${method} ${url}`;
const routes = () => server.routes.filter(({ method }) => method !== "HEAD");
const cookieOf = (who: (typeof CALLERS)[number]) => (who === "nobody" ? undefined : server.signIn(who));
/** A request that asks the route for the most it can do. A visitor does not know the password. */
const fill = (route: Route, i = 0): Call => {
  const body = VALID_BODIES[nameOf(route)];
  return {
    method: route.method, url: route.url.replace(":name", "large"),
    body: route.url.endsWith("/login") ? { password: `guess ${i}` } : route.url.includes("/presence/") ? { clientId: `client-${"0".repeat(12)}${i}` } : route.method === "GET" ? undefined : body,
  };
};
const throughProxy = (address: string) => ({ from: "127.0.0.1", headers: { "x-forwarded-for": address } });

describe("What one client can ask for", () => {
  /** Law: nobody makes the server do costly work more often than a person could want in a minute. */
  it("ends before it gets expensive", async () => {
    const faults: string[] = [];
    let costly = 0;
    for (const route of routes()) {
      for (const who of CALLERS) {
        const cookie = cookieOf(who);
        resetWork();
        internet.requests.length = 0;
        let sent = 0;
        let i = 0;
        for (; i < 200; i++) {
          const { status, bytes, cookies } = await server.ask({ ...fill(route, i), headers: { cookie } });
          if (bytes.length >= LARGE) sent++;
          // Somebody who has signed in is known. What he costs is his own business.
          if (cookies.some((text) => text.startsWith("erd-editor-session=") && !text.includes("Max-Age=0"))) break;
          if (status === 429) break;
        }
        const costs = { "requests to others": internet.requests.length, "password hashes": work.passwordHashes, "large answers to visitors": who === "editor" || who === "admin" ? 0 : sent };
        for (const [what, count] of Object.entries(costs)) {
          if (count > 0) costly++;
          if (count > 150) faults.push(`${nameOf(route)} by ${who}: ${count} ${what}`);
        }
      }
    }
    expectAtLeast(4, "costly routes", costly);
    expectNoFaults(faults);
  });

  /** Law: a limit holds for a client whatever address of its network it uses, and for nobody else. */
  it("is counted for its whole network, and for nobody else", async () => {
    const CLIENTS = {
      "IPv4": { own: "203.0.113.7", same: ["203.0.113.7", "::ffff:203.0.113.7", "::ffff:cb00:7107"], others: ["203.0.113.8", "198.51.100.1", "2001:db8:9::1"] },
      "IPv6": { own: "2001:db8:1:1::1", same: ["2001:db8:1:1::2", "2001:DB8:1:1:ffff:ffff:ffff:ffff", "2001:0db8:0001:0001::0001"], others: ["2001:db8:2:1::1", "2001:db8:1:2::1", "203.0.113.7"] },
    };
    const faults: string[] = [];
    let limited = 0;
    const withoutLimit = new Set<Route>();
    for (const route of routes()) {
      for (const [kind, { own, same, others }] of Object.entries(CLIENTS)) {
        if (withoutLimit.has(route)) continue;
        for (const way of [(address: string) => ({ from: address, headers: {} }), throughProxy]) {
          vi.setSystemTime(Date.now() + 3_600_000);
          const who = route.url.includes("/ai/") ? "admin" : "nobody";
          const ask = async (address: string, i = 0) => {
            const { from, headers } = way(address);
            return (await server.ask({ ...fill(route, i), from, headers: { ...headers, cookie: cookieOf(who) } })).status;
          };
          let i = 0;
          while (i < MANY && await ask(own, i) !== 429) i++;
          if (i === MANY) { withoutLimit.add(route); break; }
          limited++;
          for (const address of same) if (await ask(address) !== 429) faults.push(`${nameOf(route)}, ${kind}: ${address} counts as another client than ${own}`);
          for (const address of others) if (await ask(address) === 429) faults.push(`${nameOf(route)}, ${kind}: ${address} is refused because of ${own}`);
        }
      }
    }
    expectAtLeast(5 * 4, "limits", limited);
    expectNoFaults(faults);
  });

  /** Law: requests at the same moment are answered like ones in a row, or asked to come back in a moment. */
  it("is the same all at once as one after the other, but for a moment", async () => {
    const faults: string[] = [];
    for (const route of routes()) {
      for (const who of CALLERS) {
        const call = { ...fill(route), headers: { cookie: cookieOf(who) } };
        if (route.url.endsWith("/login")) call.body = { password: who === "admin" ? PASSWORDS.admin : PASSWORDS.editor };
        // In a row from one address, at once from another, so that neither uses up the limit of the other.
        const usual = new Set<number>();
        for (let i = 0; i < 30; i++) usual.add((await server.ask({ ...call, from: "203.0.113.1", headers: route.url.includes("/ai/") ? { cookie: cookieOf(who) } : call.headers })).status);
        isProviderSlow = true;
        const answers = await Promise.all(Array.from({ length: 30 }, () => server.ask({ ...call, from: "203.0.113.2" })));
        isProviderSlow = false;
        for (const { status, headers } of answers) {
          if (!usual.has(status) && !(status === 503 && Number(headers["retry-after"]) > 0)) faults.push(`${nameOf(route)} by ${who}: ${status} instead of ${[...usual]}`);
        }
      }
    }
    expect(mostRunning, "requests to the AI provider at the same time").toBeGreaterThan(1);
    // The README says 8.
    expect(mostRunning, "requests to the AI provider at the same time").toBeLessThanOrEqual(8);
    expectNoFaults(faults);
  });

  /** Law: a visitor cannot take the place of others in the list of who is there. */
  it("leaves room for others", async () => {
    const presence = routes().filter(({ url }) => url.includes("/presence/"));
    expectAtLeast(1, "lists of who is there", presence.length);
    for (const route of presence) {
      for (let i = 0; i < 100; i++) await server.ask({ ...fill(route, i), from: "203.0.113.1" });
      for (const from of ["203.0.113.2", "2001:db8::1"]) {
        const { members } = JSON.parse((await server.ask({ ...fill(route, 1_000), from })).text) as { members: { self: boolean }[] };
        expect(members.some(({ self }) => self), `${from} is in the list`).toBe(true);
      }
    }
  });
});

describe("Guessing a password", () => {
  /**
   * Law: only wrong passwords that were compared count, each for one minute. The
   * model knows nothing but the answers, and learns the limits by reaching them.
   */
  it("is limited by the wrong ones of the last minute, and by nothing else", async () => {
    const logIn = async (address: string, isRight: boolean) => (await server.ask({ method: "POST", url: "/api/auth/login", body: { password: isRight ? PASSWORDS.editor : "wrong" }, ...throughProxy(address) })).status;
    const countUntilRefused = async (address: (i: number) => string) => {
      vi.setSystemTime(Date.now() + 3_600_000);
      let i = 0;
      while (i < MANY && await logIn(address(i), false) === 401) i++;
      return i;
    };
    const perClient = await countUntilRefused(() => "203.0.113.1");
    const perNetwork = await countUntilRefused((i) => `2001:db8:1:${i}::1`);
    expect(perClient).toBeLessThanOrEqual(20);
    expect(perNetwork).toBeLessThanOrEqual(100);
    vi.setSystemTime(Date.now() + 3_600_000);

    const random = createRandom(2);
    const wrong: { client: string; network: string; at: number }[] = [];
    const faults: string[] = [];
    let refused = 0;
    for (let i = 0; i < 3_000; i++) {
      vi.setSystemTime(Date.now() + random.pick([0, 0, 0, 1, 50, 400, 1_500]) + (i % 500 === 0 ? 70_000 : 0));
      const network = `2001:db8:${random.below(2)}`;
      const client = `${network}:${random.below(random.pick([3, 14]))}`;
      const now = Date.now();
      const recent = wrong.filter(({ at }) => at >= now - 60_000);
      const isRight = random.below(5) === 0;
      const status = await logIn(`${client}::${random.below(9)}`, isRight);
      const ofClient = recent.filter((entry) => entry.client === client).length;
      const ofNetwork = recent.filter((entry) => entry.network === network).length;
      if (isRight && status !== 200) refused++;
      if (isRight && status !== 200 && ofClient < perClient && ofNetwork < perNetwork) faults.push(`step ${i}: the right password gets ${status} after ${ofClient} wrong ones of this client and ${ofNetwork} of its network`);
      if (status === 401) wrong.push({ client, network, at: now });
      // A window that starts with the first attempt lets twice as many through at its edge.
      if (ofClient > 2 * perClient || ofNetwork > 2 * perNetwork) faults.push(`step ${i}: ${ofClient} wrong ones of a client, ${ofNetwork} of a network`);
    }
    expectAtLeast(50, "refusals", refused);
    expectNoFaults(faults);
  });

  /** Law: the limiter answers like a plain list of all attempts, but keeps no more of them than it may. */
  it("is counted right with little memory", () => {
    const random = createRandom(3);
    const faults: string[] = [];
    for (let round = 0; round < 40; round++) {
      let now = 0;
      const maxAttempts = 1 + random.below(3);
      const maxEntries = 5 + random.below(5);
      const windowMs = 100;
      const limiter = createLimiter({ windowMs, maxAttempts, maxEntries, now: () => now });
      const attempts = new Map<string, { count: number; until: number }>();
      const alive = (key: string) => { const entry = attempts.get(key); return entry && now <= entry.until ? entry : undefined; };
      for (let i = 0; i < 400; i++) {
        now += random.pick([0, 0, 1, 5, 20]);
        const live = [...attempts.keys()].filter(alive);
        const key = random.pick(live.length >= maxEntries ? live : [...live, `client ${round} ${i}`, `client ${round} ${i + 1}`]);
        const entry = alive(key);
        const step = `round ${round}, step ${i}`;
        const action = random.below(5);
        if (action < 3) {
          const isAllowed = (entry?.count ?? 0) < maxAttempts;
          if (limiter.check(key) !== isAllowed) faults.push(`${step}: ${isAllowed ? "refused" : "allowed"} after ${entry?.count ?? 0} attempts`);
          if (entry && isAllowed) entry.count++;
          else if (!entry) attempts.set(key, { count: 1, until: now + windowMs });
        } else if (action === 3 && entry) {
          limiter.release(key);
          if (--entry.count === 0) attempts.delete(key);
        } else if (limiter.isBlocked(key) !== (entry?.count ?? 0) >= maxAttempts) faults.push(`${step}: ${entry?.count ?? 0} attempts count as ${limiter.isBlocked(key) ? "too many" : "few"}`);
        if (limiter.size() > maxEntries) faults.push(`${step}: ${limiter.size()} clients are remembered`);
      }
    }
    expectNoFaults(faults);
    const limiter = createLimiter({ windowMs: 60_000, maxAttempts: 10, now: () => 0 });
    for (let i = 0; i < 100_000; i++) limiter.check(`client ${i}`);
    expect(limiter.size(), "clients that are remembered").toBeLessThan(50_000);
  });
});
