import { useAppState } from "../state/hooks";

export function StatusBar() {
  const state = useAppState();
  const persistenceLabel = state.isSample
    ? "Sample — nothing to save yet"
    : state.persistence.serverReachable === null
    ? "Checking server…"
    : state.persistence.serverReachable === false
      ? state.persistence.browserDraftAvailable === false
        ? "Local draft — Export JSON to keep"
        : "Local draft — kept in this browser"
      : state.persistence.saveState === "saving"
        ? "Saving…"
        : state.persistence.saveState === "error"
          ? "Save failed"
          : state.persistence.dirty
            ? state.persistence.hasPersistedProject ? "Unsaved changes" : "New draft — Save As required"
            : state.persistence.hasPersistedProject ? "Saved" : "New draft — Save As required";

  const { sourceEntityId, sourceColumnId } = state.addRelationState ?? {};
  const source = state.schema.entities.find((entity) => entity.id === sourceEntityId);
  const sourceColumn = source?.columns.find((column) => column.id === sourceColumnId);

  return (
    <div className="statusbar" role="status" aria-live="polite">
      <span>Entities: {state.schema.entities.length}</span>
      <span>Relations: {state.schema.relations.length}</span>
      <span>Zoom: {Math.round(state.viewport.zoom * 100)}%</span>
      <span
        className={`statusbar-persistence statusbar-persistence-${state.persistence.serverReachable === false ? "local" : state.persistence.saveState}`}
      >
        {persistenceLabel}
      </span>
      {state.mode === "addRelation" && (
        <span className="statusbar-mode">
          Mode: Add Relation (
          {source && sourceColumn
            ? `from ${source.name}.${sourceColumn.name}, now click target column`
            : "click source column, then target column"}
          )
        </span>
      )}
    </div>
  );
}
