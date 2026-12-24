import { useEffect, useMemo, useRef, type RefObject } from "react";
import { drawFlow, getFlowPaths } from "../canvas/flow";
import { getColors, type Theme } from "../canvas/constants";
import type { Bounds } from "../canvas/renderer";
import { worldToScreen, type Viewport } from "../canvas/viewport";
import type { Diagram } from "../diagram/useDiagram";

function prefersReducedMotion(): boolean {
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
}

/**
 * Dashes moving along active lines. It has its own canvas so an animation frame
 * repaints a few lines instead of the whole diagram, and it only runs while
 * there is something to animate.
 */
export function FlowOverlay({ diagram, viewport, theme, badgesRef }: {
  diagram: Diagram;
  viewport: Viewport;
  theme: Theme;
  /** Where the canvas below put its badges in the last frame. */
  badgesRef: RefObject<readonly Bounds[]>;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const { display, flows, routes, emphasis } = diagram;

  const paths = useMemo(
    () => (emphasis && emphasis.kind !== "domain"
      ? getFlowPaths(display, routes, emphasis.relationIds, viewport, flows)
      : []),
    [display, flows, routes, emphasis, viewport],
  );

  const cards = useMemo(
    () => (paths.length === 0 ? [] : display.entities.map((entity): Bounds => ({
      ...worldToScreen(viewport, entity.position.x, entity.position.y),
      width: entity.width * viewport.zoom,
      height: entity.height * viewport.zoom,
    }))),
    [display, paths, viewport],
  );

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;

    let frame = 0;
    const paint = (time: number) => {
      const dpr = window.devicePixelRatio || 1;
      const { width, height } = canvas.getBoundingClientRect();
      const pixelWidth = Math.round(width * dpr);
      const pixelHeight = Math.round(height * dpr);
      if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
        canvas.width = pixelWidth;
        canvas.height = pixelHeight;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);
      if (paths.length > 0) {
        drawFlow(ctx, paths, viewport.zoom, time, getColors(theme), [...cards, ...badgesRef.current]);
      }
    };
    paint(performance.now());
    if (paths.length === 0) return;

    // Without motion the dashes would only be noise on top of the arrows.
    if (prefersReducedMotion()) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      return;
    }
    const loop = (time: number) => {
      paint(time);
      frame = window.requestAnimationFrame(loop);
    };
    frame = window.requestAnimationFrame(loop);
    return () => window.cancelAnimationFrame(frame);
  }, [badgesRef, cards, paths, viewport.zoom, theme]);

  return (
    <div className="flow-overlay" aria-hidden="true">
      <canvas ref={canvasRef} data-active={paths.length > 0} />
    </div>
  );
}
