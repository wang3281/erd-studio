import { describe, it, expect } from "vitest";
import { layoutGrid, findEmptyPosition, autoLayout } from "../index";
import { DOMAIN_BOX_PADDING, DOMAIN_LABEL_HEIGHT, layoutByDomain } from "../domain";
import type { Entity } from "../../model/types";
import { createEntity, createRelation } from "../../model/factory";

describe("layoutGrid", () => {
  it("빈 배열", () => {
    expect(layoutGrid([])).toEqual([]);
  });

  it("4개 엔티티 - 한 줄에 4개", () => {
    const entities = Array.from({ length: 4 }, (_, i) => createEntity({ name: `t${i}` }));
    const result = layoutGrid(entities);
    // 모두 같은 y (첫 번째 행)
    expect(new Set(result.map((e) => e.position.y)).size).toBe(1);
    // x는 증가
    for (let i = 1; i < result.length; i++) {
      expect(result[i].position.x).toBeGreaterThan(result[i - 1].position.x);
    }
  });

  it("5개 엔티티 - 2행", () => {
    const entities = Array.from({ length: 5 }, (_, i) => createEntity({ name: `t${i}` }));
    const result = layoutGrid(entities);
    const ys = [...new Set(result.map((e) => e.position.y))];
    expect(ys).toHaveLength(2);
  });

  it("높이가 큰 첫 행이 있어도 다음 행이 겹치지 않음", () => {
    const tall = createEntity({ name: "tall" });
    tall.height = 900;
    const entities = [
      tall,
      createEntity({ name: "t1" }),
      createEntity({ name: "t2" }),
      createEntity({ name: "t3" }),
      createEntity({ name: "next-row" }),
    ];

    const result = layoutGrid(entities);
    const firstRowMaxBottom = Math.max(...result.slice(0, 4).map((e) => e.position.y + e.height));
    expect(result[4].position.y).toBeGreaterThanOrEqual(firstRowMaxBottom + 80);
  });
});

