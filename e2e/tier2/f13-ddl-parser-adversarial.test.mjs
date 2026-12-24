import assert from "node:assert/strict";
import { test } from "node:test";
import { parseDDL } from "../../client/src/core/parser/index.ts";
import { runInBoundedWorker } from "../helpers/dos-worker.mjs";
import { clientSrc } from "../helpers/paths.mjs";

const PARSER_MODULE = clientSrc("core", "parser", "index.ts");

test("T2-F13-01 (DoS Worker): MySQL PRIMARY KEY (a(10)) terminates <250ms and marks PK", async () => {
  const sql = `CREATE TABLE t (a VARCHAR(20), b VARCHAR(20), PRIMARY KEY (a(10), b(5)));`;
  const { result, elapsedMs } = await runInBoundedWorker({
    modulePath: PARSER_MODULE,
    exportName: "parseDDL",
    args: [sql],
    hardTimeoutMs: 2_000,
  });

  assert.ok(elapsedMs < 250, `Expected parseDDL(PRIMARY KEY(a(10))) < 250ms, took ${elapsedMs.toFixed(1)}ms`);
  assert.equal(result.schema.entities.length, 1);
  const t = result.schema.entities[0];
  assert.equal(t.columns.find((c) => c.name === "a")?.isPrimaryKey, true);
  assert.equal(t.columns.find((c) => c.name === "b")?.isPrimaryKey, true);
});

test("T2-F13-02 (DoS Worker): malformed PRIMARY KEY non-identifier tokens terminate <250ms without hanging", async () => {
  for (const sql of [
    "CREATE TABLE a(PRIMARY KEY(1));",
    "CREATE TABLE b(PRIMARY KEY(1, 'x', (2)));",
  ]) {
    const { elapsedMs } = await runInBoundedWorker({
      modulePath: PARSER_MODULE,
      exportName: "parseDDL",
      args: [sql],
      hardTimeoutMs: 2_000,
    });
    assert.ok(elapsedMs < 250, `Expected parseDDL("${sql}") < 250ms, took ${elapsedMs.toFixed(1)}ms`);
  }
});

test("T2-F13-03: unsupported table-level UNIQUE syntax recovers cleanly without dropping the table", () => {
  const sql = `
    CREATE TABLE keep_me (
      id INT PRIMARY KEY,
      email VARCHAR(255),
      UNIQUE (email(100)),
      bio TEXT
    );
    CREATE TABLE keep_btree (
      id INT PRIMARY KEY,
      code VARCHAR(32),
      UNIQUE KEY ux_code USING BTREE (code),
      label TEXT
    );
  `;
  const res = parseDDL(sql);
  assert.equal(res.schema.entities.length, 2, "Unsupported UNIQUE clauses must NOT drop their parent tables");

  const keepMe = res.schema.entities.find((e) => e.name === "keep_me");
  assert.ok(keepMe, "Table keep_me must be retained");
  assert.deepEqual(
    keepMe.columns.map((c) => c.name),
    ["id", "email", "bio"],
    "All columns before and after unsupported UNIQUE must be preserved",
  );

  const keepBtree = res.schema.entities.find((e) => e.name === "keep_btree");
  assert.ok(keepBtree, "Table keep_btree must be retained");
  assert.ok(keepBtree.columns.some((c) => c.name === "label"));
});

test("T2-F13-04: multiple MySQL table options before COMMENT preserve comment with zero spurious DEFAULT warnings", () => {
  const sql = `
    CREATE TABLE users (
      id INT PRIMARY KEY,
      name VARCHAR(100)
    ) ENGINE=InnoDB AUTO_INCREMENT=100 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci ROW_FORMAT=DYNAMIC COMMENT='User accounts';
  `;
  const res = parseDDL(sql);
  assert.deepEqual(res.errors, []);
  assert.equal(res.schema.entities.length, 1);
  assert.equal(res.schema.entities[0].comment, "User accounts");
  assert.equal(
    res.warnings.filter((w) => /DEFAULT/i.test(w.message)).length,
    0,
    `Unexpected spurious DEFAULT warning: ${JSON.stringify(res.warnings)}`,
  );
});

test("T2-F13-05: partial CREATE UNIQUE INDEX ... WHERE at EOF without semicolon still warns and does not mark unique", () => {
  const partialSql = `CREATE TABLE u (id INT PRIMARY KEY, email VARCHAR(255));\nCREATE UNIQUE INDEX ux_email ON u (email) WHERE active = 1`;
  const partialRes = parseDDL(partialSql);
  assert.ok(
    partialRes.warnings.some((w) => /Unsupported UNIQUE INDEX/i.test(w.message)),
    "Partial UNIQUE INDEX at EOF must emit Unsupported UNIQUE INDEX warning",
  );
  assert.equal(partialRes.schema.entities[0].columns.find((c) => c.name === "email").isUnique, false);

  const plainSql = `CREATE TABLE u (id INT PRIMARY KEY, email VARCHAR(255));\nCREATE UNIQUE INDEX ux_email ON u (email)`;
  const plainRes = parseDDL(plainSql);
  assert.equal(plainRes.schema.entities[0].columns.find((c) => c.name === "email").isUnique, true);
  assert.equal(plainRes.warnings.filter((w) => /Unsupported UNIQUE INDEX/i.test(w.message)).length, 0);
});

