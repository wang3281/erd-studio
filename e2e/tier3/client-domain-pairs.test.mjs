import assert from "node:assert/strict";
import { test } from "node:test";
import { render } from "../../client/src/canvas/renderer.ts";
import { exportToImage } from "../../client/src/core/export/image.ts";
import { generateDBML } from "../../client/src/core/generator/dbml.ts";
import { generateDDL } from "../../client/src/core/generator/ddl.ts";
import { generateMermaid } from "../../client/src/core/generator/mermaid.ts";
import { autoLayout, findEmptyPosition } from "../../client/src/core/layout/index.ts";
import {
  createColumn,
  createEntity,
  createRelation,
  createSchema,
} from "../../client/src/core/model/factory.ts";
import { parseDDL } from "../../client/src/core/parser/index.ts";
import { importFromJSON } from "../../client/src/core/storage/index.ts";
import { createMockCanvasContext, installMockCanvasEnv } from "../helpers/dom-mock.mjs";
import { runInBoundedWorker } from "../helpers/dos-worker.mjs";
import { clientSrc } from "../helpers/paths.mjs";

const PARSER_MODULE = clientSrc("core", "parser", "index.ts");
const LAYOUT_MODULE = clientSrc("core", "layout", "index.ts");

test("T3-01 (F15+F11+F12+F13): hostile JSON import -> DDL/DBML/Mermaid export -> DDL re-import chain", () => {
  const hostileJson = JSON.stringify({
    version: 1,
    name: "polyglot-chain",
    __rogueRoot: true,
    entities: [
      {
        id: "e1",
        name: "users",
        comment: 98765,
        extraEnt: "strip-me",
        position: { x: 80, y: 80 },
        width: 220,
        height: 120,
        columns: [
          {
            id: "c1",
            name: "id",
            type: "INT; DROP TABLE users;--",
            nullable: "false",
            isPrimaryKey: true,
            isForeignKey: false,
            defaultValue: 123,
            comment: { bad: true },
          },
          {
            id: "c2",
            name: "status",
            type: "VARCHAR(32)",
            nullable: false,
            isPrimaryKey: false,
            isForeignKey: false,
            defaultValue: "ok`;\n}\nTable evil {\n id int",
            comment: 'safe"\n%%{init: {"securityLevel":"loose"}}%%',
          },
        ],
      },
    ],
    relations: [],
    viewport: { x: 0, y: 0, zoom: 1 },
  });

  const { schema, error } = importFromJSON(hostileJson);
  assert.equal(error, null);
  assert.equal(Object.prototype.hasOwnProperty.call(schema, "__rogueRoot"), false);
  assert.equal(schema.entities[0].comment, undefined);
  assert.equal(schema.entities[0].columns[0].comment, undefined);

  for (const dialect of ["postgresql", "mysql"]) {
    const ddl = generateDDL(schema, { dialect });
    assert.doesNotMatch(ddl, /\bDROP\s+TABLE\b/i);
    const reparsed = parseDDL(ddl);
    assert.deepEqual(reparsed.errors, []);
    assert.equal(reparsed.schema.entities.length, 1);
  }

  const mmd = generateMermaid(schema);
  assert.ok(!mmd.includes("%%{"));

  const dbml = generateDBML(schema);
  assert.equal((dbml.match(/^Table\s+/gm) ?? []).length, 1);
});

