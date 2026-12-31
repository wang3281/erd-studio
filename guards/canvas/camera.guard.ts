import { describe, expect, it } from "vitest";
import { makeDiagram, range } from "./catalogue";
import { contains } from "./picture";
import { intersect, type Box } from "./recorder";
import { expectAtLeast } from "../lib/known";
import { createRandom } from "../lib/random";
import { DEFAULT_VIEW, measureTable, moveCamera, openScene, stepZoom, turnWheel, type CameraMove, type Diagram, type Screen, type Table, type View, type Viewport } from "../product/canvas";

/** Common screens, from the smallest phone to 4K, upright and on the side. */
const DEVICES = [
  [320, 568], [360, 740], [390, 844], [412, 915], [568, 320], [844, 390], [768, 1024], [1024, 768], [1280, 720], [1366, 768], [1440, 900], [1920, 1080], [2560, 1440], [3840, 2160],
];

/**
 * The canvas on each screen, with the panels beside or below it and what floats on it:
 * the buttons, which need more rows the less room there is, the banner of a path
 * below or beside them, and in the corner the map, of which narrow screens only show the buttons.
 */
const SCREENS = DEVICES.flatMap(([deviceWidth, deviceHeight]) => [false, true].flatMap((withPanels) => [false, true].map((withBanner) => {
  const isBelow = deviceWidth <= 960 && !(deviceHeight <= 560 && deviceWidth >= 600);
  const width = !withPanels || isBelow ? deviceWidth : deviceWidth - (deviceWidth <= 960 ? 360 : 640);
  const height = Math.round((deviceHeight - 84) * (withPanels && isBelow ? 0.55 : 1));
  const rows = width >= 620 ? 1 : width >= 400 ? 2 : 3;
  const [cornerWidth, cornerHeight] = deviceWidth <= 720 ? [134, 37] : [202, 166];
  const screen: Screen = {
    width, height, top: 12 + rows * 44 - 8 + (withBanner && width < 960 ? 72 : 0),
    corner: { x: width - 12 - cornerWidth, y: height - 12 - cornerHeight, width: cornerWidth, height: cornerHeight },
  };
  return { title: `${width} x ${height}, ${screen.top} pixels covered at the top`, screen };
  // With less room than this between the buttons and the map there is no good place for a table.
}))).filter(({ screen }) => screen.corner!.y - screen.top >= 120);

const scatter = (tables: Table[], spread: number, from: number): Table[] => {
  const random = createRandom(spread);
  return tables.map((table) => ({ ...table, position: { x: from + random.below(spread), y: from + random.below(spread) } }));
};
const some = makeDiagram({ tables: 12, shape: "tree", seed: 21 });
const DIAGRAMS: Record<string, Diagram> = {
  "one small table": makeDiagram({ tables: 1, shape: "no relations", columns: 2, names: ["usual"] }),
  "one table of 500 columns": { relations: [], entities: makeDiagram({ tables: 1, shape: "no relations", names: ["usual"], columns: 0 }).entities.map((table) => ({
    ...table, height: 40 + 500 * 28, columns: range(500).map((i) => ({ id: `${i}`, name: `c${i}`, type: "int", nullable: true, isPrimaryKey: i < 2, isForeignKey: false })),
  })) },
  "one very wide table": makeDiagram({ tables: 1, shape: "no relations", names: ["as long as a database allows"], columns: 12 }),
  "twelve tables": some,
  "forty tables of 24 columns": makeDiagram({ tables: 40, shape: "layers", seed: 3, columns: 24, names: ["usual"] }),
  "tables of equal size in a row": { relations: [], entities: makeDiagram({ tables: 8, shape: "no relations", columns: 24, names: ["usual"], layout: "as a grid" }).entities.map((table, i) => ({ ...table, position: { x: i * 700, y: 0 } })) },
  "far from the origin": { ...some, entities: scatter(some.entities, 3000, -60_000) },
  "300 tables": makeDiagram({ tables: 300, shape: "tree", seed: 9 }),
};

