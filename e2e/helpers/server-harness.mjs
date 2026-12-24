import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { HELPERS_DIR, SERVER_DIR, SERVER_DIST_DIR, SERVER_SRC_DIR } from "./paths.mjs";

const activeChildren = new Set();
const cleanupDirs = new Set();
const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
let shuttingDown = false;
let exiting = false;

function cleanupAll() {
  shuttingDown = true;
  let killedAny = false;
  for (const child of activeChildren) {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
        killedAny = true;
      } catch {
        // ignore already exited
      }
    }
  }
  activeChildren.clear();
  if (killedAny && cleanupDirs.size > 0) {
    // Give the kernel a brief window to finish terminating SIGKILL'd children
    // before removing temp dirs (avoids ENOTEMPTY / SQLite mkdir races).
    try {
      Atomics.wait(sleepBuf, 0, 0, 25);
    } catch {
      // ignore
    }
  }
  for (const dir of cleanupDirs) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
    } catch {
      // ignore cleanup failures
    }
  }
  cleanupDirs.clear();
}

function handleFatalSignal(exitCode) {
  if (exiting) return;
  exiting = true;
  cleanupAll();
  process.exit(exitCode);
}

process.once("exit", cleanupAll);
process.on("uncaughtExceptionMonitor", cleanupAll);
process.on("SIGTERM", () => handleFatalSignal(143));
process.on("SIGINT", () => handleFatalSignal(130));

/**
 * Discovers the first non-internal IPv4 address (e.g. enp0s3 -> 192.168.0.2)
 * for exercising non-loopback trustProxy: "loopback" isolation over real TCP.
 */
export function getNonLoopbackIPv4() {
  const ifaces = os.networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    if (!entries) continue;
    for (const iface of entries) {
      if (iface.family === "IPv4" && !iface.internal && iface.address !== "127.0.0.1") {
        return iface.address;
      }
    }
  }
  return null;
}

export function allocateFreePort(host = "127.0.0.1") {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once("error", reject);
    srv.listen(0, host, () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function maxTsMtimeMs(dir) {
  let max = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__") continue;
      max = Math.max(max, maxTsMtimeMs(full));
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      max = Math.max(max, statSync(full).mtimeMs);
    }
  }
  return max;
}

export function ensureServerDepsPresent() {
  const nm = join(SERVER_DIR, "node_modules");
  if (!existsSync(nm)) {
    throw new Error(
      `server/node_modules not found at ${nm} — run M1 dependency install (npm ci in server/) before executing server runtime E2E tests`,
    );
  }
}

export function resolveServerSpawnArgs() {
  ensureServerDepsPresent();
  const mode = process.env.ERD_E2E_SERVER_MODE ?? "auto";
  const distEntry = join(SERVER_DIST_DIR, "index.js");
  const srcEntry = join(SERVER_SRC_DIR, "index.ts");
  const loaderUrl = pathToFileURL(join(HELPERS_DIR, "ts-loader.mjs")).href;

  if (mode === "dist") {
    if (!existsSync(distEntry)) {
      throw new Error(`ERD_E2E_SERVER_MODE=dist requested but ${distEntry} does not exist`);
    }
    return ["--enable-source-maps", distEntry];
  }
  if (mode === "src") {
    return ["--import", loaderUrl, srcEntry];
  }
  // auto: use dist/index.js only when present and strictly newer than all server/src TS sources
  if (existsSync(distEntry)) {
    const distMtime = statSync(distEntry).mtimeMs;
    const srcMtime = maxTsMtimeMs(SERVER_SRC_DIR);
    if (distMtime >= srcMtime) {
      return ["--enable-source-maps", distEntry];
    }
  }
  return ["--import", loaderUrl, srcEntry];
}

function buildScrubbedEnv(workDir, overrides) {
  const base = {
    PATH: process.env.PATH ?? "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    HOME: workDir,
    TMPDIR: workDir,
    LANG: process.env.LANG ?? "C.UTF-8",
    TZ: process.env.TZ ?? "UTC",
  };
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined || v === null) {
      delete base[k];
    } else {
      base[k] = String(v);
    }
  }
  return base;
}

export function createTempWorkDir(prefix = "erd-e2e-srv-") {
  if (shuttingDown) {
    throw new Error("Test worker is shutting down");
  }
  const dir = mkdtempSync(join(os.tmpdir(), prefix));
  cleanupDirs.add(dir);
  return dir;
}

export function removeTempDir(dir) {
  if (!dir) return;
  cleanupDirs.delete(dir);
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
  } catch {
    // ignore
  }
}

