import { describe, expect, it } from "vitest";
import { CARDINALITIES, makeDiagram, range, SHAPES, SOURCES } from "./catalogue";
import { draw, findLine, isNear } from "./frame";
import { contains, cutLine, getStrength, getTexts, grow } from "./picture";
import { RecordingCanvas, type Box, type Mark, type Point } from "./recorder";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { openScene, type Table, type View } from "../product/canvas";

/** What is drawn at an end of a line: the tip of an arrow, or a foot with toes that meet there. */
const hasTip = (marks: readonly Mark[], end: Point): boolean =>
  marks.some(({ kind, paths: [path] }) => kind === "area" && path.length === 3 && path.some((corner) => isNear(corner, end)));
const hasFoot = (marks: readonly Mark[], end: Point): boolean =>
  marks.some(({ kind, paths: [path] }) => kind === "line" && path.length === 3 && isNear(path[1], end));

/** Two tables whose joined columns are marked in every way, and one relation between them. */
const PAIRS = CARDINALITIES.flatMap((cardinality) => SOURCES.flatMap((source) => ["key", "reference", "both", "nothing"].flatMap((from) =>
  ["key", "reference", "both", "nothing"].map((to) => {
    const diagram = makeDiagram({ tables: 2, shape: "chain", names: ["usual"], cardinalities: [cardinality], sources: [source] });
    const [relation] = diagram.relations;
    const mark = (table: Table, columnId: string, how: string): Table => ({
      ...table,
      columns: table.columns.map((column) => (column.id !== columnId ? { ...column, isForeignKey: false }
        : { ...column, isPrimaryKey: how === "key" || how === "both", isForeignKey: how === "reference" || how === "both" })),
    });
    const entities = diagram.entities.map((table) => (table.id === relation.sourceEntityId ? mark(table, relation.sourceColumnId, from) : mark(table, relation.targetColumnId, to)));
    return { title: `${cardinality}, ${source}, from ${from} to ${to}`, diagram: { entities, relations: [relation] }, relation, from, to };
  }))));

/** One of each level of detail that the zoom chooses, and each level pinned at another zoom. */
const LOOKS: [string, number, Partial<View>][] = [
  ["30%", 0.3, {}], ["60%", 0.6, {}], ["100%", 1, {}], ["150%", 1.5, {}],
  ["names only at 100%", 1, { detail: "overview" }], ["keys at 150%", 1.5, { detail: "keys" }], ["everything at 60%", 0.6, { detail: "full" }],
];

describe("A relation", () => {
  /** Law: the end of a line says which table refers to the other one, and that has nothing to do with the zoom. */
  it("points the same way at every zoom", () => {
    expectAtLeast(200, "kinds of relations", PAIRS.length);
    for (const { title, diagram, relation, from, to } of PAIRS) {
      const ways = LOOKS.map(([look, zoom, options]) => {
        const drawn = draw(diagram, zoom, options);
        const points = drawn.scene.routes.get(relation.id)!.points;
        const [start, end] = [drawn.toScreen(points[0]), drawn.toScreen(points.at(-1)!)];
        expect(findLine(drawn, relation), `${title}, ${look}: a line`).toBeDefined();
        const feet = draw(diagram, zoom, { ...options, notation: "crow" });
        const many = `${hasFoot(feet.marks, start) ? "N" : "1"}:${hasFoot(feet.marks, end) ? "N" : "1"}`;
        expect(many, `${title}, ${look}: the feet`).toBe(relation.cardinality.replace("M", "N"));
        // The dashes run from the parent to the child. They are drawn while the relation is selected.
        const dashes = new RecordingCanvas(4000, 4000);
        const selected = openScene(diagram, { ...options, viewport: { offsetX: 0, offsetY: 0, zoom }, selection: { type: "relation", relationId: relation.id } });
        selected.drawDashes(dashes.context, dashes, []);
        const [run] = dashes.context.marks;
        const first = { x: points[0].x * zoom, y: points[0].y * zoom };
        return `${hasTip(drawn.marks, start) ? "<" : ""}-${hasTip(drawn.marks, end) ? ">" : ""} dashes ${isNear(run.paths[0][0], first) ? "with" : "against"} it`;
      });
      expect(new Set(ways).size, `${title}: ${ways.join(", ")}`).toBe(1);
      const child = relation.cardinality === "N:M" ? "<->" : relation.cardinality === "1:N" ? "->" : relation.cardinality === "N:1" ? "<-"
        : from.match(/reference|both/) && !to.match(/reference|both/) ? "<-" : null;
      if (child) expect(ways[0].split(" ")[0], `${title}: points to the table with the reference`).toBe(child);
    }
  });
});

