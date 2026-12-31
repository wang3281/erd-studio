import { describe, expect, it } from "vitest";
import { canvases, range, SHAPES } from "./catalogue";
import { RecordingCanvas } from "./recorder";
import { expectSteadyGrowth } from "../lib/growth";
import { createRandom } from "../lib/random";
import { DEFAULT_VIEW, drawPicture, findFreePlace, getDomainKeys, LAYOUTS, LIMITS, measureTable, moveCamera, openScene, openSession, reopenFromLink, type Diagram, type Relation, type Table, type View } from "../product/canvas";

type Place = (i: number) => { x: number; y: number };
const PLACES: Record<string, Place> = {
  "in rows": (i) => ({ x: (i % 40) * 320, y: Math.floor(i / 40) * 220 }),
  "in one row": (i) => ({ x: i * 320, y: 0 }),
  "in one column": (i) => ({ x: 0, y: i * 220 }),
  "in steps": (i) => ({ x: i * 40, y: i * 30 }),
  "in one place": () => ({ x: 0, y: 0 }),
};

/** Tables of the same size and with the same columns, so that nothing but their number makes the work grow. */
function makeLarge(tables: number, shape: string, place = PLACES["in rows"], domainOf?: (i: number) => string): Diagram {
  const column = (id: string) => ({ id, name: id, type: "int", nullable: true, isPrimaryKey: id === "id", isForeignKey: id !== "id" });
  const columns = [column("id"), column("a"), column("b")];
  const entities = range(tables).map((i): Table => ({ id: `${i}`, name: `table_${i}`, domain: domainOf?.(i), columns, position: place(i), width: 220, height: 124 }));
  const relations = SHAPES[shape](tables, createRandom(tables)).map(([from, to], i): Relation => ({
    id: `r${i}`, sourceEntityId: `${from}`, sourceColumnId: i % 2 ? "a" : "b", targetEntityId: `${to}`, targetColumnId: "id", cardinality: "N:1", source: "ddl",
  }));
  return { entities, relations };
}

/** Files list tables and relations in any order, and what is quick in one can take for ever in the other. */
const ORDERS: Record<string, (diagram: Diagram) => Diagram> = {
  "as they refer to each other": (diagram) => diagram,
  "with the last relation first": ({ entities, relations }) => ({ entities, relations: [...relations].reverse() }),
  "with the last table first": ({ entities, relations }) => ({ entities: [...entities].reverse(), relations }),
};

describe("Arranging tables takes longer in step with their number", () => {
  for (const [name, { arrange }] of Object.entries(LAYOUTS)) {
    it.each(Object.keys(SHAPES))(`${name}, %s`, (shape) => {
      for (const [order, sort] of Object.entries(ORDERS)) expectSteadyGrowth(`Tables ${name}, ${shape}, ${order}`, (size) => sort(makeLarge(size, shape)), (diagram) => arrange(diagram), LIMITS.tables);
    });
    /** The same with as many relations as there can be between a few tables. */
    it(`${name}, each to all before it`, () => {
      for (const [order, sort] of Object.entries(ORDERS)) expectSteadyGrowth(`Relations ${name}, ${order}`, (size) => {
        const { entities, relations } = makeLarge(Math.ceil(Math.sqrt(size * 2)), "no relations");
        const pairs = entities.flatMap((_, i) => range(i).map((k) => [i, k]));
        return sort({ entities, relations: [...relations, ...pairs.map(([from, to], i): Relation => ({ id: `r${i}`, sourceEntityId: `${from}`, sourceColumnId: "a", targetEntityId: `${to}`, targetColumnId: "id", cardinality: "N:1", source: "ddl" }))] });
      }, (diagram) => arrange(diagram), LIMITS.relations);
    });
  }
  it.each([["one domain for each table", (i: number) => `d${i}`], ["few domains", (i: number) => `d${i % 7}`], ["one domain", () => "d"]])("by domain, %s", (_, domainOf) => {
    expectSteadyGrowth("Tables by domain", (size) => makeLarge(size, "random", undefined, domainOf), (diagram) => LAYOUTS["by domain"].arrange(diagram), LIMITS.tables);
  });

  /** Law: there is no number of tables at which it stops working. */
  it.each(Object.entries(LAYOUTS))("%s, far beyond what the app opens", (_, { arrange }) => {
    // JavaScript cannot call a function with more than about 125,000 arguments, a limit that no input should come near.
    expect(arrange(makeLarge(130_000, "no relations", undefined, () => "d")).length).toBe(130_000);
  });
});

it.each(Object.entries(PLACES))("Finding a free place takes longer in step with the number of tables, %s", (_, place) => {
  expectSteadyGrowth("A free place", (size) => makeLarge(size, "no relations", place).entities, (tables) => findFreePlace(tables, { width: 220, height: 124 }), LIMITS.tables);
});

const WINDOW = { width: 1200, height: 800 };

