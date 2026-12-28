import type { Dispatch } from "react";
import type { SessionInfo } from "../core/auth/index";
import { takeStartupSession } from "../core/startup/index";
import type { ToastTone } from "../components/Toast";
import { deriveOAuthAIAccess } from "./reducer";
import type { Action } from "./types";

export type AuthFailScope = "editor" | "all";

export interface BootstrapSessionOptions {
  getSessionInfo: () => Promise<SessionInfo>;
  getSessionGeneration: () => number;
  dispatch: Dispatch<Action>;
}

export function bootstrapSession({
  getSessionInfo,
  getSessionGeneration,
  dispatch,
}: BootstrapSessionOptions): { cancel: () => void; promise: Promise<void> } {
  let cancelled = false;
  const requestGeneration = getSessionGeneration();

  const promise = (takeStartupSession() ?? getSessionInfo()).then(
    (info) => {
      if (cancelled || requestGeneration !== getSessionGeneration()) return;
      const isAdmin = info.serverReachable && info.editorRole === "admin";
      const hasOAuthAIAccess = deriveOAuthAIAccess(info);
      dispatch({
        type: "SET_AI_ACCESS",
        canUseAI: info.canUseAI,
        hasOAuthAIAccess,
        authUserEmail: info.user?.email ?? null,
        aiAccessStatus: info.aiAccessGrant?.status ?? null,
      });
      dispatch({ type: "SET_SERVER_REACHABLE", reachable: info.serverReachable });
      dispatch({
        type: "SET_AUTH",
        isEditor: info.serverReachable ? info.canEdit : true,
        isAdmin,
      });
      // No server to gate writes → local/offline mode is editable without a
      // password (Save-to-server stays unavailable; local edit/import/export work).
    },
    () => {
      if (!cancelled && requestGeneration === getSessionGeneration()) {
        dispatch({ type: "SET_SERVER_REACHABLE", reachable: false });
        dispatch({
          type: "SET_AI_ACCESS",
          canUseAI: false,
          hasOAuthAIAccess: false,
          authUserEmail: null,
          aiAccessStatus: null,
        });
        dispatch({ type: "SET_AUTH", isEditor: true, isAdmin: false });
      }
    },
  );

  return {
    cancel: () => {
      cancelled = true;
    },
    promise,
  };
}

export function handleAuthFailEvent(
  event: Event,
  dispatch: Dispatch<Action>,
  showToast: (message: string, tone?: ToastTone) => void,
): void {
  const scope: unknown =
    typeof CustomEvent !== "undefined" && event instanceof CustomEvent
      ? (event.detail as { scope?: unknown } | null | undefined)?.scope
      : undefined;
  dispatch({ type: "SET_AUTH", isEditor: false, isAdmin: false });
  if (scope === "all") {
    dispatch({
      type: "SET_AI_ACCESS",
      canUseAI: false,
      hasOAuthAIAccess: false,
      authUserEmail: null,
      aiAccessStatus: null,
    });
    showToast("Session expired — please sign in or unlock again", "info");
  } else {
    showToast("Editor session expired — please unlock again", "info");
  }
}