const DIAGRAMS = Object.keys(SHAPES).filter((shape) => shape !== "no relations").flatMap((shape) => [2, 12, 40].map((tables) => ({
  title: `${tables} tables, ${shape}`, diagram: makeDiagram({ tables, shape, seed: tables }),
})));
const cardOf = ({ position, width, height }: Table): Box => ({ ...position, width, height });

describe("Lines", () => {
  /** Law: a line leaves its table at the row of its column and arrives at the row of the other one. */
  it("end at the columns that they join", () => {
    let seen = 0;
    for (const { title, diagram } of DIAGRAMS) for (const detail of ["overview", "keys", "full"] as const) {
      const { tables, routes, relations } = openScene(diagram, { detail });
      for (const { id, sourceEntityId, sourceColumnId, targetEntityId, targetColumnId } of relations) {
        const points = routes.get(id)!.points;
        expect(points.every(({ x, y }) => Number.isFinite(x) && Number.isFinite(y)), title).toBe(true);
        for (const [tableId, columnId, end] of [[sourceEntityId, sourceColumnId, points[0]], [targetEntityId, targetColumnId, points.at(-1)!]] as const) {
          const table = tables.find((other) => other.id === tableId)!;
          const { x, y, width, height } = cardOf(table);
          const isOnSide = (Math.abs(end.x - x) < 0.01 || Math.abs(end.x - x - width) < 0.01) && end.y >= y && end.y <= y + height;
          const isOnEnd = (Math.abs(end.y - y) < 0.01 || Math.abs(end.y - y - height) < 0.01) && end.x >= x && end.x <= x + width;
          expect(isOnSide || isOnEnd, `${title}, ${detail}, ${id}: ends at the border of ${table.name}`).toBe(true);
          if (!isOnSide || detail === "overview") continue;
          // Half a row more than the row itself, as several lines share it.
          const row = table.columns.findIndex((column) => column.id === columnId);
          const rowHeight = (height - (table.hiddenColumnCount ? 24 : 0) - (table.comment ? 52 : 40)) / table.columns.length;
          const top = y + (table.comment ? 52 : 40) + row * rowHeight;
          expect(end.y >= top - 0.01 && end.y <= top + rowHeight + 0.01, `${title}, ${detail}, ${id}: at the row of its column in ${table.name}`).toBe(true);
          seen++;
        }
      }
    }
    expectAtLeast(500, "ends of lines", seen);
  });

  /** Law: a line goes around the tables that it has nothing to do with. */
  it("go around tables", async () => {
    const found: string[] = [];
    for (const { title, diagram } of DIAGRAMS) {
      const shares = (["overview", "keys", "full"] as const).map((detail) => {
        const { tables, routes, relations } = openScene(diagram, { detail });
        return relations.filter(({ id }) => {
          const { points } = routes.get(id)!;
          return tables.some((table) => points.slice(1).some((point, i) => cutLine(points[i], point, grow(cardOf(table), -1))));
        }).length / relations.length;
      });
      const share = Math.max(...shares);
      if (share > 0) found.push(`${title}: ${share < 0.1 ? "a few" : share < 1 / 3 ? "some" : "many"} lines run through a table`);
    }
    await expectOnlyKnown("lines-through-tables", found);
  });

  /** Law: each relation can be told from the others: it has a line that no other one lies on, and says its kind there. */
  it("belong to one relation each", async () => {
    const found: string[] = [];
    for (const { title, diagram } of DIAGRAMS) {
      const [same, silent] = [new Set<string>(), new Set<string>()];
      for (const [detail, zoom] of [["overview", 1], ["keys", 1], ["full", 2]] as const) {
        const { scene, marks } = draw(diagram, zoom, { detail });
        const seen = new Set<string>();
        for (const { points } of scene.routes.values()) {
          const [way, back] = [JSON.stringify(points), JSON.stringify([...points].reverse())];
          if (seen.has(way) || seen.has(back)) same.add(detail);
          seen.add(way);
        }
        if (getTexts(marks).filter(({ text }) => /^[1N] ?: ?[1NM]$/.test(text)).length < (detail === "overview" ? 0 : diagram.relations.length)) silent.add(detail);
      }
      if (same.size > 0) found.push(`${title}: a line lies on another one (${[...same].join(", ")})`);
      if (silent.size > 0) found.push(`${title}: a line does not say its kind (${[...silent].join(", ")})`);
    }
    await expectOnlyKnown("lines-alike", found);
  });

  /** Law: a click on a line selects that line, or the brightest one if several lie there. A click beside all of them selects nothing. */
  it("can be clicked where they are drawn", async () => {
    const found = new Set<string>();
    let [onLines, elsewhere] = [0, 0];
    const states: [string, View["selection"]][] = [["nothing selected", { type: "none" }], ["a table selected", { type: "entity", entityId: "0" }], ["a line selected", { type: "relation", relationId: "r0" }]];
    for (const { diagram } of DIAGRAMS.filter(({ diagram: { entities } }) => entities.length < 40)) for (const [look, zoom] of [["30%", 0.3], ["60%", 0.6], ["100%", 1], ["200%", 2]] as const) {
      for (const [state, selection] of states) {
        const frame = draw(diagram, zoom, { selection });
        const lines = frame.scene.relations.map((relation) => ({ id: relation.id, line: findLine(frame, relation)! }));
        const cards = [...frame.cards.values()];
        const getLinesAt = (point: Point, distance: number) => {
          const spot = grow({ ...point, width: 0, height: 0 }, distance);
          return lines.filter(({ line }) => line.paths.some((path) => path.slice(1).some((to, k) => cutLine(path[k], to, spot))));
        };
        const report = (problem: string) => found.add(`${look}, ${state}: ${problem}`);
        for (const { line: { paths: [path] } } of lines) for (const i of range(path.length - 1)) for (const share of [0.2, 0.5, 0.8]) {
          const point = { x: path[i].x + (path[i + 1].x - path[i].x) * share, y: path[i].y + (path[i + 1].y - path[i].y) * share };
          if (cards.some((card) => cutLine(point, point, grow(card, 1)))) continue;
          onLines++;
          const under = getLinesAt(point, 0.5);
          const hit = frame.scene.hit(point.x, point.y);
          const selected = under.find(({ id }) => hit.type === "relation" && id === hit.relationId);
          if (hit.type !== "relation") report("a click on a line selects no line");
          else if (!selected && getLinesAt(point, 8).every(({ id }) => id !== hit.relationId)) report("a click on a line selects another one far away");
          else if (!selected) report("a click on a line selects another one close by");
          else if (under.some(({ line }) => getStrength(line) > getStrength(selected.line))) report("a click selects a faint line under a bright one");
        }
        for (const point of range(150).map((i) => ({ x: ((i % 15) + 0.5) * (frame.canvas.width / 15), y: (Math.floor(i / 15) + 0.5) * (frame.canvas.height / 10) }))) {
          if (cards.some((card) => contains(grow(card, 1), { ...point, width: 0, height: 0 })) || getLinesAt(point, 12).length > 0) continue;
          elsewhere++;
          if (frame.scene.hit(point.x, point.y).type !== "canvas") report("a click on the empty canvas selects something");
        }
      }
    }
    expectAtLeast(5000, "places on lines", onLines);
    expectAtLeast(5000, "empty places", elsewhere);
    await expectOnlyKnown("lines-clicked", [...found]);
  });
});
