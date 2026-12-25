import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { runNpmAudit } from "../helpers/audit.mjs";
import { SERVER_DIR } from "../helpers/paths.mjs";
import {
  extractRangeFloor,
  findLockfilePackages,
  getTopLevelVersion,
  gte,
  lt,
  parseSemver,
  readJson,
} from "../helpers/semver.mjs";

const pkgPath = join(SERVER_DIR, "package.json");
const lockPath = join(SERVER_DIR, "package-lock.json");

test("T2-F02-01: zero vulnerable copies anywhere in server/package-lock.json (including nested copies)", () => {
  const lock = readJson(lockPath);
  const floors = [
    ["fastify", "5.12.10"],
    ["@fastify/rate-limit", "11.3.1"],
    ["@fastify/proxy-addr", "5.1.3"],
    ["@fastify/forwarded", "3.1.2"],
    ["find-my-way", "9.10.2"],
  ];

  const violations = [];
  for (const [name, minVer] of floors) {
    const copies = findLockfilePackages(lock, name);
    if (copies.length === 0) violations.push(`missing ${name}`);
    for (const { key, version } of copies) {
      if (lt(version, minVer)) violations.push(`${key}@${version} (<${minVer})`);
    }
  }
  for (const { key, version } of findLockfilePackages(lock, "semver")) {
    const p = parseSemver(version);
    if (p.major === 6 && lt(version, "6.3.2")) violations.push(`${key}@${version} (<6.3.2)`);
    if (p.major === 7 && lt(version, "7.8.6")) violations.push(`${key}@${version} (<7.8.6)`);
  }

  assert.deepEqual(violations, [], "Vulnerable packages found in server/package-lock.json");
});

test("T2-F02-02: server/package.json declared semver floors prevent downgrade on fresh install", () => {
  const pkg = readJson(pkgPath);
  const allDeps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };

  const floors = [
    ["fastify", "5.12.10"],
    ["@fastify/rate-limit", "11.3.1"],
    ["better-sqlite3", "13.2.0"],
    ["dotenv", "18.0.10"],
    ["tsx", "4.23.16"],
    ["typescript", "6.0.3"],
    ["@types/better-sqlite3", "9.6.0"],
    ["@types/node", "24.19.5"],
  ];
  for (const [name, minVer] of floors) {
    const range = allDeps[name];
    assert.ok(range, `Expected ${name} declared in server/package.json`);
    const floor = extractRangeFloor(range);
    assert.ok(floor, `Unable to extract semver floor from ${name}: "${range}"`);
    assert.ok(
      gte(floor, minVer),
      `server/package.json range for ${name} ("${range}") allows downgrade below ${minVer}`,
    );
  }
});

test("T2-F02-03: exact server manifest-to-lockfile dependency parity (npm ci invariant)", () => {
  const pkg = readJson(pkgPath);
  const lock = readJson(lockPath);
  const root = lock.packages?.[""] ?? {};

  assert.deepEqual(root.dependencies ?? {}, pkg.dependencies ?? {});
  assert.deepEqual(root.devDependencies ?? {}, pkg.devDependencies ?? {});
});

test("T2-F02-04: server lockfile cryptographic integrity and HTTPS registry hygiene", () => {
  const lock = readJson(lockPath);
  assert.equal(lock.lockfileVersion, 3);

  const badEntries = [];
  for (const [key, entry] of Object.entries(lock.packages ?? {})) {
    if (key === "" || entry.link) continue;
    if (typeof entry.integrity !== "string" || !/^(sha512|sha256|sha384)-/.test(entry.integrity)) {
      badEntries.push(`${key}: missing/weak integrity`);
    }
    if (typeof entry.resolved !== "string" || !entry.resolved.startsWith("https://")) {
      badEntries.push(`${key}: non-HTTPS resolved URL (${entry.resolved})`);
    }
  }
  assert.deepEqual(badEntries, [], "Lockfile integrity/resolved violations in server/package-lock.json");
});

test("T2-F02-05: Node 22.14+ engine, upgraded majors, allowScripts pin, and deferred major guard", () => {
  const pkg = readJson(pkgPath);
  const lock = readJson(lockPath);

  assert.equal(pkg.engines?.node, ">=22.14", "server/package.json must require the first Node.js 22 that better-sqlite3 13 runs on");
  const betterSqliteVer = getTopLevelVersion(lock, "better-sqlite3");
  assert.ok(betterSqliteVer && parseSemver(betterSqliteVer).major >= 13, "better-sqlite3 must be >= 13");
  assert.equal(
    pkg.allowScripts?.[`better-sqlite3@${betterSqliteVer}`],
    true,
    `server/package.json allowScripts must pin exact better-sqlite3@${betterSqliteVer}`,
  );
  assert.ok(parseSemver(getTopLevelVersion(lock, "dotenv")).major >= 18, "dotenv must be >= 18");
  assert.equal(parseSemver(getTopLevelVersion(lock, "fastify")).major, 5, "fastify must stay 5.x");
  assert.equal(parseSemver(getTopLevelVersion(lock, "typescript")).major, 6, "typescript must stay 6.x (< 7)");
  assert.ok(parseSemver(getTopLevelVersion(lock, "@types/node")).major < 26, "@types/node must stay < 26 for Node 22/24 targets");
});

test("T2-F02-06: CI-exact npm audit --package-lock-only --audit-level=moderate exits 0 in server/", () => {
  const audit = runNpmAudit(SERVER_DIR, { auditLevel: "moderate" });
  const modOrHigher =
    (audit.counts.moderate ?? 0) + (audit.counts.high ?? 0) + (audit.counts.critical ?? 0);
  assert.equal(
    modOrHigher,
    0,
    `Expected 0 moderate/high/critical vulns in server/, found ${modOrHigher}: ${JSON.stringify(audit.counts)}`,
  );
  assert.equal(audit.status, 0);
});
