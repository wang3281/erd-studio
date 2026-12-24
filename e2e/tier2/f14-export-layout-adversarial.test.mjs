import assert from "node:assert/strict";
import { test } from "node:test";
import { exportToImage } from "../../client/src/core/export/image.ts";
import {
  createColumn,
  createEntity,
  createRelation,
  createSchema,
} from "../../client/src/core/model/factory.ts";
import { installMockCanvasEnv } from "../helpers/dom-mock.mjs";
import { runInBoundedWorker } from "../helpers/dos-worker.mjs";
import { clientSrc } from "../helpers/paths.mjs";

const LAYOUT_MODULE = clientSrc("core", "layout", "index.ts");

test("T2-F14-01: exportToImage clamps extreme horizontal spread to max axis <= 16,384 px and <= 64M px", async () => {
  const dom = installMockCanvasEnv();
  try {
    const schema = createSchema({ name: "wide-spread" });
    schema.entities.push(
      createEntity({ name: "left", position: { x: 0, y: 0 } }),
      createEntity({ name: "right", position: { x: 100_000, y: 0 } }),
    );

    const blob = await exportToImage(schema, "light");
    assert.ok(blob instanceof Blob);
    const c = dom.createdCanvases[0];
    assert.ok(c.width > 0 && c.width <= 16_384, `Canvas width ${c.width} exceeded 16,384 px cap`);
    assert.ok(c.height > 0 && c.height <= 16_384, `Canvas height ${c.height} exceeded 16,384 px cap`);
    assert.ok(c.width * c.height <= 64_000_000, `Canvas pixels ${c.width * c.height} exceeded 64M cap`);
    assert.ok(
      c.width > c.height * 4 && c.height < 100,
      `Expected proportional dynamic scale-down on 100,000x~120 spread (not crop-only clamp), got ${c.width}x${c.height}`,
    );
  } finally {
    dom.restore();
  }
});

test("T2-F14-02: exportToImage enforces 64M pixel budget on huge square bounding box (10k x 10k)", async () => {
  const dom = installMockCanvasEnv();
  try {
    const schema = createSchema({ name: "huge-square" });
    schema.entities.push(
      createEntity({ name: "origin", position: { x: 0, y: 0 } }),
      createEntity({ name: "far", position: { x: 10_000, y: 10_000 } }),
    );

    const blob = await exportToImage(schema, "dark");
    assert.ok(blob instanceof Blob);
    const c = dom.createdCanvases[0];
    assert.ok(c.width > 0 && c.width <= 16_384, `Canvas width ${c.width} exceeded 16,384 px`);
    assert.ok(c.height > 0 && c.height <= 16_384, `Canvas height ${c.height} exceeded 16,384 px`);
    assert.ok(
      c.width * c.height <= 64_000_000,
      `Canvas pixel area ${c.width}x${c.height}=${c.width * c.height} exceeded 64,000,000 px budget`,
    );
  } finally {
    dom.restore();
  }
});

test("T2-F14-03: exportToImage handles extreme negative-to-positive coordinates safely within pixel limits", async () => {
  const dom = installMockCanvasEnv();
  try {
    const schema = createSchema({ name: "neg-pos" });
    schema.entities.push(
      createEntity({ name: "neg", position: { x: -50_000, y: -50_000 } }),
      createEntity({ name: "pos", position: { x: 50_000, y: 50_000 } }),
    );

    const blob = await exportToImage(schema, "light");
    assert.ok(blob instanceof Blob);
    const c = dom.createdCanvases[0];
    assert.ok(Number.isFinite(c.width) && c.width > 0 && c.width <= 16_384);
    assert.ok(Number.isFinite(c.height) && c.height > 0 && c.height <= 16_384);
    assert.ok(c.width * c.height <= 64_000_000);
  } finally {
    dom.restore();
  }
});

test("T2-F14-04 (DoS Worker): findEmptyPosition with 4 tall y=1e9 column blockers finishes <150ms", async () => {
  const blockers = [80, 420, 760, 1100].map((x, idx) => {
    const e = createEntity({ name: `wall_${idx}`, position: { x, y: 80 } });
    e.width = 220;
    e.height = 1e9;
    return e;
  });
  // Also block preferred slot below the last entity so findEmptyPosition enters the rowLimit scan loop
  const preferredBlocker = createEntity({ name: "pref_block", position: { x: 420, y: 1e9 + 160 } });
  preferredBlocker.width = 220;
  preferredBlocker.height = 40;

  const { result, elapsedMs } = await runInBoundedWorker({
    modulePath: LAYOUT_MODULE,
    exportName: "findEmptyPosition",
    args: [[...blockers, preferredBlocker], { width: 220, height: 100 }],
    hardTimeoutMs: 2_000,
  });

  assert.ok(elapsedMs < 150, `Expected findEmptyPosition < 150ms, took ${elapsedMs.toFixed(1)}ms`);
  assert.ok(Number.isFinite(result.x) && Number.isFinite(result.y));
});

