import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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
    if (Date.now() >= deadline) throw new Error(`Process ${pid} still running after ${timeoutMs}ms`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

test("T1-F03-01: codex wrapper is executable and injects mandatory ephemeral isolation flags", async () => {
  const mode = statSync(WRAPPER_PATH).mode;
  assert.notEqual(mode & 0o111, 0, "codex-ephemeral-wrapper.mjs must have execute permission");

  const dir = mkdtempSync(join(tmpdir(), "erd-e2e-f03-"));
  const fakeCodex = join(dir, "fake-codex.mjs");
  const argsFile = join(dir, "args.json");
  try {
    writeFileSync(
      fakeCodex,
      `#!/usr/bin/env node\nimport { writeFileSync } from "node:fs";\nwriteFileSync(process.env.ARGS_FILE, JSON.stringify(process.argv.slice(2)));\n`,
      { mode: 0o700 },
    );

    const child = spawn(process.execPath, [WRAPPER_PATH, "exec", "--experimental-json", "--model", "o3"], {
      env: { ...process.env, ERD_CODEX_REAL_PATH: fakeCodex, ARGS_FILE: argsFile },
      stdio: "ignore",
    });
    const [code] = await once(child, "exit");
    assert.equal(code, 0);
    assert.deepEqual(JSON.parse(readFileSync(argsFile, "utf8")), [
      "exec",
      "--ephemeral",
      "--ignore-user-config",
      "--ignore-rules",
      "--strict-config",
      "--experimental-json",
      "--model",
      "o3",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("T1-F03-02: codex wrapper scrubs internal control env vars while preserving ordinary env vars", async () => {
  const dir = mkdtempSync(join(tmpdir(), "erd-e2e-f03-env-"));
  const fakeCodex = join(dir, "fake-codex.mjs");
  const envFile = join(dir, "env.json");
  try {
    writeFileSync(
      fakeCodex,
      `#!/usr/bin/env node\nimport { writeFileSync } from "node:fs";\nwriteFileSync(process.env.ENV_FILE, JSON.stringify({ realPath: process.env.ERD_CODEX_REAL_PATH ?? null, grace: process.env.ERD_CODEX_KILL_GRACE_MS ?? null, passthrough: process.env.CUSTOM_E2E_VAR ?? null }));\n`,
      { mode: 0o700 },
    );

    const child = spawn(process.execPath, [WRAPPER_PATH, "exec"], {
      env: {
        ...process.env,
        ERD_CODEX_REAL_PATH: fakeCodex,
        ERD_CODEX_KILL_GRACE_MS: "250",
        CUSTOM_E2E_VAR: "kept-value",
        ENV_FILE: envFile,
      },
      stdio: "ignore",
    });
    const [code] = await once(child, "exit");
    assert.equal(code, 0);
    assert.deepEqual(JSON.parse(readFileSync(envFile, "utf8")), {
      realPath: null,
      grace: null,
      passthrough: "kept-value",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("T1-F03-03: codex wrapper forwards SIGTERM to full process group (child + grandchild)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "erd-e2e-f03-pg-"));
  const fakeCodex = join(dir, "fake-codex.mjs");
  const grandchildScript = join(dir, "grandchild.mjs");
  const gcReady = join(dir, "gc.ready");
  const gcPidFile = join(dir, "gc.pid");
  const gcSigFile = join(dir, "gc.sig");
  const parentSigFile = join(dir, "parent.sig");
  let gcPid;

  try {
    writeFileSync(
      grandchildScript,
      `import { writeFileSync } from "node:fs";\nprocess.on("SIGTERM", () => { writeFileSync(process.env.GC_SIG, "SIGTERM"); process.exit(0); });\nwriteFileSync(process.env.GC_READY, "1");\nsetInterval(() => {}, 1000);\n`,
    );
    writeFileSync(
      fakeCodex,
      `#!/usr/bin/env node\nimport { spawn } from "node:child_process";\nimport { writeFileSync } from "node:fs";\nprocess.on("SIGTERM", () => { writeFileSync(process.env.P_SIG, "SIGTERM"); setTimeout(() => process.exit(0), 20); });\nconst gc = spawn(process.execPath, [process.env.GC_SCRIPT], { env: process.env, stdio: "ignore" });\nwriteFileSync(process.env.GC_PID, String(gc.pid));\nsetInterval(() => {}, 1000);\n`,
      { mode: 0o700 },
    );

    const wrapper = spawn(process.execPath, [WRAPPER_PATH, "exec"], {
      env: {
        ...process.env,
        ERD_CODEX_REAL_PATH: fakeCodex,
        GC_SCRIPT: grandchildScript,
        GC_READY: gcReady,
        GC_PID: gcPidFile,
        GC_SIG: gcSigFile,
        P_SIG: parentSigFile,
      },
      stdio: "ignore",
    });

    await waitForFile(gcReady);
    gcPid = Number(readFileSync(gcPidFile, "utf8"));
    wrapper.kill("SIGTERM");
    await once(wrapper, "exit");
    await waitForExit(gcPid);

    assert.equal(readFileSync(parentSigFile, "utf8"), "SIGTERM");
    assert.equal(readFileSync(gcSigFile, "utf8"), "SIGTERM");
  } finally {
    if (isRunning(gcPid)) try { process.kill(gcPid, "SIGKILL"); } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});

test("T1-F03-04: codex wrapper preserves numeric exit codes and maps signal exit codes (SIGINT=130, SIGTERM=143)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "erd-e2e-f03-exit-"));
  const exitScript = join(dir, "exit-code.mjs");
  const holdScript = join(dir, "hold.mjs");
  const readyFile = join(dir, "hold.ready");

  try {
    writeFileSync(
      exitScript,
      `#!/usr/bin/env node\nprocess.exit(Number(process.env.EXIT_VAL ?? 0));\n`,
      { mode: 0o700 },
    );
    writeFileSync(
      holdScript,
      `#!/usr/bin/env node\nimport { writeFileSync } from "node:fs";\nwriteFileSync(process.env.READY_FILE, "1");\nsetInterval(() => {}, 1000);\n`,
      { mode: 0o700 },
    );

    // Numeric exit 0 and 42
    for (const expected of [0, 42]) {
      const proc = spawn(process.execPath, [WRAPPER_PATH, "exec"], {
        env: { ...process.env, ERD_CODEX_REAL_PATH: exitScript, EXIT_VAL: String(expected) },
        stdio: "ignore",
      });
      const [code] = await once(proc, "exit");
      assert.equal(code, expected);
    }

    // Signal exit mapping: SIGINT -> 130, SIGTERM -> 143
    for (const [sig, expectedCode] of [["SIGINT", 130], ["SIGTERM", 143]]) {
      rmSync(readyFile, { force: true });
      const proc = spawn(process.execPath, [WRAPPER_PATH, "exec"], {
        env: { ...process.env, ERD_CODEX_REAL_PATH: holdScript, READY_FILE: readyFile },
        stdio: "ignore",
      });
      await waitForFile(readyFile);
      proc.kill(sig);
      const [code, exitSig] = await once(proc, "exit");
      assert.equal(exitSig, null);
      assert.equal(code, expectedCode, `Expected exit code ${expectedCode} for ${sig}, got ${code}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("T1-F03-05: codex wrapper honors ERD_CODEX_KILL_GRACE_MS and escalates to SIGKILL", async () => {
  const dir = mkdtempSync(join(tmpdir(), "erd-e2e-f03-grace-"));
  const stubbornScript = join(dir, "stubborn.mjs");
  const readyFile = join(dir, "ready");
  const pidFile = join(dir, "pid");
  let childPid;

  try {
    writeFileSync(
      stubbornScript,
      `#!/usr/bin/env node\nimport { writeFileSync } from "node:fs";\nprocess.on("SIGTERM", () => {});\nwriteFileSync(process.env.PID_FILE, String(process.pid));\nwriteFileSync(process.env.READY_FILE, "1");\nsetInterval(() => {}, 1000);\n`,
      { mode: 0o700 },
    );

    const wrapper = spawn(process.execPath, [WRAPPER_PATH, "exec"], {
      env: {
        ...process.env,
        ERD_CODEX_REAL_PATH: stubbornScript,
        ERD_CODEX_KILL_GRACE_MS: "120",
        READY_FILE: readyFile,
        PID_FILE: pidFile,
      },
      stdio: "ignore",
    });

    await waitForFile(readyFile);
    childPid = Number(readFileSync(pidFile, "utf8"));
    const t0 = Date.now();
    wrapper.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 35));
    assert.equal(wrapper.exitCode, null, "Wrapper should remain alive during grace window");
    assert.equal(isRunning(childPid), true, "Child ignoring SIGTERM should stay alive during grace window");

    await once(wrapper, "exit");
    const elapsed = Date.now() - t0;
    assert.ok(elapsed >= 95, `Expected grace window >= 95ms, got ${elapsed}ms`);
    assert.ok(elapsed < 1_500, `Expected SIGKILL escalation < 1500ms, got ${elapsed}ms`);
    await waitForExit(childPid);
  } finally {
    if (isRunning(childPid)) try { process.kill(childPid, "SIGKILL"); } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});

test("T1-F03-06: server/src/codex-wrapper.test.ts registers SIGTERM handlers before ready-file writes and grandchild spawn", () => {
  const source = readFileSync(CODEX_TEST_PATH, "utf8");
  // Extract inline script template literals passed to writeFileSync(..., `...`)
  const scriptRegex = /writeFileSync\(\s*([A-Za-z0-9_]+)\s*,\s*`([\s\S]*?)`/g;
  const scripts = [];
  for (const m of source.matchAll(scriptRegex)) {
    const startLine = source.slice(0, m.index).split("\n").length;
    scripts.push({ target: m[1], body: m[2], line: startLine });
  }

  assert.ok(scripts.length >= 6, `Expected inline test scripts in codex-wrapper.test.ts, found ${scripts.length}`);

  const violations = [];
  for (const script of scripts) {
    const sigIdx = script.body.indexOf('process.on("SIGTERM"');
    if (sigIdx === -1) continue;

    // 1. Any READY_FILE write must happen strictly AFTER registering SIGTERM handler
    const readyMatches = [...script.body.matchAll(/writeFileSync\([^;\n]*READY_FILE[^;\n]*\)/g)];
    for (const rm of readyMatches) {
      if (rm.index < sigIdx) {
        violations.push(
          `line ${script.line} (${script.target}): READY_FILE written before process.on("SIGTERM")`,
        );
      }
    }

    // 2. For parent scripts that record a signal file or ignore SIGTERM (not simple exit(0)),
    //    SIGTERM handler must be installed BEFORE spawning grandchild
    const sigSnippet = script.body.slice(sigIdx, sigIdx + 120);
    const isSimpleExit = /^process\.on\("SIGTERM",\s*\(\)\s*=>\s*process\.exit\(0\)\)/.test(sigSnippet);
    const spawnIdx = script.body.indexOf("spawn(");
    if (!isSimpleExit && spawnIdx !== -1 && spawnIdx < sigIdx) {
      violations.push(
        `line ${script.line} (${script.target}): spawn() invoked before process.on("SIGTERM") handler`,
      );
    }
  }

  assert.deepEqual(
    violations,
    [],
    `SIGTERM handler race(s) detected in server/src/codex-wrapper.test.ts:\n- ${violations.join("\n- ")}`,
  );
});