describe("findEmptyPosition", () => {
  /** Many rows of small domains side by side, as an import of a large schema is laid out. */
  function createDomainLayout() {
    return layoutByDomain(Array.from({ length: 200 }, (_, i) =>
      createEntity({ name: `t${i}`, domain: `domain${Math.floor(i / 5)}` })), []);
  }

  function getBottom(entities: Entity[]): number {
    return Math.max(...entities.map((entity) => entity.position.y + entity.height));
  }

  it("도메인별로 배치된 다이어그램에서는 바로 아래에 새 테이블을 놓음", () => {
    const entities = createDomainLayout();
    const pos = findEmptyPosition(entities);
    // The box of its own domain stays clear of the box above.
    expect(pos.y - DOMAIN_BOX_PADDING - DOMAIN_LABEL_HEIGHT).toBeGreaterThan(getBottom(entities) + DOMAIN_BOX_PADDING);
    expect(pos.y).toBeLessThan(getBottom(entities) + 200);
    expect(pos.x).toBe(Math.min(...entities.map((entity) => entity.position.x)));
  });

  it("새 테이블 여러 개를 이어서 놓으면 옆으로 채운 뒤 다음 줄로 내려감", () => {
    const existing = createDomainLayout();
    const right = Math.max(...existing.map((entity) => entity.position.x + entity.width));
    const added: Entity[] = [];
    for (let i = 0; i < 40; i++) {
      const entity = createEntity({ name: `new${i}` });
      added.push({ ...entity, position: findEmptyPosition([...existing, ...added], entity) });
    }

    const rows = new Set(added.map((entity) => entity.position.y));
    expect(rows.size).toBeGreaterThan(1);
    expect(rows.size).toBeLessThan(20);
    expect(Math.min(...rows)).toBe(findEmptyPosition(existing).y);
    for (const [i, entity] of added.entries()) {
      expect(entity.position.x + entity.width).toBeLessThanOrEqual(right);
      for (const other of added.slice(i + 1)) {
        const isApart = entity.position.y !== other.position.y || Math.abs(entity.position.x - other.position.x) >= entity.width;
        expect(isApart).toBe(true);
      }
    }
  });

  it("빈 배열 - 시작 위치 반환", () => {
    const pos = findEmptyPosition([]);
    expect(pos.x).toBe(80);
    expect(pos.y).toBe(80);
  });

  it("기존 엔티티와 겹치지 않음", () => {
    const e1 = createEntity({ name: "t1" });
    e1.position = { x: 80, y: 80 };
    const pos = findEmptyPosition([e1]);
    // 겹치지 않는 위치
    const overlaps = e1.position.x < pos.x + 220 && e1.position.x + e1.width > pos.x &&
                     e1.position.y < pos.y + e1.height && e1.position.y + e1.height > pos.y;
    expect(overlaps).toBe(false);
  });

  it("수동 이동된 엔티티가 next grid slot을 차지해도 겹치지 않는 위치를 찾음", () => {
    const moved = createEntity({ name: "moved" });
    moved.position = { x: 420, y: 80 };

    const pos = findEmptyPosition([moved]);
    const overlaps = moved.position.x < pos.x + 220 && moved.position.x + moved.width > pos.x &&
                     moved.position.y < pos.y + moved.height && moved.position.y + moved.height > pos.y;

    expect(overlaps).toBe(false);
  });

  it("큰 엔티티가 있는 행 아래로 새 위치를 배치함", () => {
    const entities = Array.from({ length: 4 }, (_, i) => createEntity({ name: `t${i}` }));
    entities[0].height = 900;
    const laidOut = layoutGrid(entities);
    const pos = findEmptyPosition(laidOut);
    const firstRowMaxBottom = Math.max(...laidOut.map((e) => e.position.y + e.height));

    expect(pos.x).toBe(80);
    expect(pos.y).toBeGreaterThanOrEqual(firstRowMaxBottom + 80);
  });

  it("caps row scanning for extreme height/y blockers and falls back cleanly below maxBottom (SEC-10)", () => {
    const giant = createEntity({ name: "giant", position: { x: 0, y: 0 } });
    giant.width = 1500;
    giant.height = 1e9;
    const preferredBlocker = createEntity({ name: "blocker", position: { x: 2040, y: 80 } });
    preferredBlocker.width = 220;
    preferredBlocker.height = 40;

    const entities = [giant, preferredBlocker];
    const start = performance.now();
    const pos = findEmptyPosition(entities);
    const elapsedMs = performance.now() - start;

    expect(elapsedMs).toBeLessThan(250);
    expect(pos).toEqual({ x: 80, y: 1e9 + 80 });
    for (const e of entities) {
      const overlaps =
        e.position.x < pos.x + 220 &&
        e.position.x + e.width > pos.x &&
        e.position.y < pos.y + 40 &&
        e.position.y + e.height > pos.y;
      expect(overlaps).toBe(false);
    }
  });

  it("handles more than 500 occupied rows and extreme y=1e9 entities without stalling (SEC-10)", () => {
    // 504 full-width rows (multiple of 4 so preferred col=0, x=80 is blocked by row 126;
    // covers scan rows 0..503, exceeding MAX_SCAN_ROWS = 500)
    const manyRows = Array.from({ length: 504 }, (_, row) => {
      const e = createEntity({ name: `row_${row}`, position: { x: 80, y: 80 + row * 120 } });
      e.width = 1500;
      e.height = 40;
      return e;
    });
    const start1 = performance.now();
    const pos1 = findEmptyPosition(manyRows);
    expect(performance.now() - start1).toBeLessThan(500);
    const maxBottom = 80 + 503 * 120 + 40;
    expect(pos1).toEqual({ x: 80, y: maxBottom + 80 });
    for (const e of manyRows) {
      const overlaps =
        e.position.x < pos1.x + 220 &&
        e.position.x + e.width > pos1.x &&
        e.position.y < pos1.y + 40 &&
        e.position.y + e.height > pos1.y;
      expect(overlaps).toBe(false);
    }

    // Entity at y = 1e9 while row 0 col 0 (80, 80) is free and preferred (col 2 = 760, 80) is blocked
    const farEntity = createEntity({ name: "far", position: { x: 80, y: 1e9 } });
    farEntity.width = 220;
    farEntity.height = 40;
    const prefBlock = createEntity({ name: "pref_block", position: { x: 760, y: 80 } });
    prefBlock.width = 220;
    prefBlock.height = 40;
    const start2 = performance.now();
    const pos2 = findEmptyPosition([farEntity, prefBlock]);
    expect(performance.now() - start2).toBeLessThan(250);
    expect(pos2).toEqual({ x: 80, y: 80 });
  });

  it("handles malformed candidate sizes, non-finite coordinates, and extreme negative y cleanly", () => {
    const e1 = createEntity({ name: "t1", position: { x: 80, y: 80 } });
    e1.width = 220;
    e1.height = 40;
    const e2 = createEntity({ name: "t2", position: { x: 420, y: 80 } });
    e2.width = 220;
    e2.height = 40;

    // Negative/zero/NaN candidate height must not cause rowStep <= 0 infinite loop
    const negPos = findEmptyPosition([e1, e2], { width: 220, height: -80 });
    expect(Number.isFinite(negPos.x)).toBe(true);
    expect(Number.isFinite(negPos.y)).toBe(true);

    const nanPos = findEmptyPosition([e1, e2], { width: Number.NaN, height: Number.NaN });
    expect(Number.isFinite(nanPos.x)).toBe(true);
    expect(Number.isFinite(nanPos.y)).toBe(true);

    // Non-finite entity geometry must not return Infinity/NaN
    const infEntity = createEntity({ name: "inf", position: { x: 80, y: 80 } });
    infEntity.width = Number.POSITIVE_INFINITY;
    infEntity.height = 40;
    const infPos = findEmptyPosition([infEntity]);
    expect(Number.isFinite(infPos.x)).toBe(true);
    expect(Number.isFinite(infPos.y)).toBe(true);

    // Extreme negative y with preferred slot (col 2 = 760, 80) blocked -> scans row 0 and finds (80, 80)
    const negY = createEntity({ name: "neg_y", position: { x: 80, y: -1e9 } });
    negY.width = 220;
    negY.height = 40;
    const negYBlock = createEntity({ name: "neg_pref", position: { x: 760, y: 80 } });
    negYBlock.width = 220;
    negYBlock.height = 40;
    const negYPos = findEmptyPosition([negY, negYBlock]);
    expect(Number.isFinite(negYPos.x)).toBe(true);
    expect(Number.isFinite(negYPos.y)).toBe(true);
    expect(negYPos).toEqual({ x: 80, y: 80 });
  });

  it("never returns Infinity/NaN on float64 overflow with huge finite (1e308 / MAX_VALUE) candidates (SEC-10)", () => {
    // Horizontal 1e308 overflow (Challenger 2 Repro 1)
    const e1 = createEntity({ name: "e1", position: { x: 0, y: 0 } });
    e1.width = 1e308;
    e1.height = 1e308;
    const e2 = createEntity({ name: "e2", position: { x: 1e308, y: 0 } });
    e2.width = 1e308;
    e2.height = 1e308;
    const startH = performance.now();
    const posH = findEmptyPosition([e1, e2], { width: 1e308, height: 40 });
    expect(performance.now() - startH).toBeLessThan(250);
    expect(Number.isFinite(posH.x)).toBe(true);
    expect(Number.isFinite(posH.y)).toBe(true);
    expect(posH).toEqual({ x: 80, y: 1e308 });
    for (const e of [e1, e2]) {
      const overlaps =
        e.position.x < posH.x + 1e308 &&
        e.position.x + e.width > posH.x &&
        e.position.y < posH.y + 40 &&
        e.position.y + e.height > posH.y;
      expect(overlaps).toBe(false);
    }

    // Vertical 1e308 overflow (Challenger 2 Repro 2)
    const t1 = createEntity({ name: "t1", position: { x: 0, y: 0 } });
    t1.width = Number.POSITIVE_INFINITY;
    t1.height = 1e308;
    const t2 = createEntity({ name: "t2", position: { x: 0, y: 1e308 } });
    t2.width = Number.POSITIVE_INFINITY;
    t2.height = 1e308;
    const startV = performance.now();
    const posV = findEmptyPosition([t1, t2], { width: 220, height: 1e308 });
    expect(performance.now() - startV).toBeLessThan(250);
    expect(Number.isFinite(posV.x)).toBe(true);
    expect(Number.isFinite(posV.y)).toBe(true);

    // Both axes Number.MAX_VALUE
    const m1 = createEntity({ name: "m1", position: { x: 0, y: 0 } });
    m1.width = Number.MAX_VALUE;
    m1.height = Number.MAX_VALUE;
    const m2 = createEntity({ name: "m2", position: { x: 80, y: 80 } });
    m2.width = Number.MAX_VALUE;
    m2.height = Number.MAX_VALUE;
    const startM = performance.now();
    const posM = findEmptyPosition([m1, m2], { width: Number.MAX_VALUE, height: Number.MAX_VALUE });
    expect(performance.now() - startM).toBeLessThan(250);
    expect(Number.isFinite(posM.x)).toBe(true);
    expect(Number.isFinite(posM.y)).toBe(true);
  });
});

