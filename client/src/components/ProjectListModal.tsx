import { useState, useEffect, useCallback, useRef } from "react";
import { flushSync } from "react-dom";
import { useAppState, useAppDispatch } from "../state/hooks";
import {
  listProjects,
  loadProject,
  deleteProject,
  StorageAuthError,
  StorageConflictError,
  type ProjectMeta,
} from "../core/storage/index";
import { ModalFrame } from "./ModalFrame";
import { ConfirmDialog } from "./ConfirmDialog";

export function ProjectListModal() {
  const state = useAppState();
  const dispatch = useAppDispatch();
  const [projects, setProjects] = useState<ProjectMeta[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<ProjectMeta | null>(null);
  const deleteRequestRef = useRef(0);
  const openRequestRef = useRef(0);

  const isOpen = state.ui.showProjectList;
  const close = useCallback(() => {
    openRequestRef.current += 1;
    dispatch({ type: "TOGGLE_PROJECT_LIST" });
  }, [dispatch]);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await listProjects();
      list.sort(
        (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
      );
      setProjects(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load projects");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    const refreshTimer = window.setTimeout(() => {
      void refresh();
    }, 0);
    return () => window.clearTimeout(refreshTimer);
  }, [isOpen, refresh]);

  if (!isOpen) return null;

  const handleOpen = async (name: string) => {
    const requestId = ++openRequestRef.current;
    const isCurrent = () => requestId === openRequestRef.current;
    try {
      const schema = await loadProject(name, { isCurrent });
      if (!isCurrent()) return;
      if (!schema) {
        setError(`Project "${name}" not found on server`);
        return;
      }
      // At once, or the answer to a save of the previous document would count for this one.
      flushSync(() => dispatch({ type: "LOAD_SCHEMA", schema }));
      close();
    } catch (err) {
      if (!isCurrent()) return;
      setError(err instanceof Error ? err.message : "Failed to open project");
    }
  };

  const handleDelete = async (project: ProjectMeta) => {
    const { documentGeneration } = state;
    const requestId = ++deleteRequestRef.current;
    const isWanted = () => requestId === deleteRequestRef.current;
    try {
      const isOpenProject = await deleteProject(project, isWanted);
      // At once, or the answer to a save that is still on its way would connect the screen with a project again.
      if (isOpenProject) flushSync(() => dispatch({ type: "LOSE_PROJECT", documentGeneration }));
      void refresh();
    } catch (err) {
      if (err instanceof StorageConflictError) await refresh(); // What is there now can be looked at, and deleted.
      if (err instanceof StorageAuthError) {
        setError("Editor permission required to delete projects");
      } else {
        setError(err instanceof Error ? err.message : "Delete failed");
      }
    } finally {
      if (isWanted()) setPendingDelete(null);
    }
  };

  const formatDate = (iso: string) => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };

  return (
    <>
      <ModalFrame
        ariaLabelledBy="project-list-title"
        className="project-list-modal"
        onClose={close}
      >
        <h2 id="project-list-title">Saved Projects (저장된 프로젝트)</h2>
        {loading && <p className="project-list-empty">Loading…</p>}
        {error && !loading && (
          <p className="project-list-empty" role="alert">{error}</p>
        )}
        {!loading && !error && projects.length === 0 && (
          <p className="project-list-empty">
            No saved projects yet. Save this diagram to share it with the team.
          </p>
        )}
        {!loading && projects.length > 0 && (
          <ul className="project-list">
            {projects.map((p) => (
              <li
                key={p.name}
                className={`project-item${p.name === state.schema.name ? " project-item-current" : ""}`}
              >
                <button className="project-info" onClick={() => handleOpen(p.name)}>
                  <span className="project-name">{p.name}</span>
                  <span className="project-date">{formatDate(p.updatedAt)}</span>
                </button>
                <div className="project-actions">
                  <button className="btn-open" onClick={() => handleOpen(p.name)} aria-label={`Open ${p.name}`}>
                    Open
                  </button>
                  <button
                    className="btn-delete"
                    onClick={() => setPendingDelete(p)}
                    aria-label={`Delete ${p.name}`}
                    disabled={!state.isEditor}
                    title={state.isEditor ? undefined : "Unlock to delete"}
                  >
                    Delete
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
        <div className="modal-footer">
          <div className="modal-spacer" />
          <button onClick={close}>Close</button>
        </div>
      </ModalFrame>

      <ConfirmDialog
        open={pendingDelete !== null}
        title="Delete saved project?"
        message={
          pendingDelete
            ? `Remove "${pendingDelete.name}" for the entire team? This cannot be undone.`
            : ""
        }
        confirmLabel="Delete"
        cancelLabel="Keep"
        variant="danger"
        onCancel={() => {
          deleteRequestRef.current += 1;
          setPendingDelete(null);
        }}
        onConfirm={() => pendingDelete && handleDelete(pendingDelete)}
      />
    </>
  );
}
