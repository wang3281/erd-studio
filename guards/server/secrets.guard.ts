import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { expectAtLeast } from "../lib/known";
import { PASSWORDS, printed, runProgram, startServer, type Answer, type Server, type Settings } from "../product/server";
import { expectNoFaults, internet, newFolder, respond, unreachable } from "./outside";
import { resetWork, work } from "./work";

/** Only letters, so that no way to write it down changes it. The first ten say which one it is. */
const S = Object.fromEntries(["editor", "admin", "key", "github", "address", "guess", "code", "state", "token"].map((name) => [name, `Zq${name}Canary${name}Qz`]));

/** What the internet can do while a secret is on its way to it. */
const FAILURES: (() => Response | Promise<Response>)[] = [
  () => Response.json({ id: 1, login: "ann", access_token: S.token }), () => unreachable("ECONNREFUSED"), () => respond("a", 401, { "content-type": "application/json" }, "{}"),
  () => respond("a", 500, {}, "no"), () => respond("a", 200, {}, "<html>"), () => respond("a", 200, {}, "{", "breaks"),
];

/** Uses everything that takes a secret, rightly and wrongly, and returns all answers. */
async function useAll(server: Server): Promise<Answer[]> {
  const answers: Answer[] = [];
  const ask = async (...[call]: Parameters<Server["ask"]>) => { answers.push(await server.ask(call)); return answers.at(-1)!; };
  const cookies: string[] = [];
  for (const password of [S.editor, S.admin, S.guess]) {
    const { cookies: [cookie] } = await ask({ method: "POST", url: "/api/auth/login", body: { password } });
    if (cookie) cookies.push(cookie.split(";")[0]);
  }
  for (const failure of FAILURES) {
    internet.answer = ({ url }) => failure === FAILURES[0] && !url.includes("github") ? Response.json({ choices: [] }) : failure();
    for (const cookie of cookies) await ask({ method: "POST", url: "/api/ai/chat/completions", headers: { cookie }, body: { messages: [{ role: "user", content: "hello" }] } });
    const { headers, cookies: [flow] } = await ask({ url: "/api/auth/oauth/github/start" });
    // Where the browser goes next. Its address names the state, which is what this answer is for.
    answers.pop();
    const state = URL.parse(headers.location ?? "")?.searchParams.get("state");
    for (const [code, given] of [[S.code, S.state], ["", S.state], [S.code, state]]) await ask({ url: `/api/auth/oauth/github/callback?code=${code}&state=${given}`, headers: { cookie: flow?.split(";")[0] } });
  }
  for (const headers of [{ authorization: `Bearer ${S.guess}` }, { cookie: `erd-session=${S.guess}; erd-editor-session=${S.guess}` }]) await ask({ url: "/api/projects", headers });
  return answers;
}

const readFolder = (folder: string) => readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => readFileSync(join(entry.parentPath, entry.name), "latin1")).join("\n");
/** The texts in which a secret would be found, also in the forms that headers and addresses use. */
const holds = (text: string, value: string) => [value, Buffer.from(value).toString("base64").slice(4, -4), value.slice(0, 10)].some((form) => text.toLowerCase().includes(form.toLowerCase()));

const KEYS = [S.key, `${S.key}\nsecond`, `${S.key}\u20ac`, `\u00e9 ${S.key}`];
const ADDRESSES = ["http://ai.example/v1", ...["http://", "https://", "ftp://", "", "//", "HTTP://"].flatMap((scheme) => [`${scheme}somebody:${S.address}@ai.example/v1`, `${scheme}${S.address}@ai.example:99999`]),
  `http://ai.example/v1?key=${S.address}`, `http://ai.example/#${S.address}`, `http://ai example/${S.address}`];

