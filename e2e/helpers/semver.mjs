import { readFileSync } from "node:fs";

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseSemver(raw) {
  if (typeof raw !== "string") {
    throw new Error(`Invalid semver input: ${String(raw)}`);
  }
  const m = raw.trim().match(SEMVER_RE);
  if (!m) {
    throw new Error(`Unable to parse semver: "${raw}"`);
  }
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split(".") : [],
  };
}

export function compareSemver(a, b) {
  const pa = typeof a === "string" ? parseSemver(a) : a;
  const pb = typeof b === "string" ? parseSemver(b) : b;

  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;

  // Release version > prerelease version
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;

  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i++) {
    if (i >= pa.prerelease.length) return -1;
    if (i >= pb.prerelease.length) return 1;
    const idA = pa.prerelease[i];
    const idB = pb.prerelease[i];
    const numA = /^\d+$/.test(idA);
    const numB = /^\d+$/.test(idB);
    if (numA && numB) {
      const diff = Number(idA) - Number(idB);
      if (diff !== 0) return diff < 0 ? -1 : 1;
    } else if (numA !== numB) {
      return numA ? -1 : 1;
    } else if (idA !== idB) {
      return idA < idB ? -1 : 1;
    }
  }
  return 0;
}

export const gte = (a, b) => compareSemver(a, b) >= 0;
export const gt = (a, b) => compareSemver(a, b) > 0;
export const lte = (a, b) => compareSemver(a, b) <= 0;
export const lt = (a, b) => compareSemver(a, b) < 0;

/**
 * Extracts the floor semver from common npm lower-bounded range strings (^x.y.z, ~x.y.z, >=x.y.z, =x.y.z, x.y.z).
 * Returns null for upper-only ranges (<, <=), multi-range expressions (||), or non-semver specs.
 */
export function extractRangeFloor(range) {
  if (typeof range !== "string") return null;
  const trimmed = range.trim();
  if (!trimmed || trimmed.includes("||") || trimmed.startsWith("<")) return null;
  const match = trimmed.match(/^(?:(?:\^|~|>=|=)\s*)?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\s|$)/);
  return match ? match[1] : null;
}

export function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, "utf8"));
}

/**
 * Exhaustively scans lockfile.packages for both top-level ("node_modules/<pkg>")
 * and arbitrarily nested (".../node_modules/<pkg>") copies of pkgName.
 */
export function findLockfilePackages(lockfile, pkgName) {
  const packages = lockfile?.packages ?? {};
  const exactKey = `node_modules/${pkgName}`;
  const nestedSuffix = `/node_modules/${pkgName}`;
  const matches = [];

  for (const [key, entry] of Object.entries(packages)) {
    if (key === exactKey || key.endsWith(nestedSuffix)) {
      matches.push({ key, version: entry?.version, entry });
    }
  }
  return matches;
}

/**
 * Returns top-level entry version from lockfile.packages["node_modules/<pkgName>"].
 */
export function getTopLevelVersion(lockfile, pkgName) {
  return lockfile?.packages?.[`node_modules/${pkgName}`]?.version ?? null;
}
