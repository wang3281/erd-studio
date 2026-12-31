import { describe, expect, it } from "vitest";
import { CARDINALITIES, makeDiagram, range, SHAPES } from "./catalogue";
import { untilEnd } from "./ends";
import { contains } from "./picture";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { createRandom } from "../lib/random";
import { findFreePlace, getDomainKeys, LAYOUTS, openScene, type Diagram, type Table } from "../product/canvas";
import type { Box } from "./recorder";

const boxOf = ({ position: { x, y }, width, height }: Table): Box => ({ x, y, width, height });
const isApart = (a: Box, b: Box): boolean => a.x >= b.x + b.width || b.x >= a.x + a.width || a.y >= b.y + b.height || b.y >= a.y + a.height;
const placesOf = (tables: Table[]): string => JSON.stringify(tables.map(({ position }) => position));

/** The first two boxes that lie on each other. Sorted by their left edge, so that thousands take no time. */
function findOverlap<T extends Box>(boxes: readonly T[]): [T, T] | null {
  const sorted = [...boxes].sort((a, b) => a.x - b.x);
  for (let i = 0; i < sorted.length; i++) {
    for (let k = i + 1; k < sorted.length && sorted[k].x < sorted[i].x + sorted[i].width; k++) {
      if (!isApart(sorted[i], sorted[k])) return [sorted[i], sorted[k]];
    }
  }
  return null;
}

/** The box and the label around each domain, as the canvas shows them for all domains. */
const getDomainBoxes = ({ entities, relations }: Diagram) =>
  openScene({ entities, relations }, { detail: "full", domains: [...new Set(getDomainKeys(entities))] }).domainBoxes;

const DIAGRAMS = Object.keys(SHAPES).flatMap((shape) => [0, 1, 2, 30, 300].map((tables) => ({
  title: `${tables} tables, ${shape}`, shape, tables, diagram: makeDiagram({ tables, shape, columns: 12, seed: tables + 7 }),
})));

describe.each(Object.entries(LAYOUTS))("Tables %s", (name, { arrange, lengths, counts }) => {
  const run = (diagram: Diagram, options?: Record<string, number>) => untilEnd(() => arrange(diagram, options));

  /** Law: arranging moves the tables and changes nothing else. All of them get a place of their own. */
  it("get places apart from each other", () => {
    expectAtLeast(50, "diagrams", DIAGRAMS.length);
    for (const { title, diagram } of DIAGRAMS) {
      const placed = run(diagram);
      expect(placed.map((table) => ({ ...table, position: null })), title).toEqual(diagram.entities.map((table) => ({ ...table, position: null })));
      expect(placed.every(({ position: { x, y } }) => Number.isFinite(x) && Number.isFinite(y)), `${title}: finite`).toBe(true);
      expect(findOverlap(placed.map(boxOf)), `${title}: overlap`).toBeNull();
    }
  });

  /** Law: the places come from the tables, their sizes and their relations. Nothing else plays a part. */
  it("depend on nothing but the diagram", () => {
    for (const { title, diagram: { entities, relations } } of DIAGRAMS) {
      const expected = placesOf(run({ entities, relations }));
      const elsewhere = entities.map((table, i) => ({ ...table, position: { x: 5000 - table.position.y * 3, y: i * -17 } }));
      expect(placesOf(run({ entities: elsewhere, relations })), `${title}: where the tables were`).toBe(expected);
      const more = [...relations, ...relations.map((relation) => ({ ...relation, id: `${relation.id} again` }))];
      expect(placesOf(run({ entities, relations: more })), `${title}: each relation twice`).toBe(expected);
      const alone = entities.map(({ id }) => ({ ...relations[0], id: `${id} alone`, sourceEntityId: id, targetEntityId: id }));
      expect(placesOf(run({ entities, relations: [...relations, ...alone] })), `${title}: relations of a table with itself`).toBe(expected);
    }
  });

  /** Law: an id is only a name. Whatever characters it has, the picture is the same. */
  it("do not depend on how ids are spelled", () => {
    const signs = range(95).map((i) => String.fromCharCode(32 + i)).filter((sign) => !/[a-z0-9]/i.test(sign));
    const separators = [...signs, ...signs.flatMap((a) => signs.map((b) => a + b)), "\n", "\0", "가", "😀"];
    const spellings: [string, (id: string) => string][] = [
      ...separators.flatMap((separator): [string, (id: string) => string][] => [
        [`with ${JSON.stringify(separator)} before a letter`, (id) => `${id}${separator}x`],
        [`with ${JSON.stringify(separator)} between numbers`, (id) => `7${separator}${id}`],
      ]),
      ["names that every object has", (id) => ["constructor", "__proto__", "toString", "valueOf", "hasOwnProperty"][Number(id)] ?? id],
      ["numbers in falling order", (id) => String(100 - Number(id))],
      ["very long", (id) => id.padStart(5000, "x")],
      ["empty for one of them", (id) => (id === "0" ? "" : id)],
    ];
    for (const shape of ["ring", "rings that share tables", "tree"]) {
      const { entities, relations } = makeDiagram({ tables: 5, shape });
      const expected = placesOf(run({ entities, relations }));
      let current = "";
      const different = untilEnd(() => spellings.filter(([title, spell]) => {
        current = `${shape}, ids ${title}`;
        return expected !== placesOf(arrange({
          entities: entities.map((table) => ({ ...table, id: spell(table.id) })),
          relations: relations.map((relation) => ({ ...relation, sourceEntityId: spell(relation.sourceEntityId), targetEntityId: spell(relation.targetEntityId) })),
        }));
      }), () => current);
      expect(different.map(([title]) => title), `${shape}: other places for ids`).toEqual([]);
    }
    expectAtLeast(2000, "spellings", spellings.length);
  });

  /** Law: a setting does the same for one table as for many, and no number makes a place that is none. */
  it("follow each setting", () => {
    const corner = (tables: Table[]) => ({ x: Math.min(...tables.map(({ position }) => position.x)), y: Math.min(...tables.map(({ position }) => position.y)) });
    const settings = [
      ...lengths.flatMap((key) => [0, 1, 37.5, 1000].map((value) => [key, value] as const)),
      ...counts.flatMap((key) => [0, -1, 0.5, 1, 2.7, 3, 1e9, Infinity, -Infinity, NaN].map((value) => [key, value] as const)),
    ];
    for (const [key, value] of settings) {
      const corners = DIAGRAMS.filter(({ tables }) => tables > 0 && tables <= 30).map(({ title, diagram }) => {
        const placed = run(diagram, { [key]: value });
        expect(placed.every(({ position: { x, y } }) => Number.isFinite(x) && Number.isFinite(y)), `${title}, ${key} ${value}: finite`).toBe(true);
        expect(findOverlap(placed.map(boxOf)), `${title}, ${key} ${value}: overlap`).toBeNull();
        return corner(placed);
      });
      for (const each of corners) expect(each, `${key} ${value}: where the first table is, with one table and with many`).toEqual(corners.at(-1));
    }
    expect(settings.length > 0 || name === "by domain").toBe(true);
  });
});

