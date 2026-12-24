import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { WORKFLOWS_DIR } from "../helpers/paths.mjs";
import { parseWorkflow, stripYamlComments } from "../helpers/yaml-lite.mjs";

const ciPath = join(WORKFLOWS_DIR, "ci.yml");
const codeqlPath = join(WORKFLOWS_DIR, "codeql.yml");
const FULL_SHA_RE = /^[0-9a-f]{40}$/;

test("T2-F04-01: zero mutable action tags or short SHAs across all .github/workflows/*.yml", () => {
  const workflowFiles = readdirSync(WORKFLOWS_DIR).filter((f) => /\.ya?ml$/i.test(f));
  assert.ok(workflowFiles.length >= 2);

  const violations = [];
  for (const file of workflowFiles) {
    const wf = parseWorkflow(join(WORKFLOWS_DIR, file));
    for (const u of wf.uses) {
      if (!FULL_SHA_RE.test(u.version)) {
        violations.push(`${file}:${u.lineNumber} uses mutable/short ref "${u.ref}"`);
      }
    }
  }
  assert.deepEqual(violations, [], "Found unpinned GitHub Action references");
});

test("T2-F04-02: consistent SHA pinning per action across ci.yml and codeql.yml", () => {
  const ci = parseWorkflow(ciPath);
  const codeql = parseWorkflow(codeqlPath);
  const allUses = [...ci.uses, ...codeql.uses];

  const byRepo = new Map();
  for (const u of allUses) {
    assert.match(u.version, FULL_SHA_RE, `Expected 40-char SHA for ${u.ref}`);
    // Group github/codeql-action/* sub-actions together as one repo
    const repoKey = u.action.split("/").slice(0, 2).join("/");
    if (!byRepo.has(repoKey)) byRepo.set(repoKey, new Set());
    byRepo.get(repoKey).add(u.version);
  }

  for (const [repo, shas] of byRepo.entries()) {
    assert.equal(
      shas.size,
      1,
      `Action repo ${repo} uses inconsistent commit SHAs across workflows: ${[...shas].join(", ")}`,
    );
  }
});

test("T2-F04-03: narrow least-privilege permissions prevent privilege bleed across jobs", () => {
  const ci = parseWorkflow(ciPath);
  const codeql = parseWorkflow(codeqlPath);

  assert.ok(Object.keys(ci.jobs).length > 0, "ci.yml must define at least one job");
  assert.ok(Object.keys(codeql.jobs).length > 0, "codeql.yml must define at least one job");
  assert.ok(
    ci.permissions !== null && Object.keys(ci.permissions).length > 0,
    "ci.yml must explicitly declare top-level least-privilege permissions (not omitted/empty)",
  );
  assert.ok(
    codeql.permissions !== null,
    "codeql.yml must explicitly declare top-level permissions (e.g., permissions: {})",
  );

  const checkPermBlock = (label, perms, allowedWriteScopes) => {
    if (!perms) return;
    if ("_scalar" in perms) {
      assert.fail(
        `${label} must declare explicit least-privilege permission scopes (not scalar/empty/unparsed value ${JSON.stringify(perms._scalar)})`,
      );
    }
    for (const [scope, level] of Object.entries(perms)) {
      if (level === "write") {
        assert.ok(
          allowedWriteScopes.has(scope),
          `${label} grants unexpected write permission "${scope}: write"`,
        );
      } else {
        assert.ok(
          level === "read" || level === "none",
          `${label} permission "${scope}" has unexpected level "${level}"`,
        );
      }
    }
  };

  // ci.yml: zero write scopes allowed at top-level or in any job
  checkPermBlock("ci.yml (top-level)", ci.permissions, new Set());
  for (const [id, job] of Object.entries(ci.jobs)) {
    checkPermBlock(`ci.yml:jobs.${id}`, job.permissions, new Set());
  }

  // codeql.yml: zero write scopes at top-level; only security-events: write allowed on analyze job
  checkPermBlock("codeql.yml (top-level)", codeql.permissions, new Set());
  for (const [id, job] of Object.entries(codeql.jobs)) {
    checkPermBlock(`codeql.yml:jobs.${id}`, job.permissions, new Set(["security-events"]));
  }

  // ci.yml top-level permissions must NOT globally grant pull-requests: read (scope to secrets/Gitleaks job only)
  assert.ok(
    ci.permissions?.["pull-requests"] === undefined || ci.permissions?.["pull-requests"] === "none",
    "ci.yml top-level permissions must not bleed pull-requests: read to build/audit jobs",
  );
});

