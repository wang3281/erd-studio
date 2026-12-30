import { RecordingCanvas, type Box, type Mark, type Point } from "./recorder";
import { openScene, type Diagram, type Relation, type Scene, type View } from "../product/canvas";

/** One picture of the canvas, large enough for all of the diagram. */
export interface Frame {
  scene: Scene;
  marks: readonly Mark[];
  canvas: RecordingCanvas;
  /** The boxes that moving dashes are kept out of. */
  keepClear: readonly Box[];
  /** Where each card is on the canvas, by the id of its table. */
  cards: ReadonlyMap<string, Box>;
  /** What the canvas can write at the ends of a line. */
  endNames: ReadonlySet<string>;
  toScreen: (point: Point) => Point;
}

const MARGIN = 200;

export function draw(diagram: Diagram, zoom: number, options: Partial<View> = {}): Frame {
  let [left, top, right, bottom] = [0, 0, 0, 0];
  for (const { position: { x, y }, width, height } of diagram.entities) {
    [left, top, right, bottom] = [Math.min(left, x), Math.min(top, y), Math.max(right, x + width), Math.max(bottom, y + height)];
  }
  const viewport = { offsetX: MARGIN - left * zoom, offsetY: MARGIN - top * zoom, zoom };
  const canvas = new RecordingCanvas((right - left) * zoom + MARGIN * 2, (bottom - top) * zoom + MARGIN * 2);
  const scene = openScene(diagram, { ...options, viewport });
  const keepClear = scene.draw(canvas.context, canvas);
  const toScreen = ({ x, y }: Point) => ({ x: x * zoom + viewport.offsetX, y: y * zoom + viewport.offsetY });
  const names = new Map(diagram.entities.map(({ id, name, columns }) => [id, { name, columns }]));
  const nameEnd = (tableId: string, columnId: string) => `${names.get(tableId)?.name}.${names.get(tableId)?.columns.find(({ id }) => id === columnId)?.name}`;
  return {
    scene, canvas, keepClear, toScreen,
    marks: canvas.context.marks,
    cards: new Map(scene.tables.map(({ id, position, width, height }) => [id, { ...toScreen(position), width: width * zoom, height: height * zoom }])),
    endNames: new Set(scene.relations.flatMap((relation) => [nameEnd(relation.sourceEntityId, relation.sourceColumnId), nameEnd(relation.targetEntityId, relation.targetColumnId)])),
  };
}

export const isNear = (a: Point, b: Point, distance = 0.01): boolean => Math.hypot(a.x - b.x, a.y - b.y) <= distance;

/** The drawn line of a relation, found by its corners. Several lines can begin and end in the same places. */
export function findLine({ scene, marks, toScreen }: Frame, relation: Relation): Mark | undefined {
  const corners = scene.routes.get(relation.id)?.points.map(toScreen);
  if (!corners) return undefined;
  const isEnd = (path: readonly Point[], a: Point, b: Point) => isNear(path[0], a) && isNear(path.at(-1)!, b);
  const [start, end] = [corners[0], corners.at(-1)!];
  const lines = marks.filter(({ kind, paths: [path] }) => kind === "line" && path.length > 1 && (isEnd(path, start, end) || isEnd(path, end, start)));
  return lines.find(({ paths: [path] }) => corners.every((corner) => path.some((point) => isNear(point, corner)))) ?? lines[0];
}
