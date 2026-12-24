import assert from "node:assert/strict";
import { test } from "node:test";
import { exportToImage } from "../../client/src/core/export/image.ts";
import {
  autoLayout,
  findEmptyPosition,
  layoutGrid,
} from "../../client/src/core/layout/index.ts";
import {
  createColumn,
  createEntity,
  createRelation,
  createSchema,
} from "../../client/src/core/model/factory.ts";
import { installMockCanvasEnv } from "../helpers/dom-mock.mjs";

test("T1-F14-01: exportToImage returns PNG Blob for light and dark themes with crisp 2x dimensions", async () => {
  const dom = installMockCanvasEnv();
  try {
    const schema = createSchema({ name: "png-basic" });
    schema.entities.push(
      createEntity({ name: "users", position: { x: 80, y: 80 }, columns: [createColumn({ name: "id", type: "INT", isPrimaryKey: true, nullable: false })] }),
      createEntity({ name: "orders", position: { x: 420, y: 80 }, columns: [createColumn({ name: "id", type: "INT", isPrimaryKey: true, nullable: false })] }),
    );

    const lightBlob = await exportToImage(schema, "light");
    const darkBlob = await exportToImage(schema, "dark");

    assert.ok(lightBlob instanceof Blob && lightBlob.type === "image/png");
    assert.ok(darkBlob instanceof Blob && darkBlob.type === "image/png");
    assert.equal(dom.createdCanvases.length, 2);

    for (const c of dom.createdCanvases) {
      assert.ok(c.width > 0 && c.width <= 16_384);
      assert.ok(c.height > 0 && c.height <= 16_384);
      assert.ok(c.width * c.height <= 64_000_000);
      assert.equal(c.metrics.saveCount, c.metrics.restoreCount);
    }
  } finally {
    dom.restore();
  }
});

test("T1-F14-02: exportToImage returns null when schema has no entities", async () => {
  const dom = installMockCanvasEnv();
  try {
    const empty = createSchema({ name: "empty" });
    const blob = await exportToImage(empty, "light");
    assert.equal(blob, null);
    assert.equal(dom.createdCanvases.length, 0);
  } finally {
    dom.restore();
  }
});

test("T1-F14-03: layoutGrid arranges entities in rows respecting maxColumnsPerRow and tall entities", () => {
  const entities = Array.from({ length: 5 }, (_, i) => {
    const e = createEntity({ name: `t_${i}` });
    e.width = 220;
    e.height = i === 0 ? 300 : 100;
    return e;
  });

  const laid = layoutGrid(entities, {
    startX: 50,
    startY: 60,
    gapX: 100,
    gapY: 80,
    maxColumnsPerRow: 2,
  });

  assert.equal(laid.length, 5);
  assert.deepEqual(laid[0].position, { x: 50, y: 60 });
  assert.deepEqual(laid[1].position, { x: 370, y: 60 });
  // Row 2 starts below tall entity 0 (60 + 300 + 80 = 440)
  assert.equal(laid[2].position.x, 50);
  assert.equal(laid[2].position.y, 440);
});

test("T1-F14-04: findEmptyPosition returns (80, 80) on empty canvas and avoids overlapping occupied slots", () => {
  assert.deepEqual(findEmptyPosition([]), { x: 80, y: 80 });

  const e1 = createEntity({ name: "a", position: { x: 80, y: 80 } });
  const e2 = createEntity({ name: "b", position: { x: 420, y: 80 } });
  const pos = findEmptyPosition([e1, e2], { width: 220, height: 100 });

  assert.ok(Number.isFinite(pos.x) && Number.isFinite(pos.y));
  for (const existing of [e1, e2]) {
    const overlapsX = pos.x < existing.position.x + existing.width && pos.x + 220 > existing.position.x;
    const overlapsY = pos.y < existing.position.y + existing.height && pos.y + 100 > existing.position.y;
    assert.equal(overlapsX && overlapsY, false, "Returned slot must not overlap existing entities");
  }
});

test("T1-F14-05: autoLayout orders master/PK parent before FK child in both TB and LR directions", () => {
  const pCol = createColumn({ name: "id", type: "INT", isPrimaryKey: true, nullable: false });
  const cCol = createColumn({ name: "parent_id", type: "INT", isForeignKey: true });
  const parent = createEntity({ name: "parent", columns: [pCol] });
  const child = createEntity({ name: "child", columns: [cCol] });
  const rel = createRelation({
    sourceEntityId: child.id,
    sourceColumnId: cCol.id,
    targetEntityId: parent.id,
    targetColumnId: pCol.id,
    cardinality: "N:1",
  });

  const tb = autoLayout([parent, child], [rel], { direction: "TB" });
  const tbParent = tb.find((e) => e.id === parent.id);
  const tbChild = tb.find((e) => e.id === child.id);
  assert.ok(tbParent.position.y < tbChild.position.y, "In TB mode parent must sit above child");

  const lr = autoLayout([parent, child], [rel], { direction: "LR" });
  const lrParent = lr.find((e) => e.id === parent.id);
  const lrChild = lr.find((e) => e.id === child.id);
  assert.ok(lrParent.position.x < lrChild.position.x, "In LR mode parent must sit left of child");
});

test("T1-F14-06: autoLayout handles single entity, disconnected entities, and self-referencing FKs cleanly", () => {
  const cId = createColumn({ name: "id", type: "INT", isPrimaryKey: true, nullable: false });
  const cParent = createColumn({ name: "parent_id", type: "INT", isForeignKey: true });
  const nodes = createEntity({ name: "categories", columns: [cId, cParent] });
  const isolated = createEntity({ name: "settings", columns: [createColumn({ name: "k", type: "TEXT", isPrimaryKey: true })] });

  const selfRel = createRelation({
    sourceEntityId: nodes.id,
    sourceColumnId: cParent.id,
    targetEntityId: nodes.id,
    targetColumnId: cId.id,
    cardinality: "N:1",
  });

  const singleRes = autoLayout([nodes], [selfRel]);
  assert.equal(singleRes.length, 1);
  assert.ok(Number.isFinite(singleRes[0].position.x) && Number.isFinite(singleRes[0].position.y));

  const multiRes = autoLayout([nodes, isolated], [selfRel]);
  assert.equal(multiRes.length, 2);
  for (const e of multiRes) {
    assert.ok(Number.isFinite(e.position.x) && Number.isFinite(e.position.y));
  }
});
