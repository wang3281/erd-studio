import type { ChildProcess } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { request } from "node:http";
import { connect } from "node:net";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { expectOnlyKnown } from "../lib/known";
import { emptyProject, ORIGIN, startCodexWrapper, startProcess } from "../product/server";
import { newFolder, readTables } from "./outside";

const isAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const pids = new Set<number>();
afterEach(() => {
  for (const pid of pids) if (isAlive(pid)) process.kill(pid, "SIGKILL");
  pids.clear();
});
const track = (child: ChildProcess) => { pids.add(child.pid!); return child; };
const isRefused = (port: number) => new Promise<boolean>((resolve) => {
  const socket = connect(port, "127.0.0.1", () => { socket.destroy(); resolve(false); }).on("error", () => resolve(true));
});
const until = async (isTrue: () => boolean | Promise<boolean>) => { while (!await isTrue()) await wait(10); };

describe.skipIf(process.platform === "win32")("Signals", () => {
  /** A service manager and a person at the keyboard both may ask more than once. */
  it.each([[["SIGTERM", "SIGTERM"]], [["SIGINT", "SIGTERM", "SIGINT"]]] as [NodeJS.Signals[]][])("%j let the server finish the save that is on its way", async (signals) => {
    const folder = newFolder();
    const { child, port } = await startProcess({ EDIT_PASSWORD: "editor", APP_BASE_URL: ORIGIN }, folder);
    track(child);
    const ended = once(child, "exit");
    const send = (method: string, path: string, headers: Record<string, string> = {}) => request({ port, host: "127.0.0.1", method, path, headers: { "content-type": "application/json", origin: ORIGIN, connection: "close", ...headers } });
    const login = send("POST", "/api/auth/login");
    login.end('{"password":"editor"}');
    const [{ headers }] = await once(login, "response") as [{ headers: { "set-cookie": string[] } }];
    const save = send("PUT", "/api/projects/shop", { cookie: headers["set-cookie"][0].split(";")[0] });
    const body = JSON.stringify({ schema: emptyProject("shop", { text: "x".repeat(100_000) }) });
    const answered = new Promise((resolve) => { save.on("response", ({ statusCode }) => resolve(statusCode)).on("error", resolve); });
    save.write(body.slice(0, 50_000));
    // An answer to another request shows that the server has seen this one.
    const ping = send("GET", "/healthz");
    ping.end();
    await once(ping, "response");
    for (const [index, signal] of signals.entries()) {
      child.kill(signal);
      // Nobody can connect any more, so the first signal has arrived.
      if (index === 0) await until(() => isRefused(port));
      else await wait(50);
    }
    expect(child.exitCode ?? child.signalCode, "it is still there").toBeNull();
    save.end(body.slice(50_000));
    expect(await answered).toBe(200);
    expect(await ended).toEqual([0, null]);
    expect(readTables(join(folder, "erd.db")).projects).toHaveLength(1);
  });

  /** Codex starts programs of its own. Whatever stops the wrapper, none of them may go on without it. */
  it("leave no program of Codex behind", async () => {
    const faults: string[] = [];
    for (const signals of [["SIGTERM"], ["SIGTERM", "SIGTERM"], ["SIGINT", "SIGTERM"], ["SIGHUP"]] as NodeJS.Signals[][]) {
      const folder = newFolder();
      const program = join(folder, "codex");
      // Both of its processes do not care about being asked to stop.
      writeFileSync(program, `#!/bin/sh\ntrap "" TERM INT HUP\nsleep 100 &\necho "$! $$" > "${folder}/new"\nmv "${folder}/new" "${folder}/pids"\nexec sleep 100\n`);
      chmodSync(program, 0o700);
      const wrapper = track(startCodexWrapper(program, { ERD_CODEX_KILL_GRACE_MS: "150" }));
      const ended = once(wrapper, "exit");
      let own: number[] = [];
      await until(() => { try { own = readFileSync(join(folder, "pids"), "utf8").trim().split(" ").map(Number); return own.length === 2; } catch { return false; } });
      for (const pid of own) pids.add(pid);
      for (const signal of signals) { wrapper.kill(signal); await wait(20); }
      await ended;
      // The system needs a moment to take away what has been killed.
      await wait(50);
      if (own.some(isAlive)) faults.push(`${signals.join(", ")}: programs go on after the wrapper has ended`);
    }
    await expectOnlyKnown("signals", faults);
  });
});
