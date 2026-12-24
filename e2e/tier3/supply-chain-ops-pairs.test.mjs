import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runNpmAudit } from "../helpers/audit.mjs";
import { startBrowserApp } from "../helpers/browser-harness.mjs";
import { startMockLiteLLM } from "../helpers/mock-http.mjs";
import {
  CLIENT_DIR,
  DEPLOY_DIR,
  SERVER_DIR,
  SERVER_SCRIPTS_DIR,
  WORKFLOWS_DIR,
} from "../helpers/paths.mjs";
import { readJson } from "../helpers/semver.mjs";
import { createTempWorkDir, removeTempDir, startTestServer } from "../helpers/server-harness.mjs";
import { parseWorkflow } from "../helpers/yaml-lite.mjs";

test("T3-20 (F01+F02+F04): CI audit workflow configuration matches zero-vuln lockfiles in both client/ and server/", () => {
  const ci = parseWorkflow(join(WORKFLOWS_DIR, "ci.yml"));
  const auditJob = Object.values(ci.jobs).find((j) => j.name === "Dependency audit") ?? ci.jobs.audit;
  assert.ok(auditJob, "Dependency audit job must exist in ci.yml");

  const combined = auditJob.steps.map((s) => s.run).join("\n");
  assert.match(combined, /--package-lock-only/);
  assert.match(combined, /--audit-level=(moderate|low)\b/);
  assert.doesNotMatch(combined, /\bnpm\s+ci\b/);

  // No stale minimatch override in client/package.json
  const clientPkg = readJson(join(CLIENT_DIR, "package.json"));
  assert.equal(clientPkg.overrides?.minimatch, undefined);

  // Execute exact audit against both client and server lockfiles
  const clientAudit = runNpmAudit(CLIENT_DIR, { auditLevel: "low" });
  assert.equal(clientAudit.total, 0, `Client lockfile audit must have 0 vulns, found ${clientAudit.total}`);
  const serverAudit = runNpmAudit(SERVER_DIR, { auditLevel: "low" });
  assert.equal(serverAudit.total, 0, `Server lockfile audit must have 0 vulns, found ${serverAudit.total}`);
});

