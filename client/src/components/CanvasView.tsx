import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useAppState, useAppDispatch } from "../state/hooks";
import { render, type Bounds, type RenderView } from "../canvas/renderer";
import { hitTest, type HitTarget } from "../canvas/hitTest";
import { attachNonPassiveWheelListener, getWheelZoomFactor, shouldRecordDragMove } from "../canvas/events";
import { clampZoom, type Viewport } from "../canvas/viewport";
import { createRelation, createEntity } from "../core/model/factory";
import { getColors } from "../canvas/constants";
import { findEmptyPosition } from "../core/layout/index";
import { resolveCameraMove, type CameraMove } from "../diagram/camera";
import type { Diagram } from "../diagram/useDiagram";
import { ConfirmDialog } from "./ConfirmDialog";
import { FlowOverlay } from "./FlowOverlay";
import { SchemaOutline } from "./SchemaOutline";

/** Pointer travel, in pixels, that turns a click into a drag. */
const DRAG_THRESHOLD = 3;

export interface CameraRequest {
  id: number;
  move: CameraMove;
}

interface CanvasViewProps {
  diagram: Diagram;
  cameraRequest: CameraRequest | null;
  onSelectTable: (entityId: string, columnId?: string) => void;
  onPickPathTable: (entityId: string) => void;
  onLoadSample: () => void;
}

interface Drag {
  pointerId: number;
  hit: HitTarget;
  /** The table being moved, or null when the canvas is being panned. */
  entityId: string | null;
  shiftKey: boolean;
  startX: number;
  startY: number;
  origX: number;
  origY: number;
  moved: boolean;
  historyRecorded: boolean;
  historyStartDepth: number;
}

