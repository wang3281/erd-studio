import { describe, expect, it } from "vitest";
import { CARDINALITIES, makeDiagram, range, SHAPES, ZOOMS } from "./catalogue";
import { draw, type Frame } from "./frame";
import { contains, getContrast, getPartsIn, getStrength, getTexts } from "./picture";
import { RecordingCanvas, type Box, type Mark } from "./recorder";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { createRandom } from "../lib/random";
import { getDomainKeys, measureTable, openScene, openSession, type Column, type Diagram, type Relation, type Table, type View } from "../product/canvas";

const DIAGRAMS = ["tree", "rings that share tables", "random"].map((shape, i) => ({ shape, diagram: makeDiagram({ tables: 14, shape, seed: 30 + i }) }));

const isSameBox = (a: Box, b: Box): boolean => (["x", "y", "width", "height"] as const).every((side) => Math.abs(a[side] - b[side]) < 0.01);

/** The first difference that a person could see between two pictures. */
function findDifference(a: readonly Mark[], b: readonly Mark[]): string | null {
  const say = (mark: Mark | undefined) => (mark ? `${mark.kind} ${mark.text} ${mark.color} ${mark.alpha} at ${Object.values(mark.box).map(Math.round)}` : "nothing");
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const [one, other] = [a.at(i), b.at(i)];
    const isSame = one && other && one.kind === other.kind && one.text === other.text && one.color === other.color && Math.abs(one.alpha - other.alpha) < 0.001 && isSameBox(one.box, other.box);
    if (!isSame) return `${say(one)} or ${say(other)}`;
  }
  return null;
}

/** Everything that can be selected or filtered, by kind. */
const CHOICES: [string, (diagram: Diagram) => Partial<View>][] = [
  ["a table", () => ({ selection: { type: "entity", entityId: "3" } })],
  ["a column", ({ entities }) => ({ selection: { type: "column", entityId: "3", columnId: entities[3].columns[0].id } })],
  ["a relation", () => ({ selection: { type: "relation", relationId: "r3" } })],
  ["a path", () => ({ path: { fromId: "3", toId: "9" } })],
  ["the start of a path", () => ({ path: { fromId: "3", toId: null } })],
  ["a domain", ({ entities }) => ({ domains: [getDomainKeys(entities)[3]] })],
];

