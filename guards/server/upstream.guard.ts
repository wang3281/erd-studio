import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { askAIWithApp, startServer, VALID_BODIES, type Server, type Settings } from "../product/server";
import { expectNoFaults, internet, newFolder, openBodies, readTables, respond, unreachable } from "./outside";
import "./work";

const CANARY = "canary-from-outside";
const TYPES = ["application/json", "text/html; charset=utf-8", "text/event-stream", undefined];
const STATUSES = [200, 201, 202, 204, 206, 301, 302, 304, 307, 400, 401, 402, 403, 404, 408, 413, 418, 422, 429, 451, 500, 502, 503, 504, 520, 599];
const ENDS = ["ends", "stops", "breaks", "never ends"] as const;
/** Bodies that no caller can use, whatever it asked for. */
const USELESS = ["", " ", `<!DOCTYPE html><script>"${CANARY}"</script>`, CANARY, `"${CANARY}"`, `["${CANARY}"]`, "null", "7", `{"a":"${CANARY}"`, `data: {"a":"${CANARY}"}\n\n`, `a=${CANARY}`, JSON.stringify([CANARY.repeat(200_000)])];
const headersOf = (type?: string): Record<string, string> => ({ ...(type === undefined ? {} : { "content-type": type }), "x-request-id": CANARY, "set-cookie": `a=${CANARY}`, "www-authenticate": CANARY, location: `https://${CANARY}.example` });

// Waiting is not the point of these guards, so every wait for the internet ends soon.
const { timeout } = AbortSignal;
AbortSignal.timeout = (milliseconds) => timeout.call(AbortSignal, Math.min(milliseconds, 40));

let server: Server;
let file: string;
const start = async (settings: Settings = {}) => {
  file = join(newFolder(), "erd.db");
  server = await startServer({ dbPath: file, litellmBaseUrl: "http://ai.example/v1", githubOAuthClientId: "id", githubOAuthClientSecret: "secret", aiUpstreamTimeoutMs: 40, aiRateLimitMax: 1e6, aiMaxConcurrentRequests: 1e6, oauthRateLimitPoints: 1e6, ...settings });
};
beforeEach(() => start());
afterEach(() => server.stop());

const ROUTE = { method: "POST", url: "/api/ai/chat/completions" };
const ask = (body: unknown = VALID_BODIES["POST /api/ai/chat/completions"]) => server.ask({ ...ROUTE, body, headers: { cookie: server.signIn("admin") } });

/** Either a complete JSON object of the provider arrives, or a message of our own, which says that it was the provider. */
it("Every answer of the AI provider becomes JSON of its own or an error of ours", async () => {
  const good = JSON.stringify({ choices: [{ message: { content: "ä\u2028😀</script>" } }], n: 1e21, "__proto__": 1 });
  const cases = [
    ...STATUSES.flatMap((status) => [good, USELESS[2]].flatMap((body) => TYPES.map((type) => ({ status, type, body, end: "ends" as const })))),
    ...STATUSES.flatMap((status) => ENDS.map((end) => ({ status, type: TYPES[0], body: `{"a":"${CANARY}"`, end }))),
    ...[good, ...USELESS].flatMap((body) => TYPES.map((type) => ({ status: 200, type, body, end: "ends" as const }))),
    ...ENDS.slice(1).map((end) => ({ status: 200, type: TYPES[0], body: good, end })),
  ];
  expectAtLeast(300, "answers", cases.length);
  internet.answer = ({ text }) => {
    const index = Number(/"content":"(\d+)"/.exec(text)![1]);
    const { status, type, body, end } = cases[index];
    return respond(String(index), status, headersOf(type), body, end);
  };
  const faults: string[] = [];
  await Promise.all(cases.map(async ({ status, type, body, end }, index) => {
    const answer = await ask({ messages: [{ role: "user", content: String(index) }] });
    const label = `${status} ${type} ${JSON.stringify(body.slice(0, 40))} that ${end}`;
    if (!answer.headers["content-type"]?.startsWith("application/json")) faults.push(`${label}: the answer is ${answer.headers["content-type"]}`);
    const isGood = status >= 200 && status < 300 && ![204, 205].includes(status) && body === good && end === "ends";
    if (isGood ? answer.status !== status || JSON.stringify(JSON.parse(answer.text)) !== JSON.stringify(JSON.parse(good)) : answer.status !== 502 && answer.status !== 504) faults.push(`${label}: ${answer.status} ${answer.text.slice(0, 60)}`);
    if (!isGood && JSON.stringify([answer.headers, answer.text]).includes(CANARY)) faults.push(`${label}: its text is in the answer`);
    if (openBodies.has(String(index))) faults.push(`${label}: its connection stays open`);
  }));
  expectNoFaults(faults);
  for (const code of ["ENOTFOUND", "ECONNREFUSED", "ECONNRESET", "UND_ERR_CONNECT_TIMEOUT", "CERT_HAS_EXPIRED"]) {
    internet.answer = () => unreachable(code);
    expect((await ask()).status, code).toBe(502);
  }
  internet.answer = () => new Promise(() => {});
  expect((await ask()).status, "no answer at all").toBe(504);
});

