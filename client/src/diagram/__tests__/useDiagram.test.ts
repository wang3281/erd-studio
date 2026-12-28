import "../../test/stubDocument";
import { describe, expect, it } from "vitest";
import { createElement, useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Entity } from "../../core/model/types";
import { createEcommerceSample } from "../../core/samples/ecommerce";
import { createInitialState, reducer } from "../../state/reducer";
import type { Action } from "../../state/types";
import { useDiagram, type Diagram } from "../useDiagram";

const loaded = reducer(createInitialState(), { type: "LOAD_SCHEMA", schema: createEcommerceSample() });
const orders = loaded.schema.entities.find((entity) => entity.name === "orders")!;
const selected = reducer(loaded, { type: "SET_SELECTION", selection: { type: "entity", entityId: orders.id } });

/** What one mounted component gets before and after an action. */
function followDiagram(action: Action): [Diagram, Diagram] {
  const seen: Diagram[] = [];
  function Harness() {
    const [state, setState] = useState(selected);
    seen.push(useDiagram(state));
    if (state === selected) setState(reducer(state, action));
    return null;
  }
  renderToStaticMarkup(createElement(Harness));
  return [seen[0], seen[1]];
}

const editTable = (changes: Partial<Entity>): Action => ({ type: "UPDATE_ENTITY", entityId: orders.id, changes });

describe("useDiagram", () => {
  it.each<[string, Action]>([
    ["is dragged", { type: "MOVE_ENTITY", entityId: orders.id, position: { x: 5000, y: 0 } }],
    ["gets another column name", {
      type: "UPDATE_COLUMN", entityId: orders.id, columnId: orders.columns[3].id, changes: { name: "a_much_longer_name_than_before" },
    }],
    ["gets a status", editTable({ status: "new" })],
  ])("keeps the domains and the highlighted tables when a table %s", (_, action) => {
    const [before, after] = followDiagram(action);
    expect(after.display).not.toBe(before.display);
    for (const key of ["domains", "domainGroups", "emphasis", "focusIds"] as const) expect(after[key]).toBe(before[key]);
  });

  it.each<[string, Action]>([
    ["is renamed", editTable({ name: "order" })],
    ["gets another comment", editTable({ comment: "주문서" })],
    ["is put in another domain", editTable({ domain: "판매" })],
    ["is deleted", { type: "DELETE_ENTITY", entityId: orders.id }],
  ])("lists the tables again when one %s", (_, action) => {
    const [, after] = followDiagram(action);
    const { entities } = reducer(selected, action).schema;
    const listed = after.domainGroups.flatMap((group) =>
      group.entities.map((entity) => [entity.name, entity.comment, after.domains.get(entity.id), group.domain]));
    expect(listed).toHaveLength(entities.length);
    for (const { id, name, comment } of entities) {
      const domain = after.domains.get(id);
      expect(listed).toContainEqual([name, comment, domain, domain]);
    }
  });
});