export function CanvasView({ diagram, cameraRequest, onSelectTable, onPickPathTable, onLoadSample }: CanvasViewProps) {
  const state = useAppState();
  const dispatch = useAppDispatch();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [pendingDelete, setPendingDelete] = useState<
    { type: "entity"; id: string; name: string } | { type: "relation"; id: string } | null
  >(null);
  const [hovered, setHovered] = useState<HitTarget>({ type: "canvas" });
  const dragRef = useRef<Drag | null>(null);
  const handledRequestRef = useRef(0);
  // Several wheel or pointer events can arrive before React renders again, so
  // each one continues from the viewport the previous one asked for.
  const viewportRef = useRef(state.viewport);
  useLayoutEffect(() => {
    viewportRef.current = state.viewport;
  }, [state.viewport]);

  const setViewport = useCallback((viewport: Viewport) => {
    viewportRef.current = viewport;
    dispatch({ type: "SET_VIEWPORT", viewport });
  }, [dispatch]);

  const colors = useMemo(() => getColors(state.theme), [state.theme]);
  // 화면에 그리는 투영(display)과 라우트를 render와 hitTest가 공유한다 → 보이는 선과 클릭 판정이 일치한다.
  const { display, routes, level, emphasis, focusIds, domains, domainBoxes } = diagram;
  const { showInferredRelations } = state.ui;
  const hoveredRelationId = hovered.type === "relation" ? hovered.relationId : undefined;

  const renderView = useMemo<RenderView>(
    () => ({
      level,
      notation: state.view.notation,
      emphasis,
      focusIds,
      domains,
      domainBoxes,
      theme: state.theme,
    }),
    [level, state.view.notation, emphasis, focusIds, domains, domainBoxes, state.theme],
  );

  // 최신 그리기 로직을 ref로 보관해 ResizeObserver와 폰트 로드 이벤트가 항상 최신 상태로 그리게 한다
  const badgesRef = useRef<readonly Bounds[]>([]);
  const drawRef = useRef<() => void>(() => {});

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;

    const draw = () => {
      const dpr = window.devicePixelRatio || 1;
      const rect = canvas.getBoundingClientRect();
      canvas.width = rect.width * dpr;
      canvas.height = rect.height * dpr;
      ctx.scale(dpr, dpr);
      badgesRef.current = render(
        ctx, display, state.viewport, state.selection, rect.width, rect.height,
        colors, showInferredRelations, hoveredRelationId, routes, renderView,
      );
    };
    drawRef.current = draw;
    draw();
  }, [display, state.viewport, state.selection, colors, showInferredRelations, hoveredRelationId, routes, renderView]);

  // resize observer — 마운트 시 1회만 등록, 콜백은 ref로 최신 draw를 호출
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const observer = new ResizeObserver(() => drawRef.current());
    observer.observe(canvas);
    return () => observer.disconnect();
  }, []);

  // Web fonts arrive after the first paint, in pieces for Korean. Card widths
  // were measured with a fallback font until then.
  useEffect(() => {
    const fonts = document.fonts;
    if (!fonts?.addEventListener) return;
    const onLoaded = () => {
      dispatch({ type: "REMEASURE" });
      drawRef.current();
    };
    fonts.addEventListener("loadingdone", onLoaded);
    return () => fonts.removeEventListener("loadingdone", onLoaded);
  }, [dispatch]);

  // Runs after layout, so the canvas already has its size with the drawer open.
  useLayoutEffect(() => {
    if (!cameraRequest || cameraRequest.id === handledRequestRef.current) return;
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0) return;
    handledRequestRef.current = cameraRequest.id;
    const next = resolveCameraMove(cameraRequest.move, {
      schema: state.schema,
      hiddenEntityIds: diagram.hiddenEntityIds,
      detail: state.view.detail,
      viewport: state.viewport,
      width: rect.width,
      height: rect.height,
    });
    if (next) setViewport(next);
  }, [cameraRequest, diagram.hiddenEntityIds, setViewport, state.schema, state.view.detail, state.viewport]);

  const locate = useCallback((event: { clientX: number; clientY: number }) => {
    const rect = canvasRef.current!.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }, []);

  const hitAt = useCallback(
    (x: number, y: number) => hitTest(display, state.viewport, x, y, routes, { showInferredRelations }),
    [display, state.viewport, routes, showInferredRelations],
  );

  const pickRelationColumn = (hit: HitTarget) => {
    if (!state.isEditor || hit.type !== "column" || !state.addRelationState) return;
    const { sourceEntityId, sourceColumnId, cardinality } = state.addRelationState;
    if (!sourceEntityId || !sourceColumnId) {
      dispatch({
        type: "SET_ADD_RELATION_STATE",
        state: { cardinality, sourceEntityId: hit.entityId, sourceColumnId: hit.columnId },
      });
      return;
    }
    const joins = (aEntity: string, aColumn: string, bEntity: string, bColumn: string) =>
      state.schema.relations.some((relation) =>
        relation.sourceEntityId === aEntity && relation.sourceColumnId === aColumn &&
        relation.targetEntityId === bEntity && relation.targetColumnId === bColumn);
    if (
      !joins(sourceEntityId, sourceColumnId, hit.entityId, hit.columnId) &&
      !joins(hit.entityId, hit.columnId, sourceEntityId, sourceColumnId)
    ) {
      dispatch({
        type: "ADD_RELATION",
        relation: createRelation({
          sourceEntityId,
          sourceColumnId,
          targetEntityId: hit.entityId,
          targetColumnId: hit.columnId,
          cardinality,
        }),
      });
    }
    dispatch({ type: "SET_ADD_RELATION_STATE", state: null });
    dispatch({ type: "SET_MODE", mode: "select" });
  };

  const handlePointerDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (event.button !== 0 || dragRef.current) return;
    const { x, y } = locate(event);
    const hit = hitAt(x, y);
    if (state.mode === "addRelation") {
      pickRelationColumn(hit);
      return;
    }

    const grabbed = state.isEditor && !event.shiftKey && (hit.type === "entity" || hit.type === "column")
      ? state.schema.entities.find((entity) => entity.id === hit.entityId)
      : undefined;
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = {
      pointerId: event.pointerId,
      hit,
      entityId: grabbed?.id ?? null,
      shiftKey: event.shiftKey,
      startX: x,
      startY: y,
      origX: grabbed ? grabbed.position.x : viewportRef.current.offsetX,
      origY: grabbed ? grabbed.position.y : viewportRef.current.offsetY,
      moved: false,
      historyRecorded: false,
      historyStartDepth: state.history.length,
    };
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const { x, y } = locate(event);
    const drag = dragRef.current;
    if (!drag) {
      const hit = hitAt(x, y);
      setHovered((previous) => (sameTarget(previous, hit) ? previous : hit));
      return;
    }
    if (drag.pointerId !== event.pointerId) return;

    const dx = x - drag.startX;
    const dy = y - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) <= DRAG_THRESHOLD) return;
    drag.moved = true;

    if (drag.entityId === null) {
      setViewport({ ...viewportRef.current, offsetX: drag.origX + dx, offsetY: drag.origY + dy });
      return;
    }
    if (!state.isEditor) {
      dragRef.current = null; // the editing session ended during the drag
      return;
    }
    const recordHistory = shouldRecordDragMove(drag.historyRecorded, drag.historyStartDepth, state.history.length);
    drag.historyRecorded = true;
    dispatch({
      type: "MOVE_ENTITY",
      entityId: drag.entityId,
      position: { x: drag.origX + dx / state.viewport.zoom, y: drag.origY + dy / state.viewport.zoom },
      recordHistory,
    });
  };

  const handlePointerUp = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    if (drag.moved) return;

    const { hit } = drag;
    if (hit.type === "entity" || hit.type === "column") {
      if (drag.shiftKey) onPickPathTable(hit.entityId);
      else onSelectTable(hit.entityId, hit.type === "column" ? hit.columnId : undefined);
      return;
    }
    if (drag.shiftKey) return; // a missed Shift+click should not throw the path away
    dispatch({ type: "SET_VIEW", changes: { path: null } });
    dispatch({
      type: "SET_SELECTION",
      selection: hit.type === "relation" ? { type: "relation", relationId: hit.relationId } : { type: "none" },
    });
  };

  const handleWheel = useCallback((event: WheelEvent) => {
    event.preventDefault();
    const viewport = viewportRef.current;
    if (event.ctrlKey || event.metaKey) {
      const { x, y } = locate(event);
      const zoom = clampZoom(viewport.zoom * getWheelZoomFactor(event));
      const ratio = zoom / viewport.zoom;
      setViewport({
        offsetX: x - (x - viewport.offsetX) * ratio,
        offsetY: y - (y - viewport.offsetY) * ratio,
        zoom,
      });
    } else {
      setViewport({
        ...viewport,
        offsetX: viewport.offsetX - event.deltaX,
        offsetY: viewport.offsetY - event.deltaY,
      });
    }
  }, [locate, setViewport]);

  // wheel은 preventDefault가 동작하도록 passive:false 네이티브 리스너로 바인딩
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    return attachNonPassiveWheelListener(canvas, handleWheel);
  }, [handleWheel]);

  const handleContextMenu = (event: React.MouseEvent<HTMLCanvasElement>) => {
    event.preventDefault();
    if (!state.isEditor) return;
    const { x, y } = locate(event);
    const hit = hitAt(x, y);
    if (hit.type === "entity") {
      const entity = state.schema.entities.find((item) => item.id === hit.entityId);
      setPendingDelete({ type: "entity", id: hit.entityId, name: entity?.name ?? "Untitled entity" });
    } else if (hit.type === "relation") {
      setPendingDelete({ type: "relation", id: hit.relationId });
    }
  };

  const { entities, relations, name } = state.schema;
  const cursor = state.mode === "addRelation" ? "crosshair" : hovered.type === "canvas" ? "grab" : "pointer";

  return (
    <>
      <canvas
        ref={canvasRef}
        role="img"
        tabIndex={0}
        aria-label={`Visual ER diagram for ${name}: ${entities.length} entities and ${relations.length} relations. Press Control or Command K to find a table or column.`}
        style={{ cursor }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={() => { dragRef.current = null; }}
        onPointerLeave={() => setHovered({ type: "canvas" })}
        onContextMenu={handleContextMenu}
      />
      <FlowOverlay diagram={diagram} viewport={state.viewport} theme={state.theme} badgesRef={badgesRef} />
      <SchemaOutline name={name} entities={entities} relations={relations} />

      {entities.length === 0 && (
        <div className="canvas-empty-state">
          <div className="canvas-empty-icon" aria-hidden="true">▦</div>
          <h2>No entities yet</h2>
          <p>Start with a table, import SQL, or reopen a saved project.</p>
          <div className="canvas-empty-actions">
            <button
              className="btn-primary"
              disabled={!state.isEditor}
              onClick={() => {
                const entity = createEntity({ name: "table_1" });
                entity.position = findEmptyPosition(entities, entity);
                dispatch({ type: "ADD_ENTITY", entity });
                dispatch({ type: "SET_SELECTION", selection: { type: "entity", entityId: entity.id } });
              }}
            >
              Add Entity
            </button>
            <button disabled={!state.isEditor} onClick={() => dispatch({ type: "TOGGLE_DDL_MODAL" })}>Import DDL</button>
            <button
              disabled={state.persistence.serverReachable !== true}
              title={state.persistence.serverReachable === true ? undefined : "Saved projects are unavailable offline"}
              onClick={() => dispatch({ type: "TOGGLE_PROJECT_LIST" })}
            >
              Open Project
            </button>
            <button lang="ko" onClick={onLoadSample}>이커머스 샘플 보기</button>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={pendingDelete !== null}
        title={pendingDelete?.type === "entity" ? "Delete entity?" : "Delete relation?"}
        message={
          pendingDelete?.type === "entity"
            ? `Remove "${pendingDelete.name}" and its connected relations? You can undo this with Cmd/Ctrl+Z.`
            : "Remove this relation from the diagram? You can undo this with Cmd/Ctrl+Z."
        }
        confirmLabel="Delete"
        cancelLabel="Keep"
        variant="danger"
        onCancel={() => setPendingDelete(null)}
        onConfirm={() => {
          if (!pendingDelete || !state.isEditor) return;
          if (pendingDelete.type === "entity") {
            dispatch({ type: "DELETE_ENTITY", entityId: pendingDelete.id });
          } else {
            dispatch({ type: "DELETE_RELATION", relationId: pendingDelete.id });
          }
          setPendingDelete(null);
        }}
      />
    </>
  );
}

function sameTarget(a: HitTarget, b: HitTarget): boolean {
  if (a.type === "relation" && b.type === "relation") return a.relationId === b.relationId;
  if (a.type === "canvas" || b.type === "canvas" || a.type === "relation" || b.type === "relation") return a.type === b.type;
  return a.entityId === b.entityId;
}
