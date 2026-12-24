import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createTempWorkDir, removeTempDir, startTestServer } from "../helpers/server-harness.mjs";

test("T1-F09-01: editor and admin logins issue opaque HttpOnly SameSite=Strict session cookies", async () => {
  const srv = await startTestServer();
  try {
    const editor = await srv.loginAs(srv.editPassword);
    assert.equal(editor.status, 200);
    assert.deepEqual(editor.body, { ok: true, role: "editor" });
    assert.equal(editor.setCookies.length, 1);
    const cookie = editor.setCookies[0];
    assert.match(cookie, /^erd-editor-session=[A-Za-z0-9_-]{32,};/);
    assert.match(cookie, /;\s*HttpOnly\b/i);
    assert.match(cookie, /;\s*SameSite=Strict\b/i);
    assert.match(cookie, /;\s*Path=\//i);
    assert.ok(!cookie.includes(srv.editPassword), "Session token must never contain raw password");

    const admin = await srv.loginAs(srv.adminPassword);
    assert.equal(admin.status, 200);
    assert.deepEqual(admin.body, { ok: true, role: "admin" });

    const meRes = await fetch(`${srv.url}/api/auth/me`, {
      headers: { Cookie: admin.cookieHeader },
    });
    assert.equal(meRes.status, 200);
    const me = await meRes.json();
    assert.equal(me.canEdit, true);
    assert.equal(me.canUseAI, true);
    assert.equal(me.editorRole, "admin");
  } finally {
    await srv.stop();
  }
});

test("T1-F09-02: COOKIE_SECURE=true enforces __Host- cookie prefix, Secure flag, and no Domain attribute", async () => {
  const srv = await startTestServer({
    env: { COOKIE_SECURE: "true" },
  });
  try {
    const login = await srv.loginAs(srv.editPassword);
    assert.equal(login.status, 200);
    const rawCookie = login.setCookies[0];
    assert.match(rawCookie, /^__Host-erd-editor-session=[A-Za-z0-9_-]{32,};/);
    assert.match(rawCookie, /;\s*Secure\b/i);
    assert.match(rawCookie, /;\s*HttpOnly\b/i);
    assert.match(rawCookie, /;\s*SameSite=Strict\b/i);
    assert.match(rawCookie, /;\s*Path=\//i);
    assert.doesNotMatch(rawCookie, /;\s*Domain=/i, "__Host- cookies must not set Domain");

    const meRes = await fetch(`${srv.url}/api/auth/me`, {
      headers: { Cookie: login.cookieHeader },
    });
    const me = await meRes.json();
    assert.equal(me.canEdit, true);
    assert.equal(me.editorRole, "editor");

    const logoutRes = await fetch(`${srv.url}/api/auth/editor/logout`, {
      method: "POST",
      headers: { Origin: srv.url, Cookie: login.cookieHeader },
    });
    assert.equal(logoutRes.status, 200);
    const cleared = logoutRes.headers.getSetCookie().join("; ");
    assert.match(cleared, /__Host-erd-editor-session=.*Max-Age=0/i);
  } finally {
    await srv.stop();
  }
});

test("T1-F09-03: logout revokes editor session server-side so cookie replay fails", async () => {
  const srv = await startTestServer();
  try {
    const login = await srv.loginAs(srv.editPassword);
    assert.equal(login.status, 200);

    const before = await fetch(`${srv.url}/api/projects`, { headers: { Cookie: login.cookieHeader } });
    assert.equal(before.status, 200);

    const logout = await fetch(`${srv.url}/api/auth/editor/logout`, {
      method: "POST",
      headers: { Origin: srv.url, Cookie: login.cookieHeader },
    });
    assert.equal(logout.status, 200);

    const meAfter = await fetch(`${srv.url}/api/auth/me`, { headers: { Cookie: login.cookieHeader } });
    const me = await meAfter.json();
    assert.equal(me.canEdit, false);

    const projAfter = await fetch(`${srv.url}/api/projects`, { headers: { Cookie: login.cookieHeader } });
    assert.equal(projAfter.status, 401);
  } finally {
    await srv.stop();
  }
});

test("T1-F09-04: re-login revokes prior session cookie immediately", async () => {
  const srv = await startTestServer();
  try {
    const first = await srv.loginAs(srv.editPassword);
    assert.equal(first.status, 200);

    // Re-login with old cookie attached (also exercising editor -> admin escalation)
    const secondRes = await fetch(`${srv.url}/api/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: srv.url,
        Cookie: first.cookieHeader,
      },
      body: JSON.stringify({ password: srv.adminPassword }),
    });
    assert.equal(secondRes.status, 200);
    const secondCookie = secondRes.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    assert.notEqual(secondCookie, first.cookieHeader);

    // New cookie works as admin
    const meNew = await (await fetch(`${srv.url}/api/auth/me`, { headers: { Cookie: secondCookie } })).json();
    assert.equal(meNew.canEdit, true);
    assert.equal(meNew.editorRole, "admin");

    // Old cookie MUST be revoked
    const meOld = await (await fetch(`${srv.url}/api/auth/me`, { headers: { Cookie: first.cookieHeader } })).json();
    assert.equal(meOld.canEdit, false, "Prior session cookie must be revoked on re-login");
    const projOld = await fetch(`${srv.url}/api/projects`, { headers: { Cookie: first.cookieHeader } });
    assert.equal(projOld.status, 401, "Prior session cookie must receive 401 on protected endpoints");
  } finally {
    await srv.stop();
  }
});

test("T1-F09-05: editor session persists across server restart when passwords are unchanged", async () => {
  const dir = createTempWorkDir("erd-e2e-f09-persist-");
  const dbPath = join(dir, "erd.db");
  let srv1;
  let srv2;

  try {
    srv1 = await startTestServer({
      tempDir: dir,
      dbPath,
      keepDir: true,
      env: { EDIT_PASSWORD: "same-edit-pw", ADMIN_PASSWORD: "same-admin-pw" },
    });
    const login = await srv1.loginAs("same-edit-pw");
    assert.equal(login.status, 200);
    await srv1.stop({ keepDir: true });
    srv1 = null;

    srv2 = await startTestServer({
      tempDir: dir,
      dbPath,
      keepDir: true,
      env: { EDIT_PASSWORD: "same-edit-pw", ADMIN_PASSWORD: "same-admin-pw" },
    });
    const me = await (await fetch(`${srv2.url}/api/auth/me`, { headers: { Cookie: login.cookieHeader } })).json();
    assert.equal(me.canEdit, true);
    assert.equal(me.editorRole, "editor");

    const projRes = await fetch(`${srv2.url}/api/projects`, { headers: { Cookie: login.cookieHeader } });
    assert.equal(projRes.status, 200);
  } finally {
    if (srv1) await srv1.stop({ keepDir: true });
    if (srv2) await srv2.stop({ keepDir: true });
    removeTempDir(dir);
  }
});

test("T1-F09-06: newly created SQLite DB parent directory has strict 0o700 permissions", async () => {
  const rootDir = createTempWorkDir("erd-e2e-f09-dirmode-");
  const nestedDbDir = join(rootDir, "fresh-db-dir");
  const dbPath = join(nestedDbDir, "erd.db");
  let srv;

  try {
    srv = await startTestServer({
      tempDir: rootDir,
      dbPath,
      keepDir: true,
    });
    const mode = statSync(nestedDbDir).mode & 0o777;
    assert.equal(
      mode,
      0o700,
      `Expected newly created DB directory mode 0o700, got 0o${mode.toString(8)}`,
    );
  } finally {
    if (srv) await srv.stop({ keepDir: true });
    removeTempDir(rootDir);
  }
});