test("T3-02 (F13+F14+F17): MySQL DDL parse -> autoLayout -> render() balance -> PNG export pipeline", async () => {
  const dom = installMockCanvasEnv();
  try {
    const ddl = `
      CREATE TABLE customers (
        id INT AUTO_INCREMENT PRIMARY KEY,
        code VARCHAR(32) NOT NULL,
        email VARCHAR(255),
        PRIMARY KEY (id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='Customer master';
      CREATE TABLE orders (
        id INT AUTO_INCREMENT PRIMARY KEY,
        customer_id INT NOT NULL,
        billing_customer_id INT,
        FOREIGN KEY (customer_id) REFERENCES customers(id),
        FOREIGN KEY (billing_customer_id) REFERENCES customers(id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='Order ledger';
      CREATE UNIQUE INDEX ux_cust_email ON customers (email)
    `;

    const { result: parsed, elapsedMs } = await runInBoundedWorker({
      modulePath: PARSER_MODULE,
      exportName: "parseDDL",
      args: [ddl],
      hardTimeoutMs: 2_000,
    });
    assert.ok(elapsedMs < 250, `Expected MySQL DDL parse < 250ms, took ${elapsedMs.toFixed(1)}ms`);
    assert.deepEqual(parsed.errors, []);
    assert.equal(parsed.schema.entities.length, 2);

    const cust = parsed.schema.entities.find((e) => e.name === "customers");
    assert.equal(cust.comment, "Customer master");
    assert.equal(cust.columns.find((c) => c.name === "email")?.isUnique, true);

    const laidEntities = autoLayout(parsed.schema.entities, parsed.schema.relations, { direction: "LR" });
    const laidSchema = { ...parsed.schema, entities: laidEntities };

    const { ctx, metrics } = createMockCanvasContext();
    render(ctx, laidSchema, { offsetX: 0, offsetY: 0, zoom: 1 }, { type: "none" }, 1400, 800);
    assert.equal(metrics.saveCount, metrics.restoreCount);
    assert.equal(metrics.depth, 0);

    const blob = await exportToImage(laidSchema, "light");
    assert.ok(blob instanceof Blob && blob.type === "image/png");
    const c = dom.createdCanvases.at(-1);
    assert.ok(c.width <= 16_384 && c.height <= 16_384 && c.width * c.height <= 64_000_000);
  } finally {
    dom.restore();
  }
});

test("T3-03 (F11+F13): reserved words and escaped Korean/backslash comments round-trip cleanly in PG and MySQL", () => {
  const schema = createSchema({ name: "reserved-rt" });
  schema.entities.push(
    createEntity({
      name: "user",
      comment: "사용자's \\ 계정",
      columns: [
        createColumn({ name: "case", type: "INT", isPrimaryKey: true, nullable: false }),
        createColumn({ name: "limit", type: "INT", comment: "최대 \\ 한도 '100'" }),
        createColumn({ name: "offset", type: "INT" }),
        createColumn({ name: "with", type: "VARCHAR(64)" }),
        createColumn({ name: "end", type: "VARCHAR(64)" }),
      ],
    }),
  );

  for (const dialect of ["postgresql", "mysql"]) {
    const ddl = generateDDL(schema, { dialect });
    const parsed = parseDDL(ddl);
    assert.deepEqual(parsed.errors, [], `${dialect} reserved-word DDL must parse with 0 errors`);
    assert.equal(parsed.schema.entities.length, 1);

    const ent = parsed.schema.entities[0];
    assert.equal(ent.name, "user");
    assert.equal(ent.comment, "사용자's \\ 계정");
    assert.deepEqual(
      ent.columns.map((c) => c.name),
      ["case", "limit", "offset", "with", "end"],
    );
    assert.equal(ent.columns[1].comment, "최대 \\ 한도 '100'");
  }
});

