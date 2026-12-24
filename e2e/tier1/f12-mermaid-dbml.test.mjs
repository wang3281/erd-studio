import assert from "node:assert/strict";
import { test } from "node:test";
import { generateDBML } from "../../client/src/core/generator/dbml.ts";
import { generateMermaid } from "../../client/src/core/generator/mermaid.ts";
import {
  createColumn,
  createEntity,
  createRelation,
  createSchema,
} from "../../client/src/core/model/factory.ts";

function extractMermaidEntityIds(mmd) {
  return [...mmd.matchAll(/^\s{2}([^\s{]+)\s*\{$/gm)].map((m) => m[1]);
}

test("T1-F12-01: generateMermaid emits erDiagram with PK/FK/UK markers (omitting UK on PK) and comments", () => {
  const schema = createSchema({ name: "mmd-basic" });
  schema.entities.push(
    createEntity({
      name: "users",
      columns: [
        createColumn({ name: "id", type: "BIGINT", isPrimaryKey: true, isUnique: true, nullable: false }),
        createColumn({ name: "email", type: "VARCHAR(255)", isUnique: true, comment: "User email" }),
        createColumn({ name: "org_id", type: "INT", isForeignKey: true }),
      ],
    }),
  );

  const mmd = generateMermaid(schema);
  assert.ok(mmd.startsWith("erDiagram\n"));
  assert.match(mmd, /BIGINT id PK(?!.*UK)/);
  assert.match(mmd, /VARCHAR\(255\) email UK "User email"/);
  assert.match(mmd, /INT org_id FK/);
});

test("T1-F12-02: generateMermaid maps all 4 cardinalities and uses relation name or source column fallback", () => {
  const schema = createSchema({ name: "mmd-cards" });
  const aCol = createColumn({ name: "id", type: "INT", isPrimaryKey: true, nullable: false });
  const b1 = createColumn({ name: "c1", type: "INT", isForeignKey: true });
  const b2 = createColumn({ name: "c2", type: "INT", isForeignKey: true });
  const b3 = createColumn({ name: "c3", type: "INT", isForeignKey: true });
  const b4 = createColumn({ name: "c4", type: "INT", isForeignKey: true });

  const a = createEntity({ name: "alpha", columns: [aCol] });
  const b = createEntity({ name: "beta", columns: [b1, b2, b3, b4] });
  schema.entities.push(a, b);
  schema.relations.push(
    createRelation({ sourceEntityId: b.id, sourceColumnId: b1.id, targetEntityId: a.id, targetColumnId: aCol.id, cardinality: "1:1", name: "one_to_one" }),
    createRelation({ sourceEntityId: b.id, sourceColumnId: b2.id, targetEntityId: a.id, targetColumnId: aCol.id, cardinality: "1:N" }),
    createRelation({ sourceEntityId: b.id, sourceColumnId: b3.id, targetEntityId: a.id, targetColumnId: aCol.id, cardinality: "N:1" }),
    createRelation({ sourceEntityId: b.id, sourceColumnId: b4.id, targetEntityId: a.id, targetColumnId: aCol.id, cardinality: "N:M", name: "many_to_many" }),
  );

  const mmd = generateMermaid(schema);
  assert.match(mmd, /beta \|\|--\|\| alpha : "one_to_one"/);
  assert.match(mmd, /beta \|\|--o\{ alpha : "c2"/);
  assert.match(mmd, /beta \}o--\|\| alpha : "c3"/);
  assert.match(mmd, /beta \}o--o\{ alpha : "many_to_many"/);
});

test("T1-F12-03: generateMermaid deduplicates colliding Korean/Unicode table names and links them accurately", () => {
  const schema = createSchema({ name: "korean-mmd" });
  const userId = createColumn({ name: "id", type: "INT", isPrimaryKey: true, nullable: false });
  const adminUserId = createColumn({ name: "user_id", type: "INT", isForeignKey: true });

  const users = createEntity({ name: "사용자", columns: [userId] });
  const admins = createEntity({ name: "관리자", columns: [adminUserId] });
  schema.entities.push(users, admins);
  schema.relations.push(
    createRelation({
      sourceEntityId: admins.id,
      sourceColumnId: adminUserId.id,
      targetEntityId: users.id,
      targetColumnId: userId.id,
      cardinality: "N:1",
      name: "manages",
    }),
  );

  const mmd = generateMermaid(schema);
  const ids = extractMermaidEntityIds(mmd);
  assert.equal(ids.length, 2, `Expected 2 entity blocks, found ${ids.length}:\n${mmd}`);
  assert.notEqual(
    ids[0],
    ids[1],
    `Distinct Korean tables "사용자" and "관리자" must NOT collide on Mermaid ID "${ids[0]}"`,
  );

  // Relation line must connect the two distinct entity identifiers
  const relMatch = mmd.match(/^\s{2}([^\s]+)\s+\}o--\|\|\s+([^\s]+)\s+:\s+"manages"$/m);
  assert.ok(relMatch, `Expected relation line connecting distinct Korean entities:\n${mmd}`);
  assert.equal(relMatch[1], ids[1]);
  assert.equal(relMatch[2], ids[0]);
});

test("T1-F12-04: generateDBML emits Table blocks with pk, increment, not null, unique, default, and notes", () => {
  const schema = createSchema({ name: "dbml-basic" });
  schema.entities.push(
    createEntity({
      name: "products",
      comment: "Catalog items",
      columns: [
        createColumn({ name: "id", type: "INT", isPrimaryKey: true, isAutoIncrement: true, nullable: false }),
        createColumn({ name: "sku", type: "VARCHAR(64)", isUnique: true, nullable: false, comment: "Stock unit" }),
        createColumn({ name: "price", type: "DECIMAL(10,2)", nullable: false, defaultValue: "0" }),
      ],
    }),
  );

  const dbml = generateDBML(schema);
  assert.match(dbml, /Table products \{/);
  assert.match(dbml, /id INT \[pk, increment\]/);
  assert.match(dbml, /sku VARCHAR\(64\) \[not null, unique, note: 'Stock unit'\]/);
  assert.match(dbml, /price DECIMAL\(10,2\) \[not null, default: `0`\]/);
  assert.match(dbml, /Note: 'Catalog items'/);
});

test("T1-F12-05: generateDBML maps all 4 cardinalities to Ref operators and quotes spaced identifiers", () => {
  const schema = createSchema({ name: "dbml-refs" });
  const aId = createColumn({ name: "user id", type: "INT", isPrimaryKey: true, nullable: false });
  const f1 = createColumn({ name: "f1", type: "INT", isForeignKey: true });
  const f2 = createColumn({ name: "f2", type: "INT", isForeignKey: true });
  const f3 = createColumn({ name: "f3", type: "INT", isForeignKey: true });
  const f4 = createColumn({ name: "f4", type: "INT", isForeignKey: true });

  const parent = createEntity({ name: "user profile", columns: [aId] });
  const child = createEntity({ name: "events", columns: [f1, f2, f3, f4] });
  schema.entities.push(parent, child);
  schema.relations.push(
    createRelation({ sourceEntityId: child.id, sourceColumnId: f1.id, targetEntityId: parent.id, targetColumnId: aId.id, cardinality: "1:1" }),
    createRelation({ sourceEntityId: child.id, sourceColumnId: f2.id, targetEntityId: parent.id, targetColumnId: aId.id, cardinality: "1:N" }),
    createRelation({ sourceEntityId: child.id, sourceColumnId: f3.id, targetEntityId: parent.id, targetColumnId: aId.id, cardinality: "N:1" }),
    createRelation({ sourceEntityId: child.id, sourceColumnId: f4.id, targetEntityId: parent.id, targetColumnId: aId.id, cardinality: "N:M" }),
  );

  const dbml = generateDBML(schema);
  assert.match(dbml, /Table "user profile" \{/);
  assert.match(dbml, /Ref: events\.f1 - "user profile"\."user id"/);
  assert.match(dbml, /Ref: events\.f2 < "user profile"\."user id"/);
  assert.match(dbml, /Ref: events\.f3 > "user profile"\."user id"/);
  assert.match(dbml, /Ref: events\.f4 <> "user profile"\."user id"/);
});

test("T1-F12-06: empty schemas and dangling relations are handled cleanly in Mermaid and DBML", () => {
  const empty = createSchema({ name: "empty" });
  assert.equal(generateMermaid(empty).trim(), "erDiagram");
  assert.equal(generateDBML(empty).trim(), "");

  const withDangling = createSchema({ name: "dangling" });
  const c1 = createColumn({ name: "id", type: "INT", isPrimaryKey: true, nullable: false });
  const e1 = createEntity({ name: "solo", columns: [c1] });
  withDangling.entities.push(e1);
  withDangling.relations.push(
    createRelation({
      sourceEntityId: e1.id,
      sourceColumnId: c1.id,
      targetEntityId: "missing-entity",
      targetColumnId: "missing-col",
      cardinality: "N:1",
    }),
  );

  const mmd = generateMermaid(withDangling);
  assert.ok(!mmd.includes("missing-entity"));
  const dbml = generateDBML(withDangling);
  assert.ok(!dbml.includes("Ref:"));
});
