import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { inferRelationsWithAI } from "../../client/src/core/ai/client.ts";
import { login } from "../../client/src/core/auth/index.ts";
import { createColumn, createEntity, createSchema } from "../../client/src/core/model/factory.ts";
import { loadProject, saveProject } from "../../client/src/core/storage/index.ts";
import { runNpmAudit } from "../helpers/audit.mjs";
import {
  createClientFetchAdapter,
  startMockLiteLLM,
  startReverseProxy,
} from "../helpers/mock-http.mjs";
import {
  CLIENT_DIR,
  CLIENT_PUBLIC_DIR,
  DEPLOY_DIR,
  REPO_ROOT,
  SERVER_DIR,
  WORKFLOWS_DIR,
} from "../helpers/paths.mjs";
import { readJson } from "../helpers/semver.mjs";
import { createTempWorkDir, removeTempDir, startTestServer } from "../helpers/server-harness.mjs";
import { parseWorkflow } from "../helpers/yaml-lite.mjs";

test("T4-05 (Operator Persona): full deployment security audit + password-rotation incident response drill", async () => {
  // Phase 1: Supply-chain, workflow, deployment template, docs & favicon audit
  const clientPkg = readJson(join(CLIENT_DIR, "package.json"));
  assert.equal(clientPkg.overrides?.minimatch, undefined);
  assert.equal(runNpmAudit(CLIENT_DIR, { auditLevel: "low" }).total, 0);
  assert.equal(runNpmAudit(SERVER_DIR, { auditLevel: "low" }).total, 0);

  const ci = parseWorkflow(join(WORKFLOWS_DIR, "ci.yml"));
  const codeql = parseWorkflow(join(WORKFLOWS_DIR, "codeql.yml"));
  for (const u of [...ci.uses, ...codeql.uses]) {
    assert.match(u.version, /^[0-9a-f]{40}$/, `Unpinned workflow action: ${u.ref}`);
  }
  assert.ok(codeql.concurrency?.group);

  const nginx = readFileSync(join(DEPLOY_DIR, "nginx", "erd.conf"), "utf8");
  const systemd = readFileSync(join(DEPLOY_DIR, "systemd", "erd-api.service"), "utf8");
  assert.match(nginx, /return\s+301\s+https:\/\/ERD_DOMAIN\$request_uri\s*;/);
  assert.match(nginx, /proxy_set_header\s+X-Forwarded-Host\s+""\s*;/);
  assert.match(systemd, /^UMask=0077$/m);
  assert.match(systemd, /^ProtectSystem=strict$/m);
  assert.doesNotMatch(systemd, /^MemoryDenyWriteExecute=true$/m);

  assert.ok(!readFileSync(join(REPO_ROOT, "SECURITY.md"), "utf8").includes("7.3.6"));
  assert.ok(!readFileSync(join(REPO_ROOT, "SECURITY.ko.md"), "utf8").includes("7.3.6"));

  const indexHtml = readFileSync(join(CLIENT_DIR, "index.html"), "utf8");
  assert.ok(!indexHtml.includes("/vite.svg"));
  const iconHref = indexHtml.match(/<link\b[^>]*rel=["']icon["'][^>]*href=["']([^"']+)["']/i)?.[1]
    ?? indexHtml.match(/<link\b[^>]*href=["']([^"']+)["'][^>]*rel=["']icon["']/i)?.[1];
  assert.ok(iconHref && existsSync(join(CLIENT_PUBLIC_DIR, iconHref.replace(/^\/+/, ""))));

  // Phase 2: Runtime server deploy + 0o700 DB dir + save projects + SIGTERM + rotate both passwords
  const root = createTempWorkDir("erd-e2e-t4-05-");
  const dbDir = join(root, "db");
  const dbPath = join(dbDir, "erd.db");
  let srv1;
  let srv2;

  try {
    srv1 = await startTestServer({
      tempDir: root,
      dbPath,
      keepDir: true,
      env: {
        NODE_ENV: "production",
        APP_BASE_URL: "https://erd.example.com",
        COOKIE_SECURE: "true",
        EDIT_PASSWORD: "incident-edit-v1",
        ADMIN_PASSWORD: "incident-admin-v1",
      },
    });
    assert.equal(statSync(dbDir).mode & 0o777, 0o700);

    const origin = "https://erd.example.com";
    const ed1 = await srv1.loginAs("incident-edit-v1", { origin });
    const adm1 = await srv1.loginAs("incident-admin-v1", { origin });
    assert.equal(ed1.status, 200);
    assert.equal(adm1.status, 200);

    const put = await fetch(`${srv1.url}/api/projects/prod-core`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Origin: origin, Cookie: ed1.cookieHeader },
      body: JSON.stringify({ schema: createSchema({ name: "prod-core" }) }),
    });
    assert.equal(put.status, 200);

    // Graceful shutdown + clean WAL close
    const stopRes = await srv1.stop({ keepDir: true, signal: "SIGTERM" });
    srv1 = null;
    assert.equal(stopRes.code, 0);
    assert.equal(existsSync(`${dbPath}-shm`), false);
    assert.equal(existsSync(`${dbPath}-wal`) && statSync(`${dbPath}-wal`).size > 0, false);

    // Restart with BOTH EDIT_PASSWORD and ADMIN_PASSWORD rotated
    srv2 = await startTestServer({
      tempDir: root,
      dbPath,
      keepDir: true,
      env: {
        NODE_ENV: "production",
        APP_BASE_URL: "https://erd.example.com",
        COOKIE_SECURE: "true",
        EDIT_PASSWORD: "incident-edit-v2",
        ADMIN_PASSWORD: "incident-admin-v2",
      },
    });

    // Both old sessions MUST be invalidated
    assert.equal((await fetch(`${srv2.url}/api/projects`, { headers: { Cookie: ed1.cookieHeader } })).status, 401);
    assert.equal((await fetch(`${srv2.url}/api/projects`, { headers: { Cookie: adm1.cookieHeader } })).status, 401);

    // New password authenticates and recovers persisted project cleanly
    const ed2 = await srv2.loginAs("incident-edit-v2", { origin });
    assert.equal(ed2.status, 200);
    const get = await fetch(`${srv2.url}/api/projects/prod-core`, { headers: { Cookie: ed2.cookieHeader } });
    assert.equal(get.status, 200);
    assert.equal((await get.json()).schema.name, "prod-core");
  } finally {
    if (srv1) await srv1.stop({ keepDir: true });
    if (srv2) await srv2.stop({ keepDir: true });
    removeTempDir(root);
  }
});

test("T4-06 (Infrastructure Persona): reverse-proxy ETag stripping + 200 text/html gateway resilience", async () => {
  let injectHtmlGatewayOnce = true;
  let mock;
  let srv;
  let proxy;
  let restoreFetch;

  try {
    mock = await startMockLiteLLM();
    srv = await startTestServer({ env: { LITELLM_BASE_URL: mock.baseUrl } });
    proxy = await startReverseProxy(srv.url, {
      stripResponseHeaders: ["etag"],
      intercept(req, res) {
        if (req.url === "/api/ai/chat/completions" && injectHtmlGatewayOnce) {
          injectHtmlGatewayOnce = false;
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end("<html><head><title>Gateway Maintenance</title></head><body>Please retry</body></html>");
          return true;
        }
        return false;
      },
    });

    const adapter = createClientFetchAdapter(proxy.url);
    restoreFetch = adapter.install();
    assert.equal((await login(srv.adminPassword)).role, "admin");

    // Multi-version save/reload workflow across ETag-stripping proxy
    const projName = `infra-proxy-${Date.now()}`;
    const s1 = createSchema({ name: projName });
    s1.entities.push(createEntity({ name: "step1" }));
    await saveProject(s1, { createOnly: true });

    const loaded1 = await loadProject(projName);
    loaded1.entities.push(createEntity({ name: "step2" }));
    await saveProject(loaded1);

    loaded1.entities.push(createEntity({ name: "step3" }));
    await saveProject(loaded1);

    const finalLoaded = await loadProject(projName);
    assert.equal(finalLoaded.entities.length, 3);

    // Non-JSON 200 HTML gateway response on AI request surfaces clean Error (not SyntaxError)
    const entities = [createEntity({ name: "users", columns: [createColumn({ name: "id", type: "INT", isPrimaryKey: true })] })];
    await assert.rejects(
      () => inferRelationsWithAI({ apiUrl: "/api/ai", model: "gpt-4o-mini", apiKey: "" }, entities, []),
      (err) => {
        assert.ok(err instanceof Error);
        assert.ok(!(err instanceof SyntaxError), `Expected descriptive Error, got SyntaxError: ${err}`);
        return true;
      },
    );

    // Subsequent normal AI call succeeds cleanly after transient gateway HTML page
    const okRes = await inferRelationsWithAI({ apiUrl: "/api/ai", model: "gpt-4o-mini", apiKey: "" }, entities, []);
    assert.equal(typeof okRes.summary, "string");
  } finally {
    restoreFetch?.();
    await proxy?.close();
    await srv?.stop();
    await mock?.close();
  }
});
