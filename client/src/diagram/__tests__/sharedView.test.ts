import "../../test/stubDocument";
import { describe, expect, it } from "vitest";
import { recalcEntityDimensions } from "../../canvas/measure";
import { screenToWorld } from "../../canvas/viewport";
import { layoutByDomain } from "../../core/layout/domain";
import { resolveDomains } from "../../core/model/domains";
import { createColumn, createEntity, createRelation } from "../../core/model/factory";
import { createEcommerceSample } from "../../core/samples/ecommerce";
import { parseSharedView } from "../../core/share/viewUrl";
import { createInitialState, reducer } from "../../state/reducer";
import type { AppState } from "../../state/types";
import { resolveCameraMove } from "../camera";
import { applySharedView, buildViewSearch } from "../sharedView";

const CANVAS = { width: 1000, height: 700 };

function sampleState(): AppState {
  const sample = createEcommerceSample();
  const entities = layoutByDomain(sample.entities.map(recalcEntityDimensions), sample.relations);
  const state = reducer(createInitialState(), { type: "LOAD_SCHEMA", schema: { ...sample, name: "shop", entities } });
  return { ...state, viewport: { offsetX: -310.4, offsetY: 42.7, zoom: 0.8512 } };
}

const idOf = (state: AppState, name: string) => state.schema.entities.find((entity) => entity.name === name)!.id;

describe("sharing a view", () => {
  it("reopens the same domain, focus, depth, hidden tables and camera on another machine", () => {
    let sender = sampleState();
    sender = reducer(sender, {
      type: "SET_VIEW",
      changes: { domains: ["order"], depth: 2, detail: "full", notation: "crow", hiddenEntityIds: [idOf(sender, "products")] },
    });
    sender = reducer(sender, { type: "SET_SELECTION", selection: { type: "entity", entityId: idOf(sender, "orders") } });

    const search = buildViewSearch(sender, CANVAS, "");
    expect(search).toMatch(/^\?project=shop&domain=order&focus=orders&depth=2&zoom=85&/);

    // Another machine: same project, but freshly generated ids.
    const receiver = sampleState();
    const applied = applySharedView(parseSharedView(search), receiver.schema, resolveDomains(receiver.schema.entities));
    expect(applied.view).toEqual({
      domains: ["order"], depth: 2, detail: "full", notation: "crow", path: null,
      hiddenEntityIds: [idOf(receiver, "products")],
    });
    expect(applied.selection).toEqual({ type: "entity", entityId: idOf(receiver, "orders") });
    expect(applied.missing).toEqual([]);

    // A window of another size still shows the same spot in the middle.
    const viewport = resolveCameraMove(applied.camera, {
      schema: receiver.schema, hiddenEntityIds: new Set(), detail: "full",
      viewport: { offsetX: 0, offsetY: 0, zoom: 1 }, width: 600, height: 400,
    })!;
    const sent = screenToWorld(sender.viewport, CANVAS.width / 2, CANVAS.height / 2);
    const received = screenToWorld(viewport, 300, 200);
    expect(viewport.zoom).toBe(0.85);
    expect(Math.abs(received.x - sent.x)).toBeLessThan(1);
    expect(Math.abs(received.y - sent.y)).toBeLessThan(1);
  });

  it("carries a join path", () => {
    const state = sampleState();
    const search = buildViewSearch({
      ...state,
      view: { ...state.view, path: { fromId: idOf(state, "users"), toId: idOf(state, "discount_coupons") } },
    }, CANVAS, "");
    expect(search).toContain("path=users,discount_coupons");
    const applied = applySharedView(parseSharedView(search), state.schema, new Map());
    expect(applied.view.path).toEqual({ fromId: idOf(state, "users"), toId: idOf(state, "discount_coupons") });
  });

  it("leaves the project out for a draft nobody else can open", () => {
    const state = sampleState();
    const draft = { ...state, persistence: { ...state.persistence, hasPersistedProject: false } };
    expect(buildViewSearch(draft, CANVAS, "")).not.toContain("project=");
  });

  it("names the built-in sample, which everybody has", () => {
    const { schema } = sampleState();
    const state = reducer(createInitialState(), { type: "LOAD_SAMPLE", schema });
    expect(buildViewSearch(state, CANVAS, "")).toMatch(/^\?sample=ecommerce&/);
    const edited = reducer(state, { type: "SET_SCHEMA_NAME", name: "mine" });
    expect(buildViewSearch(edited, CANVAS, "")).not.toContain("sample=");
  });

  it("writes whichever table list is shorter", () => {
    const state = sampleState();
    const hiddenEntityIds = state.schema.entities.filter((entity) => entity.name !== "orders").map((entity) => entity.id);
    expect(buildViewSearch({ ...state, view: { ...state.view, hiddenEntityIds } }, CANVAS, "")).toContain("only=orders");
  });

  it("opens a hand-written link without coordinates", () => {
    const state = sampleState();
    const domains = resolveDomains(state.schema.entities);
    const applied = applySharedView(parseSharedView("?domain=order&focus=ORDERS&zoom=85"), state.schema, domains);
    expect(applied.camera).toEqual({ kind: "entity", entityId: idOf(state, "orders"), zoom: 0.85 });
    expect(applySharedView(parseSharedView("?domain=order"), state.schema, domains).camera)
      .toEqual({ kind: "fit", zoom: undefined });
  });

  it("reports renamed tables and never opens an empty canvas", () => {
    const state = sampleState();
    const applied = applySharedView(
      parseSharedView("?focus=ordrs&only=gone&domain=nope"), state.schema, resolveDomains(state.schema.entities),
    );
    expect(applied.missing.sort()).toEqual(["gone", "ordrs"]);
    expect(applied.selection).toEqual({ type: "none" });
    expect(applied.view.hiddenEntityIds).toEqual([]);
    expect(applied.view.domains).toEqual([]);
  });

  it("carries a selected relation, whichever dots its names contain", () => {
    const state = sampleState();
    const relation = state.schema.relations.find((item) => item.targetEntityId === idOf(state, "users"))!;
    const sender = { ...state, selection: { type: "relation" as const, relationId: relation.id } };
    const search = buildViewSearch(sender, CANVAS, "");
    expect(search).toMatch(/relation=\w+,user_id,users,id&/);
    const open = (from: string) => applySharedView(parseSharedView(from), state.schema, new Map()).selection;
    expect(open(search)).toEqual(sender.selection);
    // A focused table wins, and a relation that is gone selects nothing.
    expect(open(`${search}&focus=orders`)).toEqual({ type: "entity", entityId: idOf(state, "orders") });
    expect(open("?relation=orders,nope,users,id")).toEqual({ type: "none" });
  });

  it("tells tables with the same name apart", () => {
    const state = sampleState();
    const [first, second] = ["users", "users"].map((name) => createEntity({ name }));
    const schema = { ...state.schema, entities: [...state.schema.entities.filter((entity) => entity.name !== "users"), first, second], relations: [] };
    const reopen = (changes: Partial<AppState>) => {
      const search = buildViewSearch({ ...state, schema, ...changes }, CANVAS, "");
      return { search, ...applySharedView(parseSharedView(search), schema, new Map()) };
    };
    const focusOn = (entityId: string) => reopen({ selection: { type: "entity", entityId } });
    expect(focusOn(first.id)).toMatchObject({ search: expect.stringContaining("focus=users&"), selection: { entityId: first.id } });
    expect(focusOn(second.id)).toMatchObject({ search: expect.stringContaining("focus=users~2&"), selection: { entityId: second.id } });
    expect(reopen({ view: { ...state.view, hiddenEntityIds: [first.id, second.id] } }).view.hiddenEntityIds).toEqual([first.id, second.id]);
    expect(reopen({ view: { ...state.view, path: { fromId: first.id, toId: second.id } } }).view.path)
      .toEqual({ fromId: first.id, toId: second.id });
    // A table that is really called that is found by its own name.
    const literal = createEntity({ name: "users~2" });
    expect(applySharedView({ focus: "users~2" }, { entities: [first, second, literal], relations: [] }, new Map()).selection)
      .toEqual({ type: "entity", entityId: literal.id });
  });
});

