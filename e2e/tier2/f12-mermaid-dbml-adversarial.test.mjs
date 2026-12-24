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

test("T2-F12-01: Mermaid directive and click injection via entity, column, comment, and relation names is neutralized", () => {
  const schema = createSchema({ name: "mmd-inject" });
  const c1 = createColumn({
    name: "id",
    type: "INT",
    isPrimaryKey: true,
    nullable: false,
    comment: 'ok"\n%%{init: {"securityLevel":"loose"}}%%\nclick users "javascript:alert(1)"',
  });
  const c2 = createColumn({ name: "u_id", type: "INT", isForeignKey: true });

  const e1 = createEntity({ name: "users\n%%{init: {}}%%", columns: [c1] });
  const e2 = createEntity({ name: "orders", columns: [c2] });
  schema.entities.push(e1, e2);
  schema.relations.push(
    createRelation({
      sourceEntityId: e2.id,
      sourceColumnId: c2.id,
      targetEntityId: e1.id,
      targetColumnId: c1.id,
      cardinality: "N:1",
      name: 'rel"\nclick orders "javascript:alert(2)"',
    }),
  );

  const mmd = generateMermaid(schema);
  const lines = mmd.split("\n").map((l) => l.trim());
  assert.ok(!lines.some((l) => l.startsWith("%%{")), `Mermaid directive injection leaked:\n${mmd}`);
  assert.ok(!lines.some((l) => /^click\s+/i.test(l)), `Mermaid click injection leaked:\n${mmd}`);
  assert.ok(!mmd.includes("%%{"), `Raw %%{ directive token must be stripped:\n${mmd}`);
});

test("T2-F12-02: Mermaid col.type with braces, CR, directives, and newlines cannot close entity block or inject syntax", () => {
  const schema = createSchema({ name: "mmd-type-breakout" });
  schema.entities.push(
    createEntity({
      name: "users",
      columns: [
        createColumn({ name: "id", type: "INT }\n  EVIL {\n    TEXT pwn", isPrimaryKey: true }),
        createColumn({ name: "meta", type: "VARCHAR\r%%{init:{}}%%{bad}" }),
      ],
    }),
  );

  const mmd = generateMermaid(schema);
  const entityIds = extractMermaidEntityIds(mmd);
  assert.equal(entityIds.length, 1, `Injected entity block detected in Mermaid output:\n${mmd}`);
  assert.ok(!mmd.includes("EVIL {"), `Injected EVIL entity leaked:\n${mmd}`);
  assert.ok(!mmd.includes("\r"), `CR characters must be sanitized in Mermaid output:\n${mmd}`);
  assert.ok(!mmd.includes("%%{"), `Directive token %%{ leaked from col.type:\n${mmd}`);
  assert.equal((mmd.match(/\{/g) ?? []).length, 1, `Expected exactly 1 '{' in single-entity Mermaid output:\n${mmd}`);
  assert.equal((mmd.match(/\}/g) ?? []).length, 1, `Expected exactly 1 '}' in single-entity Mermaid output:\n${mmd}`);

  const attrLines = mmd.split("\n").filter((l) => /^\s{4}\S/.test(l));
  assert.equal(attrLines.length, 2, `Expected 2 attribute lines:\n${mmd}`);
  for (const line of attrLines) {
    assert.doesNotMatch(line, /[{}]|%%/, `Unsafe brace or directive token inside Mermaid attribute line: ${line}`);
  }
});

test("T2-F12-03: Mermaid Unicode and pre-existing _2 suffix collision stress produces 6 distinct entity IDs with exact relations", () => {
  const schema = createSchema({ name: "mmd-unicode-stress" });
  const names = ["사용자", "관리자", "게시판", "user-a", "user_a", "user_a_2"];
  const entities = names.map((name) =>
    createEntity({
      name,
      columns: [
        createColumn({ name: "id", type: "INT", isPrimaryKey: true, nullable: false }),
        createColumn({ name: "ref_id", type: "INT", isForeignKey: true }),
      ],
    }),
  );
  schema.entities.push(...entities);

  // Chain relations across all 6 colliding tables
  for (let i = 1; i < entities.length; i++) {
    schema.relations.push(
      createRelation({
        sourceEntityId: entities[i].id,
        sourceColumnId: entities[i].columns[1].id,
        targetEntityId: entities[i - 1].id,
        targetColumnId: entities[i - 1].columns[0].id,
        cardinality: "N:1",
        name: `link_${i}`,
      }),
    );
  }

  const mmd = generateMermaid(schema);
  const ids = extractMermaidEntityIds(mmd);
  assert.equal(ids.length, 6, `Expected 6 Mermaid entity blocks, got ${ids.length}:\n${mmd}`);
  assert.equal(new Set(ids).size, 6, `Expected 6 unique Mermaid entity IDs (including _2 collision set), got ${JSON.stringify(ids)}`);

  for (let i = 1; i < ids.length; i++) {
    const pattern = new RegExp(`^\\s{2}${ids[i].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s+\\}o--\\|\\|\\s+${ids[i - 1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s+:\\s+"link_${i}"$`, "m");
    assert.match(mmd, pattern, `Relation link_${i} must connect distinct IDs ${ids[i]} -> ${ids[i - 1]}`);
  }
});