test("T3-21 (F05+F07+F08): deploy nginx/systemd hardening aligns with server runtime APP_BASE_URL, headers, and 0o700 DB dir", async () => {
  const nginx = readFileSync(join(DEPLOY_DIR, "nginx", "erd.conf"), "utf8");
  const systemd = readFileSync(join(DEPLOY_DIR, "systemd", "erd-api.service"), "utf8");

  assert.match(nginx, /return\s+301\s+https:\/\/ERD_DOMAIN\$request_uri\s*;/);
  assert.match(nginx, /proxy_set_header\s+X-Forwarded-Host\s+""\s*;/);
  assert.match(nginx, /proxy_set_header\s+X-Forwarded-For\s+\$remote_addr\s*;/);
  assert.match(systemd, /^UMask=0077$/m);
  assert.match(systemd, /^ProtectSystem=strict$/m);

  // Verify runtime server matches the same trust-boundary & filesystem-permission model
  const root = createTempWorkDir("erd-e2e-t3-21-");
  const dbDir = join(root, "state");
  let srv;
  try {
    srv = await startTestServer({
      tempDir: root,
      dbPath: join(dbDir, "erd.db"),
      keepDir: true,
      env: { APP_BASE_URL: "https://erd.example.com" },
    });
    assert.equal(statSync(dbDir).mode & 0o777, 0o700, "Server DB directory permissions must match systemd UMask=0077");

    const spoof = await fetch(`${srv.url}/api/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-Host": "evil.example",
        Origin: "https://evil.example",
      },
      body: JSON.stringify({ password: srv.editPassword }),
    });
    assert.equal(spoof.status, 403);
    assert.ok((spoof.headers.get("cache-control") ?? "").toLowerCase().includes("no-store"));
    assert.equal((spoof.headers.get("x-content-type-options") ?? "").toLowerCase(), "nosniff");
  } finally {
    if (srv) await srv.stop({ keepDir: true });
    removeTempDir(root);
  }
});

test("T3-22 (F03+F06): codex wrapper SIGTERM leaves zero orphans AND server SIGTERM aborts in-flight AI cleanly", async () => {
  // Part A: codex-ephemeral-wrapper deterministic SIGTERM forwarding
  const dir = mkdtempSync(join(tmpdir(), "erd-e2e-t3-22-"));
  const fakeCodex = join(dir, "fake.mjs");
  const ready = join(dir, "ready");
  const pidFile = join(dir, "pid");
  const sigFile = join(dir, "sig");
  let childPid;

  try {
    writeFileSync(
      fakeCodex,
      `#!/usr/bin/env node\nimport { writeFileSync } from "node:fs";\nprocess.on("SIGTERM", () => { writeFileSync(process.env.SIG, "ok"); process.exit(0); });\nwriteFileSync(process.env.PID, String(process.pid));\nwriteFileSync(process.env.READY, "1");\nsetInterval(() => {}, 1000);\n`,
      { mode: 0o700 },
    );

    const wrapper = spawn(process.execPath, [join(SERVER_SCRIPTS_DIR, "codex-ephemeral-wrapper.mjs"), "exec"], {
      env: { ...process.env, ERD_CODEX_REAL_PATH: fakeCodex, READY: ready, PID: pidFile, SIG: sigFile },
      stdio: "ignore",
    });

    const deadline = Date.now() + 2_500;
    while (!existsSync(ready) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(existsSync(ready));
    childPid = Number(readFileSync(pidFile, "utf8"));
    wrapper.kill("SIGTERM");
    await once(wrapper, "exit");
    assert.equal(readFileSync(sigFile, "utf8"), "ok");
    let alive = false;
    try { process.kill(childPid, 0); alive = true; } catch {}
    assert.equal(alive, false, "Wrapper must leave no orphan process");
  } finally {
    if (childPid) try { process.kill(childPid, "SIGKILL"); } catch {}
    rmSync(dir, { recursive: true, force: true });
  }

  // Part B: real server SIGTERM aborts in-flight slow mock LiteLLM call cleanly
  const mock = await startMockLiteLLM();
  let srv;
  try {
    srv = await startTestServer({ env: { LITELLM_BASE_URL: mock.baseUrl } });
    const admin = await srv.loginAs(srv.adminPassword);
    mock.enableBarrier();
    const reqP = fetch(`${srv.url}/api/ai/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: srv.url,
        Cookie: admin.cookieHeader,
        Connection: "close",
      },
      body: JSON.stringify({ model: "gpt-4o-mini", messages: [{ role: "user", content: "slow" }] }),
    }).then(
      async (r) => {
        await r.text().catch(() => "");
        return { status: r.status };
      },
      () => ({ aborted: true }),
    );

    await mock.waitForInFlight(1, 3_000);
    const stop = await srv.stop({ signal: "SIGTERM", graceMs: 5_000 });
    srv = null;
    mock.releaseBarrier();
    const res = await reqP;
    if (res.status !== undefined) assert.equal(res.status, 503);
    assert.equal(stop.code, 0);
  } finally {
    await srv?.stop();
    await mock.close();
  }
});

test("T3-24 (F05+F15+F16+F17 Browser): Headless Chrome favicon 200 SVG + unlock + undoable delete + Save As conflict toast", async () => {
  const app = await startBrowserApp();
  try {
    // Seed an existing project on real server before browser opens
    const ed = await app.server.loginAs(app.server.editPassword, { origin: app.url });
    const seedRes = await fetch(`${app.server.url}/api/projects/existing-team-erd`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Origin: app.url, Cookie: ed.cookieHeader },
      body: JSON.stringify({
        schema: { version: 1, name: "existing-team-erd", entities: [], relations: [], viewport: { x: 0, y: 0, zoom: 1 } },
      }),
    });
    assert.equal(seedRes.status, 200);

    await app.gotoApp();

    // 1. Verify favicon link exists, does NOT point to /vite.svg, and fetches 200 image/svg+xml
    const faviconHref = await app.page.locator('link[rel="icon"]').getAttribute("href");
    assert.ok(faviconHref && faviconHref !== "/vite.svg", `Invalid favicon href: ${faviconHref}`);
    const favRes = await fetch(`${app.url}${faviconHref}`);
    assert.equal(favRes.status, 200);
    assert.match(favRes.headers.get("content-type") ?? "", /image\/svg\+xml/i);

    // 2. Unlock, add entity, verify undoable delete copy & Ctrl+Z restore
    await app.unlockEditor();
    await app.page.locator(".toolbar").getByRole("button", { name: "Add Entity" }).click();
    await app.page.locator(".statusbar").filter({ hasText: "Entities: 1" }).waitFor({ timeout: 3_000 });

    await app.page.getByRole("button", { name: "Delete Entity" }).click();
    const delDialog = app.page.locator('[role="dialog"]');
    await delDialog.waitFor({ state: "visible", timeout: 3_000 });
    assert.doesNotMatch((await delDialog.textContent()) ?? "", /cannot be undone/i);
    await delDialog.getByRole("button", { name: "Delete", exact: true }).click();
    await app.page.locator(".statusbar").filter({ hasText: "Entities: 0" }).waitFor({ timeout: 3_000 });

    await app.page.keyboard.press("Control+z");
    await app.page.locator(".statusbar").filter({ hasText: "Entities: 1" }).waitFor({ timeout: 3_000 });

    // 3. Open Project list (triggers listProjects) then try Save As "existing-team-erd" -> conflict toast, NOT overwrite!
    await app.page.getByRole("button", { name: "Open" }).click();
    await app.page.locator(".project-list-modal").waitFor({ state: "visible", timeout: 3_000 });
    await app.page.locator(".project-list-modal").getByRole("button", { name: "Close" }).click();

    await app.page.getByRole("button", { name: "Save As" }).click();
    await app.page.locator('input[placeholder="Untitled"]').fill("existing-team-erd");
    await app.page.getByRole("button", { name: "Save Copy" }).click();

    // Expect conflict notification (toast) and original empty server schema preserved
    const toast = app.page.locator(".toast");
    await toast.waitFor({ state: "visible", timeout: 4_000 });
    assert.match((await toast.textContent()) ?? "", /conflict|already exists/i);

    const checkServer = await (
      await fetch(`${app.server.url}/api/projects/existing-team-erd`, { headers: { Cookie: ed.cookieHeader } })
    ).json();
    assert.equal(checkServer.schema.entities.length, 0, "Existing server project must NOT be overwritten by Save As");
    assert.deepEqual(app.pageErrors, []);
  } finally {
    await app.close();
  }
});