/** Law: from left to right is the same as from top to bottom, with width and height exchanged. */
it("Both directions of the automatic layout are mirror images", () => {
  const turn = (table: Table): Table => ({ ...table, width: table.height, height: table.width, position: { x: table.position.y, y: table.position.x } });
  for (const { title, diagram } of DIAGRAMS) {
    const down = LAYOUTS["from top to bottom"].arrange({ ...diagram, entities: diagram.entities.map(turn) }).map(turn);
    expect(placesOf(down), title).toBe(placesOf(LAYOUTS["from left to right"].arrange(diagram)));
  }
});

/** Law: a table comes after the ones it refers to, whichever way the relation is written down. */
it("The automatic layout puts tables below the ones they refer to", async () => {
  const found: string[] = [];
  for (const cardinality of CARDINALITIES) {
    const wrong = ["chain", "star", "tree", "layers", "several between the same two"].filter((shape) => {
      const diagram = makeDiagram({ tables: 30, shape, cardinalities: [cardinality] });
      const top = new Map(LAYOUTS["from top to bottom"].arrange(diagram).map(({ id, position }) => [id, position.y]));
      expectAtLeast(20, "relations", diagram.relations.length);
      return diagram.relations.some(({ sourceEntityId, targetEntityId }) =>
        cardinality === "1:N" ? top.get(sourceEntityId)! >= top.get(targetEntityId)! : top.get(targetEntityId)! >= top.get(sourceEntityId)!);
    });
    if (wrong.length > 0) found.push(`${cardinality}: the table that is referred to is below the other one (${wrong.join(", ")})`);
  }
  await expectOnlyKnown("layout-order", found);
});

/** Law: tables of one domain lie in one box with a label, and no other table or box reaches into it. */
it("Domains lie side by side", () => {
  for (const { title, diagram } of DIAGRAMS) {
    const entities = LAYOUTS["by domain"].arrange(diagram);
    const boxes = getDomainBoxes({ ...diagram, entities });
    expect(findOverlap(boxes), title).toBeNull();
    const keys = getDomainKeys(entities);
    expect(entities.every((table, i) => boxes.some((box) => box.key === keys[i] && contains(box, boxOf(table)))), `${title}: each table is in the box of its domain`).toBe(true);
  }
});

