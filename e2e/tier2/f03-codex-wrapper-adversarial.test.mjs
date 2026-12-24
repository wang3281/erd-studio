import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SERVER_SCRIPTS_DIR, SERVER_SRC_DIR } from "../helpers/paths.mjs";

const WRAPPER_PATH = join(SERVER_SCRIPTS_DIR, "codex-ephemeral-wrapper.mjs");
const CODEX_TEST_PATH = join(SERVER_SRC_DIR, "codex-wrapper.test.ts");

function waitForFile(filePath, timeoutMs = 2_500) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (existsSync(filePath)) return resolve();
      if (Date.now() >= deadline) return reject(new Error(`Timed out waiting for ${filePath}`));
      setTimeout(tick, 10);
    };
    tick();
  });
}

function isRunning(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err.code === "ESRCH") return false;
    throw err;
  }
}

async function waitForExit(pid, timeoutMs = 2_500) {
  const deadline = Date.now() + timeoutMs;
  while (isRunning(pid)) {
    if (Date.now() >= deadline) throw new Error(`PID ${pid} survived SIGTERM`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

test("T2-F03-01: codex wrapper rejects invocation without ERD_CODEX_REAL_PATH", () => {
  const env = { ...process.env };
  delete env.ERD_CODEX_REAL_PATH;

  const res = spawnSync(process.execPath, [WRAPPER_PATH, "exec"], {
    env,
    encoding: "utf8",
    timeout: 3_000,
  });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /ERD_CODEX_REAL_PATH is required/);
});

test("T2-F03-02: codex wrapper rejects disallowed or empty subcommands without executing target binary", () => {
  const dir = mkdtempSync(join(tmpdir(), "erd-e2e-f03-cmd-"));
  const fakeCodex = join(dir, "fake-codex.mjs");
  const sentinel = join(dir, "executed.sentinel");
  try {
    writeFileSync(
      fakeCodex,
      `#!/usr/bin/env node\nimport { writeFileSync } from "node:fs";\nwriteFileSync(process.env.SENTINEL, "ran");\n`,
      { mode: 0o700 },
    );

    for (const args of [[], ["login"], ["status"], ["--help"], ["exec-evil"]]) {
      const res = spawnSync(process.execPath, [WRAPPER_PATH, ...args], {
        env: { ...process.env, ERD_CODEX_REAL_PATH: fakeCodex, SENTINEL: sentinel },
        encoding: "utf8",
        timeout: 3_000,
      });
      assert.equal(res.status, 1, `Expected exit 1 for args ${JSON.stringify(args)}`);
      assert.match(res.stderr, /Codex wrapper only supports the exec command/);
      assert.equal(existsSync(sentinel), false, `Target binary must never execute for ${JSON.stringify(args)}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("T2-F03-03: codex wrapper handles missing or unexecutable ERD_CODEX_REAL_PATH cleanly", () => {
  const missingPath = join(tmpdir(), `nonexistent-codex-${Date.now()}`);
  const t0 = Date.now();
  const res = spawnSync(process.execPath, [WRAPPER_PATH, "exec"], {
    env: { ...process.env, ERD_CODEX_REAL_PATH: missingPath },
    encoding: "utf8",
    timeout: 3_000,
  });
  const elapsed = Date.now() - t0;
  assert.equal(res.status, 1);
  assert.match(res.stderr, /Failed to start bundled Codex/);
  assert.ok(elapsed < 1_500, `Missing binary should fail fast, took ${elapsed}ms`);
});

test("T2-F03-04: boundary ERD_CODEX_KILL_GRACE_MS values (0, -1, NaN string) behave safely", async () => {
  const dir = mkdtempSync(join(tmpdir(), "erd-e2e-f03-bounds-"));
  const quickScript = join(dir, "quick.mjs");
  const stubbornScript = join(dir, "stubborn.mjs");
  const readyFile = join(dir, "ready");
  try {
    writeFileSync(quickScript, `#!/usr/bin/env node\nprocess.exit(0);\n`, { mode: 0o700 });
    writeFileSync(
      stubbornScript,
      `#!/usr/bin/env node\nimport { writeFileSync } from "node:fs";\nprocess.on("SIGTERM", () => {});\nwriteFileSync(process.env.READY_FILE, "1");\nsetInterval(() => {}, 1000);\n`,
      { mode: 0o700 },
    );

    // Invalid grace values ("-1", "not-a-number") fall back cleanly without crashing
    for (const grace of ["-1", "not-a-number"]) {
      const res = spawnSync(process.execPath, [WRAPPER_PATH, "exec"], {
        env: { ...process.env, ERD_CODEX_REAL_PATH: quickScript, ERD_CODEX_KILL_GRACE_MS: grace },
        encoding: "utf8",
        timeout: 3_000,
      });
      assert.equal(res.status, 0, `Grace value "${grace}" should not crash normal execution`);
    }

    // Grace 0 escalates immediately to SIGKILL
    const wrapper = spawn(process.execPath, [WRAPPER_PATH, "exec"], {
      env: {
        ...process.env,
        ERD_CODEX_REAL_PATH: stubbornScript,
        ERD_CODEX_KILL_GRACE_MS: "0",
        READY_FILE: readyFile,
      },
      stdio: "ignore",
    });
    await waitForFile(readyFile);
    const t0 = Date.now();
    wrapper.kill("SIGTERM");
    await once(wrapper, "exit");
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 600, `ERD_CODEX_KILL_GRACE_MS=0 should escalate immediately, took ${elapsed}ms`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("T2-F03-05: tight-timing stress test (5 consecutive SIGTERM process-group cycles)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "erd-e2e-f03-stress-"));
  const fakeCodex = join(dir, "fake.mjs");
  const gcScript = join(dir, "gc.mjs");

  try {
    writeFileSync(
      gcScript,
      `import { writeFileSync } from "node:fs";\nprocess.on("SIGTERM", () => { writeFileSync(process.env.GC_SIG, "SIGTERM"); process.exit(0); });\nwriteFileSync(process.env.GC_READY, "1");\nsetInterval(() => {}, 1000);\n`,
    );
    writeFileSync(
      fakeCodex,
      `#!/usr/bin/env node\nimport { spawn } from "node:child_process";\nimport { writeFileSync } from "node:fs";\nprocess.on("SIGTERM", () => { writeFileSync(process.env.P_SIG, "SIGTERM"); setTimeout(() => process.exit(0), 10); });\nconst gc = spawn(process.execPath, [process.env.GC_SCRIPT], { env: process.env, stdio: "ignore" });\nwriteFileSync(process.env.GC_PID, String(gc.pid));\nsetInterval(() => {}, 1000);\n`,
      { mode: 0o700 },
    );

    for (let run = 1; run <= 5; run++) {
      const gcReady = join(dir, `gc-${run}.ready`);
      const gcPidFile = join(dir, `gc-${run}.pid`);
      const gcSig = join(dir, `gc-${run}.sig`);
      const pSig = join(dir, `p-${run}.sig`);

      const wrapper = spawn(process.execPath, [WRAPPER_PATH, "exec"], {
        env: {
          ...process.env,
          ERD_CODEX_REAL_PATH: fakeCodex,
          GC_SCRIPT: gcScript,
          GC_READY: gcReady,
          GC_PID: gcPidFile,
          GC_SIG: gcSig,
          P_SIG: pSig,
        },
        stdio: "ignore",
      });
      await waitForFile(gcReady);
      const gcPid = Number(readFileSync(gcPidFile, "utf8"));
      wrapper.kill("SIGTERM");
      await once(wrapper, "exit");
      await waitForExit(gcPid);

      assert.equal(readFileSync(pSig, "utf8"), "SIGTERM", `Run ${run}: parent missed SIGTERM`);
      assert.equal(readFileSync(gcSig, "utf8"), "SIGTERM", `Run ${run}: grandchild missed SIGTERM`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("T2-F03-06: zero SIGTERM race windows in codex-wrapper.test.ts and 3 consecutive clean test runs", () => {
  const source = readFileSync(CODEX_TEST_PATH, "utf8");
  const scriptRegex = /writeFileSync\(\s*([A-Za-z0-9_]+)\s*,\s*`([\s\S]*?)`/g;
  const raceFindings = [];

  for (const m of source.matchAll(scriptRegex)) {
    const line = source.slice(0, m.index).split("\n").length;
    const body = m[2];
    const sigIdx = body.indexOf('process.on("SIGTERM"');
    if (sigIdx === -1) continue;

    for (const rm of body.matchAll(/writeFileSync\([^;\n]*READY_FILE[^;\n]*\)/g)) {
      if (rm.index < sigIdx) {
        raceFindings.push(`line ${line}: READY_FILE written before SIGTERM listener`);
      }
    }
    const sigSnippet = body.slice(sigIdx, sigIdx + 120);
    const isSimpleExit = /^process\.on\("SIGTERM",\s*\(\)\s*=>\s*process\.exit\(0\)\)/.test(sigSnippet);
    const spawnIdx = body.indexOf("spawn(");
    if (!isSimpleExit && spawnIdx !== -1 && spawnIdx < sigIdx) {
      raceFindings.push(`line ${line}: grandchild spawned before SIGTERM listener`);
    }
  }

  assert.deepEqual(raceFindings, [], "codex-wrapper.test.ts still has SIGTERM registration race(s)");

  // Execute server/src/codex-wrapper.test.ts 3 times consecutively
  for (let i = 1; i <= 3; i++) {
    const run = spawnSync(process.execPath, ["--test", CODEX_TEST_PATH], {
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.equal(
      run.status,
      0,
      `codex-wrapper.test.ts failed on repetition ${i}/3:\n${run.stdout}\n${run.stderr}`,
    );
  }
});
