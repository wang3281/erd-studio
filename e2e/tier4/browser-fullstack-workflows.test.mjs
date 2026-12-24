import assert from "node:assert/strict";
import { test } from "node:test";
import { startBrowserApp } from "../helpers/browser-harness.mjs";

test("T4-03 (Resilience Persona): browser crash recovery, concurrent-edit draft protection, UNDO dirty tracking, and Save As restore", async () => {
  const app = await startBrowserApp();
  try {
    await app.gotoApp();
    await app.unlockEditor();

    const toolbarAddEntity = app.page.locator(".toolbar").getByRole("button", { name: "Add Entity" });

    // 1. Create and persist initial project ("crash-proj")
    await toolbarAddEntity.click();
    await app.page.getByRole("button", { name: "Save As" }).click();
    await app.page.locator('input[placeholder="Untitled"]').fill("crash-proj");
    await app.page.getByRole("button", { name: "Save Copy" }).click();
    await app.page.locator(".statusbar").filter({ hasText: "Saved" }).waitFor({ timeout: 5_000 });

    // 2. Intercept PUT /api/projects/crash-proj to pause mid-flight while user makes a concurrent edit
    let releasePut;
    const putPaused = new Promise((resolve) => {
      app.setApiHook(async ({ req, pathname }) => {
        if (req.method === "PUT" && pathname === "/api/projects/crash-proj") {
          resolve();
          await new Promise((r) => {
            releasePut = r;
          });
        }
        return false;
      });
    });

    // Add 2nd entity and trigger Save
    await toolbarAddEntity.click();
    await app.page.keyboard.press("Control+s");
    await putPaused;

    // Concurrent edit (3rd entity) during in-flight save
    await toolbarAddEntity.click();
    releasePut();

    // Wait for save completion + 1000ms draft debounce
    await app.page.waitForTimeout(1_400);
    app.clearApiHooks();

    // Must STILL show "Unsaved changes" (BUG-04 fix)
    const statusMid = await app.page.locator(".statusbar").textContent();
    assert.match(statusMid ?? "", /Unsaved changes/, `Expected Unsaved changes after concurrent edit, got: ${statusMid}`);

    // 3. Simulate browser crash / full page reload -> DraftRestoreBanner must offer the preserved 3-entity draft!
    await app.page.reload({ waitUntil: "networkidle" });
    const banner = app.page.locator(".draft-banner");
    await banner.waitFor({ state: "visible", timeout: 5_000 });
    assert.match((await banner.textContent()) ?? "", /3 tables/);

    // 4. Restore draft -> becomes new draft (hasPersistedProject=false, Save As required)
    await banner.getByRole("button", { name: "Restore draft" }).click();
    await app.page.locator(".statusbar").filter({ hasText: "Entities: 3" }).waitFor({ timeout: 3_000 });
    assert.match((await app.page.locator(".statusbar").textContent()) ?? "", /Save As required/i);

    // 5. Save As new project -> perform an undoable mutation, save, then UNDO flips back to Unsaved changes
    await app.page.getByRole("button", { name: "Save As" }).click();
    await app.page.locator('input[placeholder="Untitled"]').fill("crash-proj-recovered");
    await app.page.getByRole("button", { name: "Save Copy" }).click();
    await app.page.locator(".statusbar").filter({ hasText: "Saved" }).waitFor({ timeout: 5_000 });

    await toolbarAddEntity.click();
    await app.page.locator(".statusbar").filter({ hasText: "Entities: 4" }).waitFor({ timeout: 3_000 });
    await app.page.keyboard.press("Control+s");
    await app.page.locator(".statusbar").filter({ hasText: "Saved" }).waitFor({ timeout: 5_000 });

    await app.page.keyboard.press("Control+z");
    await app.page.locator(".statusbar").filter({ hasText: "Unsaved changes" }).waitFor({ timeout: 3_000 });
    assert.deepEqual(app.pageErrors, []);
  } finally {
    await app.close();
  }
});

