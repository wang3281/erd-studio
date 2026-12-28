import { describe, it, expect } from "vitest";
import { generateDDL } from "../ddl";
import { parseDDL } from "../../parser";
import { createSchema, createEntity, createColumn, createRelation } from "../../model/factory";
import { getPrimaryKeyColumns } from "../../model/keys";

function schemaWith(
  entities: ReturnType<typeof createEntity>[] = [],
  relations: ReturnType<typeof createRelation>[] = [],
) {
  const s = createSchema({ name: "test" });
  s.entities = entities;
  s.relations = relations;
  return s;
}

describe("generateDDL", () => {
  it("빈 스키마 → 빈 출력", () => {
    const schema = createSchema({ name: "empty" });
    expect(generateDDL(schema).trim()).toBe("");
  });

  it("단일 테이블 + 단일 PK", () => {
    const cols = [
      createColumn({ name: "id", type: "INT", isPrimaryKey: true, nullable: false }),
      createColumn({ name: "name", type: "VARCHAR(100)", nullable: false }),
      createColumn({ name: "email", type: "VARCHAR(255)" }),
    ];
    const entity = createEntity({ name: "users", columns: cols });

    const ddl = generateDDL(schemaWith([entity]));
    expect(ddl).toContain("CREATE TABLE users (");
    expect(ddl).toContain("id INT NOT NULL PRIMARY KEY");
    expect(ddl).toContain("name VARCHAR(100) NOT NULL");
    expect(ddl).toContain("email VARCHAR(255)");
    expect(ddl).toContain(");");
  });

  it("복합 PK → table-level PRIMARY KEY", () => {
    const cols = [
      createColumn({ name: "user_id", type: "INT", isPrimaryKey: true, nullable: false }),
      createColumn({ name: "role_id", type: "INT", isPrimaryKey: true, nullable: false }),
    ];
    const entity = createEntity({ name: "user_roles", columns: cols });

    const ddl = generateDDL(schemaWith([entity]));
    expect(ddl).not.toContain("NOT NULL PRIMARY KEY");
    expect(ddl).toContain("PRIMARY KEY (user_id, role_id)");
  });

  it("DEFAULT 값 출력", () => {
    const cols = [
      createColumn({ name: "status", type: "VARCHAR(20)", defaultValue: "'active'" }),
    ];
    const entity = createEntity({ name: "accounts", columns: cols });

    const ddl = generateDDL(schemaWith([entity]));
    expect(ddl).toContain("DEFAULT 'active'");
  });

  it("FK relation → ALTER TABLE", () => {
    const userCols = [
      createColumn({ name: "id", type: "INT", isPrimaryKey: true, nullable: false }),
    ];
    const orderCols = [
      createColumn({ name: "id", type: "INT", isPrimaryKey: true, nullable: false }),
      createColumn({ name: "user_id", type: "INT", nullable: false }),
    ];
    const users = createEntity({ name: "users", columns: userCols });
    const orders = createEntity({ name: "orders", columns: orderCols });

    const rel = createRelation({
      sourceEntityId: orders.id,
      sourceColumnId: orderCols[1].id,
      targetEntityId: users.id,
      targetColumnId: userCols[0].id,
      cardinality: "N:1",
    });

    const ddl = generateDDL(schemaWith([users, orders], [rel]));
    expect(ddl).toContain("ALTER TABLE orders ADD CONSTRAINT fk_orders_user_id FOREIGN KEY (user_id) REFERENCES users (id);");
  });

  it("relation에 name이 있으면 constraint name으로 사용", () => {
    const userCols = [createColumn({ name: "id", type: "INT", isPrimaryKey: true })];
    const orderCols = [
      createColumn({ name: "id", type: "INT", isPrimaryKey: true }),
      createColumn({ name: "user_id", type: "INT" }),
    ];
    const users = createEntity({ name: "users", columns: userCols });
    const orders = createEntity({ name: "orders", columns: orderCols });

    const rel = createRelation({
      name: "orders_user_fk",
      sourceEntityId: orders.id,
      sourceColumnId: orderCols[1].id,
      targetEntityId: users.id,
      targetColumnId: userCols[0].id,
      cardinality: "N:1",
    });

    const ddl = generateDDL(schemaWith([users, orders], [rel]));
    expect(ddl).toContain("ADD CONSTRAINT orders_user_fk FOREIGN KEY");
  });

  it("존재하지 않는 entity/column ID → skip", () => {
    const rel = createRelation({
      sourceEntityId: "nonexistent",
      sourceColumnId: "c1",
      targetEntityId: "nonexistent2",
      targetColumnId: "c2",
      cardinality: "1:N",
    });

    const ddl = generateDDL(schemaWith([], [rel]));
    expect(ddl).not.toContain("ALTER TABLE");
  });

  it("quotes identifiers that need escaping so exported DDL can round-trip", () => {
    const entity = createEntity({
      name: "order items",
      columns: [createColumn({ name: "select", type: "INT", isPrimaryKey: true, nullable: false })],
    });

    const ddl = generateDDL(schemaWith([entity]));

    expect(ddl).toContain('CREATE TABLE "order items" (');
    expect(ddl).toContain('"select" INT NOT NULL PRIMARY KEY');
  });

  it("quotes parser-recognized SQL keywords so exported DDL is valid", () => {
    const entity = createEntity({
      name: "check",
      columns: [createColumn({ name: "check", type: "INT" })],
    });

    const ddl = generateDDL(schemaWith([entity]));

    expect(ddl).toContain('CREATE TABLE "check" (');
    expect(ddl).toContain('"check" INT');
  });
});

describe("generateDDL dialects", () => {
  it("postgresql 명시 옵션은 기본 출력과 동일하다", () => {
    const entity = createEntity({
      name: "order",
      columns: [createColumn({ name: "id", type: "INT", isPrimaryKey: true, nullable: false })],
    });
    const schema = schemaWith([entity]);

    expect(generateDDL(schema, { dialect: "postgresql" })).toBe(generateDDL(schema));
  });

  it("mysql: 예약어/특수 식별자를 백틱으로 인용한다", () => {
    const entity = createEntity({
      name: "order",
      columns: [
        createColumn({ name: "select", type: "INT", isPrimaryKey: true, nullable: false }),
        createColumn({ name: "full name", type: "VARCHAR(50)" }),
      ],
    });

    const ddl = generateDDL(schemaWith([entity]), { dialect: "mysql" });

    expect(ddl).toContain("CREATE TABLE `order` (");
    expect(ddl).toContain("`select` INT NOT NULL PRIMARY KEY");
    expect(ddl).toContain("`full name` VARCHAR(50)");
    expect(ddl).not.toContain('"order"');
  });

  it("mysql: 식별자 안의 백틱은 두 번 써서 이스케이프한다", () => {
    const entity = createEntity({
      name: "we`ird",
      columns: [createColumn({ name: "id", type: "INT" })],
    });

    const ddl = generateDDL(schemaWith([entity]), { dialect: "mysql" });

    expect(ddl).toContain("CREATE TABLE `we``ird` (");
  });

  it("mysql: FK ALTER 문의 식별자도 백틱으로 인용한다", () => {
    const userCols = [createColumn({ name: "id", type: "INT", isPrimaryKey: true })];
    const orderCols = [
      createColumn({ name: "id", type: "INT", isPrimaryKey: true }),
      createColumn({ name: "user_id", type: "INT" }),
    ];
    const users = createEntity({ name: "users", columns: userCols });
    const orders = createEntity({ name: "order", columns: orderCols });
    const rel = createRelation({
      sourceEntityId: orders.id,
      sourceColumnId: orderCols[1].id,
      targetEntityId: users.id,
      targetColumnId: userCols[0].id,
      cardinality: "N:1",
    });

    const ddl = generateDDL(schemaWith([users, orders], [rel]), { dialect: "mysql" });

    expect(ddl).toContain("ALTER TABLE `order` ADD CONSTRAINT fk_order_user_id FOREIGN KEY (user_id) REFERENCES users (id);");
  });

  it("mysql: 주석은 COMMENT ON 대신 인라인 COMMENT로 방출한다", () => {
    const entity = createEntity({
      name: "users",
      comment: "사용자 테이블",
      columns: [createColumn({ name: "role", type: "VARCHAR(20)", comment: "권한 'admin' 등" })],
    });

    const ddl = generateDDL(schemaWith([entity]), { dialect: "mysql" });

    expect(ddl).not.toContain("COMMENT ON");
    expect(ddl).toContain("role VARCHAR(20) COMMENT '권한 ''admin'' 등'");
    expect(ddl).toContain(") COMMENT='사용자 테이블';");
  });

  it("mysql: isAutoIncrement 컬럼에 AUTO_INCREMENT를 방출한다", () => {
    const entity = createEntity({
      name: "t",
      columns: [createColumn({ name: "id", type: "INT", isPrimaryKey: true, nullable: false, isAutoIncrement: true })],
    });

    const ddl = generateDDL(schemaWith([entity]), { dialect: "mysql" });

    expect(ddl).toContain("id INT NOT NULL AUTO_INCREMENT PRIMARY KEY");
  });

  it("postgresql: 정수형 auto-increment는 SERIAL 계열로 방출한다", () => {
    const entity = createEntity({
      name: "t",
      columns: [
        createColumn({ name: "a", type: "INT", isPrimaryKey: true, nullable: false, isAutoIncrement: true }),
        createColumn({ name: "b", type: "BIGINT", nullable: false, isAutoIncrement: true }),
        createColumn({ name: "c", type: "smallint", nullable: false, isAutoIncrement: true }),
      ],
    });

    const ddl = generateDDL(schemaWith([entity]), { dialect: "postgresql" });

    expect(ddl).toContain("a SERIAL PRIMARY KEY");
    expect(ddl).toContain("b BIGSERIAL");
    expect(ddl).toContain("c SMALLSERIAL");
    expect(ddl).not.toContain("SERIAL NOT NULL");
    expect(ddl).not.toContain("AUTO_INCREMENT");
  });

  it("postgresql: 정수가 아닌 auto-increment는 거부되므로 숫자는 BIGSERIAL로, 나머지는 주석으로 남긴다", () => {
    const entity = createEntity({
      name: "t",
      columns: [
        createColumn({ name: "id", type: "NUMERIC(10)", nullable: false, isAutoIncrement: true }),
        createColumn({ name: "code", type: "TEXT", nullable: false, isAutoIncrement: true }),
      ],
    });

    const ddl = generateDDL(schemaWith([entity]), { dialect: "postgresql" });

    expect(ddl).toContain("id BIGSERIAL,\n  code TEXT NOT NULL\n");
    expect(ddl).toContain("-- t.code: auto-increment left out, only an integer can have it\n");
  });

  it("postgresql: 주석은 기존처럼 COMMENT ON 문으로 방출한다", () => {
    const entity = createEntity({
      name: "users",
      comment: "사용자 테이블",
      columns: [createColumn({ name: "role", type: "VARCHAR(20)", comment: "권한" })],
    });

    const ddl = generateDDL(schemaWith([entity]), { dialect: "postgresql" });

    expect(ddl).toContain("COMMENT ON TABLE users IS '사용자 테이블';");
    expect(ddl).toContain("COMMENT ON COLUMN users.role IS '권한';");
    expect(ddl).not.toContain("COMMENT='");
  });
});

