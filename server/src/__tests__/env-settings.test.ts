import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { initDb } from "../db.js";
import { findTrustedNetworks, readOptionalSetting } from "../index.js";

const INDEX_TS_PATH = fileURLToPath(new URL("../index.ts", import.meta.url));

/** Runs the server with only a .env file, as somebody who has copied .env.example does. */
async function startWithEnvFile(t: TestContext, lines: string[], prepare: (cwd: string) => void = () => {}) {
  const cwd = mkdtempSync(join(tmpdir(), "erd-env-test-"));
  prepare(cwd);
  // The last of several lines with one name counts.
  writeFileSync(join(cwd, ".env"), ["EDIT_PASSWORD=edit-password", "PORT=0", ...lines].join("\n"));
  const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), INDEX_TS_PATH], {
    cwd,
    env: { PATH: process.env.PATH },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  t.after(async () => {
    child.kill("SIGKILL");
    await closed;
    rmSync(cwd, { recursive: true, force: true });
  });
  let output = "";
  const port = await new Promise<number>((resolve, reject) => {
    const onData = (chunk: Buffer) => {
      output += String(chunk);
      const match = /Server listening at http:\/\/[^"]*:(\d+)/.exec(output);
      if (match) resolve(Number(match[1]));
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.once("close", (code) => reject(new Error(`the server ended with code ${code}: ${output}`)));
  });
  return { cwd, port, output: () => output };
}

function canConnect(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port, timeout: 2_000 });
    const done = (result: boolean) => {
      socket.destroy();
      resolve(result);
    };
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    socket.once("timeout", () => done(false));
  });
}

test("a blank setting counts as not set", () => {
  assert.equal(readOptionalSetting(undefined), undefined);
  assert.equal(readOptionalSetting(""), undefined);
  assert.equal(readOptionalSetting("  "), undefined);
  assert.equal(readOptionalSetting(" 0.0.0.0\n"), "0.0.0.0");
});

test("blank HOST=, DB_PATH= and other lines in .env give the defaults", { timeout: 20_000 }, async (t) => {
  const { cwd, port } = await startWithEnvFile(t, ["HOST=", "DB_PATH=", "LOG_LEVEL=", "EDITOR_SESSION_TTL_HOURS="]);

  assert.equal(await canConnect("127.0.0.1", port), true);
  // On Linux this address reaches a server that listens on every interface, but not one on 127.0.0.1.
  assert.equal(await canConnect("127.0.0.2", port), false);
  assert.equal(existsSync(join(cwd, "erd.db")), true);
});

test("a password of only spaces counts as not set", { timeout: 20_000 }, async (t) => {
  const { output } = await startWithEnvFile(t, ['ADMIN_PASSWORD=" "']);
  assert.match(output(), /ADMIN_PASSWORD not set/);

  await assert.rejects(startWithEnvFile(t, ['EDIT_PASSWORD=" "']), /EDIT_PASSWORD env var is required/);
});

test("a database that is kept in memory only is announced at startup", { timeout: 20_000 }, async (t) => {
  const { cwd, output } = await startWithEnvFile(t, ["DB_PATH=:memory:"]);

  assert.match(output(), /DB_PATH=:memory: keeps projects in memory only/);
  assert.equal(existsSync(join(cwd, "erd.db")), false);
});

test("initDb refuses a blank path, which SQLite takes as a temporary database", () => {
  assert.throws(() => initDb(""), /must not be blank/);
  assert.throws(() => initDb("  "), /must not be blank/);
});

test("cookies need HTTPS as soon as APP_BASE_URL has it", { timeout: 20_000 }, async (t) => {
  const { port } = await startWithEnvFile(t, ["APP_BASE_URL=https://erd.example.com"]);
  const login = await fetch(`http://127.0.0.1:${port}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://erd.example.com" },
    body: JSON.stringify({ password: "edit-password" }),
  });
  assert.equal(login.status, 200);
  assert.match(login.headers.get("set-cookie") ?? "", /^__Host-erd-editor-session=.*; Secure/);
});

test("NODE_ENV=production works in any spelling", { timeout: 20_000 }, async (t) => {
  await assert.rejects(startWithEnvFile(t, ['NODE_ENV=" Production"']), /APP_BASE_URL with https:\/\/ is required in production/);
});

test("only the account of the server can read a new database", { timeout: 20_000, skip: process.platform === "win32" }, async (t) => {
  const { cwd, output } = await startWithEnvFile(t, []);
  for (const file of ["erd.db", "erd.db-wal", "erd.db-shm"]) {
    assert.equal(statSync(join(cwd, file)).mode & 0o777, 0o600, file);
  }
  assert.doesNotMatch(output(), /chmod/);
});

test("a database that others can read is announced at startup", { timeout: 20_000, skip: process.platform === "win32" }, async (t) => {
  const { cwd, output } = await startWithEnvFile(t, [], (dir) => {
    initDb(join(dir, "erd.db")).close();
    chmodSync(join(dir, "erd.db"), 0o644);
    chmodSync(dir, 0o755);
  });
  assert.match(output(), /may be able to read the database \.\/erd\.db\. To stop that, run chmod 600/);
  assert.equal(statSync(join(cwd, "erd.db")).mode & 0o777, 0o644);

  const inPrivateFolder = await startWithEnvFile(t, [], (dir) => {
    initDb(join(dir, "erd.db")).close();
    chmodSync(join(dir, "erd.db"), 0o644);
  });
  assert.doesNotMatch(inPrivateFolder.output(), /chmod/);

  // chmod 600 on a folder would lock its owner out.
  const isFolder = startWithEnvFile(t, ["DB_PATH=./data"], (dir) => {
    mkdirSync(join(dir, "data"));
    chmodSync(join(dir, "data"), 0o755);
    chmodSync(dir, 0o755);
  });
  await assert.rejects(isFolder, (err: Error) => /unable to open database/.test(err.message) && !/chmod/.test(err.message));
});

test("a TRUST_PROXY that trusts whole networks is announced at startup", { timeout: 20_000 }, async (t) => {
  assert.deepEqual(findTrustedNetworks(undefined), []);
  assert.deepEqual(findTrustedNetworks(false), []);
  assert.deepEqual(findTrustedNetworks("loopback,127.0.0.0/8,10.0.0.5,10.0.0.6/32,fd00::5,fd00::6/128"), []);
  assert.deepEqual(findTrustedNetworks("loopback,10.0.0.0/8,uniquelocal,linklocal,fd00::/64"), [
    "10.0.0.0/8",
    "uniquelocal",
    "linklocal",
    "fd00::/64",
  ]);

  const { output } = await startWithEnvFile(t, ["TRUST_PROXY=10.0.0.5, 172.16.0.0/12"]);
  assert.match(output(), /TRUST_PROXY names whole networks \(172\.16\.0\.0\/12\)/);
});
