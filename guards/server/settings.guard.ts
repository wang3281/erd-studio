import { parseEnv } from "node:util";
import { beforeAll, expect, it } from "vitest";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { readFromRepository } from "../product/server";
import { ALL_ON, findDifferences, names, observe, type Env, type Outcome } from "./observe";

/** For each setting a useful value that is not its default, and what else it needs. */
const USES: Record<string, [value: string, others?: Env]> = {
  EDIT_PASSWORD: ["other"], ADMIN_PASSWORD: ["other"], PROJECT_READ_ACCESS: ["public"], EDITOR_SESSION_TTL_HOURS: ["3"],
  APP_BASE_URL: ["https://erd.example/app"], COOKIE_SECURE: ["true"], DB_PATH: ["other.db"], HOST: ["0.0.0.0"], PORT: ["8080"],
  TRUST_PROXY: ["10.0.0.5"], AI_PROVIDER: ["codex"], LITELLM_BASE_URL: ["https://other.example"], LITELLM_API_KEY: ["other"],
  LITELLM_MODEL: ["ours"], CODEX_MODEL: ["ours", { AI_PROVIDER: "codex" }], AI_RATE_LIMIT_MAX: ["15"], AI_RATE_LIMIT_WINDOW_MS: ["30000"],
  AI_MAX_CONCURRENT_REQUESTS: ["3"], AI_MAX_TOKENS: ["1000"], GITHUB_OAUTH_CLIENT_ID: ["other"], GITHUB_OAUTH_CLIENT_SECRET: ["other"],
  LOG_LEVEL: ["error"], NODE_ENV: ["production"],
};
/** The settings that take one of a few words. */
const WORDS: Record<string, string[]> = {
  PROJECT_READ_ACCESS: ["public", "private"], AI_PROVIDER: ["codex", "litellm"], LOG_LEVEL: ["error", "warn"], TRUST_PROXY: ["false", "loopback", "uniquelocal"],
  COOKIE_SECURE: ["false"], NODE_ENV: ["production"],
};

