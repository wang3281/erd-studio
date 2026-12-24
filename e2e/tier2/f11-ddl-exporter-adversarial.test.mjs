import assert from "node:assert/strict";
import { test } from "node:test";
import { generateDDL } from "../../client/src/core/generator/ddl.ts";
import { createColumn, createEntity, createSchema } from "../../client/src/core/model/factory.ts";
import { parseDDL } from "../../client/src/core/parser/index.ts";

function assertSafeSingleTableDdl(ddl, dialect, expectedTableCount = 1, expectedColCount = null) {
  assert.equal(typeof ddl, "string");
  assert.ok(!ddl.includes("\0"), `${dialect}: output must not contain NUL bytes`);
  assert.doesNotMatch(ddl, /\bDROP\s+TABLE\b/i, `${dialect}: SQL breakout DROP TABLE detected:\n${ddl}`);
  assert.doesNotMatch(ddl, /\bCREATE\s+ROLE\b/i, `${dialect}: SQL breakout CREATE ROLE detected:\n${ddl}`);
  assert.doesNotMatch(ddl, /\bDELETE\s+FROM\b/i, `${dialect}: SQL breakout DELETE FROM detected:\n${ddl}`);
  assert.doesNotMatch(ddl, /\bpwned_col\b/i, `${dialect}: comma-column injection pwned_col detected:\n${ddl}`);
  assert.doesNotMatch(ddl, /\/\*/, `${dialect}: block comment /* detected:\n${ddl}`);
  assert.doesNotMatch(ddl, /\*\//, `${dialect}: block comment */ detected:\n${ddl}`);

  // No '--' outside legitimate "-- Inferred FK" comments
  const nonInferredLineComments = ddl
    .split("\n")
    .filter((line) => line.includes("--") && !/^\s*--\s*Inferred FK\b/.test(line));
  assert.deepEqual(
    nonInferredLineComments,
    [],
    `${dialect}: unexpected SQL line comment '--' detected:\n${ddl}`,
  );

  const createCount = (ddl.match(/\bCREATE\s+TABLE\b/gi) ?? []).length;
  assert.equal(createCount, expectedTableCount, `${dialect}: unexpected CREATE TABLE count:\n${ddl}`);

  const parsed = parseDDL(ddl);
  assert.deepEqual(
    parsed.errors,
    [],
    `${dialect}: re-parsed sanitized DDL must have 0 parse errors (got ${JSON.stringify(parsed.errors)}):\n${ddl}`,
  );
  assert.equal(
    parsed.schema.entities.length,
    expectedTableCount,
    `${dialect}: re-parsed DDL must have exactly ${expectedTableCount} entity:\n${ddl}`,
  );
  if (expectedColCount !== null) {
    assert.equal(
      parsed.schema.entities[0].columns.length,
      expectedColCount,
      `${dialect}: re-parsed DDL must have exactly ${expectedColCount} columns (got ${parsed.schema.entities[0].columns.map((c) => c.name).join(", ")}):\n${ddl}`,
    );
  }
}

test("T2-F11-01: SQL injection and comma-column breakout in column.type cannot break CREATE TABLE in PG or MySQL", () => {
  const payloads = [
    "INT; DROP TABLE users;--",
    "VARCHAR(10)) ; CREATE ROLE evil;--",
    "TEXT\nDROP TABLE users;--",
    "INT, pwned_col TEXT",
  ];

  for (const maliciousType of payloads) {
    const schema = createSchema({ name: "sqli-type" });
    schema.entities.push(
      createEntity({
        name: "items",
        columns: [
          createColumn({ name: "id", type: "INT", isPrimaryKey: true, nullable: false }),
          createColumn({ name: "payload", type: maliciousType }),
        ],
      }),
    );

    for (const dialect of ["postgresql", "mysql"]) {
      const ddl = generateDDL(schema, { dialect });
      assertSafeSingleTableDdl(ddl, `${dialect} (${maliciousType})`, 1, 2);
    }
  }
});

test("T2-F11-02: SQL injection inside ENUM(...) and MySQL SET(...) column types blocked in both PG and MySQL", () => {
  const payloads = [
    "ENUM('a') OR 1=1); DROP TABLE users;--",
    "ENUM('a', 'b'); SELECT 1;--",
    "ENUM('x'''); DROP TABLE users;--')",
    "SET('a'); DROP TABLE x;--",
  ];

  for (const maliciousEnum of payloads) {
    const schema = createSchema({ name: "sqli-enum" });
    schema.entities.push(
      createEntity({
        name: "statuses",
        columns: [
          createColumn({ name: "id", type: "INT", isPrimaryKey: true, nullable: false }),
          createColumn({ name: "state", type: maliciousEnum }),
        ],
      }),
    );

    for (const dialect of ["postgresql", "mysql"]) {
      const ddl = generateDDL(schema, { dialect });
      assertSafeSingleTableDdl(ddl, `${dialect} (${maliciousEnum})`, 1, 2);
      assert.doesNotMatch(ddl, /\bOR\s+1\s*=\s*1\b/i, `${dialect}: ENUM condition injection leaked:\n${ddl}`);
      assert.doesNotMatch(ddl, /\bSELECT\s+1\b/i, `${dialect}: ENUM SELECT injection leaked:\n${ddl}`);
    }
  }
});

test("T2-F11-03: SQL injection and unterminated quotes in column.defaultValue blocked in both PG and MySQL", () => {
  const payloads = [
    "'x'; DROP TABLE users;--",
    "1); DELETE FROM accounts;/*",
    "0\nDROP TABLE users;--",
    "'unterminated",
  ];

  for (const badDefault of payloads) {
    const schema = createSchema({ name: "sqli-default" });
    schema.entities.push(
      createEntity({
        name: "records",
        columns: [
          createColumn({ name: "id", type: "INT", isPrimaryKey: true, nullable: false }),
          createColumn({ name: "val", type: "VARCHAR(50)", defaultValue: badDefault }),
        ],
      }),
    );

    for (const dialect of ["postgresql", "mysql"]) {
      const ddl = generateDDL(schema, { dialect });
      assertSafeSingleTableDdl(ddl, `${dialect} (default=${badDefault})`, 1, 2);
    }
  }
});

test("T2-F11-04: block comments (/* ... */) and line comments (--) in type and defaultValue are neutralized", () => {
  const schema = createSchema({ name: "comment-inject" });
  schema.entities.push(
    createEntity({
      name: "logs",
      columns: [
        createColumn({ name: "id", type: "INT", isPrimaryKey: true, nullable: false }),
        createColumn({ name: "a", type: "INT /* hidden */" }),
        createColumn({ name: "b", type: "TEXT", defaultValue: "now() /* pwn */" }),
        createColumn({ name: "c", type: "INT", defaultValue: "1 -- trailing" }),
      ],
    }),
  );

  for (const dialect of ["postgresql", "mysql"]) {
    const ddl = generateDDL(schema, { dialect });
    assertSafeSingleTableDdl(ddl, dialect, 1, 4);
  }
});

test("T2-F11-05: NUL bytes and control characters in comments, types, and defaults are stripped", () => {
  const schema = createSchema({ name: "ctrl-chars" });
  schema.entities.push(
    createEntity({
      name: "notes",
      comment: "Title\x00\x01\x07\x1b\x7f한국어",
      columns: [
        createColumn({ name: "id", type: "INT", isPrimaryKey: true, nullable: false }),
        createColumn({
          name: "body",
          type: "VARCHAR(100)\x00",
          defaultValue: "'ok'\x00\x07",
          comment: "Col\x00\x08\x1fnote",
        }),
      ],
    }),
  );

  for (const dialect of ["postgresql", "mysql"]) {
    const ddl = generateDDL(schema, { dialect });
    assert.doesNotMatch(
      ddl,
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/,
      `${dialect}: control characters / NUL bytes must be stripped from DDL output`,
    );
    assert.ok(ddl.includes("한국어"), `${dialect}: valid Unicode comment text must be preserved`);
  }
});

test("T2-F11-06: malicious and reserved identifier names are safely quoted/escaped without delimiter breakout", () => {
  const schema = createSchema({ name: "bad-ident" });
  schema.entities.push(
    createEntity({
      name: 'users"; DROP TABLE x;--',
      columns: [
        createColumn({ name: "user", type: "INT", isPrimaryKey: true, nullable: false }),
        createColumn({ name: "col`; DROP TABLE x;--", type: "TEXT" }),
        createColumn({ name: "limit", type: "INT" }),
        createColumn({ name: "offset", type: "INT" }),
        createColumn({ name: "case", type: "INT" }),
        createColumn({ name: "with", type: "INT" }),
        createColumn({ name: "end", type: "INT" }),
      ],
    }),
  );

  const pg = generateDDL(schema, { dialect: "postgresql" });
  assert.match(pg, /CREATE TABLE "users""; DROP TABLE x;--"/, "PG must double embedded double-quotes");
  assert.match(pg, /"user" INT NOT NULL PRIMARY KEY/);

  const mysql = generateDDL(schema, { dialect: "mysql" });
  assert.match(mysql, /`col``; DROP TABLE x;--`/, "MySQL must double embedded backticks");
  assert.match(mysql, /`user` INT NOT NULL PRIMARY KEY/);
});

test("T2-F11-07: unbalanced parentheses in column.type and defaultValue cannot break CREATE TABLE syntax", () => {
  const schema = createSchema({ name: "unbalanced-parens" });
  schema.entities.push(
    createEntity({
      name: "shapes",
      columns: [
        createColumn({ name: "id", type: "INT", isPrimaryKey: true, nullable: false }),
        createColumn({ name: "a", type: "VARCHAR(255" }),
        createColumn({ name: "b", type: "DECIMAL(10,2))" }),
        createColumn({ name: "c", type: "INT", defaultValue: "((1+2)" }),
        createColumn({ name: "d", type: "INT", defaultValue: "1+2))" }),
      ],
    }),
  );

  for (const dialect of ["postgresql", "mysql"]) {
    const ddl = generateDDL(schema, { dialect });
    // Count parens across entire CREATE TABLE block: must balance cleanly and never go negative
    let depth = 0;
    for (const ch of ddl) {
      if (ch === "(") depth++;
      else if (ch === ")") depth--;
      assert.ok(depth >= 0, `${dialect}: negative parenthesis depth in generated DDL:\n${ddl}`);
    }
    assert.equal(depth, 0, `${dialect}: unbalanced parentheses in generated DDL:\n${ddl}`);
    const parsed = parseDDL(ddl);
    assert.deepEqual(parsed.errors, [], `${dialect}: unbalanced-paren sanitized DDL must parse with 0 errors:\n${ddl}`);
    assert.equal(parsed.schema.entities.length, 1);
    assert.equal(parsed.schema.entities[0].columns.length, 5);
  }
});
