import assert from "node:assert/strict";
import { test } from "node:test";
import { generateDDL } from "../../client/src/core/generator/ddl.ts";
import {
  createColumn,
  createEntity,
  createRelation,
  createSchema,
} from "../../client/src/core/model/factory.ts";

test("T1-F11-01: PostgreSQL single-table DDL emits PK, NOT NULL, UNIQUE, DEFAULT, and comments", () => {
  const schema = createSchema({ name: "pg-single" });
  schema.entities.push(
    createEntity({
      name: "users",
      comment: "Registered user accounts",
      columns: [
        createColumn({ name: "id", type: "BIGINT", isPrimaryKey: true, nullable: false }),
        createColumn({ name: "email", type: "VARCHAR(255)", nullable: false, isUnique: true, comment: "Login email" }),
        createColumn({ name: "status", type: "VARCHAR(32)", nullable: false, defaultValue: "'active'" }),
      ],
    }),
  );

  const ddl = generateDDL(schema, { dialect: "postgresql" });
  assert.match(ddl, /CREATE TABLE users \(/);
  assert.match(ddl, /id BIGINT NOT NULL PRIMARY KEY/);
  assert.match(ddl, /email VARCHAR\(255\) NOT NULL UNIQUE/);
  assert.match(ddl, /status VARCHAR\(32\) NOT NULL DEFAULT 'active'/);
  assert.match(ddl, /COMMENT ON TABLE users IS 'Registered user accounts';/);
  assert.match(ddl, /COMMENT ON COLUMN users\.email IS 'Login email';/);
});

test("T1-F11-02: PostgreSQL composite PK uses table-level PRIMARY KEY and emits FK ALTER TABLE", () => {
  const schema = createSchema({ name: "pg-composite" });
  const orgId = createColumn({ name: "org_id", type: "INT", isPrimaryKey: true, nullable: false });
  const userId = createColumn({ name: "user_id", type: "INT", isPrimaryKey: true, nullable: false, isForeignKey: true });
  const usersPk = createColumn({ name: "id", type: "INT", isPrimaryKey: true, nullable: false });

  const users = createEntity({ name: "users", columns: [usersPk] });
  const memberships = createEntity({ name: "memberships", columns: [orgId, userId] });
  schema.entities.push(users, memberships);
  schema.relations.push(
    createRelation({
      sourceEntityId: memberships.id,
      sourceColumnId: userId.id,
      targetEntityId: users.id,
      targetColumnId: usersPk.id,
      cardinality: "N:1",
      source: "ddl",
    }),
  );

  const ddl = generateDDL(schema, { dialect: "postgresql" });
  assert.match(ddl, /PRIMARY KEY \(org_id, user_id\)/);
  assert.match(
    ddl,
    /ALTER TABLE memberships ADD CONSTRAINT fk_memberships_user_id FOREIGN KEY \(user_id\) REFERENCES users\s*\(id\);/,
  );
});

test("T1-F11-03: PostgreSQL dialect maps MySQL types, ENUM, BOOLEAN defaults, and auto-increment", () => {
  const schema = createSchema({ name: "pg-mappings" });
  schema.entities.push(
    createEntity({
      name: "events",
      columns: [
        createColumn({ name: "id", type: "INT UNSIGNED", isPrimaryKey: true, nullable: false, isAutoIncrement: true }),
        createColumn({ name: "seq_num", type: "NUMERIC(10, 2)", nullable: false, isAutoIncrement: true }),
        createColumn({ name: "big_counter", type: "BIGINT UNSIGNED", nullable: false }),
        createColumn({ name: "is_active", type: "TINYINT(1)", nullable: false, defaultValue: "1" }),
        createColumn({ name: "is_deleted", type: "TINYINT(1)", nullable: false, defaultValue: "0" }),
        createColumn({ name: "state", type: "ENUM('open', 'closed')", nullable: false }),
      ],
    }),
  );

  const ddl = generateDDL(schema, { dialect: "postgresql" });
  assert.match(ddl, /id BIGSERIAL PRIMARY KEY/);
  // PostgreSQL refuses an identity column that is not an integer.
  assert.match(ddl, /seq_num BIGSERIAL,/);
  assert.match(ddl, /big_counter NUMERIC\(20\) NOT NULL/);
  assert.match(ddl, /is_active BOOLEAN NOT NULL DEFAULT TRUE/);
  assert.match(ddl, /is_deleted BOOLEAN NOT NULL DEFAULT FALSE/);
  assert.match(ddl, /state TEXT NOT NULL CHECK \(state IN \('open',\s*'closed'\)\)/);
});

test("T1-F11-04: MySQL dialect maps PG types, preserves ENUM/AUTO_INCREMENT, and emits inline comments", () => {
  const schema = createSchema({ name: "mysql-basic" });
  schema.entities.push(
    createEntity({
      name: "audit_logs",
      comment: "Audit trail",
      columns: [
        createColumn({ name: "id", type: "BIGINT", isPrimaryKey: true, nullable: false, isAutoIncrement: true }),
        createColumn({ name: "ref_id", type: "UUID", nullable: false }),
        createColumn({ name: "payload", type: "JSONB", nullable: false }),
        createColumn({ name: "blob_data", type: "BYTEA", nullable: true }),
        createColumn({ name: "created_at", type: "TIMESTAMP WITH TIME ZONE", nullable: false }),
        createColumn({ name: "level", type: "ENUM('info', 'warn')", nullable: false, comment: "Log severity" }),
      ],
    }),
  );

  const ddl = generateDDL(schema, { dialect: "mysql" });
  assert.match(ddl, /id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY/);
  assert.match(ddl, /ref_id CHAR\(36\) NOT NULL/);
  assert.match(ddl, /payload JSON NOT NULL/);
  assert.match(ddl, /blob_data BLOB/);
  assert.match(ddl, /created_at TIMESTAMP NOT NULL/);
  assert.match(ddl, /level ENUM\('info',\s*'warn'\) NOT NULL COMMENT 'Log severity'/);
  assert.match(ddl, /\) COMMENT='Audit trail';/);
});