function waitForListeningSignal(child, getStdout, timeoutMs) {
  if (/Server listening/.test(getStdout())) {
    return Promise.resolve({ listening: true, exitInfo: null, timedOut: false });
  }
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({
      listening: false,
      exitInfo: { code: child.exitCode, signal: child.signalCode },
      timedOut: false,
    });
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.off("data", onData);
      child.off("exit", onExit);
      resolve(result);
    };

    const onData = () => {
      if (/Server listening/.test(getStdout())) {
        finish({ listening: true, exitInfo: null, timedOut: false });
      }
    };
    const onExit = (code, signal) => {
      finish({ listening: false, exitInfo: { code, signal }, timedOut: false });
    };

    const timer = setTimeout(() => {
      finish({ listening: false, exitInfo: null, timedOut: true });
    }, Math.max(1, timeoutMs));
    timer.unref?.();

    child.stdout?.on("data", onData);
    child.once("exit", onExit);
  });
}

async function pollHealthz(url, child, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let exitInfo =
    child.exitCode !== null || child.signalCode !== null
      ? { code: child.exitCode, signal: child.signalCode }
      : null;
  const onExit = (code, signal) => {
    exitInfo = { code, signal };
  };
  child.once("exit", onExit);

  try {
    while (Date.now() < deadline) {
      if (exitInfo || child.exitCode !== null || child.signalCode !== null) {
        return {
          ready: false,
          exitInfo: exitInfo ?? { code: child.exitCode, signal: child.signalCode },
        };
      }
      try {
        const res = await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(500) });
        if (res.status === 200) {
          const body = await res.json().catch(() => null);
          if (body && body.ok === true) {
            if (exitInfo || child.exitCode !== null || child.signalCode !== null) {
              return {
                ready: false,
                exitInfo: exitInfo ?? { code: child.exitCode, signal: child.signalCode },
              };
            }
            return { ready: true, exitInfo: null };
          }
        }
      } catch {
        // retry until listening
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    return { ready: false, exitInfo, timedOut: true };
  } finally {
    child.off("exit", onExit);
  }
}

/**
 * Spawns a real Fastify server process on an ephemeral port with isolated
 * temp cwd (blocking dotenv/config leakage) and isolated temp SQLite DB.
 */
export async function startTestServer(options = {}) {
  if (shuttingDown) {
    throw new Error("Test worker is shutting down");
  }
  const {
    host = "127.0.0.1",
    port: requestedPort,
    env: envOverrides = {},
    tempDir: existingDir,
    dbPath: requestedDbPath,
    keepDir = false,
    readyTimeoutMs = 15_000,
    includeDefaultPasswords = true,
  } = options;

  const spawnArgs = resolveServerSpawnArgs();
  const maxAttempts = requestedPort ? 1 : 3;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (shuttingDown) {
      throw new Error("Test worker is shutting down");
    }
    const ownsDir = !existingDir;
    const workDir = existingDir ?? createTempWorkDir();

    let port;
    try {
      port = requestedPort ?? (await allocateFreePort(host));
    } catch (err) {
      if (ownsDir) removeTempDir(workDir);
      throw err;
    }
    if (shuttingDown) {
      if (ownsDir) removeTempDir(workDir);
      throw new Error("Test worker is shutting down");
    }
    const dbPath = requestedDbPath ?? join(workDir, "erd.db");
    const url = `http://${host}:${port}`;

    const defaults = includeDefaultPasswords
      ? {
          EDIT_PASSWORD: "e2e-edit-password-1",
          ADMIN_PASSWORD: "e2e-admin-password-2",
        }
      : {};

    const finalEnv = buildScrubbedEnv(workDir, {
      HOST: host,
      PORT: String(port),
      DB_PATH: dbPath,
      LOG_LEVEL: "info",
      ...defaults,
      ...envOverrides,
    });

    if (shuttingDown) {
      if (ownsDir) removeTempDir(workDir);
      throw new Error("Test worker is shutting down");
    }

    let stdout = "";
    let stderr = "";
    const startTs = Date.now();
    const child = spawn(process.execPath, spawnArgs, {
      cwd: workDir,
      env: finalEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (shuttingDown) {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      if (ownsDir) removeTempDir(workDir);
      throw new Error("Test worker is shutting down");
    }
    activeChildren.add(child);
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.once("exit", () => {
      activeChildren.delete(child);
    });

    // Note: overriding LOG_LEVEL below "info" ("warn", "error", "fatal", "silent")
    // bypasses Fastify's "Server listening" port-collision handshake, and "silent"
    // additionally suppresses EADDRINUSE log detection for automatic port retry.
    const logLevel = String(finalEnv.LOG_LEVEL ?? "info").toLowerCase();
    const expectsListeningLog = logLevel === "info" || logLevel === "debug" || logLevel === "trace";
    let probe;
    if (expectsListeningLog) {
      const listenRes = await waitForListeningSignal(child, () => stdout, readyTimeoutMs);
      if (!listenRes.listening) {
        probe = { ready: false, exitInfo: listenRes.exitInfo, timedOut: listenRes.timedOut };
      } else {
        const remainingMs = Math.max(500, readyTimeoutMs - (Date.now() - startTs));
        probe = await pollHealthz(url, child, remainingMs);
      }
    } else {
      probe = await pollHealthz(url, child, readyTimeoutMs);
    }

    if (shuttingDown) {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      activeChildren.delete(child);
      if (ownsDir) removeTempDir(workDir);
      throw new Error("Test worker is shutting down");
    }

    if (probe.ready && child.exitCode === null && child.signalCode === null) {
      let stopped = false;

      const stop = async (stopOpts = {}) => {
        const shouldKeepDir = stopOpts.keepDir ?? keepDir;
        if (stopped) {
          if (ownsDir && !shouldKeepDir) removeTempDir(workDir);
          return { code: child.exitCode, signal: child.signalCode, stdout, stderr };
        }
        stopped = true;

        const exitPromise =
          child.exitCode !== null || child.signalCode !== null
            ? Promise.resolve({ code: child.exitCode, signal: child.signalCode })
            : new Promise((resolve) => {
                const killTimer = setTimeout(() => {
                  try {
                    child.kill("SIGKILL");
                  } catch {
                    // ignore
                  }
                }, stopOpts.graceMs ?? 5_000);
                killTimer.unref?.();
                child.once("exit", (code, signal) => {
                  clearTimeout(killTimer);
                  resolve({ code, signal });
                });
                try {
                  child.kill(stopOpts.signal ?? "SIGTERM");
                } catch {
                  clearTimeout(killTimer);
                  resolve({ code: child.exitCode, signal: child.signalCode });
                }
              });

        const exit = await exitPromise;
        activeChildren.delete(child);
        if (ownsDir && !shouldKeepDir) {
          removeTempDir(workDir);
        }
        return { code: exit.code, signal: exit.signal, stdout, stderr };
      };

      const loginAs = async (password, { origin = url } = {}) => {
        const res = await fetch(`${url}/api/auth/login`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: origin,
          },
          body: JSON.stringify({ password }),
        });
        const setCookies = res.headers.getSetCookie();
        const cookieHeader = setCookies.map((c) => c.split(";")[0]).join("; ");
        const body = await res.json().catch(() => null);
        return { res, status: res.status, body, setCookies, cookieHeader };
      };

      return {
        url,
        host,
        port,
        dbPath,
        tempDir: workDir,
        pid: child.pid,
        editPassword: finalEnv.EDIT_PASSWORD,
        adminPassword: finalEnv.ADMIN_PASSWORD,
        child,
        getLogs: () => ({ stdout, stderr }),
        stop,
        loginAs,
      };
    }

    // Startup failed — ensure process is dead
    try {
      child.kill("SIGKILL");
    } catch {
      // ignore
    }
    activeChildren.delete(child);
    if (ownsDir && !keepDir) removeTempDir(workDir);

    if (attempt < maxAttempts && /EADDRINUSE/.test(`${stdout}\n${stderr}`)) {
      continue;
    }

    throw new Error(
      `Server failed to become ready at ${url} (exit=${JSON.stringify(probe.exitInfo)}, timedOut=${Boolean(probe.timedOut)})\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`,
    );
  }

  throw new Error("Exhausted server startup retry attempts");
}