/** Cards from small to larger than most screens, side by side. The names and the number of columns decide how large they are. */
const SIZES: Diagram = {
  relations: [],
  entities: [0, 4, 9, 20, 40].flatMap((columns, row) => [5, 25, 40, 55, 70].map((letters, i): Table => ({
    ...measureTable({
      id: `${row} ${i}`, name: "n".repeat(letters), comment: i % 2 ? "주문" : undefined, width: 0, height: 0,
      columns: range(columns).map((k) => ({ id: `${k}`, name: `c${k}`, type: "int", nullable: true, isPrimaryKey: k % 3 === 0, isForeignKey: false })), position: { x: 0, y: 0 },
    }), position: { x: i * 1100, y: row * 1300 },
  }))),
};
/** The first few of them, which changes how far away the view has to be, and with that how large they are drawn. */
const GROWING: Record<string, Diagram> = Object.fromEntries(range(24).map((i) => [`${i + 2} tables`, makeDiagram({ tables: i + 2, shape: "tree", seed: i })]));

const DETAILS = ["auto", "overview", "keys", "full"] as const;
const STARTS: Viewport[] = [DEFAULT_VIEW.viewport, { offsetX: 1e6, offsetY: -1e6, zoom: 0.1 }, { offsetX: -300, offsetY: 90, zoom: 3 }];

/** The cards as they are drawn with this view. */
function getCards(diagram: Diagram, viewport: Viewport, options: Partial<View>): { table: Table; card: Box }[] {
  const { zoom, offsetX, offsetY } = viewport;
  return openScene({ entities: diagram.entities, relations: [] }, { ...options, viewport }).tables.map((table) => ({
    table, card: { x: table.position.x * zoom + offsetX, y: table.position.y * zoom + offsetY, width: table.width * zoom, height: table.height * zoom },
  }));
}
const isFree = (box: Box, { width, height, top, corner }: Screen): boolean =>
  contains({ x: 0, y: top, width, height: height - top }, box, 0.5) && !(corner && intersect(corner, box));

describe("Fit", () => {
  /** Law: after it all tables can be seen, as large as possible, and nothing lies on them. */
  it("shows all tables beside the buttons", () => {
    const found = new Set<string>();
    for (const { title, screen } of SCREENS) for (const [name, diagram] of Object.entries({ ...DIAGRAMS, ...GROWING })) for (const detail of name in DIAGRAMS ? DETAILS : ["auto"] as const) {
      const views = STARTS.map((viewport) => moveCamera(diagram, { viewport, detail }, { kind: "fit" }, screen)!);
      expect(views[1], "where the view was before").toEqual(views[0]);
      expect(views[2], "where the view was before").toEqual(views[0]);
      const [viewport] = views;
      const cards = getCards(diagram, viewport, { detail }).map(({ card }) => card);
      const add = (problem: string) => found.add(`${name}, ${detail}, ${title}: ${problem}`);
      const isSmallest = viewport.zoom <= 0.1;
      if (!isSmallest && cards.some((card) => !contains({ x: 0, y: screen.top, width: screen.width, height: screen.height - screen.top }, card, 0.5))) add("a table is cut off or under the buttons");
      if (!isSmallest && cards.some((card) => screen.corner && intersect(screen.corner, card))) add("a table is under the map");
      const used = Math.max(
        (Math.max(...cards.map(({ x, width }) => x + width)) - Math.min(...cards.map(({ x }) => x))) / screen.width,
        (Math.max(...cards.map(({ y, height }) => y + height)) - Math.min(...cards.map(({ y }) => y))) / (screen.height - screen.top),
      );
      if (viewport.zoom < 1 && used < 0.5) add("half of the canvas or more stays empty both ways");
      // Seen from far away each domain has its box and its name, which belong to the picture as well.
      const { zoom, offsetX, offsetY } = viewport;
      const names = openScene({ ...diagram, relations: [] }, { viewport, detail }).domainBoxes.map(({ x, y, width }) => ({ x: x * zoom + offsetX, y: y * zoom + offsetY, width: width * zoom, height: 0 }));
      if (!isSmallest && names.some((box) => !contains({ x: 0, y: screen.top, width: screen.width, height: screen.height - screen.top }, box, 0.5))) add("a domain is cut off or under the buttons");
    }
    expect([...found].slice(0, 20)).toEqual([]);
  });
});

const headOf = ({ card, table }: { card: Box; table: Table }, zoom: number): Box => ({ ...card, height: Math.min(card.height, (table.comment ? 52 : 40) * zoom) });