/** Tables where a person could have put them. */
const ARRANGEMENTS: Record<string, (tables: Table[]) => Table[]> = {
  ...Object.fromEntries(Object.entries(LAYOUTS).map(([name, { arrange }]) => [name, (entities: Table[]) => arrange({ entities, relations: [] })])),
  "in one row": (tables) => tables.map((table, i) => ({ ...table, position: { x: i * 900, y: 0 } })),
  "in one column": (tables) => tables.map((table, i) => ({ ...table, position: { x: 0, y: i * 900 } })),
  "all in one place": (tables) => tables.map((table) => ({ ...table, position: { x: 80, y: 80 } })),
  "far to the upper left": (tables) => tables.map((table, i) => ({ ...table, position: { x: -90_000 + i * 700, y: -80_000 - i * 300 } })),
  "a long way from each other": (tables) => tables.map((table, i) => ({ ...table, position: { x: (i % 2) * 1e6, y: i * 1e6 } })),
  "scattered": (tables) => {
    const random = createRandom(tables.length);
    return tables.map((table) => ({ ...table, position: { x: random.below(4000) - 1000, y: random.below(4000) - 1000 } }));
  },
};

describe("A new table", () => {
  const start = (count: number) => makeDiagram({ tables: count, shape: "no relations", seed: count }).entities;

  /** Law: a new table lies on no other, and not far from them. */
  it.each(Object.entries(ARRANGEMENTS))("finds a free place where tables are arranged %s", (_, arrange) => {
    for (const count of [0, 1, 2, 3, 4, 5, 9, 30, 300]) {
      const tables = arrange(start(count));
      for (const table of start(12).slice(count > 30 ? 9 : 0)) {
        const position = untilEnd(() => findFreePlace(tables, table));
        const added = { ...table, position };
        const boxes = tables.map(boxOf);
        expect(tables.find((other) => !isApart(boxOf(added), boxOf(other)))?.name, `after ${tables.length} tables`).toBeUndefined();
        const away = Math.min(0, ...boxes.map((box) => Math.max(box.x - position.x - table.width, position.x - box.x - box.width, box.y - position.y - table.height, position.y - box.y - box.height)));
        expect(away, `far from the ${tables.length} tables`).toBeLessThan(1000);
        tables.push(added);
      }
    }
  });

  /** Law: a table whose size is not known yet, or makes no sense, gets a place as well. */
  it("gets a place whatever its size is", () => {
    // A size below zero can cancel out the gap between two tables, so there are many of them.
    const sizes = [undefined, NaN, 0, 0.5, 40, 1e6, 1e300, Infinity, -Infinity, -1e300, -1e6, ...range(40).map((i) => -10 * i - 10)];
    for (const [name, arrange] of Object.entries(ARRANGEMENTS)) for (const count of [1, 2, 7, 30]) {
      const tables = arrange(start(count));
      let current = "";
      untilEnd(() => {
        for (const size of sizes) for (const [width, height] of [[size, 40], [220, size], [size, size]]) {
          current = `${count} tables ${name}, new one ${width} x ${height}`;
          const { x, y } = findFreePlace(tables, width === undefined || height === undefined ? undefined : { width, height });
          expect(Number.isFinite(x) && Number.isFinite(y), current).toBe(true);
        }
      }, () => current);
    }
  });

  /** Law: the time to find a place has nothing to do with how large the other tables are. Files can hold any number. */
  it("gets a place beside tables of any size", () => {
    const sizes = range(13).map((i) => 1000 * 10 ** i);
    let current = "";
    untilEnd(() => {
      for (const width of sizes) for (const height of sizes) for (const count of [1, 2, 3, 6]) {
        current = `${count} tables, one is ${width} x ${height}`;
        const [first, ...others] = LAYOUTS["as a grid"].arrange({ entities: start(count + 1), relations: [] });
        const tables = [{ ...first, width, height }, ...others.map((table) => ({ ...table, position: { x: table.position.x + width, y: table.position.y } }))];
        const added = { ...others[0], position: findFreePlace(tables, others[0]) };
        expect(tables.every((table) => isApart(boxOf(added), boxOf(table))), current).toBe(true);
      }
    }, () => current);
  });

  /** Law: the box of a new domain keeps clear of the boxes that are there. */
  it("starts a new domain beside the others", async () => {
    const found: string[] = [];
    for (const { title, diagram } of DIAGRAMS.filter(({ tables }) => tables > 0)) {
      const tables = LAYOUTS["by domain"].arrange(diagram);
      const [table] = start(1);
      tables.push({ ...table, id: "new", domain: "a domain that no other table has", position: findFreePlace(tables, table) });
      const overlap = findOverlap(getDomainBoxes({ entities: tables, relations: [] }));
      if (overlap) found.push(`${title}: the box of the new domain lies on the box of another one`);
    }
    await expectOnlyKnown("layout-new-domain", found);
  });
});