test("T2-F04-04: Dependency audit job fails closed (no high/critical threshold, no || true, no continue-on-error, no npm ci)", () => {
  const ci = parseWorkflow(ciPath);
  const auditJob = Object.values(ci.jobs).find((j) => j.name === "Dependency audit") ?? ci.jobs.audit;
  assert.ok(auditJob, "Dependency audit job must exist");
  assert.equal(auditJob.continueOnError, false, "Dependency audit job must not set continue-on-error");
  assert.ok(auditJob.steps.length > 0, "Dependency audit job must define steps");

  for (const step of auditJob.steps) {
    assert.equal(step.continueOnError, false, `Audit step "${step.name}" must not set continue-on-error: true`);
    assert.doesNotMatch(step.run, /--audit-level(?:=|\s+)(high|critical)\b/, "Audit threshold must be moderate or stricter");
    assert.doesNotMatch(step.run, /\|\|\s*true\b/, "Audit command must never swallow failures with || true");
    assert.doesNotMatch(step.run, /\bnpm\s+(ci|install)\b/, "Audit job must not execute postinstall via npm ci/install");
  }
});

test("T2-F04-05: safe concurrency and bounded timeout-minutes [5..60] on every job", () => {
  const ci = parseWorkflow(ciPath);
  const codeql = parseWorkflow(codeqlPath);

  assert.doesNotMatch(
    String(ci.concurrency?.["cancel-in-progress"] ?? "").trim(),
    /^(?:true|\$\{\{\s*true\s*\}\})$/i,
    "ci.yml must not unconditionally cancel main branch runs",
  );

  for (const [file, wf] of [["ci.yml", ci], ["codeql.yml", codeql]]) {
    assert.ok(Object.keys(wf.jobs).length > 0, `${file} must define at least one job`);
    for (const [id, job] of Object.entries(wf.jobs)) {
      assert.equal(
        typeof job.timeoutMinutes,
        "number",
        `${file}:jobs.${id} must define numeric timeout-minutes`,
      );
      assert.ok(
        Number.isInteger(job.timeoutMinutes) && job.timeoutMinutes >= 5 && job.timeoutMinutes <= 60,
        `${file}:jobs.${id} timeout-minutes (${job.timeoutMinutes}) should be integer in [5, 60]`,
      );
    }
  }
});

test("T2-F04-06: matrix fail-fast: false and CodeQL private-repo guard remain intact", () => {
  const ci = parseWorkflow(ciPath);
  const codeql = parseWorkflow(codeqlPath);

  const clientJob = Object.values(ci.jobs).find((j) => j.name === "Client / Node ${{ matrix.node }}");
  const serverJob = Object.values(ci.jobs).find((j) => j.name === "Server / Node ${{ matrix.node }}");
  assert.ok(clientJob, "Client job must exist in ci.yml");
  assert.ok(serverJob, "Server job must exist in ci.yml");
  assert.match(stripYamlComments(clientJob.text), /fail-fast:\s*false/);
  assert.match(stripYamlComments(serverJob.text), /fail-fast:\s*false/);

  const strippedCodeql = stripYamlComments(codeql.content);
  assert.match(strippedCodeql, /!github\.event\.repository\.private/);
  assert.match(strippedCodeql, /javascript-typescript/);
});
