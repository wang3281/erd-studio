import { useState, useRef, useEffect, useCallback, type ButtonHTMLAttributes, type ReactNode } from "react";
import { useAppState, useAppDispatch } from "../state/hooks";
import { createEntity } from "../core/model/factory";
import { isGuess } from "../core/model/graph";
import { findEmptyPosition } from "../core/layout/index";
import { saveProject, exportToJSON, getSizeProblem, importFromJSONFile } from "../core/storage/index";
import { generateDDL, type SQLDialect } from "../core/generator/ddl";
import { generateMermaid } from "../core/generator/mermaid";
import { generateDBML } from "../core/generator/dbml";
import { exportToImage } from "../core/export/image";
import { inferRelationsWithAI } from "../core/ai/client";
import { loadAIConfig, getDefaultAIConfig } from "../core/ai/config";
import { logoutSession, startOAuthLogin } from "../core/auth/index";
import { Icon } from "./Icon";
import { Tooltip } from "./Tooltip";
import type { ToastTone } from "./Toast";
import type { Cardinality } from "../core/model/types";

interface ToolbarProps {
  onSave?: () => void | Promise<void>;
  onSaveAs?: () => void;
  onOpenNavigator?: () => void;
  onAutoLayout?: () => void;
  onEntityAdded?: (entityId: string) => void;
  /** After a JSON file has replaced the diagram. */
  onImported?: () => void;
  onNotify?: (message: string, tone?: ToastTone) => void;
}

function ToolbarIcon({ children }: { children: ReactNode }) {
  return <span className="toolbar-icon" aria-hidden="true">{children}</span>;
}

interface ToolbarButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  icon?: string;
  label: string;
  tooltip: string;
  shortcut?: string;
  active?: boolean;
  /** Turns the icon into a spinner. */
  busy?: boolean;
}

function ToolbarButton({
  icon,
  label,
  tooltip,
  shortcut,
  active,
  busy,
  className,
  ...buttonProps
}: ToolbarButtonProps) {
  const classes = [className, icon ? "toolbar-button-icon" : "", active ? "active" : ""].filter(Boolean).join(" ");

  return (
    <Tooltip label={tooltip} shortcut={shortcut}>
      <button {...buttonProps} className={classes} aria-label={label} aria-pressed={active === undefined ? undefined : active} aria-busy={busy}>
        {icon ? (
          <ToolbarIcon>
            {busy ? <span className="ai-spinner" /> : <Icon name={icon} />}
          </ToolbarIcon>
        ) : null}
        <span>{label}</span>
      </button>
    </Tooltip>
  );
}