it("No log, answer or file of the server holds a secret", async () => {
  const faults: string[] = [];
  let ran = 0;
  const look = (label: string, places: Record<string, string>) => {
    for (const [place, text] of Object.entries(places)) for (const [name, value] of Object.entries(S)) if (holds(text, value)) faults.push(`${label}: the ${name} is in ${place}`);
  };
  const cases: [LITELLM_BASE_URL: string, LITELLM_API_KEY: string][] = [...KEYS.map((key): [string, string] => [ADDRESSES[0], key]), ...ADDRESSES.map((address): [string, string] => [address, S.key])];
  for (const [LITELLM_BASE_URL, LITELLM_API_KEY] of cases) {
    const label = JSON.stringify([LITELLM_BASE_URL, LITELLM_API_KEY]);
    const folder = newFolder();
    const env = { EDIT_PASSWORD: S.editor, ADMIN_PASSWORD: S.admin, LITELLM_BASE_URL, LITELLM_API_KEY, GITHUB_OAUTH_CLIENT_ID: "id", GITHUB_OAUTH_CLIENT_SECRET: S.github, LOG_LEVEL: "trace" };
    const program = await runProgram(env, folder);
    const answers = program.server ? await useAll(program.server) : [];
    await program.stop();
    look(label, { "the log": program.output, "an answer": JSON.stringify(answers), "a file": readFolder(folder) });

    // The start refuses some of these. Whoever builds the server without it must not lose a secret either.
    const settings: Settings = { logger: true, logLevel: "trace", editPassword: S.editor, adminPassword: S.admin, litellmBaseUrl: LITELLM_BASE_URL, litellmApiKey: LITELLM_API_KEY, githubOAuthClientId: "id", githubOAuthClientSecret: S.github };
    const firstLine = printed.length;
    const server = await startServer(settings);
    const direct = await useAll(server);
    await server.stop();
    ran += direct.length;
    const log = printed.slice(firstLine).join("");
    expect(log, "the log").toContain("incoming request");
    look(`${label} without the start`, { "the log": log, "an answer": JSON.stringify(direct) });
  }
  // A mistake in the settings is no reason to print another one of them.
  for (const APP_BASE_URL of ADDRESSES.slice(1)) {
    const { output, stop } = await runProgram({ EDIT_PASSWORD: S.editor, ADMIN_PASSWORD: S.admin, APP_BASE_URL }, newFolder());
    await stop();
    look(APP_BASE_URL, { "the log": output });
  }
  expectAtLeast(500, "answers", ran);
  expectNoFaults(faults);
});

/** How long a comparison takes must not tell how much of a guess is right, not even its length. */
it("Every guess of a secret is compared with the same work", async () => {
  const server = await startServer({ githubOAuthClientId: "id", githubOAuthClientSecret: "secret", oauthRateLimitPoints: 1e6 });
  const compared = async (call: Parameters<Server["ask"]>[0]) => {
    resetWork();
    const { status } = await server.ask(call);
    return `${status}, ${work.passwordHashes} hashes, compared ${work.comparisons.join()}`;
  };
  const guesses = (right: string) => ["", "a", right.slice(0, -1), `${right}a`, right.toUpperCase(), right.replace(/.$/, "\u0000"), "\u00e9".repeat(right.length), "a".repeat(right.length), "a".repeat(3_000)];
  const logins = new Set<string>();
  for (const [index, password] of [...guesses(PASSWORDS.editor), ...guesses(PASSWORDS.admin)].entries()) logins.add(await compared({ method: "POST", url: "/api/auth/login", from: `203.0.113.${index}`, body: { password } }));
  const states = new Set<string>();
  const { headers, cookies: [flow] } = await server.ask({ url: "/api/auth/oauth/github/start" });
  const state = new URL(headers.location!).searchParams.get("state")!;
  for (const guess of guesses(state).slice(1)) states.add(await compared({ url: `/api/auth/oauth/github/callback?code=1&state=${encodeURIComponent(guess)}`, headers: { cookie: flow.split(";")[0] } }));
  await server.stop();
  for (const outcomes of [logins, states]) {
    expect([...outcomes]).toHaveLength(1);
    // The same number of bytes on both sides, and at least one comparison that Node promises to be even.
    expect([...outcomes][0]).toMatch(/compared (\d+):\1(,|$)/);
  }
});