describe("The view", () => {
  /** Law: a table or relation that is not on the canvas cannot be the reason why others are dimmed. */
  it("is not dimmed by something that is not there", () => {
    const missing: [string, Partial<View>][] = [
      ["table", { selection: { type: "entity", entityId: "gone" } }], ["column", { selection: { type: "column", entityId: "gone", columnId: "gone" } }],
      ["relation", { selection: { type: "relation", relationId: "gone" } }], ["start of a path", { path: { fromId: "gone", toId: "1" } }],
      ["end of a path", { path: { fromId: "1", toId: "gone" } }], ["hidden table", { hiddenEntityIds: ["gone"] }],
    ];
    let guesses = 0;
    for (const { shape, diagram } of DIAGRAMS) for (const zoom of [0.3, 0.8, 1.5]) {
      const plain = draw(diagram, zoom).marks;
      for (const [what, options] of missing) expect(findDifference(draw(diagram, zoom, options).marks, plain), `${shape}, ${zoom}: a ${what} that is gone`).toBeNull();
      const quiet = draw(diagram, zoom, { showInferred: false }).marks;
      for (const { id, source } of diagram.relations.filter(({ source }) => source === "inferred" || source === "ai")) {
        guesses++;
        for (const options of [{ selection: { type: "relation" as const, relationId: id } }, { hoveredRelationId: id }]) {
          expect(findDifference(draw(diagram, zoom, { showInferred: false, ...options }).marks, quiet), `${shape}, ${zoom}: a relation from ${source} that is switched off`).toBeNull();
        }
      }
    }
    expectAtLeast(20, "relations that can be switched off", guesses);
  });

  /** Law: what the app says about the diagram comes from the diagram, not from how it is looked at. */
  it("does not change which path joins two tables", () => {
    let joined = 0;
    for (const { shape, diagram } of DIAGRAMS) for (const [fromId, toId] of [["1", "2"], ["3", "9"], ["0", "13"], ["5", "5"]]) {
      const path = { fromId, toId };
      const expected = openScene(diagram, { path }).joinPath;
      if (expected) joined++;
      const others: Partial<View>[] = [
        ...ZOOMS.map((zoom) => ({ viewport: { offsetX: 0, offsetY: 0, zoom } })), ...(["overview", "keys", "full"] as const).map((detail) => ({ detail })),
        { isAddingRelation: true }, { notation: "crow" }, { theme: "dark" }, { hiddenEntityIds: range(14).map(String).filter((id) => id !== fromId && id !== toId) },
        { depth: 3 }, ...CHOICES.filter(([name]) => !name.includes("path")).map(([, choose]) => choose(diagram)),
      ];
      for (const options of others) {
        expect(openScene(diagram, { ...options, path }).joinPath?.order ?? null, `${shape}, ${fromId} to ${toId}, ${JSON.stringify(options).slice(0, 80)}`).toEqual(expected?.order ?? null);
      }
    }
    expectAtLeast(6, "paths", joined);
  });

  /** Law: what is selected stays bright with all that is as many steps away as was asked for, and the rest is dimmed. */
  it("brightens what belongs to the selection", () => {
    let dimmed = 0;
    for (const { shape, diagram } of DIAGRAMS) for (const showInferred of [true, false]) for (const hiddenEntityIds of [[], ["2", "7"]]) {
      const isThere = (id: string) => !hiddenEntityIds.includes(id);
      // Hiding a table takes it off the canvas. It still joins the tables on both sides of it.
      const joining = diagram.relations.filter(({ source }) => showInferred || source === "ddl" || source === "manual");
      /** The tables that can be reached from one, by the number of steps to them. */
      const getSteps = (from: string) => {
        const steps = new Map([[from, 0]]);
        for (const [id, count] of steps) for (const { sourceEntityId: a, targetEntityId: b } of joining) {
          for (const [near, next] of [[a, b], [b, a]]) if (near === id && !steps.has(next)) steps.set(next, count + 1);
        }
        return steps;
      };
      for (const { id: entityId } of diagram.entities.filter(({ id }) => isThere(id))) {
        const steps = getSteps(entityId);
        for (const depth of [1, 2, 3]) {
          const { highlighted } = openScene(diagram, { showInferred, hiddenEntityIds, depth, selection: { type: "entity", entityId } });
          expect([...highlighted!.entityIds].filter(isThere).sort(), `${shape}: ${depth} steps from ${entityId}`).toEqual([...steps].filter(([id, count]) => count <= depth && isThere(id)).map(([id]) => id).sort());
        }
        const other = String((Number(entityId) * 5 + 3) % 14);
        if (!isThere(other)) continue;
        const { joinPath } = openScene(diagram, { showInferred, path: { fromId: entityId, toId: other } });
        expect(joinPath ? joinPath.order.length - 1 : undefined, `${shape}: from ${entityId} to ${other}`).toBe(steps.get(other));
        for (const [i, id] of (joinPath?.order ?? []).entries()) expect(steps.get(id), `${shape}: from ${entityId} to ${other}, a table on the way`).toBe(i);
      }
      const { scene, marks, cards } = draw(diagram, 1, { showInferred, hiddenEntityIds, selection: { type: "entity", entityId: "3" } });
      for (const { id, name } of scene.tables) {
        const strength = Math.max(...getTexts(marks).filter(({ text, box }) => text === name && contains(cards.get(id)!, box, 1)).map(getStrength));
        expect(strength === 1, `${shape}: ${name} is bright`).toBe(scene.highlighted!.entityIds.has(id));
        if (strength < 1) dimmed++;
      }
    }
    expectAtLeast(50, "dimmed tables", dimmed);
  });

  /** Law: hidden tables and relations are neither drawn nor hit, and all others are. */
  it("shows what the filters let through", () => {
    for (const { shape, diagram } of DIAGRAMS) for (const detail of ["overview", "keys", "full"] as const) for (const showInferred of [true, false]) {
      const hidden = ["2", "7", "8"];
      const { scene, marks, cards } = draw(diagram, 1, { hiddenEntityIds: hidden, detail, showInferred, selection: { type: "entity", entityId: "3" } });
      expect(scene.tables.map(({ id }) => id), shape).toEqual(range(14).map(String).filter((id) => !hidden.includes(id)));
      const isShown = ({ sourceEntityId, targetEntityId, source }: Relation) => !hidden.includes(sourceEntityId) && !hidden.includes(targetEntityId) &&
        (showInferred || source === "ddl" || source === "manual");
      expect(scene.relations.map(({ id }) => id), shape).toEqual(diagram.relations.filter(isShown).map(({ id }) => id));
      const names = diagram.entities.filter(({ id }) => hidden.includes(id)).map(({ name }) => name);
      expect(getTexts(marks).filter(({ text }) => names.includes(text)), shape).toEqual([]);
      expect(cards.size, shape).toBe(11);
    }
  });

  /** Law: whoever looks closer sees more, and never less: what is said about the diagram shows from some zoom on, in both notations. */
  it("shows what the model says", () => {
    const columnOf = (id: string, changes = {}): Column => ({ id, name: `c${id}`, type: "int", nullable: true, isPrimaryKey: id === "0", isForeignKey: id === "2", ...changes });
    const make = (table: Partial<Table> = {}, column: Partial<Column> = {}, relation: Partial<Relation> = {}): Diagram => ({
      entities: [measureTable({ id: "a", name: "parent", comment: "말", position: { x: 0, y: 0 }, width: 0, height: 0, columns: [columnOf("0"), columnOf("1", column), columnOf("2")], ...table }),
        measureTable({ id: "b", name: "child", position: { x: 600, y: 100 }, width: 0, height: 0, columns: [columnOf("0"), columnOf("1"), columnOf("2")] })],
      relations: [{ id: "r", sourceEntityId: "b", sourceColumnId: "2", targetEntityId: "a", targetColumnId: "0", cardinality: "N:1", source: "ddl", ...relation }],
    });
    /** What is changed, and the zoom from which on that shows. */
    const changes: [string, number, Diagram][] = [
      ["the name of a table", 0.3, make({ name: "other" })], ["its logical name", 0.3, make({ comment: "글" })], ["its domain", 0.3, make({ domain: "new" })], ["its color", 0.3, make({ headerColor: "#00AA00" })],
      ["a relation between many and many", 0.3, make({}, {}, { cardinality: "N:M" })], ["that a relation is a guess", 0.3, make({}, {}, { source: "inferred" })],
      ["that a table is new", 0.8, make({ status: "new" })], ["a primary key", 0.8, make({}, { isPrimaryKey: true })], ["a foreign key", 0.8, make({}, { isForeignKey: true })],
      ["a relation between one and one", 0.8, make({}, {}, { cardinality: "1:1" })], ["the column that a relation starts from", 0.8, make({}, {}, { sourceColumnId: "1" })],
      ["the name of a column", 1.5, make({}, { name: "other" })], ["its type", 1.5, make({}, { type: "text" })], ["that it can be empty", 1.5, make({}, { nullable: false })],
      ["that it is unique", 1.5, make({}, { isUnique: true })], ["its logical name", 1.5, make({}, { comment: "글" })],
    ];
    for (const notation of ["arrow", "crow"] as const) for (const theme of ["light", "dark"] as const) for (const zoom of [0.3, 0.8, 1.5, 3]) {
      const before = draw(make(), zoom, { notation, theme }).marks;
      for (const [what, from, diagram] of changes) {
        if (zoom >= from) expect(findDifference(draw(diagram, zoom, { notation, theme }).marks, before), `${what} at ${zoom} in ${theme} with ${notation}`).not.toBeNull();
      }
    }
  });

  /** Law: a click on something that is written in a card selects just that. */
  it("answers a click with what is drawn there", () => {
    let clicks = 0;
    for (const { shape, diagram } of DIAGRAMS) for (const [zoom, detail] of [[0.3, "auto"], [0.8, "auto"], [1.5, "auto"], [0.6, "full"], [2, "overview"]] as const) {
      const { scene, marks, cards } = draw(diagram, zoom, { detail });
      for (const text of getTexts(marks)) {
        const table = scene.tables.find(({ id }) => contains(cards.get(id)!, text.box, 1));
        if (!table) continue;
        const hit = scene.hit(text.box.x + text.box.width / 2, text.box.y + text.box.height / 2);
        expect("entityId" in hit ? hit.entityId : hit.type, `${shape}, ${zoom}: a click on ${text.text}`).toBe(table.id);
        const columns = table.columns.filter(({ name }) => name === text.text);
        if (columns.length > 0 && text.text !== table.name) expect(columns.map(({ id }) => id), `${shape}, ${zoom}: a click on ${table.name}.${text.text}`).toContain("columnId" in hit ? hit.columnId : hit.type);
        if (text.text === table.name && detail !== "overview") expect("columnId" in hit, `${shape}, ${zoom}: a click on ${table.name}`).toBe(false);
        clicks++;
      }
      expect(scene.hit(3, 3), `${shape}: a click on nothing`).toEqual({ type: "canvas" });
    }
    expectAtLeast(500, "clicks", clicks);
  });

  /** Law: where tables lie on each other, a click takes the one that is drawn on top. */
  it("answers a click with the table on top", () => {
    let covered = 0;
    for (const { shape, diagram } of DIAGRAMS) for (const [name, choose] of CHOICES) for (const zoom of [0.3, 0.8, 1.5]) {
      const pile = { ...diagram, entities: diagram.entities.map((table, i) => ({ ...table, position: { x: (i % 5) * 90, y: i * 45 } })) };
      const { scene, marks, cards } = draw(pile, zoom, choose(pile));
      const onTop = [...marks].reverse().filter(({ kind }) => kind === "area").flatMap(({ box }) => [...cards].filter(([, card]) => contains(card, box, 0.1) && contains(box, card, 0.1)).map(([id, card]) => ({ id, card })));
      for (const { x, y } of range(200).map((i) => ({ x: 200 + (i % 20) * 40 * zoom, y: 200 + Math.floor(i / 20) * 70 * zoom }))) {
        const under = onTop.filter(({ card }) => contains(card, { x, y, width: 0, height: 0 }));
        if (new Set(under.map(({ id }) => id)).size < 2) continue;
        covered++;
        const hit = scene.hit(x, y);
        expect("entityId" in hit ? hit.entityId : hit.type, `${shape}, ${zoom}, ${name}`).toBe(under[0].id);
      }
    }
    expectAtLeast(500, "places where tables lie on each other", covered);
  });

  /** Law: a window is a frame that is laid on the picture. What lies outside of it changes nothing inside. */
  it("shows the same through a small window as through a large one", () => {
    let lines = 0;
    for (const { shape, diagram } of DIAGRAMS) for (const [name, choose] of CHOICES) for (const zoom of [0.3, 0.6, 1, 2]) {
      const options = choose(diagram);
      const whole = draw(diagram, zoom, options);
      const window = { width: 500, height: 400 };
      const corner = { x: Math.round(whole.canvas.width / 3), y: Math.round(whole.canvas.height / 3) };
      const origin = whole.toScreen({ x: 0, y: 0 });
      const small = new RecordingCanvas(window.width, window.height);
      openScene(diagram, { ...options, viewport: { offsetX: origin.x - corner.x, offsetY: origin.y - corner.y, zoom } }).draw(small.context, small);
      const inside = (marks: readonly Mark[]) => getTexts(marks).filter(({ box }) => contains({ ...corner, ...window }, box, -1));
      const moved = small.context.marks.map((mark) => ({ ...mark, box: { ...mark.box, x: mark.box.x + corner.x, y: mark.box.y + corner.y } }));
      expect(findDifference(inside(moved), inside(whole.marks)), `${shape}, ${zoom}, ${name}`).toBeNull();
      // A line can cross the window and have both of its ends outside.
      const drawn = moved.filter(({ kind }) => kind === "line");
      const crossing = whole.marks.filter((mark) => mark.kind === "line" && getPartsIn(mark, { ...corner, ...window }).length > 0);
      lines += crossing.length;
      expect(crossing.filter((mark) => !drawn.some((other) => isSameBox(mark.box, other.box))).length, `${shape}, ${zoom}, ${name}: lines that are missing`).toBe(0);
    }
    expectAtLeast(1000, "lines in windows", lines);
  });

  /** Law: light and dark differ in color and in nothing else. */
  it("draws the same in both themes", () => {
    const shapesOf = (marks: readonly Mark[]) => marks.map(({ kind, box, text }) => `${kind} ${text} ${Object.values(box).map((value) => value.toFixed(2))}`);
    for (const { shape, diagram } of DIAGRAMS) for (const [name, choose] of CHOICES) for (const zoom of [0.3, 1]) {
      expect(shapesOf(draw(diagram, zoom, { ...choose(diagram), theme: "dark" }).marks), `${shape}, ${name}`).toEqual(shapesOf(draw(diagram, zoom, choose(diagram)).marks));
    }
  });

  /** Law: ids are not shown anywhere, so nothing on the canvas depends on how they are spelled. */
  it("does not depend on how ids are spelled", async () => {
    const found = new Set<string>();
    const signs = range(95).map((i) => String.fromCharCode(32 + i)).filter((sign) => !/[a-z0-9]/i.test(sign));
    // Ids of tables and columns that read the same once they are joined with this sign.
    const spellings = signs.map((sign): [string, (id: string) => string] => [`with ${sign}`, (id) => {
      const [table, column] = id.split(".");
      return column === undefined ? `a${`${sign}a`.repeat(Number(table))}` : `a${`${sign}a`.repeat(20 - Number(table) + Number(column) * 30)}`;
    }]);
    for (const { diagram } of DIAGRAMS.slice(0, 1)) for (const [name, choose] of CHOICES.slice(0, 3)) {
      const options = choose(diagram);
      const expected = draw(diagram, 1.5, options).marks;
      for (const [title, spell] of spellings) {
        const spelled: Diagram = {
          entities: diagram.entities.map((table) => ({ ...table, id: spell(table.id), columns: table.columns.map((column) => ({ ...column, id: spell(column.id) })) })),
          relations: diagram.relations.map((relation) => ({
            ...relation, sourceEntityId: spell(relation.sourceEntityId), sourceColumnId: spell(relation.sourceColumnId),
            targetEntityId: spell(relation.targetEntityId), targetColumnId: spell(relation.targetColumnId),
          })),
        };
        const { selection } = options;
        const same = selection && "entityId" in selection
          ? { selection: { ...selection, entityId: spell(selection.entityId), ...("columnId" in selection ? { columnId: spell(selection.columnId) } : {}) } } as Partial<View> : options;
        if (findDifference(draw(spelled, 1.5, same).marks, expected)) found.add(`Another picture for ids ${title}, ${name} selected`);
      }
    }
    await expectOnlyKnown("view-ids", [...found].sort());
  });

  /** Law: every frame leaves the canvas as it found it. */
  it("leaves no setting behind", () => {
    for (const { diagram } of DIAGRAMS) for (const [name, choose] of CHOICES) for (const zoom of [0.1, 0.3, 1]) {
      const { canvas: { context } } = draw(diagram, zoom, choose(diagram));
      expect([context.depth, context.globalAlpha, context.getLineDash(), context.getTransform().a], name).toEqual([0, 1, [], 1]);
    }
  });
});