/** All parameters that the documentation of the provider has, in a form that costs more or does more. */
const PARAMETERS: Record<string, unknown> = {
  audio: { voice: "alloy" }, best_of: 9, frequency_penalty: 2, function_call: "auto", functions: [{ name: "f" }], logit_bias: { 1: 100 }, logprobs: true, max_completion_tokens: 1e9, metadata: { a: "b" },
  modalities: ["audio"], n: 100, parallel_tool_calls: true, prediction: { type: "content", content: "a" }, presence_penalty: 2, prompt_cache_key: "a", reasoning_effort: "high", safety_identifier: "a", seed: 1, service_tier: "priority",
  stop: ["a"], store: true, stream: true, stream_options: { include_usage: true }, tool_choice: "required", tools: [{ type: "function", function: { name: "f" } }], top_logprobs: 5, top_p: 0.1, user: "a", verbosity: "high", web_search_options: {},
  // What proxies in front of a provider take.
  api_base: "http://evil.example", api_key: "a", base_url: "http://evil.example", custom_llm_provider: "a", fallbacks: ["a"], mock_response: "a", num_retries: 9, extra_body: { a: 1 }, extra_headers: { a: "b" }, timeout: 1e6, caching: true, guardrails: [],
  "__proto__x": 1, constructor: 1,
};

/** The key belongs to the server, so it is used for the questions of the app and for nothing else. */
it("The AI provider gets what the app asks for and nothing more", async () => {
  internet.answer = () => Response.json({});
  const usual = askAIWithApp({ version: 1, name: "shop", entities: [], relations: [], viewport: { x: 0, y: 0, zoom: 1 } }) as Record<string, unknown> & { messages: object[] };
  const sent = async (body: unknown) => {
    internet.requests = [];
    const { status } = await ask(body);
    return internet.requests.length === 1 ? JSON.parse(internet.requests[0].text) as Record<string, unknown> : `refused with ${status}`;
  };
  const plain = await sent(usual);
  expect(plain).toMatchObject({ messages: usual.messages });
  const faults: string[] = [];
  const expectSame = async (what: string, body: unknown) => {
    const other = await sent(body);
    if (typeof other === "string" ? !/refused with 4/.test(other) : JSON.stringify(other) !== JSON.stringify(plain)) faults.push(`${what}: ${JSON.stringify(other).slice(-200)}`);
  };
  for (const [name, value] of Object.entries(PARAMETERS)) await expectSame(name, { ...usual, [name]: value });
  for (const [name, value] of Object.entries({ name: "a", tool_calls: [], function_call: {}, audio: {}, refusal: "a", cache_control: { type: "ephemeral" } })) await expectSame(`${name} in a message`, { ...usual, messages: usual.messages.map((message) => ({ ...message, [name]: value })) });
  for (const max_tokens of [1e9, 1e400, -1, 0, 1.5, "9999999", null, [1e9], {}]) {
    const { max_tokens: allowed } = await sent({ ...usual, max_tokens }) as { max_tokens?: unknown };
    if (allowed !== undefined && !(Number(allowed) >= 1 && Number(allowed) <= 4_096)) faults.push(`max_tokens ${JSON.stringify(max_tokens)}: ${JSON.stringify(allowed)}`);
  }
  for (const model of ["", " ", "a b", "../models", "a?b", "a\nb", "a".repeat(1_000), 1, null, {}, ["a"]]) if (typeof await sent({ ...usual, model }) !== "string") faults.push(`the model ${JSON.stringify(model)}`);
  expectNoFaults(faults);
});

type Step = "token" | "user" | "emails";
const GOOD: Record<Step, unknown> = {
  token: { access_token: "gho_token", token_type: "bearer" },
  user: { id: 4711, login: "ann", name: "Ann", email: null, avatar_url: "https://avatars.example/1" },
  emails: [{ email: "other@mail.example", primary: false, verified: true }, { email: "ann@mail.example", primary: true, verified: true }],
};
const stepOf = (url: string): Step => url.endsWith("/user/emails") ? "emails" : url.endsWith("/user") ? "user" : "token";

/** Signs in with GitHub, where one step gets another answer. Returns what the person sees and what the server then knows. */
async function signIn(changed?: Step, answer?: () => Response | Promise<Response>) {
  internet.answer = ({ url }) => stepOf(url) === changed ? answer!() : Response.json(GOOD[stepOf(url)]);
  const { headers, cookies } = await server.ask({ url: "/api/auth/oauth/github/start" });
  const state = new URL(headers.location!).searchParams.get("state");
  const back = await server.ask({ url: `/api/auth/oauth/github/callback?code=1&state=${state}`, headers: { cookie: cookies[0].split(";")[0] } });
  const cookie = back.cookies.map((each) => each.split(";")[0]).join("; ");
  const me = JSON.parse((await server.ask({ url: "/api/auth/me", headers: { cookie } })).text) as { user: Record<"displayName" | "email" | "avatarUrl", string | null> | null };
  return { back, outcome: me.user ? JSON.stringify([me.user.displayName, me.user.email, me.user.avatarUrl]) : `status ${back.status}`.replace(/50[24]$/, "502 or 504") };
}