function makeNode(id: string, name = id) {
  const e = createEntity({ name, position: { x: 0, y: 0 } });
  e.id = id;
  e.width = 220;
  e.height = 80;
  return e;
}

function linkParentToChild(parentId: string, childId: string) {
  // In Relation model: targetEntityId = parent/PK, sourceEntityId = child/FK
  return createRelation({
    sourceEntityId: childId,
    sourceColumnId: `${childId}_fk`,
    targetEntityId: parentId,
    targetColumnId: `${parentId}_id`,
    cardinality: "N:1",
  });
}

describe("autoLayout", () => {
  it("handles empty and single-entity inputs (respecting custom padding)", () => {
    expect(autoLayout([], [])).toEqual([]);

    const single = makeNode("u", "users");
    expect(autoLayout([single], [])[0].position).toEqual({ x: 80, y: 80 });
    expect(autoLayout([single], [], { padding: 120 })[0].position).toEqual({ x: 120, y: 120 });
  });

  it("lays out chains in both TB and LR directions", () => {
    const users = makeNode("users");
    const orders = makeNode("orders");
    const items = makeNode("order_items");
    const rels = [linkParentToChild("users", "orders"), linkParentToChild("orders", "order_items")];

    const tb = autoLayout([items, orders, users], rels, { direction: "TB" });
    const tbById = new Map(tb.map((e) => [e.id, e.position]));
    expect(tbById.get("users")!.y).toBeLessThan(tbById.get("orders")!.y);
    expect(tbById.get("orders")!.y).toBeLessThan(tbById.get("order_items")!.y);

    const lr = autoLayout([items, orders, users], rels, { direction: "LR" });
    const lrById = new Map(lr.map((e) => [e.id, e.position]));
    expect(lrById.get("users")!.x).toBeLessThan(lrById.get("orders")!.x);
    expect(lrById.get("orders")!.x).toBeLessThan(lrById.get("order_items")!.x);
  });

  it("lays out trees, asymmetric diamonds (longest path), and multi-root DAGs accurately", () => {
    // Tree
    const treeEntities = [makeNode("root"), makeNode("childA"), makeNode("childB"), makeNode("grandchild")];
    const treeRels = [
      linkParentToChild("root", "childA"),
      linkParentToChild("root", "childB"),
      linkParentToChild("childA", "grandchild"),
    ];
    const treePos = new Map(autoLayout(treeEntities, treeRels).map((e) => [e.id, e.position]));
    expect(treePos.get("childA")!.y).toBe(treePos.get("childB")!.y);
    expect(treePos.get("childA")!.y).toBeGreaterThan(treePos.get("root")!.y);
    expect(treePos.get("grandchild")!.y).toBeGreaterThan(treePos.get("childA")!.y);

    // Asymmetric diamond: A -> B -> C -> D and shortcut A -> D
    const diamondEntities = [makeNode("A"), makeNode("B"), makeNode("C"), makeNode("D")];
    const diamondRels = [
      linkParentToChild("A", "B"),
      linkParentToChild("B", "C"),
      linkParentToChild("C", "D"),
      linkParentToChild("A", "D"),
    ];
    const dPos = new Map(autoLayout(diamondEntities, diamondRels).map((e) => [e.id, e.position]));
    expect(dPos.get("A")!.y).toBeLessThan(dPos.get("B")!.y);
    expect(dPos.get("B")!.y).toBeLessThan(dPos.get("C")!.y);
    expect(dPos.get("C")!.y).toBeLessThan(dPos.get("D")!.y);

    // Multi-root DAG: R1 -> M, R2 -> X -> M
    const multiEntities = [makeNode("R1"), makeNode("R2"), makeNode("X"), makeNode("M")];
    const multiRels = [
      linkParentToChild("R1", "M"),
      linkParentToChild("R2", "X"),
      linkParentToChild("X", "M"),
    ];
    const mPos = new Map(autoLayout(multiEntities, multiRels).map((e) => [e.id, e.position]));
    expect(mPos.get("R1")!.y).toBe(mPos.get("R2")!.y);
    expect(mPos.get("R1")!.y).toBeLessThan(mPos.get("X")!.y);
    expect(mPos.get("X")!.y).toBeLessThan(mPos.get("M")!.y);
  });

  it("handles disconnected components, self-loops, dangling relations, and simple cycles", () => {
    const entities = [makeNode("A"), makeNode("B"), makeNode("C"), makeNode("solo")];
    const rels = [
      linkParentToChild("A", "B"),
      linkParentToChild("B", "C"),
      linkParentToChild("C", "A"), // cycle
      linkParentToChild("solo", "solo"), // self-loop
      linkParentToChild("missing_parent", "solo"), // dangling
    ];

    const laidOut = autoLayout(entities, rels);
    expect(laidOut).toHaveLength(4);
    for (const e of laidOut) {
      expect(Number.isFinite(e.position.x)).toBe(true);
      expect(Number.isFinite(e.position.y)).toBe(true);
    }
    const pos = new Map(laidOut.map((e) => [e.id, e.position]));
    expect(pos.get("solo")!.y).toBe(pos.get("A")!.y);
    expect(new Set([pos.get("A")!.y, pos.get("B")!.y, pos.get("C")!.y]).size).toBe(3);
  });

  it("breaks cycles accurately when entity IDs contain '->' delimiters (SEC-10)", () => {
    const e1 = makeNode("a->b");
    const e2 = makeNode("b");
    const e3 = makeNode("x->y->z");
    const rels = [
      linkParentToChild("a->b", "b"),
      linkParentToChild("b", "a->b"),
      linkParentToChild("b", "a->b"), // duplicate parallel edge
      linkParentToChild("b", "x->y->z"),
      linkParentToChild("x->y->z", "a->b"),
    ];

    const start = performance.now();
    const laidOut = autoLayout([e1, e2, e3], rels);
    expect(performance.now() - start).toBeLessThan(250);

    const pos = new Map(laidOut.map((e) => [e.id, e.position]));
    for (const p of pos.values()) {
      expect(Number.isFinite(p.x)).toBe(true);
      expect(Number.isFinite(p.y)).toBe(true);
    }
    expect(pos.get("a->b")!.y).not.toBe(pos.get("b")!.y);
    expect(pos.get("b")!.y).not.toBe(pos.get("x->y->z")!.y);
  });

  it("completes 20-diamond chain (41 nodes, 60 edges) in O(V+E) time under 250ms (SEC-10)", () => {
    const diamonds = 20;
    const entities = [makeNode("n0")];
    const relations = [];

    for (let i = 0; i < diamonds; i++) {
      const prev = i === 0 ? "n0" : `b${i - 1}`;
      const aId = `a${i}`;
      const bId = `b${i}`;
      entities.push(makeNode(aId), makeNode(bId));
      relations.push(
        linkParentToChild(prev, aId),
        linkParentToChild(prev, bId),
        linkParentToChild(aId, bId),
      );
    }

    const start = performance.now();
    const laidOut = autoLayout(entities, relations);
    const elapsedMs = performance.now() - start;

    expect(elapsedMs).toBeLessThan(250);
    expect(laidOut).toHaveLength(41);

    const pos = new Map(laidOut.map((e) => [e.id, e.position]));
    let prevY = pos.get("n0")!.y;
    expect(Number.isFinite(prevY)).toBe(true);
    for (let i = 0; i < diamonds; i++) {
      const aY = pos.get(`a${i}`)!.y;
      const bY = pos.get(`b${i}`)!.y;
      expect(aY).toBeGreaterThan(prevY);
      expect(bY).toBeGreaterThan(aY);
      prevY = bY;
    }
  });

  it("clamps non-positive or non-finite maxColumnsPerRow in layoutGrid without NaN positions", () => {
    const nodes = [makeNode("a"), makeNode("b"), makeNode("c")];
    for (const badCols of [0, -2, Number.NaN, Number.POSITIVE_INFINITY]) {
      const laidOut = layoutGrid(nodes, { maxColumnsPerRow: badCols });
      expect(laidOut).toHaveLength(3);
      for (const entity of laidOut) {
        expect(Number.isFinite(entity.position.x)).toBe(true);
        expect(Number.isFinite(entity.position.y)).toBe(true);
      }
    }
  });
});