test("T4-10 (End-User Browser Persona): full-stack interactive auth lifecycle, shortcuts panel, 429 & logout error UX", async () => {
  // Phase 1: Initial load single /api/auth/me + ShortcutsPanel Cmd/Ctrl+K + 429 lockout message
  const app1 = await startBrowserApp();
  try {
    await app1.gotoApp();
    assert.equal(
      app1.apiRequests.filter((r) => r.pathname === "/api/auth/me").length,
      1,
      "Initial load must call /api/auth/me exactly once",
    );

    // Press '?' -> ShortcutsPanel must list Cmd/Ctrl + K
    await app1.page.keyboard.press("?");
    const shortcutsDialog = app1.page.locator('[role="dialog"]');
    await shortcutsDialog.waitFor({ state: "visible", timeout: 3_000 });
    const kbds = await shortcutsDialog.locator("kbd").allTextContents();
    assert.ok(
      kbds.some((k) => /Cmd\/Ctrl\s*\+\s*K/i.test(k)),
      `Expected Cmd/Ctrl + K in ShortcutsPanel, found: ${JSON.stringify(kbds)}`,
    );
    await shortcutsDialog.getByRole("button", { name: "Close" }).click();

    // Brute-force wrong password -> 429 displays distinct rate-limit message
    await app1.page.getByRole("button", { name: /Read only/i }).click();
    const pwd = app1.page.locator('input[type="password"]');
    const unlockBtn = app1.page.getByRole("button", { name: "Unlock", exact: true });
    for (let i = 1; i <= 11; i++) {
      await pwd.fill(`bad-${i}`);
      const respPromise = app1.page.waitForResponse((r) => r.url().includes("/api/auth/login"));
      await unlockBtn.click();
      await respPromise;
      await app1.page.locator('[role="alert"]').waitFor({ state: "visible", timeout: 3_000 });
    }
    const lockAlert = await app1.page.locator('[role="alert"]').textContent();
    assert.doesNotMatch(lockAlert ?? "", /^Incorrect password$/i);
    assert.match(lockAlert ?? "", /too many|rate|limit|try again|later/i);
    assert.deepEqual(app1.pageErrors, []);
  } finally {
    await app1.close();
  }

  // Phase 2: Admin unlock without /api/auth/me refetch -> failed 500 logout shows visible alert -> retry succeeds
  const app2 = await startBrowserApp();
  try {
    await app2.gotoApp();
    await app2.unlockEditor(app2.server.adminPassword);
    await app2.page.waitForTimeout(250);
    assert.equal(
      app2.apiRequests.filter((r) => r.pathname === "/api/auth/me").length,
      1,
      "Unlocking as admin must not trigger extra /api/auth/me refetch",
    );

    // Fail first logout attempt with 500
    const logoutDialogs = [];
    app2.page.on("dialog", async (d) => {
      logoutDialogs.push(d.message());
      await d.dismiss();
    });
    let failOnce = true;
    app2.setApiHook(({ req, res, pathname }) => {
      if (req.method === "POST" && pathname === "/api/auth/editor/logout" && failOnce) {
        failOnce = false;
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "server busy" }));
        return true;
      }
      return false;
    });

    const lockBtn = app2.page.locator('[aria-label*="switch to read-only mode"]');
    await lockBtn.click();
    const feedbackDeadline = Date.now() + 3_000;
    let logoutErrorText = "";
    while (Date.now() < feedbackDeadline) {
      if (logoutDialogs.length > 0) {
        logoutErrorText = logoutDialogs[0];
        break;
      }
      const alertLoc = app2.page.locator('[role="alert"]');
      if (await alertLoc.first().isVisible().catch(() => false)) {
        logoutErrorText = (await alertLoc.first().textContent()) ?? "";
        break;
      }
      const toastLoc = app2.page.locator(".toast");
      if (await toastLoc.first().isVisible().catch(() => false)) {
        logoutErrorText = (await toastLoc.first().textContent()) ?? "";
        break;
      }
      await app2.page.waitForTimeout(50);
    }
    assert.ok(
      logoutErrorText.trim().length > 0,
      'Expected visible logout failure ([role="alert"], .toast, or window.alert)',
    );
    assert.match(logoutErrorText, /could not|failed|error|session|try again|sign out|log out/i);

    // Retry logout succeeds -> returns cleanly to Read only mode
    await lockBtn.click();
    await app2.page.getByRole("button", { name: /Read only/i }).waitFor({ state: "visible", timeout: 3_000 });
    assert.deepEqual(app2.pageErrors, []);
  } finally {
    await app2.close();
  }
});