describe("generateDDL dialect type mapping", () => {
  function col(name: string, type: string, extra: Record<string, unknown> = {}) {
    return createColumn({ name, type, ...extra });
  }
  function ddlFor(types: Array<[string, string]>, dialect: "postgresql" | "mysql") {
    const entity = createEntity({ name: "t", columns: types.map(([n, ty]) => col(n, ty)) });
    return generateDDL(schemaWith([entity]), { dialect });
  }

  it("postgresql: MySQL 전용 타입을 등가 타입으로 매핑한다", () => {
    const ddl = ddlFor(
      [
        ["flag", "TINYINT(1)"],
        ["tiny", "TINYINT"],
        ["med", "MEDIUMINT"],
        ["disp", "INT(11)"],
        ["created", "DATETIME"],
        ["body", "LONGTEXT"],
        ["bin", "BLOB"],
        ["ratio", "DOUBLE"],
        ["yr", "YEAR"],
      ],
      "postgresql",
    );
    expect(ddl).toContain("flag BOOLEAN");
    expect(ddl).toContain("tiny SMALLINT");
    expect(ddl).toContain("med INTEGER");
    expect(ddl).toContain("disp INTEGER");
    expect(ddl).toContain("created TIMESTAMP");
    expect(ddl).toContain("body TEXT");
    expect(ddl).toContain("bin BYTEA");
    expect(ddl).toContain("ratio DOUBLE PRECISION");
    expect(ddl).toContain("yr SMALLINT");
    expect(ddl).not.toContain("TINYINT");
    expect(ddl).not.toContain("LONGTEXT");
  });

  it("postgresql: UNSIGNED 정수는 상위 범위 타입으로 확장한다", () => {
    const ddl = ddlFor(
      [
        ["a", "INT UNSIGNED"],
        ["b", "SMALLINT UNSIGNED"],
        ["c", "BIGINT UNSIGNED"],
        ["d", "TINYINT UNSIGNED"],
      ],
      "postgresql",
    );
    expect(ddl).toContain("a BIGINT");
    expect(ddl).toContain("b INTEGER");
    expect(ddl).toContain("c NUMERIC(20)");
    expect(ddl).toContain("d SMALLINT");
    expect(ddl).not.toContain("UNSIGNED");
  });

  it("postgresql: ENUM은 TEXT + CHECK(IN ...)로 풀어낸다", () => {
    const entity = createEntity({
      name: "t",
      columns: [col("status", "ENUM('a','b')"), col("select", "ENUM('x','y')")],
    });
    const ddl = generateDDL(schemaWith([entity]), { dialect: "postgresql" });
    expect(ddl).toContain("status TEXT CHECK (status IN ('a','b'))");
    expect(ddl).toContain(`"select" TEXT CHECK ("select" IN ('x','y'))`);
    expect(ddl).not.toContain("ENUM");
  });

  it("mysql: PostgreSQL 전용 타입을 등가 타입으로 매핑한다", () => {
    const ddl = ddlFor(
      [
        ["meta", "JSONB"],
        ["uid", "UUID"],
        ["raw", "BYTEA"],
        ["at", "TIMESTAMP WITH TIME ZONE"],
        ["local_at", "TIMESTAMP WITHOUT TIME ZONE"],
        ["ratio", "DOUBLE PRECISION"],
      ],
      "mysql",
    );
    expect(ddl).toContain("meta JSON");
    expect(ddl).toContain("uid CHAR(36)");
    expect(ddl).toContain("raw BLOB");
    expect(ddl).toContain("at TIMESTAMP");
    expect(ddl).toContain("local_at DATETIME");
    expect(ddl).toContain("ratio DOUBLE");
    expect(ddl).not.toContain("JSONB");
    expect(ddl).not.toContain("WITH TIME ZONE");
  });

  it("mysql: 네이티브 타입(ENUM/TINYINT(1))은 그대로 둔다", () => {
    const ddl = ddlFor([["status", "ENUM('a','b')"], ["flag", "TINYINT(1)"]], "mysql");
    expect(ddl).toContain("status ENUM('a','b')");
    expect(ddl).toContain("flag TINYINT(1)");
  });

  it("양쪽: 공통/미지 타입은 그대로 통과한다", () => {
    for (const dialect of ["postgresql", "mysql"] as const) {
      const ddl = ddlFor([["name", "VARCHAR(255)"], ["amount", "DECIMAL(10,2)"], ["odd", "GEOMETRY"]], dialect);
      expect(ddl).toContain("name VARCHAR(255)");
      expect(ddl).toContain("amount DECIMAL(10,2)");
      expect(ddl).toContain("odd GEOMETRY");
    }
  });

  it("postgresql: 매핑 후 타입으로 SERIAL 계열을 결정한다 (INT UNSIGNED + auto-increment → BIGSERIAL)", () => {
    const entity = createEntity({
      name: "t",
      columns: [col("id", "INT UNSIGNED", { isPrimaryKey: true, nullable: false, isAutoIncrement: true })],
    });
    const ddl = generateDDL(schemaWith([entity]), { dialect: "postgresql" });
    expect(ddl).toContain("id BIGSERIAL PRIMARY KEY");
  });
});

describe("generateDDL boolean default mapping", () => {
  it("postgresql: TINYINT(1)→BOOLEAN 매핑 시 숫자 default도 TRUE/FALSE로 변환한다", () => {
    const entity = createEntity({
      name: "t",
      columns: [
        createColumn({ name: "a", type: "TINYINT(1)", defaultValue: "1" }),
        createColumn({ name: "b", type: "TINYINT(1)", defaultValue: "0" }),
        createColumn({ name: "c", type: "TINYINT(1)", defaultValue: "TRUE" }),
      ],
    });
    const ddl = generateDDL(schemaWith([entity]), { dialect: "postgresql" });
    expect(ddl).toContain("a BOOLEAN DEFAULT TRUE");
    expect(ddl).toContain("b BOOLEAN DEFAULT FALSE");
    expect(ddl).toContain("c BOOLEAN DEFAULT TRUE");
  });
});

