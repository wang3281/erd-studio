import "../../test/stubDocument";
import { describe, expect, it } from "vitest";
import { recalcEntityDimensions } from "../../canvas/measure";
import { screenToWorld } from "../../canvas/viewport";
import { layoutByDomain } from "../../core/layout/domain";
import { resolveDomains } from "../../core/model/domains";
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
});
