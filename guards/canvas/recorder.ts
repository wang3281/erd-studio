/**
 * A canvas that draws nothing but remembers what was asked of it, in pixels:
 * each mark with its place, its strength and the part of it that a clip lets
 * through. It knows nothing about ERD Studio.
 */
export interface Point { x: number; y: number }
export interface Box { x: number; y: number; width: number; height: number }

export interface Mark {
  kind: "text" | "line" | "area" | "clear";
  /** What the mark covers, cut off at the clip. For a line that is the box around it, without its width. */
  box: Box;
  /** The strokes or the outline, one list for each `moveTo`. */
  paths: Point[][];
  color: string;
  alpha: number;
  lineWidth: number;
  dashes: readonly number[];
  text: string;
  /** Height of the font. */
  fontSize: number;
  /** Less than 1 if `maxWidth` squeezes the text. */
  squeeze: number;
}

interface State {
  matrix: [number, number, number, number, number, number];
  clip: Box | null;
  style: Style;
}

interface Style {
  fillStyle: string;
  strokeStyle: string;
  globalAlpha: number;
  lineWidth: number;
  font: string;
  textBaseline: string;
  textAlign: string;
  dashes: readonly number[];
}

const IDENTITY: State["matrix"] = [1, 0, 0, 1, 0, 0];

export const getFontSize = (font: string): number => Number(/(\d+(?:\.\d+)?)px/.exec(font)?.[1] ?? 10);

/** Wide enough for the fonts of the app: 0.6 of the height for a letter, all of it for Hangul, ideographs and emoji. */
export function getTextWidth(font: string, text: string): number {
  let units = 0;
  for (let i = 0; i < text.length; i++) units += text.charCodeAt(i) > 0x10ff ? (text.charCodeAt(i) >> 11 === 0x1b ? 0.5 : 1) : 0.6;
  return units * getFontSize(font);
}

export const intersect = (a: Box, b: Box): Box | null => {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const width = Math.min(a.x + a.width, b.x + b.width) - x;
  const height = Math.min(a.y + a.height, b.y + b.height) - y;
  return width >= 0 && height >= 0 ? { x, y, width, height } : null;
};

/** The box around some points. */
export function getBox(points: readonly Point[]): Box {
  let [left, top, right, bottom] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const { x, y } of points) {
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x);
    bottom = Math.max(bottom, y);
  }
  return { x: left, y: top, width: right - left, height: bottom - top };
}

export class Recorder implements Style {
  fillStyle = "#000000";
  strokeStyle = "#000000";
  globalAlpha = 1;
  lineWidth = 1;
  font = "10px sans-serif";
  textBaseline = "alphabetic";
  textAlign = "start";
  dashes: readonly number[] = [];
  lineDashOffset = 0;
  lineCap = "butt";
  lineJoin = "miter";
  shadowColor = "";
  shadowBlur = 0;
  shadowOffsetX = 0;
  shadowOffsetY = 0;
  /** Everything that costs time: calls, and the letters in the texts to measure or draw. */
  work = 0;
  readonly marks: Mark[] = [];
  private matrix = IDENTITY;
  private clipBox: Box | null = null;
  private readonly saved: State[] = [];
  private paths: Point[][] = [];

  /** With `keepMarks` false it only counts, for pictures with millions of marks. */
  constructor(readonly canvas: { width: number; height: number }, private readonly keepMarks = true) {}

  save(): void {
    this.work++;
    const { fillStyle, strokeStyle, globalAlpha, lineWidth, font, textBaseline, textAlign, dashes } = this;
    this.saved.push({
      matrix: this.matrix,
      clip: this.clipBox,
      style: { fillStyle, strokeStyle, globalAlpha, lineWidth, font, textBaseline, textAlign, dashes },
    });
  }
  restore(): void {
    this.work++;
    const state = this.saved.pop();
    if (!state) return;
    this.matrix = state.matrix;
    this.clipBox = state.clip;
    Object.assign(this, state.style);
  }
  /** How many calls of `save` still wait for their `restore`. */
  get depth(): number { return this.saved.length; }

  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void { this.matrix = [a, b, c, d, e, f]; }
  resetTransform(): void { this.matrix = IDENTITY; }
  getTransform() {
    const [a, b, c, d, e, f] = this.matrix;
    return { a, b, c, d, e, f };
  }
  translate(x: number, y: number): void {
    const { x: e, y: f } = this.toPixels(x, y);
    this.matrix = [this.matrix[0], this.matrix[1], this.matrix[2], this.matrix[3], e, f];
  }
  scale(x: number, y: number): void {
    const [a, b, c, d, e, f] = this.matrix;
    this.matrix = [a * x, b * x, c * y, d * y, e, f];
  }

