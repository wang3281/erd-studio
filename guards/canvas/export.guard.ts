import { describe, expect, it } from "vitest";
import { makeDiagram, range, SHAPES } from "./catalogue";
import { isNear } from "./frame";
import { contains, findUnreadableTexts, getTexts } from "./picture";
import { getBox, RecordingCanvas } from "./recorder";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { drawPicture, type Diagram } from "../product/canvas";

/** The largest canvas that every browser draws on: Chrome ends at the first, Safari at the second number. */
const LARGEST = { side: 16_384, pixels: 8192 * 8192 };

/** Tables further apart than this do not fit on the largest canvas in a size that can be read. */
const READABLE = { names: 15_000, columns: 5_000 };

const spread = (diagram: Diagram, dx: number, dy: number): Diagram => ({ ...diagram, entities: diagram.entities.map((table, i) => ({ ...table, position: { x: i * dx, y: i * dy } })) });
/** Relations as they come from DDL or are drawn by hand. */
const written = { sources: ["ddl", "manual"] as const };

const DIAGRAMS: Record<string, Diagram> = {
  ...Object.fromEntries(Object.keys(SHAPES).flatMap((shape) => [1, 2, 15].map((tables) => [`${tables} ${tables === 1 ? "table" : "tables"}, ${shape}`, makeDiagram({ tables, shape, seed: tables + 40 })]))),
  "100 tables": makeDiagram({ tables: 100, shape: "tree" }),
  "tables in the corner to the upper left": (() => {
    const diagram = makeDiagram({ tables: 8, shape: "ring" });
    return { ...diagram, entities: diagram.entities.map((table) => ({ ...table, position: { x: table.position.x - 7000, y: table.position.y - 9000 } })) };
  })(),
  ...Object.fromEntries([1e3, 1e4, 1e5, 1e6].flatMap((distance) => [[1, 0], [0, 1], [1, 1], [-1, 1]].map(([x, y]) =>
    [`tables that lie ${x * distance} and ${y * distance} apart`, spread(makeDiagram({ tables: 3, shape: "chain", ...written }), x * distance, y * distance)]))),
  "a table of 500 columns": makeDiagram({ tables: 2, shape: "chain", columns: 500, seed: 5 }),
};

const draw = (diagram: Diagram, notation: "arrow" | "crow" = "arrow") => {
  const canvas = drawPicture(diagram, notation, (width, height) => new RecordingCanvas(width, height));
  return canvas && { canvas, marks: canvas.context.marks };
};

describe("An exported picture", () => {
  it("is as large as a browser can draw, and no larger", () => {
    expectAtLeast(50, "diagrams", Object.keys(DIAGRAMS).length);
    for (const [title, diagram] of Object.entries(DIAGRAMS)) {
      const { canvas: { width, height } } = draw(diagram)!;
      expect(Math.max(width, height), title).toBeLessThanOrEqual(LARGEST.side);
      expect(width * height, title).toBeLessThanOrEqual(LARGEST.pixels);
      expect(Math.min(width, height), title).toBeGreaterThanOrEqual(1);
      const isSmall = diagram.entities.every(({ position: { x, y } }) => Math.abs(x) < 1500 && Math.abs(y) < 1500);
      if (isSmall && diagram.entities.every(({ height }) => height < 2000)) expect(Math.min(width, height), `${title}: sharp`).toBeGreaterThan(200);
    }
  });

  /** Law: nothing that belongs to the diagram is cut off at the border. */
  it("holds everything within its borders", async () => {
    const found = new Set<string>();
    for (const [title, diagram] of Object.entries(DIAGRAMS)) for (const notation of ["arrow", "crow"] as const) {
      const { canvas, marks } = draw(diagram, notation)!;
      const border = { x: 0, y: 0, width: canvas.width, height: canvas.height };
      for (const { kind, box } of marks) if (kind !== "clear" && !contains(border, box, 1)) found.add(`${title}: ${kind === "area" ? "an" : "a"} ${kind} is cut off`);
    }
    await expectOnlyKnown("export-borders", [...found]);
  });

  /** Law: each relation has its line, with the ends of the notation that is set. */
  it("shows all relations", () => {
    for (const [title, diagram] of Object.entries(DIAGRAMS)) {
      const [arrows, feet] = (["arrow", "crow"] as const).map((notation) => {
        const open = draw(diagram, notation)!.marks.filter(({ kind, paths: [path] }) => kind === "line" && path.length > 2 && !isNear(path[0], path.at(-1)!)).map(({ paths: [path] }) => path.length);
        // Even the shortest way from one table to another has more corners than the foot of a crow.
        return { lines: open.filter((corners) => corners > 3).length, short: open.length };
      });
      expect([arrows.lines, feet.lines], `${title}: lines`).toEqual([diagram.relations.length, diagram.relations.length]);
      if (diagram.relations.length > 0) expect(feet.short, `${title}: feet`).toBeGreaterThan(arrows.short);
    }
  });

  /** Law: the picture shows each table and each of its columns, as far as they can be read. */
  it("shows all tables and columns", () => {
    for (const [title, diagram] of Object.entries(DIAGRAMS)) for (const notation of ["arrow", "crow"] as const) {
      const box = getBox(diagram.entities.flatMap(({ position: { x, y }, width, height }) => [{ x, y }, { x: x + width, y: y + height }]));
      const size = Math.max(box.width, box.height);
      if (size > READABLE.names) continue;
      const texts = getTexts(draw(diagram, notation)!.marks).map(({ text }) => text);
      // A name can be cut off with dots or go on in a second line.
      const isThere = ({ name }: { name: string }) => texts.some((text) => text === name || (text.length > 3 && name.startsWith(text.replace("…", ""))) || (text.length > 1 && text.endsWith("…") && name.startsWith(text.slice(0, -1))));
      expect(diagram.entities.filter((table) => !isThere(table)).map(({ name }) => name), `${title}: tables without a name`).toEqual([]);
      if (size > READABLE.columns) continue;
      expect(diagram.entities.flatMap(({ columns }) => columns).filter((column) => !isThere(column)).map(({ name }) => name), `${title}: columns that are missing`).toEqual([]);
      const badges = texts.filter((text) => /^[1N] ?: ?[1NM]$/.test(text)).length;
      if (diagram.relations.length > 0 && diagram.relations.length <= diagram.entities.length) expect(badges, `${title}: kinds of relations`).toBeGreaterThan(0);
    }
  });

  it("can be read", async () => {
    const found = new Set<string>();
    for (const [title, diagram] of Object.entries(DIAGRAMS)) for (const { problem } of findUnreadableTexts(draw(diagram)!.marks)) found.add(`${title}: a text ${problem}`);
    await expectOnlyKnown("export-texts", [...found]);
  });

  /** Law: a diagram that makes no sense gives no picture, which the page can tell. It never gives an empty one. */
  it("is refused if there is nothing to draw", () => {
    const diagram = makeDiagram({ tables: 3, shape: "chain" });
    expect(draw({ entities: [], relations: [] })).toBeNull();
    for (const bad of [NaN, Infinity, -Infinity, Number.MAX_VALUE]) for (const at of range(3)) for (const change of [{ position: { x: bad, y: 0 } }, { position: { x: 0, y: bad } }, { width: bad }, { height: bad }]) {
      const picture = draw({ ...diagram, entities: diagram.entities.map((table, i) => (i === at ? { ...table, ...change } : table)) });
      expect(picture === null || getTexts(picture.marks).length > 0, `${JSON.stringify(change)} ${bad}`).toBe(true);
    }
  });
});