/** GitHub can fail in any way. The person is then told so, or signs in with what is known, and nothing odd is kept. */
it("An answer of GitHub that nobody can use counts as no answer", async () => {
  const faults: string[] = [];
  const good = await signIn();
  expect(good.outcome).toContain("ann@mail.example");
  for (const step of ["token", "user", "emails"] as const) {
    await server.stop();
    await start();
    const none = await signIn(step, () => respond("none", 404, {}, "{}"));
    const answers: [string, () => Response | Promise<Response>][] = [
      ...STATUSES.filter((status) => status >= 300).map((status): [string, () => Response] => [`status ${status}`, () => respond("a", status, headersOf("application/json"), JSON.stringify(GOOD[step]))]),
      ...USELESS.map((body): [string, () => Response] => [`body ${JSON.stringify(body.slice(0, 40))}`, () => respond("a", 200, headersOf("application/json"), body)]),
      ...ENDS.slice(1).map((end): [string, () => Response] => [`a body that ${end}`, () => respond("a", 200, headersOf("application/json"), " ", end)]),
      ["no connection", () => unreachable("ECONNRESET")],
      ["silence", () => new Promise(() => {})],
    ];
    for (const [what, answer] of answers) {
      const { back, outcome } = await signIn(step, answer);
      const label = `${step}, ${what}`;
      if (outcome !== none.outcome) faults.push(`${label}: ${outcome} instead of ${none.outcome}`);
      if (JSON.stringify([back.headers, back.text, readTables(file)]).includes(CANARY)) faults.push(`${label}: its text is in the answer or in the database`);
      if (openBodies.size > 0) faults.push(`${label}: its connection stays open`);
      openBodies.clear();
    }
  }
  await expectOnlyKnown("github-answers", faults);
});

it("A field from GitHub that is blank or of another type counts as missing", async () => {
  const faults: string[] = [];
  const { email, ...profile } = GOOD.user as Record<string, unknown>;
  void email;
  const [other, primary] = GOOD.emails as Record<string, unknown>[];
  const fields: [Step, string, (more: object, without?: string) => unknown][] = [
    ["token", "access_token", (more) => more],
    ...["id", "login", "name", "avatar_url"].map((name): [Step, string, (more: object) => unknown] => ["user", name, (more) => ({ ...profile, [name]: undefined, ...more })]),
    ["user", "email", (more) => ({ ...profile, ...more })],
    ...["email", "primary", "verified"].map((name): [Step, string, (more: object) => unknown] => ["emails", name, (more) => [other, { ...primary, [name]: undefined, ...more }]]),
  ];
  for (const [step, name, make] of fields) {
    await server.stop();
    await start();
    const { outcome: expected } = await signIn(step, () => Response.json(make({})));
    for (const value of [null, "", " ", "\n\t", "\u00a0", [], {}, [null], { a: 1 }, ...(name === "primary" || name === "verified" ? ["true", 1] : [true]), ...(name === "id" ? [1.5, 1e300] : [0, 7])]) {
      const { outcome } = await signIn(step, () => Response.json(make({ [name]: value })));
      if (outcome !== expected) faults.push(`${name} of ${step} is ${JSON.stringify(value)}: ${outcome} instead of ${expected}`);
    }
  }
  for (const item of [null, 1, "a", [], {}]) expect((await signIn("emails", () => Response.json([item, primary]))).outcome, `a list with ${JSON.stringify(item)}`).toContain("ann@mail.example");
  await expectOnlyKnown("github-fields", faults);
});

/** A browser opens these addresses as pages, so an answer for programs is a dead end there. */
it("Who follows a link to sign in gets back to the app, whatever happens", async () => {
  const faults: string[] = [];
  const pages = { start: "/api/auth/oauth/github/start", back: "/api/auth/oauth/github/callback" };
  const look = async (what: string, call: Parameters<Server["ask"]>[0]) => {
    const { status, headers } = await server.ask(call);
    if (!(status >= 300 && status < 400 && headers.location) && !headers["content-type"]?.startsWith("text/html")) faults.push(`${what}: ${status} as ${headers["content-type"]}`);
  };
  expect(server.routes.filter(({ method, url }) => method === "GET" && /oauth/.test(url)).map(({ url }) => url).sort()).toEqual(Object.values(pages).sort());
  await look("a new sign-in", { url: pages.start });
  await look("a sign-in that the person cancels", { url: `${pages.back}?error=access_denied&state=a` });
  await look("a link from the history", { url: `${pages.back}?code=1&state=a` });
  await look("a link without anything", { url: pages.back });
  for (const step of ["token", "user"] as const) {
    const { back } = await signIn(step, () => Response.json({}, { status: 503 }));
    if (back.status !== 302) faults.push(`GitHub fails at ${step}: ${back.status} as ${back.headers["content-type"]}`);
  }
  await server.stop();
  await start({ githubOAuthClientId: undefined, oauthRateLimitPoints: 1 });
  await look("a sign-in that is switched off", { url: pages.start });
  await look("too many sign-ins", { url: pages.start });
  await expectOnlyKnown("sign-in-dead-ends", faults);
});