it("preserves exact names in links and leaves ambiguous focus unset", () => {
  const entities = [" a ", "a", " b", "b "].map((name) => createEntity({ name }));
  const shared = parseSharedView("?focus=+a+&path=+a+,a&hide=+b&relation=+a+,+id,a,id+");
  expect(shared).toMatchObject({ path: { from: " a ", to: "a" }, hide: [" b"], relation: [" a ", " id", "a", "id "] });
  const select = (focus?: string) => applySharedView({ focus }, { entities, relations: [] }, new Map()).selection;
  expect(select(shared.focus)).toEqual({ type: "entity", entityId: entities[0].id });
  expect(select("b")).toEqual({ type: "none" });
});

it("opens a relation from a link that somebody typed with spaces", () => {
  const [orders, users] = [["orders", "user_id"], ["users", "id"]].map(([name, column]) => createEntity({ name, columns: [createColumn({ name: column, type: "int" })] }));
  const relation = createRelation({ sourceEntityId: orders.id, sourceColumnId: orders.columns[0].id, targetEntityId: users.id, targetColumnId: users.columns[0].id, cardinality: "N:1" });
  const shared = parseSharedView("?relation=orders, user_id, users, id");
  expect(applySharedView(shared, { entities: [orders, users], relations: [relation] }, new Map()).selection).toEqual({ type: "relation", relationId: relation.id });
});
