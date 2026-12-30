import { expect, it } from "vitest";
import { makeDiagram, range } from "./catalogue";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { DEFAULT_VIEW, getDomainKeys, moveCamera, openScene, reopenFromLink, type Diagram, type Relation, type View } from "../product/canvas";

/** Names of twelve tables. Nothing stops two tables from having the same one, as in two schemas of a database. */
const NAMES: Record<string, (i: number) => string> = {
  "all different": (i) => `table_${i}`,
  "two of each": (i) => `table_${i >> 1}`,
  "all the same": () => "table",
  "that differ in capitals only": (i) => (i % 2 ? "Table" : "table") + (i >> 1),
  "that end in numbers": (i) => `table${["", "~1", "~2", "~3", "_2", "(2)", "-2", " 2", ".2", "#2", ":2", "/2"][i]}`,
  "that end in numbers, two of each": (i) => `table${["", "~1", "~2", "~3", "_2", "-2"][i >> 1]}`,
  "with signs of an address": (i) => `a${"&=?#%+/;:@,~"[i]}b`,
  "with each sign twice": (i) => `${"&=?#%+/;:@,~"[i].repeat(2)}`,
  "with escaped signs": (i) => ["%2C", "%25", "%2c", "%", "%%", "+", "%20", "a%2Cb", "%252C", "&amp;", "\\", "\\,"][i],
  "with quotes and brackets": (i) => `${"\"'`<>()[]{}|"[i]}x`,
  "in other scripts": (i) => ["주문", "주문 상세", "注文", "Größe", "naïve", "مستخدم", "📦", "👩‍👩‍👧", "é", "e\u0301", "Ω", "\u{20BB7}"][i],
  "with spaces": (i) => ["a b", " a", "a ", "a  b", "a\tb", "a\nb", "  ", " ", "\u00a0a", "a\u00a0", "a b ", " a b"][i],
  "very long": (i) => `${"long".repeat(i * 10)}${i}`,
  "like settings": (i) => ["project", "focus", "null", "undefined", "true", "1", "0", "none", "etc", "order", "constructor", "__proto__"][i],
  "empty": (i) => (i === 3 ? "" : `t${i}`),
};

const DOMAINS = [undefined, "A, B", "50% & more", "주문/결제", "a+b=c", "etc"];

/** What a link has to bring back, by kind. A column has no place in a link, so its table is enough. */
const CHOICES: [string, (diagram: Diagram, i: number) => Partial<View>][] = [
  ["a table", (_, i) => ({ selection: { type: "entity", entityId: `${i}` } })],
  ["a column", ({ entities }, i) => ({ selection: { type: "column", entityId: `${i}`, columnId: entities[i].columns[0]?.id ?? "" } })],
  ["a relation", ({ relations }, i) => ({ showInferred: true, selection: { type: "relation", relationId: relations[i % relations.length].id } })],
  ["a path", (_, i) => ({ path: { fromId: `${i}`, toId: `${(i + 5) % 12}` } })],
  ["a hidden table", (_, i) => ({ hiddenEntityIds: [`${i}`] })],
  ["all tables but one hidden", (_, i) => ({ hiddenEntityIds: range(12).filter((k) => k !== i).map(String) })],
  ["a domain", ({ entities }, i) => ({ domains: [getDomainKeys(entities)[i]] })],
  ["a domain and a table", ({ entities }, i) => ({ domains: [getDomainKeys(entities)[i]], selection: { type: "entity", entityId: `${i}` } })],
  ["how much is shown", (_, i) => ({
    detail: (["auto", "overview", "keys", "full"] as const)[i % 4], notation: i % 3 ? "arrow" : "crow", showInferred: i % 2 === 0, depth: 1 + (i % 3), selection: { type: "entity", entityId: "0" },
  })],
];

const SIZE = { width: 1000, height: 700 };

/** What a person recognizes a view by. */
function describe({ entities, relations }: Diagram, options: Partial<View>) {
  const view = { ...DEFAULT_VIEW, ...options };
  const { tables, highlighted, relations: shown, joinPath } = openScene({ entities, relations }, view);
  const { selection } = view;
  const ends = ({ sourceEntityId, sourceColumnId, targetEntityId, targetColumnId }: Relation) => [sourceEntityId, sourceColumnId, targetEntityId, targetColumnId].join();
  return {
    selected: "entityId" in selection ? selection.entityId : selection.type === "relation" ? relations.filter(({ id }) => id === selection.relationId).map(ends).join() : null,
    tables: tables.map(({ id }) => id), relations: shown.length, bright: highlighted && [...highlighted.entityIds].sort(), path: joinPath?.order,
    domains: view.domains, detail: view.detail, notation: view.notation, showInferred: view.showInferred,
  };
}

/** Law: whoever opens a link sees what the one who copied it saw. */
it("A link opens the view that it was copied from", async () => {
  const found: string[] = [];
  let links = 0;
  for (const [title, name] of Object.entries(NAMES)) {
    const plain = makeDiagram({ tables: 12, shape: "rings that share tables", names: ["short"], domains: DOMAINS });
    const diagram = { ...plain, entities: plain.entities.map((table, i) => ({ ...table, name: name(i) })) };
    for (const [kind, choose] of CHOICES) {
      const wrong = range(12).filter((i) => {
        const zoom = [0.1, 0.33, 0.5, 0.67, 1, 1.01, 1.25, 3][i % 8];
        const view: View = { ...DEFAULT_VIEW, showInferred: false, ...choose(diagram, i), viewport: { zoom, offsetX: 400 - i * 900 * zoom, offsetY: i * 333 * zoom } };
        const opened = reopenFromLink(diagram, view, SIZE);
        links++;
        const viewport = moveCamera(diagram, opened.view, opened.camera, { ...SIZE, top: 48, corner: null })!;
        const again = describe(diagram, { ...opened.view, selection: opened.selection, showInferred: opened.showInferredRelations, viewport });
        const isSamePlace = Math.abs(viewport.zoom - zoom) < 0.0051 && Math.abs(viewport.offsetX - view.viewport.offsetX) < 2 + zoom && Math.abs(viewport.offsetY - view.viewport.offsetY) < 2 + zoom;
        return !isSamePlace || opened.missing.length > 0 || JSON.stringify(again) !== JSON.stringify(describe(diagram, view));
      });
      if (wrong.length > 0) found.push(`Names ${title}, ${kind}: ${wrong.map((i) => JSON.stringify(name(i).slice(0, 8))).join(", ")}`);
    }
  }
  expectAtLeast(1000, "links", links);
  await expectOnlyKnown("links", found);
});

/** Law: a link says no more than what differs from the start, and always the same for the same view. */
it("A link is the same after it was opened", () => {
  const diagram = makeDiagram({ tables: 12, shape: "tree", names: ["usual"] });
  for (const [kind, choose] of CHOICES) for (const i of range(12)) {
    const view: View = { ...DEFAULT_VIEW, showInferred: false, ...choose(diagram, i) };
    const { search, view: changes, selection, showInferredRelations, camera } = reopenFromLink(diagram, view, SIZE);
    const viewport = moveCamera(diagram, changes, camera, { ...SIZE, top: 48, corner: null })!;
    expect(reopenFromLink(diagram, { ...DEFAULT_VIEW, ...changes, selection, showInferred: showInferredRelations, viewport }, SIZE).search, kind).toBe(search);
  }
});