test("T1-F11-05: valid complex SQL types survive intact in PostgreSQL and MySQL", () => {
  const schema = createSchema({ name: "complex-types" });
  schema.entities.push(
    createEntity({
      name: "metrics",
      columns: [
        createColumn({ name: "id", type: "INT", isPrimaryKey: true, nullable: false }),
        createColumn({ name: "label", type: "VARCHAR(255)" }),
        createColumn({ name: "amount", type: "NUMERIC(10, 2)" }),
        createColumn({ name: "ts", type: "TIMESTAMP WITH TIME ZONE" }),
        createColumn({ name: "tags", type: "TEXT[]" }),
        createColumn({ name: "ratio", type: "DOUBLE PRECISION" }),
      ],
    }),
  );

  const pg = generateDDL(schema, { dialect: "postgresql" });
  assert.match(pg, /label VARCHAR\(255\)/);
  assert.match(pg, /amount NUMERIC\(10,\s*2\)/);
  assert.match(pg, /ts TIMESTAMP WITH TIME ZONE/);
  assert.match(pg, /tags TEXT\[\]/);
  assert.match(pg, /ratio DOUBLE PRECISION/);

  const mysql = generateDDL(schema, { dialect: "mysql" });
  assert.match(mysql, /label VARCHAR\(255\)/);
  assert.match(mysql, /amount NUMERIC\(10,\s*2\)/);
  assert.match(mysql, /ratio DOUBLE\b/);
});

test("T1-F11-06: expanded SQL reserved identifiers (user, case, limit, offset, with, end) are quoted", () => {
  const schema = createSchema({ name: "reserved" });
  const reservedTable = createEntity({
    name: "user",
    columns: [
      createColumn({ name: "case", type: "INT", isPrimaryKey: true, nullable: false }),
      createColumn({ name: "limit", type: "INT" }),
      createColumn({ name: "offset", type: "INT" }),
      createColumn({ name: "with", type: "VARCHAR(32)" }),
      createColumn({ name: "end", type: "VARCHAR(32)" }),
    ],
  });
  const normalTable = createEntity({
    name: "order_items",
    columns: [createColumn({ name: "id", type: "INT", isPrimaryKey: true, nullable: false })],
  });
  schema.entities.push(reservedTable, normalTable);

  const pg = generateDDL(schema, { dialect: "postgresql" });
  assert.match(pg, /CREATE TABLE "user" \(/);
  for (const col of ["case", "limit", "offset", "with", "end"]) {
    assert.match(pg, new RegExp(`"${col}"\\s+`), `PostgreSQL must quote reserved column "${col}"`);
  }
  assert.match(pg, /CREATE TABLE order_items \(/);

  const mysql = generateDDL(schema, { dialect: "mysql" });
  assert.match(mysql, /CREATE TABLE `user` \(/);
  for (const col of ["case", "limit", "offset", "with", "end"]) {
    assert.match(mysql, new RegExp("`" + col + "`\\s+"), `MySQL must quote reserved column \`${col}\``);
  }
  assert.match(mysql, /CREATE TABLE order_items \(/);
});
