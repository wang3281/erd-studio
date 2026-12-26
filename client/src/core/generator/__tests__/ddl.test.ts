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

  it("postgresql: 비정수형 auto-increment는 GENERATED BY DEFAULT AS IDENTITY로 방출한다", () => {
    const entity = createEntity({
      name: "t",
      columns: [createColumn({ name: "id", type: "NUMERIC(10)", nullable: false, isAutoIncrement: true })],
    });

    const ddl = generateDDL(schemaWith([entity]), { dialect: "postgresql" });

    expect(ddl).toContain("id NUMERIC(10) NOT NULL GENERATED BY DEFAULT AS IDENTITY");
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
    expect(mysqlDdl).toContain("custom public.order_status");
    expect(mysqlDdl).toContain("ts TIMESTAMP(6)");
    expect(mysqlDdl).toContain("tm TIME(3)");
    expect(mysqlDdl).toContain("geom GEOMETRY(Point, 4326)");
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
    expect(pgDdl).toContain("trailing TEXT DEFAULT E'a\\\\'");
    expect(pgDdl).toContain("mysql_escaped TEXT DEFAULT 'it''s'");

    const mysqlDdl = generateDDL(schemaWith([entity]), { dialect: "mysql" });
    expect(mysqlDdl).toContain("trailing TEXT DEFAULT 'a\\\\'");
    expect(mysqlDdl).toContain("mysql_escaped TEXT DEFAULT 'it''s'");
  });

  it("preserves valid SQL defaultValue expressions across dialects", () => {
    const validDefaults = [
      "0",
      "-1",
      "10.00",
      "TRUE",
      "FALSE",
      "NULL",
      "''",
      "'It''s ok'",
      "'a'::text",
      "'{}'::jsonb",
      "ARRAY[]::TEXT[]",
      "CURRENT_TIMESTAMP",
      "CURRENT_TIMESTAMP(6)",
      "CURRENT_DATE",
      "CURRENT_TIME",
      "LOCALTIME",
      "LOCALTIMESTAMP",
      "NOW()",
      "UUID()",
      "GEN_RANDOM_UUID()",
      "(1+2)",
      "(UUID())",
      "nextval('users_id_seq'::regclass)",
      "b'1'",
    ];

    for (const dialect of DIALECTS) {
      for (const expr of validDefaults) {
        const entity = createEntity({
          name: "defaults_ok",
          columns: [createColumn({ name: "c", type: "TEXT", defaultValue: expr })],
        });
        const ddl = generateDDL(schemaWith([entity]), { dialect });
        expect(ddl).toContain(`DEFAULT ${expr}`);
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
    for (const dialect of DIALECTS) {
      for (const expr of validCastDefaults) {
        const entity = createEntity({
          name: "items",
          columns: [createColumn({ name: "val", type: "TEXT", defaultValue: expr })],
        });
        const ddl = generateDDL(schemaWith([entity]), { dialect });
        expect(ddl).toContain(`DEFAULT ${expr}`);
      }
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

    // Standard PostgreSQL casts remain unchanged in both PostgreSQL and MySQL
    for (const dialect of DIALECTS) {
      for (const expr of ["'a'::text", "'{}'::jsonb", "ARRAY[]::TEXT[]", "'a'::public.role"]) {
        const e = createEntity({
          name: "pg_casts_keep",
          columns: [createColumn({ name: "val", type: "TEXT", defaultValue: expr })],
        });
        expect(generateDDL(schemaWith([e]), { dialect })).toContain(`DEFAULT ${expr}`);
      }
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
    expect(ddls[0]).toContain("casted TEXT DEFAULT 'a\\\\'::text");
    expect(ddls[0]).toContain("quote_bs TEXT DEFAULT 'a\\\\''b'");
    expect(ddls[0]).toContain("my_quote TEXT DEFAULT 'it''s'");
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
    expect(mysql).toContain("  PRIMARY KEY (tenant_id, id),\n  KEY (id),\n  KEY (code)\n);");
    expect(mysql.match(/^ {2}KEY \(/gm)).toHaveLength(2);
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
    expect(ddl).toContain("_a_5000 FOREIGN KEY");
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
