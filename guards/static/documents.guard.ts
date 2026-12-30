import { existsSync } from "node:fs";
import { join, posix } from "node:path";
import { describe, expect, it } from "vitest";
import { expectAtLeast } from "../lib/known";
import { ROOT, listFiles, listPackages, readJSON, readPackage, readText, type Package } from "./files";

const documents = listFiles().filter((path) => path.endsWith(".md") && !path.includes("CHANGELOG"));
/** A file that is there, or that people make from its example, such as `.env`. */
const exists = (path: string) => existsSync(join(ROOT, path)) || existsSync(join(ROOT, `${path}.example`));

/** The name that GitHub gives to a heading. */
const slugOf = (heading: string) => heading.toLowerCase().replace(/[`*]|\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, "").trim().replace(/\s/g, "-");

function headingsOf(path: string): Set<string> {
  return new Set([...readText(path).replace(/^```[\s\S]*?^```/gm, "").matchAll(/^#+ (.*)$/gm)].map(([, heading]) => slugOf(heading!)));
}

/** The commands of a document with the folder that they run in, as far as a cd before them tells. */
function commandsOf(path: string): { line: string; folder: string | null }[] {
  const text = readText(path);
  const blocks = [...text.matchAll(/^```(?:bash|sh|shell)\n([\s\S]*?)^```/gm)].map(([, block]) => block!.split("\n"));
  const inline = [...text.replace(/^```[\s\S]*?^```/gm, "").matchAll(/`([^`\n]+)`/g)].map(([, code]) => [code!]);
  return [...blocks, ...inline].flatMap((lines) => {
    let folder: string | null = null;
    return lines.flatMap((line) => line.split("&&")).flatMap((part) => {
      const command = part.trim();
      const target = /^cd (\S+)$/.exec(command)?.[1];
      if (target) folder = posix.join(folder ?? "", target).replace(/^erd-studio\/?/, "").replace(/^(\.\.\/)+/, "");
      return target || !command ? [] : [{ line: command, folder }];
    });
  });
}

describe("the documents", () => {
  it("are seen", () => {
    expectAtLeast(12, "documents", documents.length);
  });

  /** Law: a link leads to a file and a heading that are there. */
  it("link to what exists", () => {
    const broken: string[] = [];
    let seen = 0;
    for (const path of documents) {
      for (const [, target] of readText(path).matchAll(/\]\((?!https?:|mailto:)([^)\s]+)\)/g)) {
        seen++;
        const [file, anchor] = decodeURIComponent(target!).split("#");
        const full = file ? posix.join(posix.dirname(path), file) : path;
        if (!exists(full)) broken.push(`${path}: ${target}`);
        else if (anchor && !headingsOf(full).has(anchor)) broken.push(`${path}: ${target} has no such heading`);
      }
    }
    expectAtLeast(30, "links", seen);
    expect(broken).toEqual([]);
  });

  /** Law: each command can be typed as it stands there. */
  it("name scripts and files that exist", () => {
    const packages = new Map(listPackages().map((folder) => [folder, readPackage(folder).scripts]));
    const wrong: string[] = [];
    let seen = 0;
    for (const path of documents) {
      for (const { line, folder } of commandsOf(path)) {
        const script = /^npm (?:run (?:--silent )?([\w:-]+)|(test|start)\b)/.exec(line);
        const file = /^node (?:--[\w-]+(?:=\S+)? )*([\w./-]+\.m?js)/.exec(line)?.[1];
        const own = folder ?? (path.includes("/") ? path.split("/")[0]! : null);
        if (script) {
          seen++;
          const name = script[1] ?? script[2]!;
          const candidates = own && packages.has(own) ? [packages.get(own)!] : [...packages.values()];
          if (!candidates.some((scripts) => scripts[name])) wrong.push(`${path}: ${line}`);
        } else if (file && !file.startsWith("dist/")) {
          seen++;
          if (!exists(posix.join(folder ?? "", file))) wrong.push(`${path}: ${line}`);
        }
      }
      for (const [, name] of readText(path).matchAll(/`((?:client|server|mcp|guards|e2e|docs|deploy|examples|\.github)\/[\w./-]+)`/g)) {
        seen++;
        if (!/\/dist\b|node_modules/.test(name!) && !exists(name!)) wrong.push(`${path}: ${name}`);
      }
    }
    expectAtLeast(20, "commands and files", seen);
    expect(wrong).toEqual([]);
  });

  /** Law: both languages say the same. A command, a limit or a setting that changes in one changes in the other. */
  it("have the same code in both languages", () => {
    const pairs = documents.filter((path) => path.endsWith(".ko.md"));
    expectAtLeast(6, "translations", pairs.length);
    const different: string[] = [];
    const codeOf = (path: string) => {
      const text = readText(path);
      const blocks = [...text.matchAll(/^```.*\n([\s\S]*?)^```/gm)].map(([, block]) => block!.replace(/^\s*#.*$/gm, ""));
      const spans = [...text.replace(/^```[\s\S]*?^```/gm, "").matchAll(/`([^`\n]+)`/g)].map(([, code]) => code!);
      // Only names, paths, values and commands. What stands for something else can be translated.
      return new Set([...blocks, ...spans.filter((code) => /^[\w./@:=<>-]*\w[\w./@:=<>-]*( [\w./@:=&<>-]+)*$/.test(code))]);
    };
    for (const korean of pairs) {
      const [mine, other] = [codeOf(korean), codeOf(korean.replace(".ko.md", ".md"))];
      for (const code of other) if (!mine.has(code)) different.push(`${korean} lacks ${code}`);
      for (const code of mine) if (!other.has(code)) different.push(`Only ${korean} has ${code}`);
    }
    expect(different).toEqual([]);
  });
});

describe("versions", () => {
  const folders = listPackages();

  /** Law: the programs of a release have one version, and the lock files name the same. */
  it("are the same in all places", () => {
    const version = readPackage("client").version;
    for (const folder of folders) expect([version, undefined], folder).toContain(readPackage(folder).version);
    expect(version).toBeDefined();
    for (const folder of folders) {
      const lock = readJSON<{ version?: string; packages: Record<string, Package> }>(`${folder}/package-lock.json`);
      const own = readPackage(folder);
      expect([lock.version, lock.packages[""]!.version, lock.packages[""]!.engines], folder).toEqual([own.version, own.version, own.engines]);
    }
  });

  /** Law: a tool that several packages use has one major version, so that they agree on what is right. The rest moves on in one after the other. */
  it("of a shared tool are the same in all packages", () => {
    const ranges = new Map<string, Map<string, string[]>>();
    for (const folder of folders) {
      const { dependencies, devDependencies } = readPackage(folder);
      for (const [name, range] of Object.entries({ ...dependencies, ...devDependencies }).map(([tool, text]) => [tool, /\d+/.exec(text)?.[0] ?? text] as const)) {
        const found = ranges.get(name) ?? new Map<string, string[]>();
        found.set(range, [...(found.get(range) ?? []), folder]);
        ranges.set(name, found);
      }
    }
    expectAtLeast(3, "shared tools", [...ranges.values()].filter((found) => [...found.values()].flat().length > 1).length);
    expect([...ranges].filter(([, found]) => found.size > 1).map(([name, found]) => `${name}: ${[...found].map(([range, users]) => `${range} in ${users.join(" and ")}`).join(", ")}`)).toEqual([]);
  });
});
