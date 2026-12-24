import { useEffect, useLayoutEffect, useState, useCallback, useRef } from "react";
import { useAppState, useAppDispatch } from "./state/hooks";
import { bootstrapSession, handleAuthFailEvent } from "./state/sessionBootstrap";
import { AppHeader } from "./components/AppHeader";
import { CanvasControls } from "./components/CanvasControls";
import { CanvasView, type CameraRequest } from "./components/CanvasView";
import { ExplorerSidebar } from "./components/ExplorerSidebar";
import { InviteDialog } from "./components/InviteDialog";
import { LinkNotice } from "./components/LinkNotice";
import { Minimap } from "./components/Minimap";
import { PathBanner } from "./components/PathBanner";
import { TableDrawer } from "./components/TableDrawer";
import { Toolbar } from "./components/Toolbar";
import { StatusBar } from "./components/StatusBar";
import { DDLImportModal } from "./components/DDLImportModal";
import { ProjectListModal } from "./components/ProjectListModal";
import { AIInferModal } from "./components/AIInferModal";
import { AISettingsModal } from "./components/AISettingsModal";
import { ModalFrame } from "./components/ModalFrame";
import { Toast, type ToastTone } from "./components/Toast";
import { WelcomeOverlay } from "./components/WelcomeOverlay";
import { ShortcutsPanel } from "./components/ShortcutsPanel";
import { EntityNavigator } from "./components/EntityNavigator";
import { DraftRestoreBanner } from "./components/DraftRestoreBanner";
import { useBrowserDraft } from "./hooks/useBrowserDraft";
import { useElementSize } from "./hooks/useElementSize";
import { usePresence } from "./hooks/usePresence";
import { useViewUrl } from "./hooks/useViewUrl";
import { saveProject, StorageAuthError, StorageConflictError } from "./core/storage/index";
import { getSessionGeneration, getSessionInfo } from "./core/auth/index";
import { generateSelectTemplate } from "./core/generator/select";
import { layoutByDomain } from "./core/layout/domain";
import { findJoinPath } from "./core/model/graph";
import type { Entity } from "./core/model/types";
import { createEcommerceSample, SAMPLE_FOCUS_TABLE } from "./core/samples/ecommerce";
import { copyText } from "./core/share/clipboard";
import { serializeSharedView } from "./core/share/viewUrl";
import { recalcEntityDimensions } from "./canvas/measure";
import type { CameraMove } from "./diagram/camera";
import { useDiagram } from "./diagram/useDiagram";
import {
  loadDisplayName,
  loadEditToolsPreference,
  loadSidebarPreference,
  saveDisplayName,
  saveEditToolsPreference,
  saveSidebarPreference,
  saveThemePreference,
} from "./state/preferences";
import "./App.css";

/** Below this width the explorer starts closed, because it would cover most of the canvas. */
const NARROW_WIDTH = 960;
const WELCOME_STORAGE_KEY = "erd-tool:welcome-dismissed";

