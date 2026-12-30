import type { Box, Mark, Point } from "./recorder";

/** Fainter than this, a mark is only a tint. */
const FAINT = 0.1;

const overlaps = (a: Box, b: Box, slack = 0): boolean =>
  a.x + slack < b.x + b.width && b.x + slack < a.x + a.width && a.y + slack < b.y + b.height && b.y + slack < a.y + a.height;

export const contains = (outer: Box, inner: Box, slack = 0): boolean =>
  inner.x >= outer.x - slack && inner.y >= outer.y - slack &&
  inner.x + inner.width <= outer.x + outer.width + slack && inner.y + inner.height <= outer.y + outer.height + slack;

/** How strong a mark is, from the strength it is drawn with and the one in its color. */
export function getStrength({ color, alpha }: Mark): number {
  const own = /^rgba\(.*,\s*([\d.]+)\)$/.exec(color);
  return alpha * (own ? Number(own[1]) : 1);
}

/** The part of a straight line that lies in a box. */
export function cutLine(from: Point, to: Point, box: Box): [Point, Point] | null {
  let [enter, leave] = [0, 1];
  for (const [start, end, low, size] of [[from.x, to.x, box.x, box.width], [from.y, to.y, box.y, box.height]]) {
    if (start === end) {
      if (start < low || start > low + size) return null;
      continue;
    }
    const [a, b] = [(low - start) / (end - start), (low + size - start) / (end - start)];
    enter = Math.max(enter, Math.min(a, b));
    leave = Math.min(leave, Math.max(a, b));
  }
  if (enter > leave) return null;
  const at = (share: number) => ({ x: from.x + (to.x - from.x) * share, y: from.y + (to.y - from.y) * share });
  return [at(enter), at(leave)];
}

/** The parts of a drawn line that lie in a box. */
export function getPartsIn(mark: Mark, box: Box): [Point, Point][] {
  return mark.paths.flatMap((path) => path.slice(1).flatMap((point, i) => {
    const part = cutLine(path[i], point, box);
    return part ? [part] : [];
  }));
}

export const getTexts = (marks: readonly Mark[]): Mark[] => marks.filter(({ kind, text }) => kind === "text" && text.trim() !== "");

export interface Fault {
  text: Mark;
  problem: string;
  /** What lies on the text or under it. */
  cause?: Mark;
}

/** Law: a text is large enough and nothing runs through it, or else it is not there. */
export function findUnreadableTexts(marks: readonly Mark[], smallest = 9): Fault[] {
  const faults: Fault[] = [];
  marks.forEach((text, index) => {
    if (text.kind !== "text" || text.text.trim() === "" || text.box.width === 0 || text.box.height === 0) return;
    const report = (problem: string, cause?: Mark) => faults.push({ text, problem, cause });
    const inside = grow(text.box, -0.5);
    const isCrossedBy = (mark: Mark) => overlaps(grow(mark.box, mark.lineWidth / 2), text.box, 0.5) && getPartsIn(mark, inside).length > 0;
    if (text.fontSize < smallest) report("is smaller than nine pixels");
    if (text.squeeze < 0.6) report("is squeezed to about half its width or less");
    for (let i = index - 1; i >= 0; i--) {
      const mark = marks[i];
      if (mark.kind === "clear" || (mark.kind === "area" && getStrength(mark) === 1 && contains(mark.box, text.box, 0.5))) break;
      if (getStrength(mark) < FAINT / 2) continue;
      if (mark.kind === "line" && isCrossedBy(mark)) { report("has a line behind it", mark); break; }
      if (mark.kind === "text" && overlaps(mark.box, text.box, 0.5)) { report("lies on another text", mark); break; }
    }
    for (let i = index + 1; i < marks.length; i++) {
      const mark = marks[i];
      if (mark.kind === "text" || getStrength(mark) < FAINT) continue; // two texts are reported once, by the later one
      if (mark.kind === "line" ? isCrossedBy(mark) : overlaps(mark.box, text.box, 0.5)) {
        report(mark.kind === "line" ? "is crossed out" : "is covered", mark);
        break;
      }
    }
  });
  return faults;
}

/** The label that an area is the background of, if any. */
export const getLabelOn = (area: Mark, marks: readonly Mark[]): Mark | undefined =>
  marks.slice(marks.indexOf(area) + 1, marks.indexOf(area) + 6).find((mark) => mark.kind === "text" && contains(area.box, mark.box));

type Color = [red: number, green: number, blue: number, alpha: number];

function readColor(color: string): Color {
  const hex = /^#(..)(..)(..)$/.exec(color);
  if (hex) return [parseInt(hex[1], 16), parseInt(hex[2], 16), parseInt(hex[3], 16), 1];
  const numbers = /^rgba?\((.*)\)$/.exec(color)?.[1].split(",").map(Number);
  if (numbers) return [numbers[0], numbers[1], numbers[2], numbers[3] ?? 1];
  return color === "red" ? [255, 0, 0, 1] : [0, 0, 0, 1];
}

/** Relative luminance as in the Web Content Accessibility Guidelines. */
function getLuminance(color: readonly number[]): number {
  const [r, g, b] = color.map((value) => (value / 255 <= 0.04045 ? value / 255 / 12.92 : ((value / 255 + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** How well a text stands out from what is painted under its middle, from 1 (not at all) to 21. */
export function getContrast(text: Mark, marks: readonly Mark[]): number {
  const middle = { x: text.box.x + text.box.width / 2, y: text.box.y + text.box.height / 2, width: 0, height: 0 };
  let ground = [255, 255, 255];
  const paint = (color: string, alpha: number) => {
    const [r, g, b, own] = readColor(color);
    ground = [r, g, b].map((value, i) => ground[i] + (value - ground[i]) * own * alpha);
  };
  for (let i = 0; marks[i] !== text; i++) if (marks[i].kind === "area" && contains(marks[i].box, middle)) paint(marks[i].color, marks[i].alpha);
  const under = getLuminance(ground);
  paint(text.color, text.alpha);
  const over = getLuminance(ground);
  return (Math.max(under, over) + 0.05) / (Math.min(under, over) + 0.05);
}

export const grow = ({ x, y, width, height }: Box, by: number): Box => ({ x: x - by, y: y - by, width: Math.max(0, width + by * 2), height: Math.max(0, height + by * 2) });

/** How long a path is before it first enters a box and after it last leaves it. */
export function measurePath(path: readonly Point[], box: Box): { before: number; after: number } {
  let [travelled, before, left] = [0, Infinity, 0];
  for (let i = 1; i < path.length; i++) {
    const part = cutLine(path[i - 1], path[i], box);
    if (part) {
      before = Math.min(before, travelled + distance(path[i - 1], part[0]));
      left = travelled + distance(path[i - 1], part[1]);
    }
    travelled += distance(path[i - 1], path[i]);
  }
  return { before, after: travelled - left };
}

const distance = (a: Point, b: Point): number => Math.hypot(a.x - b.x, a.y - b.y);
