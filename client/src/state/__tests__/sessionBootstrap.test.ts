import { beforeEach, describe, expect, it, vi } from "vitest";
import { bootstrapSession, handleAuthFailEvent } from "../sessionBootstrap";
import { createInitialState, reducer } from "../reducer";
import type { Action, AppState } from "../types";
import { getSessionGeneration, login, type SessionInfo } from "../../core/auth/index";
import { executeUnlockAction } from "../../components/lockToggleController";
import type { ToastTone } from "../../components/Toast";

function createTestStore(initialOverrides: Partial<AppState> = {}) {
  let state: AppState = { ...createInitialState(), ...initialOverrides };
  const actions: Action[] = [];
  const dispatch = (action: Action) => {
    actions.push(action);
    state = reducer(state, action);
  };
  return {
    getState: () => state,
    actions,
    dispatch,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("bootstrapSession (CLI-GAP-01 & CLI-BUG-01)", () => {
  it("applies reachable admin-only session without setting OAuth AI access", async () => {
    const store = createTestStore();
    const info: SessionInfo = {
      ok: true,
      serverReachable: true,
      user: null,
      aiAccessGrant: null,
      canUseAI: true,
      canEdit: true,
      editorRole: "admin",
    };

    const { promise } = bootstrapSession({
      getSessionInfo: async () => info,
      getSessionGeneration: () => 0,
      dispatch: store.dispatch,
    });
    await promise;

    const state = store.getState();
    expect(state.persistence.serverReachable).toBe(true);
    expect(state.isEditor).toBe(true);
    expect(state.isAdmin).toBe(true);
    expect(state.hasOAuthAIAccess).toBe(false);
    expect(state.canUseAI).toBe(true);
    expect(state.authUserEmail).toBeNull();
    expect(state.aiAccessStatus).toBeNull();
  });

  it("enters offline local-editable mode when server is unreachable", async () => {
    const store = createTestStore();
    const info: SessionInfo = {
      ok: false,
      serverReachable: false,
      user: null,
      aiAccessGrant: null,
      canUseAI: false,
      canEdit: false,
      editorRole: null,
    };

    const { promise } = bootstrapSession({
      getSessionInfo: async () => info,
      getSessionGeneration: () => 0,
      dispatch: store.dispatch,
    });
    await promise;

    const state = store.getState();
    expect(state.persistence.serverReachable).toBe(false);
    expect(state.isEditor).toBe(true);
    expect(state.isAdmin).toBe(false);
    expect(state.canUseAI).toBe(false);
    expect(state.hasOAuthAIAccess).toBe(false);
  });

  it("falls back to offline local-editable mode when getSessionInfo() rejects unexpectedly", async () => {
    const store = createTestStore({
      isEditor: false,
      isAdmin: true,
      hasOAuthAIAccess: true,
      canUseAI: true,
      authUserEmail: "stale@example.com",
      aiAccessStatus: "enabled",
    });

    const { promise } = bootstrapSession({
      getSessionInfo: async () => {
        throw new Error("unexpected runtime failure");
      },
      getSessionGeneration: () => 0,
      dispatch: store.dispatch,
    });
    await promise;

    const state = store.getState();
    expect(state.persistence.serverReachable).toBe(false);
    expect(state.isEditor).toBe(true);
    expect(state.isAdmin).toBe(false);
    expect(state.canUseAI).toBe(false);
    expect(state.hasOAuthAIAccess).toBe(false);
    expect(state.authUserEmail).toBeNull();
    expect(state.aiAccessStatus).toBeNull();
  });

  it("dispatches zero actions when cancelled before resolve or before reject", async () => {
    const resolveStore = createTestStore();
    const d1 = deferred<SessionInfo>();
    const run1 = bootstrapSession({
      getSessionInfo: () => d1.promise,
      getSessionGeneration: () => 0,
      dispatch: resolveStore.dispatch,
    });
    run1.cancel();
    d1.resolve({
      ok: true,
      serverReachable: true,
      user: null,
      aiAccessGrant: null,
      canUseAI: false,
      canEdit: false,
      editorRole: null,
    });
    await run1.promise;
    expect(resolveStore.actions).toHaveLength(0);

    const rejectStore = createTestStore();
    const d2 = deferred<SessionInfo>();
    const run2 = bootstrapSession({
      getSessionInfo: () => d2.promise,
      getSessionGeneration: () => 0,
      dispatch: rejectStore.dispatch,
    });
    run2.cancel();
    d2.reject(new Error("boom"));
    await run2.promise;
    expect(rejectStore.actions).toHaveLength(0);
  });

  it("ignores stale responses on both resolve and reject when sessionGeneration increments mid-flight", async () => {
    let generation = 1;

    const resolveStore = createTestStore();
    const d1 = deferred<SessionInfo>();
    const run1 = bootstrapSession({
      getSessionInfo: () => d1.promise,
      getSessionGeneration: () => generation,
      dispatch: resolveStore.dispatch,
    });
    generation += 1;
    d1.resolve({
      ok: true,
      serverReachable: true,
      user: null,
      aiAccessGrant: null,
      canUseAI: false,
      canEdit: false,
      editorRole: null,
    });
    await run1.promise;
    expect(resolveStore.actions).toHaveLength(0);

    const rejectStore = createTestStore();
    const d2 = deferred<SessionInfo>();
    const run2 = bootstrapSession({
      getSessionInfo: () => d2.promise,
      getSessionGeneration: () => generation,
      dispatch: rejectStore.dispatch,
    });
    generation += 1;
    d2.reject(new Error("late failure"));
    await run2.promise;
    expect(rejectStore.actions).toHaveLength(0);
  });

  it("CLI-BUG-01: real login() + unlock dispatch beats slow anonymous /api/auth/me without leaving serverReachable null", async () => {
    const store = createTestStore();
    expect(store.getState().persistence.serverReachable).toBeNull();

    const slowMe = deferred<SessionInfo>();
    const bootstrap = bootstrapSession({
      getSessionInfo: () => slowMe.promise,
      getSessionGeneration,
      dispatch: store.dispatch,
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ ok: true, role: "admin" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );

    const controller = new AbortController();
    const unlocked = await executeUnlockAction({
      password: "admin-password",
      loginFn: login,
      controller,
      isCurrentController: () => true,
      dispatch: store.dispatch,
      onSuccess: () => {},
      setError: () => {},
      onSettled: () => {},
    });
    expect(unlocked).toBe(true);

    // Slow pre-login /api/auth/me now resolves with anonymous state — MUST be ignored.
    slowMe.resolve({
      ok: true,
      serverReachable: true,
      user: null,
      aiAccessGrant: null,
      canUseAI: false,
      canEdit: false,
      editorRole: null,
    });
    await bootstrap.promise;

    const finalState = store.getState();
    expect(finalState.isEditor).toBe(true);
    expect(finalState.isAdmin).toBe(true);
    expect(finalState.canUseAI).toBe(true);
    expect(finalState.persistence.serverReachable).toBe(true);
  });
});

describe("handleAuthFailEvent (CLI-BUG-02 & CLI-GAP-02)", () => {
  const activeOAuthAndEditor: Partial<AppState> = {
    isEditor: true,
    isAdmin: false,
    hasOAuthAIAccess: true,
    canUseAI: true,
    authUserEmail: "dev@example.com",
    aiAccessStatus: "enabled",
  };

  it("clears editor/admin while preserving active OAuth AI fields on scope='editor'", () => {
    const store = createTestStore(activeOAuthAndEditor);
    const toasts: Array<{ message: string; tone?: ToastTone }> = [];

    handleAuthFailEvent(
      new CustomEvent("erd-auth-fail", { detail: { scope: "editor" } }),
      store.dispatch,
      (message, tone) => toasts.push({ message, tone }),
    );

    const state = store.getState();
    expect(state.isEditor).toBe(false);
    expect(state.isAdmin).toBe(false);
    expect(state.hasOAuthAIAccess).toBe(true);
    expect(state.canUseAI).toBe(true);
    expect(state.authUserEmail).toBe("dev@example.com");
    expect(state.aiAccessStatus).toBe("enabled");
    expect(toasts).toEqual([
      { message: "Editor session expired — please unlock again", tone: "info" },
    ]);
  });

  it("preserves OAuth AI fields on plain untyped Event('erd-auth-fail')", () => {
    const store = createTestStore(activeOAuthAndEditor);
    const toasts: Array<{ message: string; tone?: ToastTone }> = [];

    handleAuthFailEvent(
      new Event("erd-auth-fail"),
      store.dispatch,
      (message, tone) => toasts.push({ message, tone }),
    );

    const state = store.getState();
    expect(state.isEditor).toBe(false);
    expect(state.isAdmin).toBe(false);
    expect(state.hasOAuthAIAccess).toBe(true);
    expect(state.canUseAI).toBe(true);
    expect(state.authUserEmail).toBe("dev@example.com");
    expect(state.aiAccessStatus).toBe("enabled");
    expect(toasts).toEqual([
      { message: "Editor session expired — please unlock again", tone: "info" },
    ]);
  });

  it("clears editor, admin, and all OAuth AI fields on scope='all'", () => {
    const store = createTestStore(activeOAuthAndEditor);
    const toasts: Array<{ message: string; tone?: ToastTone }> = [];

    handleAuthFailEvent(
      new CustomEvent("erd-auth-fail", { detail: { scope: "all" } }),
      store.dispatch,
      (message, tone) => toasts.push({ message, tone }),
    );

    const state = store.getState();
    expect(state.isEditor).toBe(false);
    expect(state.isAdmin).toBe(false);
    expect(state.hasOAuthAIAccess).toBe(false);
    expect(state.canUseAI).toBe(false);
    expect(state.authUserEmail).toBeNull();
    expect(state.aiAccessStatus).toBeNull();
    expect(toasts).toEqual([
      { message: "Session expired — please sign in or unlock again", tone: "info" },
    ]);
  });
});
