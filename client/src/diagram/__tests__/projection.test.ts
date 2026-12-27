import "../../test/stubDocument";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { buildDisplaySchema, type DetailLevel, type DisplaySchema } from "../../canvas/display";
import { getAllRelationRoutes } from "../../canvas/routing";
import { createColumn, createEntity, createRelation } from "../../core/model/factory";
import type { Column, Entity, Relation } from "../../core/model/types";
import { createEcommerceSample } from "../../core/samples/ecommerce";
import { withHistory } from "../../state/history";
import { createInitialState, reducer } from "../../state/reducer";
import type { Action, AppState } from "../../state/types";
import { createProjector, hasSameGeometry } from "../projection";
import { useDiagram, type Diagram } from "../useDiagram";

vi.mock("../../canvas/routing", { spy: true });

const countRoutings = () => vi.mocked(getAllRelationRoutes).mock.calls.length;
beforeEach(() => {
  vi.mocked(getAllRelationRoutes).mockClear();
});

const reduce = withHistory(reducer);
const loaded = reduce(createInitialState(), { type: "LOAD_SCHEMA", schema: createEcommerceSample() });
const { entities, relations } = loaded.schema;
const orders = entities.find((entity) => entity.name === "orders")!;
const orderedAt = orders.columns.find((column) => column.name === "ordered_at")!;

const zoomTo = (zoom: number): Action => ({ type: "SET_VIEWPORT", viewport: { offsetX: 0, offsetY: 0, zoom } });
const editTable = (changes: Partial<Entity>): Action => ({ type: "UPDATE_ENTITY", entityId: orders.id, changes });
const editColumn = (changes: Partial<Column>): Action =>
  ({ type: "UPDATE_COLUMN", entityId: orders.id, columnId: orderedAt.id, changes });
const editRelation = (changes: Partial<Relation>): Action =>
  ({ type: "UPDATE_RELATION", relationId: relations[0].id, changes });
const undo: Action = { type: "UNDO" };

const allStates = (actions: Action[]): AppState[] =>
  actions.reduce((states, action) => [...states, reduce(states[states.length - 1], action)], [loaded]);

/** What one mounted component gets for the loaded diagram and after each action. */
function followDiagram(actions: Action[]): Diagram[] {
  const states = allStates(actions);
  const seen: Diagram[] = [];
  function Harness() {
    const [step, setStep] = useState(0);
    seen[step] = useDiagram(states[step]);
    if (step < states.length - 1) setStep(step + 1);
    return null;
  }
  renderToStaticMarkup(createElement(Harness));
  return seen;
}

describe("useDiagram", () => {
  it("routes the lines once for each detail level while zooming back and forth", () => {
    const seen = followDiagram([0.4, 0.8, 1.2, 0.8, 0.4, 1.2].map(zoomTo));

    expect(seen.map(({ level }) => level)).toEqual(["keys", "overview", "keys", "full", "keys", "overview", "full"]);
    expect(countRoutings()).toBe(3);
    for (const { level, display, routes } of seen) {
      const first = seen.find((diagram) => diagram.level === level)!;
      expect(display).toBe(first.display);
      expect(routes).toBe(first.routes);
    }
  });

  it.each<[string, Action]>([
    ["a table is renamed", editTable({ name: "order" })],
    ["a table comment is typed", editTable({ comment: "주문서" })],
    ["a table gets a color, status and domain", editTable({ headerColor: "#123456", status: "new", domain: "판매" })],
    ["a column is changed", editColumn({ name: "at", type: "DATE", comment: "언제", nullable: false })],
    ["a relation is changed", editRelation({ name: "fk", cardinality: "1:1", onDelete: "CASCADE", source: "manual" })],
  ])("keeps the lines of every level when %s and no card moves or changes size", (_, action) => {
    const zooms = [0.4, 1.2, 0.8].map(zoomTo);
    const edited = reduce(loaded, action).schema;
    const seen = followDiagram([...zooms, action, ...zooms, undo]);
    const [before, after] = [seen.slice(1, 4), seen.slice(5, 8)];

    expect(countRoutings()).toBe(3);
    before.forEach(({ level, routes }, i) => {
      expect(after[i].level).toBe(level);
      expect(after[i].display).toEqual(buildDisplaySchema(edited.entities, edited.relations, level));
      expect(after[i].routes).toBe(routes);
    });
    expect(seen[8].routes).toBe(before[2].routes);
  });
});