  beginPath(): void { this.work++; this.paths = []; }
  closePath(): void { const path = this.paths.at(-1); if (path?.length) path.push(path[0]); }
  moveTo(x: number, y: number): void { this.work++; this.paths.push([this.toPixels(x, y)]); }
  lineTo(x: number, y: number): void {
    this.work++;
    if (this.paths.length === 0) this.paths.push([]);
    this.paths.at(-1)!.push(this.toPixels(x, y));
  }
  /** As a sharp corner: the round one lies within a few pixels of it. */
  arcTo(x: number, y: number): void { this.lineTo(x, y); }
  quadraticCurveTo(cx: number, cy: number, x: number, y: number): void { this.lineTo(cx, cy); this.lineTo(x, y); }
  bezierCurveTo(ax: number, ay: number, bx: number, by: number, x: number, y: number): void {
    this.lineTo(ax, ay);
    this.lineTo(bx, by);
    this.lineTo(x, y);
  }
  arc(x: number, y: number, radius: number): void { this.rect(x - radius, y - radius, radius * 2, radius * 2); }
  ellipse(x: number, y: number, rx: number, ry: number): void { this.rect(x - rx, y - ry, rx * 2, ry * 2); }
  roundRect(x: number, y: number, width: number, height: number): void { this.rect(x, y, width, height); }
  rect(x: number, y: number, width: number, height: number): void {
    this.work++;
    this.paths.push(this.corners(x, y, width, height));
  }

  clip(): void {
    this.work++;
    const box = getBox(this.paths.flat());
    this.clipBox = this.clipBox ? intersect(this.clipBox, box) ?? { x: 0, y: 0, width: 0, height: 0 } : box;
  }
  fill(): void { this.add("area", this.paths, this.fillStyle); }
  stroke(): void { this.add("line", this.paths, this.strokeStyle); }
  fillRect(x: number, y: number, width: number, height: number): void { this.add("area", [this.corners(x, y, width, height)], this.fillStyle); }
  strokeRect(x: number, y: number, width: number, height: number): void { this.add("line", [this.corners(x, y, width, height)], this.strokeStyle); }
  clearRect(x: number, y: number, width: number, height: number): void { this.add("clear", [this.corners(x, y, width, height)], ""); }
  /** Copies of a picture carry the background here, which the laws do not look at. */
  drawImage(): void { this.work++; }

  setLineDash(dashes: readonly number[]): void { this.dashes = [...dashes]; }
  getLineDash(): number[] { return [...this.dashes]; }

  measureText(text: string): { width: number } {
    this.work += 1 + text.length;
    return { width: getTextWidth(this.font, text) };
  }
  fillText(text: string, x: number, y: number, maxWidth = Infinity): void {
    const natural = getTextWidth(this.font, text);
    const width = Math.min(natural, Math.max(0, maxWidth));
    const size = getFontSize(this.font);
    const left = this.textAlign === "center" ? x - width / 2 : this.textAlign === "right" || this.textAlign === "end" ? x - width : x;
    // The small letters, without what some of them have above and below.
    const height = size * 0.5;
    const top = this.textBaseline === "middle" ? y - height / 2 : this.textBaseline === "top" ? y + size * 0.3 : y - height;
    this.work += text.length;
    this.add("text", [this.corners(left, top, width, height)], this.fillStyle, text, width / Math.max(natural, 1e-9));
  }

  private toPixels(x: number, y: number): Point {
    const [a, b, c, d, e, f] = this.matrix;
    return { x: a * x + c * y + e, y: b * x + d * y + f };
  }
  private corners(x: number, y: number, width: number, height: number): Point[] {
    return [this.toPixels(x, y), this.toPixels(x + width, y), this.toPixels(x + width, y + height), this.toPixels(x, y + height), this.toPixels(x, y)];
  }
  private add(kind: Mark["kind"], paths: Point[][], color: string, text = "", squeeze = 1): void {
    this.work++;
    const points = paths.flat();
    if (!this.keepMarks || points.length === 0) return;
    const whole = getBox(points);
    const box = this.clipBox ? intersect(whole, this.clipBox) : whole;
    if (!box) return;
    const scale = Math.abs(this.matrix[3]) || 1;
    this.marks.push({
      kind, box, paths, color, text, squeeze,
      alpha: this.globalAlpha,
      lineWidth: this.lineWidth * scale,
      dashes: this.dashes,
      fontSize: getFontSize(this.font) * scale,
    });
  }
}

/** A canvas element or an OffscreenCanvas, as far as drawing goes. */
export class RecordingCanvas {
  readonly context: Recorder;
  constructor(public width = 300, public height = 150, keepMarks = true) {
    this.context = new Recorder(this, keepMarks);
  }
  getContext(): Recorder { return this.context; }
}

/** What the pure parts of the client expect of a browser. The smaller canvases that they make on the way count as well. */
export function installCanvas(): { helpers: RecordingCanvas[] } {
  const made = { helpers: [] as RecordingCanvas[] };
  Object.assign(document, { createElement: () => new RecordingCanvas(1, 1, false) });
  Object.assign(globalThis, {
    OffscreenCanvas: class extends RecordingCanvas {
      constructor(width: number, height: number) {
        super(width, height, false);
        made.helpers.push(this);
      }
    },
  });
  return made;
}