test("T2-F14-05 (DoS Worker): autoLayout on 2,200-node sparse spine+fanout DAG finishes <350ms (O(V+E) Kahn vs O(V^3) BFS)", async () => {
  // Sparse O(V)-edge DAG (N=2,200, 2N-3 = 4,397 edges):
  //   root fanout 0 -> (N-1), ..., 0 -> 1 plus spine 1 -> 2 -> ... -> (N-1).
  // Unpatched BFS queue.shift() performs O(V^2) re-enqueues x O(V) shift (>1,050ms even warm);
  // O(V+E) Kahn topological sort visits each vertex/edge once (~35ms seq / <=85ms 4-way, ceiling 350ms).
  const count = 2_200;
  const nodes = Array.from({ length: count }, (_, i) =>
    createEntity({
      name: `n_${i}`,
      columns: [createColumn({ name: "id", type: "INT", isPrimaryKey: true, nullable: false })],
    }),
  );
  const relations = [];
  for (let j = count - 1; j >= 1; j--) {
    relations.push(
      createRelation({
        targetEntityId: nodes[0].id,
        targetColumnId: nodes[0].columns[0].id,
        sourceEntityId: nodes[j].id,
        sourceColumnId: nodes[j].columns[0].id,
        cardinality: "N:1",
      }),
    );
  }
  for (let i = 1; i < count - 1; i++) {
    relations.push(
      createRelation({
        targetEntityId: nodes[i].id,
        targetColumnId: nodes[i].columns[0].id,
        sourceEntityId: nodes[i + 1].id,
        sourceColumnId: nodes[i + 1].columns[0].id,
        cardinality: "N:1",
      }),
    );
  }

  const { result, elapsedMs } = await runInBoundedWorker({
    modulePath: LAYOUT_MODULE,
    exportName: "autoLayout",
    args: [nodes, relations, { direction: "TB" }],
    hardTimeoutMs: 2_500,
  });

  assert.ok(elapsedMs < 350, `Expected 2,200-node sparse DAG autoLayout < 350ms, took ${elapsedMs.toFixed(1)}ms`);
  assert.equal(result.length, nodes.length);
  const byId = new Map(result.map((e) => [e.id, e]));
  for (let i = 0; i < count - 1; i++) {
    assert.ok(
      byId.get(nodes[i].id).position.y < byId.get(nodes[i + 1].id).position.y,
      `Expected topological ordering n_${i}.y < n_${i + 1}.y`,
    );
  }
});

test('T2-F14-06 (DoS Worker): autoLayout on cyclic graph with "->" in entity IDs finishes <150ms without looping', async () => {
  const cA = createColumn({ name: "id", type: "INT", isPrimaryKey: true });
  const cB = createColumn({ name: "id", type: "INT", isPrimaryKey: true });
  const a = { ...createEntity({ name: "svc_a", columns: [cA] }), id: "svc->a" };
  const b = { ...createEntity({ name: "svc_b", columns: [cB] }), id: "svc->b" };

  const relations = [
    createRelation({
      targetEntityId: a.id,
      targetColumnId: cA.id,
      sourceEntityId: b.id,
      sourceColumnId: cB.id,
      cardinality: "N:1",
    }),
    createRelation({
      targetEntityId: b.id,
      targetColumnId: cB.id,
      sourceEntityId: a.id,
      sourceColumnId: cA.id,
      cardinality: "N:1",
    }),
  ];

  const { result, elapsedMs } = await runInBoundedWorker({
    modulePath: LAYOUT_MODULE,
    exportName: "autoLayout",
    args: [[a, b], relations],
    hardTimeoutMs: 2_000,
  });

  assert.ok(elapsedMs < 150, `Expected cyclic '->' autoLayout < 150ms, took ${elapsedMs.toFixed(1)}ms`);
  assert.equal(result.length, 2);
  for (const e of result) {
    assert.ok(Number.isFinite(e.position.x) && Number.isFinite(e.position.y));
  }
});