const table = [...readFromRepository("server/README.md").matchAll(/^\| `([A-Z_]+)` \| (.+?) \|/gm)].map(([, name, preset]) => ({ name, preset }));
const example = readFromRepository("server/.env.example");
const documented = new Set([...table.map(({ name }) => name), ...[...example.matchAll(/^(?:# )?([A-Z_]+)=/gm)].map(([, name]) => name)]);

const withSetting = (name: string, value: string | undefined): Env => ({ ...ALL_ON, ...USES[name]?.[1], [name]: value });
const outcomes = new Map<string, Promise<Outcome>>();
/** The same settings give the same server, so each of them starts once. */
const see = (settings: Env): Promise<Outcome> => {
  const key = JSON.stringify(settings);
  if (!outcomes.has(key)) outcomes.set(key, observe(settings));
  return outcomes.get(key)!;
};
/** Faults of a value that must work like another one, unless the start says that this setting is wrong. */
async function compare(name: string, value: string, other: string | undefined): Promise<string[]> {
  const outcome = await see(withSetting(name, value));
  if (names(outcome, name)) return [];
  const differences = findDifferences(outcome, await see(withSetting(name, other)));
  return differences.length === 0 ? [] : [`${name}=${JSON.stringify(value)}: ${differences.join("; ")}`];
}

beforeAll(() => expectAtLeast(23, "documented settings", documented.size));

/** Every documented setting changes something, and the program has no other settings. */
it("Each setting in the documentation has an effect", async () => {
  const read = new Set([...readFromRepository("server/src/index.ts").matchAll(/process\.env\.([A-Z_]+)/g)].map(([, name]) => name));
  expect([...read].sort()).toEqual([...documented].sort());
  expect(Object.keys(USES).sort()).toEqual([...documented].sort());
  const useless: string[] = [];
  for (const name of documented) {
    if (findDifferences(await see(withSetting(name, USES[name][0])), await see(withSetting(name, ALL_ON[name]))).length === 0) useless.push(name);
  }
  expect(useless).toEqual([]);
});

/** Who leaves a setting blank, or as it is in the example, gets the default or is told about it. */
it("A setting that was left blank counts as not set", async () => {
  const faults: string[] = [];
  for (const name of documented) {
    expect(findDifferences(await see(withSetting(name, "")), await see(withSetting(name, undefined))), `${name} is empty`).toEqual([]);
    for (const value of [" \r\n", "[SET_LOCALLY]"]) faults.push(...await compare(name, value, undefined));
  }
  await expectOnlyKnown("settings-left-blank", faults);
});

/** The defaults are what the documentation says, also for who starts with the example file. */
it("The defaults are as documented", async () => {
  let count = 0;
  for (const { name, preset } of table) {
    const value = /^`([^`]+)`(?:,|$)/.exec(preset)?.[1];
    if (!value) continue;
    count += 1;
    expect(findDifferences(await see(withSetting(name, undefined)), await see(withSetting(name, value))), `${name} is ${value}`).toEqual([]);
  }
  expectAtLeast(12, "defaults", count);
  const settings = parseEnv(example);
  expect(names(await see(settings), "EDIT_PASSWORD")).toBe(true);
  const { EDIT_PASSWORD, APP_BASE_URL } = { ...settings, ...ALL_ON };
  expect(findDifferences(await see({ ...settings, EDIT_PASSWORD }), await see({ EDIT_PASSWORD, APP_BASE_URL }))).toEqual([]);
});

/** Another spelling of a value works like the value, or the start refuses it by its name. */
it("A setting means the same in another spelling", async () => {
  const faults: string[] = [];
  for (const name of documented) {
    if (name in WORDS) continue;
    for (const value of [` ${USES[name][0]}`, `${USES[name][0]}\r\n`]) {
      // A password is compared with the text that was set, so spaces belong to it.
      faults.push(...await compare(name, value, name.endsWith("_PASSWORD") ? value : USES[name][0]));
    }
  }
  for (const [name, words] of Object.entries(WORDS)) {
    for (const word of words) {
      for (const value of [word.toUpperCase(), word[0].toUpperCase() + word.slice(1), ` ${word}\n`]) faults.push(...await compare(name, value, word));
    }
  }
  await expectOnlyKnown("settings-spelling", faults);
});

/** A value that means nothing is refused, and the message says which setting it is. */
it("A setting without a meaning is refused by its name", async () => {
  const faults: string[] = [];
  const refuse = async (name: string, value: string) => {
    const outcome = await see(withSetting(name, value));
    if (!names(outcome, name)) faults.push(`${name}=${JSON.stringify(value)} ${outcome.refusal === undefined ? "is taken" : "is refused without its name"}`);
  };
  for (const name of ["PROJECT_READ_ACCESS", "AI_PROVIDER", "LOG_LEVEL"]) for (const value of ["nothing", "0"]) await refuse(name, value);
  for (const value of ["true", "*", "0.0.0.0/0", "::/0", "10.0.0.0/0", "10.0.0.5/33", "10.0.0.5:80", "10.0.0", "proxy.example"]) await refuse("TRUST_PROXY", value);
  await refuse("DB_PATH", ".");
  await refuse("ADMIN_PASSWORD", ALL_ON.EDIT_PASSWORD!);
  for (const name of documented) {
    // JavaScript decides which texts are numbers and which number each of them is.
    if (!/^\d+$/.test(USES[name][0])) continue;
    for (const value of ["-1", "x", "3x", "1,5", "NaN", "Infinity", "1e999", "99999999999999999999"]) await refuse(name, value);
    for (const value of ["007", "+7", "7.0", "7e0", "0x7", "0b111", "٧", "7_0"]) {
      const meaning = Number(value);
      if (Number.isNaN(meaning)) await refuse(name, value);
      else faults.push(...await compare(name, value, String(meaning)));
    }
  }
  await expectOnlyKnown("settings-without-meaning", faults);
});
