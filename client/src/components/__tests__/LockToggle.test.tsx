import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { AppDispatchContext, AppStateContext } from "../../state/context";
import { createInitialState } from "../../state/reducer";
import type { Action } from "../../state/types";
import { LockToggle } from "../LockToggle";
import {
  executeLockAction,
  executeUnlockAction,
  LOCK_ERROR_AUTO_DISMISS_MS,
  LOCK_ERROR_MESSAGE,
  scheduleInlineErrorAutoDismiss,
} from "../lockToggleController";
import { Toolbar } from "../Toolbar";
import type { ToastTone } from "../Toast";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("LockToggle controller and rendering (CLI-BUG-01, CLI-BUG-03, CLI-GAP-03)", () => {
  it("routes lock failures to shared onNotify Toast without setting overlapping inline error state", async () => {
    const dispatched: Action[] = [];
    const notifications: Array<{ message: string; tone?: ToastTone }> = [];
    const errorUpdates: Array<string | null> = [];

    const ok = await executeLockAction({
      logout: async () => false,
      dispatch: (action) => dispatched.push(action),
      onNotify: (message, tone) => notifications.push({ message, tone }),
      setError: (err) => errorUpdates.push(err),
    });

    expect(ok).toBe(false);
    expect(dispatched).toEqual([]);
    expect(notifications).toEqual([{ message: LOCK_ERROR_MESSAGE, tone: "danger" }]);
    expect(errorUpdates).toEqual([null]);
  });

  it("sets standalone inline error when onNotify is absent and auto-dismisses after 5s with cleanup", async () => {
    vi.useFakeTimers();
    const dispatched: Action[] = [];
    const errorUpdates: Array<string | null> = [];

    const ok = await executeLockAction({
      logout: async () => {
        throw new Error("network");
      },
      dispatch: (action) => dispatched.push(action),
      setError: (err) => errorUpdates.push(err),
    });

    expect(ok).toBe(false);
    expect(dispatched).toEqual([]);
    expect(errorUpdates).toEqual([null, LOCK_ERROR_MESSAGE]);

    // Auto-dismiss fires after 5000ms
    const clearSpy = vi.fn();
    const cleanup1 = scheduleInlineErrorAutoDismiss(clearSpy);
    vi.advanceTimersByTime(LOCK_ERROR_AUTO_DISMISS_MS - 1);
    expect(clearSpy).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(clearSpy).toHaveBeenCalledWith(null);
    cleanup1();

    // Cleanup cancels timer on manual dismiss or unmount
    const clearSpy2 = vi.fn();
    const cleanup2 = scheduleInlineErrorAutoDismiss(clearSpy2);
    cleanup2();
    vi.advanceTimersByTime(LOCK_ERROR_AUTO_DISMISS_MS * 2);
    expect(clearSpy2).not.toHaveBeenCalled();
  });

  it("dispatches SET_AUTH false on successful lock", async () => {
    const dispatched: Action[] = [];
    const onNotify = vi.fn();

    const ok = await executeLockAction({
      logout: async () => true,
      dispatch: (action) => dispatched.push(action),
      onNotify,
      setError: () => {},
    });

    expect(ok).toBe(true);
    expect(onNotify).not.toHaveBeenCalled();
    expect(dispatched).toEqual([{ type: "SET_AUTH", isEditor: false, isAdmin: false }]);
  });

  it("dispatches SET_SERVER_REACHABLE(true) alongside SET_AUTH on unlock success", async () => {
    for (const role of ["editor", "admin"] as const) {
      const dispatched: Action[] = [];
      const onSuccess = vi.fn();
      const onSettled = vi.fn();
      const setError = vi.fn();
      const controller = new AbortController();

      const ok = await executeUnlockAction({
        password: "secret",
        loginFn: async () => ({ ok: true, role }),
        controller,
        isCurrentController: () => true,
        dispatch: (action) => dispatched.push(action),
        onSuccess,
        setError,
        onSettled,
      });

      expect(ok).toBe(true);
      expect(onSettled).toHaveBeenCalledTimes(1);
      expect(onSuccess).toHaveBeenCalledTimes(1);
      expect(setError).not.toHaveBeenCalled();
      expect(dispatched).toEqual([
        { type: "SET_SERVER_REACHABLE", reachable: true },
        { type: "SET_AUTH", isEditor: true, isAdmin: role === "admin" },
      ]);
    }
  });

  it("ignores aborted or superseded unlock results without dispatching stale auth state", async () => {
    const dispatched: Action[] = [];
    const onSuccess = vi.fn();
    const onSettled = vi.fn();
    const setError = vi.fn();

    const abortedController = new AbortController();
    const resAborted = await executeUnlockAction({
      password: "secret",
      loginFn: async () => {
        abortedController.abort();
        return { ok: true, role: "admin" };
      },
      controller: abortedController,
      isCurrentController: () => true,
      dispatch: (action) => dispatched.push(action),
      onSuccess,
      setError,
      onSettled,
    });
    expect(resAborted).toBe(false);

    const staleController = new AbortController();
    const resStale = await executeUnlockAction({
      password: "secret",
      loginFn: async () => ({ ok: true, role: "editor" }),
      controller: staleController,
      isCurrentController: () => false,
      dispatch: (action) => dispatched.push(action),
      onSuccess,
      setError,
      onSettled,
    });
    expect(resStale).toBe(false);
    expect(dispatched).toEqual([]);
    expect(onSuccess).not.toHaveBeenCalled();
    expect(onSettled).not.toHaveBeenCalled();
    expect(setError).not.toHaveBeenCalled();
  });

  it("maps thrown unlock errors and failed responses cleanly via setError", async () => {
    const dispatched: Action[] = [];
    const errors: Array<string | null> = [];

    const threw = await executeUnlockAction({
      password: "secret",
      loginFn: async () => {
        throw new Error("boom");
      },
      controller: new AbortController(),
      isCurrentController: () => true,
      dispatch: (action) => dispatched.push(action),
      onSuccess: () => {},
      setError: (err) => errors.push(err),
      onSettled: () => {},
    });
    expect(threw).toBe(false);
    expect(errors).toEqual(["Unable to reach the server. Please try again."]);

    const rateLimited = await executeUnlockAction({
      password: "secret",
      loginFn: async () => ({ ok: false, status: 429, error: "Too many login attempts. Please try again later." }),
      controller: new AbortController(),
      isCurrentController: () => true,
      dispatch: (action) => dispatched.push(action),
      onSuccess: () => {},
      setError: (err) => errors.push(err),
      onSettled: () => {},
    });
    expect(rateLimited).toBe(false);
    expect(errors[1]).toBe("Too many login attempts. Please try again later.");
    expect(dispatched).toEqual([]);
  });

  it("renders LockToggle standalone and inside Toolbar with onNotify across Read only, Editing, and Admin states", () => {
    const states = [
      { isEditor: false, isAdmin: false, expected: "Read only" },
      { isEditor: true, isAdmin: false, expected: "Editing" },
      { isEditor: true, isAdmin: true, expected: "Admin" },
    ];

    for (const s of states) {
      const standaloneHtml = renderToStaticMarkup(
        <AppStateContext.Provider value={{ ...createInitialState(), isEditor: s.isEditor, isAdmin: s.isAdmin }}>
          <AppDispatchContext.Provider value={() => {}}>
            <LockToggle onNotify={() => {}} />
          </AppDispatchContext.Provider>
        </AppStateContext.Provider>,
      );
      expect(standaloneHtml).toContain(`>${s.expected}</button>`);

      const toolbarHtml = renderToStaticMarkup(
        <AppStateContext.Provider value={{ ...createInitialState(), isEditor: s.isEditor, isAdmin: s.isAdmin }}>
          <AppDispatchContext.Provider value={() => {}}>
            <Toolbar onNotify={() => {}} />
          </AppDispatchContext.Provider>
        </AppStateContext.Provider>,
      );
      expect(toolbarHtml).toContain(`>${s.expected}</button>`);
    }
  });
});
