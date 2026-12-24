import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearLegacyAuthStorage,
  getSessionGeneration,
  getSessionInfo,
  login,
  logoutEditorSession,
  logoutSession,
} from "../index";

const storage = new Map<string, string>();

beforeEach(() => {
  vi.restoreAllMocks();
  storage.clear();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
  });
});

describe("cookie auth", () => {
  it("removes legacy password-token storage without creating replacements", () => {
    storage.set("erd-edit-token", "legacy-password");
    storage.set("erd-auth-role", "admin");
    storage.set("erd-edit-role", "editor");

    clearLegacyAuthStorage();

    expect(storage.has("erd-edit-token")).toBe(false);
    expect(storage.has("erd-auth-role")).toBe(false);
    expect(storage.has("erd-edit-role")).toBe(false);
    expect(storage.size).toBe(0);
  });

  it("ignores blocked localStorage while removing legacy auth", () => {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("blocked", "SecurityError");
      },
    });

    expect(() => clearLegacyAuthStorage()).not.toThrow();
  });

  it("ignores localStorage removal failures", () => {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        removeItem() {
          throw new DOMException("blocked", "SecurityError");
        },
      },
    });

    expect(() => clearLegacyAuthStorage()).not.toThrow();
  });

  it("loads OAuth AI access session info from the server", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      ok: true,
      user: { id: "usr_1", email: "sub@example.com", displayName: "OSS Contributor" },
      aiAccessGrant: { status: "enabled", label: "default" },
      canUseAI: true,
      canEdit: true,
      editorRole: "admin",
    }), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);

    const info = await getSessionInfo();

    expect(fetchMock).toHaveBeenCalledWith("/api/auth/me", { credentials: "same-origin" });
    expect(info.canUseAI).toBe(true);
    expect(info.user?.email).toBe("sub@example.com");
    expect(info.aiAccessGrant?.status).toBe("enabled");
    expect(info.canEdit).toBe(true);
    expect(info.editorRole).toBe("admin");
  });

  it("reports the server as reachable on a non-5xx HTTP response", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 401 })));
    const info = await getSessionInfo();
    expect(info.serverReachable).toBe(true);
    expect(info.ok).toBe(false);
  });

  it("reports the server as unreachable when the request fails (no server)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("network"); }));
    const info = await getSessionInfo();
    expect(info.serverReachable).toBe(false);
    expect(info.ok).toBe(false);
  });

  it.each([500, 502, 503])(
    "reports the server as unreachable on a %d response (dev proxy with backend down)",
    async (status) => {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status })));
      const info = await getSessionInfo();
      expect(info.serverReachable).toBe(false);
      expect(info.ok).toBe(false);
    },
  );

  it("reports whether OAuth logout reached the server", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 500 }))
      .mockRejectedValueOnce(new Error("network"));
    vi.stubGlobal("fetch", fetchMock);

    await expect(logoutSession()).resolves.toBe(true);
    await expect(logoutSession()).resolves.toBe(false);
    await expect(logoutSession()).resolves.toBe(false);
  });

  it("reports whether editor logout reached the server", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(logoutEditorSession()).resolves.toBe(true);
    await expect(logoutEditorSession()).resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalledWith("/api/auth/editor/logout", {
      method: "POST",
      credentials: "same-origin",
    });
  });

  it("invalidates session info requests only after a successful logout", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 500 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    const initialGeneration = getSessionGeneration();

    await expect(logoutSession()).resolves.toBe(false);
    expect(getSessionGeneration()).toBe(initialGeneration);
    await expect(logoutSession()).resolves.toBe(true);
    expect(getSessionGeneration()).toBe(initialGeneration + 1);
  });

  it("does not persist a successful login response after the request is aborted", async () => {
    const controller = new AbortController();
    vi.stubGlobal("fetch", vi.fn(async () => {
      controller.abort();
      return new Response(JSON.stringify({ ok: true, role: "editor" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }));

    const result = await login("password", controller.signal);

    expect(result.ok).toBe(false);
    expect(storage.size).toBe(0);
  });

  it("uses the HttpOnly cookie contract without persisting the login response", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      ok: true,
      role: "editor",
    }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(login("password")).resolves.toEqual({ ok: true, role: "editor" });
    expect(fetchMock).toHaveBeenCalledWith("/api/auth/login", expect.objectContaining({
      credentials: "same-origin",
    }));
    expect(storage.size).toBe(0);
  });

  it("returns exact { ok: true, role: 'admin' } on admin login", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      ok: true,
      role: "admin",
    }), { status: 200, headers: { "content-type": "application/json" } })));

    await expect(login("admin-pass")).resolves.toEqual({ ok: true, role: "admin" });
  });

  it("distinguishes 401, 429, 403, 400, 5xx, network errors, aborts, and invalid 200 responses", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ok: false, error: "invalid password" }), { status: 401 })));
    await expect(login("wrong")).resolves.toEqual({ ok: false, status: 401, error: "Incorrect password" });

    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ok: false, error: "too many login attempts" }), { status: 429 })));
    const rateLimited = await login("wrong");
    expect(rateLimited).toEqual({
      ok: false,
      status: 429,
      error: "Too many login attempts. Please try again later.",
    });
    expect(rateLimited.error).not.toBe("Incorrect password");

    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ok: false, error: "same-origin request required" }), { status: 403 })));
    const forbidden = await login("pw");
    expect(forbidden.ok).toBe(false);
    expect(forbidden.status).toBe(403);
    expect(forbidden.error).toMatch(/blocked|forbidden/i);
    expect(forbidden.error).not.toBe("Incorrect password");

    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ok: false, error: "password required" }), { status: 400 })));
    await expect(login("")).resolves.toEqual({ ok: false, status: 400, error: "password required" });

    for (const status of [500, 502, 503]) {
      vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>Bad Gateway</html>", { status, headers: { "content-type": "text/html" } })));
      const serverErr = await login("pw");
      expect(serverErr.ok).toBe(false);
      expect(serverErr.status).toBe(status);
      expect(serverErr.error).toMatch(/server error/i);
      expect(serverErr.error).not.toBe("Incorrect password");
    }

    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); }));
    const networkErr = await login("pw");
    expect(networkErr.ok).toBe(false);
    expect(networkErr.status).toBeUndefined();
    expect(networkErr.error).toMatch(/reach the server/i);
    expect(networkErr.error).not.toBe("Incorrect password");

    const controller = new AbortController();
    vi.stubGlobal("fetch", vi.fn(async () => {
      controller.abort();
      throw new DOMException("aborted", "AbortError");
    }));
    await expect(login("pw", controller.signal)).resolves.toEqual({ ok: false });

    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>SPA fallback</html>", { status: 200 })));
    const html200 = await login("pw");
    expect(html200.ok).toBe(false);
    expect(html200.status).toBe(200);
    expect(html200.error).toMatch(/unexpected/i);

    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ok: true, role: "superuser" }), { status: 200 })));
    const badRole = await login("pw");
    expect(badRole.ok).toBe(false);
    expect(badRole.status).toBe(200);
    expect(badRole.error).toMatch(/unexpected/i);
  });

  it("rejects HTTP 200 login responses with truthy non-boolean ok values", async () => {
    for (const payload of [
      { ok: "false", role: "admin" },
      { ok: 1, role: "editor" },
      { ok: {}, role: "admin" },
    ]) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } })),
      );
      await expect(login("pw")).resolves.toEqual({
        ok: false,
        status: 200,
        error: "Unexpected authentication response. Please try again.",
      });
    }
  });

  it("CLI-BUG-01: login() increments sessionGeneration only on validated HTTP 200 role responses", async () => {
    const startGen = getSessionGeneration();

    // Successful editor and admin logins each increment generation by 1
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ ok: true, role: "editor" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    await expect(login("edit-pw")).resolves.toEqual({ ok: true, role: "editor" });
    expect(getSessionGeneration()).toBe(startGen + 1);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ ok: true, role: "admin" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    await expect(login("admin-pw")).resolves.toEqual({ ok: true, role: "admin" });
    expect(getSessionGeneration()).toBe(startGen + 2);

    const stableGen = getSessionGeneration();

    // Non-2xx responses MUST NOT increment generation
    for (const status of [400, 401, 403, 429, 500]) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(JSON.stringify({ ok: false, error: "err" }), { status })),
      );
      const res = await login("pw");
      expect(res.ok).toBe(false);
      expect(getSessionGeneration()).toBe(stableGen);
    }

    // Network failure MUST NOT increment generation
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); }));
    await expect(login("pw")).resolves.toMatchObject({ ok: false });
    expect(getSessionGeneration()).toBe(stableGen);

    // Pre-aborted and post-fetch-aborted requests MUST NOT increment generation
    const preAborted = new AbortController();
    preAborted.abort();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ ok: true, role: "admin" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    await expect(login("pw", preAborted.signal)).resolves.toEqual({ ok: false });
    expect(getSessionGeneration()).toBe(stableGen);

    const postAborted = new AbortController();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        postAborted.abort();
        return new Response(JSON.stringify({ ok: true, role: "admin" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );
    await expect(login("pw", postAborted.signal)).resolves.toEqual({ ok: false });
    expect(getSessionGeneration()).toBe(stableGen);

    // Malformed HTTP 200 responses MUST NOT increment generation
    for (const body of [
      JSON.stringify({ ok: "false", role: "admin" }),
      JSON.stringify({ ok: true, role: "superuser" }),
      "<html>not json</html>",
    ]) {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 200 })));
      const res = await login("pw");
      expect(res.ok).toBe(false);
      expect(getSessionGeneration()).toBe(stableGen);
    }
  });

  it("CLI-GAP-03: logoutEditorSession() increments sessionGeneration only on HTTP 2xx", async () => {
    const startGen = getSessionGeneration();

    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 500 })));
    await expect(logoutEditorSession()).resolves.toBe(false);
    expect(getSessionGeneration()).toBe(startGen);

    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("network down"); }));
    await expect(logoutEditorSession()).resolves.toBe(false);
    expect(getSessionGeneration()).toBe(startGen);

    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 204 })));
    await expect(logoutEditorSession()).resolves.toBe(true);
    expect(getSessionGeneration()).toBe(startGen + 1);
  });
});