test("T3-04 (F12+F13): Korean DDL parses cleanly and exports deduplicated Mermaid IDs and valid DBML", () => {
  const sql = `
    CREATE TABLE 사용자 (
      id INT PRIMARY KEY,
      이메일 VARCHAR(255) NOT NULL
    );
    CREATE TABLE 관리자 (
      id INT PRIMARY KEY,
      사용자_id INT NOT NULL,
      FOREIGN KEY (사용자_id) REFERENCES 사용자(id)
    );
  `;
  const parsed = parseDDL(sql);
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.schema.entities.length, 2);

  const mmd = generateMermaid(parsed.schema);
  const ids = [...mmd.matchAll(/^\s{2}([^\s{]+)\s*\{$/gm)].map((m) => m[1]);
  assert.equal(ids.length, 2);
  assert.notEqual(ids[0], ids[1], "Korean tables parsed from DDL must receive distinct Mermaid IDs");
  assert.match(mmd, new RegExp(`${ids[1]}\\s+\\}o--\\|\\|\\s+${ids[0]}`));

  const dbml = generateDBML(parsed.schema);
  assert.equal((dbml.match(/^Table\s+/gm) ?? []).length, 2);
  assert.equal((dbml.match(/^Ref:\s+/gm) ?? []).length, 1);
});

test("T3-17 (F13+F14 DoS Chain): adversarial DDL -> extreme coords -> layout -> findEmptyPosition -> PNG export bounded", async () => {
  const dom = installMockCanvasEnv();
  try {
    const t0 = performance.now();
    const ddl = `
      CREATE TABLE t1 (a VARCHAR(20), b VARCHAR(20), PRIMARY KEY (a(10)), UNIQUE (b(5)), note TEXT);
      CREATE TABLE t2 (id INT PRIMARY KEY, t1_a VARCHAR(20), FOREIGN KEY (t1_a) REFERENCES t1(a));
    `;
    const { result: parsed, elapsedMs: parseMs } = await runInBoundedWorker({
      modulePath: PARSER_MODULE,
      exportName: "parseDDL",
      args: [ddl],
      hardTimeoutMs: 2_000,
    });
    assert.ok(parseMs < 250, `Expected adversarial DDL parse < 250ms, took ${parseMs.toFixed(1)}ms`);
    assert.equal(parsed.schema.entities.length, 2);

    // Mutate to extreme coordinates before running layout + PNG export
    const mutated = parsed.schema.entities.map((e, i) => ({
      ...e,
      position: { x: i * 1_000_000, y: i * 1_000_000 },
    }));

    const { result: laid, elapsedMs: layoutMs } = await runInBoundedWorker({
      modulePath: LAYOUT_MODULE,
      exportName: "autoLayout",
      args: [mutated, parsed.schema.relations],
      hardTimeoutMs: 2_000,
    });
    assert.ok(layoutMs < 150, `Expected autoLayout < 150ms, took ${layoutMs.toFixed(1)}ms`);
    const nextSlot = findEmptyPosition(laid, { width: 220, height: 100 });
    assert.ok(Number.isFinite(nextSlot.x) && Number.isFinite(nextSlot.y));

    const blob = await exportToImage({ ...parsed.schema, entities: mutated }, "light");
    assert.ok(blob instanceof Blob);
    const c = dom.createdCanvases.at(-1);
    assert.ok(c.width <= 16_384 && c.height <= 16_384 && c.width * c.height <= 64_000_000);

    const totalMs = performance.now() - t0;
    assert.ok(totalMs < 2_500, `DoS chain took too long: ${totalMs.toFixed(1)}ms`);
  } finally {
    dom.restore();
  }
});

test('T3-23 (F14+F17): cyclic "->" entity IDs with parallel FKs -> autoLayout -> render() & exportToImage() balanced', async () => {
  const dom = installMockCanvasEnv();
  try {
    const a1 = createColumn({ name: "id", type: "INT", isPrimaryKey: true, nullable: false });
    const a2 = createColumn({ name: "b_ref", type: "INT", isForeignKey: true });
    const b1 = createColumn({ name: "id", type: "INT", isPrimaryKey: true, nullable: false });
    const b2 = createColumn({ name: "a_ref1", type: "INT", isForeignKey: true });
    const b3 = createColumn({ name: "a_ref2", type: "INT", isForeignKey: true });

    const entA = { ...createEntity({ name: "svc_a", columns: [a1, a2] }), id: "ns->alpha" };
    const entB = { ...createEntity({ name: "svc_b", columns: [b1, b2, b3] }), id: "ns->beta" };
    const rels = [
      createRelation({ sourceEntityId: entB.id, sourceColumnId: b2.id, targetEntityId: entA.id, targetColumnId: a1.id, cardinality: "N:1" }),
      createRelation({ sourceEntityId: entB.id, sourceColumnId: b3.id, targetEntityId: entA.id, targetColumnId: a1.id, cardinality: "N:1" }),
      createRelation({ sourceEntityId: entA.id, sourceColumnId: a2.id, targetEntityId: entB.id, targetColumnId: b1.id, cardinality: "1:1" }),
    ];

    const { result: laid, elapsedMs } = await runInBoundedWorker({
      modulePath: LAYOUT_MODULE,
      exportName: "autoLayout",
      args: [[entA, entB], rels],
      hardTimeoutMs: 2_000,
    });
    assert.ok(elapsedMs < 150, `Expected cyclic '->' autoLayout < 150ms, took ${elapsedMs.toFixed(1)}ms`);

    const schema = { ...createSchema({ name: "cyclic-parallel" }), entities: laid, relations: rels };
    const { ctx, metrics } = createMockCanvasContext();
    render(ctx, schema, { offsetX: 0, offsetY: 0, zoom: 1 }, { type: "none" }, 1400, 800);
    assert.equal(metrics.saveCount, metrics.restoreCount);
    assert.equal(metrics.depth, 0);

    const blob = await exportToImage(schema, "dark");
    assert.ok(blob instanceof Blob);
    const pngCanvas = dom.createdCanvases.at(-1);
    assert.equal(pngCanvas.metrics.saveCount, pngCanvas.metrics.restoreCount);
  } finally {
    dom.restore();
  }
});
