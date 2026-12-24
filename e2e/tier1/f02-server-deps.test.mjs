import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { runNpmAudit } from "../helpers/audit.mjs";
import { SERVER_DIR } from "../helpers/paths.mjs";
import {
  findLockfilePackages,
  getTopLevelVersion,
  gte,
  parseSemver,
  readJson,
} from "../helpers/semver.mjs";

const lockPath = join(SERVER_DIR, "package-lock.json");

test("T1-F02-01: server lockfile resolves patched fastify (5.x >= 5.12.10)", () => {
  const lock = readJson(lockPath);
  const version = getTopLevelVersion(lock, "fastify");
  assert.ok(version, "node_modules/fastify must exist in server/package-lock.json");
  assert.equal(parseSemver(version).major, 5, `Expected fastify 5.x, got ${version}`);
  assert.ok(gte(version, "5.12.10"), `Expected fastify >= 5.12.10, got ${version}`);
});

test("T1-F02-02: server lockfile resolves patched @fastify/rate-limit (11.x >= 11.3.1)", () => {
  const lock = readJson(lockPath);
  const version = getTopLevelVersion(lock, "@fastify/rate-limit");
  assert.ok(version, "node_modules/@fastify/rate-limit must exist in server/package-lock.json");
  assert.equal(parseSemver(version).major, 11, `Expected @fastify/rate-limit 11.x, got ${version}`);
  assert.ok(
    gte(version, "11.3.1"),
    `Expected @fastify/rate-limit >= 11.3.1 (GHSA-24mh-2vvh-5r45), got ${version}`,
  );
});

test("T1-F02-03: server lockfile resolves patched Fastify transitive security dependencies", () => {
  const lock = readJson(lockPath);
  const checks = [
    ["@fastify/proxy-addr", "5.1.3", "GHSA-8cmm-mhw6-v7xq / GHSA-fmr2-3fr5-78g8"],
    ["@fastify/forwarded", "3.1.2", "GHSA-2849-m2w7-xm8f"],
    ["find-my-way", "9.10.2", "GHSA-fcj7-c534-vj7f"],
  ];

  for (const [pkgName, minVer, advisory] of checks) {
    const copies = findLockfilePackages(lock, pkgName);
    assert.ok(copies.length >= 1, `Expected ${pkgName} in server/package-lock.json`);
    for (const { key, version } of copies) {
      assert.ok(
        gte(version, minVer),
        `${key} has vulnerable ${pkgName}@${version} (need >= ${minVer} for ${advisory})`,
      );
    }
  }
});

test("T1-F02-04: server lockfile resolves patched semver, tsx, and @types/node", () => {
  const lock = readJson(lockPath);
  const semverCopies = findLockfilePackages(lock, "semver");
  assert.ok(semverCopies.length >= 1, "Expected semver in server/package-lock.json");
  for (const { key, version } of semverCopies) {
    const parsed = parseSemver(version);
    if (parsed.major === 7) {
      assert.ok(gte(version, "7.8.6"), `${key} has vulnerable semver@${version} (need >= 7.8.6)`);
    } else if (parsed.major === 6) {
      assert.ok(gte(version, "6.3.2"), `${key} has vulnerable semver@${version} (need >= 6.3.2)`);
    }
  }

  const tsx = getTopLevelVersion(lock, "tsx");
  const typesNode = getTopLevelVersion(lock, "@types/node");
  assert.ok(tsx && gte(tsx, "4.23.16"), `Expected tsx >= 4.23.16, got ${tsx}`);
  assert.ok(typesNode && gte(typesNode, "24.19.5"), `Expected @types/node >= 24.19.5, got ${typesNode}`);
});

test("T1-F02-05: server lockfile updates @openai/codex-sdk to >= 0.180.0", () => {
  const lock = readJson(lockPath);
  const sdk = getTopLevelVersion(lock, "@openai/codex-sdk");
  assert.ok(sdk, "node_modules/@openai/codex-sdk must exist in server/package-lock.json");
  assert.ok(gte(sdk, "0.180.0"), `Expected @openai/codex-sdk >= 0.180.0, got ${sdk}`);
});

test("T1-F02-06: npm audit --package-lock-only --audit-level=low passes with 0 vulns in server/", () => {
  const audit = runNpmAudit(SERVER_DIR, { auditLevel: "low" });
  assert.equal(
    audit.total,
    0,
    `Expected 0 vulnerabilities in server/, found ${audit.total}: ${JSON.stringify(audit.counts)} (${audit.advisoryIds.join(", ")})`,
  );
  assert.equal(audit.status, 0, `Expected npm audit exit status 0 in server/, got ${audit.status}`);
});
