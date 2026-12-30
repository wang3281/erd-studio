import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { expectAtLeast } from "../lib/known";
import { createRandom } from "../lib/random";
import { PASSWORDS, runProgram, startServer, type Server } from "../product/server";
import { expectNoFaults, internet, newFolder } from "./outside";
import "./work";

let server: Server;
let account = "";
internet.answer = ({ url }) => Response.json(url.endsWith("/user") ? { id: account, login: account, email: `${account}@mail.example` } : { access_token: "token" });
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2030-01-01T00:00:00Z") });
  server = await startServer({ dbPath: join(newFolder(), "erd.db"), githubOAuthClientId: "id", githubOAuthClientSecret: "secret", oauthRateLimitPoints: 1e6 });
});
afterEach(async () => { await server.stop(); vi.useRealTimers(); });

interface Person { role: string | null; user: string | null }
const NOBODY: Person = { role: null, user: null };
const whoIs = async (cookie: string): Promise<Person> => {
  const { editorRole, user } = JSON.parse((await server.ask({ url: "/api/auth/me", headers: { cookie } })).text) as { editorRole: string | null; user: { displayName: string } | null };
  return { role: editorRole, user: user?.displayName ?? null };
};

/** Keeps cookies like a browser, and remembers each one that the server has replaced or taken back. */
class Browser {
  person = NOBODY;
  readonly cookies = new Map<string, { value: string; until: number }>();
  readonly old: string[] = [];
  constructor(readonly address: string) {}

  get cookie(): string {
    for (const [name, { until }] of this.cookies) if (until <= Date.now()) this.cookies.delete(name);
    return [...this.cookies].map(([name, { value }]) => `${name}=${value}`).join("; ");
  }
  async ask(method: string, url: string, body?: object) {
    const answer = await server.ask({ method, url, body, from: this.address, headers: { cookie: this.cookie } });
    for (const text of answer.cookies) {
      const [, name, value, age] = /^([^=]+)=([^;]*).*?Max-Age=(\d+)/.exec(text)!;
      const previous = this.cookies.get(name);
      if (previous && !name.includes("flow")) this.old.push(`${name}=${previous.value}`);
      this.cookies.delete(name);
      if (Number(age) > 0) this.cookies.set(name, { value, until: Date.now() + Number(age) * 1_000 });
    }
    return answer;
  }
}

const ACTIONS: [what: string, act: (browser: Browser) => Promise<unknown>, next: (person: Person) => Person][] = [
  ...(["editor", "admin"] as const).map((role): typeof ACTIONS[number] =>
    [`signs in as ${role}`, (browser) => browser.ask("POST", "/api/auth/login", { password: PASSWORDS[role] }), (person) => ({ ...person, role })]),
  ["tries a wrong password", (browser) => browser.ask("POST", "/api/auth/login", { password: "wrong" }), (person) => person],
  ...["ann", "bob"].map((user): typeof ACTIONS[number] => [`signs in with GitHub as ${user}`, async (browser) => {
    account = user;
    const start = await browser.ask("GET", "/api/auth/oauth/github/start");
    return browser.ask("GET", `/api/auth/oauth/github/callback?code=1&state=${new URL(start.headers.location!).searchParams.get("state")}`);
  }, (person) => ({ ...person, user })]),
  ["comes back from GitHub with a wrong state", (browser) => browser.ask("GET", "/api/auth/oauth/github/callback?code=1&state=wrong"), (person) => person],
  ["stops editing", (browser) => browser.ask("POST", "/api/auth/editor/logout"), (person) => ({ ...person, role: null })],
  ["signs out", (browser) => browser.ask("POST", "/api/auth/logout"), () => NOBODY],
  // An editor stays signed in for 8 hours and a GitHub user for 30 days, as far as the documentation and the cookies say.
  ["comes back an hour later", async () => vi.setSystemTime(Date.now() + 3_600_000), (person) => person],
];

/** Each browser is who it signed in as, and a cookie that the server took back is worth nothing to who has copied it. */
it("A session lives until it is replaced or ended, in its own browser only", async () => {
  const random = createRandom(7);
  const faults: string[] = [];
  let replaced = 0;
  for (let walk = 0; walk < 12; walk++) {
    const browsers = ["203.0.113.1", "203.0.113.2"].map((address) => new Browser(address));
    const story: string[] = [];
    vi.setSystemTime(Date.now() + 3_600_000);
    for (let step = 0; step < 25; step++) {
      const browser = random.pick(browsers);
      const [what, act, next] = random.pick(ACTIONS);
      await act(browser);
      browser.person = next(browser.person);
      story.push(`${browser.address} ${what}`);
      for (const each of browsers) {
        if (!each.cookie.includes("editor-session")) each.person = { ...each.person, role: null };
        const person = await whoIs(each.cookie);
        if (JSON.stringify(person) !== JSON.stringify(each.person)) faults.push(`${each.address} is ${JSON.stringify(person)} instead of ${JSON.stringify(each.person)} after: ${story.slice(-3).join(", ")}`);
        for (const cookie of each.old) if (JSON.stringify(await whoIs(cookie)) !== JSON.stringify(NOBODY)) faults.push(`an old cookie of ${each.address} still works after: ${story.slice(-3).join(", ")}`);
        replaced += each.old.length;
        each.old.length = 0;
      }
    }
  }
  expectAtLeast(50, "cookies that were replaced", replaced);
  expectNoFaults(faults);
});

/** Who changes a password wants everybody out who came in with the old one, and nobody else. */
it("A session outlives a restart as long as its password stays", async () => {
  vi.useRealTimers();
  const folder = newFolder();
  const settings = { EDIT_PASSWORD: "one", ADMIN_PASSWORD: "two" };
  let program = await runProgram(settings, folder);
  const cookies = await Promise.all(["one", "two"].map(async (password) => (await program.server!.ask({ method: "POST", url: "/api/auth/login", body: { password } })).cookies[0]));
  const roles = async (now: Record<string, string | undefined>) => {
    await program.stop();
    program = await runProgram(now, folder);
    return Promise.all(cookies.map(async (cookie) => (JSON.parse((await program.server!.ask({ url: "/api/auth/me", headers: { cookie } })).text) as { editorRole: string | null }).editorRole));
  };
  expect(await roles(settings)).toEqual(["editor", "admin"]);
  expect(await roles({ ...settings, EDIT_PASSWORD: "three" })).toEqual([null, "admin"]);
  expect(await roles({ ...settings, ADMIN_PASSWORD: undefined })).toEqual([null, null]);
  expect(await roles(settings), "sessions that have ended once stay ended").toEqual([null, null]);
  await program.stop();
});
