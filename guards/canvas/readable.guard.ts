import { describe, expect, it } from "vitest";
import { makeDiagram, NAMES } from "./catalogue";
import { draw, findLine, type Frame } from "./frame";
import { contains, findUnreadableTexts, getLabelOn, getPartsIn, getStrength, getTexts, grow, measurePath } from "./picture";
import { getTextWidth, intersect, RecordingCanvas, type Mark } from "./recorder";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { getDomainKeys, LAYOUTS, measureTable, type Diagram, type View } from "../product/canvas";

/** Every kind of name with and without a logical name, on cards of many widths and heights. */
const NAMED = ((): Diagram => {
  const kinds = Object.values(NAMES);
  const { entities } = makeDiagram({ tables: kinds.length * 8, shape: "no relations", names: ["short", "usual", "of three words"], domains: ["one for all"], seed: 9 });
  const named = entities.map((table, i) => measureTable({ ...table, name: kinds[i % kinds.length](i), comment: i % 4 === 0 ? undefined : i % 4 === 1 ? "Everything that a customer has ordered" : "주문 상세" }));
  return { relations: [], entities: LAYOUTS["as a grid"].arrange({ entities: named, relations: [] }) };
})();
const DIAGRAMS = [
  makeDiagram({ tables: 14, shape: "tree", seed: 5 }),
  makeDiagram({ tables: 14, shape: "rings that share tables", seed: 6 }),
  makeDiagram({ tables: 9, shape: "each with itself", seed: 8, layout: "as a grid", domains: ["one for all"] }),
];

/** What can be set about the view, one at a time. The first ones decide what is written, so they are looked at closely. */
const STATES: Record<string, (diagram: Diagram) => Partial<View>> = {
  "nothing selected": () => ({}),
  "a table selected": () => ({ selection: { type: "entity", entityId: "0" } }),
  "a line selected": () => ({ selection: { type: "relation", relationId: "r2" } }),
  "a relation being added": ({ entities }) => ({ isAddingRelation: true, pickedColumn: { entityId: "4", columnId: entities[4].columns.at(-1)!.id } }),
  "all domains chosen": ({ entities }) => ({ domains: [...new Set(getDomainKeys(entities))] }),
  "a domain chosen": ({ entities }) => ({ domains: getDomainKeys(entities).slice(0, 1) }),
  "a column selected": ({ entities }) => ({ selection: { type: "column", entityId: "3", columnId: entities[3].columns[0].id } }),
  "a line under the pointer": () => ({ hoveredRelationId: "r3" }),
  "a path between two tables": () => ({ path: { fromId: "1", toId: "4" } }),
  "a path without its end": () => ({ path: { fromId: "1", toId: null } }),
  "some tables hidden": () => ({ hiddenEntityIds: ["1", "2", "5"] }),
  "crow's feet": () => ({ notation: "crow" }),
  "no guessed relations": () => ({ showInferred: false }),
};
const CLOSELY = 5;

/** Zoom levels, close together where the canvas changes what it draws, and each level of detail at zooms that would not choose it. */
const LOOKS: [zoom: number, detail: View["detail"]][] = [
  ...[0.25, 0.6, 1, 1.5, 0.1, 0.15, 0.19, 0.4, 0.49, 0.5, 0.74, 0.75, 1.01, 3].map((zoom): [number, View["detail"]] => [zoom, "auto"]),
  ...(["overview", "keys", "full"] as const).flatMap((detail) => [0.15, 0.19, 0.33, 0.74, 1.5].map((zoom): [number, View["detail"]] => [zoom, detail])),
];
const LOOKS_FOR_THE_OTHERS = 4;

/** Whether `text` is all of `whole` or, with dots at the end, what it begins with. */
const isShortFor = (text: string, whole: string): boolean => text === whole || (text.endsWith("…") && whole.startsWith(text.slice(0, -1)));

/** What a text on the canvas says, in the words of a person. */
function getRole({ scene, cards, endNames }: Frame, { text, box }: Mark): string {
  if (/^[1N] ?: ?[1NM]$/.test(text)) return "The kind of a relation";
  if (endNames.has(text)) return "The name at the end of a line";
  if (scene.domainBoxes.some(({ label }) => isShortFor(text, label))) return "The name of a domain";
  const card = scene.tables.find(({ id }) => intersect(cards.get(id)!, box));
  if (card && (isShortFor(text, card.name) || (text.length > 3 && card.name.includes(text.replace("…", ""))))) return "The name of a table";
  if (card?.comment && isShortFor(text, card.comment)) return "The logical name of a table";
  return "A text in a table";
}

