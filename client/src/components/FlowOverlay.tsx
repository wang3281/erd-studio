import { useEffect, useMemo, type RefObject } from "react";
import { drawFlow, getFlowPaths, getPaintInterval, getVisibleCards, getVisibleRuns } from "../canvas/flow";
import { getColors, type Theme } from "../canvas/constants";
import type { Bounds } from "../canvas/renderer";
import type { Viewport } from "../canvas/viewport";
import type { Diagram } from "../diagram/useDiagram";
import { useElementSize } from "../hooks/useElementSize";

/**
 * A paint may come this much early, since frames are never exactly on time. With half
 * a frame of 60 Hz or more, a 120 Hz display would switch between three and four frames.
 */
const FRAME_TOLERANCE_MS = 7.5;
/**
 * The timer ends two frames before the paint. It is never in step with the frames,
 * and a paint right after it would come one frame early or late: uneven steps.
 */
const TIMER_LEAD_MS = 33;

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
  const [canvasRef, { width, height }] = useElementSize<HTMLCanvasElement>();
  const { display, flows, routes, emphasis } = diagram;

  const paths = useMemo(
    () => (emphasis && emphasis.kind !== "domain"
      ? getFlowPaths(display, routes, emphasis.relationIds, viewport, flows)
      : []),
    [display, flows, routes, emphasis, viewport],
  );

  const runs = useMemo(
    () => paths.flatMap((path) => getVisibleRuns(path, viewport.zoom, width, height)),
    [paths, viewport.zoom, width, height],
  );

  const cards = useMemo(
    () => (runs.length === 0 ? [] : getVisibleCards(display.entities, viewport, width, height)),
    [display, runs, viewport, width, height],
  );

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;

    // Without motion the dashes would only be noise on top of the arrows.
    const isMoving = runs.length > 0 && !prefersReducedMotion();
    let timer = 0;
    let nextPaint = 0;
    const waitForFrame = () => {
      frame = window.requestAnimationFrame(paint);
    };
    const paint = (time: number) => {
      if (time < nextPaint) {
        waitForFrame();
        return;
      }
      const dpr = window.devicePixelRatio || 1;
      const pixelWidth = Math.round(width * dpr);
      const pixelHeight = Math.round(height * dpr);
      if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
        canvas.width = pixelWidth;
        canvas.height = pixelHeight;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);
      if (!isMoving) return;
      drawFlow(ctx, runs, viewport.zoom, time, getColors(theme), [...cards, ...badgesRef.current]);
      const interval = getPaintInterval(runs, dpr);
      nextPaint = time + interval - FRAME_TOLERANCE_MS;
      // Not every frame up to then: the browser hands over all canvases again even without a paint.
      timer = window.setTimeout(waitForFrame, interval - TIMER_LEAD_MS);
    };
    // The canvas below draws after this effect, and only then its badges are known.
    let frame = window.requestAnimationFrame(paint);
    return () => {
      window.clearTimeout(timer);
      window.cancelAnimationFrame(frame);
    };
  }, [badgesRef, canvasRef, cards, runs, viewport.zoom, theme, width, height]);

  return (
    <div className="flow-overlay" aria-hidden="true">
      <canvas ref={canvasRef} data-active={paths.length > 0} />
    </div>
  );
}
