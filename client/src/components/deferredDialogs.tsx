import { useEffect, useId, useRef, useState, type ComponentType } from "react";
import { useAppDispatch, useAppState } from "../state/hooks";
import type { Action, AppState } from "../state/types";
import { ModalFrame } from "./ModalFrame";

/** Late enough to stay out of the way of the first screen, and before most people open a dialog. */
const PRELOAD_DELAY_MS = 2_000;

/**
 * A dialog that is not part of the first download. Its code is fetched shortly
 * after the start, or at once when the dialog is opened. A small dialog stands
 * in for it until then, and says so if the code cannot be loaded.
 */
function deferDialog<Props extends object>({ title, load, isOpen, closeActions }: {
  title: string;
  load: () => Promise<ComponentType<Props>>;
  isOpen: (ui: AppState["ui"]) => boolean;
  closeActions: Action[];
}) {
  return function DeferredDialog(props: Props) {
    const open = isOpen(useAppState().ui);
    const dispatch = useAppDispatch();
    const titleId = useId();
    const closeRef = useRef<HTMLButtonElement>(null);
    const [Dialog, setDialog] = useState<ComponentType<Props> | null>(null);
    const [failed, setFailed] = useState(false);
    const [attempt, setAttempt] = useState(0);

    useEffect(() => {
      if (Dialog) return;
      let current = true;
      const timer = window.setTimeout(() => {
        load().then(
          (loaded) => {
            if (current) setDialog(() => loaded);
          },
          () => {
            if (current) setFailed(open);
          },
        );
      }, open ? 0 : PRELOAD_DELAY_MS);
      return () => {
        current = false;
        window.clearTimeout(timer);
      };
    }, [Dialog, attempt, open]);

    if (Dialog) return <Dialog {...props} />;
    if (!open) return null;

    const close = () => {
      setFailed(false);
      closeActions.forEach(dispatch);
    };
    const retry = () => {
      // The pressed button goes away, and Escape works only while the focus is in the dialog.
      closeRef.current?.focus();
      setFailed(false);
      setAttempt((current) => current + 1);
    };

    return (
      <ModalFrame ariaLabelledBy={titleId} className="modal-sm" onClose={close}>
        <div className="dialog-stack">
          <h2 id={titleId}>{title}</h2>
          {failed ? (
            <p className="dialog-message" role="alert">
              This dialog could not be loaded. Check your connection and try again. If the app was
              updated on the server, save or export your work and reload the page.
            </p>
          ) : (
            <p className="dialog-message" role="status">Loading…</p>
          )}
          <div className="modal-footer">
            <div className="modal-spacer" />
            <button ref={closeRef} type="button" onClick={close}>Close</button>
            {failed && (
              <>
                <button type="button" onClick={() => window.location.reload()}>Reload Page</button>
                <button type="button" className="btn-primary" onClick={retry}>Try Again</button>
              </>
            )}
          </div>
        </div>
      </ModalFrame>
    );
  };
}

export const DDLImportModal = deferDialog({
  title: "Import DDL",
  load: () => import("./DDLImportModal").then((module) => module.DDLImportModal),
  isOpen: (ui) => ui.showDDLModal,
  closeActions: [{ type: "TOGGLE_DDL_MODAL" }],
});

export const ProjectListModal = deferDialog({
  title: "Saved Projects (저장된 프로젝트)",
  load: () => import("./ProjectListModal").then((module) => module.ProjectListModal),
  isOpen: (ui) => ui.showProjectList,
  closeActions: [{ type: "TOGGLE_PROJECT_LIST" }],
});

export const AIInferModal = deferDialog({
  title: "AI Relation Inference",
  load: () => import("./AIInferModal").then((module) => module.AIInferModal),
  isOpen: (ui) => ui.showAIModal,
  closeActions: [{ type: "TOGGLE_AI_MODAL" }, { type: "SET_AI_INFERENCE_STATE", state: { status: "idle" } }],
});