/** Everything else that the app works out for a whole diagram. */
const WORK: Record<string, (diagram: Diagram) => unknown> = {
  "sizes of cards": ({ entities }) => entities.map((table) => measureTable({ ...table })),
  "domains": ({ entities }) => getDomainKeys(entities),
  "boxes of domains": (diagram) => openScene(diagram, { viewport: { offsetX: 0, offsetY: 0, zoom: 0.2 } }),
  "a domain that is chosen": (diagram) => openScene(diagram, { domains: getDomainKeys(diagram.entities).slice(0, 1) }),
  "a path between two tables": (diagram) => openScene(diagram, { path: { fromId: "0", toId: `${diagram.entities.length - 1}` } }),
  "all that is three steps away": (diagram) => openScene(diagram, { selection: { type: "entity", entityId: "0" }, depth: 3 }),
  "half of the tables hidden": (diagram) => openScene(diagram, { hiddenEntityIds: diagram.entities.filter((_, i) => i % 2).map(({ id }) => id) }),
  "a view of all tables": (diagram) => moveCamera(diagram, {}, { kind: "fit" }, { ...WINDOW, top: 0, corner: null }),
  "a link with half of the tables hidden": (diagram) => reopenFromLink(diagram, { ...DEFAULT_VIEW, hiddenEntityIds: diagram.entities.filter((_, i) => i % 2).map(({ id }) => id) }, WINDOW),
  "a picture": (diagram) => drawPicture(diagram, "arrow", (width, height) => new RecordingCanvas(width, height, false)),
  "the next change": (diagram) => {
    const show = openSession();
    show(diagram, "keys", new Set());
    return range(5).map((i) => show({ ...diagram, entities: diagram.entities.map((table, k) => (k === i ? { ...table, position: { x: 7, y: 7 } } : table)) }, "keys", new Set()));
  },
};
const KINDS: Record<string, (i: number) => Partial<Table>> = {
  "with different names": () => ({}), "with one name for all": () => ({ name: "same" }), "each in its own domain": (i) => ({ domain: `d${i}` }), "in one domain": () => ({ domain: "d" }),
  "with names that begin alike": (i) => ({ name: `app_module_part_${i}` }),
};
it.each(Object.entries(WORK))("%s: takes longer in step with the number of tables", (what, run) => {
  for (const [kind, change] of Object.entries(KINDS)) expectSteadyGrowth(`${what}, tables ${kind}`, (size) => {
    const { entities, relations } = makeLarge(size, "chain");
    return { relations, entities: entities.map((table, i) => ({ ...table, ...change(i) })) };
  }, run, LIMITS.tables);
});

/** What a text can be made of. Lines are broken at some of these, and others take two characters. */
const LETTERS = { letters: "a", capitals: "Aa", underscores: "_", "words with underscores": "word_", Hangul: "가", emoji: "😀", spaces: " ", dots: ".", digits: "1", percent: "%" };
it.each(Object.entries(LETTERS))("Names of many %s take as long as they are", (title, letter) => {
  for (const [what, run] of Object.entries(WORK)) expectSteadyGrowth(`${what}, names of ${title}`, (size) => {
    const text = (i: number) => `${letter.repeat(size / letter.length)}${i}`;
    const { entities, relations } = makeLarge(6, "chain");
    return { relations, entities: entities.map((table, i) => ({ ...table, name: text(i), comment: text(i), domain: text(i % 2), columns: table.columns.map((column, k) => ({ ...column, name: text(k), type: text(k) })) })) };
  }, run, 50_000);
});

/** Opens a diagram and draws a frame, and clicks on it. */
function show(diagram: Diagram, zoom: number, options: Partial<View> = {}, size = WINDOW): number {
  const canvas = new RecordingCanvas(size.width, size.height, false);
  canvases.helpers.length = 0;
  const scene = openScene(diagram, { viewport: { offsetX: 40, offsetY: 40, zoom }, ...options });
  scene.drawDashes(canvas.context, size, scene.draw(canvas.context, size));
  scene.hit(size.width / 2, size.height / 2);
  return canvas.context.work + canvases.helpers.reduce((sum, { context }) => sum + context.work, 0);
}