function isWelcomeDismissed(): boolean {
  if (typeof window === "undefined") return true;
  try {
    return window.localStorage.getItem(WELCOME_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function persistWelcomeDismissed(): void {
  try {
    window.localStorage.setItem(WELCOME_STORAGE_KEY, "1");
  } catch {
    // Storage can be blocked in privacy/sandbox modes; dismiss for this session only.
  }
}

interface ToastState {
  id: number;
  message: string;
  detail?: string;
  tone: ToastTone;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tagName = target.tagName;
  return (
    target.isContentEditable ||
    tagName === "INPUT" ||
    tagName === "TEXTAREA" ||
    tagName === "SELECT"
  );
}

function SaveAsDialog({
  open,
  name,
  onNameChange,
  onCancel,
  onSave,
}: {
  open: boolean;
  name: string;
  onNameChange: (name: string) => void;
  onCancel: () => void;
  onSave: (name: string) => void;
}) {
  if (!open) return null;

  const trimmed = name.trim();

  return (
    <ModalFrame
      ariaLabelledBy="save-as-title"
      ariaDescribedBy="save-as-description"
      className="modal-sm"
      onClose={onCancel}
    >
      <form
        className="dialog-stack"
        onSubmit={(event) => {
          event.preventDefault();
          if (!trimmed) return;
          onSave(trimmed);
        }}
      >
        <h2 id="save-as-title">Save As</h2>
        <p id="save-as-description" className="dialog-message">
          Save a new copy with a clear project name.
        </p>
        <label className="dialog-field">
          Project name
          <input
            type="text"
            value={name}
            onChange={(event) => onNameChange(event.target.value)}
            placeholder="Untitled"
          />
        </label>
        <div className="modal-footer">
          <div className="modal-spacer" />
          <button type="button" onClick={onCancel}>Cancel</button>
          <button type="submit" className="btn-primary" disabled={!trimmed}>Save Copy</button>
        </div>
      </form>
    </ModalFrame>
  );
}

function AppInner() {
  const state = useAppState();
  const dispatch = useAppDispatch();
  const [toast, setToast] = useState<ToastState | null>(null);
  const [showSaveAsDialog, setShowSaveAsDialog] = useState(false);
  const [saveAsName, setSaveAsName] = useState("Untitled");
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [showEntityNavigator, setShowEntityNavigator] = useState(false);
  const [showInvite, setShowInvite] = useState(false);
  const [unlockRequest, setUnlockRequest] = useState(0);
  const [displayName, setDisplayName] = useState(loadDisplayName);
  const [sidebarOpen, setSidebarOpen] = useState(
    () => window.innerWidth >= NARROW_WIDTH && (loadSidebarPreference() ?? true),
  );
  // Viewers get the four-panel layout from the spec; editors also see their tools.
  const [editToolsPreference, setEditToolsPreference] = useState(loadEditToolsPreference);
  const [cameraRequest, setCameraRequest] = useState<CameraRequest | null>(null);
  const toastIdRef = useRef(0);
  const schemaRef = useRef(state.schema);
  const documentGenerationRef = useRef(state.documentGeneration);
  const inFlightSaveRef = useRef(false);
  const browserDraft = useBrowserDraft(state, dispatch);
  const offlineSaveMessage = state.persistence.browserDraftAvailable === false
    ? "Local draft — export JSON to keep your work"
    : "Server offline — changes are kept in this browser; export JSON for a file";

  const showToast = useCallback((message: string, tone: ToastTone = "info", detail?: string) => {
    toastIdRef.current += 1;
    setToast({ id: toastIdRef.current, message, tone, detail });
  }, []);

  const diagram = useDiagram(state);
  const [canvasContainerRef, canvasSize] = useElementSize<HTMLDivElement>();
  const getCanvasSize = useCallback(() => {
    const rect = canvasContainerRef.current?.getBoundingClientRect();
    return { width: rect?.width ?? 0, height: rect?.height ?? 0 };
  }, [canvasContainerRef]);
  const moveCamera = useCallback((move: CameraMove) => {
    setCameraRequest((current) => ({ id: (current?.id ?? 0) + 1, move }));
  }, []);

  const reportMissingTables = useCallback((names: string[]) => {
    showToast("링크에 있던 일부 테이블을 찾을 수 없습니다", "warning", names.slice(0, 5).join(", "));
  }, [showToast]);
  const viewUrl = useViewUrl({ state, dispatch, getCanvasSize, moveCamera, onMissingTables: reportMissingTables });
  const [showWelcome, setShowWelcome] = useState(() => !viewUrl.openedFromLink && !isWelcomeDismissed());

  const { serverReachable, hasPersistedProject, dirty } = state.persistence;
  const members = usePresence(
    serverReachable === true && hasPersistedProject ? state.schema.name : null,
    displayName,
    state.isEditor,
  );

  const { entities, relations } = state.schema;
  const { hiddenEntityIds, path } = state.view;
  const { showInferredRelations } = state.ui;

  const pickPathTable = useCallback((entityId: string) => {
    // Always the two tables picked last: the end of the current path, or the
    // selected table, becomes the start of the next one.
    const selectedId = state.selection.type === "entity" || state.selection.type === "column"
      ? state.selection.entityId
      : null;
    const fromId = path?.toId ?? path?.fromId ?? selectedId;
    dispatch({ type: "SET_SELECTION", selection: { type: "none" } });
    if (!fromId || fromId === entityId) {
      dispatch({ type: "SET_VIEW", changes: { path: { fromId: entityId, toId: null } } });
      return;
    }
    const joinPath = findJoinPath({ entities, relations }, fromId, entityId, { showInferredRelations });
    const shown = joinPath?.entityIds ?? new Set([fromId, entityId]);
    dispatch({
      type: "SET_VIEW",
      changes: {
        path: { fromId, toId: entityId },
        hiddenEntityIds: hiddenEntityIds.filter((id) => !shown.has(id)),
      },
    });
    moveCamera({ kind: "fit", entityIds: [...shown] });
  }, [dispatch, entities, hiddenEntityIds, moveCamera, path, relations, showInferredRelations, state.selection]);

  const focusTable = useCallback((entityId: string, columnId: string | undefined, camera: CameraMove) => {
    dispatch({
      type: "SET_VIEW",
      changes: { path: null, hiddenEntityIds: hiddenEntityIds.filter((id) => id !== entityId) },
    });
    dispatch({
      type: "SET_SELECTION",
      selection: columnId ? { type: "column", entityId, columnId } : { type: "entity", entityId },
    });
    moveCamera(camera);
  }, [dispatch, hiddenEntityIds, moveCamera]);

  const waitingForPathEnd = path !== null && path.toId === null;

  /** A click on the canvas: the table is already on screen, so only keep it clear of the drawer. */
  const selectOnCanvas = useCallback((entityId: string, columnId?: string) => {
    if (waitingForPathEnd) pickPathTable(entityId);
    else focusTable(entityId, columnId, { kind: "reveal", entityId });
  }, [focusTable, pickPathTable, waitingForPathEnd]);

  /** From search, the explorer or the drawer: bring the table to the middle. */
  const jumpToTable = useCallback((entityId: string, columnId?: string) => {
    if (waitingForPathEnd) pickPathTable(entityId);
    else focusTable(entityId, columnId, { kind: "entity", entityId });
  }, [focusTable, pickPathTable, waitingForPathEnd]);

  const clearFocus = useCallback(() => {
    if (path) dispatch({ type: "SET_VIEW", changes: { path: null } });
    else dispatch({ type: "SET_SELECTION", selection: { type: "none" } });
  }, [dispatch, path]);

  const changeDomains = useCallback((domains: string[]) => {
    dispatch({ type: "SET_VIEW", changes: { domains, path: null } });
    dispatch({ type: "SET_SELECTION", selection: { type: "none" } });
    const inDomains = entities.filter((entity) => domains.includes(diagram.domains.get(entity.id)?.key ?? ""));
    moveCamera({ kind: "fit", entityIds: domains.length > 0 ? inDomains.map((entity) => entity.id) : undefined });
  }, [diagram.domains, dispatch, entities, moveCamera]);

  const changeHidden = useCallback((entityIds: string[]) => {
    dispatch({ type: "SET_VIEW", changes: { hiddenEntityIds: entityIds } });
    if (state.selection.type === "entity" || state.selection.type === "column") {
      if (entityIds.includes(state.selection.entityId)) {
        dispatch({ type: "SET_SELECTION", selection: { type: "none" } });
      }
    }
  }, [dispatch, state.selection]);

  const resetView = () => {
    dispatch({
      type: "SET_VIEW",
      changes: { domains: [], hiddenEntityIds: [], path: null, detail: "auto", depth: 1 },
    });
    dispatch({ type: "SET_SELECTION", selection: { type: "none" } });
    moveCamera({ kind: "fit" });
  };

  const loadSample = () => {
    const sample = createEcommerceSample();
    const measured = sample.entities.map(recalcEntityDimensions);
    const schema = { ...sample, entities: layoutByDomain(measured, sample.relations) };
    dispatch({ type: "IMPORT_SCHEMA", schema });
    const focus = schema.entities.find((entity) => entity.name === SAMPLE_FOCUS_TABLE);
    if (focus) dispatch({ type: "SET_SELECTION", selection: { type: "entity", entityId: focus.id } });
    moveCamera({ kind: "fit" });
  };

  const copyWithToast = async (text: string, message: string, detail?: string) => {
    if (await copyText(text)) showToast(message, "success", detail);
    else showToast("클립보드에 복사하지 못했습니다", "danger", "브라우저의 클립보드 권한을 확인하세요.");
  };

  const shareView = () => void copyWithToast(
    viewUrl.getShareUrl(),
    "현재 포커스 화면 링크가 복사되었습니다",
    !hasPersistedProject
      ? "아직 서버에 저장하지 않은 초안이라 다른 사람은 이 링크로 열 수 없습니다."
      : dirty
        ? "저장하지 않은 변경 내용은 링크를 받은 사람에게 보이지 않습니다."
        : undefined,
  );

  const copySelect = (entity: Entity) =>
    void copyWithToast(generateSelectTemplate(entity), `${entity.name} SELECT 쿼리가 복사되었습니다`);

  const toggleSidebar = () => {
    saveSidebarPreference(!sidebarOpen);
    setSidebarOpen(!sidebarOpen);
  };
  const toolsOpen = editToolsPreference ?? state.isEditor;
  const toggleTools = () => {
    saveEditToolsPreference(!toolsOpen);
    setEditToolsPreference(!toolsOpen);
  };

  const handleSave = useCallback(async () => {
    if (!state.isEditor) {
      showToast("Unlock for editing to save", "info");
      return;
    }
    if (state.persistence.serverReachable !== true) {
      showToast(offlineSaveMessage, "info");
      return;
    }
    if (!state.persistence.hasPersistedProject) {
      showToast("New drafts require Save As", "info");
      return;
    }
    if (inFlightSaveRef.current) return;
    inFlightSaveRef.current = true;
    const snapshot = schemaRef.current;
    const docGen = documentGenerationRef.current;
    dispatch({ type: "SET_SAVE_STATE", saveState: "saving", documentGeneration: docGen });
    try {
      await saveProject(snapshot);
      const unchanged = schemaRef.current === snapshot;
      dispatch({ type: "MARK_SAVED", savedSchema: snapshot, documentGeneration: docGen });
      if (documentGenerationRef.current === docGen && unchanged) {
        showToast("Saved", "success");
      }
    } catch (err) {
      dispatch({ type: "SET_SAVE_STATE", saveState: "error", documentGeneration: docGen });
      if (documentGenerationRef.current === docGen) {
        if (err instanceof StorageAuthError) {
          showToast("Editor permission expired — unlock again", "info");
        } else if (err instanceof StorageConflictError) {
          showToast("Save conflict — reload the project before saving again", "info");
        } else {
          showToast("Save failed", "info");
        }
      }
    } finally {
      inFlightSaveRef.current = false;
    }
  }, [
    dispatch,
    showToast,
    state.isEditor,
    offlineSaveMessage,
    state.persistence.hasPersistedProject,
    state.persistence.serverReachable,
  ]);

  const handleSaveAs = useCallback(async (name: string) => {
    if (!state.isEditor) {
      showToast("Unlock for editing to save", "info");
      return;
    }
    if (state.persistence.serverReachable !== true) {
      showToast(offlineSaveMessage, "info");
      return;
    }
    if (inFlightSaveRef.current) return;
    inFlightSaveRef.current = true;
    const snapshot = schemaRef.current;
    const docGen = documentGenerationRef.current;
    dispatch({ type: "SET_SAVE_STATE", saveState: "saving", documentGeneration: docGen });
    try {
      await saveProject({ ...snapshot, name }, { createOnly: true });
      const unchanged = schemaRef.current === snapshot;
      dispatch({ type: "MARK_SAVED", savedSchema: snapshot, name, documentGeneration: docGen });
      if (documentGenerationRef.current === docGen) {
        if (unchanged) {
          showToast(`Saved as "${name}"`, "success");
        } else {
          showToast(`Saved copy "${name}" — newer changes remain unsaved`, "info");
        }
        setShowSaveAsDialog(false);
        setSaveAsName(name);
      }
    } catch (err) {
      dispatch({ type: "SET_SAVE_STATE", saveState: "error", documentGeneration: docGen });
      if (documentGenerationRef.current === docGen) {
        if (err instanceof StorageAuthError) {
          showToast("Editor permission expired — unlock again", "info");
        } else if (err instanceof StorageConflictError) {
          showToast(`A project named "${name}" already exists`, "danger");
        } else {
          showToast("Save failed", "info");
        }
      }
    } finally {
      inFlightSaveRef.current = false;
    }
  }, [dispatch, offlineSaveMessage, showToast, state.isEditor, state.persistence.serverReachable]);

  const openSaveAsDialog = useCallback(() => {
    setSaveAsName(state.schema.name);
    setShowSaveAsDialog(true);
  }, [state.schema.name]);

  const dismissWelcome = useCallback(() => {
    persistWelcomeDismissed();
    setShowWelcome(false);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const durationMs = toast.tone === "danger" || toast.detail ? 5000 : 2600;
    const timer = window.setTimeout(() => setToast(null), durationMs);
    return () => window.clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    const { cancel } = bootstrapSession({
      getSessionInfo,
      getSessionGeneration,
      dispatch,
    });
    return cancel;
  }, [dispatch]);

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      const editable = isEditableTarget(event.target);

      const hasBlockingOverlay =
        state.ui.showDDLModal ||
        state.ui.showProjectList ||
        state.ui.showAIModal ||
        state.ui.showAISettingsModal ||
        showSaveAsDialog ||
        showShortcuts ||
        showEntityNavigator ||
        showInvite ||
        showWelcome ||
        // Dialogs that keep their own state, such as unlock and delete confirmation.
        document.querySelector("[aria-modal='true']") !== null;

      // Search is the way around the app, so it also works while typing in a field.
      if (!hasBlockingOverlay && entities.length > 0 && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setShowEntityNavigator(true);
        return;
      }

      if (!editable && !hasBlockingOverlay && event.key === "?") {
        event.preventDefault();
        setShowShortcuts((current) => !current);
        return;
      }

      if (editable || hasBlockingOverlay) return;
      if (event.key === "Escape" && !event.defaultPrevented) {
        clearFocus();
        return;
      }
      if (!(event.ctrlKey || event.metaKey)) return;

      const key = event.key.toLowerCase();
      if (key === "s") {
        event.preventDefault();
        if (event.shiftKey) {
          openSaveAsDialog();
        } else {
          handleSave();
        }
      } else if (key === "z") {
        if (!state.isEditor) return;
        event.preventDefault();
        dispatch(event.shiftKey ? { type: "REDO" } : { type: "UNDO" });
      } else if (key === "o") {
        event.preventDefault();
        if (state.persistence.serverReachable === true) {
          dispatch({ type: "TOGGLE_PROJECT_LIST" });
        } else {
          showToast("Saved projects are unavailable while the server is offline", "info");
        }
      }
    };

    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [
    clearFocus,
    dispatch,
    entities.length,
    handleSave,
    openSaveAsDialog,
    showToast,
    showSaveAsDialog,
    showEntityNavigator,
    showInvite,
    showShortcuts,
    showWelcome,
    state.isEditor,
    state.persistence.serverReachable,
    state.ui.showAIModal,
    state.ui.showAISettingsModal,
    state.ui.showDDLModal,
    state.ui.showProjectList,
  ]);

  useEffect(() => {
    schemaRef.current = state.schema;
    documentGenerationRef.current = state.documentGeneration;
  }, [state.schema, state.documentGeneration]);

  useEffect(() => {
    if (
      !state.isEditor
      || state.persistence.serverReachable !== true
      || !state.persistence.hasPersistedProject
      || !state.persistence.dirty
    ) return;
    const timer = window.setInterval(() => {
      if (inFlightSaveRef.current) return;
      inFlightSaveRef.current = true;
      const snapshot = schemaRef.current;
      const docGen = documentGenerationRef.current;
      dispatch({ type: "SET_SAVE_STATE", saveState: "saving", documentGeneration: docGen });
      saveProject(snapshot)
        .then(
          () => {
            const unchanged = schemaRef.current === snapshot;
            dispatch({ type: "MARK_SAVED", savedSchema: snapshot, documentGeneration: docGen });
            if (documentGenerationRef.current === docGen && unchanged) {
              showToast("Auto-saved", "info");
            }
          },
          (err) => {
            dispatch({ type: "SET_SAVE_STATE", saveState: "error", documentGeneration: docGen });
            if (documentGenerationRef.current === docGen && err instanceof StorageConflictError) {
              showToast("Save conflict — reload the project before saving again", "info");
            }
            // Other failures stay silent — auth-fail event handles re-lock.
          },
        )
        .finally(() => {
          inFlightSaveRef.current = false;
        });
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [
    dispatch,
    showToast,
    state.isEditor,
    state.persistence.dirty,
    state.persistence.hasPersistedProject,
    state.persistence.serverReachable,
  ]);

  useEffect(() => {
    const handler = (event: Event) => {
      handleAuthFailEvent(event, dispatch, showToast);
    };
    window.addEventListener("erd-auth-fail", handler);
    return () => window.removeEventListener("erd-auth-fail", handler);
  }, [dispatch, showToast]);

  const savedThemeRef = useRef(state.theme);
  useLayoutEffect(() => {
    document.documentElement.setAttribute("data-theme", state.theme);
    if (savedThemeRef.current === state.theme) return;
    savedThemeRef.current = state.theme;
    saveThemePreference(state.theme);
  }, [state.theme]);

  const selectedEntityId = state.selection.type === "entity" || state.selection.type === "column"
    ? state.selection.entityId
    : null;

  return (
    <div className="app">
      <AppHeader
        diagram={diagram}
        members={members}
        displayName={displayName}
        sidebarOpen={sidebarOpen}
        toolsOpen={toolsOpen}
        unlockRequest={unlockRequest}
        onToggleSidebar={toggleSidebar}
        onToggleTools={toggleTools}
        onOpenNavigator={() => setShowEntityNavigator(true)}
        onShare={shareView}
        onInvite={() => setShowInvite(true)}
        onNotify={showToast}
      />
      {toolsOpen && (
        <section aria-label="Editing tools">
          <Toolbar
            onSave={handleSave}
            onSaveAs={openSaveAsDialog}
            onOpenNavigator={() => setShowEntityNavigator(true)}
            onAutoLayout={() => {
              dispatch({ type: "AUTO_LAYOUT" });
              moveCamera({ kind: "fit" });
            }}
            onNotify={showToast}
          />
        </section>
      )}
      {viewUrl.notice && (
        <LinkNotice
          {...viewUrl.notice}
          onUnlock={() => setUnlockRequest((current) => current + 1)}
          onRetry={viewUrl.retryLink}
          onDismiss={viewUrl.dismissLink}
        />
      )}
      {browserDraft.offer.status === "offer" && (
        <DraftRestoreBanner
          draft={browserDraft.offer.draft}
          onRestore={browserDraft.restore}
          onDiscard={browserDraft.discard}
        />
      )}
      <div className="main-area">
        {sidebarOpen && (
          <ExplorerSidebar
            groups={diagram.domainGroups}
            hiddenEntityIds={diagram.hiddenEntityIds}
            activeDomains={state.view.domains}
            selectedEntityId={selectedEntityId}
            theme={state.theme}
            onChangeDomains={changeDomains}
            onChangeHidden={changeHidden}
            onSelectTable={jumpToTable}
          />
        )}
        <main className="canvas-container" ref={canvasContainerRef}>
          <CanvasView
            diagram={diagram}
            cameraRequest={cameraRequest}
            onSelectTable={selectOnCanvas}
            onPickPathTable={pickPathTable}
            onLoadSample={loadSample}
          />
          {entities.length > 0 && (
            <>
              <div className="canvas-top">
                <CanvasControls
                  mode={state.view.detail}
                  level={diagram.level}
                  notation={state.view.notation}
                  canArrange={state.isEditor && entities.length > 1}
                  onArrange={() => {
                    dispatch({ type: "AUTO_LAYOUT" });
                    moveCamera({ kind: "fit" });
                  }}
                  onReset={resetView}
                  onChangeMode={(detail) => dispatch({ type: "SET_VIEW", changes: { detail } })}
                  onChangeNotation={(notation) => dispatch({ type: "SET_VIEW", changes: { notation } })}
                />
                {path && (
                  <PathBanner
                    schema={state.schema}
                    path={path}
                    joinPath={diagram.joinPath}
                    onSelectTable={jumpToTable}
                    onClose={() => dispatch({ type: "SET_VIEW", changes: { path: null } })}
                  />
                )}
              </div>
              <Minimap
                diagram={diagram}
                viewport={state.viewport}
                theme={state.theme}
                canvasSize={canvasSize}
                onMoveTo={(x, y) => moveCamera({ kind: "point", x, y, zoom: state.viewport.zoom })}
                onZoom={(zoom) => moveCamera({ kind: "zoom", zoom })}
              />
            </>
          )}
        </main>
        <TableDrawer
          diagram={diagram}
          onSelectTable={jumpToTable}
          onStartPath={(entityId) => {
            dispatch({ type: "SET_SELECTION", selection: { type: "none" } });
            dispatch({ type: "SET_VIEW", changes: { path: { fromId: entityId, toId: null } } });
          }}
          onShare={shareView}
          onCopySelect={copySelect}
          onClose={clearFocus}
        />
      </div>
      <StatusBar />

      <DDLImportModal onImported={() => moveCamera({ kind: "fit" })} />
      <ProjectListModal />
      <AIInferModal />
      <AISettingsModal />
      <SaveAsDialog
        open={showSaveAsDialog}
        name={saveAsName}
        onNameChange={setSaveAsName}
        onCancel={() => setShowSaveAsDialog(false)}
        onSave={handleSaveAs}
      />
      <ShortcutsPanel open={showShortcuts} onClose={() => setShowShortcuts(false)} />
      {showEntityNavigator && (
        <EntityNavigator
          open
          entities={state.schema.entities}
          onClose={() => setShowEntityNavigator(false)}
          onSelect={jumpToTable}
        />
      )}
      {showInvite && (
        <InviteDialog
          link={hasPersistedProject
            ? `${window.location.origin}${window.location.pathname}?${serializeSharedView({ project: state.schema.name })}`
            : null}
          displayName={displayName}
          onCopy={(link) => void copyWithToast(link, "초대 링크가 복사되었습니다")}
          onSaveDisplayName={(name) => {
            saveDisplayName(name);
            setDisplayName(name);
          }}
          onClose={() => setShowInvite(false)}
        />
      )}
      {showWelcome && <WelcomeOverlay onClose={dismissWelcome} />}
      {toast && (
        <Toast
          key={toast.id}
          tone={toast.tone}
          message={toast.message}
          detail={toast.detail}
          onDismiss={() => setToast(null)}
        />
      )}
    </div>
  );
}

export default function App() {
  return <AppInner />;
}
