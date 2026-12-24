import { spawnSync } from "node:child_process";

const auditCache = new Map();

/**
 * Runs `npm audit --package-lock-only --audit-level=<level> --json` bounded by
 * explicit retry & timeout limits so registry stalls never hang the suite.
 */
export function runNpmAudit(packageDir, { auditLevel = "low", timeoutMs = 25_000, useCache = true } = {}) {
  const cacheKey = `${packageDir}::${auditLevel}`;
  if (useCache && auditCache.has(cacheKey)) {
    return auditCache.get(cacheKey);
  }

  const args = [
    "audit",
    "--package-lock-only",
    `--audit-level=${auditLevel}`,
    "--json",
    "--fetch-retries=1",
    "--fetch-timeout=15000",
  ];

  const proc = spawnSync("npm", args, {
    cwd: packageDir,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });

  if (proc.error) {
    throw new Error(`npm audit failed to execute in ${packageDir}: ${proc.error.message}`);
  }

  let parsed = null;
  const stdout = (proc.stdout || "").trim();
  if (stdout) {
    try {
      parsed = JSON.parse(stdout);
    } catch {
      // Fallback: find outermost JSON object if npm emitted warnings before JSON
      const start = stdout.indexOf("{");
      const end = stdout.lastIndexOf("}");
      if (start !== -1 && end > start) {
        parsed = JSON.parse(stdout.slice(start, end + 1));
      }
    }
  }

  if (parsed?.error) {
    throw new Error(
      `npm audit registry error in ${packageDir}: ${parsed.error.code ?? ""} ${parsed.error.summary ?? JSON.stringify(parsed.error)}`,
    );
  }

  if (!parsed || !parsed.metadata?.vulnerabilities) {
    throw new Error(
      `Unexpected npm audit output in ${packageDir} (status=${proc.status}): ${stdout.slice(0, 400)} stderr=${(proc.stderr || "").slice(0, 400)}`,
    );
  }

  const counts = parsed.metadata.vulnerabilities;
  const advisoryIds = Object.keys(parsed.vulnerabilities ?? {});

  const result = {
    status: proc.status,
    counts,
    total: counts.total ?? 0,
    advisoryIds,
    raw: parsed,
  };

  if (useCache) {
    auditCache.set(cacheKey, result);
  }
  return result;
}