/** Law: what the canvas keeps from one change to the next is never out of date. */
it("The canvas after many changes is the same as one that is opened with the result", () => {
  const random = createRandom(4);
  const change = ({ entities, relations }: Diagram): Diagram => {
    const at = random.below(entities.length);
    const edit = (changes: (table: Table) => Partial<Table>) => ({ relations, entities: entities.map((table, i) => (i === at ? measureTable({ ...table, ...changes(table) }) : table)) });
    const some = random.below(relations.length);
    return random.pick([
      () => edit(({ position }) => ({ position: { x: position.x + random.below(400) - 200, y: position.y + random.below(400) - 200 } })),
      () => edit(() => ({ name: `renamed_${random.below(1000)}` })),
      () => edit(() => ({ comment: random.pick([undefined, "", "말", "a new comment"]) })),
      () => edit(({ columns }) => ({ columns: columns.slice(1) })),
      () => edit(({ columns }) => ({ columns: [...columns].reverse() })),
      () => edit(({ columns }) => ({ columns: [...columns, { id: `new ${random.next()}`, name: "status", type: "text", nullable: true, isPrimaryKey: false, isForeignKey: false }] })),
      () => edit(({ columns }) => ({ columns: columns.map((column) => ({ ...column, isForeignKey: random.below(2) === 0, isPrimaryKey: random.below(3) === 0, name: random.pick([column.name, "state"]) })) })),
      () => ({ entities, relations: relations.filter((_, i) => i !== some) }),
      () => ({ entities, relations: [...relations].reverse() }),
      () => ({ entities, relations: relations.map((relation, i) => (i === some ? { ...relation, cardinality: random.pick(CARDINALITIES) } : relation)) }),
      () => ({ entities, relations: relations.map((relation, i) => (i === some ? { ...relation, targetColumnId: relation.sourceColumnId, targetEntityId: relation.sourceEntityId } : relation)) }),
      () => ({ entities: entities.length > 3 ? entities.filter((_, i) => i !== at) : entities, relations }),
      () => ({ entities: [...entities].reverse(), relations }),
    ])();
  };
  for (const shape of Object.keys(SHAPES).filter((name) => name !== "no relations")) {
    const show = openSession();
    let diagram = makeDiagram({ tables: 8, shape, seed: 11 });
    let hidden: ReadonlySet<string> = new Set();
    for (const step of range(60)) {
      if (random.below(3) > 0) diagram = change(diagram);
      if (random.below(6) === 0) hidden = new Set(diagram.entities.filter(() => random.below(4) === 0).map(({ id }) => id));
      const level = random.pick(["overview", "keys", "full"] as const);
      const kept = show(diagram, level, hidden);
      const fresh = openSession()(structuredClone(diagram), level, new Set(hidden));
      expect({ tables: kept.display.entities, relations: kept.display.relations, routes: [...kept.routes] }, `${shape}, change ${step}`)
        .toEqual({ tables: fresh.display.entities, relations: fresh.display.relations, routes: [...fresh.routes] });
      if (diagram.relations.length < 3) diagram = makeDiagram({ tables: 8, shape: "random", seed: step });
    }
  }
});

