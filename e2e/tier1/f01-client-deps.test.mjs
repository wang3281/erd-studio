import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { runNpmAudit } from "../helpers/audit.mjs";
import { CLIENT_DIR } from "../helpers/paths.mjs";
import {
  extractRangeFloor,
  findLockfilePackages,
  getTopLevelVersion,
  gte,
  parseSemver,
  readJson,
} from "../helpers/semver.mjs";

const pkgPath = join(CLIENT_DIR, "package.json");
const lockPath = join(CLIENT_DIR, "package-lock.json");

test("T1-F01-01: stale minimatch override removed from client/package.json", () => {
  const pkg = readJson(pkgPath);
  assert.equal(
    pkg.overrides?.minimatch,
    undefined,
    `Expected stale overrides.minimatch to be removed from client/package.json, found ${JSON.stringify(pkg.overrides?.minimatch)}`,
  );
});

test("T1-F01-02: client lockfile resolves patched vite (8.x >= 8.4.6)", () => {
  const lock = readJson(lockPath);
  const version = getTopLevelVersion(lock, "vite");
  assert.ok(version, "node_modules/vite must exist in client/package-lock.json");
  const parsed = parseSemver(version);
  assert.ok(parsed.major >= 8, `Expected vite major >= 8, got ${version}`);
  assert.ok(gte(version, "8.4.6"), `Expected vite >= 8.4.6, got ${version}`);
});

test("T1-F01-03: client lockfile resolves patched cross-spawn and minimatch", () => {
  const lock = readJson(lockPath);
  const crossSpawn = getTopLevelVersion(lock, "cross-spawn");
  const minimatch = getTopLevelVersion(lock, "minimatch");

  assert.ok(crossSpawn, "node_modules/cross-spawn must exist in client/package-lock.json");
  assert.ok(gte(crossSpawn, "7.1.2"), `Expected cross-spawn >= 7.1.2, got ${crossSpawn}`);

  assert.ok(minimatch, "node_modules/minimatch must exist in client/package-lock.json");
  assert.ok(gte(minimatch, "11.0.21"), `Expected minimatch >= 11.0.21, got ${minimatch}`);
});

test("T1-F01-04: client lockfile resolves patched semver across all 6.x and 7.x copies", () => {
  const lock = readJson(lockPath);
  const copies = findLockfilePackages(lock, "semver");
  assert.ok(copies.length >= 1, "Expected at least one semver entry in client/package-lock.json");

  for (const { key, version } of copies) {
    assert.ok(version, `Missing version for ${key}`);
    const parsed = parseSemver(version);
    if (parsed.major === 6) {
      assert.ok(gte(version, "6.3.2"), `${key} has vulnerable semver ${version} (need >= 6.3.2)`);
    } else if (parsed.major === 7) {
      assert.ok(gte(version, "7.8.6"), `${key} has vulnerable semver ${version} (need >= 7.8.6)`);
    }
  }
});

test("T1-F01-05: client devDependencies updated on Node 22+ floors", () => {
  const pkg = readJson(pkgPath);
  const lock = readJson(lockPath);
  const floors = [
    ["vite", "8.4.6"],
    ["vitest", "5.1.2"],
    ["globals", "17.15.1"],
    ["typescript", "6.0.3"],
    ["eslint", "10.17.0"],
    ["typescript-eslint", "8.77.0"],
    ["@playwright/test", "1.66.1"],
    ["@axe-core/playwright", "4.14.1"],
    ["@types/node", "24.19.5"],
    ["@types/react", "19.3.4"],
    ["@vitejs/plugin-react", "6.4.0"],
    ["eslint-plugin-react-refresh", "0.5.8"],
    ["fake-indexeddb", "6.2.9"],
  ];

  for (const [name, minVer] of floors) {
    const declared = pkg.devDependencies?.[name];
    assert.ok(declared, `Expected ${name} in client/package.json devDependencies`);
    const floor = extractRangeFloor(declared);
    assert.ok(floor, `Could not extract lower-bounded semver floor from client/package.json ${name}="${declared}"`);
    assert.ok(
      gte(floor, minVer),
      `Expected client/package.json ${name} floor >= ${minVer}, found "${declared}" (floor=${floor})`,
    );

    const actual = getTopLevelVersion(lock, name);
    assert.ok(actual, `Expected ${name} in client/package-lock.json`);
    assert.ok(
      gte(actual, minVer),
      `Expected client lockfile ${name} >= ${minVer}, found ${actual}`,
    );
  }
});