describe("generateDDL security hardening (SEC-01) and reserved identifiers (BUG-07)", () => {
  const DIALECTS = ["postgresql", "mysql"] as const;

  it("falls back to TEXT for malicious or malformed column types in both dialects", () => {
    const payloads = [
      "INT); DROP TABLE users; --",
      "INT; CREATE USER evil",
      "INT /* comment */",
      "INT -- trailing",
      "INT\nDROP TABLE x",
      "INT\u2028DROP TABLE x",
      "INT\0",
      "INT((1))",
      "VARCHAR(255) NOT NULL",
      "",
    ];

    for (const dialect of DIALECTS) {
      for (const payload of payloads) {
        const entity = createEntity({
          name: "items",
          columns: [createColumn({ name: "val", type: payload })],
        });
        const ddl = generateDDL(schemaWith([entity]), { dialect });
        expect(ddl).toContain("  val TEXT\n");
        expect(ddl).not.toContain("DROP TABLE");
        expect(ddl).not.toContain("CREATE USER");
        expect(ddl).not.toContain("--");
        expect(ddl).not.toContain("/*");
        expect(ddl).not.toContain("\0");
        const parsed = parseDDL(ddl);
        expect(parsed.errors).toHaveLength(0);
        expect(parsed.schema.entities).toHaveLength(1);
        expect(parsed.schema.entities[0].columns[0].type).toBe("TEXT");
      }
    }
  });

  it("rejects malicious or malformed ENUM/SET types without CHECK or SQL breakout", () => {
    const payloads = [
      "ENUM('a')); DROP TABLE users; --)",
      "ENUM('a') OR 1=1",
      "ENUM()",
      "ENUM(1,2)",
      "ENUM('a',)",
      "SET('a'); DROP TABLE x;--)",
    ];

    for (const dialect of DIALECTS) {
      for (const payload of payloads) {
        const entity = createEntity({
          name: "items",
          columns: [createColumn({ name: "status", type: payload })],
        });
        const ddl = generateDDL(schemaWith([entity]), { dialect });
        expect(ddl).toContain("  status TEXT\n");
        expect(ddl).not.toContain("CHECK");
        expect(ddl).not.toContain("DROP TABLE");
        expect(ddl).not.toContain("OR 1=1");
      }
    }
  });

  it("defends MySQL ENUM output against backslash quote-smuggling", () => {
    const entity = createEntity({
      name: "items",
      columns: [createColumn({ name: "status", type: "ENUM('a\\', ') DROP TABLE users')" })],
    });

    const mysqlDdl = generateDDL(schemaWith([entity]), { dialect: "mysql" });
    expect(mysqlDdl).toContain("status ENUM('a\\\\',') DROP TABLE users')");

    const pgDdl = generateDDL(schemaWith([entity]), { dialect: "postgresql" });
    expect(pgDdl).toContain("status TEXT CHECK (status IN (E'a\\\\',') DROP TABLE users'))");
  });

  it("preserves valid complex SQL types across both dialects", () => {
    const columns = [
      createColumn({ name: "custom", type: "public.order_status" }),
      createColumn({ name: "tags", type: "TEXT[]" }),
      createColumn({ name: "codes", type: "VARCHAR(50)[]" }),
      createColumn({ name: "cv", type: "CHARACTER VARYING(100)" }),
      createColumn({ name: "chv", type: "CHAR VARYING(50)" }),
      createColumn({ name: "ncv", type: "NATIONAL CHARACTER VARYING(80)" }),
      createColumn({ name: "bits", type: "BIT VARYING(16)" }),
      createColumn({ name: "lv", type: "LONG VARCHAR" }),
      createColumn({ name: "ts", type: "TIMESTAMP(6) WITH TIME ZONE" }),
      createColumn({ name: "tm", type: "TIME(3) WITHOUT TIME ZONE" }),
      createColumn({ name: "geom", type: "GEOMETRY(Point, 4326)" }),
      createColumn({ name: "u_zf", type: "INT(11) UNSIGNED ZEROFILL" }),
      createColumn({ name: "s_zf", type: "INT(10) ZEROFILL" }),
      createColumn({ name: "s_int", type: "INT SIGNED" }),
      createColumn({ name: "st", type: "ENUM('it''s', 'ok')" }),
      createColumn({ name: "perms", type: "SET('read', 'write')" }),
    ];
    const entity = createEntity({ name: "complex_types", columns });

    const pgDdl = generateDDL(schemaWith([entity]), { dialect: "postgresql" });
    expect(pgDdl).toContain("custom public.order_status");
    expect(pgDdl).toContain("tags TEXT[]");
    expect(pgDdl).toContain("codes VARCHAR(50)[]");
    expect(pgDdl).toContain("cv CHARACTER VARYING(100)");
    expect(pgDdl).toContain("chv CHAR VARYING(50)");
    expect(pgDdl).toContain("ncv NATIONAL CHARACTER VARYING(80)");
    expect(pgDdl).toContain("bits BIT VARYING(16)");
    expect(pgDdl).toContain("lv LONG VARCHAR");
    expect(pgDdl).toContain("ts TIMESTAMP(6) WITH TIME ZONE");
    expect(pgDdl).toContain("tm TIME(3) WITHOUT TIME ZONE");
    expect(pgDdl).toContain("geom GEOMETRY(Point, 4326)");
    expect(pgDdl).toContain("u_zf BIGINT");
    expect(pgDdl).toContain("s_zf INTEGER");
    expect(pgDdl).toContain("s_int INT");
    expect(pgDdl).not.toContain("SIGNED");
    expect(pgDdl).not.toContain("ZEROFILL");
    expect(pgDdl).toContain("st TEXT CHECK (st IN ('it''s','ok'))");
    expect(pgDdl).toContain("perms TEXT");

    const mysqlDdl = generateDDL(schemaWith([entity]), { dialect: "mysql" });
    expect(mysqlDdl).toContain("custom VARCHAR(255)");
    expect(mysqlDdl).toContain("-- complex_types.custom: VARCHAR(255) instead of public.order_status, which MySQL does not have\n");
    expect(mysqlDdl).toContain("ts TIMESTAMP(6)");
    expect(mysqlDdl).toContain("tm TIME(3)");
    expect(mysqlDdl).toContain("geom GEOMETRY,");
    expect(mysqlDdl).toContain("u_zf INT(11) UNSIGNED ZEROFILL");
    expect(mysqlDdl).toContain("st ENUM('it''s','ok')");
    expect(mysqlDdl).toContain("perms SET('read','write')");
  });

  it("reports every default value that it leaves out", () => {
    const entity = createEntity({ name: "events" });
    entity.columns = [
      createColumn({ name: "id", type: "INT", defaultValue: "0" }),
      createColumn({ name: "at", type: "TIMESTAMP", defaultValue: "timezone('utc', now())" }),
      createColumn({ name: "note", type: "TEXT", defaultValue: " " }),
    ];
    const schema = { ...createSchema({ name: "S" }), entities: [entity] };
    for (const dialect of ["postgresql", "mysql"] as const) {
      const omitted: string[] = [];
      const ddl = generateDDL(schema, { dialect, onDefaultOmitted: (column) => omitted.push(column.name) });
      expect(omitted).toEqual(["at"]);
      expect(ddl).not.toContain("timezone");
      expect(ddl).toContain("DEFAULT 0");
    }
  });

  it("omits malicious or unsafe defaultValue payloads completely", () => {
    const payloads = [
      "0); DROP TABLE users; --",
      "'a'); DROP TABLE x;--",
      "'a'::INT); DROP TABLE x;--",
      "NOW(); DROP TABLE x;--",
      "CURRENT_TIMESTAMP /* comment */",
      "0\nDROP TABLE x",
      "0\r\nDROP TABLE x",
      "0\u2028DROP TABLE x",
      "0\0",
      "(SELECT password FROM admin)",
      "PG_SLEEP(10)",
      "'a' OR 1=1",
      "'unterminated",
      "'a\\', ') DROP TABLE x'",
    ];

    for (const dialect of DIALECTS) {
      for (const payload of payloads) {
        const entity = createEntity({
          name: "items",
          columns: [createColumn({ name: "v", type: "INT", defaultValue: payload })],
        });
        const ddl = generateDDL(schemaWith([entity]), { dialect });
        expect(ddl).not.toContain("DEFAULT");
        expect(ddl).not.toContain("DROP TABLE");
        expect(ddl).not.toContain("PG_SLEEP");
        expect(ddl).not.toContain("SELECT");
        expect(ddl).not.toContain("--");
        expect(ddl).not.toContain("/*");
        expect(ddl).not.toContain("\0");
      }
    }
  });

  it("handles trailing-backslash and MySQL backslash-escaped string defaults safely", () => {
    const entity = createEntity({
      name: "strings",
      columns: [
        createColumn({ name: "trailing", type: "TEXT", defaultValue: "'a\\'" }),
        createColumn({ name: "mysql_escaped", type: "TEXT", defaultValue: "'it\\'s'" }),
      ],
    });

    const pgDdl = generateDDL(schemaWith([entity]), { dialect: "postgresql" });
    expect(pgDdl).toContain(`"trailing" TEXT DEFAULT E'a\\\\'`);
    expect(pgDdl).toContain("mysql_escaped TEXT DEFAULT 'it''s'");

    const mysqlDdl = generateDDL(schemaWith([entity]), { dialect: "mysql" });
    expect(mysqlDdl).toContain("`trailing` TEXT DEFAULT ('a\\\\')");
    expect(mysqlDdl).toContain("mysql_escaped TEXT DEFAULT ('it''s')");
  });

  it("preserves valid SQL defaultValue expressions across dialects", () => {
    // What each dialect writes, where it is not the value itself. Null leaves the default out.
    const validDefaults: Array<{ value: string; postgresql?: string; mysql?: string | null }> = [
      { value: "0", mysql: "(0)" },
      { value: "-1", mysql: "(-1)" },
      { value: "10.00", mysql: "(10.00)" },
      { value: "TRUE", mysql: "(TRUE)" },
      { value: "FALSE", mysql: "(FALSE)" },
      { value: "NULL" },
      { value: "''", mysql: "('')" },
      { value: "'It''s ok'", mysql: "('It''s ok')" },
      { value: "'a'::text", mysql: "('a')" },
      { value: "'{}'::jsonb", mysql: "('{}')" },
      { value: "ARRAY[]::TEXT[]", mysql: null },
      { value: "CURRENT_TIMESTAMP", mysql: "(CURRENT_TIMESTAMP)" },
      { value: "CURRENT_TIMESTAMP(6)", mysql: "(CURRENT_TIMESTAMP(6))" },
      { value: "CURRENT_DATE", mysql: "(CURRENT_DATE)" },
      { value: "CURRENT_TIME", mysql: "(CURRENT_TIME)" },
      { value: "LOCALTIME", mysql: "(CURRENT_TIMESTAMP)" },
      { value: "LOCALTIMESTAMP", mysql: "(CURRENT_TIMESTAMP)" },
      { value: "NOW()", mysql: "(CURRENT_TIMESTAMP)" },
      { value: "UUID()", postgresql: "gen_random_uuid()", mysql: "(UUID())" },
      { value: "GEN_RANDOM_UUID()", mysql: "(UUID())" },
      { value: "(1+2)" },
      { value: "(UUID())", postgresql: "gen_random_uuid()" },
      { value: "nextval('users_id_seq'::regclass)", mysql: null },
      { value: "b'1'", mysql: "(b'1')" },
    ];

    for (const dialect of DIALECTS) {
      for (const { value, ...written } of validDefaults) {
        const entity = createEntity({
          name: "defaults_ok",
          columns: [createColumn({ name: "c", type: "TEXT", defaultValue: value })],
        });
        const ddl = generateDDL(schemaWith([entity]), { dialect });
        const expected = written[dialect] === undefined ? value : written[dialect];
        expect(ddl).toContain(expected === null ? "  c TEXT\n" : `  c TEXT DEFAULT ${expected}\n`);
      }
    }
  });

  it("strips NUL/control characters and flattens newlines in comments", () => {
    const rawComment = "line1\nline2\r\nline3\0\x07 'q' \\";
    const entity = createEntity({
      name: "notes",
      comment: rawComment,
      columns: [createColumn({ name: "body", type: "TEXT", comment: rawComment })],
    });

    const pgDdl = generateDDL(schemaWith([entity]), { dialect: "postgresql" });
    expect(pgDdl).not.toContain("\0");
    expect(pgDdl).not.toContain("\x07");
    expect(pgDdl).toContain("COMMENT ON TABLE notes IS E'line1 line2 line3 ''q'' \\\\';");
    expect(pgDdl).toContain("COMMENT ON COLUMN notes.body IS E'line1 line2 line3 ''q'' \\\\';");

    const mysqlDdl = generateDDL(schemaWith([entity]), { dialect: "mysql" });
    expect(mysqlDdl).not.toContain("\0");
    expect(mysqlDdl).not.toContain("\x07");
    expect(mysqlDdl).toContain("body TEXT COMMENT 'line1 line2 line3 ''q'' \\\\'");
    expect(mysqlDdl).toContain(") COMMENT='line1 line2 line3 ''q'' \\\\';");
  });

  it("sanitizes identifiers with control characters, newlines, and empty fallbacks", () => {
    const srcCol = createColumn({ name: "", type: "INT" });
    const tgtCol = createColumn({ name: "id", type: "INT", isPrimaryKey: true });
    const src = createEntity({ name: "bad\nname\0", columns: [srcCol] });
    const tgt = createEntity({ name: "ref_tbl", columns: [tgtCol] });
    const rel = createRelation({
      name: "fk\r\nname",
      sourceEntityId: src.id,
      sourceColumnId: srcCol.id,
      targetEntityId: tgt.id,
      targetColumnId: tgtCol.id,
      cardinality: "N:1",
    });

    const pgDdl = generateDDL(schemaWith([src, tgt], [rel]), { dialect: "postgresql" });
    expect(pgDdl).not.toContain("\0");
    expect(pgDdl).toContain('CREATE TABLE "bad name" (');
    expect(pgDdl).toContain("  unnamed INT");
    expect(pgDdl).toContain('ADD CONSTRAINT "fk name" FOREIGN KEY (unnamed)');

    const mysqlDdl = generateDDL(schemaWith([src, tgt], [rel]), { dialect: "mysql" });
    expect(mysqlDdl).not.toContain("\0");
    expect(mysqlDdl).toContain("CREATE TABLE `bad name` (");
    expect(mysqlDdl).toContain("  unnamed INT");
    expect(mysqlDdl).toContain("ADD CONSTRAINT `fk name` FOREIGN KEY (unnamed)");
  });

  it("quotes expanded PostgreSQL and MySQL reserved identifiers (BUG-07)", () => {
    const reservedWords = [
      "user", "case", "when", "then", "else", "end", "in", "as", "and", "or",
      "join", "left", "right", "inner", "outer", "union", "all", "any", "some",
      "desc", "asc", "limit", "offset", "having", "distinct", "true", "false",
      "with", "returning", "window", "do", "for", "full", "cross", "cast",
    ];

    const entity = createEntity({
      name: "user",
      columns: [
        ...reservedWords.map((w) => createColumn({ name: w, type: "INT" })),
        createColumn({ name: "users", type: "INT" }),
      ],
    });

    const pgDdl = generateDDL(schemaWith([entity]), { dialect: "postgresql" });
    expect(pgDdl).toContain('CREATE TABLE "user" (');
    for (const w of reservedWords) {
      expect(pgDdl).toContain(`  "${w}" INT`);
    }
    expect(pgDdl).toContain("  users INT");

    const mysqlDdl = generateDDL(schemaWith([entity]), { dialect: "mysql" });
    expect(mysqlDdl).toContain("CREATE TABLE `user` (");
    for (const w of reservedWords) {
      expect(mysqlDdl).toContain(`  \`${w}\` INT`);
    }
    expect(mysqlDdl).toContain("  users INT");
  });

  it("rejects bare SQL DDL/DML/clause keywords in col.type and :: casts across both dialects (SEC-01)", () => {
    const badTypes = [
      "DROP(users)",
      "SELECT(1)",
      "CHECK(true)",
      "DEFAULT(0)",
      "REFERENCES(id)",
      "PRIMARY(id)",
      "UNIQUE(id)",
      "DELETE",
      "INSERT(1)",
      "UPDATE(1)",
      "NULL",
      "UNSIGNED",
      "ZEROFILL",
      "SIGNED",
    ];

    for (const dialect of DIALECTS) {
      for (const badType of badTypes) {
        const entity = createEntity({
          name: "items",
          columns: [createColumn({ name: "val", type: badType })],
        });
        const ddl = generateDDL(schemaWith([entity]), { dialect });
        expect(ddl).toContain("  val TEXT\n");
        const parsed = parseDDL(ddl);
        expect(parsed.errors).toHaveLength(0);
        expect(parsed.schema.entities).toHaveLength(1);
        expect(parsed.schema.entities[0].columns[0].type).toBe("TEXT");
      }
    }

    const badCastDefaults = [
      "'a'::DROP(x)",
      "ARRAY[]::DROP(x)",
      "'a'::CHECK(true)",
      "ARRAY[]::SELECT(1)",
    ];
    for (const dialect of DIALECTS) {
      for (const expr of badCastDefaults) {
        const entity = createEntity({
          name: "items",
          columns: [createColumn({ name: "val", type: "TEXT", defaultValue: expr })],
        });
        const ddl = generateDDL(schemaWith([entity]), { dialect });
        expect(ddl).not.toContain("DEFAULT");
      }
    }

    const validCastDefaults = ["'a'::text", "'{}'::jsonb", "'a'::public.role", "ARRAY[]::TEXT[]"];
    for (const expr of validCastDefaults) {
      const entity = createEntity({
        name: "items",
        columns: [createColumn({ name: "val", type: "TEXT", defaultValue: expr })],
      });
      expect(generateDDL(schemaWith([entity]), { dialect: "postgresql" })).toContain(`DEFAULT ${expr}`);
      expect(generateDDL(schemaWith([entity]), { dialect: "mysql" })).not.toContain("::");
    }
  });

  it("strips MySQL UNSIGNED/ZEROFILL/SIGNED modifiers cleanly across multi-word, array, and schema-qualified types in PostgreSQL", () => {
    const entity = createEntity({
      name: "pg_mods",
      columns: [
        createColumn({ name: "c1", type: "DOUBLE PRECISION UNSIGNED" }),
        createColumn({ name: "c2", type: "DOUBLE PRECISION UNSIGNED ZEROFILL" }),
        createColumn({ name: "c3", type: "DOUBLE UNSIGNED" }),
        createColumn({ name: "c4", type: "DOUBLE(10,2) UNSIGNED" }),
        createColumn({ name: "c5", type: "INT UNSIGNED[]" }),
        createColumn({ name: "c6", type: "INT(11) UNSIGNED ZEROFILL[]" }),
        createColumn({ name: "c7", type: "BIGINT UNSIGNED[]" }),
        createColumn({ name: "c8", type: "INT SIGNED[]" }),
        createColumn({ name: "c9", type: "INT ZEROFILL[]" }),
        createColumn({ name: "c10", type: "DECIMAL(10,2) UNSIGNED" }),
        createColumn({ name: "c11", type: "FLOAT UNSIGNED" }),
        createColumn({ name: "c12", type: "public.foo UNSIGNED" }),
        createColumn({ name: "c13", type: "public.foo UNSIGNED[]" }),
      ],
    });

    const ddl = generateDDL(schemaWith([entity]), { dialect: "postgresql" });
    expect(ddl).toContain("  c1 DOUBLE PRECISION");
    expect(ddl).toContain("  c2 DOUBLE PRECISION");
    expect(ddl).toContain("  c3 DOUBLE PRECISION");
    expect(ddl).toContain("  c4 DOUBLE PRECISION");
    expect(ddl).toContain("  c5 BIGINT[]");
    expect(ddl).toContain("  c6 BIGINT[]");
    expect(ddl).toContain("  c7 NUMERIC(20)[]");
    expect(ddl).toContain("  c8 INT[]");
    expect(ddl).toContain("  c9 INT[]");
    expect(ddl).toContain("  c10 DECIMAL(10,2)");
    expect(ddl).toContain("  c11 FLOAT");
    expect(ddl).toContain("  c12 public.foo");
    expect(ddl).toContain("  c13 public.foo[]");
    expect(ddl).not.toContain("UNSIGNED");
    expect(ddl).not.toContain("ZEROFILL");
    expect(ddl).not.toContain("SIGNED");
  });

  it("maps spaced TINYINT (1) / TINYINT( 1 ) to BOOLEAN with boolean default conversion in PostgreSQL", () => {
    const entity = createEntity({
      name: "flags",
      columns: [
        createColumn({ name: "a", type: "TINYINT (1)", defaultValue: "1" }),
        createColumn({ name: "b", type: "TINYINT( 1 )", defaultValue: "0" }),
        createColumn({ name: "c", type: "TINYINT ( 1 )", defaultValue: "TRUE" }),
      ],
    });

    const ddl = generateDDL(schemaWith([entity]), { dialect: "postgresql" });
    expect(ddl).toContain("  a BOOLEAN DEFAULT TRUE");
    expect(ddl).toContain("  b BOOLEAN DEFAULT FALSE");
    expect(ddl).toContain("  c BOOLEAN DEFAULT TRUE");
    expect(ddl).not.toContain("TINYINT");
    expect(ddl).not.toContain("SMALLINT");
  });

  it("normalizes PostgreSQL defaultValue :: and ARRAY[]:: casts without leaking MySQL UNSIGNED/ZEROFILL/SIGNED modifiers (Item #4)", () => {
    const cases: Array<{ name: string; defaultValue: string; expectedPg: string }> = [
      { name: "c1", defaultValue: "'1'::INT UNSIGNED", expectedPg: "'1'::BIGINT" },
      { name: "c2", defaultValue: "ARRAY[]::INT UNSIGNED[]", expectedPg: "ARRAY[]::BIGINT[]" },
      { name: "c3", defaultValue: "'1'::DOUBLE PRECISION UNSIGNED", expectedPg: "'1'::DOUBLE PRECISION" },
      { name: "c4", defaultValue: "('1'::BIGINT UNSIGNED ZEROFILL)", expectedPg: "('1'::NUMERIC(20))" },
      { name: "c5", defaultValue: "'1'::INT ZEROFILL", expectedPg: "'1'::INT" },
      { name: "c6", defaultValue: "'1'::INT(10) ZEROFILL", expectedPg: "'1'::INTEGER" },
      { name: "c7", defaultValue: "'1'::INT SIGNED", expectedPg: "'1'::INT" },
      { name: "c8", defaultValue: "'1'::TINYINT(1) UNSIGNED", expectedPg: "'1'::SMALLINT" },
      { name: "c9", defaultValue: "'1'::public.foo UNSIGNED", expectedPg: "'1'::public.foo" },
      { name: "c10", defaultValue: "ARRAY[]::public.foo UNSIGNED[]", expectedPg: "ARRAY[]::public.foo[]" },
      { name: "c11", defaultValue: "ARRAY[]::DOUBLE PRECISION UNSIGNED[]", expectedPg: "ARRAY[]::DOUBLE PRECISION[]" },
      { name: "c12", defaultValue: "ARRAY[]::BIGINT UNSIGNED ZEROFILL[]", expectedPg: "ARRAY[]::NUMERIC(20)[]" },
    ];

    const entity = createEntity({
      name: "pg_default_casts",
      columns: cases.map((c) => createColumn({ name: c.name, type: "TEXT", defaultValue: c.defaultValue })),
    });

    const pgDdl = generateDDL(schemaWith([entity]), { dialect: "postgresql" });
    for (const c of cases) {
      expect(pgDdl).toContain(`  ${c.name} TEXT DEFAULT ${c.expectedPg}`);
    }
    expect(pgDdl).not.toContain("UNSIGNED");
    expect(pgDdl).not.toContain("ZEROFILL");
    expect(pgDdl).not.toContain("SIGNED");

    const parsed = parseDDL(pgDdl);
    expect(parsed.errors).toHaveLength(0);
    expect(parsed.schema.entities).toHaveLength(1);
    expect(parsed.schema.entities[0].columns.map((c) => c.name)).toEqual(cases.map((c) => c.name));

    // PostgreSQL keeps its casts. MySQL has none, so it gets the value alone.
    for (const [expr, mysql] of [["'a'::text", "('a')"], ["'{}'::jsonb", "('{}')"], ["ARRAY[]::TEXT[]", null], ["'a'::public.role", "('a')"]]) {
      const e = createEntity({
        name: "pg_casts_keep",
        columns: [createColumn({ name: "val", type: "TEXT", defaultValue: expr! })],
      });
      expect(generateDDL(schemaWith([e]), { dialect: "postgresql" })).toContain(`DEFAULT ${expr}`);
      expect(generateDDL(schemaWith([e]), { dialect: "mysql" })).toContain(mysql ? `val TEXT DEFAULT ${mysql}\n` : "val TEXT\n");
    }
  });

  it("blocks expanded DISALLOWED_TYPE_KEYWORDS (including AS/DEFERRABLE/PRAGMA) and disallowed type parameters without false positives (Item #5)", () => {
    const disallowedTypes = [
      "AS(id)", "AS(1)", "AS (1)", "as(id)", "DEFERRABLE", "INITIALLY",
      "AUTOINCREMENT", "STORED", "VIRTUAL", "ALWAYS", "IDENTITY", "KEY",
      "COLUMN", "PRAGMA", "ATTACH", "DETACH", "COPY", "VACUUM", "ANALYZE",
      "REINDEX", "PREPARE", "DECLARE", "FETCH", "EXPLAIN", "SHOW", "USE",
      "LOCK", "RENAME", "MODIFY", "ADD", "CHANGE", "ON", "DO", "IN", "IS",
      "OR", "AND", "JOIN", "CAST", "WINDOW", "LATERAL", "TRUE", "FALSE",
      "ESCAPE", "INDEXED", "ISNULL", "NATURAL", "NOTHING", "NOTNULL",
      "TRANSACTION", "CURRENT_TIMESTAMP", "INT(UNSIGNED)", "TEXT(DROP)",
    ];

    for (const dialect of DIALECTS) {
      for (const badType of disallowedTypes) {
        const entity = createEntity({
          name: "kw_guard",
          columns: [createColumn({ name: "val", type: badType })],
        });
        const ddl = generateDDL(schemaWith([entity]), { dialect });
        expect(ddl, `${dialect} col.type=${badType}`).toContain("  val TEXT\n");
      }
    }

    const disallowedDefaultCasts = [
      "'a'::AS(1)",
      "('a'::AS(id))",
      "ARRAY[]::AS(1)",
      "'a'::DEFERRABLE",
      "'a'::PRAGMA(1)",
      "'a'::INT(UNSIGNED)",
    ];
    for (const dialect of DIALECTS) {
      for (const expr of disallowedDefaultCasts) {
        const entity = createEntity({
          name: "kw_cast_guard",
          columns: [createColumn({ name: "val", type: "TEXT", defaultValue: expr })],
        });
        const ddl = generateDDL(schemaWith([entity]), { dialect });
        expect(ddl, `${dialect} default=${expr}`).not.toContain("DEFAULT");
      }
    }

    // Zero false positives on representative real SQL types across dialects
    const validPgTypes: Array<[string, string]> = [
      ["INT", "INT"],
      ["BIGINT", "BIGINT"],
      ["VARCHAR(100)", "VARCHAR(100)"],
      ["CHARACTER VARYING(50)", "CHARACTER VARYING(50)"],
      ["DOUBLE PRECISION", "DOUBLE PRECISION"],
      ["NUMERIC(10,2)", "NUMERIC(10,2)"],
      ["TIMESTAMP(6) WITH TIME ZONE", "TIMESTAMP(6) WITH TIME ZONE"],
      ["TIMESTAMPTZ", "TIMESTAMPTZ"],
      ["UUID", "UUID"],
      ["JSONB", "JSONB"],
      ["BYTEA", "BYTEA"],
      ["GEOMETRY(Point, 4326)", "GEOMETRY(Point, 4326)"],
      ["VARCHAR(10 CHAR)", "VARCHAR(10 CHAR)"],
      ["VECTOR(1536)", "VECTOR(1536)"],
      ["INET", "INET"],
      ["CIDR", "CIDR"],
      ["TSVECTOR", "TSVECTOR"],
      ["REGCLASS", "REGCLASS"],
      ["public.role", "public.role"],
      ["public.order_status", "public.order_status"],
    ];

    for (const [inputType, expectedType] of validPgTypes) {
      const entity = createEntity({
        name: "valid_types",
        columns: [createColumn({ name: "val", type: inputType })],
      });
      const ddl = generateDDL(schemaWith([entity]), { dialect: "postgresql" });
      expect(ddl, `pg type=${inputType}`).toContain(`  val ${expectedType}\n`);
    }

    const enumEntity = createEntity({
      name: "enum_set_ok",
      columns: [
        createColumn({ name: "e", type: "ENUM('a','b')" }),
        createColumn({ name: "s", type: "SET('x','y')" }),
      ],
    });
    const mysqlEnumDdl = generateDDL(schemaWith([enumEntity]), { dialect: "mysql" });
    expect(mysqlEnumDdl).toContain("  e ENUM('a','b')");
    expect(mysqlEnumDdl).toContain("  s SET('x','y')");
    const pgEnumDdl = generateDDL(schemaWith([enumEntity]), { dialect: "postgresql" });
    expect(pgEnumDdl).toContain("  e TEXT CHECK (e IN ('a','b'))");
    expect(pgEnumDdl).toContain("  s TEXT");
  });

  it("Round 5: keeps MySQL DEFAULT/ENUM/SET 4x generateDDL -> parseDDL round-trips strictly idempotent without 2^k backslash growth", () => {
    const initial = createEntity({
      name: "paths",
      columns: [
        createColumn({ name: "id", type: "INT", isPrimaryKey: true, nullable: false }),
        createColumn({ name: "root", type: "VARCHAR(255)", defaultValue: "'C:\\'" }),
        createColumn({ name: "kind", type: "ENUM('a\\', 'b')" }),
        createColumn({ name: "flags", type: "SET('x\\', 'y\\')" }),
        createColumn({ name: "wrapped", type: "TEXT", defaultValue: "('a\\')" }),
        createColumn({ name: "casted", type: "TEXT", defaultValue: "'a\\'::text" }),
        createColumn({ name: "quote_bs", type: "TEXT", defaultValue: "'a\\''b'" }),
        createColumn({ name: "my_quote", type: "TEXT", defaultValue: "'it\\'s'" }),
        createColumn({ name: "my_enum", type: "ENUM('it\\'s', 'a\\\\\\'b')" }),
      ],
    });

    let currentSchema = schemaWith([initial]);
    const ddls: string[] = [];
    for (let round = 0; round < 4; round++) {
      const ddl = generateDDL(currentSchema, { dialect: "mysql" });
      ddls.push(ddl);
      const parsed = parseDDL(ddl);
      expect(parsed.errors, `MySQL round ${round + 1}`).toHaveLength(0);
      expect(parsed.warnings, `MySQL round ${round + 1}`).toHaveLength(0);
      expect(parsed.schema.entities, `MySQL round ${round + 1}`).toHaveLength(1);
      expect(parsed.schema.entities[0].columns, `MySQL round ${round + 1}`).toHaveLength(9);
      currentSchema = parsed.schema;
    }

    expect(ddls[0]).toContain("root VARCHAR(255) DEFAULT 'C:\\\\'");
    expect(ddls[0]).toContain("kind ENUM('a\\\\','b')");
    expect(ddls[0]).toContain("flags SET('x\\\\','y\\\\')");
    expect(ddls[0]).toContain("wrapped TEXT DEFAULT ('a\\\\')");
    expect(ddls[0]).toContain("casted TEXT DEFAULT ('a\\\\')");
    expect(ddls[0]).toContain("quote_bs TEXT DEFAULT ('a\\\\''b')");
    expect(ddls[0]).toContain("my_quote TEXT DEFAULT ('it''s')");
    expect(ddls[0]).toContain("my_enum ENUM('it''s','a\\\\''b')");

    expect(ddls[1]).toBe(ddls[0]);
    expect(ddls[2]).toBe(ddls[0]);
    expect(ddls[3]).toBe(ddls[0]);
  });

  it("Round 5: keeps MySQL backslash quote-smuggling ENUM 4x round-trip idempotent and preserves PostgreSQL 3x round-trip semantics", () => {
    // MySQL quote-smuggling ENUM 4x round-trip
    const smuggleEntity = createEntity({
      name: "items",
      columns: [createColumn({ name: "status", type: "ENUM('a\\', ') DROP TABLE users')" })],
    });
    let mySchema = schemaWith([smuggleEntity]);
    const myDdls: string[] = [];
    for (let round = 0; round < 4; round++) {
      const ddl = generateDDL(mySchema, { dialect: "mysql" });
      myDdls.push(ddl);
      const parsed = parseDDL(ddl);
      expect(parsed.errors, `MySQL smuggle round ${round + 1}`).toHaveLength(0);
      expect(parsed.warnings, `MySQL smuggle round ${round + 1}`).toHaveLength(0);
      expect(parsed.schema.entities.map((e) => e.name), `MySQL smuggle round ${round + 1}`).toEqual(["items"]);
      mySchema = parsed.schema;
    }
    expect(myDdls[0]).toContain("status ENUM('a\\\\',') DROP TABLE users')");
    expect(myDdls[1]).toBe(myDdls[0]);
    expect(myDdls[2]).toBe(myDdls[0]);
    expect(myDdls[3]).toBe(myDdls[0]);

    // PostgreSQL 3x round-trip non-regression
    const pgEntity = createEntity({
      name: "pg_paths",
      columns: [
        createColumn({ name: "root", type: "TEXT", defaultValue: "'C:\\'" }),
        createColumn({ name: "unc", type: "TEXT", defaultValue: "'\\\\server\\share'" }),
        createColumn({ name: "quote_bs", type: "TEXT", defaultValue: "'a\\''b'" }),
        createColumn({ name: "casted", type: "TEXT", defaultValue: "'a\\'::text" }),
        createColumn({ name: "my_quote", type: "TEXT", defaultValue: "'it\\'s'" }),
        createColumn({ name: "e", type: "ENUM('it\\'s', 'ok')" }),
      ],
    });
    let pgSchema = schemaWith([pgEntity]);
    const pgDdls: string[] = [];
    for (let round = 0; round < 3; round++) {
      const ddl = generateDDL(pgSchema, { dialect: "postgresql" });
      pgDdls.push(ddl);
      const parsed = parseDDL(ddl);
      expect(parsed.errors, `PG round ${round + 1}`).toHaveLength(0);
      expect(parsed.warnings, `PG round ${round + 1}`).toHaveLength(0);
      expect(parsed.schema.entities.map((e) => e.name), `PG round ${round + 1}`).toEqual(["pg_paths"]);
      expect(parsed.schema.entities[0].columns, `PG round ${round + 1}`).toHaveLength(6);
      pgSchema = parsed.schema;
    }
    expect(pgDdls[0]).toContain("root TEXT DEFAULT E'C:\\\\'");
    expect(pgDdls[0]).toContain("unc TEXT DEFAULT E'\\\\\\\\server\\\\share'");
    expect(pgDdls[0]).toContain("quote_bs TEXT DEFAULT E'a\\\\''b'");
    expect(pgDdls[0]).toContain("casted TEXT DEFAULT E'a\\\\'::text");
    expect(pgDdls[0]).toContain("my_quote TEXT DEFAULT 'it''s'");
    expect(pgDdls[0]).toContain("e TEXT CHECK (e IN ('it''s','ok'))");
    for (const ddl of pgDdls) {
      expect(ddl).toContain("root TEXT DEFAULT E'C:\\\\'");
      expect(ddl).toContain("unc TEXT DEFAULT E'\\\\\\\\server\\\\share'");
      expect(ddl).toContain("quote_bs TEXT DEFAULT E'a\\\\''b'");
      expect(ddl).toContain("casted TEXT DEFAULT E'a\\\\'::text");
      expect(ddl).toContain("my_quote TEXT DEFAULT 'it''s'");
    }
    expect(pgDdls[2]).toBe(pgDdls[1]);
  });
});