/** Law: a text stands out from its background as the accessibility guidelines ask, whatever color a table has. */
it("Texts stand out from what is behind them", async () => {
  const steps = ["00", "55", "AA", "FF"];
  const colors = [undefined, ...steps.flatMap((r) => steps.flatMap((g) => steps.map((b) => `#${r}${g}${b}`)))];
  const found = new Map<string, { contrast: number; headerColor?: string }>();
  const [table] = makeDiagram({ tables: 1, shape: "no relations", names: ["usual"] }).entities;
  for (const theme of ["light", "dark"] as const) for (const headerColor of colors) for (const status of [undefined, "new", "existing", "modified", "deprecated"] as const) {
    for (const zoom of headerColor && status ? [] : [0.4, 1.5]) {
      const colored = measureTable({ ...table, headerColor, status, comment: "주문", columns: [{ id: "0", name: "id", type: "bigint", nullable: false, isPrimaryKey: true, isForeignKey: true, comment: "번호" }, { id: "1", name: "a", type: "text", nullable: false, isUnique: true, isPrimaryKey: false, isForeignKey: false }] });
      const { marks }: Frame = draw({ entities: [colored], relations: [] }, zoom, { theme });
      for (const text of getTexts(marks)) {
        // A dot between two texts says nothing.
        const contrast = /[\p{L}\p{N}]/u.test(text.text) ? getContrast(text, marks) : 21;
        const role = text.text === table.name ? "the name of a table" : text.text === colored.comment ? "its logical name" : status ? `the status "${status}"` : `"${text.text}"`;
        const what = `${theme}: ${role}`;
        if (contrast < (found.get(what)?.contrast ?? 4.5)) found.set(what, { contrast, headerColor });
      }
    }
  }
  await expectOnlyKnown("texts-faint", [...found].map(([what, { contrast, headerColor }]) =>
    `${what} has a contrast of ${contrast.toFixed(1)}${headerColor ? ` in a header with ${headerColor}` : ""}`).sort());
});
