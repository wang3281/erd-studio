// React 19는 JSX onWheel을 루트 위임 passive 리스너로 등록하므로 preventDefault가 무시된다.
// 캔버스 줌/팬이 브라우저 페이지 줌/스크롤을 막으려면 passive:false 네이티브 리스너가 필요하다.
export function attachNonPassiveWheelListener(
  target: HTMLElement,
  handler: (event: WheelEvent) => void,
): () => void {
  target.addEventListener("wheel", handler, { passive: false });
  return () => target.removeEventListener("wheel", handler);
}

export function shouldRecordDragMove(
  historyRecorded: boolean,
  historyStartDepth: number,
  currentHistoryDepth: number,
): boolean {
  return !historyRecorded || currentHistoryDepth <= historyStartDepth;
}

/**
 * Zoom factor for one Ctrl/Cmd+wheel event. A mouse notch reports a large delta
 * and a trackpad pinch many small ones, so the delta is capped rather than
 * treated as on/off.
 */
export function getWheelZoomFactor(event: Pick<WheelEvent, "deltaY" | "deltaMode">): number {
  const pixels = event.deltaMode === 1 ? event.deltaY * 20 : event.deltaY;
  return 1.1 ** (-Math.max(-10, Math.min(10, pixels)) / 10);
}
