import { useEffect, useMemo, useRef } from "react";
import { getBounds, getNextZoomStep, type Viewport } from "../canvas/viewport";
import { getColors, type Theme } from "../canvas/constants";
import type { Diagram } from "../diagram/useDiagram";

const WIDTH = 200;
const HEIGHT = 128;
const PADDING = 10;

export function Minimap({
  diagram,
  viewport,
  theme,
  canvasSize,
  onMoveTo,
  onZoom,
}: {
  diagram: Diagram;
  viewport: Viewport;
  theme: Theme;
  canvasSize: { width: number; height: number };
  onMoveTo: (x: number, y: number) => void;
  onZoom: (zoom: number) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const { display, domains, emphasis, focusIds } = diagram;

  // Fixed to the tables, not to the viewport, so the map stays still while panning.
  const projection = useMemo(() => {
    const bounds = getBounds(display.entities);
    if (!bounds) return null;
    const scale = Math.min(
      (WIDTH - PADDING * 2) / Math.max(1, bounds.maxX - bounds.minX),
      (HEIGHT - PADDING * 2) / Math.max(1, bounds.maxY - bounds.minY),
      0.12,
    );
    return {
      scale,
      x: WIDTH / 2 - ((bounds.minX + bounds.maxX) / 2) * scale,
      y: HEIGHT / 2 - ((bounds.minY + bounds.maxY) / 2) * scale,
    };
  }, [display]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = WIDTH * dpr;
    canvas.height = HEIGHT * dpr;
    ctx.scale(dpr, dpr);
    if (!projection) return;
    const { scale, x, y } = projection;
    const colors = getColors(theme);

    for (const entity of display.entities) {
      ctx.globalAlpha = !emphasis || emphasis.entityIds.has(entity.id) ? 0.9 : 0.25;
      ctx.fillStyle = focusIds.has(entity.id) ? colors.focus : domains.get(entity.id)?.color[theme] ?? colors.relationLine;
      ctx.fillRect(
        entity.position.x * scale + x,
        entity.position.y * scale + y,
        Math.max(2, entity.width * scale),
        Math.max(2, entity.height * scale),
      );
    }

    ctx.globalAlpha = 1;
    const left = (-viewport.offsetX / viewport.zoom) * scale + x;
    const top = (-viewport.offsetY / viewport.zoom) * scale + y;
    const width = (canvasSize.width / viewport.zoom) * scale;
    const height = (canvasSize.height / viewport.zoom) * scale;
    ctx.strokeStyle = colors.focus;
    ctx.lineWidth = 1.5;
    ctx.strokeRect(left, top, width, height);
  }, [display, domains, emphasis, focusIds, projection, theme, viewport, canvasSize]);

  const moveTo = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (!projection) return;
    const rect = event.currentTarget.getBoundingClientRect();
    onMoveTo(
      (event.clientX - rect.left - projection.x) / projection.scale,
      (event.clientY - rect.top - projection.y) / projection.scale,
    );
  };

  const percent = Math.round(viewport.zoom * 100);
  return (
    <div className="minimap" role="group" aria-label="미니맵과 확대 비율" lang="ko">
      <canvas
        ref={canvasRef}
        style={{ width: WIDTH, height: HEIGHT }}
        aria-hidden="true"
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture(event.pointerId);
          moveTo(event);
        }}
        onPointerMove={(event) => {
          if (event.currentTarget.hasPointerCapture(event.pointerId)) moveTo(event);
        }}
      />
      <div className="zoom-controls">
        <button type="button" aria-label="축소" title="축소" onClick={() => onZoom(getNextZoomStep(viewport.zoom, -1))}>−</button>
        <button type="button" aria-label={`현재 ${percent}%, 100%로 맞추기`} title="100%로 맞추기" onClick={() => onZoom(1)}>
          {percent}%
        </button>
        <button type="button" aria-label="확대" title="확대" onClick={() => onZoom(getNextZoomStep(viewport.zoom, 1))}>+</button>
      </div>
    </div>
  );
}