/** Law: fitting some of the tables is the same as fitting a diagram that has no others, whether the rest is hidden or not asked for. */
it("Fit takes the tables that it is asked for", () => {
  for (const { screen } of SCREENS) for (const detail of DETAILS) for (const count of [1, 3, 11]) {
    const wanted = some.entities.filter((_, i) => i % 12 < count);
    const [ids, others] = [wanted.map(({ id }) => id), some.entities.filter((table) => !wanted.includes(table)).map(({ id }) => id)];
    const expected = moveCamera({ ...some, entities: wanted }, { detail }, { kind: "fit" }, screen);
    expect(moveCamera(some, { detail }, { kind: "fit", entityIds: ids }, screen), "some tables").toEqual(expected);
    expect(moveCamera(some, { detail, hiddenEntityIds: others }, { kind: "fit" }, screen), "the others hidden").toEqual(expected);
  }
});

describe("Jump to a table", () => {
  /** Law: wherever the view was and however large the table is, its name can be read then, clear of all that floats on the canvas. */
  it("shows its name", () => {
    const found = new Set<string>();
    let jumps = 0;
    for (const { title, screen } of SCREENS) for (const [name, diagram] of Object.entries({ ...DIAGRAMS, "tables of many sizes": SIZES })) for (const detail of DETAILS) for (const viewport of diagram === SIZES ? [STARTS[0]] : STARTS) {
      for (const { id } of diagram === SIZES ? SIZES.entities : diagram.entities.slice(0, 2)) {
        const next = moveCamera(diagram, { viewport, detail }, { kind: "entity", entityId: id }, screen)!;
        const target = getCards(diagram, next, { detail }).find(({ table }) => table.id === id)!;
        const head = headOf(target, next.zoom);
        jumps++;
        const add = (problem: string) => found.add(`${name}, ${detail}, ${title}: ${problem}`);
        // Of a name that is wider than the canvas, its middle is as good as any part.
        const visible = head.width > screen.width - 32 ? { ...head, x: Math.max(16, head.x), width: 1 } : head;
        if (!isFree(visible, screen)) add("the name is covered or cut off");
        if (next.zoom < 0.7) add("too small to read");
        // A table that was just added is brought into view at the zoom that is set.
        const revealed = moveCamera(diagram, { viewport, detail }, { kind: "reveal", entityId: id }, screen);
        const shown = headOf(getCards(diagram, revealed ?? viewport, { detail }).find(({ table }) => table.id === id)!, viewport.zoom);
        if (!isFree(shown.width > screen.width - 48 ? { ...shown, width: 1 } : shown, screen)) add("a new table is covered or cut off");
      }
    }
    expectAtLeast(5000, "jumps", jumps);
    expect([...found].slice(0, 20)).toEqual([]);
  });
});

describe("A click on a table", () => {
  /** Law: it only moves the view if the table is partly out of sight, no more than needed, and never twice. */
  it("moves the view as little as possible", () => {
    const found = new Set<string>();
    const random = createRandom(77);
    let clicks = 0;
    for (const { title, screen } of SCREENS) for (const [name, diagram] of Object.entries(DIAGRAMS)) for (const detail of DETAILS) for (const _ of range(6)) {
      const zoom = random.pick([0.1, 0.3, 0.6, 1, 1.5, 3]);
      const table = random.pick(diagram.entities);
      // The view is somewhere where the clicked place of the table is free.
      const at = { x: 1 + random.below(screen.width - 2), y: screen.top + 1 + random.below(screen.height - screen.top - 2) };
      if (screen.corner && intersect(screen.corner, { ...at, width: 0, height: 0 })) continue;
      const height = getCards(diagram, { offsetX: 0, offsetY: 0, zoom }, { detail }).find((other) => other.table.id === table.id)!.card.height;
      const point = { x: table.position.x + random.next() * table.width, y: table.position.y + (random.next() * height) / zoom };
      const viewport = { zoom, offsetX: at.x - point.x * zoom, offsetY: at.y - point.y * zoom };
      const move: CameraMove = { kind: "reveal", entityId: table.id, point };
      const next = moveCamera(diagram, { viewport, detail }, move, screen);
      const add = (problem: string) => found.add(`${name}, ${detail}, ${title}: ${problem}`);
      clicks++;
      const before = getCards(diagram, viewport, { detail }).find((other) => other.table.id === table.id)!.card;
      const isRoomy = contains({ x: 24, y: Math.max(24, screen.top + 16), width: screen.width - 48, height: screen.height - 24 - Math.max(24, screen.top + 16) }, before);
      const isAwayFromMap = !screen.corner || !intersect(screen.corner, before);
      if (!next) continue;
      if (next.zoom !== zoom) add("the zoom changes");
      if (isRoomy && isAwayFromMap) add("the view moves although the table was in full sight");
      const again = moveCamera(diagram, { viewport: next, detail }, move, screen);
      if (again && Math.hypot(again.offsetX - next.offsetX, again.offsetY - next.offsetY) > 0.01) add("a second click moves the view again");
      const clicked = { x: point.x * zoom + next.offsetX, y: point.y * zoom + next.offsetY, width: 0, height: 0 };
      if (!contains({ x: 0, y: screen.top, width: screen.width, height: screen.height - screen.top }, clicked)) add("the clicked place moves out of sight");
      const [wide, tall] = [before.width > screen.width - 48, before.height > screen.height - 24 - Math.max(24, screen.top + 16)];
      if (wide && Math.abs(next.offsetX - viewport.offsetX) > 25) add("a table that is wider than the canvas jumps to the side");
      if (tall && Math.abs(next.offsetY - viewport.offsetY) > 25) add("a table that is taller than the canvas jumps up or down");
    }
    expectAtLeast(5000, "clicks", clicks);
    expect([...found].slice(0, 20)).toEqual([]);
  });
});