describe("generateDDL keys, names and actions", () => {
  const users = () => createEntity({
    name: "users",
    columns: [createColumn({ name: "id", type: "BIGINT", isPrimaryKey: true, nullable: false })],
  });
  const orders = () => createEntity({
    name: "orders",
    columns: [
      createColumn({ name: "id", type: "BIGINT", isPrimaryKey: true, nullable: false }),
      createColumn({ name: "user_id", type: "BIGINT" }),
    ],
  });
  const FOREIGN_KEY = "FOREIGN KEY (user_id) REFERENCES users (id)";

  it.each(["postgresql", "mysql"] as const)("puts the foreign key on the child whichever way a relation was drawn (%s)", (dialect) => {
    const [parent, child] = [users(), orders()];
    const parentFirst = {
      sourceEntityId: parent.id, sourceColumnId: parent.columns[0].id,
      targetEntityId: child.id, targetColumnId: child.columns[1].id, source: "manual" as const,
    };
    const childFirst = {
      sourceEntityId: child.id, sourceColumnId: child.columns[1].id,
      targetEntityId: parent.id, targetColumnId: parent.columns[0].id, source: "manual" as const,
    };
    for (const relation of [
      createRelation({ ...parentFirst, cardinality: "1:N" }),
      createRelation({ ...childFirst, cardinality: "N:1" }),
      createRelation({ ...parentFirst, cardinality: "1:1" }),
      createRelation({ ...childFirst, cardinality: "1:1" }),
    ]) {
      expect(generateDDL(schemaWith([parent, child], [relation]), { dialect }))
        .toContain(`ALTER TABLE orders ADD CONSTRAINT fk_orders_user_id ${FOREIGN_KEY};`);
    }
  });

  it("writes N:M as a comment, because one foreign key cannot say it", () => {
    const [a, b] = [users(), orders()];
    const ddl = generateDDL(schemaWith([a, b], [createRelation({
      sourceEntityId: a.id, sourceColumnId: a.columns[0].id, targetEntityId: b.id, targetColumnId: b.columns[0].id,
      cardinality: "N:M", source: "manual",
    })]));
    expect(ddl).not.toContain("FOREIGN KEY (");
    expect(ddl).toContain("-- N:M between users.id and orders.id");
  });

  it("does not change types for N:M", () => {
    const { schema } = parseDDL("CREATE TABLE a (id INT PRIMARY KEY); CREATE TABLE b (id BIGINT PRIMARY KEY);");
    const [a, b] = schema.entities;
    const relation = createRelation({
      sourceEntityId: a.id, sourceColumnId: a.columns[0].id, targetEntityId: b.id, targetColumnId: b.columns[0].id,
      cardinality: "N:M", source: "manual",
    });
    expect(generateDDL({ ...schema, relations: [relation] }, { dialect: "mysql" }).match(/^ {2}id \w+/gm)).toEqual(["  id INT", "  id BIGINT"]);
  });

  it("gives generated constraints names of their own", () => {
    const [parent, child] = [users(), orders()];
    const other = createEntity({ name: "accounts", columns: users().columns });
    const relation = (target: typeof parent, name?: string) => createRelation({
      sourceEntityId: child.id, sourceColumnId: child.columns[1].id,
      targetEntityId: target.id, targetColumnId: target.columns[0].id, cardinality: "N:1", source: "manual", name,
    });
    const ddl = generateDDL(schemaWith([parent, child, other], [relation(parent), relation(other)]));
    expect(ddl.match(/ADD CONSTRAINT \S+/g)).toEqual(["ADD CONSTRAINT fk_orders_user_id", "ADD CONSTRAINT fk_orders_user_id_2"]);
  });

  it("keeps ON DELETE, ON UPDATE and the order of a primary key through a round trip", () => {
    const ddl = `CREATE TABLE users (id BIGINT PRIMARY KEY);
      CREATE TABLE orders (id BIGINT, tenant INT, user_id BIGINT, PRIMARY KEY (tenant, id),
        FOREIGN KEY (user_id) REFERENCES users ON DELETE SET DEFAULT ON UPDATE CASCADE);`;
    const postgresql = generateDDL(parseDDL(ddl).schema);
    expect(postgresql).toContain("PRIMARY KEY (tenant, id)");
    expect(postgresql).toContain(`${FOREIGN_KEY} ON DELETE SET DEFAULT ON UPDATE CASCADE;`);
    expect(generateDDL(parseDDL(postgresql).schema)).toBe(postgresql);

    const mysql = generateDDL(parseDDL(ddl).schema, { dialect: "mysql" });
    expect(mysql).toContain("-- ON DELETE SET DEFAULT left out: InnoDB does not support it\n");
    expect(mysql).toContain(`${FOREIGN_KEY} ON UPDATE CASCADE;`);
  });

  it("quotes names with capitals for PostgreSQL unless the import had no quotes", () => {
    const quoted = `CREATE TABLE "Account" ("userId" INT PRIMARY KEY, plain INT);`;
    expect(generateDDL(parseDDL(quoted).schema)).toContain('CREATE TABLE "Account" (\n  "userId" INT NOT NULL PRIMARY KEY,\n  plain INT');
    expect(generateDDL(parseDDL(quoted).schema, { dialect: "mysql" })).toContain("CREATE TABLE Account (\n  userId INT");
    expect(generateDDL(parseDDL(quoted.replaceAll('"', "")).schema)).toContain("CREATE TABLE Account (\n  userId INT");

    // A renamed table is no longer the one that was imported without quotes.
    const renamed = parseDDL("CREATE TABLE Account (id INT);").schema;
    renamed.entities[0].name = "Accounts";
    expect(generateDDL(renamed)).toContain('CREATE TABLE "Accounts" (');
  });

  it("writes a backslash so that PostgreSQL reads it the same with every setting", () => {
    const entity = users();
    entity.comment = "a\\'; DROP TABLE users; --";
    entity.columns.push(createColumn({ name: "path", type: "TEXT", defaultValue: "'C:\\temp'", comment: "C:\\new" }));
    const ddl = generateDDL(schemaWith([entity]));
    expect(ddl).toContain("path TEXT DEFAULT E'C:\\\\temp'");
    expect(ddl).toContain("COMMENT ON TABLE users IS E'a\\\\''; DROP TABLE users; --';");
    const again = parseDDL(ddl);
    expect(again.errors).toEqual([]);
    expect(again.warnings).toEqual([]);
    expect(again.schema.entities[0].comment).toBe(entity.comment);
    expect(again.schema.entities[0].columns[1]).toMatchObject({ defaultValue: "'C:\\temp'", comment: "C:\\new" });
    expect(generateDDL(again.schema)).toBe(ddl);
  });

  it("gives InnoDB an index for a column that needs one", () => {
    const { schema } = parseDDL(`
      CREATE TABLE items (id BIGINT NOT NULL AUTO_INCREMENT, tenant_id BIGINT NOT NULL, code VARCHAR(20), note TEXT, PRIMARY KEY (tenant_id, id));
      CREATE TABLE notes (id INT PRIMARY KEY, item_id BIGINT REFERENCES items (id), code VARCHAR(20) REFERENCES items (code), note TEXT REFERENCES items (note));`);
    const mysql = generateDDL(schema, { dialect: "mysql" });
    expect(mysql).toContain("  note VARCHAR(255),\n  PRIMARY KEY (tenant_id, id),\n  KEY (id),\n  KEY (code),\n  KEY (note)\n);");
    expect(mysql.match(/^ {2}KEY \(/gm)).toHaveLength(3);
    expect(generateDDL(schema)).not.toContain(" KEY (id)");
    const again = parseDDL(mysql).schema.entities[0];
    expect(getPrimaryKeyColumns(again.columns).map((column) => column.name)).toEqual(["tenant_id", "id"]);
  });

  it("leaves out SET NULL for MySQL where the column cannot be NULL", () => {
    const { schema } = parseDDL(`CREATE TABLE p (id INT PRIMARY KEY);
      CREATE TABLE c (id INT PRIMARY KEY, a INT NOT NULL REFERENCES p ON DELETE SET NULL ON UPDATE CASCADE, b INT REFERENCES p ON DELETE SET NULL);`);
    const mysql = generateDDL(schema, { dialect: "mysql" });
    expect(mysql).toContain("-- ON DELETE SET NULL left out: the column cannot be NULL\nALTER TABLE c ADD CONSTRAINT fk_c_a FOREIGN KEY (a) REFERENCES p (id) ON UPDATE CASCADE;");
    expect(mysql).toContain("FOREIGN KEY (b) REFERENCES p (id) ON DELETE SET NULL;");
    expect(generateDDL(schema)).toContain("FOREIGN KEY (a) REFERENCES p (id) ON DELETE SET NULL ON UPDATE CASCADE;");
  });

  it("keeps the names that PostgreSQL gave to things written without quotes", () => {
    const { schema } = parseDDL(`CREATE TABLE Users (Id INT PRIMARY KEY);
      CREATE TABLE Events (EventId INT PRIMARY KEY, Type VARCHAR(10), 고객ID INT, UserId INT,
        CONSTRAINT FK_Events_Users FOREIGN KEY (UserId) REFERENCES Users (Id));`);
    const ddl = generateDDL(schema);
    expect(ddl).toContain('  "type" VARCHAR(10),\n  "고객id" INT,\n  UserId INT');
    expect(ddl).toContain("ALTER TABLE Events ADD CONSTRAINT FK_Events_Users FOREIGN KEY");
    schema.relations[0].name = "FK_Other";
    expect(generateDDL(schema)).toContain('ADD CONSTRAINT "FK_Other"');
    expect(generateDDL(parseDDL('CREATE TABLE t ("Type" INT);').schema)).toContain('"Type" INT');
  });

  it("numbers many constraints on one column in linear time", () => {
    const parent = users();
    const child = createEntity({ name: "c".repeat(1000), columns: [createColumn({ name: "a", type: "INT" })] });
    const relations = Array.from({ length: 5000 }, () => createRelation({
      sourceEntityId: child.id, sourceColumnId: child.columns[0].id,
      targetEntityId: parent.id, targetColumnId: parent.columns[0].id, cardinality: "N:1",
    }));
    const start = performance.now();
    const ddl = generateDDL(schemaWith([parent, child], relations));
    expect(performance.now() - start).toBeLessThan(2000);
    expect(ddl).toContain(`ADD CONSTRAINT fk_${"c".repeat(54)}_5000 FOREIGN KEY`);
  });

  it("writes MySQL's ON UPDATE CURRENT_TIMESTAMP for MySQL only", () => {
    const { schema } = parseDDL(`CREATE TABLE t (
      a DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3), b DATETIME ON UPDATE NOW());`);
    const mysql = generateDDL(schema, { dialect: "mysql" });
    expect(mysql).toContain("a DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),\n  b DATETIME DEFAULT NULL ON UPDATE NOW()\n");
    expect(generateDDL(parseDDL(mysql).schema, { dialect: "mysql" })).toBe(mysql);
    const postgresql = generateDDL(schema);
    expect(postgresql).toContain("a TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP(3),\n  b TIMESTAMP DEFAULT NULL\n");
    expect(postgresql).toContain("-- t.a: ON UPDATE CURRENT_TIMESTAMP left out, PostgreSQL needs a trigger for it\n");
  });

  it("writes arrays as they are for PostgreSQL and as JSON for MySQL", () => {
    const { schema } = parseDDL("CREATE TABLE t (tags text[] DEFAULT '{}', grid int[3][3]);");
    expect(generateDDL(schema)).toContain("tags text[] DEFAULT '{}',\n  grid int[3][3]");
    const omitted: string[] = [];
    const mysql = generateDDL(schema, { dialect: "mysql", onDefaultOmitted: ({ name }) => omitted.push(name) });
    expect(mysql).toContain("tags JSON,\n  grid JSON");
    expect(omitted).toEqual(["tags"]);
  });
});

describe("generateDDL for the other database", () => {
  const convert = (ddl: string, dialect: "postgresql" | "mysql") => {
    const omitted: string[] = [];
    const { schema, errors } = parseDDL(ddl);
    expect(errors).toEqual([]);
    return { sql: generateDDL(schema, { dialect, onDefaultOmitted: ({ name }) => omitted.push(name) }), omitted };
  };

  it("writes a pg_dump file so that MySQL takes it", () => {
    const { sql, omitted } = convert(`
      CREATE TABLE public.users (
        id uuid DEFAULT gen_random_uuid() NOT NULL,
        email character varying NOT NULL,
        role character varying(20) DEFAULT 'user'::character varying NOT NULL,
        status public.user_status DEFAULT 'new'::public.user_status,
        bio text DEFAULT ''::text,
        prefs jsonb DEFAULT '{}'::jsonb NOT NULL,
        ip inet,
        active boolean DEFAULT true NOT NULL,
        birthday date DEFAULT now(),
        created_at timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
        seen_at timestamp with time zone DEFAULT clock_timestamp(),
        valid_from timestamptz(3) DEFAULT '2020-01-01 00:00:00+00'::timestamp with time zone,
        ends_at timestamp with time zone DEFAULT 'infinity'::timestamp with time zone
      );
      CREATE TABLE public.settings (key text NOT NULL, index integer DEFAULT 0 NOT NULL, rank integer, user_key text);
      ALTER TABLE ONLY public.users ADD CONSTRAINT users_pkey PRIMARY KEY (id);
      ALTER TABLE ONLY public.users ADD CONSTRAINT users_email_key UNIQUE (email);
      ALTER TABLE ONLY public.settings ADD CONSTRAINT settings_pkey PRIMARY KEY (key);
      ALTER TABLE ONLY public.settings ADD CONSTRAINT settings_fkey FOREIGN KEY (user_key) REFERENCES public.settings(key);`, "mysql");
    expect(sql).toBe(`CREATE TABLE users (
  id CHAR(36) NOT NULL PRIMARY KEY DEFAULT (UUID()),
  email VARCHAR(255) NOT NULL UNIQUE,
  role character varying(20) NOT NULL DEFAULT 'user',
  status VARCHAR(255) DEFAULT 'new',
  bio text DEFAULT (''),
  prefs JSON NOT NULL DEFAULT ('{}'),
  ip VARCHAR(43),
  active boolean NOT NULL DEFAULT true,
  birthday date DEFAULT (CURRENT_DATE),
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  seen_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  valid_from TIMESTAMP(3) DEFAULT '2020-01-01 00:00:00',
  ends_at TIMESTAMP
);

-- users.email: VARCHAR(255) instead of character varying, because MySQL needs a length

-- users.status: VARCHAR(255) instead of public.user_status, which MySQL does not have

CREATE TABLE settings (
  \`key\` VARCHAR(255) NOT NULL PRIMARY KEY,
  \`index\` integer NOT NULL DEFAULT 0,
  \`rank\` integer,
  user_key VARCHAR(255)
);

-- settings.\`key\`, settings.user_key: VARCHAR(255) instead of text, because MySQL needs a length

ALTER TABLE settings ADD CONSTRAINT settings_fkey FOREIGN KEY (user_key) REFERENCES settings (\`key\`);
`);
    expect(omitted).toEqual(["ends_at"]);
  });

  it("writes a MySQL or MariaDB dump so that PostgreSQL takes it", () => {
    const { sql, omitted } = convert(`
      CREATE TABLE \`users\` (
        \`id\` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
        \`uuid\` char(36) DEFAULT (uuid()),
        \`name\` nvarchar(50) NOT NULL,
        \`active\` tinyint(1) NOT NULL DEFAULT 1,
        \`level\` tinyint(1) DEFAULT 2,
        \`flag\` bit(1) NOT NULL DEFAULT b'0',
        \`flags\` bit(4) DEFAULT b'1',
        \`score\` float(8,2) DEFAULT 0.00,
        \`born\` year(4) DEFAULT NULL,
        \`array\` int(11) DEFAULT NULL,
        \`meta\` json DEFAULT (json_object()),
        \`created_at\` timestamp NOT NULL DEFAULT current_timestamp(),
        \`updated_at\` datetime(6) DEFAULT current_timestamp(6),
        \`deleted_at\` datetime DEFAULT '0000-00-00 00:00:00',
        \`total\` bigint(20) unsigned DEFAULT 0,
        PRIMARY KEY (\`id\`), FULLTEXT KEY \`ft\` (\`name\`)
      ) ENGINE=InnoDB;
      CREATE TABLE \`profiles\` (\`user_id\` bigint(20) unsigned NOT NULL, PRIMARY KEY (\`user_id\`),
        CONSTRAINT \`fk_a\` FOREIGN KEY (\`user_id\`) REFERENCES \`users\` (\`id\`));
      CREATE TABLE \`photos\` (\`profile_id\` bigint(20) unsigned NOT NULL, KEY \`k\` (\`profile_id\`),
        CONSTRAINT \`fk_b\` FOREIGN KEY (\`profile_id\`) REFERENCES \`profiles\` (\`user_id\`));`, "postgresql");
    expect(sql).toBe(`CREATE TABLE users (
  id BIGSERIAL PRIMARY KEY,
  "uuid" char(36) DEFAULT gen_random_uuid(),
  name VARCHAR(50) NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  level BOOLEAN,
  flag bit(1) NOT NULL DEFAULT b'0',
  flags bit(4) DEFAULT b'0001',
  score REAL DEFAULT 0.00,
  born SMALLINT DEFAULT NULL,
  "array" INTEGER DEFAULT NULL,
  meta json DEFAULT '{}',
  created_at timestamp NOT NULL DEFAULT current_timestamp,
  updated_at TIMESTAMP(6) DEFAULT current_timestamp(6),
  deleted_at TIMESTAMP,
  total NUMERIC(20) DEFAULT 0
);

CREATE TABLE profiles (
  user_id BIGINT NOT NULL PRIMARY KEY
);

CREATE TABLE photos (
  profile_id BIGINT NOT NULL
);

ALTER TABLE profiles ADD CONSTRAINT fk_a FOREIGN KEY (user_id) REFERENCES users (id);
ALTER TABLE photos ADD CONSTRAINT fk_b FOREIGN KEY (profile_id) REFERENCES profiles (user_id);
`);
    expect(omitted).toEqual(["level", "deleted_at"]);
  });

  it("gives both ends of a foreign key one integer type in MySQL", () => {
    const ddl = `CREATE TABLE users (id bigserial PRIMARY KEY); CREATE TABLE teams (id serial PRIMARY KEY);
      CREATE TABLE members (user_id integer REFERENCES users, team_id int4 REFERENCES teams,
        owner_id smallint REFERENCES teams, CONSTRAINT also FOREIGN KEY (owner_id) REFERENCES users);`;
    const mysql = convert(ddl, "mysql").sql;
    // owner_id refers to both tables, so all of them need the larger type.
    expect(mysql).toContain("CREATE TABLE teams (\n  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY\n);");
    expect(mysql).toContain("  user_id BIGINT,\n  team_id BIGINT,\n  owner_id BIGINT\n");
    expect(mysql).toContain("-- members.user_id: BIGINT instead of integer, because both ends of a foreign key need one type\n");
    // PostgreSQL compares integers of any size, and one spelling of a type is as good as another.
    expect(convert(ddl, "postgresql").sql).toContain("  user_id integer,\n  team_id int4,\n  owner_id smallint\n");
    expect(convert("CREATE TABLE a (id INT(11) PRIMARY KEY); CREATE TABLE b (a_id INTEGER REFERENCES a);", "mysql").sql).toContain("a_id INTEGER\n");
  });

  it("counts one column per table in MySQL, the primary key first", () => {
    const { sql } = convert("CREATE TABLE t (seq serial, id bigint DEFAULT nextval('t_seq'::regclass) PRIMARY KEY);", "mysql");
    expect(sql).toContain("  seq INTEGER NOT NULL,\n  id bigint NOT NULL AUTO_INCREMENT PRIMARY KEY\n);");
    expect(sql).toContain("-- t.seq: auto-increment left out, MySQL has it for one column of a table\n");
  });

  it("reads serial that was typed as a type in the editor", () => {
    const entity = createEntity({ name: "t", columns: [createColumn({ name: "id", type: "bigserial", isPrimaryKey: true, nullable: false })] });
    expect(generateDDL(schemaWith([entity]))).toContain("id BIGSERIAL PRIMARY KEY");
    expect(generateDDL(schemaWith([entity]), { dialect: "mysql" })).toContain("id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY");
  });

  it("numbers a constraint name that several tables use, for MySQL only", () => {
    const ddl = `CREATE TABLE p (id INT PRIMARY KEY);
      CREATE TABLE a (p_id INT, CONSTRAINT fk_p FOREIGN KEY (p_id) REFERENCES p (id));
      CREATE TABLE b (p_id INT, CONSTRAINT FK_P FOREIGN KEY (p_id) REFERENCES p (id));`;
    expect(convert(ddl, "mysql").sql).toMatch(/CONSTRAINT fk_p FOREIGN[^]*CONSTRAINT FK_P_2 FOREIGN/);
    expect(convert(ddl, "postgresql").sql).toMatch(/CONSTRAINT fk_p FOREIGN[^]*CONSTRAINT FK_P FOREIGN/);
  });

  it("keeps generated constraint names short enough for both databases", () => {
    const table = "주문".repeat(12);
    const { sql } = convert(`CREATE TABLE p (id INT PRIMARY KEY);
      CREATE TABLE ${table} (first_parent INT REFERENCES p, second_parent INT REFERENCES p);`, "mysql");
    const names = [...sql.matchAll(/ADD CONSTRAINT `(.+?)` FOREIGN/g)].map((match) => match[1]);
    expect(names).toHaveLength(2);
    expect(new Set(names).size).toBe(2);
    for (const name of names) expect(new TextEncoder().encode(name).length).toBeLessThanOrEqual(63);
  });

  it("quotes the words that only one of the databases reserves", () => {
    const ddl = "CREATE TABLE t (rank INT, usage INT, \"analyse\" INT, \"collation\" INT, name INT);";
    expect(convert(ddl, "mysql").sql).toContain("  `rank` INT,\n  `usage` INT,\n  analyse INT,\n  collation INT,\n  name INT\n");
    expect(convert(ddl, "postgresql").sql).toContain('  rank INT,\n  usage INT,\n  "analyse" INT,\n  "collation" INT,\n  name INT\n');
  });

  it("leaves out default values that MySQL has no counterpart for", () => {
    const { sql, omitted } = convert(`CREATE TABLE t (
      a double precision DEFAULT 'NaN'::double precision, b timestamptz DEFAULT '1970-01-01 00:00:00+00', c timestamp DEFAULT '1970-01-01 00:00:01',
      d timestamptz DEFAULT '2020-01-01 09:00:00+09', e integer[] DEFAULT ARRAY[]::integer[], f timestamp without time zone DEFAULT '1970-01-01 00:00:00');`, "mysql");
    expect(omitted).toEqual(["a", "b", "d", "e"]);
    expect(sql).toContain("c timestamp DEFAULT '1970-01-01 00:00:01'");
    expect(sql).toContain("f DATETIME DEFAULT '1970-01-01 00:00:00'");
  });

  it("does not change types for relations that were only guessed", () => {
    const ddl = `CREATE TABLE users (user_id int(11) NOT NULL AUTO_INCREMENT, PRIMARY KEY (user_id));
      CREATE TABLE logs (log_id int NOT NULL, user_id bigint(20) unsigned DEFAULT NULL, PRIMARY KEY (log_id));
      CREATE TABLE adjust (id int NOT NULL, user_id int(11) NOT NULL DEFAULT -1, PRIMARY KEY (id));
      CREATE TABLE events (id int NOT NULL, user_id text, PRIMARY KEY (id));`;
    const leftOut = (table: string) =>
      `-- Inferred FK (based on matching column name) left out: ${table}.user_id and users.user_id`;

    const mysql = convert(ddl, "mysql").sql;
    expect(mysql).toContain("  user_id int(11) NOT NULL AUTO_INCREMENT PRIMARY KEY\n");
    expect(mysql).toContain("  user_id bigint(20) unsigned DEFAULT NULL\n");
    expect(mysql).toContain("  user_id int(11) NOT NULL DEFAULT -1\n");
    expect(mysql).toContain("  user_id text\n");
    expect(mysql).toContain(leftOut("logs"));
    expect(mysql).toContain(leftOut("adjust"));
    expect(mysql).toContain(leftOut("events"));
    expect(mysql).not.toContain("ALTER TABLE");

    const postgres = convert(ddl, "postgresql").sql;
    expect(postgres).toContain("  user_id NUMERIC(20) DEFAULT NULL\n");
    expect(postgres).toContain(leftOut("logs"));
    expect(postgres).toContain(leftOut("adjust"));
    expect(postgres).toContain(leftOut("events"));
    expect(postgres).not.toContain("ALTER TABLE");
  });

  it.each(["postgresql", "mysql"] as const)("reads a relation that was only guessed as a guess again (%s)", (dialect) => {
    const { sql, omitted } = convert(`CREATE TABLE users (user_id int PRIMARY KEY);
      CREATE TABLE orders (id int PRIMARY KEY, user_id int, total int DEFAULT abs(1));`, dialect);
    expect(sql).not.toContain("ADD CONSTRAINT");
    expect(sql.match(/^--.*/gm)).toEqual(["-- Inferred FK (based on matching column name) left out: orders.user_id and users.user_id"]);
    expect(omitted).toEqual(["total"]);
    expect(parseDDL(sql).schema.relations.map(({ source }) => source)).toEqual(["inferred"]);
  });

  it("keeps the decimals of a NUMERIC column that is connected to an auto-increment column", () => {
    const ddl = `CREATE TABLE a (a_no numeric(30,5) PRIMARY KEY); CREATE TABLE b (b_no bigserial PRIMARY KEY REFERENCES a (a_no));
      CREATE TABLE c (id int PRIMARY KEY, x numeric(30,5) REFERENCES a (a_no));`;
    const { sql } = convert(ddl, "postgresql");
    expect(sql).toContain("a_no numeric(30,5) NOT NULL PRIMARY KEY");
    expect(sql).toContain("b_no BIGSERIAL PRIMARY KEY");
    expect(sql).toContain("x numeric(30,5)");
  });

  it("keeps a TEXT column with a UNIQUE key as long as it is", () => {
    const { sql } = convert(`CREATE TABLE pages (id int PRIMARY KEY, url text NOT NULL, body longtext, tag tinytext, raw blob,
      UNIQUE KEY url (url) USING HASH, UNIQUE KEY b (body(191)), UNIQUE KEY t (tag(20)), UNIQUE KEY r (raw(20)));`, "mysql");
    expect(sql).toBe(`CREATE TABLE pages (
  id int NOT NULL PRIMARY KEY,
  url text NOT NULL,
  body longtext,
  tag tinytext,
  raw blob,
  UNIQUE KEY (url(768)),
  UNIQUE KEY (body(768)),
  UNIQUE KEY (tag(63)),
  UNIQUE KEY (raw(768))
);

`);
    expect(parseDDL(sql).schema.entities[0].columns.map(({ isUnique }) => isUnique)).toEqual([false, true, true, true, true]);
  });

  it("does not take a TINYINT(1) that numbers rows for a boolean", () => {
    const { sql } = convert(`CREATE TABLE kinds (id tinyint(1) NOT NULL AUTO_INCREMENT PRIMARY KEY, active tinyint(1));
      CREATE TABLE things (kind_id tinyint(1) DEFAULT 1, FOREIGN KEY (kind_id) REFERENCES kinds (id));`, "postgresql");
    expect(sql).toContain("id SMALLSERIAL PRIMARY KEY,\n  active BOOLEAN\n");
    expect(sql).toContain("kind_id SMALLINT DEFAULT 1\n");
  });

  it("keeps what MySQL takes in an export for MySQL", () => {
    const { sql, omitted } = convert(`CREATE TABLE t (id double NOT NULL AUTO_INCREMENT PRIMARY KEY, a double precision(10,2),
      b time(3) DEFAULT (current_timestamp(3)), c varchar(30) DEFAULT (now(6)), d decimal(20,3) DEFAULT (current_timestamp(3)));`, "mysql");
    expect(omitted).toEqual([]);
    expect(sql).toBe(`CREATE TABLE t (
  id double NOT NULL AUTO_INCREMENT PRIMARY KEY,
  a DOUBLE(10,2),
  b time(3) DEFAULT (current_timestamp(3)),
  c varchar(30) DEFAULT (now(6)),
  d decimal(20,3) DEFAULT (current_timestamp(3))
);

`);
  });

  it("numbers names that differ only at the end in linear time", () => {
    const users = createEntity({ name: "users", columns: [createColumn({ name: "id", type: "BIGINT", isPrimaryKey: true, nullable: false })] });
    const tables = Array.from({ length: 2_000 }, (_, i) =>
      createEntity({
        name: `${"t".repeat(56)}${String(i).padStart(4, "0")}`,
        columns: Array.from({ length: 5 }, (_, j) => createColumn({ name: `c${j}`, type: "BIGINT" })),
      }),
    );
    const schema = schemaWith([users, ...tables]);
    schema.relations = tables.flatMap((table) => table.columns.map((column) => createRelation({
      sourceEntityId: table.id, sourceColumnId: column.id, targetEntityId: users.id, targetColumnId: users.columns[0].id, cardinality: "N:1", source: "manual",
    })));
    const started = performance.now();
    const ddl = generateDDL(schema, { dialect: "mysql" });
    expect(performance.now() - started).toBeLessThan(2_000);
    const names = [...ddl.matchAll(/ADD CONSTRAINT (\S+) FOREIGN/g)].map((match) => match[1]);
    expect(new Set(names).size).toBe(10_000);
    expect(Math.max(...names.map((name) => name.length))).toBeLessThanOrEqual(63);
  });

  it("does not repeat a type in a comment that it could not check", () => {
    for (const type of ["TIMESTAMP$\rDROP TABLE users", "text\nDROP TABLE users;", "x'; DROP TABLE users; --", "ENUM('a'\n); DROP TABLE users;"]) {
      const entity = createEntity({ name: "t", columns: [createColumn({ name: "id", type, isPrimaryKey: true, nullable: false })] });
      const ddl = generateDDL(schemaWith([entity]), { dialect: "mysql" });
      expect(ddl).toBe("CREATE TABLE t (\n  id VARCHAR(255) NOT NULL PRIMARY KEY\n);\n\n-- t.id: VARCHAR(255) instead of TEXT, because MySQL needs a length\n\n");
    }
  });
});