/** What a law finds, and for each problem the states and looks in which it shows. */
class Findings {
  private readonly found = new Map<string, Map<string, Set<string>>>();
  constructor(private readonly state: () => string, private readonly look: () => string) {}
  add(problem: string): void {
    const states = this.found.get(problem) ?? new Map<string, Set<string>>();
    this.found.set(problem, states);
    states.set(this.state(), (states.get(this.state()) ?? new Set()).add(this.look()));
  }
  list(): string[] {
    return [...this.found].sort(([a], [b]) => (a < b ? -1 : 1)).map(([problem, states]) =>
      [problem, ...[...states].map(([state, looks]) => `    ${state}: ${[...looks].join(", ")}`)].join("\n"));
  }
}

let seen: ReturnType<typeof lookAtAll> | undefined;
/** Each law looks at the same frames, which are drawn only once. */
const look = () => (seen ??= lookAtAll());

function lookAtAll() {
  let [state, title] = ["", ""];
  const make = () => new Findings(() => state, () => title);
  const all = { unreadable: make(), missing: make(), outside: make(), lines: make(), badges: make(), dashes: make(), texts: 0, badgesSeen: 0, dashesSeen: 0 };
  for (const diagram of [...DIAGRAMS, NAMED]) for (const [i, [name, choose]] of Object.entries(STATES).entries()) {
    if (diagram === NAMED && i > 0) break;
    for (const [zoom, detail] of i < CLOSELY ? LOOKS : LOOKS.slice(0, LOOKS_FOR_THE_OTHERS)) {
      [state, title] = [name, `${Math.round(zoom * 100)}%${detail === "auto" ? "" : ` with ${detail}`}`];
      const frame = draw(diagram, zoom, { ...choose(diagram), detail });
      const texts = getTexts(frame.marks);
      const roles = new Map(texts.map((text) => [text, getRole(frame, text)]));
      all.texts += texts.length;
      checkTexts(frame, roles, all.unreadable);
      checkCards(frame, diagram, roles, all.missing, all.outside);
      if (zoom > 1) checkWidth(roles, all.outside);
      all.badgesSeen += checkLines(frame, roles, all.lines, all.badges);
      all.dashesSeen += checkDashes(frame, roles, all.dashes);
    }
  }
  return all;
}

type Roles = ReadonlyMap<Mark, string>;

function checkTexts({ marks }: Frame, roles: Roles, unreadable: Findings): void {
  for (const { text, problem, cause } of findUnreadableTexts(marks)) {
    const label = cause?.kind === "area" ? roles.get(getLabelOn(cause, marks)!) : undefined;
    // Somebody has pointed at the line to see the names at its ends, so these go before all else.
    if (label !== "The name at the end of a line") unreadable.add(`${roles.get(text)} ${problem}${label ? ` by: ${label}` : ""}`);
  }
}

function checkCards({ scene, cards }: Frame, diagram: Diagram, roles: Roles, missing: Findings, outside: Findings): void {
  for (const table of scene.tables) {
    const card = cards.get(table.id)!;
    const own = [...roles].filter(([{ box }, role]) => intersect(card, box) && box.x >= card.x && !/^The kind|^The name at|domain$/.test(role));
    const [hasName, hasLogicalName] = ["The name of a table", "The logical name of a table"].map((wanted) => own.some(([, role]) => role === wanted));
    // Room for six letters of the smallest size, and for one or two lines of them.
    const lines = card.width < 40 ? 0 : Math.floor(card.height / 14);
    if (lines >= 1 && !hasName) missing.add("A table is without its name");
    // A name that does not fit into one line, even a little squeezed, may take the second one.
    const fitsInOneLine = getTextWidth("10px", table.name) * 0.7 < card.width - 8;
    if (lines >= 2 && fitsInOneLine && table.comment && !hasLogicalName) missing.add("A table is without its logical name");
    const written = own.filter(([, role]) => role === "A text in a table").map(([{ text }]) => text);
    const number = written.map((text) => /(\d+) columns$/.exec(text)?.[1]).find(Boolean);
    const shown = table.columns.filter(({ name }) => written.some((text) => isShortFor(text, name))).length;
    const model = diagram.entities.find(({ id }) => id === table.id)!.columns.length;
    if (number !== undefined && Number(number) + shown !== model) missing.add("The rows and the number of other columns do not add up");
    if (number === undefined && shown > 0 && shown !== model) missing.add("Rows are missing without a word");
    for (const [{ box }, role] of own) if (!contains(card, box, 1)) outside.add(`${role} runs out of its card`);
  }
}

