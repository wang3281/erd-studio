import type { Dispatch } from "react";
import type { Action } from "../state/types";
import type { LoginResult } from "../core/auth/index";
import type { ToastTone } from "./Toast";

export const LOCK_ERROR_MESSAGE = "Could not end the editor session. Try again.";
export const LOCK_ERROR_AUTO_DISMISS_MS = 5_000;

export async function executeLockAction({
  logout,
  dispatch,
  onNotify,
  setError,
}: {
  logout: () => Promise<boolean>;
  dispatch: Dispatch<Action>;
  onNotify?: (message: string, tone?: ToastTone) => void;
  setError: (error: string | null) => void;
}): Promise<boolean> {
  setError(null);
  let ok: boolean;
  try {
    ok = await logout();
  } catch {
    ok = false;
  }
  if (!ok) {
    if (onNotify) {
      onNotify(LOCK_ERROR_MESSAGE, "danger");
    } else {
      setError(LOCK_ERROR_MESSAGE);
    }
    return false;
  }
  dispatch({ type: "SET_AUTH", isEditor: false, isAdmin: false });
  return true;
}

export async function executeUnlockAction({
  password,
  loginFn,
  controller,
  isCurrentController,
  dispatch,
  onSuccess,
  setError,
  onSettled,
}: {
  password: string;
  loginFn: (password: string, signal?: AbortSignal) => Promise<LoginResult>;
  controller: AbortController;
  isCurrentController: () => boolean;
  dispatch: Dispatch<Action>;
  onSuccess: () => void;
  setError: (error: string | null) => void;
  onSettled: () => void;
}): Promise<boolean> {
  let result: LoginResult;
  try {
    result = await loginFn(password, controller.signal);
  } catch {
    result = { ok: false, error: "Unable to reach the server. Please try again." };
  }
  if (controller.signal.aborted || !isCurrentController()) return false;
  onSettled();
  if (result.ok) {
    dispatch({ type: "SET_SERVER_REACHABLE", reachable: true });
    dispatch({
      type: "SET_AUTH",
      isEditor: true,
      isAdmin: result.role === "admin",
    });
    onSuccess();
    return true;
  }
  setError(result.error ?? "Incorrect password");
  return false;
}

export function scheduleInlineErrorAutoDismiss(
  setError: (error: string | null) => void,
  delayMs = LOCK_ERROR_AUTO_DISMISS_MS,
): () => void {
  const timer = setTimeout(() => setError(null), delayMs);
  return () => clearTimeout(timer);
}