export function Toolbar({
  onSave,
  onSaveAs,
  onOpenNavigator,
  onAutoLayout,
  onEntityAdded,
  onImported,
  onNotify,
}: ToolbarProps) {
  const state = useAppState();
  const dispatch = useAppDispatch();
  const canEdit = state.isEditor;
  const lockTooltip = canEdit ? undefined : "Unlock for editing first";
  const serverAvailable = state.persistence.serverReachable === true;
  const serverTooltip = state.persistence.serverReachable === null
    ? "Checking saved-project server"
    : "Unavailable offline — export JSON to keep this draft";
  const [showExportMenu, setShowExportMenu] = useState(false);
  const [creatingImage, setCreatingImage] = useState(false);
  const [exportMenuPosition, setExportMenuPosition] = useState({ top: 0, left: 0 });
  const exportRef = useRef<HTMLDivElement>(null);

  const closeExportMenuAndRestoreFocus = useCallback(() => {
    setShowExportMenu(false);
    window.requestAnimationFrame(() => {
      exportRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
    });
  }, []);

  useEffect(() => {
    if (!showExportMenu) return;
    const updatePosition = () => {
      const rect = exportRef.current?.getBoundingClientRect();
      if (!rect) return;
      const toolbarBottom = exportRef.current?.closest(".toolbar")?.getBoundingClientRect().bottom ?? rect.bottom;
      setExportMenuPosition({
        top: Math.max(rect.bottom, toolbarBottom) + 8,
        left: Math.max(8, Math.min(rect.right - 168, window.innerWidth - 176)),
      });
    };
    updatePosition();
    const frame = window.requestAnimationFrame(() => {
      exportRef.current?.querySelector<HTMLButtonElement>("[role='menuitem']")?.focus();
    });
    const handlePointerDown = (event: PointerEvent) => {
      if (exportRef.current && !exportRef.current.contains(event.target as Node)) {
        setShowExportMenu(false);
      }
    };
    const toolbar = exportRef.current?.closest(".toolbar");
    document.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("resize", updatePosition);
    toolbar?.addEventListener("scroll", updatePosition);
    return () => {
      window.cancelAnimationFrame(frame);
      document.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("resize", updatePosition);
      toolbar?.removeEventListener("scroll", updatePosition);
    };
  }, [showExportMenu]);

  const handleExportMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!showExportMenu) return;
    const items = Array.from(exportRef.current?.querySelectorAll<HTMLButtonElement>("[role='menuitem']") ?? []);
    if (event.key === "Escape") {
      event.preventDefault();
      closeExportMenuAndRestoreFocus();
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key) || items.length === 0) return;
    event.preventDefault();
    const currentIndex = items.indexOf(document.activeElement as HTMLButtonElement);
    const nextIndex = event.key === "Home" ? 0
      : event.key === "End" ? items.length - 1
        : event.key === "ArrowDown" ? (currentIndex < 0 ? 0 : (currentIndex + 1) % items.length)
          : (currentIndex < 0 ? items.length - 1 : (currentIndex - 1 + items.length) % items.length);
    items[nextIndex].focus();
  };

  const handleAddEntity = () => {
    const entity = createEntity({
      name: `table_${state.schema.entities.length + 1}`,
    });
    const { entities, relations } = state.schema;
    const problem = getSizeProblem({ entities: [...entities, entity], relations });
    if (problem) {
      onNotify?.(problem, "warning");
      return;
    }
    entity.position = findEmptyPosition(entities, entity);
    dispatch({ type: "ADD_ENTITY", entity });
    dispatch({ type: "SET_SELECTION", selection: { type: "entity", entityId: entity.id } });
    onEntityAdded?.(entity.id);
  };

  const handleSave = () => {
    if (onSave) {
      void onSave();
      return;
    }
    void saveProject(state.schema).catch(() => { /* parent handles UX */ });
  };

  const handleSaveAs = () => {
    onSaveAs?.();
  };

  const handleExportJSON = () => {
    const json = exportToJSON(state.schema);
    const blob = new Blob([json], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${state.schema.name || "erd"}.json`;
    anchor.click();
    URL.revokeObjectURL(url);
    closeExportMenuAndRestoreFocus();
  };

  const handleExportDDL = (dialect: SQLDialect) => {
    let omitted = 0;
    const ddl = generateDDL(state.schema, { dialect, onDefaultOmitted: () => { omitted++; } });
    const blob = new Blob([ddl], { type: "text/sql" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${state.schema.name || "erd"}.sql`;
    anchor.click();
    URL.revokeObjectURL(url);
    closeExportMenuAndRestoreFocus();
    if (omitted > 0) {
      onNotify?.(
        `The SQL file leaves out ${omitted} default ${omitted === 1 ? "value" : "values"} that ${dialect === "mysql" ? "MySQL" : "PostgreSQL"} may refuse. The project keeps ${omitted === 1 ? "it" : "them"}.`,
        "warning",
      );
    }
  };

  const handleExportMermaid = () => {
    const mermaid = generateMermaid(state.schema);
    const blob = new Blob([mermaid], { type: "text/vnd.mermaid" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${state.schema.name || "erd"}.mmd`;
    anchor.click();
    URL.revokeObjectURL(url);
    closeExportMenuAndRestoreFocus();
  };

  const handleExportDBML = () => {
    const dbml = generateDBML(state.schema);
    const blob = new Blob([dbml], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${state.schema.name || "erd"}.dbml`;
    anchor.click();
    URL.revokeObjectURL(url);
    closeExportMenuAndRestoreFocus();
  };

  const handleExportPNG = async () => {
    if (creatingImage) return;
    // The page stays usable while the image is created, so the focus cannot wait for it.
    closeExportMenuAndRestoreFocus();
    if (state.schema.entities.length === 0) {
      onNotify?.("The diagram is empty, so there is no image to export", "warning");
      return;
    }
    setCreatingImage(true);
    const schema = state.ui.showInferredRelations
      ? state.schema
      : { ...state.schema, relations: state.schema.relations.filter((relation) => !isGuess(relation)) };
    const blob = await exportToImage(schema, state.theme, state.view.notation).catch(() => null);
    setCreatingImage(false);
    if (!blob) {
      onNotify?.("Failed to create the PNG image", "danger");
      return;
    }
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${state.schema.name || "erd"}.png`;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  const handleImport = () => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".json";
    const reportImportError = (message: string) => {
      if (onNotify) {
        onNotify(message, "danger");
      } else {
        alert(message);
      }
    };
    input.onchange = async () => {
      try {
        const file = input.files?.[0];
        if (!file) return;
        const result = await importFromJSONFile(file);
        if (result.error) {
          reportImportError(`Import error: ${result.error}`);
          return;
        }
        dispatch({ type: "IMPORT_SCHEMA", schema: result.schema });
        onImported?.();
      } catch {
        reportImportError("Import error: Failed to import file");
      } finally {
        input.value = "";
      }
    };
    input.click();
  };

  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (state.aiInference.status === "idle" && abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
  }, [state.aiInference.status]);

  const handleAIInfer = useCallback(async () => {
    if (!state.canUseAI) {
      if (state.authUserEmail) return;
      startOAuthLogin("github");
      return;
    }
    const config = loadAIConfig() ?? getDefaultAIConfig();
    if (!config.apiUrl) {
      dispatch({ type: "TOGGLE_AI_SETTINGS_MODAL" });
      return;
    }

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    dispatch({ type: "TOGGLE_AI_MODAL" });
    dispatch({ type: "SET_AI_INFERENCE_STATE", state: { status: "loading" } });

    try {
      const result = await inferRelationsWithAI(
        config,
        state.schema.entities,
        state.schema.relations.filter((relation) => !isGuess(relation)), // AI does not suggest what it is told about
        controller.signal,
      );
      if (!controller.signal.aborted) {
        dispatch({ type: "SET_AI_INFERENCE_STATE", state: { status: "success", result } });
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      dispatch({
        type: "SET_AI_INFERENCE_STATE",
        state: { status: "error", message: error instanceof Error ? error.message : String(error) },
      });
    }
  }, [dispatch, state.authUserEmail, state.canUseAI, state.schema.entities, state.schema.relations]);

  const handleSignOut = useCallback(async () => {
    if (!await logoutSession()) {
      const message = "Failed to sign out. Please try again.";
      if (onNotify) {
        onNotify(message, "danger");
      } else {
        alert(message);
      }
      return;
    }
    dispatch({
      type: "SET_AI_ACCESS",
      canUseAI: false,
      hasOAuthAIAccess: false,
      authUserEmail: null,
      aiAccessStatus: null,
    });
    dispatch({ type: "SET_AUTH", isEditor: false, isAdmin: false });
  }, [dispatch, onNotify]);

  const activeCardinality = state.mode === "addRelation" ? state.addRelationState?.cardinality : null;

  const handleRelation = (cardinality: Cardinality) => {
    if (activeCardinality === cardinality) {
      dispatch({ type: "SET_MODE", mode: "select" });
    } else {
      dispatch({ type: "SET_MODE", mode: "addRelation" });
      dispatch({ type: "SET_ADD_RELATION_STATE", state: { cardinality } });
    }
  };

  return (
    <div className="toolbar" role="toolbar" aria-label="ERD actions">
      <ToolbarButton
        icon="import"
        label="DDL Import"
        tooltip={lockTooltip ?? "Paste SQL CREATE TABLE statements"}
        onClick={() => dispatch({ type: "TOGGLE_DDL_MODAL" })}
        disabled={!canEdit}
      />
      <ToolbarButton
        icon="undo"
        label="Undo"
        tooltip={lockTooltip ?? "Undo the last canvas change"}
        shortcut="Cmd/Ctrl + Z"
        onClick={() => dispatch({ type: "UNDO" })}
        disabled={!canEdit || state.history.length === 0}
      />
      <ToolbarButton
        icon="redo"
        label="Redo"
        tooltip={lockTooltip ?? "Redo the last undone change"}
        shortcut="Cmd/Ctrl + Shift + Z"
        onClick={() => dispatch({ type: "REDO" })}
        disabled={!canEdit || state.future.length === 0}
      />
      <ToolbarButton
        icon="entity"
        label="Add Entity"
        tooltip={lockTooltip ?? "Create a new table on the canvas"}
        onClick={handleAddEntity}
        disabled={!canEdit}
      />
      <ToolbarButton
        icon="layout"
        label="Auto Layout"
        tooltip={lockTooltip ?? "Reflow entities into a clean layout"}
        onClick={onAutoLayout}
        disabled={!canEdit || state.schema.entities.length < 2}
      />
      <ToolbarButton
        icon="search"
        label="Find"
        tooltip="Find a table or column and center it"
        shortcut="Cmd/Ctrl + K"
        onClick={onOpenNavigator}
        disabled={state.schema.entities.length === 0}
      />
      <span className="toolbar-divider" />
      {(["1:1", "1:N", "N:1", "N:M"] as const).map((cardinality) => (
        <ToolbarButton
          key={cardinality}
          label={cardinality}
          tooltip={lockTooltip ?? `Start ${cardinality} relation mode`}
          active={activeCardinality === cardinality}
          onClick={() => handleRelation(cardinality)}
          disabled={!canEdit}
        />
      ))}
      <div className="toolbar-spacer" />
      <ToolbarButton
        icon="open"
        label="Open"
        tooltip={serverAvailable ? "Browse saved projects" : serverTooltip}
        shortcut="Cmd/Ctrl + O"
        onClick={() => dispatch({ type: "TOGGLE_PROJECT_LIST" })}
        disabled={!serverAvailable}
      />
      <ToolbarButton
        icon="save"
        label="Save"
        tooltip={
          !serverAvailable
            ? serverTooltip
            : !state.persistence.hasPersistedProject
              ? "New drafts require Save As"
              : lockTooltip ?? "Save the current project"
        }
        shortcut="Cmd/Ctrl + S"
        onClick={handleSave}
        disabled={!canEdit || !serverAvailable || !state.persistence.hasPersistedProject}
      />
      <ToolbarButton
        icon="save"
        label="Save As"
        tooltip={!serverAvailable ? serverTooltip : lockTooltip ?? "Save a new copy with another name"}
        shortcut="Cmd/Ctrl + Shift + S"
        onClick={handleSaveAs}
        disabled={!canEdit || !serverAvailable}
      />
      <div className="export-wrapper" ref={exportRef} onKeyDown={handleExportMenuKeyDown}>
        <ToolbarButton
          icon="export"
          label="Export"
          tooltip={creatingImage ? "Creating the PNG image…" : "Download the current diagram"}
          busy={creatingImage}
          onClick={() => setShowExportMenu((open) => !open)}
          aria-expanded={showExportMenu}
          aria-haspopup="menu"
        />
        {showExportMenu && (
          <div className="export-menu" role="menu" aria-label="Export options" style={exportMenuPosition}>
            <button onClick={() => void handleExportPNG()} role="menuitem" aria-disabled={creatingImage}>
              {creatingImage ? "Creating PNG…" : "PNG (.png)"}
            </button>
            <button onClick={handleExportJSON} role="menuitem">JSON (.json)</button>
            <button onClick={() => handleExportDDL("postgresql")} role="menuitem">DDL - PostgreSQL (.sql)</button>
            <button onClick={() => handleExportDDL("mysql")} role="menuitem">DDL - MySQL (.sql)</button>
            <button onClick={handleExportMermaid} role="menuitem">Mermaid (.mmd)</button>
            <button onClick={handleExportDBML} role="menuitem">DBML (.dbml)</button>
          </div>
        )}
      </div>
      <ToolbarButton
        icon="import"
        label="Import"
        tooltip={lockTooltip ?? "Load a schema from JSON"}
        onClick={handleImport}
        disabled={!canEdit}
      />
      <span className="toolbar-divider" />
      <ToolbarButton
        icon="layout"
        label="Inferred"
        tooltip="Toggle inferred relations"
        active={state.ui.showInferredRelations}
        onClick={() => dispatch({ type: "TOGGLE_INFERRED_RELATIONS" })}
      />
      <ToolbarButton
        icon="spark"
        label="AI Infer"
        tooltip={
          state.canUseAI
            ? state.authUserEmail
              ? `Ask AI to suggest new relations (${state.authUserEmail})`
              : "Ask AI to suggest new relations"
            : state.aiAccessStatus
              ? "AI access is not enabled for this account"
              : "Sign in with GitHub to use AI"
        }
        onClick={handleAIInfer}
        disabled={state.schema.entities.length < 2 || Boolean(state.authUserEmail && !state.canUseAI)}
      />
      {state.authUserEmail ? (
        <ToolbarButton
          label="Sign Out"
          tooltip={`Sign out ${state.authUserEmail}`}
          onClick={() => void handleSignOut()}
        />
      ) : null}
    </div>
  );
}
