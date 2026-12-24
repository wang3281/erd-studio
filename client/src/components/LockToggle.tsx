import { useEffect, useRef, useState } from "react";
import { useAppState, useAppDispatch } from "../state/hooks";
import { login, logoutEditorSession } from "../core/auth/index";
import { ModalFrame } from "./ModalFrame";
import type { ToastTone } from "./Toast";
import {
  executeLockAction,
  executeUnlockAction,
  scheduleInlineErrorAutoDismiss,
} from "./lockToggleController";

export interface LockToggleProps {
  onNotify?: (message: string, tone?: ToastTone) => void;
  /** Each increase opens the unlock dialog, for buttons elsewhere that need editing rights. */
  openRequest?: number;
}

export function LockToggle({ onNotify, openRequest = 0 }: LockToggleProps = {}) {
  const state = useAppState();
  const dispatch = useAppDispatch();
  const [showPwd, setShowPwd] = useState(false);
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [locking, setLocking] = useState(false);
  const [prevIsEditor, setPrevIsEditor] = useState(state.isEditor);
  const [prevOpenRequest, setPrevOpenRequest] = useState(openRequest);
  const loginAbortRef = useRef<AbortController | null>(null);

  if (openRequest !== prevOpenRequest) {
    setPrevOpenRequest(openRequest);
    if (!state.isEditor) {
      setError(null);
      setShowPwd(true);
    }
  }

  if (state.isEditor !== prevIsEditor) {
    setPrevIsEditor(state.isEditor);
    if (state.isEditor) {
      setSubmitting(false);
      setShowPwd(false);
      setError(null);
      setPassword("");
    }
  }

  useEffect(() => () => {
    loginAbortRef.current?.abort();
  }, []);

  useEffect(() => {
    if (!state.isEditor) return;
    loginAbortRef.current?.abort();
    loginAbortRef.current = null;
  }, [state.isEditor]);

  useEffect(() => {
    if (!state.isEditor || !error || onNotify) return;
    return scheduleInlineErrorAutoDismiss(setError);
  }, [state.isEditor, error, onNotify]);

  const closePwd = () => {
    loginAbortRef.current?.abort();
    loginAbortRef.current = null;
    setSubmitting(false);
    setShowPwd(false);
    setError(null);
    setPassword("");
  };

  const handleLock = async () => {
    if (locking) return;
    setLocking(true);
    try {
      await executeLockAction({
        logout: logoutEditorSession,
        dispatch,
        onNotify,
        setError,
      });
    } finally {
      setLocking(false);
    }
  };

  const handleUnlock = async () => {
    if (!password || submitting) return;
    const controller = new AbortController();
    loginAbortRef.current = controller;
    setSubmitting(true);
    setError(null);
    await executeUnlockAction({
      password,
      loginFn: login,
      controller,
      isCurrentController: () => loginAbortRef.current === controller,
      dispatch,
      onSuccess: closePwd,
      setError,
      onSettled: () => {
        loginAbortRef.current = null;
        setSubmitting(false);
      },
    });
  };

  if (state.isEditor) {
    const label = state.isAdmin ? "Admin" : "Editing";
    const title = state.isAdmin
      ? "Admin — click to lock (AI infer enabled)"
      : "Editing — click to lock";
    return (
      <>
        <button
          type="button"
          onClick={() => void handleLock()}
          aria-label={`${label} — switch to read-only mode`}
          title={title}
          disabled={locking}
        >
          {label}
        </button>
        {error && !onNotify && (
          <div className="toast toast-danger" role="alert">
            <span>{error}</span>
            <button
              type="button"
              className="toast-dismiss"
              onClick={() => setError(null)}
              aria-label="Dismiss lock error"
            >
              Dismiss
            </button>
          </div>
        )}
      </>
    );
  }

  return (
    <>
      <button
        type="button"
        onClick={() => {
          setError(null);
          setShowPwd(true);
        }}
        aria-label="Read only — unlock for editing"
        title="Read-only — click to unlock"
      >
        Read only
      </button>
      {showPwd && (
        <ModalFrame
          ariaLabelledBy="unlock-title"
          ariaDescribedBy="unlock-description"
          className="modal-sm"
          onClose={closePwd}
        >
          <form
            className="dialog-stack"
            onSubmit={(event) => {
              event.preventDefault();
              void handleUnlock();
            }}
          >
            <h2 id="unlock-title">Unlock</h2>
            <p id="unlock-description" className="dialog-message">
              Editor password enables Save / Delete / DDL Import. Admin password additionally enables AI infer.
            </p>
            <label className="dialog-field">
              Password
              <input
                type="password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                autoFocus
              />
            </label>
            {error && (
              <p
                className="dialog-message"
                role="alert"
                style={{ color: "var(--color-status-danger, #d32f2f)" }}
              >
                {error}
              </p>
            )}
            <div className="modal-footer">
              <div className="modal-spacer" />
              <button type="button" onClick={closePwd} disabled={submitting}>
                Cancel
              </button>
              <button
                type="submit"
                className="btn-primary"
                disabled={!password || submitting}
              >
                {submitting ? "..." : "Unlock"}
              </button>
            </div>
          </form>
        </ModalFrame>
      )}
    </>
  );
}
