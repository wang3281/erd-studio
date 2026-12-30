import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { expectAtLeast } from "../lib/known";
import { ROOT, listFiles, listPackages, parseYaml, readPackage, readText, type Yaml } from "./files";

interface Step { name?: string; uses?: string; run?: string; with?: Record<string, Yaml>; "working-directory"?: string }
interface Job {
  "timeout-minutes"?: number;
  permissions?: Record<string, string>;
  strategy?: { matrix?: Record<string, Yaml[]> };
  services?: Record<string, { image: string }>;
  defaults?: { run?: { "working-directory"?: string } };
  steps: Step[];
}
interface Workflow {
  on: Record<string, { branches?: string[] } | null>;
  permissions?: Record<string, string>;
  concurrency?: { "cancel-in-progress"?: boolean | string };
  jobs: Record<string, Job>;
}

const workflows = listFiles(".github/workflows").map((path) => ({ path, workflow: parseYaml(readText(path)) as unknown as Workflow }));
const jobs = workflows.flatMap(({ path, workflow }) => Object.entries(workflow.jobs).map(([name, job]) => ({ at: `${path} ${name}`, workflow, job })));
const steps = jobs.flatMap(({ at, job }) => job.steps.map((step) => ({ at: `${at}: ${step.name ?? step.uses ?? step.run}`, job, step })));
const commands = steps.flatMap(({ at, job, step }) => (step.run ?? "").split("\n").filter((line) => line.trim() !== "")
  .map((line) => ({ at, line: line.trim(), folder: step["working-directory"] ?? job.defaults?.run?.["working-directory"] ?? "" })));

/** What GitHub makes of an expression for a push to main. Its comparisons mean the same in JavaScript. */
function onPushToMain(value: boolean | string | undefined): unknown {
  const expression = typeof value === "string" ? /^\$\{\{(.*)\}\}$/.exec(value)?.[1] : undefined;
  if (expression === undefined) return value ?? false;
  return new Function("github", `return (${expression})`)({ ref: "refs/heads/main", ref_name: "main", event_name: "push" });
}

