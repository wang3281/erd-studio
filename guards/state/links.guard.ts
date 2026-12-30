import { afterAll, beforeAll, describe, it } from "vitest";
import { TEXTS } from "./actions";
import { Browser, Tab } from "./browser";
import { IDBFactory } from "./world";
import { TIME_LIMIT } from "./explore";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { createRandom } from "../lib/random";
import { createColumn, createEntity, createRelation, getDomainKeys, loadApp, startServer, type App, type ERDSchema, type Server } from "../product/state";

/** Tables in one project that a link could mix up: twice the same name, the name in other letters or in a list, and one that is like none. */
const PROJECTS = [
  ...TEXTS.map((name) => [name, name, name.toUpperCase(), `${name},${name}`, "plain"]),
  ["a", "a", "a~2", "A~2", "plain"], // A link writes the second `a` as `a~2`.
];

function createProject(names: string[]): ERDSchema {
  const entities = names.map((name, index) => ({
    ...createEntity({
      name, domain: index % 2 ? "주문/결제" : `own, ${names[0]}`.slice(0, 30).trim(),
      columns: [createColumn({ name: "id", type: "INT" }), createColumn({ name, type: "INT" })],
    }),
    id: `t${index}`, position: { x: index * 400, y: 0 },
  }));
  const link = (from: number, to: number) => createRelation({
    sourceEntityId: `t${from}`, sourceColumnId: entities[from].columns[1].id, targetEntityId: `t${to}`, targetColumnId: entities[to].columns[0].id, cardinality: "N:1",
  });
  return { version: 1, name: "project", entities, relations: [link(0, 1), link(1, 0), link(2, 3), link(4, 0)], viewport: { x: 0, y: 0, zoom: 1 } };
}

/** Everything on screen that a link is there to pass on. */
function readView({ state: { schema, view, selection, ui } }: App) {
  const tableId = selection.type === "entity" || selection.type === "column" ? selection.entityId : null;
  return {
    "hidden tables": [...view.hiddenEntityIds].sort().join(), "domains": [...view.domains].sort().join("|"),
    "path": view.path && [view.path.fromId, view.path.toId].join(), "table": tableId, "depth": tableId && view.depth,
    "line": selection.type === "relation" ? selection.relationId : null,
    "detail": view.detail, "notation": view.notation, "guessed lines": ui.showInferredRelations,
    "document": schema.name,
  };
}
/** Whether both look at the same place. A link rounds it to whole pixels. */
const isSameCamera = ({ state: { viewport: a } }: App, { state: { viewport: b } }: App) =>
  Math.abs(a.offsetX - b.offsetX) < 3 && Math.abs(a.offsetY - b.offsetY) < 3 && Math.abs(a.zoom - b.zoom) < 0.01;

describe("A link to a view", () => {
  let server: Server;
  beforeAll(async () => { server = await startServer(); });
  afterAll(() => server.stop());

  /** What somebody sees who opens the link is what was on screen when it was made. */
  it("shows the same view to somebody else, and leaves the rest of the address alone", async () => {
    const random = createRandom(4);
    const cookies = new Map<string, string>();
    server.addEditorSession(cookies);
    const findings = new Map<string, Set<string>>();
    let count = 0;
    for (const names of PROJECTS) {
      const schema = createProject(names);
      server.write("project", schema);
      const browser = new Browser(new IDBFactory(), (path, init) => server.serve(cookies, path, init));
      const open = async (url: string) => {
        const tab = new Tab();
        let app!: App;
        await browser.load(tab, url, async () => { app = await loadApp(); });
        return { tab, app };
      };
      const report = (problem: string) => findings.set(problem, (findings.get(problem) ?? new Set()).add(names[0].length > 40 ? `${names[0].length} letters` : names.slice(0, names.includes("a~2") ? 3 : 1).map((name) => JSON.stringify(name)).join(" + ")));
      const { tab, app } = await open("/?project=project&other=a%2Bb");
      const ids = schema.entities.map(({ id }) => id);
      for (let i = 0; i < 6; i++) {
        count++;
        const pickSome = (share: number) => ids.filter(() => random.next() < share);
        const target = random.pick(["table", "line", "path", "nothing"]);
        app.dispatch({ type: "SET_VIEW", changes: {
          domains: random.next() < 0.3 ? [random.pick(getDomainKeys(schema.entities))] : [], hiddenEntityIds: pickSome(random.pick([0, 0.2, 0.8])),
          detail: random.pick(["auto", "overview", "keys", "full"] as const), notation: random.pick(["arrow", "crow"] as const), depth: random.pick([1, 2, 3]),
          path: target === "path" ? { fromId: random.pick(ids.slice(0, 3)), toId: random.pick(ids.slice(3)) } : null,
        } });
        app.dispatch({ type: "SET_SELECTION", selection: target === "table" ? { type: "entity", entityId: random.pick(ids) }
          : target === "line" ? { type: "relation", relationId: random.pick(schema.relations).id } : { type: "none" } });
        if (random.next() < 0.5) app.dispatch({ type: "TOGGLE_INFERRED_RELATIONS" });
        app.dispatch({ type: "SET_VIEWPORT", viewport: { offsetX: random.below(2_000) - 1_000, offsetY: random.below(2_000) - 1_000, zoom: random.pick([0.1, 0.33, 1, 2.5]) } });
        browser.current = tab.page;
        await tab.page!.pass(1_000);

        const link = new URL(app.getLink());
        const { location } = tab.page!.window;
        if (new URLSearchParams(link.search).get("other") !== "a+b") report("the link loses what else was in the address");
        if (location.search !== link.search) report("the address bar is not the link");
        const { app: visitor } = await open(link.pathname + link.search);
        if (!isSameCamera(app, visitor)) report("another camera");
        const shown = readView(app);
        const other = readView(visitor);
        for (const [part, value] of Object.entries(shown)) if (other[part as keyof typeof other] !== value) report(`another ${part}`);
      }
    }
    expectAtLeast(100, "views", count);
    await expectOnlyKnown("links", [...findings].map(([problem, names]) => `${problem}, for tables called\n    ${[...names].join(" ")}`).sort());
  }, TIME_LIMIT);
});