test("T1-F01-06: npm audit --package-lock-only --audit-level=low passes with 0 vulns in client/", () => {
  const audit = runNpmAudit(CLIENT_DIR, { auditLevel: "low" });
  assert.equal(
    audit.total,
    0,
    `Expected 0 vulnerabilities in client/, found ${audit.total}: ${JSON.stringify(audit.counts)} (${audit.advisoryIds.join(", ")})`,
  );
  assert.equal(audit.status, 0, `Expected npm audit exit status 0 in client/, got ${audit.status}`);
});

test("T1-F01-07: the caches of client typecheck and lint follow contents and installed packages", async () => {
  const { typecheck, build, lint } = readJson(pkgPath).scripts;
  // tsc -b trusts file times and does not look at packages, so with a cache it misses errors.
  assert.doesNotMatch(`${typecheck} && ${build}`, /\btsc\s+(?:-b|--build)\b/);
  assert.match(lint, /^eslint \. .*--cache-strategy content --cache-location node_modules\//);

  // A small client with the real config and the real packages, so that the test may change its files.
  const copy = mkdtempSync(join(tmpdir(), "erd-lint-cache-"));
  try {
    for (const name of readdirSync(CLIENT_DIR)) {
      if (/^(package\.json|eslint\.config\.js|eslint-rules\.js|tsconfig.*\.json|(vite|playwright)\.config\.ts)$/.test(name)) copyFileSync(join(CLIENT_DIR, name), join(copy, name));
    }
    for (const folder of ["node_modules", "e2e", "src/core/parts"]) mkdirSync(join(copy, folder), { recursive: true });
    for (const name of readdirSync(join(CLIENT_DIR, "node_modules"))) {
      if (!name.startsWith(".")) symlinkSync(join(CLIENT_DIR, "node_modules", name), join(copy, "node_modules", name));
    }
    const installed = join(copy, "node_modules/.package-lock.json");
    copyFileSync(join(CLIENT_DIR, "node_modules/.package-lock.json"), installed);
    copyFileSync(join(CLIENT_DIR, "src/env.d.ts"), join(copy, "src/env.d.ts"));
    writeFileSync(join(copy, "src/core/use.ts"), 'import { work } from "./between";\n\nwork();\n');
    writeFileSync(join(copy, "src/core/between.ts"), 'export * from "./parts";\n');
    const source = join(copy, "src/core/parts/index.ts");
    const runLint = () => spawnSync(process.execPath, [join(CLIENT_DIR, "node_modules/eslint/bin/eslint.js"), ...lint.split(/\s+/).slice(1)], { cwd: copy, encoding: "utf8" });

    writeFileSync(source, "export const work = (): void => {};\n");
    const before = runLint();
    assert.equal(before.status, 0, before.stdout + before.stderr);
    assert.ok(existsSync(join(copy, "node_modules/.cache/eslint")), "The first run must leave a cache for the second one");

    // The lint cache looks at one file at a time. Rules that use types depend on the files behind it too.
    writeFileSync(source, "export const work = async (): Promise<void> => {};\n");
    const after = runLint();
    assert.equal(after.status, 1, `use.ts did not change, but what it imports did\n${after.stdout}${after.stderr}`);
    assert.match(after.stdout, /use\.ts[\s\S]*no-floating-promises/);

    const configUrl = pathToFileURL(join(copy, "eslint.config.js")).href;
    const settingsForAllFiles = async (run) => JSON.stringify((await import(`${configUrl}?${run}`)).default
      .filter(({ files, settings }) => settings && files?.includes("**/*.{ts,tsx}")).map(({ settings }) => settings));
    const old = await settingsForAllFiles("before");
    writeFileSync(installed, `${readFileSync(installed, "utf8")}\n`);
    assert.notEqual(await settingsForAllFiles("after"), old, "ESLint must drop its cache after an update");
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
});
