import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";

export const ROOT = join(import.meta.dirname, "../..");

export function readText(path: string): string {
  return readFileSync(join(ROOT, path), "utf8");
}

export function readJSON<T>(path: string): T {
  return JSON.parse(readText(path)) as T;
}

/** The files of the repository below some folders. New ones count too, and ignored ones such as builds do not. */
export function listFiles(...folders: string[]): string[] {
  const list = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "--", ...folders], { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 26 });
  const deleted = execFileSync("git", ["ls-files", "--deleted", "--", ...folders], { cwd: ROOT, encoding: "utf8" });
  const gone = new Set(deleted.split("\n"));
  return list.split("\n").filter((path) => path && !gone.has(path)).sort();
}

export interface Package {
  name: string;
  version: string;
  engines?: { node?: string };
  scripts: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

export const readPackage = (folder: string) => readJSON<Package>(join(folder, "package.json"));

/** The folders with dependencies of their own. */
export const listPackages = () => listFiles().filter((path) => path.endsWith("package-lock.json")).map((path) => path.slice(0, -"/package-lock.json".length));

export type Yaml = string | number | boolean | null | Yaml[] | { [key: string]: Yaml };

/** Stops at a mistake such as a key that is there twice. */
export const parseYaml = (text: string): Yaml => parse(text) as Yaml;