test("T2-F12-04: DBML backtick and newline breakout in col.defaultValue cannot break default expression or inject extra Table block", () => {
  const schema = createSchema({ name: "dbml-default-inject" });
  schema.entities.push(
    createEntity({
      name: "users",
      columns: [
        createColumn({
          name: "status",
          type: "VARCHAR(32)",
          defaultValue: "x`, note: 'pwn']\n}\nTable evil {\n  id int",
        }),
      ],
    }),
  );

  const dbml = generateDBML(schema);
  const tableBlocks = dbml.match(/^Table\s+/gm) ?? [];
  assert.equal(tableBlocks.length, 1, `DBML defaultValue injected extra Table block:\n${dbml}`);
  assert.doesNotMatch(dbml, /^Table\s+evil\b/m, `Injected Table evil found:\n${dbml}`);

  const statusLine = dbml.split("\n").find((l) => /^\s+status\b/.test(l));
  assert.ok(statusLine, `Expected status column line in DBML:\n${dbml}`);
  assert.doesNotMatch(
    statusLine,
    /`[^`]*`,\s*note:/,
    `Same-line backtick breakout injected note setting on status column: ${statusLine}`,
  );
  const backtickCount = (statusLine.match(/`/g) ?? []).length;
  assert.ok(
    backtickCount === 0 || backtickCount === 2,
    `Expected 0 or 2 backticks (no unescaped embedded backtick) on status column line, got ${backtickCount}: ${statusLine}`,
  );
  // Outside backtick default expression, single-table DBML must have exactly 1 '{' and 1 '}'
  const outsideBackticks = dbml.replace(/`[^`]*`/g, "``");
  assert.equal((outsideBackticks.match(/\{/g) ?? []).length, 1, `Unconfined '{' outside default literal:\n${dbml}`);
  assert.equal((outsideBackticks.match(/\}/g) ?? []).length, 1, `Unconfined '}' outside default literal:\n${dbml}`);
});

test("T2-F12-05: DBML injection in col.type, entity.comment, and col.comment cannot inject Table, Ref, or unquoted settings/braces", () => {
  const schema = createSchema({ name: "dbml-type-comment-inject" });
  schema.entities.push(
    createEntity({
      name: "items",
      comment: "ok'\n}\nTable evil_note {\n  x int\n}\nRef: a.b > c.d // '",
      columns: [
        createColumn({
          name: "c1",
          type: "int [pk]\n}\nTable evil_type {",
          comment: "bad'\n]\n}\nTable evil_col {",
        }),
      ],
    }),
  );

  const dbml = generateDBML(schema);
  const tableBlocks = dbml.match(/^Table\s+/gm) ?? [];
  const refLines = dbml.match(/^Ref:\s+/gm) ?? [];
  assert.equal(tableBlocks.length, 1, `DBML injection produced extra Table blocks:\n${dbml}`);
  assert.equal(refLines.length, 0, `DBML injection produced rogue Ref lines:\n${dbml}`);

  // Strip properly escaped DBML quoted strings ("..." and '...') so structural tokens can be verified strictly
  const stripQuotedLiterals = (s) => s.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""');
  const structuralDbml = stripQuotedLiterals(dbml);
  assert.equal(
    (structuralDbml.match(/\{/g) ?? []).length,
    1,
    `Expected exactly 1 structural '{' in DBML output:\n${dbml}`,
  );
  assert.equal(
    (structuralDbml.match(/\}/g) ?? []).length,
    1,
    `Expected exactly 1 structural '}' in DBML output:\n${dbml}`,
  );

  const c1Line = dbml.split("\n").find((l) => /^\s+c1\b/.test(l));
  assert.ok(c1Line, `Expected c1 column line in DBML:\n${dbml}`);
  const c1Structural = stripQuotedLiterals(c1Line);
  assert.doesNotMatch(c1Structural, /\[pk\]|\bpk\b/i, `Unquoted [pk] setting injected from col.type: ${c1Line}`);
  assert.doesNotMatch(c1Structural, /[{}]/, `Unquoted brace injected on c1 column line: ${c1Line}`);
});

test("T2-F12-06: DBML identifiers with newlines, CR, quotes, or backslashes stay on a single line", () => {
  const schema = createSchema({ name: "dbml-ident-inject" });
  schema.entities.push(
    createEntity({
      name: 'bad\nTable evil {\n  id int\n}\r"',
      columns: [
        createColumn({ name: 'col\n}\nTable evil2 {', type: "INT", isPrimaryKey: true }),
      ],
    }),
  );

  const dbml = generateDBML(schema);
  const tableLines = dbml.match(/^Table\s+/gm) ?? [];
  assert.equal(tableLines.length, 1, `Newline in DBML identifier broke out into multiple Table lines:\n${dbml}`);
  assert.ok(!dbml.includes("\r"), "CR characters must be sanitized in DBML output");
});
