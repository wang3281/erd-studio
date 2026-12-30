import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { ROOT, readText } from "./files";

const { parse } = createRequire(`${ROOT}/server/package.json`)("dotenv") as { parse(text: string): Record<string, string> };

const PLACEHOLDER = "[SET_LOCALLY]";
const example = readText("server/.env.example");
const read = new Set([...readText("server/src/index.ts").matchAll(/\bprocess\.env\.([A-Z][A-Z0-9_]*)/g)].map(([, name]) => name!));
const inExample = [...example.matchAll(/^(# ?)?([A-Z][A-Z0-9_]*)=(.*)$/gm)].map(([, comment, name, value]) => ({ name: name!, value: value!, isActive: !comment }));

const ownValue = (name: string) => name.endsWith("_URL") ? "http://127.0.0.1:9" : `own-${name.toLowerCase()}`;

const folder = mkdtempSync(join(tmpdir(), "erd-settings-"));
const running = new Set<ChildProcess>();
afterAll(() => {
  for (const child of running) child.kill("SIGKILL");
  rmSync(folder, { recursive: true, force: true });
});

/** Starts the server with these settings and nothing else. Gives "starts", or what it says when it gives up. */
function start(settings: Record<string, string | undefined>): Promise<string> {
  const child = spawn(process.execPath, ["--import", pathToFileURL(`${ROOT}/server/node_modules/tsx/dist/loader.mjs`).href, `${ROOT}/server/src/index.ts`], {
    cwd: folder,
    env: { PATH: process.env.PATH, ...settings, PORT: "0", DB_PATH: join(folder, `${running.size}.db`), LOG_LEVEL: "info" },
  });
  running.add(child);
  return new Promise((resolve) => {
    let output = "";
    const isListening = () => /listening/i.test(output);
    const read = (data: Buffer) => {
      output += data;
      if (isListening()) child.kill("SIGKILL");
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.on("close", () => resolve(isListening() ? "starts" : output));
  });
}

describe("the settings of the server", () => {
  it("are seen", () => {
    expectAtLeast(20, "settings", read.size);
    expectAtLeast(14, "lines of .env.example", inExample.length);
  });

  /** Law: a setting that the documents offer is one that the server reads. Otherwise it has no effect, and nobody says so. */
  it("have the same names in the documents and in the code", () => {
    const wrong = inExample.filter(({ name }) => !read.has(name)).map(({ name }) => `.env.example: nothing reads ${name}`);
    for (const path of ["server/README.md", "server/README.ko.md"]) {
      const text = readText(path);
      const rows = [...text.matchAll(/^\| `([A-Z][A-Z0-9_]*)` \|/gm)].map(([, name]) => name!);
      expectAtLeast(20, `settings in the table of ${path}`, rows.length);
      wrong.push(...rows.filter((name) => !read.has(name)).map((name) => `${path}: nothing reads ${name}`));
      wrong.push(...[...read].filter((name) => !new RegExp(`\`${name}\\b`).test(text)).map((name) => `${path} does not name ${name}`));
    }
    expect(wrong).toEqual([]);
  });

  /**
   * Law: a password that is still the public placeholder stops the start, and so does each placeholder
   * that the example has without a "#". Each run is the real start with own values for the others.
   */
  it("are refused while a password is still a placeholder", async () => {
    const values = Object.fromEntries(inExample.map(({ name, value, isActive }) => [name, value === PLACEHOLDER ? ownValue(name) : isActive ? value : undefined]));
    expect(await start(values)).toBe("starts");
    const names = inExample.filter(({ name, value, isActive }) => value === PLACEHOLDER && (isActive || name.includes("PASSWORD"))).map(({ name }) => name);
    expectAtLeast(2, "passwords", names.length);
    const wrong: string[] = [];
    for (const name of names) {
      const result = await start({ ...values, [name]: PLACEHOLDER });
      if (result === "starts" || !result.includes(name)) wrong.push(`${name}: ${result}`);
    }
    expect(wrong).toEqual([]);
  });

  /** Law: what is written in place of a placeholder is what the server gets. */
  it("can hold each character", async () => {
    const open = inExample.filter(({ value }) => value === PLACEHOLDER);
    expectAtLeast(5, "placeholders", open.length);
    const characters = Array.from({ length: 0x7f - 0x20 }, (_, index) => String.fromCharCode(0x20 + index)).concat("ä", "가", "🔑");
    const found: string[] = [];
    for (const character of characters) {
      for (const [place, value] of [["at the start", `${character}pass1`], ["inside", `pa${character}ss1`], ["at the end", `pass1${character}`]] as const) {
        const lost = open.filter(({ name }) => {
          const text = example.replace(new RegExp(`^(# )?${name}=.*$`, "m"), () => `${name}=${value}`);
          return parse(text)[name] !== value;
        });
        if (lost.length > 0) found.push(`${JSON.stringify(character)} ${place} is lost${lost.length === open.length ? "" : ` in ${lost.map(({ name }) => name).join(", ")}`}`);
      }
    }
    await expectOnlyKnown("env-characters", found);
  });
});