describe("GitHub workflows", () => {
  it("are read", () => {
    expectAtLeast(2, "workflows", workflows.length);
    expectAtLeast(7, "jobs", jobs.length);
    expectAtLeast(25, "steps", steps.length);
  });

  /** Law: the checks of each commit on main come to an end, so that main never has a commit without a result. */
  it("never cancel a run on main", () => {
    const onMain = workflows.filter(({ workflow }) => "push" in workflow.on);
    expectAtLeast(2, "workflows for main", onMain.length);
    expect(onMain.filter(({ workflow }) => onPushToMain(workflow.concurrency?.["cancel-in-progress"]) !== false).map(({ path }) => path)).toEqual([]);
  });

  /** Law: a job that hangs ends soon. Without a limit GitHub waits for six hours. */
  it("have a time limit on each job", () => {
    expect(jobs.filter(({ job }) => !(Number(job["timeout-minutes"]) > 0 && Number(job["timeout-minutes"]) <= 30)).map(({ at }) => at)).toEqual([]);
  });

  /** Law: code of others runs in exactly the version that was looked at. A tag can be moved to other code. */
  it("pin each action to a commit, and to the same one everywhere", () => {
    const versions = new Map<string, Set<string>>();
    const loose: string[] = [];
    for (const { path } of workflows) {
      for (const [, used] of readText(path).matchAll(/^\s*(?:- )?uses: (.*)$/gm)) {
        if (used!.startsWith("./")) continue;
        const [, owner, action, rest] = /^([^/@\s]+)\/([^@\s]+)@(.*)$/.exec(used!)!;
        if (!/^[0-9a-f]{40} # v\d+\.\d+\.\d+$/.test(rest!)) loose.push(`${path}: ${used}`);
        const repository = `${owner}/${action!.split("/")[0]}`;
        versions.set(repository, (versions.get(repository) ?? new Set()).add(rest!));
      }
    }
    expectAtLeast(4, "actions", versions.size);
    expect(loose).toEqual([]);
    expect([...versions].filter(([, found]) => found.size > 1).map(([repository, found]) => `${repository}: ${[...found].join(" and ")}`)).toEqual([]);
  });

  it("pin each image to its content", () => {
    const images = jobs.flatMap(({ at, job }) => Object.values(job.services ?? {}).map(({ image }) => ({ at, image })));
    expect(images.filter(({ image }) => !/^[\w./-]+:\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/.test(image)).map(({ at, image }) => `${at}: ${image}`)).toEqual([]);
  });

  /** Law: a job can only do what it needs to. The default would let each step write to the repository. */
  it("ask for few rights", () => {
    const mayWrite = new Set(["security-events"]);
    const found = [
      ...workflows.filter(({ workflow }) => typeof workflow.permissions !== "object" || Object.values(workflow.permissions!).some((right) => right === "write")).map(({ path }) => path),
      ...jobs.flatMap(({ at, job }) => Object.entries(job.permissions ?? {}).filter(([scope, right]) => right === "write" && !mayWrite.has(scope)).map(([scope]) => `${at}: ${scope}`)),
      ...jobs.filter(({ job }) => typeof job.permissions === "string").map(({ at }) => at),
      ...steps.filter(({ step }) => step.uses?.startsWith("actions/checkout@") && step.with?.["persist-credentials"] !== false).map(({ at }) => `${at} keeps its token`),
    ];
    expect(found).toEqual([]);
  });

  /** Law: text that anyone can write, such as the title of a pull request, never becomes part of a command. */
  it("run no code from outside with rights", () => {
    expect(workflows.filter(({ workflow }) => "pull_request_target" in workflow.on || "workflow_run" in workflow.on).map(({ path }) => path)).toEqual([]);
    expect(steps.filter(({ step }) => /\$\{\{(?!\s*(matrix|steps)\.)/.test(step.run ?? "")).map(({ at }) => at)).toEqual([]);
  });

  /** Law: a run needs only what the lock files name. A mirror of system packages can be slow or have other versions. */
  it("install only what is locked", () => {
    const loose = /\bnpm (i|install|update|exec)\b|--with-deps|\bapt(-get)?\b|\bcurl\b|\bwget\b|\bnpx (?!playwright )/;
    expect(commands.filter(({ line }) => loose.test(line)).map(({ at, line }) => `${at}: ${line}`)).toEqual([]);
  });

  /** Law: CI runs each check that a package has, directly or as part of another one, and names no script that is gone. */
  it("run all checks of each package", () => {
    const missing: string[] = [];
    for (const folder of listPackages()) {
      const { scripts } = readPackage(folder);
      const run = new Set<string>();
      const follow = (command: string) => {
        for (const [, name] of command.replaceAll(/\bnpm test\b/g, "npm run test").matchAll(/\bnpm run ([\w:-]+)/g)) {
          if (!scripts[name!]) missing.push(`${folder} has no script ${name}`);
          else if (!run.has(name!)) { run.add(name!); follow(scripts[name!]!); }
        }
      };
      for (const { line } of commands.filter((command) => command.folder === folder)) follow(line);
      for (const name of ["typecheck", "lint", "test", "build", "test:e2e"]) if (scripts[name] && !run.has(name)) missing.push(`${folder}: nothing runs ${name}`);
    }
    expect(missing).toEqual([]);
  });

  /** Law: a hole in a dependency is found and repaired in each package, not only in the ones that ship. */
  it("check and update the dependencies of each package", () => {
    const { updates } = parseYaml(readText(".github/dependabot.yml")) as unknown as { updates: { "package-ecosystem": string; directory: string }[] };
    const packages = listPackages();
    expectAtLeast(3, "packages", packages.length);
    expect(packages.filter((folder) => !commands.some((command) => command.folder === folder && /^npm audit .*--audit-level=moderate$/.test(command.line)))).toEqual([]);
    expect(packages.filter((folder) => !updates.some((entry) => entry["package-ecosystem"] === "npm" && entry.directory === `/${folder}`))).toEqual([]);
    expect(updates.some((entry) => entry["package-ecosystem"] === "github-actions")).toBe(true);
  });
});

/** The last day with security fixes, from https://github.com/nodejs/Release. Add a line for a new version before you use it. */
const END_OF_LIFE: Record<string, string> = { 18: "2025-04-30", 20: "2026-04-30", 22: "2027-04-30", 24: "2028-04-30", 26: "2029-04-30" };

describe("versions of Node.js", () => {
  const { engines } = readPackage("server");
  const lowest = /^>=(\d+)(?:\.\d+)?$/.exec(engines?.node ?? "")?.[1];
  const matrices = jobs.flatMap(({ at, job }) => (job.strategy?.matrix?.node ? [{ at, node: job.strategy.matrix.node.map(String) }] : []));
  const used = new Set([lowest!, ...matrices.flatMap(({ node }) => node), ...steps.map(({ step }) => step.with?.["node-version"]).filter((version) => typeof version === "number").map(String)]);

  /** Law: every version that is promised or tested still gets security fixes. The day of the commit counts, so an old commit stays green. */
  it("are in support", () => {
    const day = execFileSync("git", ["log", "-1", "--format=%cs"], { cwd: ROOT, encoding: "utf8" }).trim();
    expectAtLeast(2, "versions", used.size);
    expect([...used].filter((version) => !(END_OF_LIFE[version]! > day))).toEqual([]);
  });

  /** Law: the oldest version that the server promises is tested, and so is each one that the documents name. */
  it("are tested from the lowest promised one", () => {
    expect(lowest).toBeDefined();
    expectAtLeast(2, "jobs with several versions", matrices.length);
    expect(matrices.filter(({ node }) => Math.min(...node.map(Number)) !== Number(lowest)).map(({ at }) => at)).toEqual([]);
    expect(new Set(matrices.map(({ node }) => node.join())).size).toBe(1);
  });

  it("are the same in the documents and in the message of the server", () => {
    const [minimum] = /\d+(?:\.\d+)?/.exec(engines!.node!)!;
    const newest = Math.max(...matrices[0]!.node.map(Number));
    const wrong: string[] = [];
    let seen = 0;
    for (const path of [...listFiles().filter((file) => file.endsWith(".md") && !file.includes("CHANGELOG")), "server/src/index.ts"]) {
      for (const [sentence, version] of readText(path).matchAll(/Node\.js (\d[\d.]*)[^\n]*/g)) {
        seen++;
        const all = [...sentence.matchAll(/\b\d+(?:\.\d+)*\b/g)].map(([number]) => number).filter((number) => Number(number) >= 14 && Number(number) < 60);
        const isRight = (number: string) => [minimum, lowest, String(newest), ...matrices[0]!.node].includes(number);
        if (!version || all.some((number) => !isRight(number))) wrong.push(`${path}: ${sentence}`);
      }
    }
    expectAtLeast(6, "places that name a version of Node.js", seen);
    expect(wrong).toEqual([]);
  });
});