describe("Showing a diagram takes longer in step with", () => {
  for (const [name, place] of Object.entries(PLACES)) {
    // With the most tables and lines that the app takes, a line that has to go past many rows looks at every table. That is little work, but more than in step.
    it.each([["random", LIMITS.tables], ["star", LIMITS.tables], ["each to the five before it", LIMITS.tables / 2]] as const)(`the number of tables ${name}, %s`, (shape, largest) => {
      expectSteadyGrowth(`Tables ${name}, ${shape}`, (size) => makeLarge(size, shape, place), (diagram) => show(diagram, 1), largest);
    });
  }
  it.each([0.1, 0.3, 0.6, 1.5])("the number of tables that are in sight, at zoom %d", (zoom) => {
    expectSteadyGrowth(`Tables at ${zoom}`, (size) => makeLarge(size, "random"), (diagram) => show(diagram, zoom, {}, { width: 12_800 * zoom, height: 11_000 * zoom }), LIMITS.tables);
  });
  it.each([["one after the other", (i: number) => [`${i % 3}`, `${i % 5}`]], ["all on one table", (i: number) => ["0", `${i % 5}`]], ["on one column", () => ["0", "1"]]] as const)("the number of relations, %s", (_, ends) => {
    expectSteadyGrowth("Relations", (size) => {
      const diagram = makeLarge(5, "no relations");
      return { ...diagram, relations: range(size).map((i): Relation => ({ id: `r${i}`, sourceEntityId: ends(i)[0], sourceColumnId: "a", targetEntityId: ends(i)[1], targetColumnId: "id", cardinality: "N:1", source: "ddl" })) };
    }, (diagram) => show(diagram, 1, { selection: { type: "entity", entityId: "0" } }), LIMITS.relations);
  });
  it.each(["overview", "keys", "full"] as const)("the number of columns, %s", (detail) => {
    expectSteadyGrowth(`Columns, ${detail}`, (size) => {
      const { entities, relations } = makeLarge(60, "random");
      const columns = range(size).map((i) => ({ id: i ? `${i}` : "id", name: `column_${i}`, type: "varchar(255)", nullable: true, isPrimaryKey: i === 0, isForeignKey: false }));
      return { relations, entities: entities.map((table) => ({ ...table, columns: [...columns, ...table.columns.slice(1)], height: size * 28 + 96 })) };
    }, (diagram) => show(diagram, 0.5, { detail }), LIMITS.columns);
  });
});

/** The same in the other direction: the number of calls does not depend on the machine at all. */
describe("The canvas is asked", () => {
  /** Law: what is out of sight costs nothing. */
  it.each([0.5, 1, 1.5])("for nothing that is out of sight, at zoom %d", (zoom) => {
    for (const shape of ["random", "ring", "each to the five before it"]) for (const options of [{}, { hoveredRelationId: "r1" }]) {
      const [few, many] = [400, 1600].map((tables) => show({ ...makeLarge(tables, shape, (i) => ({ x: (i % 20) * 320, y: Math.floor(i / 20) * 220 })) }, zoom, options));
      const far = makeLarge(1600, "no relations", (i) => (i < 400 ? { x: (i % 20) * 320, y: Math.floor(i / 20) * 220 } : { x: 1e6 + i * 300, y: 1e6 }));
      const near = { entities: far.entities.slice(0, 400), relations: [] };
      expect(show(far, zoom, options), "tables far away").toBe(show(near, zoom, options));
      expect(many, `${shape}: 1600 tables, of which no more are in sight than of 400`).toBeLessThan(few * 2.5);
    }
  });

  /** Law: an empty part of the canvas costs next to nothing, whether on a large screen or in a picture. */
  it("for little where nothing is", () => {
    for (const zoom of [0.1, 0.25, 0.3, 0.5, 1, 2, 3]) {
      const diagram = makeLarge(4, "chain");
      const [small, large] = [1, 4].map((times) => show(diagram, zoom, {}, { width: 1600 * times, height: 1600 * times }));
      expect(large - small, `${zoom}: 16 times the canvas`).toBeLessThan(small * 8);
    }
    const drawApart = (distance: number) => {
      canvases.helpers.length = 0;
      const diagram = makeLarge(2, "chain", (i) => ({ x: i * distance, y: i * distance }));
      const canvas = drawPicture(diagram, "arrow", (width, height) => new RecordingCanvas(width, height, false))!;
      return canvas.context.work + canvases.helpers.reduce((sum, { context }) => sum + context.work, 0);
    };
    expect(drawApart(3200), "a picture of two tables further apart").toBeLessThan(drawApart(400) * 8);
  });

  /** Law: a long text costs as much as its length, not as the square of it. */
  it("for long names no more than their length", () => {
    for (const [title, letter] of Object.entries(LETTERS)) for (const part of ["name", "comment", "domain", "column", "type"] as const) for (const [zoom, detail] of [[0.3, "auto"], [0.7, "auto"], [1.5, "auto"], [0.2, "full"]] as const) {
      const [short, long] = [2_000, 8_000].map((length) => {
        const text = letter.repeat(length / letter.length);
        const { entities, relations } = makeLarge(2, "chain");
        const lengthen = (table: Table): Table => ({
          ...table, ...(part === "name" || part === "comment" || part === "domain" ? { [part]: text } : {}),
          columns: table.columns.map((column) => ({ ...column, ...(part === "column" ? { name: text } : part === "type" ? { type: text } : {}) })),
        });
        const [table, ...others] = entities;
        const base = { relations, entities: [lengthen(table), ...others] };
        return show(base, zoom, { detail }) + show(base, zoom, { detail, selection: { type: "relation", relationId: "r0" } });
      });
      expect(long, `${part} of 8000 ${title} at ${zoom}, ${detail}`).toBeLessThan(short * 8);
    }
  });
});