/**
 * Spawns the server expecting immediate startup rejection (non-zero exit).
 * Kills and fails cleanly if the server unexpectedly stays alive past timeoutMs.
 */
export async function spawnServerExpectExit(envOverrides = {}, { timeoutMs = 6_000 } = {}) {
  if (shuttingDown) {
    throw new Error("Test worker is shutting down");
  }
  const spawnArgs = resolveServerSpawnArgs();
  const workDir = createTempWorkDir("erd-e2e-exit-");
  let port;
  try {
    port = await allocateFreePort("127.0.0.1");
  } catch (err) {
    removeTempDir(workDir);
    throw err;
  }
  if (shuttingDown) {
    removeTempDir(workDir);
    throw new Error("Test worker is shutting down");
  }
  const dbPath = join(workDir, "erd.db");

  const finalEnv = buildScrubbedEnv(workDir, {
    HOST: "127.0.0.1",
    PORT: String(port),
    DB_PATH: dbPath,
    LOG_LEVEL: "silent",
    EDIT_PASSWORD: "e2e-edit-password-1",
    ...envOverrides,
  });

  if (shuttingDown) {
    removeTempDir(workDir);
    throw new Error("Test worker is shutting down");
  }

  let stdout = "";
  let stderr = "";
  const child = spawn(process.execPath, spawnArgs, {
    cwd: workDir,
    env: finalEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (shuttingDown) {
    try {
      child.kill("SIGKILL");
    } catch {
      // ignore
    }
    removeTempDir(workDir);
    throw new Error("Test worker is shutting down");
  }
  activeChildren.add(child);
  child.stdout.on("data", (c) => {
    stdout += c.toString("utf8");
  });
  child.stderr.on("data", (c) => {
    stderr += c.toString("utf8");
  });

  try {
    return await new Promise((resolve) => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve({ code: null, signal: "SIGKILL", stdout, stderr, timedOut: true });
      }, timeoutMs);
      timer.unref?.();

      child.once("exit", (code, signal) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve({ code, signal, stdout, stderr, timedOut: false });
      });
    });
  } finally {
    activeChildren.delete(child);
    removeTempDir(workDir);
  }
}