/** Law: a card is as wide as its texts need. As soon as they are drawn in their own size, nothing is cut off. */
function checkWidth(roles: Roles, outside: Findings): void {
  for (const [{ text, squeeze }, role] of roles) {
    if (/table$/.test(role) && (squeeze < 0.99 || text.endsWith("…"))) outside.add(`${role} is cut off or squeezed although the card could be wider`);
  }
}

function checkLines(frame: Frame, roles: Roles, lines: Findings, badges: Findings): number {
  const drawn = frame.scene.relations.map((relation) => ({ relation, line: findLine(frame, relation) }));
  if (drawn.some(({ line }) => !line)) lines.add("A relation has no line");
  const inOrder = drawn.flatMap(({ line }) => line ?? []).sort((a, b) => frame.marks.indexOf(a) - frame.marks.indexOf(b));
  if (inOrder.some((line, i) => i > 0 && getStrength(line) < getStrength(inOrder[i - 1]))) lines.add("A faint line is drawn over a bright one");
  let seen = 0;
  for (const [text, role] of roles) {
    if (role !== "The kind of a relation") continue;
    seen++;
    const background = frame.marks.slice(0, frame.marks.indexOf(text)).findLast((mark) => mark.kind === "area")!;
    const spot = grow({ x: background.box.x + background.box.width / 2, y: background.box.y + background.box.height / 2, width: 0, height: 0 }, 1);
    const under = drawn.filter(({ line }) => line && getPartsIn(line, spot).length > 0);
    const kind = text.text.replaceAll(" ", "");
    const own = under.filter(({ relation: { cardinality } }) => (cardinality === "N:1" ? "1:N" : cardinality) === kind);
    if (own.length === 0) badges.add("A badge is not on a line of its kind");
    const isShort = own.every(({ line }) => {
      const { before, after } = measurePath(line!.paths[0], background.box);
      return Math.min(before, after) < 3;
    });
    if (own.length > 0 && isShort) badges.add("A badge hides an end of its line");
  }
  return seen;
}

function checkDashes(frame: Frame, roles: Roles, dashes: Findings): number {
  const overlay = new RecordingCanvas(frame.canvas.width, frame.canvas.height);
  frame.scene.drawDashes(overlay.context, overlay, frame.keepClear);
  const { marks } = overlay.context;
  const runs = marks.filter(({ kind }) => kind === "line");
  for (const [text, role] of roles) {
    const isCrossed = runs.some((run) => getPartsIn(run, text.box).some((part) =>
      !marks.some((mark) => mark.kind === "clear" && part.every((point) => contains(mark.box, { ...point, width: 0, height: 0 }, 0.5)))));
    if (isCrossed) dashes.add(`${role} is crossed by moving dashes`);
  }
  return runs.length;
}

describe("What is written on the canvas", () => {
  /** Law: a text is large enough to read, and nothing runs through it. What does not fit is left out. */
  it("can be read", async () => {
    expectAtLeast(20_000, "texts", look().texts);
    await expectOnlyKnown("texts-unreadable", look().unreadable.list());
  });
  /** Law: a table shows its two names as soon as there is room, and says how many columns it leaves out. */
  it("says what each table is", async () => { await expectOnlyKnown("texts-missing", look().missing.list()); });
  it("stays within the cards", async () => { await expectOnlyKnown("texts-outside", look().outside.list()); });
  /** Law: the badge of a relation lies on its line, and the line can be seen on both sides. */
  it("leaves the lines to see", async () => {
    expectAtLeast(1000, "badges", look().badgesSeen);
    expect(look().lines.list()).toEqual([]);
    await expectOnlyKnown("badges", look().badges.list());
  });
  /** Law: moving dashes keep out of all that is written. */
  it("is not crossed by moving dashes", () => {
    expectAtLeast(200, "lines with dashes", look().dashesSeen);
    expect(look().dashes.list()).toEqual([]);
  });
});
