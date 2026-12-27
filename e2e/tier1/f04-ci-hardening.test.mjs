import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { CHROME_CANDIDATES } from "../helpers/browser-harness.mjs";
import { WORKFLOWS_DIR } from "../helpers/paths.mjs";
import { parseWorkflow, stripYamlComments } from "../helpers/yaml-lite.mjs";

const ciPath = join(WORKFLOWS_DIR, "ci.yml");
const codeqlPath = join(WORKFLOWS_DIR, "codeql.yml");
const FULL_SHA_RE = /^[0-9a-f]{40}$/;

test("T1-F04-01: all branch-protected GitHub check names and Security E2E job are configured verbatim", () => {
  const ci = parseWorkflow(ciPath);
  const codeql = parseWorkflow(codeqlPath);

  const ciJobNames = Object.values(ci.jobs).map((j) => j.name);
  assert.ok(ciJobNames.includes("Client / Node ${{ matrix.node }}"), `Missing Client matrix check name: ${ciJobNames}`);
  assert.ok(ciJobNames.includes("Server / Node ${{ matrix.node }}"), `Missing Server matrix check name: ${ciJobNames}`);
  assert.ok(ciJobNames.includes("Browser E2E / Node 22"), `Missing Browser E2E check name: ${ciJobNames}`);
  assert.ok(ciJobNames.includes("Security E2E / Node 22"), `Missing Security E2E check name: ${ciJobNames}`);
  assert.ok(ciJobNames.includes("Dependency audit"), `Missing Dependency audit check name: ${ciJobNames}`);
  assert.ok(ciJobNames.includes("Gitleaks"), `Missing Gitleaks check name: ${ciJobNames}`);

  // Confirm matrix covers both Node 22 and Node 24 for client & server
  const clientJob = Object.values(ci.jobs).find((j) => j.name === "Client / Node ${{ matrix.node }}");
  const serverJob = Object.values(ci.jobs).find((j) => j.name === "Server / Node ${{ matrix.node }}");
  const securityE2eJob = Object.values(ci.jobs).find((j) => j.name === "Security E2E / Node 22");
  assert.match(stripYamlComments(clientJob.text), /node:\s*\[\s*22\s*,\s*24\s*\]/, "Client matrix must cover Node [22, 24]");
  assert.match(stripYamlComments(serverJob.text), /node:\s*\[\s*22\s*,\s*24\s*\]/, "Server matrix must cover Node [22, 24]");
  assert.ok(
    securityE2eJob.steps.some((s) => /\bnode\s+e2e\/run\.mjs\s+--tier=all\b/.test(s.run ?? "")),
    "Security E2E job must execute `node e2e/run.mjs --tier=all`",
  );

  const codeqlJobNames = Object.values(codeql.jobs).map((j) => j.name);
  assert.ok(
    codeqlJobNames.includes("JavaScript and TypeScript"),
    `Missing CodeQL check name "JavaScript and TypeScript": ${codeqlJobNames}`,
  );
});

test("T1-F04-02: all GitHub Actions across ci.yml and codeql.yml are pinned to 40-char commit SHAs", () => {
  const ci = parseWorkflow(ciPath);
  const codeql = parseWorkflow(codeqlPath);
  const allUses = [
    ...ci.uses.map((u) => ({ file: "ci.yml", ...u })),
    ...codeql.uses.map((u) => ({ file: "codeql.yml", ...u })),
  ];

  assert.ok(allUses.length >= 15, `Expected >= 15 action uses across workflows, found ${allUses.length}`);
  const unpinned = allUses.filter((u) => !FULL_SHA_RE.test(u.version));
  assert.deepEqual(
    unpinned.map((u) => `${u.file}:${u.lineNumber} ${u.ref}`),
    [],
    `Found GitHub Actions not pinned to 40-char commit SHAs`,
  );
});

