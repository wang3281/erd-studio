import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { runNpmAudit } from "../helpers/audit.mjs";
import { CLIENT_DIR } from "../helpers/paths.mjs";
import {
  findLockfilePackages,
  getTopLevelVersion,
  gte,
  lt,
  parseSemver,
  readJson,
} from "../helpers/semver.mjs";

const pkgPath = join(CLIENT_DIR, "package.json");
const lockPath = join(CLIENT_DIR, "package-lock.json");

test("T2-F01-01: zero vulnerable transitive or nested copies anywhere in client/package-lock.json", () => {
  const lock = readJson(lockPath);
  const violations = [];

  for (const { key, version } of findLockfilePackages(lock, "vite")) {
    if (lt(version, "7.3.8")) violations.push(`${key}@${version} (<7.3.8)`);
  }
  for (const { key, version } of findLockfilePackages(lock, "cross-spawn")) {
    if (lt(version, "7.1.2")) violations.push(`${key}@${version} (<7.1.2)`);
  }
  for (const { key, version } of findLockfilePackages(lock, "minimatch")) {
    const p = parseSemver(version);
    if ((p.major >= 7 && gte(version, "7.4.0") && lt(version, "11.0.21")) || (p.major === 11 && lt(version, "11.0.21"))) {
      violations.push(`${key}@${version} (vulnerable minimatch)`);
    }
  }
  for (const { key, version } of findLockfilePackages(lock, "semver")) {
    const p = parseSemver(version);
    if (p.major === 6 && lt(version, "6.3.2")) violations.push(`${key}@${version} (<6.3.2)`);
    if (p.major === 7 && lt(version, "7.8.6")) violations.push(`${key}@${version} (<7.8.6)`);
  }
  for (const { key, version } of findLockfilePackages(lock, "esbuild")) {
    if (lt(version, "0.28.1")) violations.push(`${key}@${version} (<0.28.1)`);
  }

  assert.deepEqual(violations, [], `Vulnerable lockfile copies detected in client/package-lock.json`);
});

test("T2-F01-02: no hidden overrides or resolutions pinning vulnerable packages in client manifest/lockfile", () => {
  const pkg = readJson(pkgPath);
  const lock = readJson(lockPath);
  const rootPkg = lock.packages?.[""] ?? {};

  for (const target of ["minimatch", "cross-spawn", "semver", "vite"]) {
    assert.equal(pkg.overrides?.[target], undefined, `client/package.json overrides.${target} must not exist`);
    assert.equal(pkg.resolutions?.[target], undefined, `client/package.json resolutions.${target} must not exist`);
    assert.equal(rootPkg.overrides?.[target], undefined, `client/package-lock.json root overrides.${target} must not exist`);
  }
});

test("T2-F01-03: exact manifest-to-lockfile dependency parity (npm ci dry invariant)", () => {
  const pkg = readJson(pkgPath);
  const lock = readJson(lockPath);
  const root = lock.packages?.[""] ?? {};

  assert.deepEqual(root.dependencies ?? {}, pkg.dependencies ?? {});
  assert.deepEqual(root.devDependencies ?? {}, pkg.devDependencies ?? {});
});

test("T2-F01-04: client lockfile cryptographic integrity and HTTPS registry hygiene", () => {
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
    if (/^(http:|git\+|file:)/.test(entry.resolved ?? "")) {
      badEntries.push(`${key}: disallowed resolved scheme (${entry.resolved})`);
    }
  }
  assert.deepEqual(badEntries, [], "Lockfile integrity/resolved violations in client/package-lock.json");
});

test("T2-F01-05: upgraded client majors and deferred breaking-major peer-dep guard", () => {
  const lock = readJson(lockPath);
  const upgradedMins = [
    ["vite", 8],
    ["@vitejs/plugin-react", 6],
    ["vitest", 5],
    ["globals", 17],
    ["typescript", 6],
  ];
  for (const [name, minMajor] of upgradedMins) {
    const ver = getTopLevelVersion(lock, name);
    assert.ok(ver, `Expected ${name} in client/package-lock.json`);
    assert.ok(
      parseSemver(ver).major >= minMajor,
      `Expected upgraded major ${name}@${ver} >= ${minMajor}.0.0`,
    );
  }

  const deferredCaps = [
    ["typescript", 7],
    ["@types/node", 26],
  ];
  for (const [name, forbiddenMajor] of deferredCaps) {
    const ver = getTopLevelVersion(lock, name);
    assert.ok(ver, `Expected ${name} in client/package-lock.json`);
    assert.ok(
      parseSemver(ver).major < forbiddenMajor,
      `Deferred semver-major violation: ${name}@${ver} must stay < ${forbiddenMajor}.0.0`,
    );
  }
});

test("T2-F01-06: CI-exact npm audit --package-lock-only --audit-level=moderate exits 0 in client/", () => {
  const audit = runNpmAudit(CLIENT_DIR, { auditLevel: "moderate" });
  const modOrHigher =
    (audit.counts.moderate ?? 0) + (audit.counts.high ?? 0) + (audit.counts.critical ?? 0);
  assert.equal(
    modOrHigher,
    0,
    `Expected 0 moderate/high/critical vulns in client/, found ${modOrHigher}: ${JSON.stringify(audit.counts)}`,
  );
  assert.equal(audit.status, 0);
});
