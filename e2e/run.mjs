#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { E2E_DIR, HELPERS_DIR } from "./helpers/paths.mjs";

const VALID_TIERS = new Set(["1", "2", "3", "4", "all"]);

function printUsage() {
  console.error(
    [
      "Usage: node e2e/run.mjs [--tier=1|2|3|4|all] [--filter=<regex>] [--file=<substr>] [--concurrency=<N>]",
      "",
      "Options:",
      "  --tier=1|2|3|4|all   Select tier(s) to run (default: all). Also accepts `--tier 1`.",
      "  --filter=<regex>     Filter tests by name (passed to node --test-name-pattern).",
      "  --file=<substr>      Only run test files whose relative path under e2e/ contains <substr>.",
      "  --concurrency=<N>    Max parallel test files (default: 4).",
    ].join("\n"),
  );
}

function parseArgs(argv) {
  let tier = "all";
  let filter = null;
  let filterProvided = false;
  let fileSubstr = null;
  let fileProvided = false;
  let concurrency = 4;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      printUsage();
      process.exit(0);
    } else if (arg.startsWith("--tier=")) {
      tier = arg.slice("--tier=".length);
    } else if (arg === "--tier") {
      tier = argv[++i] ?? "";
    } else if (arg.startsWith("--filter=")) {
      filterProvided = true;
      filter = arg.slice("--filter=".length);
    } else if (arg === "--filter") {
      filterProvided = true;
      filter = argv[++i] ?? "";
    } else if (arg.startsWith("--file=")) {
      fileProvided = true;
      fileSubstr = arg.slice("--file=".length);
    } else if (arg === "--file") {
      fileProvided = true;
      fileSubstr = argv[++i] ?? "";
    } else if (arg.startsWith("--concurrency=")) {
      concurrency = Number(arg.slice("--concurrency=".length));
    } else if (arg === "--concurrency") {
      concurrency = Number(argv[++i]);
    } else {
      console.error(`Unknown argument: ${arg}`);
      printUsage();
      process.exit(2);
    }
  }

  if (!VALID_TIERS.has(tier)) {
    console.error(`Invalid --tier value: "${tier}". Expected one of: 1, 2, 3, 4, all.`);
    printUsage();
    process.exit(2);
  }
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 32) {
    console.error(`Invalid --concurrency value: "${concurrency}". Expected integer 1..32.`);
    printUsage();
    process.exit(2);
  }
  if (fileProvided) {
    if (typeof fileSubstr !== "string" || fileSubstr.trim() === "") {
      console.error("Invalid --file value: expected a non-empty relative path substring.");
      printUsage();
      process.exit(2);
    }
  }
  if (filterProvided) {
    if (typeof filter !== "string" || filter.trim() === "") {
      console.error("Invalid --filter value: expected a non-empty regular expression.");
      printUsage();
      process.exit(2);
    }
    try {
      const m = /^\/(.*)\/([a-z]*)$/.exec(filter);
      if (m) new RegExp(m[1], m[2]);
      else new RegExp(filter);
    } catch (err) {
      console.error(`Invalid --filter regex "${filter}": ${err.message}`);
      printUsage();
      process.exit(2);
    }
  }

  return { tier, filter, fileSubstr, concurrency };
}

function discoverFiles(tier, fileSubstr) {
  const tiers = tier === "all" ? ["1", "2", "3", "4"] : [tier];
  const files = [];

  for (const t of tiers) {
    const dir = join(E2E_DIR, `tier${t}`);
    if (!existsSync(dir)) {
      console.error(`Missing tier directory: ${dir}`);
      process.exit(2);
    }
    const entries = readdirSync(dir)
      .filter((name) => name.endsWith(".test.mjs"))
      .sort((a, b) => a.localeCompare(b))
      .map((name) => join(dir, name));

    const matched = fileSubstr
      ? entries.filter((f) => relative(E2E_DIR, f).replace(/\\/g, "/").includes(fileSubstr))
      : entries;

    if (!fileSubstr && matched.length === 0) {
      console.error(`No *.test.mjs files found in ${dir}`);
      process.exit(2);
    }
    files.push(...matched);
  }

  if (files.length === 0) {
    console.error(`No matching *.test.mjs files discovered (tier=${tier}, file=${fileSubstr ?? "*"})`);
    process.exit(2);
  }
  return files;
}

const { tier, filter, fileSubstr, concurrency } = parseArgs(process.argv.slice(2));
const testFiles = discoverFiles(tier, fileSubstr);
const loaderUrl = pathToFileURL(join(HELPERS_DIR, "ts-loader.mjs")).href;

const nodeArgs = [
  "--import",
  loaderUrl,
  "--test",
  "--test-timeout=45000",
  `--test-concurrency=${concurrency}`,
  "--test-reporter=spec",
];

if (filter) {
  nodeArgs.push(`--test-name-pattern=${filter}`);
}
nodeArgs.push(...testFiles);

const isPosix = process.platform !== "win32";

const child = spawn(process.execPath, nodeArgs, {
  stdio: "inherit",
  env: process.env,
  detached: isPosix,
});

let interrupted = false;
let escalateTimer = null;

function signalProcessGroup(sig) {
  if (isPosix && child.pid) {
    try {
      process.kill(-child.pid, sig);
      return;
    } catch (err) {
      if (err && err.code === "ESRCH") {
        return;
      }
    }
  }
  try {
    child.kill(sig);
  } catch {
    // ignore already exited
  }
}

function isProcessGroupAlive(pgid) {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

async function drainProcessGroup(pgid) {
  const deadline = Date.now() + 400;
  while (Date.now() < deadline) {
    if (!isProcessGroupAlive(pgid)) {
      return;
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  if (isProcessGroupAlive(pgid)) {
    try {
      process.kill(-pgid, "SIGKILL");
    } catch {
      // ignore ESRCH / already exited
    }
    await new Promise((r) => setTimeout(r, 30));
  }
}

const forwardSignal = (sig) => {
  interrupted = true;
  if (child.exitCode === null && child.signalCode === null) {
    signalProcessGroup(sig);
    if (!escalateTimer && isPosix && child.pid) {
      escalateTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          signalProcessGroup("SIGKILL");
        }
      }, 500);
      escalateTimer.unref?.();
    }
  }
};
process.on("SIGINT", () => forwardSignal("SIGINT"));
process.on("SIGTERM", () => forwardSignal("SIGTERM"));

child.once("exit", async (code, signal) => {
  if (escalateTimer) {
    clearTimeout(escalateTimer);
    escalateTimer = null;
  }
  if ((interrupted || signal) && isPosix && child.pid) {
    await drainProcessGroup(child.pid);
  }
  if (interrupted || signal) {
    process.exitCode = 1;
  } else {
    process.exitCode = code ?? 1;
  }
});