test("T1-F04-03: Dependency audit job uses --package-lock-only --audit-level=moderate without npm ci", () => {
  const ci = parseWorkflow(ciPath);
  const auditJob = Object.values(ci.jobs).find((j) => j.name === "Dependency audit") ?? ci.jobs.audit;
  assert.ok(auditJob, "Dependency audit job must exist in ci.yml");

  const runSteps = auditJob.steps.filter((s) => s.run);
  const combinedRun = runSteps.map((s) => s.run).join("\n");

  assert.doesNotMatch(combinedRun, /\bnpm\s+(ci|install)\b/, "audit job must not run npm ci or npm install");
  assert.match(combinedRun, /--package-lock-only/, "audit job must pass --package-lock-only");
  assert.match(
    combinedRun,
    /--audit-level(?:=|\s+)(moderate|low)\b/,
    "audit job must use --audit-level=moderate (or stricter low)",
  );

  // Must execute hardened npm audit against BOTH client and server (not merely echo their names)
  const isHardenedAuditCmd = (cmd) =>
    /\bnpm\s+audit\b/.test(cmd) &&
    /--package-lock-only\b/.test(cmd) &&
    /--audit-level(?:=|\s+)(moderate|low)\b/.test(cmd);

  const auditsTarget = (step, target) => {
    if (!step.run || !isHardenedAuditCmd(step.run)) return false;
    if (step.workingDirectory === target) return true;
    const targetAuditRe = new RegExp(
      `(?:\\bcd\\s+${target}\\b[^\\n]*\\bnpm\\s+audit\\b|\\bnpm\\s+audit\\b[^\\n]*--prefix(?:=|\\s+)${target}\\b)`,
    );
    return targetAuditRe.test(step.run);
  };

  const coversClient = auditJob.steps.some((s) => auditsTarget(s, "client"));
  const coversServer = auditJob.steps.some((s) => auditsTarget(s, "server"));
  assert.ok(coversClient, "audit job must run `npm audit --package-lock-only --audit-level=moderate|low` in client/");
  assert.ok(coversServer, "audit job must run `npm audit --package-lock-only --audit-level=moderate|low` in server/");
});

test("T1-F04-04: ci.yml triggers include push, pull_request, weekly schedule, and workflow_dispatch", () => {
  const ci = parseWorkflow(ciPath);
  assert.ok(ci.on.triggers.has("push"), "ci.yml must keep push trigger");
  assert.ok(ci.on.triggers.has("pull_request"), "ci.yml must keep pull_request trigger");
  assert.ok(ci.on.triggers.has("schedule"), "ci.yml must define weekly schedule trigger");
  assert.ok(ci.on.triggers.has("workflow_dispatch"), "ci.yml must define workflow_dispatch trigger");

  assert.ok(ci.on.crons.length >= 1, "ci.yml schedule must include at least one cron expression");
  const hasWeeklyCron = ci.on.crons.some((cron) => {
    const fields = cron.trim().split(/\s+/);
    return fields.length === 5 && fields[2] === "*" && fields[3] === "*" && fields[4] !== "*";
  });
  assert.ok(hasWeeklyCron, `Expected a weekly 5-field cron schedule, found: ${JSON.stringify(ci.on.crons)}`);
});

test("T1-F04-05: both ci.yml and codeql.yml configure safe concurrency", () => {
  const ci = parseWorkflow(ciPath);
  const codeql = parseWorkflow(codeqlPath);

  assert.ok(ci.concurrency?.group, "ci.yml must define concurrency.group");
  assert.match(
    ci.concurrency["cancel-in-progress"] ?? "",
    /github\.ref\s*!=\s*['"]refs\/heads\/main['"]/,
    `ci.yml concurrency.cancel-in-progress must preserve main branch runs, got: ${ci.concurrency?.["cancel-in-progress"]}`,
  );

  assert.ok(codeql.concurrency?.group, "codeql.yml must define concurrency.group");
});

test("T1-F04-06: every job in ci.yml and codeql.yml defines numeric timeout-minutes", () => {
  const ci = parseWorkflow(ciPath);
  const codeql = parseWorkflow(codeqlPath);

  assert.ok(Object.keys(ci.jobs).length > 0, "ci.yml must define at least one job");
  assert.ok(Object.keys(codeql.jobs).length > 0, "codeql.yml must define at least one job");

  const missing = [];
  for (const [id, job] of Object.entries(ci.jobs)) {
    if (typeof job.timeoutMinutes !== "number" || job.timeoutMinutes <= 0) {
      missing.push(`ci.yml:jobs.${id} (got ${JSON.stringify(job.timeoutMinutes)})`);
    }
  }
  for (const [id, job] of Object.entries(codeql.jobs)) {
    if (typeof job.timeoutMinutes !== "number" || job.timeoutMinutes <= 0) {
      missing.push(`codeql.yml:jobs.${id} (got ${JSON.stringify(job.timeoutMinutes)})`);
    }
  }

  assert.deepEqual(missing, [], `Jobs missing positive numeric timeout-minutes: ${missing.join(", ")}`);
});

test("T1-F04-07: browser jobs download only a browser that they start, and never wait for apt", () => {
  const jobs = Object.values(parseWorkflow(ciPath).jobs);
  const commandsOf = (name) => jobs.find((j) => j.name === name).steps.map((s) => s.run ?? "").join("\n");
  const browser = commandsOf("Browser E2E / Node 22");
  const security = commandsOf("Security E2E / Node 22");

  assert.match(browser, /^npx playwright install --only-shell chromium$/m);
  assert.doesNotMatch(browser + security, /--with-deps\b|\binstall-deps\b|\bapt(?:-get)?\b/);
  assert.doesNotMatch(security, /\bplaywright install\b/);
  // Without this step the suite would quietly use another browser, or fail far from the cause.
  assert.ok(security.split("\n").includes(`${CHROME_CANDIDATES[0]} --version`), "Security E2E must check for its Chrome");
});