test("T2-F13-06: MySQL trailing escaped backslash and adjacent backslash+quote do not corrupt subsequent columns", () => {
  const sql = `
    CREATE TABLE paths (
      id INT PRIMARY KEY,
      dir VARCHAR(100) COMMENT 'a\\\\',
      combo VARCHAR(100) COMMENT 'a\\\\''',
      name TEXT NOT NULL
    );
  `;
  const res = parseDDL(sql);
  assert.deepEqual(res.errors, [], `Unexpected parse errors: ${JSON.stringify(res.errors)}`);
  assert.equal(res.schema.entities.length, 1);
  const cols = res.schema.entities[0].columns;
  assert.equal(cols.length, 4, `Expected 4 columns, got ${cols.map((c) => c.name).join(", ")}`);
  assert.equal(cols[1].comment, "a\\");
  assert.equal(cols[2].comment, "a\\'", "Sequential unescape bug must not turn 'a\\\\''' into a'");
  assert.equal(cols[3].name, "name");
});

test("T2-F13-07 (Performance): 41,300-line DDL with 1,200 trailing warnings parses in <1000ms with exact line numbers", async () => {
  // Pure getLineNumber() isolation (Fixture P3): 20 tables with 0 FKs (zero inferRelations overhead),
  // 40,000 short SQL comment lines, and 1,200 trailing partial UNIQUE INDEX statements that each
  // emit an Unsupported UNIQUE INDEX warning via getLineNumber() near EOF (~198 KB, 41,300 lines):
  // - Patched O(log L) binary search over precomputed newline offsets finishes in ~55ms seq / <=155ms 4-way.
  // - Unpatched O(W * L) input.substring(0, pos).split('\n') blows past >3,200ms (or hits hardTimeoutMs: 4_000).
  const tableCount = 20;
  const commentLines = 40_000;
  const warningCount = 1_200;
  const parts = [];
  for (let i = 0; i < tableCount; i++) {
    parts.push(
      `CREATE TABLE t_${i} (\n` +
        `  id INT PRIMARY KEY,\n` +
        `  col_1 VARCHAR(64),\n` +
        `  col_2 INT\n` +
        `);`,
    );
  }
  for (let i = 0; i < commentLines; i++) {
    parts.push("--");
  }
  // Closed-form exact 1-based line numbers:
  // Each table block is 5 lines => tableCount * 5 = 100 lines, followed by commentLines = 40,000 lines.
  const expectedFirstWarnLine = tableCount * 5 + commentLines + 1; // 40_101
  const expectedLastWarnLine = expectedFirstWarnLine + warningCount - 1; // 41_300
  for (let w = 0; w < warningCount; w++) {
    parts.push(`CREATE UNIQUE INDEX ux_${w} ON t_${w % tableCount} (col_1) WHERE col_1 IS NOT NULL;`);
  }
  const fullSql = parts.join("\n");

  const { result, elapsedMs } = await runInBoundedWorker({
    modulePath: PARSER_MODULE,
    exportName: "parseDDL",
    args: [fullSql],
    hardTimeoutMs: 4_000,
  });

  assert.deepEqual(result.errors, [], `Expected zero parse errors, got ${JSON.stringify(result.errors)}`);
  assert.equal(result.schema.entities.length, tableCount);
  assert.equal(result.schema.relations.length, 0, "Expected 0 inferred/explicit relations to isolate getLineNumber");
  assert.equal(result.warnings.length, warningCount);
  assert.equal(
    result.warnings[0].line,
    expectedFirstWarnLine,
    `Expected first warning line ${expectedFirstWarnLine}, got ${result.warnings[0].line}`,
  );
  assert.equal(
    result.warnings.at(-1).line,
    expectedLastWarnLine,
    `Expected last warning line ${expectedLastWarnLine}, got ${result.warnings.at(-1).line}`,
  );
  assert.ok(
    result.warnings.every(
      (w, i) => w.line === expectedFirstWarnLine + i && /Unsupported UNIQUE INDEX/i.test(w.message),
    ),
    "Every warning must report exact sequential 1-based line numbers for Unsupported UNIQUE INDEX",
  );
  assert.ok(
    elapsedMs < 1_000,
    `Expected 41,300-line DDL with 1,200 warnings to parse < 1000ms, took ${elapsedMs.toFixed(1)}ms`,
  );
});