describe("createProjector", () => {
  it("shows the same as working everything out again, after every kind of edit", () => {
    const project = createProjector();
    const [first, second] = [entities[0], entities[1]];
    const states = allStates([
      editTable({ comment: undefined }),
      editTable({ comment: "주" }),
      { type: "MOVE_ENTITY", entityId: orders.id, position: { x: orders.position.x + 700, y: orders.position.y + 40 } },
      editColumn({ name: "a_name_that_makes_the_card_wider_than_before" }),
      undo,
      { type: "REDO" },
      editColumn({ name: "order_status" }),
      { type: "ADD_COLUMN", entityId: orders.id, column: createColumn({ name: "", type: "INT", isPrimaryKey: true }) },
      editTable({ columns: [...orders.columns].reverse() }),
      editRelation({ targetColumnId: orderedAt.id, targetEntityId: orders.id }),
      { type: "SET_VIEW", changes: { hiddenEntityIds: [first.id] } },
      { type: "SET_VIEW", changes: { hiddenEntityIds: [second.id] } },
      { type: "SET_VIEW", changes: { hiddenEntityIds: [] } },
      { type: "ADD_RELATION", relation: { ...relations[1], id: "added" } },
      { type: "DELETE_RELATION", relationId: relations[1].id },
      { type: "DELETE_ENTITY", entityId: second.id },
      { type: "AUTO_LAYOUT" },
      { type: "LOAD_SCHEMA", schema: createEcommerceSample() },
    ]);

    for (const { schema, view } of states) {
      const hidden = new Set(view.hiddenEntityIds);
      for (const level of ["overview", "keys", "full"] as const) {
        const expected = buildDisplaySchema(schema.entities, schema.relations, level, hidden);
        const { display, routes } = project(schema.entities, schema.relations, level, hidden);
        expect(display).toEqual(expected);
        expect([...routes]).toEqual([...getAllRelationRoutes(expected)]);
      }
    }
  });

  it("does not hold on to a diagram that was closed", () => {
    const project = createProjector();
    const nothingHidden = new Set<string>();
    const open = (schema: AppState["schema"], level: DetailLevel) =>
      project(schema.entities, schema.relations, level, nothingHidden);
    const closed = open(loaded.schema, "keys");
    open(loaded.schema, "full");
    open(createEcommerceSample(), "overview");

    expect(open(loaded.schema, "keys").routes).not.toBe(closed.routes);
    expect(countRoutings()).toBe(4);
  });
});

/** Notes every field that is read, such as "entities.position.x". The place in a list does not matter. */
function noteReads<T extends object>(root: T, reads: Set<string>): T {
  const proxies = new Map<object, object>();
  const wrap = (value: unknown, path: string): unknown => {
    if (typeof value !== "object" || value === null) return value;
    let proxy = proxies.get(value);
    if (!proxy) {
      const pathOf = (key: string | symbol) => (Array.isArray(value) ? path : `${path}${path && "."}${String(key)}`);
      const note = (key: string | symbol) => {
        if (!Array.isArray(value)) reads.add(pathOf(key));
      };
      proxy = new Proxy(value, {
        get(target, key, receiver) {
          note(key);
          return wrap(Reflect.get(target, key, receiver), pathOf(key));
        },
        has(target, key) {
          note(key);
          return Reflect.has(target, key);
        },
      });
      proxies.set(value, proxy);
    }
    return proxy;
  };
  return wrap(root, "") as T;
}

/** Crowded enough that lines run straight, around tables and, where there is no way round, across them. */
function createCrowdedDiagram(): DisplaySchema {
  const tables = Array.from({ length: 40 }, (_, i): Entity => ({
    ...createEntity({
      name: `t${i}`,
      comment: i % 2 ? "표" : undefined,
      columns: [createColumn({ name: "id", type: "INT" }), createColumn({ name: "parent_id", type: "INT" })],
    }),
    position: { x: (i * 379) % 4_000, y: (i * 211) % 2_600 },
    height: 100 + (i % 3) * 60,
  }));
  const lines = tables.flatMap((table, i) => [1, 7, 7, 15, 40].map((step) => {
    const other = tables[(i + step) % tables.length];
    return createRelation({
      sourceEntityId: table.id,
      sourceColumnId: table.columns[1].id,
      targetEntityId: other.id,
      targetColumnId: other.columns[0].id,
      cardinality: "N:1",
    });
  }));
  return { entities: tables, relations: lines };
}

/** A copy in which one field, such as "entities.position.x", has another value in the first table or relation. */
function changeField(diagram: DisplaySchema, path: string): DisplaySchema {
  type Fields = Record<string, unknown>;
  const copy = structuredClone(diagram);
  const keys = path.split(".");
  const field = keys.pop()!;
  const owner = keys.reduce((parent, key) => {
    const child = parent[key];
    return (Array.isArray(child) ? child[0] : child) as Fields;
  }, copy as unknown as Fields);
  const value = owner[field];
  owner[field] = typeof value === "number" ? value + 1 : `${value ?? ""}x`;
  return copy;
}

describe("hasSameGeometry", () => {
  const diagram = createCrowdedDiagram();
  const fieldsReadBy = (run: (recorded: DisplaySchema) => unknown) => {
    const reads = new Set<string>();
    run(noteReads(diagram, reads));
    return [...reads].sort();
  };

  it("compares every field that routing reads", () => {
    const compared = fieldsReadBy((recorded) => {
      expect(hasSameGeometry(recorded, structuredClone(diagram))).toBe(true);
    });

    expect(compared).toEqual(fieldsReadBy(getAllRelationRoutes));
  });

  it("notices when only one of these fields is different", () => {
    const read = fieldsReadBy(getAllRelationRoutes);
    const values = read.filter((path) => !read.some((other) => other.startsWith(`${path}.`)));

    expect(values).toContain("entities.position.y");
    expect(values.filter((path) => hasSameGeometry(diagram, changeField(diagram, path)))).toEqual([]);
  });

  it("may ignore what a comment says, because only its presence moves lines", () => {
    const entities = diagram.entities.map((table) => ({ ...table, comment: table.comment && "다른 설명" }));
    const reworded = { ...diagram, entities };

    expect(hasSameGeometry(diagram, reworded)).toBe(true);
    expect([...getAllRelationRoutes(reworded)]).toEqual([...getAllRelationRoutes(diagram)]);
  });
});