describe("Zoom", () => {
  /** Law: the middle of the canvas stays where it is, and a place that was asked for comes there. */
  it("keeps the middle", () => {
    const random = createRandom(5);
    for (const { screen } of SCREENS) for (const viewport of STARTS) for (const zoom of [0.0001, 0.1, 0.37, 1, 3, 500]) {
      const middleOf = (view: Viewport) => ({ x: (screen.width / 2 - view.offsetX) / view.zoom, y: (screen.height / 2 - view.offsetY) / view.zoom });
      const zoomed = moveCamera(some, { viewport }, { kind: "zoom", zoom }, screen)!;
      expect(Math.hypot(middleOf(zoomed).x - middleOf(viewport).x, middleOf(zoomed).y - middleOf(viewport).y)).toBeLessThan(0.01);
      expect(zoomed.zoom).toBe(Math.min(3, Math.max(0.1, zoom)));
      const point = { x: random.below(1e6) - 5e5, y: random.below(1e6) - 5e5 };
      const moved = moveCamera(some, { viewport }, { kind: "point", ...point, zoom }, screen)!;
      expect(Math.hypot(middleOf(moved).x - point.x, middleOf(moved).y - point.y)).toBeLessThan(0.01);
    }
  });

  /** Law: + and − lead through the same steps to both ends, and each press changes the number that is shown. */
  it("goes in steps from end to end and back", () => {
    for (const start of range(291).map((i) => (i + 10) / 100)) for (const direction of [1, -1] as const) {
      let zoom = start;
      for (const _ of range(40)) {
        const next = stepZoom(zoom, direction);
        if (next === zoom) break;
        expect(Math.sign(Math.round(next * 100) - Math.round(zoom * 100)), `${zoom} to ${next}`).toBe(direction);
        zoom = next;
      }
      expect(zoom).toBe(direction === 1 ? 3 : 0.1);
    }
    const up = [0.1];
    while (stepZoom(up.at(-1)!, 1) !== up.at(-1)) up.push(stepZoom(up.at(-1)!, 1));
    const down = [3];
    while (stepZoom(down.at(-1)!, -1) !== down.at(-1)) down.push(stepZoom(down.at(-1)!, -1));
    expect(down.reverse()).toEqual(up);
    expectAtLeast(8, "steps", up.length);
  });

  /** Law: turning the wheel back undoes turning it, and no single event throws the view about. */
  it("follows the wheel both ways", () => {
    for (const mode of [0, 1, 2]) for (const delta of [0, 0.1, 1, 3, 4, 53, 100, 120, 240, 1200, 1e9]) {
      const [closer, further] = [turnWheel(1, -delta, mode), turnWheel(1, delta, mode)];
      expect(closer * further, `${delta}`).toBeCloseTo(1, 6);
      expect(closer, `${delta}`).toBeGreaterThanOrEqual(1);
      expect(closer, `${delta}`).toBeLessThan(1.5);
    }
  });
});
