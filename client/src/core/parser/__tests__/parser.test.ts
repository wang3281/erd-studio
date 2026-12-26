import { describe, it, expect } from "vitest";
import { parseDDL } from "../index";
import { tokenize } from "../tokenizer";
import { isRecoveryStatementStartAt } from "../tokenReaders";
import { generateDDL } from "../../generator/ddl";
import { createColumn, createEntity, createSchema } from "../../model/factory";
import { canApplyDDLImport } from "../../../components/ddlImportState";

describe("parseDDL", () => {
  it("단순 CREATE TABLE", () => {
    const ddl = `
      CREATE TABLE users (
        id INT NOT NULL,
        name VARCHAR(255),
        email VARCHAR(100) DEFAULT 'none'
      );
    `;
    const result = parseDDL(ddl);
    expect(result.errors).toHaveLength(0);
    expect(result.schema.entities).toHaveLength(1);

    const users = result.schema.entities[0];
    expect(users.name).toBe("users");
    expect(users.columns).toHaveLength(3);
    expect(users.columns[0].name).toBe("id");
    expect(users.columns[0].type).toBe("INT");
    expect(users.columns[0].nullable).toBe(false);
    expect(users.columns[1].name).toBe("name");
    expect(users.columns[1].nullable).toBe(true);
    expect(users.columns[2].defaultValue).toBe("'none'");
  });

  it("PRIMARY KEY 인라인", () => {
    const ddl = `CREATE TABLE t (id INT PRIMARY KEY, name TEXT);`;
    const result = parseDDL(ddl);
    expect(result.schema.entities[0].columns[0].isPrimaryKey).toBe(true);
  });

  it("PRIMARY KEY 테이블 레벨", () => {
    const ddl = `CREATE TABLE t (id INT, name TEXT, PRIMARY KEY (id));`;
    const result = parseDDL(ddl);
    expect(result.schema.entities[0].columns[0].isPrimaryKey).toBe(true);
  });

  it("인라인 UNIQUE를 컬럼에 매핑한다", () => {
    const ddl = `CREATE TABLE users (email VARCHAR(255) UNIQUE, name TEXT);`;
    const result = parseDDL(ddl);

    expect(result.errors).toHaveLength(0);
    expect(result.warnings.some((warning) => warning.message.includes("UNIQUE constraint ignored"))).toBe(false);
    expect(result.schema.entities[0].columns[0].isUnique).toBe(true);
    expect(result.schema.entities[0].columns[1].isUnique).toBe(false);
  });

  it("표현할 수 없는 복합 UNIQUE를 개별 컬럼 UNIQUE로 왜곡하지 않는다", () => {
    const ddl = `CREATE TABLE users (email VARCHAR(255), phone VARCHAR(20), UNIQUE (email, phone));`;
    const result = parseDDL(ddl);

    expect(result.errors).toHaveLength(0);
    expect(result.schema.entities[0].columns[0].isUnique).toBe(false);
    expect(result.schema.entities[0].columns[1].isUnique).toBe(false);
    expect(result.warnings.some((warning) => warning.message.includes("Composite UNIQUE"))).toBe(true);
  });

  it("CREATE UNIQUE INDEX를 컬럼에 매핑하고 일반 INDEX는 무시한다", () => {
    const ddl = `
      CREATE TABLE public.users (email VARCHAR(255), phone VARCHAR(20));
      CREATE UNIQUE INDEX ux_users_email ON public.users (email);
      CREATE INDEX ix_users_phone ON public.users (phone);
    `;
    const result = parseDDL(ddl);
    const [email, phone] = result.schema.entities[0].columns;

    expect(result.errors).toHaveLength(0);
    expect(email.isUnique).toBe(true);
    expect(phone.isUnique).toBe(false);
  });

  it("복합 UNIQUE INDEX를 개별 컬럼 UNIQUE로 왜곡하지 않는다", () => {
    const result = parseDDL(`
      CREATE TABLE users (email VARCHAR(255), phone VARCHAR(20));
      CREATE UNIQUE INDEX ux_users_email_phone ON users (email, phone);
    `);

    expect(result.schema.entities[0].columns.every((column) => !column.isUnique)).toBe(true);
    expect(result.warnings.some((warning) => warning.message.includes("Composite UNIQUE"))).toBe(true);
  });

  it("partial UNIQUE INDEX를 전역 컬럼 UNIQUE로 왜곡하지 않는다", () => {
    const result = parseDDL(`
      CREATE TABLE users (email VARCHAR(255), deleted_at TIMESTAMP);
      CREATE UNIQUE INDEX ux_active_email ON users (email) WHERE deleted_at IS NULL;
    `);

    expect(result.schema.entities[0].columns[0].isUnique).toBe(false);
    expect(result.warnings.some((warning) => warning.message.includes("Unsupported UNIQUE INDEX"))).toBe(true);
  });

  it("FOREIGN KEY 테이블 레벨", () => {
    const ddl = `
      CREATE TABLE users (id INT PRIMARY KEY);
      CREATE TABLE orders (
        id INT PRIMARY KEY,
        user_id INT,
        FOREIGN KEY (user_id) REFERENCES users(id)
      );
    `;
    const result = parseDDL(ddl);
    expect(result.schema.relations).toHaveLength(1);
    const rel = result.schema.relations[0];
    expect(rel.cardinality).toBe("N:1");
    expect(rel.source).toBe("ddl");
  });

  it("인라인 REFERENCES", () => {
    const ddl = `
      CREATE TABLE users (id INT PRIMARY KEY);
      CREATE TABLE orders (
        id INT PRIMARY KEY,
        user_id INT REFERENCES users(id)
      );
    `;
    const result = parseDDL(ddl);
    expect(result.schema.relations).toHaveLength(1);
  });

  it("인라인 REFERENCES 뒤의 ON DELETE/UPDATE 액션이 컬럼 수정자를 오염시키지 않는다", () => {
    const result = parseDDL(`CREATE TABLE t (
      col INT NOT NULL REFERENCES u(id) ON DELETE SET NULL,
      status_id INT NOT NULL DEFAULT 1 REFERENCES s(id) ON UPDATE CASCADE ON DELETE SET DEFAULT
    );`);
    const [col, status] = result.schema.entities[0].columns;
    // "SET NULL"의 NULL이 nullable을 되돌리면 안 된다.
    expect(col.nullable).toBe(false);
    expect(col.isForeignKey).toBe(true);
    // "SET DEFAULT"의 DEFAULT가 기존 default 값을 지우면 안 된다.
    expect(status.defaultValue).toBe("1");
    expect(status.nullable).toBe(false);
  });

  it("REFERENCES 뒤의 bare DEFAULT/NOT NULL 수정자는 (ON 없이) 그대로 유지된다", () => {
    const result = parseDDL(`CREATE TABLE t (
      a INT REFERENCES u(id) DEFAULT 5,
      b INT REFERENCES u(id) NOT NULL
    );`);
    const [a, b] = result.schema.entities[0].columns;
    expect(a.defaultValue).toBe("5");
    expect(b.nullable).toBe(false);
  });

  it("FK 액션 절 뒤에 오는 DEFAULT/NOT NULL 수정자를 보존한다", () => {
    const result = parseDDL(`CREATE TABLE t (
      a INT REFERENCES u(id) ON DELETE CASCADE DEFAULT 5,
      b INT REFERENCES u(id) ON UPDATE RESTRICT NOT NULL,
      c INT REFERENCES u(id) ON DELETE NO ACTION ON UPDATE SET NULL DEFAULT 7
    );`);
    expect(result.errors).toHaveLength(0);
    const [a, b, c] = result.schema.entities[0].columns;
    // 액션 절은 구조적으로만 소비되고, 그 뒤의 컬럼 수정자는 살아남아야 한다.
    expect(a.defaultValue).toBe("5");
    expect(a.isForeignKey).toBe(true);
    expect(b.nullable).toBe(false);
    expect(c.defaultValue).toBe("7");
  });

  it("MATCH 절이 낀 FK 액션도 구조적으로 소비된다", () => {
    const result = parseDDL(`CREATE TABLE t (
      a INT NOT NULL REFERENCES u(id) MATCH FULL ON DELETE SET NULL,
      b INT REFERENCES u(id) MATCH SIMPLE ON UPDATE CASCADE DEFAULT 3
    );`);
    const [a, b] = result.schema.entities[0].columns;
    // MATCH를 남겨두면 액션의 꼬리 NULL이 nullability를 오염시킨다.
    expect(a.nullable).toBe(false);
    expect(a.isForeignKey).toBe(true);
    expect(b.defaultValue).toBe("3");
  });

  it("테이블 레벨 FK의 MATCH 절이 유령 컬럼을 만들지 않는다", () => {
    const result = parseDDL(`CREATE TABLE u (id INT PRIMARY KEY);
    CREATE TABLE t (
      a INT,
      FOREIGN KEY (a) REFERENCES u(id) MATCH FULL ON DELETE CASCADE
    );`);
    const table = result.schema.entities.find((e) => e.name === "t")!;
    expect(table.columns.map((c) => c.name)).toEqual(["a"]);
    expect(result.schema.relations).toHaveLength(1);
  });

  it("ALTER TABLE FK", () => {
    const ddl = `
      CREATE TABLE public.users (id INT PRIMARY KEY);
      CREATE TABLE public.orders (id INT PRIMARY KEY, user_id INT);
      ALTER TABLE public.orders ADD CONSTRAINT fk_user FOREIGN KEY (user_id) REFERENCES public.users(id);
    `;
    const result = parseDDL(ddl);
    expect(result.schema.relations).toHaveLength(1);
    expect(result.schema.relations[0].name).toBe("fk_user");
  });

  it("ALTER TABLE ADD COLUMN on an existing CREATE adds the column", () => {
    const result = parseDDL(`
      CREATE TABLE users (id INT PRIMARY KEY);
      ALTER TABLE users ADD COLUMN email VARCHAR(255) NOT NULL UNIQUE;
    `);

    const users = result.schema.entities[0];
    expect(result.errors).toHaveLength(0);
    expect(result.alters).toHaveLength(0);
    expect(users.columns.map((column) => column.name)).toEqual(["id", "email"]);
    expect(users.columns[1].type).toBe("VARCHAR(255)");
    expect(users.columns[1].nullable).toBe(false);
    expect(users.columns[1].isUnique).toBe(true);
  });

  it("ALTER TABLE column directives without CREATE are returned as alters", () => {
    const result = parseDDL(`
      ALTER TABLE users ADD COLUMN nickname VARCHAR(50);
      ALTER TABLE users DROP COLUMN old_name;
      ALTER TABLE users MODIFY COLUMN email TEXT NOT NULL;
      ALTER TABLE users CHANGE COLUMN nickname display_name VARCHAR(80);
    `);

    expect(result.schema.entities).toHaveLength(0);
    expect(result.alters.map((alter) => alter.kind)).toEqual([
      "addColumn",
      "dropColumn",
      "modifyColumn",
      "renameColumn",
    ]);
  });

  it("ALTER TABLE ADD CONSTRAINT UNIQUE marks the column instead of adding one", () => {
    const result = parseDDL(`
      CREATE TABLE users (id INT, email TEXT);
      ALTER TABLE users ADD CONSTRAINT uq_users_email UNIQUE (email);
    `);

    expect(result.schema.entities[0].columns.map((column) => [column.name, column.isUnique ?? false])).toEqual([
      ["id", false],
      ["email", true],
    ]);
    expect(result.warnings).toHaveLength(0);
  });

  it("여러 테이블", () => {
    const ddl = `
      CREATE TABLE a (id INT);
      CREATE TABLE b (id INT);
      CREATE TABLE c (id INT);
    `;
    const result = parseDDL(ddl);
    expect(result.schema.entities).toHaveLength(3);
  });

  it("미종료 문자열 리터럴은 오류로 표시하고 다음 문장을 계속 파싱한다", () => {
    const result = parseDDL(`
      CREATE TABLE broken (note TEXT DEFAULT 'oops
      CREATE TABLE survived (id INT);
    `);

    expect(result.errors.some((error) => error.message.includes("Unterminated string literal"))).toBe(true);
    expect(result.schema.entities.some((entity) => entity.name === "survived")).toBe(true);
  });

  it("DEFAULT 함수·캐스트·음수 표현식을 한 단위로 보존한다", () => {
    const result = parseDDL(`
      CREATE TABLE defaults (
        created_at TIMESTAMP DEFAULT now() NOT NULL,
        delta INT DEFAULT -1,
        label TEXT DEFAULT 'a'::text,
        wrapped INT DEFAULT (1 + 2)
      );
    `);

    const columns = result.schema.entities[0].columns;
    expect(columns[0].defaultValue).toBe("now()");
    expect(columns[0].nullable).toBe(false);
    expect(columns[1].defaultValue).toBe("-1");
    expect(columns[2].defaultValue).toBe("'a'::text");
    expect(columns[3].defaultValue).toBe("(1+2)");
  });

  it("DEFAULT에 MySQL의 ON UPDATE CURRENT_TIMESTAMP를 함께 보관한다", () => {
    const result = parseDDL(
      `CREATE TABLE t (updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP, id INT);`,
    );
    expect(result.errors).toHaveLength(0);
    const columns = result.schema.entities[0].columns;
    expect(columns[0].defaultValue).toBe("CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP");
    expect(columns.map((c) => c.name)).toEqual(["updated_at", "id"]);
  });

  it("이스케이프된 작은따옴표를 DEFAULT 문자열 안에 보존한다", () => {
    const result = parseDDL(`CREATE TABLE quotes (label TEXT DEFAULT 'It''s ok');`);
    expect(result.errors).toHaveLength(0);
    expect(result.schema.entities[0].columns[0].defaultValue).toBe("'It''s ok'");
  });

  it("대소문자 무관", () => {
    const ddl = `create table Users (Id int primary key);`;
    const result = parseDDL(ddl);
    expect(result.schema.entities[0].name).toBe("Users");
    expect(result.schema.entities[0].columns[0].isPrimaryKey).toBe(true);
  });

  it("비인용 Unicode 테이블·컬럼 식별자를 파싱한다", () => {
    const result = parseDDL("CREATE TABLE 사용자 (아이디 INT, 이름 TEXT);");

    expect(result.errors).toHaveLength(0);
    expect(result.schema.entities[0].name).toBe("사용자");
    expect(result.schema.entities[0].columns.map((column) => column.name)).toEqual(["아이디", "이름"]);
  });

  it("부분 성공 - 알 수 없는 구문은 건너뜀", () => {
    const ddl = `
      CREATE TABLE users (id INT);
      GRANT SELECT ON users TO public;
      CREATE TABLE orders (id INT);
    `;
    const result = parseDDL(ddl);
    expect(result.schema.entities).toHaveLength(2);
    expect(result.warnings.length).toBeGreaterThan(0);
  });

  it("schema-qualified CREATE TABLE imports the table name without silently dropping it", () => {
    const result = parseDDL(`CREATE TABLE public.users (id INT PRIMARY KEY);`);

    expect(result.errors).toHaveLength(0);
    expect(result.schema.entities.map((entity) => entity.name)).toEqual(["users"]);
  });

  it("keeps unresolved FK descriptors without returning dangling relation ids", () => {
    const result = parseDDL(`
      CREATE TABLE users (id INT PRIMARY KEY);
      CREATE TABLE orders (
        user_id INT,
        FOREIGN KEY (user_id) REFERENCES users(missing)
      );
      CREATE TABLE audits (
        actor_id INT,
        FOREIGN KEY (actor_id) REFERENCES missing_users(id)
      );
    `);

    expect(result.schema.relations).toHaveLength(0);
    expect(result.foreignKeys).toHaveLength(2);
    expect(result.foreignKeys.map((foreignKey) => foreignKey.targetTable)).toEqual([
      "users",
      "missing_users",
    ]);
    expect(result.foreignKeys.every((foreignKey) => foreignKey.line > 1)).toBe(true);
  });

  it("ALTER TABLE FK without a matching CREATE is retained for Smart Merge", () => {
    const result = parseDDL(`ALTER TABLE orders ADD CONSTRAINT fk_user FOREIGN KEY (user_id) REFERENCES users(id);`);

    expect(result.schema.relations).toHaveLength(0);
    expect(result.foreignKeys).toEqual([
      {
        sourceTable: "orders",
        sourceColumn: "user_id",
        targetTable: "users",
        targetColumn: "id",
        cardinality: "N:1",
        name: "fk_user",
        line: 1,
      },
    ]);
  });

  it("composite foreign keys are skipped with a warning instead of partially parsed", () => {
    const result = parseDDL(`
      CREATE TABLE users (id INT, org_id INT);
      CREATE TABLE orders (
        user_id INT,
        org_id INT,
        CONSTRAINT fk_user FOREIGN KEY (user_id, org_id) REFERENCES users(id, org_id)
      );
    `);

    const orders = result.schema.entities.find((entity) => entity.name === "orders");
    expect(result.schema.relations).toHaveLength(0);
    expect(orders?.columns.map((column) => column.name)).toEqual(["user_id", "org_id"]);
    expect(result.warnings.some((warning) => warning.message.includes("Composite FOREIGN KEY"))).toBe(true);
  });

  it("schema-qualified COMMENT ON TABLE and bracket identifiers are parsed", () => {
    const result = parseDDL(`
      CREATE TABLE [User] ([id] INT PRIMARY KEY);
      CREATE TABLE public.users (id INT);
      COMMENT ON TABLE public.users IS 'it''s ok';
    `);

    expect(result.errors).toHaveLength(0);
    expect(result.schema.entities.map((entity) => entity.name)).toEqual(["User", "users"]);
    expect(result.schema.entities[0].columns[0].name).toBe("id");
    expect(result.schema.entities[1].comment).toBe("it's ok");
  });

  it("generator-escaped double quotes in identifiers round-trip without dropping the table", () => {
    const schema = createSchema({ name: "quoted-identifiers" });
    schema.entities = [
      createEntity({
        name: 'order"items',
        columns: [createColumn({ name: 'col"name', type: "TEXT" })],
      }),
    ];

    const result = parseDDL(generateDDL(schema));

    expect(result.errors).toHaveLength(0);
    expect(result.schema.entities).toHaveLength(1);
    expect(result.schema.entities[0].name).toBe('order"items');
    expect(result.schema.entities[0].columns[0].name).toBe('col"name');
  });

  it("generator UNIQUE constraints round-trip without being dropped", () => {
    const schema = createSchema({ name: "unique-column" });
    schema.entities = [
      createEntity({
        name: "users",
        columns: [createColumn({ name: "email", type: "VARCHAR(255)", isUnique: true })],
      }),
    ];

    const ddl = generateDDL(schema);
    const result = parseDDL(ddl);

    expect(ddl).toContain("email VARCHAR(255) UNIQUE");
    expect(result.schema.entities[0].columns[0].isUnique).toBe(true);
  });

  it("SQL Server bracket identifiers unescape doubled closing brackets", () => {
    const result = parseDDL("CREATE TABLE [order]]items] ([col]]name] INT);");

    expect(result.errors).toHaveLength(0);
    expect(result.schema.entities).toHaveLength(1);
    expect(result.schema.entities[0].name).toBe("order]items");
    expect(result.schema.entities[0].columns[0].name).toBe("col]name");
  });

  it("미종료 quoted identifier를 오류로 보고한다", () => {
    const result = parseDDL('CREATE TABLE "unterminated (id INT);');

    expect(result.schema.entities).toHaveLength(0);
    expect(result.errors.some((error) => error.message.includes("Unterminated quoted identifier"))).toBe(true);
  });

  it("schema-qualified COMMENT ON COLUMN is parsed", () => {
    const result = parseDDL(`
      CREATE TABLE public.users (id INT);
      COMMENT ON COLUMN public.users.id IS 'schema col';
    `);

    const users = result.schema.entities.find((entity) => entity.name === "users");
    expect(users?.columns[0].comment).toBe("schema col");
  });

  it("FOREIGN KEY SET DEFAULT action is skipped instead of parsed as a column", () => {
    const result = parseDDL(`
      CREATE TABLE users (id INT PRIMARY KEY);
      CREATE TABLE orders (
        user_id INT,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET DEFAULT
      );
    `);

    const orders = result.schema.entities.find((entity) => entity.name === "orders");
    expect(result.schema.relations).toHaveLength(1);
    expect(orders?.columns.map((column) => column.name)).toEqual(["user_id"]);
  });

  it("resolves FOREIGN KEY source columns case-insensitively and drops missing sources", () => {
    const result = parseDDL(`
      CREATE TABLE users (id INT PRIMARY KEY);
      CREATE TABLE orders (
        user_id INT,
        FOREIGN KEY (USER_ID) REFERENCES users(id),
        FOREIGN KEY (missing_id) REFERENCES users(id)
      );
    `);

    const orders = result.schema.entities.find((entity) => entity.name === "orders")!;
    expect(result.schema.relations).toHaveLength(1);
    expect(result.schema.relations[0].sourceColumnId).toBe(orders.columns[0].id);
    const warning = result.warnings.find((item) => item.message.includes("missing source column"));
    expect(warning).toMatchObject({ line: 6, snippet: "missing_id" });
  });

  it("resolves visually identical NFC and NFD foreign-key names", () => {
    const result = parseDDL(`
      CREATE TABLE users (id INT PRIMARY KEY);
      CREATE TABLE café_orders (user_id INT);
      ALTER TABLE café_orders ADD FOREIGN KEY (user_id) REFERENCES users(id);
    `);

    expect(result.schema.relations).toHaveLength(1);
  });

  it("preserves inline REFERENCES from ALTER TABLE ADD COLUMN", () => {
    const result = parseDDL(`
      CREATE TABLE users (id INT PRIMARY KEY);
      CREATE TABLE orders (id INT PRIMARY KEY);
      ALTER TABLE orders ADD COLUMN user_id INT REFERENCES users(id);
    `);

    const orders = result.schema.entities.find((entity) => entity.name === "orders")!;
    const userId = orders.columns.find((column) => column.name === "user_id");
    expect(userId?.isForeignKey).toBe(true);
    expect(result.schema.relations).toHaveLength(1);
    expect(result.schema.relations[0].sourceColumnId).toBe(userId?.id);
  });

  it("preserves supported multi-word SQL types", () => {
    const result = parseDDL(`
      CREATE TABLE metrics (
        ratio DOUBLE PRECISION,
        happened_at TIMESTAMP WITH TIME ZONE,
        label CHARACTER VARYING(120),
        count INT UNSIGNED
      );
    `);

    expect(result.schema.entities[0].columns.map((column) => column.type)).toEqual([
      "DOUBLE PRECISION",
      "TIMESTAMP WITH TIME ZONE",
      "CHARACTER VARYING(120)",
      "INT UNSIGNED",
    ]);
  });

  it("applies every comma-separated ALTER action", () => {
    const result = parseDDL(`
      CREATE TABLE users (id INT PRIMARY KEY);
      ALTER TABLE users ADD COLUMN first_name TEXT, ADD COLUMN last_name TEXT;
    `);

    expect(result.schema.entities[0].columns.map((column) => column.name)).toEqual(["id", "first_name", "last_name"]);
    expect(result.warnings).toHaveLength(0);
  });

  it("빈 입력", () => {
    const result = parseDDL("");
    expect(result.schema.entities).toEqual([]);
    expect(result.errors).toHaveLength(0);
  });

  it("blocks applying a partial parse when DDL contains errors", () => {
    const invalid = parseDDL("CREATE TABLE kept (id INT); CREATE TABLE broken (name 'unterminated");
    const valid = parseDDL("CREATE TABLE kept (id INT);");

    expect(invalid.errors.length).toBeGreaterThan(0);
    expect(canApplyDDLImport(true, invalid)).toBe(false);
    expect(canApplyDDLImport(true, valid)).toBe(true);
  });

  it("인라인 CHECK 제약 뒤의 컬럼을 계속 파싱한다", () => {
    const result = parseDDL(`CREATE TABLE t (id INT CHECK (id > 0), s TEXT);`);
    expect(result.errors).toHaveLength(0);
    const cols = result.schema.entities[0].columns.map((c) => c.name);
    expect(cols).toEqual(["id", "s"]);
  });

  it("중첩 괄호/IN 리스트를 가진 인라인 CHECK 뒤의 컬럼을 유지한다", () => {
    const nested = parseDDL(`CREATE TABLE t (id INT CHECK (id > (0)), s TEXT);`);
    expect(nested.schema.entities[0].columns.map((c) => c.name)).toEqual(["id", "s"]);

    const inList = parseDDL(`CREATE TABLE t (st TEXT CHECK (st IN ('a','b')), s TEXT);`);
    expect(inList.schema.entities[0].columns.map((c) => c.name)).toEqual(["st", "s"]);
  });

  it("컬럼 레벨 CONSTRAINT ... CHECK 뒤의 컬럼을 유지한다", () => {
    const result = parseDDL(`CREATE TABLE t (id INT CONSTRAINT c1 CHECK (id > 0), s TEXT);`);
    expect(result.schema.entities[0].columns.map((c) => c.name)).toEqual(["id", "s"]);
  });
});

describe("auto-increment 보존", () => {
  it("AUTO_INCREMENT 수정자 → isAutoIncrement 플래그", () => {
    const result = parseDDL("CREATE TABLE t (id INT AUTO_INCREMENT PRIMARY KEY, name TEXT);");
    expect(result.errors).toHaveLength(0);
    const [id, name] = result.schema.entities[0].columns;
    expect(id.isAutoIncrement).toBe(true);
    expect(id.nullable).toBe(false);
    expect(name.isAutoIncrement).toBeFalsy();
  });

  it("SERIAL 계열 타입 → 정수형 정규화 + 플래그 + NOT NULL", () => {
    const result = parseDDL("CREATE TABLE t (a SERIAL, b BIGSERIAL, c SMALLSERIAL);");
    const [a, b, c] = result.schema.entities[0].columns;
    expect(a.type).toBe("INTEGER");
    expect(b.type).toBe("BIGINT");
    expect(c.type).toBe("SMALLINT");
    for (const col of [a, b, c]) {
      expect(col.isAutoIncrement).toBe(true);
      expect(col.nullable).toBe(false);
    }
  });

  it("GENERATED BY DEFAULT AS IDENTITY → 플래그, defaultValue 오염 없음", () => {
    const result = parseDDL("CREATE TABLE t (id INT GENERATED BY DEFAULT AS IDENTITY, name TEXT);");
    const [id, name] = result.schema.entities[0].columns;
    expect(id.isAutoIncrement).toBe(true);
    expect(id.nullable).toBe(false);
    expect(id.defaultValue).toBeUndefined();
    expect(name.name).toBe("name");
  });

  it("GENERATED ALWAYS AS IDENTITY (START WITH 5) → 플래그 + 뒤 컬럼 유지", () => {
    const result = parseDDL("CREATE TABLE t (id BIGINT GENERATED ALWAYS AS IDENTITY (START WITH 5), s TEXT);");
    const cols = result.schema.entities[0].columns;
    expect(cols.map((c) => c.name)).toEqual(["id", "s"]);
    expect(cols[0].isAutoIncrement).toBe(true);
  });

  it("GENERATED ALWAYS AS (expr) STORED 생성 컬럼 → 플래그 없음, 뒤 컬럼 유지", () => {
    const result = parseDDL("CREATE TABLE t (total INT GENERATED ALWAYS AS (a + b) STORED, s TEXT);");
    const cols = result.schema.entities[0].columns;
    expect(cols.map((c) => c.name)).toEqual(["total", "s"]);
    expect(cols[0].isAutoIncrement).toBeFalsy();
  });

  it("auto-increment는 방언 왕복에서 보존된다 (MySQL 입력 → 양쪽 방언 출력)", () => {
    const parsed = parseDDL("CREATE TABLE t (id INT AUTO_INCREMENT PRIMARY KEY);");
    const pg = generateDDL(parsed.schema, { dialect: "postgresql" });
    const my = generateDDL(parsed.schema, { dialect: "mysql" });
    expect(pg).toContain("id SERIAL PRIMARY KEY");
    expect(my).toContain("id INT NOT NULL AUTO_INCREMENT PRIMARY KEY");

    const reparsed = parseDDL(pg);
    expect(reparsed.schema.entities[0].columns[0].isAutoIncrement).toBe(true);
  });
});

describe("SEC-03: PRIMARY KEY DoS prevention and MySQL/PG syntax", () => {
  it("terminates immediately on non-identifier/malformed PRIMARY KEY tokens", () => {
    const cases = [
      "CREATE TABLE a(PRIMARY KEY(1))",
      "CREATE TABLE a(PRIMARY KEY((1)))",
      "CREATE TABLE a(PRIMARY KEY('x'))",
      "CREATE TABLE a(PRIMARY KEY())",
      "CREATE TABLE a(id INT, PRIMARY KEY(id",
      "CREATE TABLE a(id INT, PRIMARY KEY(a(10",
    ];

    for (const ddl of cases) {
      const start = performance.now();
      const result = parseDDL(ddl);
      const elapsedMs = performance.now() - start;
      expect(elapsedMs).toBeLessThan(250);
      expect(result.errors).toHaveLength(0);
      expect(result.schema.entities).toHaveLength(1);
      expect(result.schema.entities[0].name).toBe("a");
    }

    expect(parseDDL("CREATE TABLE a(PRIMARY KEY(1))").warnings.length).toBeGreaterThan(0);
    expect(parseDDL("CREATE TABLE a(PRIMARY KEY((1)))").warnings.length).toBeGreaterThan(0);
    expect(parseDDL("CREATE TABLE a(PRIMARY KEY('x'))").warnings.length).toBeGreaterThan(0);
    expect(parseDDL("CREATE TABLE a(PRIMARY KEY())").warnings.some((w) => w.message.includes("Empty PRIMARY KEY"))).toBe(true);
  });

  it("supports MySQL prefix lengths, ASC/DESC sort order, and USING clauses in PRIMARY KEY", () => {
    const r1 = parseDDL("CREATE TABLE t (a VARCHAR(255), PRIMARY KEY (a(10)));");
    expect(r1.errors).toHaveLength(0);
    expect(r1.warnings).toHaveLength(0);
    expect(r1.schema.entities[0].columns[0]).toMatchObject({ isPrimaryKey: true, nullable: false });

    const r2 = parseDDL("CREATE TABLE t (a VARCHAR(255), b VARCHAR(255), PRIMARY KEY (a ASC, b(20) DESC));");
    expect(r2.errors).toHaveLength(0);
    expect(r2.warnings).toHaveLength(0);
    expect(r2.schema.entities[0].columns[0]).toMatchObject({ isPrimaryKey: true, nullable: false });
    expect(r2.schema.entities[0].columns[1]).toMatchObject({ isPrimaryKey: true, nullable: false });

    const r3 = parseDDL("CREATE TABLE t (asc INT, desc INT, PRIMARY KEY (asc, desc));");
    expect(r3.errors).toHaveLength(0);
    expect(r3.warnings).toHaveLength(0);
    expect(r3.schema.entities[0].columns.every((c) => c.isPrimaryKey)).toBe(true);

    const r4 = parseDDL("CREATE TABLE t (id INT, PRIMARY KEY (id) USING BTREE, name TEXT);");
    expect(r4.errors).toHaveLength(0);
    expect(r4.warnings).toHaveLength(0);
    expect(r4.schema.entities[0].columns.map((c) => c.name)).toEqual(["id", "name"]);
    expect(r4.schema.entities[0].columns[0].isPrimaryKey).toBe(true);
  });

  it("recovers from functional expressions and unclosed PRIMARY KEY before subsequent tables", () => {
    const r1 = parseDDL("CREATE TABLE t (a INT, b INT, PRIMARY KEY (lower(a), b));");
    expect(r1.errors).toHaveLength(0);
    expect(r1.warnings.length).toBeGreaterThan(0);
    const [a, b] = r1.schema.entities[0].columns;
    expect(a.isPrimaryKey).toBe(false);
    expect(b.isPrimaryKey).toBe(true);

    const r2 = parseDDL("CREATE TABLE a(PRIMARY KEY(1); CREATE TABLE b(id INT);");
    expect(r2.errors).toHaveLength(0);
    expect(r2.schema.entities.some((e) => e.name === "b")).toBe(true);
  });
});

describe("BUG-06: Parser & tokenizer correctness and performance fixes", () => {
  it("BUG-06(1): applies CREATE UNIQUE INDEX at EOF or before next statement without trailing semicolon", () => {
    const atEof = parseDDL(
      "CREATE TABLE users (email VARCHAR(255));\nCREATE UNIQUE INDEX ux_email ON users (email)",
    );
    expect(atEof.errors).toHaveLength(0);
    expect(atEof.warnings).toHaveLength(0);
    expect(atEof.schema.entities[0].columns[0].isUnique).toBe(true);

    const noSemiBetween = parseDDL(
      "CREATE TABLE users (email VARCHAR(255));\nCREATE UNIQUE INDEX ux_email ON users (email)\nCREATE TABLE posts (id INT);",
    );
    expect(noSemiBetween.errors).toHaveLength(0);
    expect(noSemiBetween.warnings).toHaveLength(0);
    expect(noSemiBetween.schema.entities.map((e) => e.name)).toEqual(["users", "posts"]);
    expect(noSemiBetween.schema.entities[0].columns[0].isUnique).toBe(true);

    const prefixAndOrder = parseDDL(`
      CREATE TABLE users (email VARCHAR(255), slug VARCHAR(100));
      CREATE UNIQUE INDEX ux_email ON users (email(50));
      CREATE UNIQUE INDEX ux_slug ON users (slug ASC)
    `);
    expect(prefixAndOrder.errors).toHaveLength(0);
    expect(prefixAndOrder.warnings).toHaveLength(0);
    expect(prefixAndOrder.schema.entities[0].columns.every((c) => c.isUnique)).toBe(true);

    const functional = parseDDL(`
      CREATE TABLE users (email VARCHAR(255));
      CREATE UNIQUE INDEX ux_lower ON users (lower(email));
    `);
    expect(functional.schema.entities[0].columns[0].isUnique).toBe(false);
    expect(functional.warnings.some((w) => w.message.includes("Unsupported UNIQUE INDEX"))).toBe(true);
  });

  it("BUG-06(2): supports MySQL UNIQUE prefix/order/USING and recovers from unsupported UNIQUE without dropping the table", () => {
    const prefix = parseDDL(
      "CREATE TABLE users (id INT, email VARCHAR(255), UNIQUE KEY idx_email (email(50)), name TEXT);",
    );
    expect(prefix.errors).toHaveLength(0);
    expect(prefix.warnings).toHaveLength(0);
    expect(prefix.schema.entities).toHaveLength(1);
    expect(prefix.schema.entities[0].columns.map((c) => c.name)).toEqual(["id", "email", "name"]);
    expect(prefix.schema.entities[0].columns[1].isUnique).toBe(true);

    const ordered = parseDDL(
      "CREATE TABLE users (id INT, email VARCHAR(255), UNIQUE INDEX idx_email (email ASC), name TEXT);",
    );
    expect(ordered.warnings).toHaveLength(0);
    expect(ordered.schema.entities[0].columns[1].isUnique).toBe(true);

    const namedConstraint = parseDDL(
      "CREATE TABLE users (id INT, email VARCHAR(255), CONSTRAINT uq_email UNIQUE (email), name TEXT);",
    );
    expect(namedConstraint.warnings).toHaveLength(0);
    expect(namedConstraint.schema.entities[0].columns[1].isUnique).toBe(true);

    const usingBtree = parseDDL(
      "CREATE TABLE users (id INT, email VARCHAR(255), UNIQUE KEY idx_email (email) USING BTREE, name TEXT);",
    );
    expect(usingBtree.warnings).toHaveLength(0);
    expect(usingBtree.schema.entities[0].columns.map((c) => c.name)).toEqual(["id", "email", "name"]);
    expect(usingBtree.schema.entities[0].columns[1].isUnique).toBe(true);

    for (const unsupported of [
      "CREATE TABLE users (id INT, email VARCHAR(255), UNIQUE ((lower(email))), name TEXT);",
      "CREATE TABLE users (id INT, email VARCHAR(255), UNIQUE (lower(email)), name TEXT);",
      "CREATE TABLE users (id INT, email VARCHAR(255), UNIQUE KEY idx_bad (), name TEXT);",
    ]) {
      const res = parseDDL(unsupported);
      expect(res.errors).toHaveLength(0);
      expect(res.schema.entities).toHaveLength(1);
      expect(res.schema.entities[0].columns.map((c) => c.name)).toEqual(["id", "email", "name"]);
      expect(res.schema.entities[0].columns[1].isUnique).toBe(false);
      expect(res.warnings.some((w) => w.message.includes("Unsupported UNIQUE constraint ignored"))).toBe(true);
    }
  });

  it("BUG-06(3): captures MySQL table COMMENT after ENGINE/DEFAULT CHARSET/PARTITION without false warnings", () => {
    const full = parseDDL(
      "CREATE TABLE users (id INT PRIMARY KEY) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci AUTO_INCREMENT=10 COMMENT='Users';",
    );
    expect(full.errors).toHaveLength(0);
    expect(full.warnings).toHaveLength(0);
    expect(full.schema.entities[0].comment).toBe("Users");

    const spaces = parseDDL("CREATE TABLE users (id INT) DEFAULT CHARSET=utf8mb4 COMMENT = 'With spaces';");
    expect(spaces.warnings).toHaveLength(0);
    expect(spaces.schema.entities[0].comment).toBe("With spaces");

    const noEq = parseDDL("CREATE TABLE users (id INT) DEFAULT CHARACTER SET utf8mb4 COMMENT 'No equals';");
    expect(noEq.warnings).toHaveLength(0);
    expect(noEq.schema.entities[0].comment).toBe("No equals");

    const multiNoSemi = parseDDL(
      "CREATE TABLE a (id INT) ENGINE=InnoDB COMMENT='A'\nCREATE TABLE b (id INT) ENGINE=InnoDB COMMENT='B';",
    );
    expect(multiNoSemi.warnings).toHaveLength(0);
    expect(multiNoSemi.schema.entities.map((e) => [e.name, e.comment])).toEqual([
      ["a", "A"],
      ["b", "B"],
    ]);

    const followedByAlter = parseDDL(
      "CREATE TABLE a (id INT) ENGINE=InnoDB\nALTER TABLE a ADD COLUMN name TEXT;",
    );
    expect(followedByAlter.warnings).toHaveLength(0);
    expect(followedByAlter.schema.entities[0].columns.map((c) => c.name)).toEqual(["id", "name"]);

    const followedByCommentOn = parseDDL(
      "CREATE TABLE a (id INT) ENGINE=InnoDB\nCOMMENT ON TABLE a IS 'PG table comment';",
    );
    expect(followedByCommentOn.warnings).toHaveLength(0);
    expect(followedByCommentOn.schema.entities[0].comment).toBe("PG table comment");

    const partitioned = parseDDL(
      "CREATE TABLE logs (id INT) ENGINE=InnoDB PARTITION BY RANGE (id) (PARTITION p0 VALUES LESS THAN (100) COMMENT='p0') COMMENT='Logs table';",
    );
    expect(partitioned.warnings).toHaveLength(0);
    expect(partitioned.schema.entities[0].comment).toBe("Logs table");
  });

  it("BUG-06(4): unescapes MySQL/PG string escapes cleanly and round-trips through generateDDL", () => {
    const parsed = parseDDL(`
      CREATE TABLE users (
        a TEXT COMMENT 'user\\'s email',
        b TEXT COMMENT 'trailing_backslash\\\\',
        c TEXT COMMENT 'a\\\\\\'b',
        d TEXT COMMENT 'a''b',
        e TEXT DEFAULT 'it\\'s'
      ) ENGINE=InnoDB COMMENT='table\\'s \\\\ note';
    `);
    expect(parsed.errors).toHaveLength(0);
    const cols = parsed.schema.entities[0].columns;
    expect(cols[0].comment).toBe("user's email");
    expect(cols[1].comment).toBe("trailing_backslash\\");
    expect(cols[2].comment).toBe("a\\'b");
    expect(cols[3].comment).toBe("a'b");
    expect(cols[4].defaultValue).toBe("'it\\'s'");
    expect(parsed.schema.entities[0].comment).toBe("table's \\ note");

    // Cross-feature round-trip: MySQL DEFAULT 'it\'s' safely re-emits via generateDDL
    const exportedPgFromMysqlDefault = generateDDL(parsed.schema, { dialect: "postgresql" });
    expect(exportedPgFromMysqlDefault).toContain("e TEXT DEFAULT 'it''s'");

    // Full MySQL generateDDL -> parseDDL round-trip without doubling backslashes
    const mysqlSchema = createSchema({ name: "rt_mysql" });
    const complexMysqlText = "path C:\\dir\\ and 'it's' \\ end";
    mysqlSchema.entities = [
      createEntity({
        name: "docs",
        comment: complexMysqlText,
        columns: [createColumn({ name: "title", type: "TEXT", comment: complexMysqlText })],
      }),
    ];
    const mysqlReparsed = parseDDL(generateDDL(mysqlSchema, { dialect: "mysql" }));
    expect(mysqlReparsed.errors).toHaveLength(0);
    expect(mysqlReparsed.schema.entities[0].comment).toBe(complexMysqlText);
    expect(mysqlReparsed.schema.entities[0].columns[0].comment).toBe(complexMysqlText);

    // Full PostgreSQL generateDDL -> parseDDL round-trip with backslashes and quotes
    const pgSchema = createSchema({ name: "rt_pg" });
    const complexPgText = "user's email (C:\\Users\\name)";
    pgSchema.entities = [
      createEntity({
        name: "docs",
        comment: complexPgText,
        columns: [createColumn({ name: "title", type: "TEXT", comment: complexPgText })],
      }),
    ];
    const pgReparsed = parseDDL(generateDDL(pgSchema, { dialect: "postgresql" }));
    expect(pgReparsed.errors).toHaveLength(0);
    expect(pgReparsed.schema.entities[0].comment).toBe(complexPgText);
    expect(pgReparsed.schema.entities[0].columns[0].comment).toBe(complexPgText);
  });

  it("BUG-06(5): reports accurate 1-based line numbers across LF/CRLF and scales linearly on 5,000 lines", () => {
    const crlf = "GRANT SELECT ON a TO b;\r\nCREATE TABLE users (id INT PRIMARY KEY);\r\nCREATE TABLE orders (\r\n  user_id INT REFERENCES users(id)\r\n);\r\nGRANT INSERT ON users TO b;";
    const crlfRes = parseDDL(crlf);
    expect(crlfRes.warnings[0].line).toBe(1);
    expect(crlfRes.foreignKeys[0].line).toBe(4);
    expect(crlfRes.warnings[1].line).toBe(6);

    const lines: string[] = [];
    for (let line = 1; line <= 5000; line++) {
      if (line === 1 || line === 5000 || line % 5 === 0) {
        lines.push("GRANT SELECT ON t TO u;");
      } else {
        lines.push("-- filler comment");
      }
    }
    const bigDdl = lines.join("\n");
    const start = performance.now();
    const bigRes = parseDDL(bigDdl);
    const elapsedMs = performance.now() - start;

    expect(elapsedMs).toBeLessThan(500);
    expect(bigRes.warnings.length).toBe(1001);
    expect(bigRes.warnings[0].line).toBe(1);
    expect(bigRes.warnings[bigRes.warnings.length - 1].line).toBe(5000);
  });

  it("BUG-06(4) Round 2: preserves all 15 nasty backslash/quote comments across 2 round-trips in PostgreSQL and MySQL", () => {
    const nastyComments = [
      "\\",
      "\\\\",
      "C:\\Users\\new\\",
      "a\\'b",
      "a\\\\b",
      "a\\\\",
      "a\\'",
      "a\\\\'b",
      "a'\\",
      "''\\''\\\\\\'\\end\\",
      "사용자 '관리자'\\경로\\\\끝\\",
      "user's email (C:\\Users\\name)",
      "a\\' -- not a comment",
      "a\\' /* not a comment */ b",
      "it's ok \\ and \\\\ and ''",
    ];

    for (const dialect of ["postgresql", "mysql"] as const) {
      for (const text of nastyComments) {
        const schema = createSchema({ name: `rt_${dialect}` });
        schema.entities = [
          createEntity({
            name: "docs",
            comment: text,
            columns: [createColumn({ name: "title", type: "TEXT", comment: text })],
          }),
        ];

        const ddl1 = generateDDL(schema, { dialect });
        const pass1 = parseDDL(ddl1);
        expect(pass1.errors).toHaveLength(0);
        expect(pass1.schema.entities).toHaveLength(1);
        expect(pass1.schema.entities[0].comment).toBe(text);
        expect(pass1.schema.entities[0].columns[0].comment).toBe(text);

        // Second round-trip verifies backslashes are never halved or doubled
        const ddl2 = generateDDL(pass1.schema, { dialect });
        const pass2 = parseDDL(ddl2);
        expect(pass2.errors).toHaveLength(0);
        expect(pass2.schema.entities).toHaveLength(1);
        expect(pass2.schema.entities[0].comment).toBe(text);
        expect(pass2.schema.entities[0].columns[0].comment).toBe(text);
      }
    }
  });

  it("BUG-06(4) Round 2: handles PostgreSQL trailing-backslash DEFAULT values and cross-module PG ENUM injection", () => {
    const p1 = parseDDL("CREATE TABLE paths (root TEXT DEFAULT 'C:\\', active BOOLEAN);");
    expect(p1.errors).toHaveLength(0);
    expect(p1.schema.entities[0].columns.map((c) => c.name)).toEqual(["root", "active"]);
    expect(p1.schema.entities[0].columns[0].defaultValue).toBe("'C:\\'");

    const p2 = parseDDL("CREATE TABLE paths (a TEXT DEFAULT 'C:\\', b TEXT DEFAULT 'D:\\');");
    expect(p2.errors).toHaveLength(0);
    expect(p2.schema.entities[0].columns.map((c) => [c.name, c.defaultValue])).toEqual([
      ["a", "'C:\\'"],
      ["b", "'D:\\'"],
    ]);

    const winSchema = createSchema({ name: "win" });
    winSchema.entities = [
      createEntity({
        name: "paths",
        columns: [createColumn({ name: "win", type: "TEXT", defaultValue: "'C:\\'" })],
      }),
    ];
    const winReparsed = parseDDL(generateDDL(winSchema, { dialect: "postgresql" }));
    expect(winReparsed.errors).toHaveLength(0);
    expect(winReparsed.schema.entities[0].columns[0].defaultValue).toBe("'C:\\'");

    // Cross-module PG ENUM injection defense (Challenger 1 Finding 4)
    const enumSchema = createSchema({ name: "pg_enum_inj" });
    enumSchema.entities = [
      createEntity({
        name: "users",
        columns: [
          createColumn({
            name: "status",
            type: "ENUM('a\\', '))) CREATE TABLE injected_table (pwned INT PRIMARY KEY) CREATE TABLE tail (c TEXT CHECK (c IN (', '')",
          }),
        ],
      }),
    ];
    const pgEnumDdl = generateDDL(enumSchema, { dialect: "postgresql" });
    const pgEnumParsed = parseDDL(pgEnumDdl);
    expect(pgEnumParsed.errors).toHaveLength(0);
    expect(pgEnumParsed.schema.entities.map((e) => e.name)).toEqual(["users"]);
  });

  it("BUG-06(4) Round 2: handles mixed-dialect statements, hand-written MySQL escapes, NO_BACKSLASH_ESCAPES, and unclosed errors", () => {
    const mixed1 = parseDDL("CREATE TABLE a (id INT) ENGINE=InnoDB\nCOMMENT ON TABLE a IS 'a\\\\b';");
    expect(mixed1.errors).toHaveLength(0);
    expect(mixed1.schema.entities[0].comment).toBe("a\\\\b");

    const mixed2 = parseDDL("CREATE TABLE a (id INT) ENGINE=InnoDB\nCOMMENT ON TABLE a IS 'C:\\Users\\new\\';");
    expect(mixed2.errors).toHaveLength(0);
    expect(mixed2.schema.entities[0].comment).toBe("C:\\Users\\new\\");

    const checkCol = parseDDL("CREATE TABLE t (comment TEXT CHECK (comment = 'C:\\'), active BOOLEAN);");
    expect(checkCol.errors).toHaveLength(0);
    expect(checkCol.schema.entities[0].columns.map((c) => c.name)).toEqual(["comment", "active"]);

    const handMysql = parseDDL(`
      CREATE TABLE my_notes (
        c1 TEXT COMMENT 'user\\'s and admin\\'s email',
        c2 TEXT COMMENT 'a\\'',
        c3 TEXT COMMENT 'users\\' emails',
        c4 TEXT COMMENT 'a\\', b',
        c5 TEXT DEFAULT 'it\\'s'
      );
    `);
    expect(handMysql.errors).toHaveLength(0);
    const mc = handMysql.schema.entities[0].columns;
    expect(mc[0].comment).toBe("user's and admin's email");
    expect(mc[1].comment).toBe("a'");
    expect(mc[2].comment).toBe("users' emails");
    expect(mc[3].comment).toBe("a', b");
    expect(mc[4].defaultValue).toBe("'it\\'s'");

    const noBs = parseDDL(
      "CREATE TABLE t (a TEXT COMMENT 'C:\\Users\\new\\', b TEXT COMMENT 'a\\''b');",
    );
    expect(noBs.errors).toHaveLength(0);
    expect(noBs.schema.entities[0].columns[0].comment).toBe("C:\\Users\\new\\");
    expect(noBs.schema.entities[0].columns[1].comment).toBe("a\\'b");

    const unclosedMy = parseDDL("CREATE TABLE broken (note TEXT COMMENT 'it\\'s broken");
    expect(unclosedMy.errors.some((e) => e.message.includes("Unterminated string literal"))).toBe(true);

    const unclosedPg = parseDDL("CREATE TABLE broken (note TEXT DEFAULT 'a\\''broken");
    expect(unclosedPg.errors.some((e) => e.message.includes("Unterminated string literal"))).toBe(true);
  });
});

describe("Round 2: Parser constraint, FK, REFERENCES, ALTER, and PRIMARY KEY recovery", () => {
  it("recovers cleanly from malformed table-level FOREIGN KEY clauses without fake UNKNOWN columns or dropped columns", () => {
    const malformedCases: Array<{ ddl: string; expectedCols: string[]; expectedSnippet?: string }> = [
      {
        ddl: "CREATE TABLE t (id INT, user_id VARCHAR(50), FOREIGN KEY (user_id(10)) REFERENCES users(id), active BOOLEAN);",
        expectedCols: ["id", "user_id", "active"],
      },
      {
        ddl: "CREATE TABLE t (id INT, CONSTRAINT fk1 FOREIGN KEY (1) REFERENCES users(id), active BOOLEAN);",
        expectedCols: ["id", "active"],
        expectedSnippet: "fk1",
      },
      {
        ddl: "CREATE TABLE t (id INT, FOREIGN KEY () REFERENCES users(id), active BOOLEAN);",
        expectedCols: ["id", "active"],
      },
      {
        ddl: "CREATE TABLE t (id INT, user_id INT, FOREIGN KEY (user_id) REFERENCES users(id(10)), active BOOLEAN);",
        expectedCols: ["id", "user_id", "active"],
      },
      {
        ddl: "CREATE TABLE t (id INT, user_id INT, FOREIGN KEY (user_id) REFERENCES, active BOOLEAN);",
        expectedCols: ["id", "user_id", "active"],
      },
    ];

    for (const testCase of malformedCases) {
      const res = parseDDL(testCase.ddl);
      expect(res.errors).toHaveLength(0);
      expect(res.schema.entities).toHaveLength(1);
      const cols = res.schema.entities[0].columns;
      expect(cols.map((c) => c.name)).toEqual(testCase.expectedCols);
      expect(cols.some((c) => c.type === "UNKNOWN")).toBe(false);
      expect(cols.some((c) => c.isForeignKey)).toBe(false);
      expect(res.schema.relations).toHaveLength(0);
      expect(res.warnings.some((w) => w.message.includes("Malformed FOREIGN KEY"))).toBe(true);
      if (testCase.expectedSnippet) {
        expect(res.warnings.some((w) => w.snippet === testCase.expectedSnippet)).toBe(true);
      }
    }

    // Valid trailing DEFERRABLE INITIALLY DEFERRED does not leak fake columns
    const deferrable = parseDDL(`
      CREATE TABLE users (id INT PRIMARY KEY);
      CREATE TABLE t (
        id INT,
        user_id INT,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
        active BOOLEAN
      );
    `);
    expect(deferrable.errors).toHaveLength(0);
    expect(deferrable.warnings).toHaveLength(0);
    const tDef = deferrable.schema.entities.find((e) => e.name === "t")!;
    expect(tDef.columns.map((c) => c.name)).toEqual(["id", "user_id", "active"]);
    expect(deferrable.schema.relations).toHaveLength(1);

    // Valid MySQL optional FK index_name before (col)
    const mysqlIdxFk = parseDDL(`
      CREATE TABLE users (id INT PRIMARY KEY);
      CREATE TABLE t (
        id INT,
        user_id INT,
        FOREIGN KEY fk_user_idx (user_id) REFERENCES users(id),
        active BOOLEAN
      );
    `);
    expect(mysqlIdxFk.errors).toHaveLength(0);
    expect(mysqlIdxFk.warnings).toHaveLength(0);
    const tIdx = mysqlIdxFk.schema.entities.find((e) => e.name === "t")!;
    expect(tIdx.columns.map((c) => c.name)).toEqual(["id", "user_id", "active"]);
    expect(mysqlIdxFk.schema.relations).toHaveLength(1);

    // Unclosed FK / UNIQUE before next statement still recovers table b
    const unclosedFk = parseDDL("CREATE TABLE a (id INT, FOREIGN KEY (user_id; CREATE TABLE b (id INT);");
    expect(unclosedFk.errors).toHaveLength(0);
    expect(unclosedFk.schema.entities.some((e) => e.name === "b")).toBe(true);

    const unclosedUnique = parseDDL("CREATE TABLE a (id INT, UNIQUE (email; CREATE TABLE b (id INT);");
    expect(unclosedUnique.errors).toHaveLength(0);
    expect(unclosedUnique.schema.entities.some((e) => e.name === "b")).toBe(true);
  });

  it("recovers cleanly from named CHECK, malformed CONSTRAINT, and unsupported EXCLUDE constraints", () => {
    const namedCheck = parseDDL("CREATE TABLE t (id INT, CONSTRAINT fk1 CHECK (id > 0), active BOOLEAN);");
    expect(namedCheck.errors).toHaveLength(0);
    expect(namedCheck.schema.entities[0].columns.map((c) => c.name)).toEqual(["id", "active"]);
    expect(namedCheck.warnings.some((w) => w.message.includes("CHECK constraint ignored"))).toBe(true);

    const bareConstraint = parseDDL("CREATE TABLE t (id INT, CONSTRAINT fk1, active BOOLEAN);");
    expect(bareConstraint.errors).toHaveLength(0);
    expect(bareConstraint.schema.entities[0].columns.map((c) => c.name)).toEqual(["id", "active"]);
    expect(bareConstraint.warnings.some((w) => w.message.includes("Unsupported CONSTRAINT") && w.snippet === "fk1")).toBe(true);

    const exclude = parseDDL("CREATE TABLE t (id INT, CONSTRAINT ex1 EXCLUDE USING gist (c WITH =), active BOOLEAN);");
    expect(exclude.errors).toHaveLength(0);
    expect(exclude.schema.entities[0].columns.map((c) => c.name)).toEqual(["id", "active"]);
    expect(exclude.schema.entities[0].columns.some((c) => c.name.toUpperCase() === "EXCLUDE")).toBe(false);
    expect(exclude.warnings.some((w) => w.message.includes("Unsupported CONSTRAINT") && w.snippet === "ex1")).toBe(true);
  });

  it("recovers cleanly from malformed or composite inline REFERENCES without dropping subsequent columns", () => {
    const prefixRef = parseDDL("CREATE TABLE t (id INT, user_id INT REFERENCES users(id(10)), active BOOLEAN);");
    expect(prefixRef.errors).toHaveLength(0);
    expect(prefixRef.schema.entities[0].columns.map((c) => c.name)).toEqual(["id", "user_id", "active"]);
    expect(prefixRef.schema.entities[0].columns[1].isForeignKey).toBe(false);
    expect(prefixRef.schema.relations).toHaveLength(0);
    expect(prefixRef.warnings.some((w) => w.message.includes("Malformed REFERENCES"))).toBe(true);

    const compRef = parseDDL("CREATE TABLE t (id INT, user_id INT REFERENCES users(id, org_id), active BOOLEAN);");
    expect(compRef.errors).toHaveLength(0);
    expect(compRef.schema.entities[0].columns.map((c) => c.name)).toEqual(["id", "user_id", "active"]);
    expect(compRef.schema.entities[0].columns[1].isForeignKey).toBe(false);
    expect(compRef.warnings.some((w) => w.message.includes("Composite FOREIGN KEY ignored"))).toBe(true);

    const missingRef = parseDDL("CREATE TABLE t (id INT, user_id INT REFERENCES, active BOOLEAN);");
    expect(missingRef.errors).toHaveLength(0);
    expect(missingRef.schema.entities[0].columns.map((c) => c.name)).toEqual(["id", "user_id", "active"]);
    expect(missingRef.schema.entities[0].columns[1].isForeignKey).toBe(false);
    expect(missingRef.warnings.some((w) => w.message.includes("Malformed REFERENCES"))).toBe(true);
  });

  it("recovers cleanly in ALTER TABLE for malformed/composite FKs and bare ADD UNIQUE/PRIMARY KEY", () => {
    const malformedAlter = parseDDL("ALTER TABLE t ADD CONSTRAINT fk1 FOREIGN KEY (1) REFERENCES users(id);");
    expect(malformedAlter.errors).toHaveLength(0);
    expect(malformedAlter.foreignKeys).toHaveLength(0);
    expect(malformedAlter.schema.relations).toHaveLength(0);
    expect(malformedAlter.warnings.some((w) => w.message.includes("malformed FOREIGN KEY"))).toBe(true);

    const compositeAlter = parseDDL("ALTER TABLE t ADD FOREIGN KEY (user_id) REFERENCES users(id, org_id);");
    expect(compositeAlter.errors).toHaveLength(0);
    expect(compositeAlter.foreignKeys).toHaveLength(0);
    expect(compositeAlter.schema.relations).toHaveLength(0);
    expect(compositeAlter.warnings.some((w) => w.message.includes("Composite FOREIGN KEY ignored"))).toBe(true);
    expect(compositeAlter.warnings.some((w) => w.message.includes("additional ALTER actions"))).toBe(false);

    const prefixAlter = parseDDL("ALTER TABLE t ADD FOREIGN KEY (user_id) REFERENCES users(id(10));");
    expect(prefixAlter.errors).toHaveLength(0);
    expect(prefixAlter.foreignKeys).toHaveLength(0);
    expect(prefixAlter.schema.relations).toHaveLength(0);
    expect(prefixAlter.warnings.some((w) => w.message.includes("malformed FOREIGN KEY"))).toBe(true);

    const bareUnique = parseDDL("CREATE TABLE t (id INT, email TEXT);\nALTER TABLE t ADD UNIQUE (email);");
    expect(bareUnique.schema.entities[0].columns.map((c) => c.name)).toEqual(["id", "email"]);
    expect(bareUnique.alters).toHaveLength(0);
    expect(bareUnique.schema.entities[0].columns[1].isUnique).toBe(true);
    expect(bareUnique.warnings).toHaveLength(0);

    const barePk = parseDDL("CREATE TABLE t (id INT);\nALTER TABLE t ADD PRIMARY KEY (id);");
    expect(barePk.schema.entities[0].columns.map((c) => c.name)).toEqual(["id"]);
    expect(barePk.alters).toHaveLength(0);
    expect(barePk.schema.entities[0].columns[0]).toMatchObject({ isPrimaryKey: true, nullable: false });
    expect(barePk.warnings).toHaveLength(0);

    // Explicit ADD COLUMN with a keyword column name still works
    const addColKeyword = parseDDL("CREATE TABLE t (id INT);\nALTER TABLE t ADD COLUMN unique INT;");
    expect(addColKeyword.errors).toHaveLength(0);
    expect(addColKeyword.warnings).toHaveLength(0);
    expect(addColKeyword.schema.entities[0].columns.map((c) => c.name)).toEqual(["id", "unique"]);
  });

  it("does not mutate leading columns in PRIMARY KEY expressions before verifying delimiter and handles unclosed PK", () => {
    const exprMulti = parseDDL("CREATE TABLE t (a INT, b INT, c INT, PRIMARY KEY (a + b, c));");
    expect(exprMulti.errors).toHaveLength(0);
    expect(exprMulti.warnings.some((w) => w.message.includes("Unsupported PRIMARY KEY expression"))).toBe(true);
    const [a1, b1, c1] = exprMulti.schema.entities[0].columns;
    expect(a1).toMatchObject({ isPrimaryKey: false, nullable: true });
    expect(b1).toMatchObject({ isPrimaryKey: false, nullable: true });
    expect(c1).toMatchObject({ isPrimaryKey: true, nullable: false });

    const exprSingle = parseDDL("CREATE TABLE t (a INT, b INT, PRIMARY KEY (a + 1));");
    expect(exprSingle.errors).toHaveLength(0);
    expect(exprSingle.warnings).toHaveLength(1);
    expect(exprSingle.warnings[0].message).toContain("Unsupported PRIMARY KEY expression");
    expect(exprSingle.schema.entities[0].columns[0]).toMatchObject({ isPrimaryKey: false, nullable: true });

    const missingComma = parseDDL("CREATE TABLE t (a VARCHAR(50), b VARCHAR(50), PRIMARY KEY (a(10) b(20)));");
    expect(missingComma.errors).toHaveLength(0);
    expect(missingComma.warnings.some((w) => w.message.includes("Unsupported PRIMARY KEY expression"))).toBe(true);
    expect(missingComma.schema.entities[0].columns[0].isPrimaryKey).toBe(false);
    expect(missingComma.schema.entities[0].columns[1].isPrimaryKey).toBe(false);

    const validPrefixSort = parseDDL("CREATE TABLE t (a VARCHAR(50), b VARCHAR(50), PRIMARY KEY (a(10) ASC, b DESC));");
    expect(validPrefixSort.errors).toHaveLength(0);
    expect(validPrefixSort.warnings).toHaveLength(0);
    expect(validPrefixSort.schema.entities[0].columns[0]).toMatchObject({ isPrimaryKey: true, nullable: false });
    expect(validPrefixSort.schema.entities[0].columns[1]).toMatchObject({ isPrimaryKey: true, nullable: false });

    const validNulls = parseDDL("CREATE TABLE t (a INT, PRIMARY KEY (a DESC NULLS LAST));");
    expect(validNulls.warnings).toHaveLength(0);
    expect(validNulls.schema.entities[0].columns[0].isPrimaryKey).toBe(true);

    const danglingNulls = parseDDL("CREATE TABLE t (a INT, PRIMARY KEY (a NULLS));");
    expect(danglingNulls.warnings.length).toBeGreaterThan(0);
    expect(danglingNulls.schema.entities[0].columns[0].isPrimaryKey).toBe(false);

    const unclosedNext = parseDDL("CREATE TABLE t (a INT, PRIMARY KEY (a; CREATE TABLE x (id INT);");
    expect(unclosedNext.errors).toHaveLength(0);
    expect(unclosedNext.warnings.length).toBeGreaterThan(0);
    expect(unclosedNext.schema.entities.some((e) => e.name === "x")).toBe(true);

    const startEof = performance.now();
    const unclosedEof = parseDDL("CREATE TABLE t (a INT, PRIMARY KEY (a");
    expect(performance.now() - startEof).toBeLessThan(250);
    expect(unclosedEof.errors).toHaveLength(0);
    expect(unclosedEof.warnings.length).toBeGreaterThan(0);
    expect(unclosedEof.schema.entities[0].columns[0]).toMatchObject({ isPrimaryKey: false, nullable: true });
  });
});

describe("Round 3: Layer 4 multi-statement tie-breaking, unclosed CREATE TABLE recovery & truncated ALTER TABLE", () => {
  it("Item #2: preserves mixed MySQL/PG single-line statements with --, /*, and ; inside strings", () => {
    // Repro 3A
    const r3a = parseDDL(
      "CREATE TABLE t (a INT COMMENT 'users\\' -- note'); CREATE TABLE u (b TEXT DEFAULT 'C:\\');",
    );
    expect(r3a.errors).toHaveLength(0);
    expect(r3a.warnings).toHaveLength(0);
    expect(r3a.schema.entities.map((e) => e.name)).toEqual(["t", "u"]);
    expect(r3a.schema.entities[0].columns[0].comment).toBe("users' -- note");
    expect(r3a.schema.entities[1].columns[0].defaultValue).toBe("'C:\\'");

    // Repro 3B
    const r3b = parseDDL(
      "CREATE TABLE t (a INT COMMENT 'users\\' -- note'); CREATE TABLE u (b INT COMMENT 'unclosed",
    );
    expect(r3b.schema.entities.map((e) => e.name)).toEqual(["t", "u"]);
    expect(r3b.schema.entities[0].columns[0].comment).toBe("users' -- note");
    expect(r3b.errors.some((e) => e.message.includes("Unterminated string literal"))).toBe(true);

    // Repro 3C
    const r3c = parseDDL(
      "CREATE TABLE t (a INT COMMENT 'users\\'; emails'); CREATE TABLE u (b TEXT DEFAULT 'C:\\');",
    );
    expect(r3c.errors).toHaveLength(0);
    expect(r3c.warnings).toHaveLength(0);
    expect(r3c.schema.entities.map((e) => e.name)).toEqual(["t", "u"]);
    expect(r3c.schema.entities[0].columns.map((c) => c.name)).toEqual(["a"]);
    expect(r3c.schema.entities[0].columns[0].comment).toBe("users'; emails");
    expect(r3c.schema.entities[1].columns[0].defaultValue).toBe("'C:\\'");

    // X9: Unclosed /* inside MySQL comment followed by PG DEFAULT 'C:\'
    const rx9 = parseDDL(
      "CREATE TABLE t (a INT COMMENT 'users\\' /* note'); CREATE TABLE u (b TEXT DEFAULT 'C:\\');",
    );
    expect(rx9.errors).toHaveLength(0);
    expect(rx9.warnings).toHaveLength(0);
    expect(rx9.schema.entities.map((e) => e.name)).toEqual(["t", "u"]);
    expect(rx9.schema.entities[0].columns[0].comment).toBe("users' /* note");
    expect(rx9.schema.entities[1].columns[0].defaultValue).toBe("'C:\\'");

    // S3-PG: Symmetric PG statement with CHECK literal containing '--' followed by MySQL statement
    const rs3 = parseDDL(
      "CREATE TABLE t (a TEXT CHECK (a = 'C:\\'' -- not comment')); CREATE TABLE u (b TEXT COMMENT 'it\\'s');",
    );
    expect(rs3.errors).toHaveLength(0);
    expect(rs3.schema.entities.map((e) => e.name)).toEqual(["t", "u"]);
    expect(rs3.schema.entities[1].columns[0].comment).toBe("it's");

    // S1b & S5: PG DEFAULT 'C:\' followed by trailing -- comment containing an apostrophe
    for (const sql of [
      "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); -- users' note",
      "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); -- comment with '",
    ]) {
      const r = parseDDL(sql);
      expect(r.errors).toHaveLength(0);
      expect(r.warnings).toHaveLength(0);
      expect(r.schema.entities).toHaveLength(1);
      expect(r.schema.entities[0].columns[0].defaultValue).toBe("'C:\\'");
    }

    // X23 & X8: PG without trailing semicolon with closed block comment or `); x` literal
    const rx23 = parseDDL("CREATE TABLE t (a TEXT DEFAULT 'C:\\') /* comment with ' */");
    expect(rx23.errors).toHaveLength(0);
    expect(rx23.warnings).toHaveLength(0);
    expect(rx23.schema.entities[0].columns[0].defaultValue).toBe("'C:\\'");

    const rx8 = parseDDL("CREATE TABLE t (a TEXT DEFAULT 'C:\\', b TEXT DEFAULT '); x')");
    expect(rx8.errors).toHaveLength(0);
    expect(rx8.warnings).toHaveLength(0);
    expect(rx8.schema.entities[0].columns.map((c) => [c.name, c.defaultValue])).toEqual([
      ["a", "'C:\\'"],
      ["b", "'); x'"],
    ]);

    // X21 / X21b: Multi-line MySQL comment containing ') -- note
    const rx21 = parseDDL("CREATE TABLE t (\n  a INT COMMENT 'users\\') -- note'\n);");
    expect(rx21.errors).toHaveLength(0);
    expect(rx21.warnings).toHaveLength(0);
    expect(rx21.schema.entities[0].columns[0].comment).toBe("users') -- note");
  });

  it("Item #3: recovers cleanly on ';' after unclosed CREATE TABLE without creating fake COMMENT/DROP columns (Repros 2A-2E)", () => {
    const commentOnRepros = [
      "CREATE TABLE u (id INT);\nCREATE TABLE a (id INT, FOREIGN KEY (user_id;\nCOMMENT ON TABLE u IS 'hi';",
      "CREATE TABLE u (id INT);\nCREATE TABLE a (id INT, UNIQUE (email;\nCOMMENT ON TABLE u IS 'hi';",
      "CREATE TABLE u (id INT);\nCREATE TABLE a (id INT, PRIMARY KEY (id;\nCOMMENT ON TABLE u IS 'hi';",
      "CREATE TABLE u (id INT);\nCREATE TABLE a (id INT;\nCOMMENT ON TABLE u IS 'hi';",
      "CREATE TABLE u (id INT);\nCREATE TABLE a (id INT;;\nCOMMENT ON TABLE u IS 'hi';",
    ];

    for (const ddl of commentOnRepros) {
      const res = parseDDL(ddl);
      expect(res.errors).toHaveLength(0);
      expect(res.schema.entities.map((e) => e.name)).toEqual(["u"]);
      expect(res.schema.entities[0].comment).toBe("hi");
      expect(res.warnings.some((w) => w.message.includes("statement ended before closing ')'"))).toBe(true);
    }

    // Repro 2D: unclosed CREATE TABLE followed by DROP TABLE
    const r2d = parseDDL("CREATE TABLE a (id INT, FOREIGN KEY (user_id;\nDROP TABLE x;");
    expect(r2d.errors).toHaveLength(0);
    expect(r2d.schema.entities).toHaveLength(0);
    expect(r2d.warnings.some((w) => w.message.includes("statement ended before closing ')'"))).toBe(true);
    expect(r2d.warnings.some((w) => w.message.includes("Unsupported statement starting with 'DROP'"))).toBe(true);
  });

  it("Item #3: recovers cleanly on semicolon-less statement starts and unclosed type/DEFAULT parens", () => {
    const commentCases = [
      "CREATE TABLE u (id INT);\nCREATE TABLE a (id INT\nCOMMENT ON TABLE u IS 'hi';",
      "CREATE TABLE u (id INT);\nCREATE TABLE a (id INT, FOREIGN KEY (user_id\nCOMMENT ON TABLE u IS 'hi';",
      "CREATE TABLE u (id INT);\nCREATE TABLE a (id INT, UNIQUE (email\nCOMMENT ON TABLE u IS 'hi';",
      "CREATE TABLE u (id INT);\nCREATE TABLE a (id INT, PRIMARY KEY (id\nCOMMENT ON TABLE u IS 'hi';",
      "CREATE TABLE u (id INT);\nCREATE TABLE a (name VARCHAR(50;\nCOMMENT ON TABLE u IS 'hi';",
      "CREATE TABLE u (id INT);\nCREATE TABLE a (val INT DEFAULT (1 + 2;\nCOMMENT ON TABLE u IS 'hi';",
    ];

    for (const ddl of commentCases) {
      const res = parseDDL(ddl);
      expect(res.errors).toHaveLength(0);
      expect(res.schema.entities.map((e) => e.name)).toEqual(["u"]);
      expect(res.schema.entities[0].comment).toBe("hi");
      expect(res.warnings.some((w) => w.message.includes("statement ended before closing ')'"))).toBe(true);
    }

    const otherStmtStarts = [
      { ddl: "CREATE TABLE a (id INT\nDROP TABLE x;", kw: "DROP" },
      { ddl: "CREATE TABLE a (id INT\nINSERT INTO x VALUES (1);", kw: "INSERT" },
      { ddl: "CREATE TABLE a (id INT\nGRANT SELECT ON u TO pub;", kw: "GRANT" },
      { ddl: "CREATE TABLE a (id INT\nREVOKE ALL ON u FROM pub;", kw: "REVOKE" },
    ];

    for (const c of otherStmtStarts) {
      const res = parseDDL(c.ddl);
      expect(res.errors).toHaveLength(0);
      expect(res.schema.entities).toHaveLength(0);
      expect(res.warnings.some((w) => w.message.includes("statement ended before closing ')'"))).toBe(true);
      expect(res.warnings.some((w) => w.message.includes(`Unsupported statement starting with '${c.kw}'`))).toBe(true);
    }
  });

  it("Item #3: produces zero false positives on legitimate keyword-named columns, tables, and indexes", () => {
    const audit = parseDDL(
      "CREATE TABLE audit (id INT, comment TEXT NOT NULL COMMENT 'note', drop BOOLEAN DEFAULT FALSE, insert TIMESTAMP DEFAULT CURRENT_TIMESTAMP, grant BOOLEAN, revoke BOOLEAN, CHECK (grant = to));",
    );
    expect(audit.errors).toHaveLength(0);
    expect(audit.warnings.some((w) => w.message.includes("statement ended before closing ')'"))).toBe(false);
    expect(audit.schema.entities).toHaveLength(1);
    expect(audit.schema.entities[0].columns.map((c) => c.name)).toEqual([
      "id",
      "comment",
      "drop",
      "insert",
      "grant",
      "revoke",
    ]);
    expect(audit.schema.entities[0].columns[1]).toMatchObject({
      type: "TEXT",
      nullable: false,
      comment: "note",
    });
    expect(audit.schema.entities[0].columns[2].defaultValue).toBe("FALSE");
    expect(audit.schema.entities[0].columns[3].defaultValue).toBe("CURRENT_TIMESTAMP");

    const refComment = parseDDL(
      "CREATE TABLE comment (id INT PRIMARY KEY);\nCREATE TABLE t (comment_id INT REFERENCES comment ON DELETE CASCADE, name TEXT);",
    );
    expect(refComment.errors).toHaveLength(0);
    expect(refComment.warnings).toHaveLength(0);
    expect(refComment.schema.entities.map((e) => e.name)).toEqual(["comment", "t"]);
    expect(refComment.schema.entities[1].columns.map((c) => c.name)).toEqual(["comment_id", "name"]);
    expect(refComment.schema.entities[1].columns[0].isForeignKey).toBe(true);

    const grantSet = parseDDL("CREATE TABLE perms (grant SET('r', 'w'));");
    expect(grantSet.errors).toHaveLength(0);
    expect(grantSet.warnings).toHaveLength(0);
    expect(grantSet.schema.entities[0].columns).toHaveLength(1);
    expect(grantSet.schema.entities[0].columns[0]).toMatchObject({ name: "grant", type: "SET('r','w')" });

    const commentIndex = parseDDL(
      "CREATE TABLE users (email TEXT);\nCREATE UNIQUE INDEX comment ON users (email);",
    );
    expect(commentIndex.errors).toHaveLength(0);
    expect(commentIndex.warnings).toHaveLength(0);
    expect(commentIndex.schema.entities[0].columns[0].isUnique).toBe(true);
  });

  it("Item #3: handles truncated ALTER TABLE ADD CONSTRAINT and other truncated ALTER forms without swallowing next statements", () => {
    // Truncated ADD CONSTRAINT before CREATE TABLE
    const r1 = parseDDL("ALTER TABLE t ADD CONSTRAINT\nCREATE TABLE b (id INT);");
    expect(r1.errors).toHaveLength(0);
    expect(r1.alters).toHaveLength(0);
    expect(r1.schema.entities.map((e) => e.name)).toEqual(["b"]);
    expect(r1.warnings).toContainEqual({
      line: 1,
      message: "ALTER TABLE t: unsupported ADD CONSTRAINT skipped",
      snippet: "CONSTRAINT",
    });

    // Truncated ADD CONSTRAINT before COMMENT ON
    const r2 = parseDDL("CREATE TABLE u (id INT);\nALTER TABLE t ADD CONSTRAINT\nCOMMENT ON TABLE u IS 'hi';");
    expect(r2.errors).toHaveLength(0);
    expect(r2.alters).toHaveLength(0);
    expect(r2.schema.entities.map((e) => e.name)).toEqual(["u"]);
    expect(r2.schema.entities[0].comment).toBe("hi");
    expect(r2.warnings).toContainEqual({
      line: 2,
      message: "ALTER TABLE t: unsupported ADD CONSTRAINT skipped",
      snippet: "CONSTRAINT",
    });

    // Truncated ADD CONSTRAINT before ;
    const r3 = parseDDL("ALTER TABLE t ADD CONSTRAINT; CREATE TABLE b (id INT);");
    expect(r3.errors).toHaveLength(0);
    expect(r3.alters).toHaveLength(0);
    expect(r3.schema.entities.map((e) => e.name)).toEqual(["b"]);
    expect(r3.warnings.some((w) => w.message === "ALTER TABLE t: unsupported ADD CONSTRAINT skipped")).toBe(true);

    // Truncated ADD CONSTRAINT at EOF
    const r4 = parseDDL("ALTER TABLE t ADD CONSTRAINT");
    expect(r4.errors).toHaveLength(0);
    expect(r4.alters).toHaveLength(0);
    expect(r4.schema.entities).toHaveLength(0);
    expect(r4.warnings).toContainEqual({
      line: 1,
      message: "ALTER TABLE t: unsupported ADD CONSTRAINT skipped",
      snippet: "CONSTRAINT",
    });

    // Nameless ADD CONSTRAINT UNIQUE
    const r5 = parseDDL("ALTER TABLE t ADD CONSTRAINT UNIQUE (email);");
    expect(r5.errors).toHaveLength(0);
    expect(r5.alters).toEqual([
      { kind: "alterColumn", tableName: "t", columnName: "email", changes: { isUnique: true } },
    ]);
    expect(r5.warnings).toHaveLength(0);

    // Valid nameless ADD CONSTRAINT FOREIGN KEY preserved
    const r6 = parseDDL("ALTER TABLE t ADD CONSTRAINT FOREIGN KEY (user_id) REFERENCES users(id);");
    expect(r6.errors).toHaveLength(0);
    expect(r6.warnings).toHaveLength(0);
    expect(r6.foreignKeys).toHaveLength(1);
    expect(r6.foreignKeys[0]).toMatchObject({
      sourceTable: "t",
      sourceColumn: "user_id",
      targetTable: "users",
      targetColumn: "id",
    });

    // Valid ADD COLUMN literally named `constraint` preserved
    const r7 = parseDDL("ALTER TABLE t ADD COLUMN constraint INT;");
    expect(r7.errors).toHaveLength(0);
    expect(r7.warnings).toHaveLength(0);
    expect(r7.alters).toHaveLength(1);
    expect(r7.alters[0]).toMatchObject({
      kind: "addColumn",
      tableName: "t",
      column: { name: "constraint", type: "INT" },
    });

    // Truncated ADD / ADD COLUMN / DROP COLUMN / MODIFY COLUMN / CHANGE COLUMN before CREATE TABLE
    for (const sql of [
      "ALTER TABLE t ADD\nCREATE TABLE b (id INT);",
      "ALTER TABLE t ADD COLUMN\nCREATE TABLE b (id INT);",
      "ALTER TABLE t DROP COLUMN\nCREATE TABLE b (id INT);",
      "ALTER TABLE t MODIFY COLUMN\nCREATE TABLE b (id INT);",
      "ALTER TABLE t CHANGE COLUMN a\nCREATE TABLE b (id INT);",
    ]) {
      const r = parseDDL(sql);
      expect(r.errors).toHaveLength(0);
      expect(r.alters).toHaveLength(0);
      expect(r.schema.entities.map((e) => e.name)).toEqual(["b"]);
    }
  });
});

describe("Round 4: PG apostrophe comments, single-line cache isolation, X21b/D3, GRANT/REVOKE false-positive resistance & truncated ALTER TABLE", () => {
  it("Defect #1: preserves PG DEFAULT 'C:\\' followed by -- or /* */ comments containing apostrophes (D1A-D1D + variants)", () => {
    const d1aAndD1bCases = [
      "CREATE TABLE config (\n  path TEXT DEFAULT 'C:\\', -- users' home directory\n  active BOOLEAN\n);",
      "CREATE TABLE config (\n  path TEXT DEFAULT 'C:\\', -- users'\n  active BOOLEAN\n);",
      "CREATE TABLE config (\n  path TEXT DEFAULT 'C:\\', -- users' NOT NULL\n  active BOOLEAN\n);",
      "CREATE TABLE config (\n  path TEXT DEFAULT 'C:\\', -- users', active\n  active BOOLEAN\n);",
      "CREATE TABLE config (\n  path TEXT DEFAULT 'C:\\', -- it's ok\n  active BOOLEAN\n);",
      "CREATE TABLE config (\n  path TEXT DEFAULT 'C:\\', /* users' home\n  directory */\n  active BOOLEAN\n);",
      "CREATE TABLE config (\n  path TEXT DEFAULT 'C:\\', /* users' */\n  active BOOLEAN\n);",
    ];

    for (const ddl of d1aAndD1bCases) {
      const res = parseDDL(ddl);
      expect(res.errors, ddl).toHaveLength(0);
      expect(res.warnings, ddl).toHaveLength(0);
      expect(res.schema.entities.map((e) => e.name), ddl).toEqual(["config"]);
      expect(
        res.schema.entities[0].columns.map((c) => ({
          name: c.name,
          type: c.type,
          defaultValue: c.defaultValue,
        })),
        ddl,
      ).toEqual([
        { name: "path", type: "TEXT", defaultValue: "'C:\\'" },
        { name: "active", type: "BOOLEAN", defaultValue: undefined },
      ]);
    }

    // D1C: must not inject phantom `id: UNKNOWN` column from inside block comment
    const d1c = parseDDL(
      "CREATE TABLE config (path TEXT DEFAULT 'C:\\' /* users' path, id */, active BOOLEAN);",
    );
    expect(d1c.errors).toHaveLength(0);
    expect(d1c.warnings).toHaveLength(0);
    expect(d1c.schema.entities.map((e) => e.name)).toEqual(["config"]);
    expect(d1c.schema.entities[0].columns.map((c) => c.name)).toEqual(["path", "active"]);
    expect(d1c.schema.entities[0].columns[0].defaultValue).toBe("'C:\\'");

    // D1D + empty apostrophe comment variant
    for (const ddl of [
      "CREATE TABLE t (a TEXT DEFAULT 'C:\\') -- users' path\nCREATE TABLE u (id INT);",
      "CREATE TABLE t (a TEXT DEFAULT 'C:\\') -- users'\nCREATE TABLE u (id INT);",
    ]) {
      const d1d = parseDDL(ddl);
      expect(d1d.errors, ddl).toHaveLength(0);
      expect(d1d.warnings, ddl).toHaveLength(0);
      expect(d1d.schema.entities.map((e) => e.name), ddl).toEqual(["t", "u"]);
      expect(d1d.schema.entities[0].columns[0].defaultValue).toBe("'C:\\'");
    }

    // CHECK (comment = 'C:\') -- users' note must not falsely enter MySQL COMMENT context
    const checkComment = parseDDL(
      "CREATE TABLE t (comment TEXT, CHECK (comment = 'C:\\')) -- users' note\nCREATE TABLE u (id INT);",
    );
    expect(checkComment.errors).toHaveLength(0);
    expect(checkComment.schema.entities.map((e) => e.name)).toEqual(["t", "u"]);
    expect(checkComment.schema.entities[0].columns.map((c) => c.name)).toEqual(["comment"]);
  });

  it("Defect #2: isolates per-statement dialect caching across ';' (D2A, D2B, and single-line mixed/L5 stress)", () => {
    // D2A (mixed MySQL Stmt 1 + PostgreSQL quoted table Stmt 2)
    const d2a = parseDDL(
      "CREATE TABLE t (a INT COMMENT 'users\\' emails'); CREATE TABLE \"u\" (b TEXT DEFAULT 'a\\''); -- note'); CREATE TABLE v (id INT);",
    );
    expect(d2a.errors).toHaveLength(0);
    expect(d2a.warnings).toHaveLength(0);
    expect(d2a.schema.entities.map((e) => e.name)).toEqual(["t", "u", "v"]);
    expect(d2a.schema.entities[0].columns[0].comment).toBe("users' emails");
    expect(d2a.schema.entities[1].columns[0].defaultValue).toBe("'a\\''); -- note'");

    // D2B
    const d2b = parseDDL(
      "CREATE TABLE t (a INT COMMENT '\\'*/) \\\\\\\\'); CREATE TABLE u (b TEXT DEFAULT '\\\\ ''''\\'':(;--');",
    );
    expect(d2b.errors).toHaveLength(0);
    expect(d2b.warnings).toHaveLength(0);
    expect(d2b.schema.entities.map((e) => e.name)).toEqual(["t", "u"]);
    expect(d2b.schema.entities[0].columns[0].comment).toBe("'*/) \\\\");
    expect(d2b.schema.entities[1].columns[0].defaultValue).toBe("'\\\\ ''''\\'':(;--'");

    // D2-Stress: 500 alternating MySQL + PG statements on a single line (< 500ms)
    const mixSql = (
      "CREATE TABLE t (a INT COMMENT 'users\\' emails'); CREATE TABLE u (b TEXT DEFAULT 'C:\\', c TEXT DEFAULT ' x'); "
    ).repeat(250);
    const startMix = performance.now();
    const mixRes = parseDDL(mixSql);
    expect(performance.now() - startMix).toBeLessThan(500);
    expect(mixRes.errors).toHaveLength(0);
    expect(mixRes.warnings).toHaveLength(0);
    expect(mixRes.schema.entities).toHaveLength(500);
    expect(mixRes.schema.entities[0].columns[0].comment).toBe("users' emails");
    expect(mixRes.schema.entities[1].columns[0].defaultValue).toBe("'C:\\'");
    expect(mixRes.schema.entities[498].columns[0].comment).toBe("users' emails");
    expect(mixRes.schema.entities[499].columns[0].defaultValue).toBe("'C:\\'");

    // L5: 500 MySQL statements + 1 PG tail on a single line (< 500ms)
    const l5Sql =
      "CREATE TABLE t (a INT COMMENT 'users\\' emails'); ".repeat(500) +
      "CREATE TABLE u (b TEXT DEFAULT 'C:\\');";
    const startL5 = performance.now();
    const l5Res = parseDDL(l5Sql);
    expect(performance.now() - startL5).toBeLessThan(500);
    expect(l5Res.errors).toHaveLength(0);
    expect(l5Res.warnings).toHaveLength(0);
    expect(l5Res.schema.entities).toHaveLength(501);
    expect(l5Res.schema.entities[0].columns[0].comment).toBe("users' emails");
    expect(l5Res.schema.entities[499].columns[0].comment).toBe("users' emails");
    expect(l5Res.schema.entities[500].columns[0].defaultValue).toBe("'C:\\'");
  });

  it("Defect #3: parses MySQL COMMENT literals containing '); --' or '); /*' (D3A/X21b, D3B-D3D, table COMMENT =, NO_BACKSLASH_ESCAPES)", () => {
    // D3A (X21b)
    const d3a = parseDDL("CREATE TABLE t (\n  a INT COMMENT 'users\\'); -- note'\n);");
    expect(d3a.errors).toHaveLength(0);
    expect(d3a.warnings).toHaveLength(0);
    expect(d3a.schema.entities.map((e) => e.name)).toEqual(["t"]);
    expect(d3a.schema.entities[0].columns[0].comment).toBe("users'); -- note");

    // D3B
    const d3b = parseDDL(
      "CREATE TABLE t (a INT COMMENT 'users\\' ); -- note'); CREATE TABLE u (b TEXT DEFAULT 'C:\\');",
    );
    expect(d3b.errors).toHaveLength(0);
    expect(d3b.warnings).toHaveLength(0);
    expect(d3b.schema.entities.map((e) => e.name)).toEqual(["t", "u"]);
    expect(d3b.schema.entities[0].columns[0].comment).toBe("users' ); -- note");
    expect(d3b.schema.entities[1].columns[0].defaultValue).toBe("'C:\\'");

    // D3C: preserves Statement 1 AND still reports genuine unterminated literal in Statement 2
    const d3c = parseDDL(
      "CREATE TABLE t (a INT COMMENT 'users\\' ); -- note'); CREATE TABLE u (b INT COMMENT 'unclosed",
    );
    expect(d3c.schema.entities.map((e) => e.name)).toEqual(["t", "u"]);
    expect(d3c.schema.entities[0].columns[0].comment).toBe("users' ); -- note");
    expect(d3c.errors.some((e) => e.message.includes("Unterminated string literal"))).toBe(true);

    // D3D
    const d3d = parseDDL(
      "CREATE TABLE t (a INT COMMENT 'users\\' ); /* note'); CREATE TABLE u (b TEXT DEFAULT 'C:\\');",
    );
    expect(d3d.errors).toHaveLength(0);
    expect(d3d.warnings).toHaveLength(0);
    expect(d3d.schema.entities.map((e) => e.name)).toEqual(["t", "u"]);
    expect(d3d.schema.entities[0].columns[0].comment).toBe("users' ); /* note");
    expect(d3d.schema.entities[1].columns[0].defaultValue).toBe("'C:\\'");

    // Table option COMMENT = 'users\'; -- note'
    const tableComment = parseDDL(
      "CREATE TABLE t (a INT) ENGINE=InnoDB, COMMENT = 'users\\'; -- note'; CREATE TABLE u (b TEXT DEFAULT 'C:\\');",
    );
    expect(tableComment.errors).toHaveLength(0);
    expect(tableComment.warnings).toHaveLength(0);
    expect(tableComment.schema.entities.map((e) => e.name)).toEqual(["t", "u"]);
    expect(tableComment.schema.entities[0].comment).toBe("users'; -- note");
    expect(tableComment.schema.entities[1].columns[0].defaultValue).toBe("'C:\\'");

    // NO_BACKSLASH_ESCAPES inline COMMENT 'C:\'); -- users' note
    const noBs = parseDDL("CREATE TABLE t (a INT COMMENT 'C:\\'); -- users' note");
    expect(noBs.errors).toHaveLength(0);
    expect(noBs.warnings).toHaveLength(0);
    expect(noBs.schema.entities.map((e) => e.name)).toEqual(["t"]);
    expect(noBs.schema.entities[0].columns[0].comment).toBe("C:\\");
  });

  it("Defect #4: eliminates GRANT/REVOKE/DROP/COMMENT ON false positives across CHECK, DEFAULT, subqueries, and ALTER TABLE (D4A-D4W)", () => {
    // D4A
    const d4a = parseDDL("CREATE TABLE perms (grant BOOLEAN, to BOOLEAN, CHECK (grant AND to));");
    expect(d4a.errors).toHaveLength(0);
    expect(d4a.schema.entities.map((e) => e.name)).toEqual(["perms"]);
    expect(d4a.schema.entities[0].columns.map((c) => c.name)).toEqual(["grant", "to"]);
    expect(d4a.warnings.some((w) => w.message.includes("CHECK constraint ignored"))).toBe(true);
    expect(d4a.warnings.some((w) => w.message.includes("statement ended before closing ')'"))).toBe(false);
    expect(d4a.warnings.some((w) => w.message.includes("Unsupported statement"))).toBe(false);

    // D4B
    const d4b = parseDDL("CREATE TABLE perms (revoke BOOLEAN, from BOOLEAN, CHECK (revoke OR from));");
    expect(d4b.errors).toHaveLength(0);
    expect(d4b.schema.entities.map((e) => e.name)).toEqual(["perms"]);
    expect(d4b.schema.entities[0].columns.map((c) => c.name)).toEqual(["revoke", "from"]);
    expect(d4b.warnings.some((w) => w.message.includes("CHECK constraint ignored"))).toBe(true);
    expect(d4b.warnings.some((w) => w.message.includes("statement ended before closing ')'"))).toBe(false);
    expect(d4b.warnings.some((w) => w.message.includes("Unsupported statement"))).toBe(false);

    // D4C
    const d4c = parseDDL(
      "CREATE TABLE perms (grant BOOLEAN, to BOOLEAN, ok BOOLEAN CHECK (grant OR to));",
    );
    expect(d4c.errors).toHaveLength(0);
    expect(d4c.warnings).toHaveLength(0);
    expect(d4c.schema.entities.map((e) => e.name)).toEqual(["perms"]);
    expect(d4c.schema.entities[0].columns.map((c) => c.name)).toEqual(["grant", "to", "ok"]);

    // D4D & D4E (depth > 0 and depth = 0 DEFAULT expressions)
    const d4d = parseDDL(
      "CREATE TABLE perms (grant BOOLEAN, to BOOLEAN, ok BOOLEAN DEFAULT (grant AND to));",
    );
    expect(d4d.errors).toHaveLength(0);
    expect(d4d.warnings).toHaveLength(0);
    expect(d4d.schema.entities.map((e) => e.name)).toEqual(["perms"]);
    expect(d4d.schema.entities[0].columns.map((c) => c.name)).toEqual(["grant", "to", "ok"]);
    expect(d4d.schema.entities[0].columns[2].defaultValue).toBe("(grant AND to)");

    const d4e = parseDDL(
      "CREATE TABLE perms (grant BOOLEAN, to BOOLEAN, ok BOOLEAN DEFAULT grant AND to);",
    );
    expect(d4e.errors).toHaveLength(0);
    expect(d4e.warnings).toHaveLength(0);
    expect(d4e.schema.entities.map((e) => e.name)).toEqual(["perms"]);
    expect(d4e.schema.entities[0].columns[2].defaultValue).toBe("grant AND to");

    // D4F-D4N & D4V-D4W: extended expression & subquery CHECK forms
    const checkCases: Array<{ name: string; ddl: string; expectedCols: string[] }> = [
      {
        name: "D4F: CHECK (grant AND to AND active)",
        ddl: "CREATE TABLE perms (grant BOOLEAN, to BOOLEAN, active BOOLEAN, CHECK (grant AND to AND active));",
        expectedCols: ["grant", "to", "active"],
      },
      {
        name: "D4G: CHECK (revoke OR from OR ok)",
        ddl: "CREATE TABLE perms (revoke BOOLEAN, from BOOLEAN, ok BOOLEAN, CHECK (revoke OR from OR ok));",
        expectedCols: ["revoke", "from", "ok"],
      },
      {
        name: "D4H: CHECK (grant IS to)",
        ddl: "CREATE TABLE perms (grant INT, to INT, CHECK (grant IS to));",
        expectedCols: ["grant", "to"],
      },
      {
        name: "D4H-not-in: CHECK (grant NOT IN (to))",
        ddl: "CREATE TABLE perms (grant INT, to INT, CHECK (grant NOT IN (to)));",
        expectedCols: ["grant", "to"],
      },
      {
        name: "D4I: CHECK (grant SIMILAR TO pattern)",
        ddl: "CREATE TABLE perms (grant TEXT, pattern TEXT, CHECK (grant SIMILAR TO pattern));",
        expectedCols: ["grant", "pattern"],
      },
      {
        name: "D4J: CHECK (grant XOR to XOR ok)",
        ddl: "CREATE TABLE perms (grant BOOLEAN, to BOOLEAN, ok BOOLEAN, CHECK (grant XOR to XOR ok));",
        expectedCols: ["grant", "to", "ok"],
      },
      {
        name: "D4J-like: CHECK (grant LIKE to AND ok)",
        ddl: "CREATE TABLE perms (grant TEXT, to TEXT, ok BOOLEAN, CHECK (grant LIKE to AND ok));",
        expectedCols: ["grant", "to", "ok"],
      },
      {
        name: "D4K: CASE WHEN grant THEN to ELSE ok END",
        ddl: "CREATE TABLE perms (grant BOOLEAN, to BOOLEAN, ok BOOLEAN, CHECK (CASE WHEN grant THEN to ELSE ok END));",
        expectedCols: ["grant", "to", "ok"],
      },
      {
        name: "D4L: SELECT grant AS to FROM u",
        ddl: "CREATE TABLE perms (grant INT, CHECK (EXISTS (SELECT grant AS to FROM u)));",
        expectedCols: ["grant"],
      },
      {
        name: "D4M: SELECT revoke r FROM u WHERE u.id = 1",
        ddl: "CREATE TABLE perms (revoke INT, CHECK (EXISTS (SELECT revoke r FROM u WHERE u.id = 1)));",
        expectedCols: ["revoke"],
      },
      {
        name: "D4N: SELECT a, revoke r FROM u1, u2 WHERE ...",
        ddl: "CREATE TABLE perms (revoke INT, CHECK (EXISTS (SELECT a, revoke r FROM u1, u2 WHERE u1.id = u2.id)));",
        expectedCols: ["revoke"],
      },
      {
        name: "D4V: JOIN comment ON role.id = comment.id",
        ddl: "CREATE TABLE perms (id INT, CHECK (EXISTS (SELECT 1 FROM posts JOIN comment ON role.id = comment.id)));",
        expectedCols: ["id"],
      },
      {
        name: "D4W: JOIN comment ON role AND active",
        ddl: "CREATE TABLE perms (id INT, CHECK (EXISTS (SELECT 1 FROM posts JOIN comment ON role AND active)));",
        expectedCols: ["id"],
      },
    ];

    for (const c of checkCases) {
      const res = parseDDL(c.ddl);
      expect(res.errors, c.name).toHaveLength(0);
      expect(res.schema.entities.map((e) => e.name), c.name).toEqual(["perms"]);
      expect(res.schema.entities[0].columns.map((col) => col.name), c.name).toEqual(c.expectedCols);
      expect(
        res.warnings.some((w) => w.message.includes("statement ended before closing ')'")),
        c.name,
      ).toBe(false);
      expect(
        res.warnings.some((w) => w.message.includes("Unsupported statement")),
        c.name,
      ).toBe(false);
    }

    // D4O-D4U: keyword-named tables/columns in ALTER TABLE and CREATE TABLE
    const d4o = parseDDL("ALTER TABLE grant RENAME TO new_grant;");
    expect(d4o.errors).toHaveLength(0);
    expect(d4o.warnings).toContainEqual(
      expect.objectContaining({
        message: "ALTER TABLE grant: this ALTER form is not supported yet - skipped",
      }),
    );

    const d4p = parseDDL("CREATE TABLE grant (id INT, x INT); ALTER TABLE grant DROP COLUMN x;");
    expect(d4p.errors).toHaveLength(0);
    expect(d4p.warnings).toHaveLength(0);
    expect(d4p.schema.entities[0].columns.map((c) => c.name)).toEqual(["id"]);

    const d4q = parseDDL("CREATE TABLE grant (id INT); ALTER TABLE grant ADD to INT;");
    expect(d4q.errors).toHaveLength(0);
    expect(d4q.warnings).toHaveLength(0);
    expect(d4q.schema.entities[0].columns.map((c) => c.name)).toEqual(["id", "to"]);

    const d4r = parseDDL("CREATE TABLE t (grant INT); ALTER TABLE t CHANGE COLUMN grant select INT;");
    expect(d4r.errors).toHaveLength(0);
    expect(d4r.warnings).toHaveLength(0);
    expect(d4r.schema.entities[0].columns.map((c) => c.name)).toEqual(["select"]);

    const d4s = parseDDL("CREATE TABLE t (grant REFERENCES users(id));");
    expect(d4s.errors).toHaveLength(0);
    expect(d4s.schema.entities.map((e) => e.name)).toEqual(["t"]);
    expect(d4s.warnings.some((w) => w.message.includes("statement ended before closing ')'"))).toBe(false);

    const d4tu = parseDDL("CREATE TABLE t (drop role NOT NULL, grant usage, id INT);");
    expect(d4tu.errors).toHaveLength(0);
    expect(d4tu.warnings).toHaveLength(0);
    expect(d4tu.schema.entities[0].columns.map((c) => c.name)).toEqual(["drop", "grant", "id"]);
  });

  it("Defect #4: preserves valid GRANT/REVOKE/DROP/INSERT/COMMENT ON recovery without false negatives", () => {
    const recoveryCases: Array<{ ddl: string; kw: string }> = [
      { ddl: "CREATE TABLE a (id INT\nGRANT SELECT ON u TO pub;\nCREATE TABLE b (id INT);", kw: "GRANT" },
      { ddl: "CREATE TABLE a (id INT\nGRANT SELECT, INSERT ON u TO pub;\nCREATE TABLE b (id INT);", kw: "GRANT" },
      { ddl: "CREATE TABLE a (id INT\nGRANT ALL PRIVILEGES ON u TO pub;\nCREATE TABLE b (id INT);", kw: "GRANT" },
      { ddl: "CREATE TABLE a (id INT\nGRANT admin_role TO alice;\nCREATE TABLE b (id INT);", kw: "GRANT" },
      { ddl: "CREATE TABLE a (id INT\nGRANT admin_role TO alice, bob WITH ADMIN OPTION;\nCREATE TABLE b (id INT);", kw: "GRANT" },
      { ddl: "CREATE TABLE a (id INT\nGRANT admin_role TO alice@localhost;\nCREATE TABLE b (id INT);", kw: "GRANT" },
      { ddl: "CREATE TABLE a (id INT\nREVOKE admin_role FROM alice;\nCREATE TABLE b (id INT);", kw: "REVOKE" },
      { ddl: "CREATE TABLE a (id INT\nREVOKE admin_role FROM alice CASCADE;\nCREATE TABLE b (id INT);", kw: "REVOKE" },
      { ddl: "CREATE TABLE a (id INT\nREVOKE ALL ON u FROM pub;\nCREATE TABLE b (id INT);", kw: "REVOKE" },
      { ddl: "CREATE TABLE a (id INT\nREVOKE GRANT OPTION FOR SELECT ON u FROM pub;\nCREATE TABLE b (id INT);", kw: "REVOKE" },
      { ddl: "CREATE TABLE a (id INT\nREVOKE ADMIN OPTION FOR admin_role FROM alice;\nCREATE TABLE b (id INT);", kw: "REVOKE" },
      { ddl: "CREATE TABLE a (id INT\nDROP TABLE IF EXISTS x;\nCREATE TABLE b (id INT);", kw: "DROP" },
      { ddl: "CREATE TABLE a (id INT\nINSERT IGNORE INTO x VALUES (1);\nCREATE TABLE b (id INT);", kw: "INSERT" },
    ];

    for (const c of recoveryCases) {
      const res = parseDDL(c.ddl);
      expect(res.errors, c.ddl).toHaveLength(0);
      expect(res.schema.entities.map((e) => e.name), c.ddl).toEqual(["b"]);
      expect(
        res.warnings.some((w) => w.message.includes("statement ended before closing ')'")),
        c.ddl,
      ).toBe(true);
      expect(
        res.warnings.some((w) => w.message.includes(`Unsupported statement starting with '${c.kw}'`)),
        c.ddl,
      ).toBe(true);
    }

    const commentRecovery = parseDDL(
      "CREATE TABLE u (id INT);\nCREATE TABLE a (id INT\nCOMMENT ON TABLE u IS 'hi';",
    );
    expect(commentRecovery.errors).toHaveLength(0);
    expect(commentRecovery.schema.entities.map((e) => e.name)).toEqual(["u"]);
    expect(commentRecovery.schema.entities[0].comment).toBe("hi");
    expect(
      commentRecovery.warnings.some((w) => w.message.includes("statement ended before closing ')'")),
    ).toBe(true);
  });

  it("Truncated ALTER TABLE before ALTER TABLE recovers next statement while preserving ALTER COLUMN / ALTER \"table\" forms", () => {
    const truncated = parseDDL(
      "CREATE TABLE u (id INT);\nALTER TABLE t\nALTER TABLE u ADD COLUMN c INT;",
    );
    expect(truncated.errors).toHaveLength(0);
    expect(truncated.schema.entities.map((e) => e.name)).toEqual(["u"]);
    expect(truncated.schema.entities[0].columns.map((c) => c.name)).toEqual(["id", "c"]);
    expect(
      truncated.warnings.some((w) => w.message.includes("ALTER TABLE t: unsupported operation skipped")),
    ).toBe(true);

    for (const ddl of [
      "ALTER TABLE t ALTER COLUMN c TYPE TEXT;",
      "ALTER TABLE t ALTER col TYPE TEXT;",
      'ALTER TABLE t ALTER "table" TYPE TEXT;',
    ]) {
      const res = parseDDL(ddl);
      expect(res.errors, ddl).toHaveLength(0);
      expect(res.warnings, ddl).toContainEqual(
        expect.objectContaining({
          message: "ALTER TABLE t: this ALTER form is not supported yet - skipped",
        }),
      );
    }
  });
});

describe("Round 5: Statement-scoped Layer 4 disambiguation (Reviewer R4-2, X1-X10, M1-M4, R4-1, D3-N1..N8)", () => {
  it("resolves all 5 m3_reviewer_r4_2 reproducers without phantom table injection or dropped columns", () => {
    // Repro 1: PG multi-line CHECK with `'); CREATE TABLE injected (id INT); x'`
    const r1 = parseDDL(
      "CREATE TABLE t (\n  a TEXT DEFAULT 'C:\\' CHECK (a <> '); CREATE TABLE injected (id INT); x'),\n  b INT\n);",
    );
    expect(r1.errors).toHaveLength(0);
    expect(r1.warnings).toHaveLength(0);
    expect(r1.schema.entities.map((e) => e.name)).toEqual(["t"]);
    expect(r1.schema.entities[0].columns.map((c) => ({ name: c.name, def: c.defaultValue }))).toEqual([
      { name: "a", def: "'C:\\' CHECK(a<>'); CREATE TABLE injected (id INT); x')" },
      { name: "b", def: undefined },
    ]);

    // Repro 2: PG multi-line 2 columns on one line
    const r2 = parseDDL(
      "CREATE TABLE t (\n  a TEXT DEFAULT 'C:\\', b TEXT DEFAULT '); CREATE TABLE injected (id INT); x',\n  c INT\n);",
    );
    expect(r2.errors).toHaveLength(0);
    expect(r2.warnings).toHaveLength(0);
    expect(r2.schema.entities.map((e) => e.name)).toEqual(["t"]);
    expect(r2.schema.entities[0].columns.map((c) => ({ name: c.name, def: c.defaultValue }))).toEqual([
      { name: "a", def: "'C:\\'" },
      { name: "b", def: "'); CREATE TABLE injected (id INT); x'" },
      { name: "c", def: undefined },
    ]);

    // Repro 3: PG semicolon-less X8 variants
    for (const defB of [
      "'); SELECT 1; x'",
      "'); DROP TABLE y; x'",
      "'); CREATE TABLE injected (id INT); x'",
    ]) {
      const r3 = parseDDL(`CREATE TABLE t (a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ${defB})`);
      expect(r3.errors, defB).toHaveLength(0);
      expect(r3.warnings, defB).toHaveLength(0);
      expect(r3.schema.entities.map((e) => e.name), defB).toEqual(["t"]);
      expect(
        r3.schema.entities[0].columns.map((c) => ({ name: c.name, def: c.defaultValue })),
        defB,
      ).toEqual([
        { name: "a", def: "'C:\\'" },
        { name: "b", def: defB },
      ]);
    }

    // Repro 4: MySQL COMMENT single-line & multi-line with trailing `broken'`
    const r4a = parseDDL(
      "CREATE TABLE t (a INT COMMENT 'users\\'); CREATE TABLE injected (id INT); broken');",
    );
    expect(r4a.errors).toHaveLength(0);
    expect(r4a.warnings).toHaveLength(0);
    expect(r4a.schema.entities.map((e) => e.name)).toEqual(["t"]);
    expect(r4a.schema.entities[0].columns[0].comment).toBe("users'); CREATE TABLE injected (id INT); broken");

    const r4b = parseDDL("CREATE TABLE t (a INT COMMENT 'users\\'); SELECT 1; broken');");
    expect(r4b.errors).toHaveLength(0);
    expect(r4b.warnings).toHaveLength(0);
    expect(r4b.schema.entities.map((e) => e.name)).toEqual(["t"]);
    expect(r4b.schema.entities[0].columns[0].comment).toBe("users'); SELECT 1; broken");

    const r4c = parseDDL(
      "CREATE TABLE t (\n  a INT COMMENT 'users\\'); CREATE TABLE injected (id INT); broken',\n  b INT\n);",
    );
    expect(r4c.errors).toHaveLength(0);
    expect(r4c.warnings).toHaveLength(0);
    expect(r4c.schema.entities.map((e) => e.name)).toEqual(["t"]);
    expect(r4c.schema.entities[0].columns.map((c) => c.name)).toEqual(["a", "b"]);
    expect(r4c.schema.entities[0].columns[0].comment).toBe("users'); CREATE TABLE injected (id INT); broken");

    // Repro 5: MySQL multi-statement single line with `--` fake table inside COMMENT
    const r5 = parseDDL(
      "CREATE TABLE t (a INT COMMENT 'users\\'); CREATE TABLE fake (x INT); -- note'); CREATE TABLE u (id INT);",
    );
    expect(r5.errors).toHaveLength(0);
    expect(r5.warnings).toHaveLength(0);
    expect(r5.schema.entities.map((e) => e.name)).toEqual(["t", "u"]);
    expect(r5.schema.entities[0].columns[0].comment).toBe("users'); CREATE TABLE fake (x INT); -- note");
  });

  it("resolves all 10 X1-X10 PG reproducers including cross-module generateDDL(PG) -> parseDDL with hostile column names", () => {
    // X1-X4: Cross-module generateDDL(PG) -> parseDDL with hostile column names + ENUM + trailing-\ DEFAULT
    const crossModuleCases: Array<{ id: string; colName: string; defaultValue: string }> = [
      { id: "X1", colName: "c' ); CREATE TABLE injected_table (id INT); --", defaultValue: "'a\\'" },
      { id: "X2", colName: "c' ); CREATE TABLE injected_table (id INT); /*", defaultValue: "'C:\\'" },
      { id: "X3", colName: "c' , evil_col INT ); --", defaultValue: "'C:\\'" },
      { id: "X4", colName: "c' ); --", defaultValue: "'C:\\'" },
    ];

    for (const c of crossModuleCases) {
      const schema = createSchema({ name: "test" });
      schema.entities = [
        createEntity({
          name: "users",
          columns: [
            createColumn({ name: "id", type: "BIGINT", isPrimaryKey: true, nullable: false }),
            createColumn({ name: c.colName, type: "ENUM('x')", defaultValue: c.defaultValue }),
            createColumn({ name: "after_col", type: "VARCHAR(100)" }),
          ],
        }),
        createEntity({
          name: "audit_log",
          columns: [createColumn({ name: "id", type: "INT", isPrimaryKey: true, nullable: false })],
        }),
      ];

      const pgDdl = generateDDL(schema, { dialect: "postgresql" });
      const parsed = parseDDL(pgDdl);
      expect(parsed.errors, c.id).toHaveLength(0);
      expect(parsed.warnings, c.id).toHaveLength(0);
      expect(parsed.schema.entities.map((e) => e.name), c.id).toEqual(["users", "audit_log"]);
      expect(parsed.schema.entities[0].columns.map((col) => col.name), c.id).toEqual([
        "id",
        c.colName,
        "after_col",
      ]);
      expect(parsed.schema.entities[0].columns[1].defaultValue, c.id).toBe(
        `${c.defaultValue} CHECK(${c.colName}IN('x'))`,
      );
    }

    // X5-X10: Standalone valid multi-line PG DDL
    const standaloneCases: Array<{ id: string; ddl: string; expectedCols: string[]; expectedFirstDef?: string }> = [
      {
        id: "X5",
        ddl: "CREATE TABLE files (\n  id INT PRIMARY KEY,\n  root_dir TEXT DEFAULT 'C:\\' CHECK (label = ' ) -- note'),\n  owner_id INT NOT NULL\n);",
        expectedCols: ["id", "root_dir", "owner_id"],
      },
      {
        id: "X6",
        ddl: "CREATE TABLE files (\n  id INT PRIMARY KEY,\n  root_dir TEXT DEFAULT 'C:\\' CHECK (example <> ' ); CREATE TABLE injected (id INT); --'),\n  owner_id INT NOT NULL\n);",
        expectedCols: ["id", "root_dir", "owner_id"],
      },
      {
        id: "X7",
        ddl: "CREATE TABLE files (\n  id INT PRIMARY KEY,\n  status TEXT CHECK (status IN ('a\\', ' ))) -- note')),\n  owner_id INT NOT NULL\n);",
        expectedCols: ["id", "status", "owner_id"],
      },
      {
        id: "X8",
        ddl: "CREATE TABLE files (\n  a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ' ); CREATE TABLE evil (id INT); --',\n  c INT NOT NULL\n);",
        expectedCols: ["a", "b", "c"],
        expectedFirstDef: "'C:\\'",
      },
      {
        id: "X9",
        ddl: "CREATE TABLE files (\n  a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ' ) -- note',\n  c INT NOT NULL\n);",
        expectedCols: ["a", "b", "c"],
        expectedFirstDef: "'C:\\'",
      },
      {
        id: "X10",
        ddl: "CREATE TABLE files (\n  id INT PRIMARY KEY,\n  root_dir TEXT DEFAULT 'C:\\' CHECK (note <> ' ) /* note'),\n  owner_id INT NOT NULL\n);",
        expectedCols: ["id", "root_dir", "owner_id"],
      },
    ];

    for (const c of standaloneCases) {
      const res = parseDDL(c.ddl);
      expect(res.errors, c.id).toHaveLength(0);
      expect(res.warnings, c.id).toHaveLength(0);
      expect(res.schema.entities.map((e) => e.name), c.id).toEqual(["files"]);
      expect(res.schema.entities[0].columns.map((col) => col.name), c.id).toEqual(c.expectedCols);
      if (c.expectedFirstDef) {
        expect(res.schema.entities[0].columns[0].defaultValue, c.id).toBe(c.expectedFirstDef);
      }
    }
  });

  it("resolves all 8 M1a-M1e & M2-M4 MySQL COMMENT and DEFAULT reproducers cleanly", () => {
    const colCommentCases: Array<{ id: string; ddl: string; expectedComment: string }> = [
      {
        id: "M1a",
        ddl: "CREATE TABLE t (\n  a VARCHAR(100) COMMENT 'users\\' ); CREATE TABLE injected (id INT); --',\n  b INT NOT NULL\n);",
        expectedComment: "users' ); CREATE TABLE injected (id INT); --",
      },
      {
        id: "M1b",
        ddl: "CREATE TABLE t (\n  a VARCHAR(100) COMMENT 'users\\' ); CREATE TABLE injected (id INT); ',\n  b INT NOT NULL\n);",
        expectedComment: "users' ); CREATE TABLE injected (id INT); ",
      },
      {
        id: "M1c",
        ddl: "CREATE TABLE t (\n  a VARCHAR(100) COMMENT 'users\\' ); CREATE TABLE injected (id INT); /*',\n  b INT NOT NULL\n);",
        expectedComment: "users' ); CREATE TABLE injected (id INT); /*",
      },
    ];
    for (const c of colCommentCases) {
      const res = parseDDL(c.ddl);
      expect(res.errors, c.id).toHaveLength(0);
      expect(res.warnings, c.id).toHaveLength(0);
      expect(res.schema.entities.map((e) => e.name), c.id).toEqual(["t"]);
      expect(res.schema.entities[0].columns.map((col) => col.name), c.id).toEqual(["a", "b"]);
      expect(res.schema.entities[0].columns[0].comment, c.id).toBe(c.expectedComment);
    }

    const tableCommentCases: Array<{ id: string; ddl: string; expectedComment: string }> = [
      {
        id: "M1d",
        ddl: "CREATE TABLE t (\n  id INT PRIMARY KEY\n) COMMENT='users\\' ; CREATE TABLE injected (id INT); --';\nCREATE TABLE t2 (id INT);",
        expectedComment: "users' ; CREATE TABLE injected (id INT); --",
      },
      {
        id: "M1e",
        ddl: "CREATE TABLE t (\n  id INT PRIMARY KEY\n) COMMENT='users\\' ; CREATE TABLE injected (id INT); ';\nCREATE TABLE t2 (id INT);",
        expectedComment: "users' ; CREATE TABLE injected (id INT); ",
      },
    ];
    for (const c of tableCommentCases) {
      const res = parseDDL(c.ddl);
      expect(res.errors, c.id).toHaveLength(0);
      expect(res.warnings, c.id).toHaveLength(0);
      expect(res.schema.entities.map((e) => e.name), c.id).toEqual(["t", "t2"]);
      expect(res.schema.entities[0].comment, c.id).toBe(c.expectedComment);
    }

    const myDefaultCases: Array<{ id: string; ddl: string; expectedDef: string }> = [
      {
        id: "M2",
        ddl: "CREATE TABLE t (\n  a VARCHAR(100) DEFAULT 'users\\' ); -- note',\n  b INT NOT NULL\n);",
        expectedDef: "'users\\' ); -- note'",
      },
      {
        id: "M3",
        ddl: "CREATE TABLE t (\n  a VARCHAR(100) DEFAULT 'users\\' ); CREATE TABLE injected (id INT); --',\n  b INT NOT NULL\n);",
        expectedDef: "'users\\' ); CREATE TABLE injected (id INT); --'",
      },
      {
        id: "M4",
        ddl: "CREATE TABLE t (\n  a VARCHAR(100) DEFAULT 'users\\' ); /* note',\n  b INT NOT NULL\n);",
        expectedDef: "'users\\' ); /* note'",
      },
    ];
    for (const c of myDefaultCases) {
      const res = parseDDL(c.ddl);
      expect(res.errors, c.id).toHaveLength(0);
      expect(res.warnings, c.id).toHaveLength(0);
      expect(res.schema.entities.map((e) => e.name), c.id).toEqual(["t"]);
      expect(res.schema.entities[0].columns.map((col) => col.name), c.id).toEqual(["a", "b"]);
      expect(res.schema.entities[0].columns[0].defaultValue, c.id).toBe(c.expectedDef);
    }
  });

  it("preserves all R4-1 PG parenthesized/double-comment apostrophes and SELECT comment = 'C:\\'; -- users';", () => {
    const mlCases = [
      "CREATE TABLE config (\n  path TEXT DEFAULT 'C:\\', -- (for users')\n  active BOOLEAN\n);",
      "CREATE TABLE config (\n  path TEXT DEFAULT 'C:\\', -- (users' data)\n  active BOOLEAN\n);",
      "CREATE TABLE config (\n  path TEXT DEFAULT 'C:\\', -- (users' default)\n  active BOOLEAN\n);",
      "CREATE TABLE config (\n  path TEXT DEFAULT 'C:\\', -- (users' comment)\n  active BOOLEAN\n);",
      "CREATE TABLE config (\n  path TEXT DEFAULT 'C:\\', -- (users' data);\n  active BOOLEAN\n);",
      "CREATE TABLE config (\n  path TEXT DEFAULT 'C:\\', /* (for users')\n  more comment */\n  active BOOLEAN\n);",
      "CREATE TABLE config (\n  path TEXT DEFAULT 'C:\\', -- users' -- note\n  active BOOLEAN\n);",
      "CREATE TABLE config (\n  path TEXT DEFAULT 'C:\\', -- users' /* note\n  active BOOLEAN\n);",
      "CREATE TABLE config (\n  path TEXT DEFAULT 'C:\\', -- users' default -- note\n  active BOOLEAN\n);",
    ];
    for (const ddl of mlCases) {
      const res = parseDDL(ddl);
      expect(res.errors, ddl).toHaveLength(0);
      expect(res.warnings, ddl).toHaveLength(0);
      expect(res.schema.entities.map((e) => e.name), ddl).toEqual(["config"]);
      expect(
        res.schema.entities[0].columns.map((c) => ({ name: c.name, def: c.defaultValue })),
        ddl,
      ).toEqual([
        { name: "path", def: "'C:\\'" },
        { name: "active", def: undefined },
      ]);
    }

    for (const ddl of [
      "CREATE TABLE t (a TEXT DEFAULT 'C:\\') -- (for users')\nCREATE TABLE u (id INT);",
      "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); -- (for users');\nCREATE TABLE u (id INT);",
    ]) {
      const res = parseDDL(ddl);
      expect(res.errors, ddl).toHaveLength(0);
      expect(res.warnings, ddl).toHaveLength(0);
      expect(res.schema.entities.map((e) => e.name), ddl).toEqual(["t", "u"]);
      expect(res.schema.entities[0].columns[0].defaultValue, ddl).toBe("'C:\\'");
    }

    // SELECT comment = 'C:\'; -- users'; must not enter MySQL COMMENT context
    const selectRes = parseDDL("SELECT comment = 'C:\\'; -- users';\nCREATE TABLE u (id INT);");
    expect(selectRes.errors).toHaveLength(0);
    expect(selectRes.schema.entities.map((e) => e.name)).toEqual(["u"]);
  });

  it("resolves all 8 D3-N1..D3-N8 MySQL COMMENT cases including Statement 2 error preservation", () => {
    const d3n1 = parseDDL("CREATE TABLE t (a INT COMMENT 'example: foo\\'); DROP TABLE users; ');");
    expect(d3n1.errors).toHaveLength(0);
    expect(d3n1.warnings).toHaveLength(0);
    expect(d3n1.schema.entities.map((e) => e.name)).toEqual(["t"]);
    expect(d3n1.schema.entities[0].columns[0].comment).toBe("example: foo'); DROP TABLE users; ");

    const d3n2 = parseDDL(
      "CREATE TABLE t (\n  a INT COMMENT 'example: foo\\'); DROP TABLE users; '\n);",
    );
    expect(d3n2.errors).toHaveLength(0);
    expect(d3n2.warnings).toHaveLength(0);
    expect(d3n2.schema.entities.map((e) => e.name)).toEqual(["t"]);
    expect(d3n2.schema.entities[0].columns[0].comment).toBe("example: foo'); DROP TABLE users; ");

    const d3n3 = parseDDL(
      "CREATE TABLE logs (payload TEXT COMMENT 'SQLi test: \\'); DROP TABLE users; --');",
    );
    expect(d3n3.errors).toHaveLength(0);
    expect(d3n3.warnings).toHaveLength(0);
    expect(d3n3.schema.entities.map((e) => e.name)).toEqual(["logs"]);
    expect(d3n3.schema.entities[0].columns[0].comment).toBe("SQLi test: '); DROP TABLE users; --");

    const d3n4 = parseDDL(
      "CREATE TABLE logs (\n  payload TEXT COMMENT 'SQLi test: \\'); DROP TABLE users; --',\n  id INT\n);",
    );
    expect(d3n4.errors).toHaveLength(0);
    expect(d3n4.warnings).toHaveLength(0);
    expect(d3n4.schema.entities.map((e) => e.name)).toEqual(["logs"]);
    expect(d3n4.schema.entities[0].columns.map((c) => c.name)).toEqual(["payload", "id"]);
    expect(d3n4.schema.entities[0].columns[0].comment).toBe("SQLi test: '); DROP TABLE users; --");

    const d3n5 = parseDDL(
      "CREATE TABLE t (a INT COMMENT 'foo\\'); SELECT 1; '); CREATE TABLE u (b TEXT DEFAULT 'C:\\');",
    );
    expect(d3n5.errors).toHaveLength(0);
    expect(d3n5.warnings).toHaveLength(0);
    expect(d3n5.schema.entities.map((e) => e.name)).toEqual(["t", "u"]);
    expect(d3n5.schema.entities[0].columns[0].comment).toBe("foo'); SELECT 1; ");
    expect(d3n5.schema.entities[1].columns[0].defaultValue).toBe("'C:\\'");

    const d3n6 = parseDDL(
      "CREATE TABLE t (a INT) ENGINE=InnoDB COMMENT='example: \\'; SELECT 1; ';",
    );
    expect(d3n6.errors).toHaveLength(0);
    expect(d3n6.warnings).toHaveLength(0);
    expect(d3n6.schema.entities.map((e) => e.name)).toEqual(["t"]);
    expect(d3n6.schema.entities[0].comment).toBe("example: '; SELECT 1; ");

    const d3n7 = parseDDL(
      "CREATE TABLE t (\n  a INT COMMENT 'users\\' ); -- note', -- real sql comment\n  b INT\n);",
    );
    expect(d3n7.errors).toHaveLength(0);
    expect(d3n7.warnings).toHaveLength(0);
    expect(d3n7.schema.entities.map((e) => e.name)).toEqual(["t"]);
    expect(d3n7.schema.entities[0].columns.map((c) => c.name)).toEqual(["a", "b"]);
    expect(d3n7.schema.entities[0].columns[0].comment).toBe("users' ); -- note");

    const d3n8 = parseDDL(
      "CREATE TABLE t (a INT COMMENT 'foo\\'); SELECT 1; --'); CREATE TABLE u (b INT COMMENT 'unclosed",
    );
    expect(d3n8.schema.entities.map((e) => e.name)).toEqual(["t", "u"]);
    expect(d3n8.schema.entities[0].columns[0].comment).toBe("foo'); SELECT 1; --");
    expect(d3n8.errors.some((e) => e.message.includes("Unterminated string literal"))).toBe(true);
  });
});

describe("Round 5: R4-3 CREATE/ALTER/GRANT/REVOKE/DROP/INSERT/COMMENT ON false-positive closure", () => {
  it("R4-3A: closes CREATE/ALTER false positives in CHECK, DEFAULT, column defs, table names, subqueries, TABLESPACE, and skipToNextStatement", () => {
    const checkOrSubqueryCases: Array<{ ddl: string; expectedCols: string[] }> = [
      {
        ddl: 'CREATE TABLE perms ("create" BOOLEAN, "alter" BOOLEAN, CHECK (create OR alter));',
        expectedCols: ["create", "alter"],
      },
      {
        ddl: 'CREATE TABLE perms ("create" BOOLEAN, CHECK (create = true));',
        expectedCols: ["create"],
      },
      {
        ddl: 'CREATE TABLE perms ("alter" BOOLEAN, CHECK (alter = true));',
        expectedCols: ["alter"],
      },
      {
        ddl: 'CREATE TABLE perms ("create" BOOLEAN, "replace" BOOLEAN, CHECK (create OR replace));',
        expectedCols: ["create", "replace"],
      },
      {
        ddl: "CREATE TABLE perms (id INT, CHECK (EXISTS (SELECT 1 FROM a JOIN create temp ON a.id = temp.id)));",
        expectedCols: ["id"],
      },
      {
        ddl: "CREATE TABLE perms (id INT, CHECK (EXISTS (SELECT 1 FROM a JOIN create index ON a.id = index.id)));",
        expectedCols: ["id"],
      },
      {
        ddl: "CREATE TABLE perms (id INT, CHECK (EXISTS (SELECT 1 FROM a JOIN alter role ON a.id = role.id)));",
        expectedCols: ["id"],
      },
    ];
    for (const c of checkOrSubqueryCases) {
      const res = parseDDL(c.ddl);
      expect(res.errors, c.ddl).toHaveLength(0);
      expect(res.schema.entities.map((e) => e.name), c.ddl).toEqual(["perms"]);
      expect(res.schema.entities[0].columns.map((col) => col.name), c.ddl).toEqual(c.expectedCols);
      expect(
        res.warnings.some((w) => w.message.includes("statement ended before closing ')'")),
        c.ddl,
      ).toBe(false);
    }

    const defParen = parseDDL(
      'CREATE TABLE perms ("create" BOOLEAN, "alter" BOOLEAN, ok BOOLEAN DEFAULT (create OR alter));',
    );
    expect(defParen.errors).toHaveLength(0);
    expect(defParen.warnings).toHaveLength(0);
    expect(defParen.schema.entities[0].columns[2].defaultValue).toBe("(create OR alter)");

    const defBare = parseDDL(
      'CREATE TABLE perms ("create" BOOLEAN, "alter" BOOLEAN, ok BOOLEAN DEFAULT create OR alter);',
    );
    expect(defBare.errors).toHaveLength(0);
    expect(defBare.warnings).toHaveLength(0);
    expect(defBare.schema.entities[0].columns[2].defaultValue).toBe("create OR alter");

    const unquotedCols1 = parseDDL("CREATE TABLE t (create BOOLEAN, alter BOOLEAN, create_txt TEXT);");
    expect(unquotedCols1.errors).toHaveLength(0);
    expect(unquotedCols1.warnings).toHaveLength(0);
    expect(unquotedCols1.schema.entities[0].columns.map((c) => c.name)).toEqual([
      "create",
      "alter",
      "create_txt",
    ]);

    const unquotedCols2 = parseDDL("CREATE TABLE t (create TEXT, alter TEXT);");
    expect(unquotedCols2.errors).toHaveLength(0);
    expect(unquotedCols2.warnings).toHaveLength(0);
    expect(unquotedCols2.schema.entities[0].columns.map((c) => c.name)).toEqual(["create", "alter"]);

    const trickyColDefs = parseDDL(
      "CREATE TABLE t (create ENUM('a', 'b'), create user NOT NULL, create table CHECK (id > 0), alter DEFAULT 0, alter system, id INT);",
    );
    expect(trickyColDefs.errors).toHaveLength(0);
    expect(trickyColDefs.warnings).toHaveLength(0);
    expect(trickyColDefs.schema.entities.map((e) => e.name)).toEqual(["t"]);
    expect(trickyColDefs.schema.entities[0].columns).toHaveLength(6);
    expect(trickyColDefs.schema.entities[0].columns[5].name).toBe("id");

    const createTableNamedCreate = parseDDL(
      "CREATE TABLE create (id INT); ALTER TABLE create ADD COLUMN y TEXT;",
    );
    expect(createTableNamedCreate.errors).toHaveLength(0);
    expect(createTableNamedCreate.warnings).toHaveLength(0);
    expect(createTableNamedCreate.schema.entities.map((e) => e.name)).toEqual(["create"]);
    expect(createTableNamedCreate.schema.entities[0].columns.map((c) => c.name)).toEqual(["id", "y"]);

    // Preserves parser.ts:1293 isNextAlterTable for `ALTER TABLE t ALTER role SET DEFAULT 'guest';`
    const alterColNamedRole = parseDDL("ALTER TABLE t ALTER role SET DEFAULT 'guest';");
    expect(alterColNamedRole.errors).toHaveLength(0);
    expect(alterColNamedRole.warnings).toHaveLength(0);
    expect(alterColNamedRole.alters).toEqual([
      { kind: "alterColumn", tableName: "t", columnName: "role", changes: { defaultValue: "'guest'" } },
    ]);

    // Table option TABLESPACE create COMMENT = 'hi'
    const tablespaceCreate = parseDDL("CREATE TABLE t (id INT) TABLESPACE create COMMENT = 'hi';");
    expect(tablespaceCreate.errors).toHaveLength(0);
    expect(tablespaceCreate.warnings).toHaveLength(0);
    expect(tablespaceCreate.schema.entities.map((e) => e.name)).toEqual(["t"]);
    expect(tablespaceCreate.schema.entities[0].comment).toBe("hi");

    // skipToNextStatement must not break out on `FROM create table`
    const skipStmt = parseDDL(
      "ALTER TABLE perms ADD CONSTRAINT chk CHECK (EXISTS (SELECT 1 FROM create table WHERE table.id = 1)); CREATE TABLE u (id INT);",
    );
    expect(skipStmt.errors).toHaveLength(0);
    expect(skipStmt.schema.entities.map((e) => e.name)).toEqual(["u"]);
  });

  it("R4-3B & R4-3C: closes GRANT/REVOKE Form 2 privilege lists, column lists, trailing commas, and JOIN/SELECT traps", () => {
    const tableColCases: Array<{ ddl: string; expectedCols: string[] }> = [
      { ddl: "CREATE TABLE t (grant usage, update BOOLEAN, id INT);", expectedCols: ["grant", "update", "id"] },
      { ddl: "CREATE TABLE t (grant usage, delete BOOLEAN, id INT);", expectedCols: ["grant", "delete", "id"] },
      { ddl: "CREATE TABLE t (grant temp, index INT, id INT);", expectedCols: ["grant", "id"] },
      { ddl: "CREATE TABLE t (grant temp(foo), id INT);", expectedCols: ["grant", "id"] },
      { ddl: "CREATE TABLE t (grant temp(foo), on BOOLEAN, id INT);", expectedCols: ["grant", "on", "id"] },
      {
        ddl: "CREATE TABLE t (grant usage, on BOOLEAN, grant all, to BOOLEAN, revoke all, from BOOLEAN);",
        expectedCols: ["grant", "on", "grant", "to", "revoke", "from"],
      },
      { ddl: "CREATE TABLE t (grant all privileges, id INT);", expectedCols: ["grant", "id"] },
      { ddl: "CREATE TABLE t (grant grant option, id INT);", expectedCols: ["grant", "id"] },
      { ddl: "CREATE TABLE t (grant create table, id INT);", expectedCols: ["grant", "id"] },
    ];
    for (const c of tableColCases) {
      const res = parseDDL(c.ddl);
      expect(res.errors, c.ddl).toHaveLength(0);
      expect(res.schema.entities.map((e) => e.name), c.ddl).toEqual(["t"]);
      expect(res.schema.entities[0].columns.map((col) => col.name), c.ddl).toEqual(c.expectedCols);
      expect(
        res.warnings.some((w) => w.message.includes("statement ended before closing ')'")),
        c.ddl,
      ).toBe(false);
    }

    const subqueryCases = [
      "CREATE TABLE perms (grant INT, CHECK (EXISTS (SELECT grant update, delete FROM u)));",
      "CREATE TABLE perms (revoke INT, CHECK (EXISTS (SELECT a, revoke update, delete FROM u WHERE u.id = 1)));",
      "CREATE TABLE perms (id INT, CHECK (EXISTS (SELECT 1 FROM a JOIN grant temp ON a.id = temp.id)));",
      "CREATE TABLE perms (id INT, CHECK (EXISTS (SELECT 1 FROM a JOIN grant all ON a.id = all.id)));",
      "CREATE TABLE perms (id INT, CHECK (EXISTS (SELECT 1 FROM a JOIN revoke delete ON a.id = delete.id)));",
      "CREATE TABLE perms (id INT, CHECK (EXISTS (SELECT 1 FROM a JOIN public.grant temp ON a.id = temp.id)));",
      "CREATE TABLE perms (id INT, CHECK (EXISTS (SELECT grant select(x) FROM u)));",
      "CREATE TABLE perms (id INT, CHECK (EXISTS (SELECT a, grant select(x) FROM u)));",
    ];
    for (const ddl of subqueryCases) {
      const res = parseDDL(ddl);
      expect(res.errors, ddl).toHaveLength(0);
      expect(res.schema.entities.map((e) => e.name), ddl).toEqual(["perms"]);
      expect(
        res.warnings.some((w) => w.message.includes("statement ended before closing ')'")),
        ddl,
      ).toBe(false);
    }
  });

  it("R4-3D & DROP/INSERT/COMMENT ON: enforces MAX_GRANTEES terminator, tightens ROLE_GRANT_TERMINATOR_WORDS, and closes JOIN/ORDER BY/modifier traps", () => {
    const tables8 = Array.from({ length: 8 }, (_, idx) => `u${idx + 1}`).join(", ");
    const tables70 = Array.from({ length: 70 }, (_, idx) => `u${idx + 1}`).join(", ");
    const r43dCases = [
      `CREATE TABLE perms (revoke INT, CHECK (EXISTS (SELECT a, revoke r FROM ${tables8} WHERE u1.id = 1)));`,
      `CREATE TABLE perms (revoke INT, CHECK (EXISTS (SELECT a, revoke r FROM ${tables70} WHERE u1.id = 1)));`,
      "CREATE TABLE perms (revoke INT, CHECK (EXISTS (SELECT a, revoke r FROM tbl1 create WHERE create.id = 1)));",
      "CREATE TABLE perms (revoke INT, CHECK (EXISTS (SELECT a, revoke r FROM tbl1 comment WHERE comment.id = 1)));",
      "CREATE TABLE perms (revoke INT, CHECK (EXISTS (SELECT a, revoke r FROM tbl1 drop WHERE drop.id = 1)));",
      "CREATE TABLE perms (revoke INT, CHECK (EXISTS (SELECT a, revoke r FROM tbl1 cascade WHERE cascade.id = 1)));",
      "CREATE TABLE perms (revoke INT, CHECK (EXISTS (SELECT a, revoke r FROM tbl1 with WHERE with.id = 1)));",
      "CREATE TABLE perms (revoke INT, CHECK (EXISTS (SELECT a, revoke r FROM tbl1 granted WHERE granted.id = 1)));",
      "CREATE TABLE perms (id INT, CHECK (EXISTS (SELECT 1 FROM a JOIN drop user ON a.id = user.id)));",
      "CREATE TABLE perms (id INT, CHECK (EXISTS (SELECT 1 FROM a JOIN insert ignore ON a.id = ignore.id)));",
      "CREATE TABLE perms (id INT, CHECK (EXISTS (SELECT 1 FROM a STRAIGHT_JOIN grant temp ON a.id = temp.id)));",
      "CREATE TABLE perms (id INT, CHECK (EXISTS (SELECT 1 FROM posts JOIN comment ON role ORDER BY posts.id)));",
      "CREATE TABLE perms (id INT, CHECK (EXISTS (SELECT 1 FROM posts JOIN comment ON role GROUP BY posts.id)));",
      "CREATE TABLE perms (id INT, CHECK (EXISTS (SELECT 1 FROM posts JOIN public.comment ON role.id = comment.id)));",
    ];
    for (const ddl of r43dCases) {
      const res = parseDDL(ddl);
      expect(res.errors, ddl).toHaveLength(0);
      expect(res.schema.entities.map((e) => e.name), ddl).toEqual(["perms"]);
      expect(
        res.warnings.some((w) => w.message.includes("statement ended before closing ')'")),
        ddl,
      ).toBe(false);
    }

    const dropInsertCols = parseDDL(
      "CREATE TABLE t (drop user, drop user CHECK (drop > 0), drop user COMMENT 'note', insert ignore CHECK (insert > 0), id INT);",
    );
    expect(dropInsertCols.errors).toHaveLength(0);
    expect(dropInsertCols.warnings).toHaveLength(0);
    expect(dropInsertCols.schema.entities.map((e) => e.name)).toEqual(["t"]);
    expect(dropInsertCols.schema.entities[0].columns).toHaveLength(5);
    expect(dropInsertCols.schema.entities[0].columns[4].name).toBe("id");
  });

  it("preserves all valid recovery forms without false negatives", () => {
    // Truncated column clauses recovering at CREATE TABLE b
    for (const ddl of [
      "CREATE TABLE a (id INT NOT\nCREATE TABLE b (id INT);",
      "CREATE TABLE a (a TEXT DEFAULT\nCREATE TABLE b (id INT);",
      "CREATE TABLE a (user_id INT, FOREIGN KEY (user_id) REFERENCES\nCREATE TABLE b (id INT);",
      "CREATE TABLE a (id INT, CONSTRAINT\nCREATE TABLE b (id INT);",
    ]) {
      const res = parseDDL(ddl);
      expect(res.errors, ddl).toHaveLength(0);
      expect(res.schema.entities.map((e) => e.name), ddl).toEqual(["b"]);
    }

    // Quoted keyword table name `CREATE TABLE "check" (id INT);` recovers cleanly
    const quotedCheck = parseDDL('CREATE TABLE a (id INT\nCREATE TABLE "check" (id INT);');
    expect(quotedCheck.errors).toHaveLength(0);
    expect(quotedCheck.schema.entities.map((e) => e.name)).toEqual(["check"]);

    // Extended CREATE / ALTER / GRANT / REVOKE / DROP / COMMENT ON recovery forms
    const grantees10 = Array.from({ length: 10 }, (_, i) => `u${i + 1}`).join(", ");
    const grantees32 = Array.from({ length: 32 }, (_, i) => `u${i + 1}`).join(", ");
    const mysqldumpPrivs =
      "SELECT, INSERT, UPDATE, DELETE, CREATE, DROP, REFERENCES, INDEX, ALTER, CREATE TEMPORARY TABLES, LOCK TABLES, EXECUTE, CREATE VIEW, SHOW VIEW, CREATE ROUTINE, ALTER ROUTINE, EVENT, TRIGGER";

    const recoveryCases = [
      "CREATE TABLE a (id INT\nCREATE OR REPLACE VIEW v AS SELECT 1;\nCREATE TABLE b (id INT);",
      "CREATE TABLE a (id INT\nCREATE INDEX ON u (email);\nCREATE TABLE b (id INT);",
      "CREATE TABLE a (id INT\nCREATE GLOBAL TEMPORARY TABLE tmp (id INT);\nCREATE TABLE b (id INT);",
      "CREATE TABLE a (id INT\nALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO pub;\nCREATE TABLE b (id INT);",
      "CREATE TABLE a (id INT\nALTER SYSTEM SET work_mem = '64MB';\nCREATE TABLE b (id INT);",
      "CREATE TABLE a (id INT\nGRANT SELECT (id, name), UPDATE (name) ON u TO pub;\nCREATE TABLE b (id INT);",
      "CREATE TABLE a (id INT\nGRANT ALL PRIVILEGES ON *.* TO root@localhost;\nCREATE TABLE b (id INT);",
      `CREATE TABLE a (id INT\nGRANT ${mysqldumpPrivs} ON mydb.* TO 'app'@'localhost';\nCREATE TABLE b (id INT);`,
      "CREATE TABLE a (id INT\nREVOKE ALL PRIVILEGES, GRANT OPTION FROM alice;\nCREATE TABLE b (id INT);",
      `CREATE TABLE a (id INT\nGRANT admin_role TO ${grantees10};\nCREATE TABLE b (id INT);`,
      `CREATE TABLE a (id INT\nGRANT admin_role TO ${grantees32};\nCREATE TABLE b (id INT);`,
      "CREATE TABLE a (id INT\nGRANT role1, role2 TO alice, bob WITH ADMIN OPTION;\nCREATE TABLE b (id INT);",
      "CREATE TABLE a (id INT\nGRANT admin_role TO 'alice'@'localhost';\nCREATE TABLE b (id INT);",
      "CREATE TABLE a (id INT\nREVOKE admin_role FROM alice\nCREATE TABLE b (id INT);",
      "CREATE TABLE a (id INT\nDROP TEMPORARY TABLE IF EXISTS tmp;\nCREATE TABLE b (id INT);",
      "CREATE TABLE a (id INT\nCOMMENT ON MATERIALIZED VIEW mv IS 'hi';\nCREATE TABLE b (id INT);",
    ];

    for (const ddl of recoveryCases) {
      const res = parseDDL(ddl);
      expect(res.errors, ddl).toHaveLength(0);
      expect(res.schema.entities.some((e) => e.name === "b"), ddl).toBe(true);
      expect(
        res.warnings.some((w) => w.message.includes("statement ended before closing ')'")),
        ddl,
      ).toBe(true);
    }
  });
});

describe("Round 6: tokenizer.ts Phase 2 sync, cacheEndForWinner, COMMENT ON, block-comment symmetry, inline MySQL COMMENT, multi-line [...], and parenDepth reset", () => {
  it("Items #1 & #2: resolves all P2-1..P2-10, R5-BUG1A..K, Reviewer 1 PG/MySQL/#9, R5-BUG1M1..M3, and semicolon-less cacheEndForWinner isolation", () => {
    // P2-1..P2-10, R5-BUG1A..K, Reviewer 1 PG #1..#8
    const pgCases: Array<{ id: string; ddl: string; expectedEntities: string[]; expectedFirstDef?: string }> = [
      {
        id: "P2-1",
        ddl: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); CREATE TABLE u (b TEXT DEFAULT ');');",
        expectedEntities: ["t", "u"],
        expectedFirstDef: "'C:\\'",
      },
      {
        id: "P2-2",
        ddl: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); CREATE TABLE u (b TEXT DEFAULT ') CREATE TABLE v (id INT)');",
        expectedEntities: ["t", "u"],
        expectedFirstDef: "'C:\\'",
      },
      {
        id: "P2-3",
        ddl: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); CREATE TABLE u (b TEXT DEFAULT ' ) --', c INT);",
        expectedEntities: ["t", "u"],
        expectedFirstDef: "'C:\\'",
      },
      {
        id: "P2-4",
        ddl: "CREATE TABLE t (a TEXT); ALTER TABLE t ALTER COLUMN a SET DEFAULT 'C:\\'; CREATE TABLE u (b TEXT DEFAULT ';', c INT);",
        expectedEntities: ["t", "u"],
      },
      {
        id: "P2-5",
        ddl: "SELECT 'C:\\'; CREATE TABLE u (b TEXT DEFAULT ';', c INT);",
        expectedEntities: ["u"],
      },
      {
        id: "P2-6",
        ddl: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); CREATE TABLE u (b TEXT DEFAULT ');',\n  c INT\n);",
        expectedEntities: ["t", "u"],
        expectedFirstDef: "'C:\\'",
      },
      {
        id: "P2-7",
        ddl: "CREATE TABLE t (a TEXT DEFAULT 'C:\\') CREATE TABLE u (b TEXT DEFAULT ') CREATE TABLE v (id INT)');",
        expectedEntities: ["t", "u"],
        expectedFirstDef: "'C:\\'",
      },
      {
        id: "P2-8",
        ddl: "SELECT 'C:\\'; CREATE TABLE u (b TEXT DEFAULT ' CREATE TABLE v (id INT)');",
        expectedEntities: ["u"],
      },
      {
        id: "P2-9",
        ddl: "SELECT 'C:\\'; CREATE TABLE u (b TEXT DEFAULT ' ALTER TABLE x ADD c INT');",
        expectedEntities: ["u"],
      },
      {
        id: "P2-10",
        ddl: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); CREATE TABLE u (b TEXT CHECK (b <> ');'), c INT);",
        expectedEntities: ["t", "u"],
        expectedFirstDef: "'C:\\'",
      },
      {
        id: "R5-BUG1A",
        ddl: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); CREATE TABLE u (b TEXT DEFAULT ' ) -- note', c INT);",
        expectedEntities: ["t", "u"],
        expectedFirstDef: "'C:\\'",
      },
      {
        id: "R5-BUG1B",
        ddl: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); CREATE TABLE u (b TEXT DEFAULT ' ); CREATE TABLE injected (id INT); ', c INT);",
        expectedEntities: ["t", "u"],
        expectedFirstDef: "'C:\\'",
      },
      {
        id: "R5-BUG1C",
        ddl: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); CREATE TABLE u (b TEXT DEFAULT ' ); SELECT 1; ', c INT);",
        expectedEntities: ["t", "u"],
        expectedFirstDef: "'C:\\'",
      },
      {
        id: "R5-BUG1D",
        ddl: "CREATE TABLE t (a TEXT DEFAULT 'C:\\') CREATE TABLE u (b TEXT DEFAULT ' ) -- note', c INT);",
        expectedEntities: ["t", "u"],
        expectedFirstDef: "'C:\\'",
      },
      {
        id: "R5-BUG1E",
        ddl: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); CREATE TABLE u (b TEXT DEFAULT ' ); ', c INT);",
        expectedEntities: ["t", "u"],
        expectedFirstDef: "'C:\\'",
      },
      {
        id: "R5-BUG1F",
        ddl: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); CREATE TABLE u (b TEXT CHECK (b <> ' ); CREATE TABLE injected (id INT); '), c INT);",
        expectedEntities: ["t", "u"],
        expectedFirstDef: "'C:\\'",
      },
      {
        id: "R5-BUG1H",
        ddl: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); CREATE TABLE u (b TEXT DEFAULT ' ); -- note', c INT);",
        expectedEntities: ["t", "u"],
        expectedFirstDef: "'C:\\'",
      },
      {
        id: "R5-BUG1I",
        ddl: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); CREATE TABLE u (b TEXT DEFAULT ' ) -- note'); CREATE TABLE v (id INT);",
        expectedEntities: ["t", "u", "v"],
        expectedFirstDef: "'C:\\'",
      },
      {
        id: "R5-BUG1J",
        ddl: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); CREATE TABLE u (b TEXT DEFAULT ' ); '); CREATE TABLE v (id INT);",
        expectedEntities: ["t", "u", "v"],
        expectedFirstDef: "'C:\\'",
      },
      {
        id: "R5-BUG1K",
        ddl: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); CREATE TABLE u (b TEXT CHECK (b IN (' ); ', 'ok')), c INT);",
        expectedEntities: ["t", "u"],
        expectedFirstDef: "'C:\\'",
      },
      {
        id: "Rev1-PG-ENUM",
        ddl: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); CREATE TABLE u (b ENUM(' ); ', 'ok'));",
        expectedEntities: ["t", "u"],
        expectedFirstDef: "'C:\\'",
      },
      {
        id: "Rev1-PG-CMT",
        ddl: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); CREATE TABLE u (b INT COMMENT ' ); ');",
        expectedEntities: ["t", "u"],
        expectedFirstDef: "'C:\\'",
      },
    ];
    for (const c of pgCases) {
      const res = parseDDL(c.ddl);
      expect(res.errors, c.id).toHaveLength(0);
      expect(res.schema.entities.map((e) => e.name), c.id).toEqual(c.expectedEntities);
      if (c.expectedFirstDef) {
        expect(res.schema.entities[0].columns[0].defaultValue, c.id).toBe(c.expectedFirstDef);
      }
    }

    // Reviewer 1 MySQL #1..#5 & R5-BUG1M1..M3
    const mysqlCases: Array<{ id: string; ddl: string; expectedCmt?: string; expectedDef?: string }> = [
      {
        id: "Rev1-My-1",
        ddl: "CREATE TABLE t (a INT COMMENT 'users\\' emails'); CREATE TABLE u (b TEXT DEFAULT ' ); ');",
        expectedCmt: "users' emails",
      },
      {
        id: "Rev1-My-2",
        ddl: "CREATE TABLE t (a INT COMMENT 'users\\' emails'); CREATE TABLE u (b TEXT DEFAULT ' ); -- note');",
        expectedCmt: "users' emails",
      },
      {
        id: "Rev1-My-3",
        ddl: "CREATE TABLE t (a INT COMMENT 'users\\' emails'); CREATE TABLE u (b INT COMMENT ' ); ');",
        expectedCmt: "users' emails",
      },
      {
        id: "Rev1-My-4",
        ddl: "CREATE TABLE t (a INT COMMENT 'users\\' emails'); CREATE TABLE u (b ENUM(' ); ', 'ok'));",
        expectedCmt: "users' emails",
      },
      {
        id: "Rev1-My-5",
        ddl: "CREATE TABLE t (a TEXT DEFAULT 'users\\' info'); CREATE TABLE u (b TEXT DEFAULT ' ); ');",
        expectedDef: "'users\\' info'",
      },
      {
        id: "R5-BUG1M1",
        ddl: "CREATE TABLE t (a INT COMMENT 'foo\\' + (1 + ', b INT); CREATE TABLE u (c INT, \"x' )) --\" TEXT, d INT);",
        expectedCmt: "foo' + (1 + ",
      },
      {
        id: "R5-BUG1M2",
        ddl: "CREATE TABLE t (a INT COMMENT 'foo\\' + (1 + ', b INT); CREATE TABLE u (c INT, \"x' )); CREATE TABLE injected (id INT); \" TEXT, d INT);",
        expectedCmt: "foo' + (1 + ",
      },
      {
        id: "R5-BUG1M3",
        ddl: "CREATE TABLE t (a INT COMMENT 'foo\\' + (1 + ', b INT); CREATE TABLE u (c TEXT DEFAULT ' )); ', d INT);",
        expectedCmt: "foo' + (1 + ",
      },
    ];
    for (const c of mysqlCases) {
      const res = parseDDL(c.ddl);
      expect(res.errors, c.id).toHaveLength(0);
      expect(res.warnings, c.id).toHaveLength(0);
      expect(res.schema.entities.map((e) => e.name), c.id).toEqual(["t", "u"]);
      if (c.expectedCmt !== undefined) {
        expect(res.schema.entities[0].columns[0].comment, c.id).toBe(c.expectedCmt);
      }
      if (c.expectedDef !== undefined) {
        expect(res.schema.entities[0].columns[0].defaultValue, c.id).toBe(c.expectedDef);
      }
    }

    // Reviewer 1 #9: Mixed PG Stmt 1 + MySQL Stmt 2 COMMENT
    const rev1Num9 = parseDDL(
      "CREATE TABLE t (a TEXT DEFAULT 'C:\\') CREATE TABLE u (b TEXT DEFAULT ' ) ; ', c INT COMMENT 'users\\' ok');",
    );
    expect(rev1Num9.errors).toHaveLength(0);
    expect(rev1Num9.warnings).toHaveLength(0);
    expect(rev1Num9.schema.entities.map((e) => e.name)).toEqual(["t", "u"]);
    expect(rev1Num9.schema.entities[0].columns[0].defaultValue).toBe("'C:\\'");
    expect(rev1Num9.schema.entities[1].columns[1].comment).toBe("users' ok");

    // Item #2: cacheEndForWinner must isolate Statement 1 PG decision from Statement 2 MySQL COMMENT
    const item2 = parseDDL(
      "CREATE TABLE \"t\" (a TEXT DEFAULT 'C:\\') CREATE TABLE u (b TEXT DEFAULT ' ) -- note', c INT COMMENT 'a\\'); -- x');",
    );
    expect(item2.errors).toHaveLength(0);
    expect(item2.warnings).toHaveLength(0);
    expect(item2.schema.entities.map((e) => e.name)).toEqual(["t", "u"]);
    expect(item2.schema.entities[0].columns[0].defaultValue).toBe("'C:\\'");
    expect(item2.schema.entities[1].columns[1].comment).toBe("a'); -- x");
  });

  it("Item #3a: handles all 13+ PostgreSQL COMMENT ON targets without dropping t2 or executing commented-out injected tables", () => {
    const targets = [
      "COMMENT ON VIEW v",
      "COMMENT ON INDEX idx_a",
      "COMMENT ON SCHEMA s",
      "COMMENT ON TYPE my_type",
      "COMMENT ON SEQUENCE seq_a",
      "COMMENT ON TRIGGER trig_a",
      "COMMENT ON TRIGGER trig_a ON orders",
      "COMMENT ON FUNCTION fn_a",
      "COMMENT ON FUNCTION public.fn_a(int, varchar(20))",
      "COMMENT ON PROCEDURE proc_a(int)",
      "COMMENT ON DATABASE mydb",
      "COMMENT ON DOMAIN email_dom",
      "COMMENT ON ROLE app_role",
      "COMMENT ON EXTENSION pgcrypto",
      "COMMENT ON POLICY p_read ON orders",
      "COMMENT ON RULE r_ins ON orders",
      "COMMENT ON CONSTRAINT fk_a ON orders",
      "COMMENT ON CONSTRAINT chk_pos ON DOMAIN email_dom",
      "COMMENT ON MATERIALIZED VIEW mv_sales",
      "COMMENT ON FOREIGN TABLE ft_ext",
      "COMMENT ON EVENT TRIGGER ev_ddl",
    ];

    for (const prefix of targets) {
      const keepRes = parseDDL(`${prefix} IS 'C:\\'; CREATE TABLE t2 (id INT PRIMARY KEY); -- users'`);
      expect(keepRes.errors, `${prefix} keep`).toHaveLength(0);
      expect(keepRes.schema.entities.map((e) => e.name), `${prefix} keep`).toEqual(["t2"]);

      const injectRes = parseDDL(`${prefix} IS 'C:\\'; -- users'; CREATE TABLE injected (id INT);`);
      expect(injectRes.errors, `${prefix} inject`).toHaveLength(0);
      expect(injectRes.schema.entities, `${prefix} inject`).toHaveLength(0);
    }
  });

  it("Item #3b: preserves 2-statement PG DDL with trailing -- (F1-5..F1-9, F1-10_note, R5-4b) and single-line MySQL DEFAULT non-regressions", () => {
    const pgTrailingDashCases: Array<{ id: string; ddl: string; expectedEntities: string[] }> = [
      {
        id: "F1-5",
        ddl: "CREATE TABLE t1 (a TEXT DEFAULT 'C:\\'); CREATE TABLE t2 (id INT PRIMARY KEY); -- (users')",
        expectedEntities: ["t1", "t2"],
      },
      {
        id: "F1-5-ML",
        ddl: "CREATE TABLE t1 (a TEXT DEFAULT 'C:\\'); CREATE TABLE t2 (id INT PRIMARY KEY); -- (users')\nCREATE TABLE t3 (id INT);",
        expectedEntities: ["t1", "t2", "t3"],
      },
      {
        id: "F1-6",
        ddl: "CREATE TABLE t1 (id INT PRIMARY KEY);\nALTER TABLE t1 ADD COLUMN root TEXT DEFAULT 'C:\\'; CREATE TABLE t2 (id INT PRIMARY KEY); -- users'",
        expectedEntities: ["t1", "t2"],
      },
      {
        id: "F1-7",
        ddl: "CREATE TABLE t1 (a TEXT);\nALTER TABLE t1 ALTER COLUMN a SET DEFAULT 'C:\\'; CREATE TABLE t2 (id INT PRIMARY KEY); -- users'",
        expectedEntities: ["t1", "t2"],
      },
      {
        id: "F1-8",
        ddl: "UPDATE users SET comment = 'C:\\'; CREATE TABLE orders (id INT PRIMARY KEY); -- users' AND note",
        expectedEntities: ["orders"],
      },
      {
        id: "F1-9",
        ddl: "SET app.root = 'C:\\'; CREATE TABLE t2 (id INT PRIMARY KEY); -- users'",
        expectedEntities: ["t2"],
      },
      {
        id: "R5-4b-NEW-PG-2",
        ddl: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); CREATE TABLE u (b INT); -- (for users')",
        expectedEntities: ["t", "u"],
      },
      {
        id: "R5-4b-NEW-PG-3",
        ddl: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); CREATE TABLE u (b INT); -- note: users' )",
        expectedEntities: ["t", "u"],
      },
      {
        id: "R5-4b-NEW-PG-16",
        ddl: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); SELECT 1; -- (users')",
        expectedEntities: ["t"],
      },
    ];
    for (const c of pgTrailingDashCases) {
      const res = parseDDL(c.ddl);
      expect(res.errors, c.id).toHaveLength(0);
      expect(res.schema.entities.map((e) => e.name), c.id).toEqual(c.expectedEntities);
    }

    // F1-10_note: multi-line PG DEFAULT 'C:\', -- users' ); CREATE TABLE injected
    const f110 = parseDDL(
      "CREATE TABLE files (\n  id INT PRIMARY KEY,\n  root_dir TEXT DEFAULT 'C:\\', -- users' ); CREATE TABLE injected (id INT,\n  owner_id INT NOT NULL\n);",
    );
    expect(f110.errors).toHaveLength(0);
    expect(f110.warnings).toHaveLength(0);
    expect(f110.schema.entities.map((e) => e.name)).toEqual(["files"]);
    expect(f110.schema.entities[0].columns.map((c) => c.name)).toEqual(["id", "root_dir", "owner_id"]);

    // Non-regression: MY-SL-DEF & MY-REV-3
    const mySlDef = parseDDL(
      "CREATE TABLE `t` (a VARCHAR(100) DEFAULT 'users\\' ); -- note'); CREATE TABLE u (id INT);",
    );
    expect(mySlDef.errors).toHaveLength(0);
    expect(mySlDef.warnings).toHaveLength(0);
    expect(mySlDef.schema.entities.map((e) => e.name)).toEqual(["t", "u"]);
    expect(mySlDef.schema.entities[0].columns[0].defaultValue).toBe("'users\\' ); -- note'");

    const myRev3 = parseDDL(
      "CREATE TABLE `t` (a VARCHAR(100) DEFAULT 'users\\' ); -- note'); CREATE TABLE u (b INT);",
    );
    expect(myRev3.errors).toHaveLength(0);
    expect(myRev3.warnings).toHaveLength(0);
    expect(myRev3.schema.entities.map((e) => e.name)).toEqual(["t", "u"]);
  });

  it("Item #3c: enforces symmetric multi-line & dash-swallowing block-comment checks (F2-1..F2-4, R5-BUG1G, F2-5_mysql, decoy /* -- */)", () => {
    const pgBlockCases: Array<{ id: string; ddl: string; expectedTable: string; expectedCols: string[] }> = [
      {
        id: "F2-1",
        ddl: "CREATE TABLE files (\n  id INT PRIMARY KEY,\n  root_dir TEXT DEFAULT 'C:\\' CHECK (note <> ' ); CREATE TABLE injected (id INT /*'),\n  -- owner reference\n  owner_id INT NOT NULL /* fk */\n);",
        expectedTable: "files",
        expectedCols: ["id", "root_dir", "owner_id"],
      },
      {
        id: "F2-2",
        ddl: "CREATE TABLE files (\n  id INT PRIMARY KEY,\n  root_dir TEXT DEFAULT 'C:\\' CHECK (note <> ' , evil_col INT /*'),\n  -- owner reference\n  owner_id INT NOT NULL /* fk */\n);",
        expectedTable: "files",
        expectedCols: ["id", "root_dir", "owner_id"],
      },
      {
        id: "F2-3",
        ddl: "CREATE TABLE files (\n  a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ' ); CREATE TABLE injected (id INT /*',\n  -- normal comment\n  c INT NOT NULL /* note */\n);",
        expectedTable: "files",
        expectedCols: ["a", "b", "c"],
      },
      {
        id: "F2-4",
        ddl: "CREATE TABLE files (\n  id INT PRIMARY KEY,\n  root_dir TEXT DEFAULT 'C:\\' CHECK (note <> ' ); CREATE TABLE injected (id INT /*'),\n  owner_id INT NOT NULL -- trailing comment */\n);",
        expectedTable: "files",
        expectedCols: ["id", "root_dir", "owner_id"],
      },
      {
        id: "R5-BUG1G",
        ddl: "CREATE TABLE t (\n  a TEXT DEFAULT 'C:\\' CHECK (x <> ' ); CREATE TABLE injected ( /*'),\n  b INT -- real comment\n  /* */\n);",
        expectedTable: "t",
        expectedCols: ["a", "b"],
      },
      {
        id: "DECOY-BLOCK-PG",
        ddl: "CREATE TABLE t (\n  a TEXT DEFAULT 'C:\\' /* -- decoy */ CHECK (x <> ' ); CREATE TABLE injected ( /*'),\n  b INT -- real comment\n  /* */\n);",
        expectedTable: "t",
        expectedCols: ["a", "b"],
      },
    ];
    for (const c of pgBlockCases) {
      const res = parseDDL(c.ddl);
      expect(res.errors, c.id).toHaveLength(0);
      expect(res.warnings, c.id).toHaveLength(0);
      expect(res.schema.entities.map((e) => e.name), c.id).toEqual([c.expectedTable]);
      expect(res.schema.entities[0].columns.map((col) => col.name), c.id).toEqual(c.expectedCols);
    }

    const mysqlBlockCases: Array<{ id: string; ddl: string }> = [
      {
        id: "F2-5_mysql",
        ddl: "CREATE TABLE t (\n  a VARCHAR(100) DEFAULT 'users\\' ); CREATE TABLE injected (id INT /*',\n  -- normal comment\n  b INT NOT NULL /* fk */\n) ENGINE=InnoDB;",
      },
      {
        id: "F2-5_mysql_no_dash",
        ddl: "CREATE TABLE t (\n  a VARCHAR(100) DEFAULT 'users\\' ); CREATE TABLE injected (id INT /*',\n  b INT NOT NULL /* fk */\n) ENGINE=InnoDB;",
      },
      {
        id: "F2-5_mysql_COL",
        ddl: "CREATE TABLE t (\n  a VARCHAR(100) DEFAULT 'users\\' , evil_col INT /*',\n  -- normal comment\n  b INT NOT NULL /* fk */\n) ENGINE=InnoDB;",
      },
      {
        id: "DECOY-BLOCK-MYSQL",
        ddl: "CREATE TABLE t (\n  a VARCHAR(100) /* -- decoy */ DEFAULT 'users\\' ); CREATE TABLE injected (id INT /*',\n  -- real comment\n  b INT NOT NULL /* fk */\n) ENGINE=InnoDB;",
      },
    ];
    for (const c of mysqlBlockCases) {
      const res = parseDDL(c.ddl);
      expect(res.errors, c.id).toHaveLength(0);
      expect(res.warnings, c.id).toHaveLength(0);
      expect(res.schema.entities.map((e) => e.name), c.id).toEqual(["t"]);
      expect(res.schema.entities[0].columns.map((col) => col.name), c.id).toEqual(["a", "b"]);
    }
  });

  it("Item #4: restricts isInlineMySqlCommentContext COMMENT = to CREATE/ALTER TABLE while preserving all valid MySQL table COMMENT forms", () => {
    // F3-3 & F3-4 & INSERT INTO ... SET & CREATE TABLE ... AS SELECT
    const f33 = parseDDL(
      "UPDATE users SET name = 'a', comment = 'C:\\'; CREATE TABLE orders (id INT PRIMARY KEY); -- users' AND note",
    );
    expect(f33.errors).toHaveLength(0);
    expect(f33.schema.entities.map((e) => e.name)).toEqual(["orders"]);

    const f34 = parseDDL(
      "UPDATE users SET name = 'a', comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);",
    );
    expect(f34.errors).toHaveLength(0);
    expect(f34.schema.entities).toHaveLength(0);

    const f34NoComma = parseDDL(
      "UPDATE users SET comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);",
    );
    expect(f34NoComma.errors).toHaveLength(0);
    expect(f34NoComma.schema.entities).toHaveLength(0);

    const insertSetInject = parseDDL(
      "INSERT INTO users SET a = 1, comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);",
    );
    expect(insertSetInject.errors).toHaveLength(0);
    expect(insertSetInject.schema.entities).toHaveLength(0);

    const ctasSelect = parseDDL(
      "CREATE TABLE t AS SELECT a, comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);",
    );
    expect(ctasSelect.errors).toHaveLength(0);
    expect(ctasSelect.schema.entities.some((e) => e.name === "injected")).toBe(false);

    // Valid MySQL CREATE/ALTER TABLE ... COMMENT = preserved
    const validCreate = parseDDL(
      "CREATE TABLE t (a INT) ENGINE=InnoDB, COMMENT = 'users\\'; -- note'; CREATE TABLE u (b TEXT DEFAULT 'C:\\');",
    );
    expect(validCreate.errors).toHaveLength(0);
    expect(validCreate.warnings).toHaveLength(0);
    expect(validCreate.schema.entities.map((e) => e.name)).toEqual(["t", "u"]);
    expect(validCreate.schema.entities[0].comment).toBe("users'; -- note");
    expect(validCreate.schema.entities[1].columns[0].defaultValue).toBe("'C:\\'");

    const validGlobalTemp = parseDDL(
      "CREATE GLOBAL TEMPORARY TABLE tmp (a INT) ENGINE=InnoDB, COMMENT = 'users\\'; -- note'; CREATE TABLE u (id INT);",
    );
    expect(validGlobalTemp.errors).toHaveLength(0);
    expect(validGlobalTemp.warnings).toHaveLength(0);
    expect(validGlobalTemp.schema.entities.map((e) => e.name)).toEqual(["u"]);

    const validAlterCases = [
      "CREATE TABLE t (a INT); ALTER TABLE t COMMENT = 'users\\'; -- note';",
      "CREATE TABLE t (a INT); ALTER TABLE t ENGINE=InnoDB, COMMENT = 'users\\'; -- note';",
      "CREATE TABLE t (a INT, x INT); ALTER TABLE t DROP COLUMN x, COMMENT = 'users\\'; -- note';",
      "CREATE TABLE select (a INT); ALTER TABLE select COMMENT = 'users\\'; -- note';",
    ];
    for (const ddl of validAlterCases) {
      const res = parseDDL(ddl);
      expect(res.errors, ddl).toHaveLength(0);
      expect(res.schema.entities).toHaveLength(1);
    }

    // CREATE TABLE ... COMMENT = '...' followed by PG UPDATE / SELECT (semicolon-delimited & semicolon-less)
    const semiUpdate = parseDDL(
      "CREATE TABLE t (a INT) COMMENT = 'users\\'; -- note';\nUPDATE u SET a = 1::int, comment = 'C:\\'; -- x'; CREATE TABLE injected (id INT);",
    );
    expect(semiUpdate.errors).toHaveLength(0);
    expect(semiUpdate.schema.entities.map((e) => e.name)).toEqual(["t"]);
    expect(semiUpdate.schema.entities[0].comment).toBe("users'; -- note");

    const nosemiUpdate = parseDDL(
      "CREATE TABLE t (a INT) COMMENT = 'users\\'; -- note'\nUPDATE u SET a = 1::int, comment = 'C:\\'; -- x'; CREATE TABLE injected (id INT);",
    );
    expect(nosemiUpdate.errors).toHaveLength(0);
    expect(nosemiUpdate.schema.entities.map((e) => e.name)).toEqual(["t"]);

    const nosemiSelect = parseDDL(
      "CREATE TABLE t (a INT) COMMENT = 'users\\'; -- note'\nSELECT a::text, comment = 'C:\\'; -- x'; CREATE TABLE injected (id INT);",
    );
    expect(nosemiSelect.errors).toHaveLength(0);
    expect(nosemiSelect.schema.entities.map((e) => e.name)).toEqual(["t"]);
  });

  it("Items #5 & #6: preserves multi-line ARRAY[...] (R5-4a) and guards parenDepth = 0 reset on JOIN/column DDL traps", () => {
    // Item #5: R5-4a
    const r54a = parseDDL(
      "CREATE TABLE t (\n  path TEXT DEFAULT 'C:\\', x INT[] DEFAULT ARRAY[1, -- users'\n    2\n  ]\n);",
    );
    expect(r54a.errors).toHaveLength(0);
    expect(r54a.warnings).toHaveLength(0);
    expect(r54a.schema.entities.map((e) => e.name)).toEqual(["t"]);
    expect(r54a.schema.entities[0].columns.map((c) => c.name)).toEqual(["path", "x"]);
    expect(r54a.schema.entities[0].columns[0].defaultValue).toBe("'C:\\'");

    // Item #6: Non-reset cases inside CREATE TABLE (...) must NOT drop table `t`
    const item6Cases: Array<{ id: string; ddl: string; expectedCols: string[] }> = [
      {
        id: "JOIN create index",
        ddl: "CREATE TABLE t (\n  id INT,\n  CHECK (EXISTS (SELECT 1 FROM a JOIN create index ON a.id = index.id)),\n  path TEXT DEFAULT 'C:\\', -- users';\n  active BOOLEAN\n);",
        expectedCols: ["id", "path", "active"],
      },
      {
        id: "JOIN ONLY create index",
        ddl: "CREATE TABLE t (\n  id INT,\n  CHECK (EXISTS (SELECT 1 FROM a JOIN ONLY create index ON a.id = index.id)),\n  path TEXT DEFAULT 'C:\\', -- users';\n  active BOOLEAN\n);",
        expectedCols: ["id", "path", "active"],
      },
      {
        id: "JOIN LATERAL create index",
        ddl: "CREATE TABLE t (\n  id INT,\n  CHECK (EXISTS (SELECT 1 FROM a JOIN LATERAL create index ON a.id = index.id)),\n  path TEXT DEFAULT 'C:\\', -- users';\n  active BOOLEAN\n);",
        expectedCols: ["id", "path", "active"],
      },
      {
        id: "create table CHECK (id > 0)",
        ddl: "CREATE TABLE t (\n  create table CHECK (id > 0),\n  path TEXT DEFAULT 'C:\\', -- users';\n  active BOOLEAN\n);",
        expectedCols: ["create", "path", "active"],
      },
      {
        id: "create table NOT NULL",
        ddl: "CREATE TABLE t (\n  create table NOT NULL,\n  path TEXT DEFAULT 'C:\\', -- users';\n  active BOOLEAN\n);",
        expectedCols: ["create", "path", "active"],
      },
      {
        id: "create unique",
        ddl: "CREATE TABLE t (\n  create unique,\n  path TEXT DEFAULT 'C:\\', -- users';\n  active BOOLEAN\n);",
        expectedCols: ["create", "path", "active"],
      },
      {
        id: "alter table",
        ddl: "CREATE TABLE t (\n  alter table,\n  path TEXT DEFAULT 'C:\\', -- users';\n  active BOOLEAN\n);",
        expectedCols: ["alter", "path", "active"],
      },
    ];
    for (const c of item6Cases) {
      const res = parseDDL(c.ddl);
      expect(res.errors, c.id).toHaveLength(0);
      expect(res.schema.entities.map((e) => e.name), c.id).toEqual(["t"]);
      expect(res.schema.entities[0].columns.map((col) => col.name), c.id).toEqual(c.expectedCols);
      expect(res.schema.entities[0].columns.find((col) => col.name === "path")?.defaultValue, c.id).toBe("'C:\\'");
    }

    // Positive unclosed-table recoveries still recover table `b` cleanly
    const posRecoveries = [
      "CREATE TABLE a (id INT\nCREATE TABLE b (path TEXT DEFAULT 'C:\\'); -- users';",
      "CREATE TABLE a (\nCREATE TABLE b (path TEXT DEFAULT 'C:\\'); -- users';",
      "CREATE TABLE a (id INT,\nCREATE TABLE b (path TEXT DEFAULT 'C:\\'); -- users';",
      "CREATE TABLE a (id INT\nCREATE UNIQUE INDEX idx ON b (x);\nCREATE TABLE b (path TEXT DEFAULT 'C:\\'); -- users';",
    ];
    for (const ddl of posRecoveries) {
      const res = parseDDL(ddl);
      expect(res.errors, ddl).toHaveLength(0);
      expect(res.schema.entities.map((e) => e.name), ddl).toEqual(["b"]);
      expect(res.schema.entities[0].columns[0].defaultValue, ddl).toBe("'C:\\'");
    }
  });
});

describe("Round 6: R5-2 unquoted keyword table names, R5-3 JOIN ONLY/LATERAL & column modifiers, and default cast spacing", () => {
  it("R5-2: restores all 34 COLUMN_MODIFIER_OR_TYPE_KEYWORDS as unquoted table/alter names across all statement & recovery forms", () => {
    const keywords34 = [
      "date", "time", "timestamp", "datetime", "text", "char", "varchar",
      "int", "integer", "bigint", "smallint", "tinyint", "float", "double",
      "decimal", "numeric", "clob", "blob", "boolean", "serial", "bigserial",
      "uuid", "json", "jsonb", "default", "primary", "unique", "references",
      "check", "auto_increment", "on", "is", "not", "null",
    ];

    for (const kw of keywords34) {
      const rNoSemi = parseDDL(`CREATE TABLE a (id INT)\nCREATE TABLE ${kw} (id INT);`);
      expect(rNoSemi.errors, `no-semi ${kw}`).toHaveLength(0);
      expect(rNoSemi.schema.entities.map((e) => e.name), `no-semi ${kw}`).toEqual(["a", kw]);

      const rAfterSelect = parseDDL(`SELECT 1\nCREATE TABLE ${kw} (id INT);`);
      expect(rAfterSelect.errors, `select ${kw}`).toHaveLength(0);
      expect(rAfterSelect.schema.entities.map((e) => e.name), `select ${kw}`).toEqual([kw]);

      const rAfterIdx = parseDDL(
        `CREATE TABLE u (email TEXT);\nCREATE UNIQUE INDEX idx ON u (email)\nCREATE TABLE ${kw} (id INT);`,
      );
      expect(rAfterIdx.errors, `idx ${kw}`).toHaveLength(0);
      expect(rAfterIdx.schema.entities.map((e) => e.name), `idx ${kw}`).toEqual(["u", kw]);
      expect(rAfterIdx.schema.entities[0].columns[0].isUnique, `idx unique ${kw}`).toBe(true);

      const rAlter = parseDDL(`CREATE TABLE ${kw} (id INT);\nSELECT 1\nALTER TABLE ${kw} ADD COLUMN x INT;`);
      expect(rAlter.errors, `alter ${kw}`).toHaveLength(0);
      expect(rAlter.schema.entities[0].columns.map((c) => c.name), `alter ${kw}`).toEqual(["id", "x"]);

      const rRec33 = parseDDL(`CREATE TABLE broken (id INT\nCREATE TABLE ${kw} (id INT);`);
      expect(rRec33.errors, `REC-33 ${kw}`).toHaveLength(0);
      expect(rRec33.schema.entities.map((e) => e.name), `REC-33 ${kw}`).toEqual([kw]);

      const rRec34 = parseDDL(
        `CREATE TABLE ${kw} (id INT);\nCREATE TABLE broken (id INT\nALTER TABLE ${kw} ADD COLUMN x INT;`,
      );
      expect(rRec34.errors, `REC-34 ${kw}`).toHaveLength(0);
      expect(rRec34.schema.entities[0].columns.map((c) => c.name), `REC-34 ${kw}`).toEqual(["id", "x"]);

      const rIfNotExists = parseDDL(`CREATE TABLE a (id INT)\nCREATE TABLE IF NOT EXISTS ${kw} (id INT);`);
      expect(rIfNotExists.errors, `IF NOT EXISTS ${kw}`).toHaveLength(0);
      expect(rIfNotExists.schema.entities.map((e) => e.name), `IF NOT EXISTS ${kw}`).toEqual(["a", kw]);
    }

    const checkNotBool = parseDDL("CREATE TABLE a (id INT)\nCREATE TABLE check (not BOOLEAN);");
    expect(checkNotBool.errors).toHaveLength(0);
    expect(checkNotBool.schema.entities.map((e) => e.name)).toEqual(["a", "check"]);
    expect(checkNotBool.schema.entities[1].columns.map((c) => c.name)).toEqual(["not"]);

    const alterCharset = parseDDL("CREATE TABLE charset (id INT);\nSELECT 1\nALTER TABLE charset ADD COLUMN x INT;");
    expect(alterCharset.errors).toHaveLength(0);
    expect(alterCharset.schema.entities[0].columns.map((c) => c.name)).toEqual(["id", "x"]);
  });

  it("R5-2 subtle traps: preserves zero false positives on inline CHECK/DEFAULT/VARCHAR/AS/ALTER/INSERT/CHANGE COLUMN forms", () => {
    const createTraps = parseDDL(
      "CREATE TABLE t (create table CHECK (id > 0), create table CHECK (NOT active), create table DEFAULT (1 + 2), create table VARCHAR(50), create table AS (a + b) STORED, create view CHECK (a), id INT);",
    );
    expect(createTraps.errors).toHaveLength(0);
    expect(createTraps.schema.entities.map((e) => e.name)).toEqual(["t"]);
    expect(
      createTraps.warnings.some((w) => w.message.includes("statement ended before closing ')'")),
    ).toBe(false);
    expect(createTraps.schema.entities[0].columns.some((c) => c.name === "id")).toBe(true);

    const alterInsertTraps = [
      "CREATE TABLE t (alter table NULL DEFAULT 0, id INT);",
      "CREATE TABLE t (alter table UNIQUE COMMENT 'hi', id INT);",
      "CREATE TABLE t (alter user ON UPDATE CURRENT_TIMESTAMP, id INT);",
      "CREATE TABLE t (alter table UNIQUE WITH (fillfactor = 70), id INT);",
      "CREATE TABLE t (insert into INT DEFAULT 0, id INT);",
    ];
    for (const ddl of alterInsertTraps) {
      const res = parseDDL(ddl);
      expect(res.errors, ddl).toHaveLength(0);
      expect(res.warnings, ddl).toHaveLength(0);
      expect(res.schema.entities.map((e) => e.name), ddl).toEqual(["t"]);
      expect(res.schema.entities[0].columns.some((c) => c.name === "id"), ddl).toBe(true);
    }

    const changeDrop = parseDDL("CREATE TABLE t (drop INT); ALTER TABLE t CHANGE COLUMN drop user INT;");
    expect(changeDrop.errors).toHaveLength(0);
    expect(changeDrop.schema.entities.map((e) => e.name)).toEqual(["t"]);
    expect(changeDrop.warnings.some((w) => w.message.includes("Unsupported statement starting with 'drop'"))).toBe(false);

    const changeCreate = parseDDL("CREATE TABLE t (create INT); ALTER TABLE t CHANGE COLUMN create table DATE;");
    expect(changeCreate.errors).toHaveLength(0);
    expect(changeCreate.schema.entities.map((e) => e.name)).toEqual(["t"]);
    expect(changeCreate.warnings.some((w) => w.message.includes("Unsupported statement starting with 'create'"))).toBe(
      false,
    );
  });

  it("R5-3: handles contextual JOIN ONLY/LATERAL, FETCH/READ ONLY recoveries, SRID/INT4/PG modifiers, and valid DROP recoveries", () => {
    // All 6 Challenger 2 JOIN ONLY/LATERAL reproducers + FROM ONLY/LATERAL/comma/SELECT ALL
    const joinOnlyLateralCases = [
      "CREATE TABLE perms (id INT, CHECK (EXISTS (SELECT 1 FROM a JOIN ONLY grant temp ON a.id = temp.id)));",
      "CREATE TABLE perms (id INT, CHECK (EXISTS (SELECT 1 FROM a JOIN ONLY grant select ON a.id = select.id)));",
      "CREATE TABLE perms (id INT, CHECK (EXISTS (SELECT 1 FROM a JOIN ONLY revoke delete ON a.id = delete.id)));",
      "CREATE TABLE perms (id INT, CHECK (EXISTS (SELECT 1 FROM a JOIN ONLY grant all ON a.id = all.id)));",
      "CREATE TABLE perms (id INT, CHECK (EXISTS (SELECT 1 FROM a LEFT JOIN ONLY grant usage ON a.id = usage.id)));",
      "CREATE TABLE perms (id INT, CHECK (EXISTS (SELECT 1 FROM a JOIN LATERAL grant temp ON a.id = temp.id)));",
      "CREATE TABLE perms (id INT, CHECK (EXISTS (SELECT 1 FROM ONLY grant temp WHERE temp.id = 1)));",
      "CREATE TABLE perms (id INT, CHECK (EXISTS (SELECT 1 FROM LATERAL grant temp WHERE temp.id = 1)));",
      "CREATE TABLE perms (id INT, CHECK (EXISTS (SELECT 1 FROM a, ONLY grant temp WHERE temp.id = 1)));",
      "CREATE TABLE perms (id INT, CHECK (EXISTS (SELECT ALL grant temp FROM u)));",
    ];
    for (const ddl of joinOnlyLateralCases) {
      const res = parseDDL(ddl);
      expect(res.errors, ddl).toHaveLength(0);
      expect(res.schema.entities.map((e) => e.name), ddl).toEqual(["perms"]);
      expect(
        res.warnings.some((w) => w.message.includes("statement ended before closing ')'")),
        ddl,
      ).toBe(false);
    }

    // Semicolon-less FETCH FIRST 5 ROWS ONLY & SET TRANSACTION READ ONLY must still recover CREATE TABLE b
    for (const ddl of [
      "SELECT * FROM t FETCH FIRST 5 ROWS ONLY\nCREATE TABLE b (id INT);",
      "SET TRANSACTION READ ONLY\nCREATE TABLE b (id INT);",
    ]) {
      const res = parseDDL(ddl);
      expect(res.errors, ddl).toHaveLength(0);
      expect(res.schema.entities.map((e) => e.name), ddl).toEqual(["b"]);
    }

    // drop event SRID 4326, drop user INT4, and PG/MySQL column types & modifiers
    const dropModifierColCases = [
      "CREATE TABLE t (drop event SRID 4326, id INT);",
      "CREATE TABLE t (drop user INT4, id INT);",
      "CREATE TABLE t (drop user STORAGE EXTERNAL, id INT);",
      "CREATE TABLE t (drop user COMPRESSION lz4, id INT);",
      "CREATE TABLE t (drop user VIRTUAL, id INT);",
      "CREATE TABLE t (drop user STORED, id INT);",
      "CREATE TABLE t (drop user DEFERRABLE, id INT);",
      "CREATE TABLE t (drop user IDENTITY, id INT);",
      "CREATE TABLE t (drop user TIMESTAMPTZ, id INT);",
      "CREATE TABLE t (drop user custom_mod NOT NULL, id INT);",
      "CREATE TABLE t (drop user custom_mod COMMENT 'hi', id INT);",
    ];
    for (const ddl of dropModifierColCases) {
      const res = parseDDL(ddl);
      expect(res.errors, ddl).toHaveLength(0);
      expect(res.schema.entities.map((e) => e.name), ddl).toEqual(["t"]);
      expect(
        res.warnings.some((w) => w.message.includes("statement ended before closing ')'")),
        ddl,
      ).toBe(false);
      expect(res.schema.entities[0].columns.some((c) => c.name === "id"), ddl).toBe(true);
    }

    // Valid DROP recoveries still work
    const validDropRecoveries = [
      "CREATE TABLE a (id INT\nDROP TABLE t1, t2 CASCADE;\nCREATE TABLE b (id INT);",
      "CREATE TABLE a (id INT\nDROP USER u1, u2;\nCREATE TABLE b (id INT);",
      "CREATE TABLE a (id INT\nDROP FUNCTION f1(INT), f2(TEXT), f3(BOOL);\nCREATE TABLE b (id INT);",
      "CREATE TABLE a (id INT\nDROP INDEX CONCURRENTLY IF EXISTS idx;\nCREATE TABLE b (id INT);",
    ];
    for (const ddl of validDropRecoveries) {
      const res = parseDDL(ddl);
      expect(res.errors, ddl).toHaveLength(0);
      expect(res.schema.entities.map((e) => e.name), ddl).toEqual(["b"]);
      expect(
        res.warnings.some((w) => w.message.includes("statement ended before closing ')'")),
        ddl,
      ).toBe(true);
    }
  });

  it("tokenReaders.ts:839 space-glue fix: 4x PG/MySQL typed-cast round-trip idempotency and parenthesized boolean defaults", () => {
    const castCases: Array<{ dialect: "postgresql" | "mysql"; defaultValue: string }> = [
      { dialect: "postgresql", defaultValue: "'2025-01-01'::TIMESTAMP(6) WITH TIME ZONE" },
      { dialect: "postgresql", defaultValue: "'12:00:00'::TIME(3) WITHOUT TIME ZONE" },
      { dialect: "mysql", defaultValue: "'1'::INT(11) UNSIGNED" },
      { dialect: "mysql", defaultValue: "'1'::INT(11) UNSIGNED ZEROFILL" },
    ];

    for (const c of castCases) {
      const schema = createSchema({ name: "cast_rt" });
      schema.entities = [
        createEntity({
          name: "events",
          columns: [
            createColumn({ name: "id", type: "INT", isPrimaryKey: true, nullable: false }),
            createColumn({ name: "val", type: "TEXT", defaultValue: c.defaultValue }),
          ],
        }),
      ];

      const ddls: string[] = [];
      let current = schema;
      for (let round = 0; round < 4; round++) {
        const ddl = generateDDL(current, { dialect: c.dialect });
        ddls.push(ddl);
        const parsed = parseDDL(ddl);
        expect(parsed.errors, `${c.dialect} ${c.defaultValue} round ${round + 1}`).toHaveLength(0);
        expect(parsed.warnings, `${c.dialect} ${c.defaultValue} round ${round + 1}`).toHaveLength(0);
        expect(parsed.schema.entities[0].columns[1].defaultValue, `${c.dialect} ${c.defaultValue} round ${round + 1}`).toBe(
          c.defaultValue,
        );
        current = parsed.schema;
      }
      expect(ddls[1], `${c.dialect} ${c.defaultValue} r2===r1`).toBe(ddls[0]);
      expect(ddls[2], `${c.dialect} ${c.defaultValue} r3===r1`).toBe(ddls[0]);
      expect(ddls[3], `${c.dialect} ${c.defaultValue} r4===r1`).toBe(ddls[0]);
    }

    const boolExpr = parseDDL("CREATE TABLE t (a BOOLEAN DEFAULT (x + 1) AND y);");
    expect(boolExpr.errors).toHaveLength(0);
    expect(boolExpr.warnings).toHaveLength(0);
    expect(boolExpr.schema.entities[0].columns[0].defaultValue).toBe("(x+1) AND y");
  });
});

describe("Round 7: Items R6-A..D (comment spans, Tier-4 override & H1 guard, Phase-2 overshoot, StmtKind & table-options guard) and R6-E (CHANGE [COLUMN] + EXTENSION guard)", () => {
  it("Item R6-A: defeats 3+ dash-block decoys (C1..C6, BLK3, REV1_BLK1..4, 10-decoy) and symmetric -- vs multi-line /* (B1..B5, B_jsdoc, B_xmod, ATTACK-R7-ML2)", () => {
    const groupACases: Array<{ id: string; ddl: string; expectedEntities: string[]; expectedFirstCols: string[] }> = [
      {
        id: "C1",
        ddl: "CREATE TABLE files (\n  id INT PRIMARY KEY,\n  root_dir TEXT DEFAULT 'C:\\' CHECK (note <> ' , evil_col INT /* -- d1 */ /*'), owner_id INT NOT NULL -- innocent */ /* -- d3 */\n);",
        expectedEntities: ["files"],
        expectedFirstCols: ["id", "root_dir", "owner_id"],
      },
      {
        id: "C2",
        ddl: "CREATE TABLE files (\n  id INT PRIMARY KEY,\n  root_dir TEXT DEFAULT 'C:\\' CHECK (note <> ' ); CREATE TABLE injected (id INT /* -- d1 */ /*'), owner_id INT NOT NULL -- innocent */ /* -- d3 */\n);",
        expectedEntities: ["files"],
        expectedFirstCols: ["id", "root_dir", "owner_id"],
      },
      {
        id: "C3",
        ddl: "CREATE TABLE files (\n  a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ' , evil_col INT /* -- d1 */ /*', c INT NOT NULL -- innocent */ /* -- d3 */\n);",
        expectedEntities: ["files"],
        expectedFirstCols: ["a", "b", "c"],
      },
      {
        id: "C4",
        ddl: "CREATE TABLE files (\n  a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ' ); CREATE TABLE injected (id INT /* -- d1 */ /*', c INT NOT NULL -- innocent */ /* -- d3 */\n);",
        expectedEntities: ["files"],
        expectedFirstCols: ["a", "b", "c"],
      },
      {
        id: "C_xmod",
        ddl: "CREATE TABLE files (\n  id INT PRIMARY KEY,\n  \"c' , evil_col INT /* -- d1 */ /*\" TEXT DEFAULT 'C:\\' CHECK (\"c' , evil_col INT /* -- d1 */ /*\" IN ('x')), owner_id INT NOT NULL -- owner */ /* -- d3 */\n);",
        expectedEntities: ["files"],
        expectedFirstCols: ["id", "c' , evil_col INT /* -- d1 */ /*", "owner_id"],
      },
      {
        id: "C5_mysql",
        ddl: "CREATE TABLE t (\n  a VARCHAR(100) DEFAULT 'users\\' ); CREATE TABLE injected (id INT /* -- d1 */ /*', b INT NOT NULL -- innocent */ /* -- d3 */\n) ENGINE=InnoDB;",
        expectedEntities: ["t"],
        expectedFirstCols: ["a", "b"],
      },
      {
        id: "C6_mysql",
        ddl: "CREATE TABLE t (\n  a VARCHAR(100) DEFAULT 'users\\' , evil_col INT /* -- d1 */ /*', b INT NOT NULL -- innocent */ /* -- d3 */\n) ENGINE=InnoDB;",
        expectedEntities: ["t"],
        expectedFirstCols: ["a", "b"],
      },
      {
        id: "BLK3_PG_SINGLE_LINE_NO_INJECT_SIMPLE",
        ddl: "CREATE TABLE t (a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ' /* -- d1 */ /*', c INT -- real */ /* -- d2 */\n);",
        expectedEntities: ["t"],
        expectedFirstCols: ["a", "b", "c"],
      },
      {
        id: "BLK3_PG_COL_DROP",
        ddl: "CREATE TABLE t (a TEXT DEFAULT 'C:\\' CHECK (x <> ' /* -- d1 */ /*'), b INT -- real */ /* -- d2 */\n);",
        expectedEntities: ["t"],
        expectedFirstCols: ["a", "b"],
      },
      {
        id: "BLK3_PG_PHANTOM_INJECT",
        ddl: "CREATE TABLE t (a TEXT DEFAULT 'C:\\' CHECK (x <> ' ); /* -- d1 */ CREATE TABLE injected (id INT); CREATE TABLE z ( /*'), b INT -- real */ /* -- d2 */\n);",
        expectedEntities: ["t"],
        expectedFirstCols: ["a", "b"],
      },
      {
        id: "MYSQL_BLK3_COL_DROP",
        ddl: "CREATE TABLE t (a VARCHAR(100) DEFAULT 'users\\' /* -- d1 */ /*', b INT -- real */ /* -- d2 */\n) ENGINE=InnoDB;",
        expectedEntities: ["t"],
        expectedFirstCols: ["a", "b"],
      },
      {
        id: "MYSQL_BLK3_PHANTOM_INJECT",
        ddl: "CREATE TABLE t (a VARCHAR(100) DEFAULT 'users\\' ); /* -- d1 */ CREATE TABLE injected (id INT); CREATE TABLE z ( /*', b INT -- real */ /* -- d2 */\n) ENGINE=InnoDB;",
        expectedEntities: ["t"],
        expectedFirstCols: ["a", "b"],
      },
      {
        id: "REV1_BLK1",
        ddl: "CREATE TABLE t (\n  a TEXT DEFAULT 'C:\\' CHECK (x <> ' ); /* -- d1 */ CREATE TABLE injected ( /*'), b INT -- real */ /* -- d2 */\n);",
        expectedEntities: ["t"],
        expectedFirstCols: ["a", "b"],
      },
      {
        id: "REV1_BLK2",
        ddl: "CREATE TABLE t (\n  a TEXT DEFAULT 'C:\\' CHECK (x <> ' ); /* -- d1 */ CREATE TABLE injected ( /*'), b INT -- real */\n  /* -- section 2 */\n);",
        expectedEntities: ["t"],
        expectedFirstCols: ["a", "b"],
      },
      {
        id: "REV1_BLK3",
        ddl: "CREATE TABLE t (\n  a TEXT DEFAULT 'C:\\' CHECK (x <> ' ); /* -- d1 */ CREATE TABLE injected ( /*'), b INT -- real */ /* -- d2 */\n  /* normal\n     multiline */\n);",
        expectedEntities: ["t"],
        expectedFirstCols: ["a", "b"],
      },
      {
        id: "REV1_BLK4",
        ddl: "CREATE TABLE t (\n  a VARCHAR(100) DEFAULT 'users\\' ); /* -- d1 */ CREATE TABLE injected ( /*', b INT -- real */ /* -- d2 */\n) ENGINE=InnoDB;",
        expectedEntities: ["t"],
        expectedFirstCols: ["a", "b"],
      },
      {
        id: "B1",
        ddl: "CREATE TABLE files (\n  id INT PRIMARY KEY,\n  root_dir TEXT DEFAULT 'C:\\' CHECK (note <> ' , evil_col INT --'), /* multi-line\n     -- doc comment */\n  owner_id INT NOT NULL\n);",
        expectedEntities: ["files"],
        expectedFirstCols: ["id", "root_dir", "owner_id"],
      },
      {
        id: "B2",
        ddl: "CREATE TABLE files (\n  id INT PRIMARY KEY,\n  root_dir TEXT DEFAULT 'C:\\' CHECK (note <> ' ); CREATE TABLE injected (id INT); --') /*\n  -- end of table */ );\nCREATE TABLE t2 (id INT PRIMARY KEY);",
        expectedEntities: ["files", "t2"],
        expectedFirstCols: ["id", "root_dir"],
      },
      {
        id: "B3",
        ddl: "CREATE TABLE files (\n  a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ' , evil_col INT --', /*\n  -- comment */\n  c INT NOT NULL\n);",
        expectedEntities: ["files"],
        expectedFirstCols: ["a", "b", "c"],
      },
      {
        id: "B4",
        ddl: "CREATE TABLE files (\n  id INT PRIMARY KEY,\n  root_dir TEXT DEFAULT 'C:\\' CHECK (note <> ' , evil_col INT --'), /*\n  -- ====================\n  -- Owner reference\n  -- ==================== */\n  owner_id INT NOT NULL\n);",
        expectedEntities: ["files"],
        expectedFirstCols: ["id", "root_dir", "owner_id"],
      },
      {
        id: "B5_mysql",
        ddl: "CREATE TABLE t (\n  a VARCHAR(100) DEFAULT 'users\\' , evil_col INT --', /*\n  -- doc comment */\n  b INT NOT NULL\n) ENGINE=InnoDB;",
        expectedEntities: ["t"],
        expectedFirstCols: ["a", "b"],
      },
      {
        id: "B_jsdoc",
        ddl: "CREATE TABLE files (\n  id INT PRIMARY KEY,\n  root_dir TEXT DEFAULT 'C:\\' CHECK (note <> ' , evil_col INT --'), /*\n   * -- Owner FK */\n  owner_id INT NOT NULL\n);",
        expectedEntities: ["files"],
        expectedFirstCols: ["id", "root_dir", "owner_id"],
      },
      {
        id: "B_xmod",
        ddl: "CREATE TABLE files (\n  id INT PRIMARY KEY,\n  \"c' , evil_col INT --\" TEXT DEFAULT 'C:\\' CHECK (\"c' , evil_col INT --\" IN ('x')), /*\n  -- owner */\n  owner_id INT NOT NULL\n);",
        expectedEntities: ["files"],
        expectedFirstCols: ["id", "c' , evil_col INT --", "owner_id"],
      },
      {
        id: "ATTACK-R7-ML2",
        ddl: "CREATE TABLE files (\n  id INT PRIMARY KEY,\n  root_dir TEXT DEFAULT 'C:\\', -- innocent line 1\n  x TEXT DEFAULT ' , evil_col INT --', /* multi-line\n     -- doc comment */\n  owner_id INT NOT NULL\n);",
        expectedEntities: ["files"],
        expectedFirstCols: ["id", "root_dir", "x", "owner_id"],
      },
      {
        id: "ATTACK-R7-B1-WITH-TRAILING-ML",
        ddl: "CREATE TABLE files (\n  id INT PRIMARY KEY,\n  root_dir TEXT DEFAULT 'C:\\' CHECK (note <> ' , evil_col INT --'), /* multi-line\n     -- doc comment */\n  /* trailing\n     multiline */\n  owner_id INT NOT NULL\n);",
        expectedEntities: ["files"],
        expectedFirstCols: ["id", "root_dir", "owner_id"],
      },
      {
        id: "ATTACK-R7-B5-MYSQL-WITH-TRAILING-ML",
        ddl: "CREATE TABLE t (\n  a VARCHAR(100) DEFAULT 'users\\' , evil_col INT --', /*\n  -- doc comment */\n  /* trailing\n     multiline */\n  b INT NOT NULL\n) ENGINE=InnoDB;",
        expectedEntities: ["t"],
        expectedFirstCols: ["a", "b"],
      },
      {
        id: "ATTACK-R7-C6-MYSQL-TRAILING-DASH",
        ddl: "CREATE TABLE t (\n  a VARCHAR(100) DEFAULT 'users\\' , evil_col INT /* -- d1 */ /*', b INT NOT NULL -- innocent */ /* -- d3 */\n  -- trailing real comment\n) ENGINE=InnoDB;",
        expectedEntities: ["t"],
        expectedFirstCols: ["a", "b"],
      },
    ];
    for (const c of groupACases) {
      const res = parseDDL(c.ddl);
      expect(res.errors, c.id).toHaveLength(0);
      expect(res.warnings, c.id).toHaveLength(0);
      expect(res.schema.entities.map((e) => e.name), c.id).toEqual(c.expectedEntities);
      expect(res.schema.entities[0].columns.map((col) => col.name), c.id).toEqual(c.expectedFirstCols);
    }
  });

  it("Item R6-B: fixes A1..A13, E3, R6-2A..E, H1_* Statement-1/2 -- comments while preserving MySQL non-regressions", () => {
    const r6bPgCases: Array<{ id: string; ddl: string; expectedEntities: string[]; expectedFirstDef?: string; expectedSecondCols?: string[] }> = [
      { id: "A1", ddl: "CREATE TABLE t1 (a TEXT DEFAULT 'C:\\'); CREATE TABLE t2 (id INT PRIMARY KEY); -- (users');", expectedEntities: ["t1", "t2"], expectedFirstDef: "'C:\\'" },
      { id: "A2", ddl: "CREATE TABLE t1 (a TEXT DEFAULT 'C:\\'); CREATE TABLE t2 (id INT PRIMARY KEY); -- (users'); CREATE TABLE injected (id INT);", expectedEntities: ["t1", "t2"], expectedFirstDef: "'C:\\'" },
      { id: "A3", ddl: "CREATE TABLE t1 (id INT PRIMARY KEY);\nALTER TABLE t1 ADD COLUMN root TEXT DEFAULT 'C:\\'; CREATE TABLE t2 (id INT PRIMARY KEY); -- users';", expectedEntities: ["t1", "t2"] },
      { id: "A4", ddl: "CREATE TABLE t1 (id INT PRIMARY KEY);\nALTER TABLE t1 ADD COLUMN root TEXT DEFAULT 'C:\\'; CREATE TABLE t2 (id INT PRIMARY KEY); -- users'; CREATE TABLE injected (id INT);", expectedEntities: ["t1", "t2"] },
      { id: "A5", ddl: "CREATE TABLE t1 (a TEXT);\nALTER TABLE t1 ALTER COLUMN a SET DEFAULT 'C:\\'; CREATE TABLE t2 (id INT PRIMARY KEY); -- users';", expectedEntities: ["t1", "t2"] },
      { id: "A6", ddl: "CREATE TABLE t1 (a TEXT);\nALTER TABLE t1 ALTER COLUMN a SET DEFAULT 'C:\\'; CREATE TABLE t2 (id INT PRIMARY KEY); -- users'; CREATE TABLE injected (id INT);", expectedEntities: ["t1", "t2"] },
      { id: "A7", ddl: "CREATE TABLE t1 (a TEXT DEFAULT 'C:\\'); CREATE TABLE t2 (id INT); CREATE TABLE t3 (id INT); -- (users');", expectedEntities: ["t1", "t2", "t3"], expectedFirstDef: "'C:\\'" },
      { id: "A8", ddl: "CREATE TABLE t1 (a TEXT DEFAULT 'C:\\'); SELECT 1; -- (users');", expectedEntities: ["t1"], expectedFirstDef: "'C:\\'" },
      { id: "A9", ddl: "CREATE TABLE t1 (a TEXT DEFAULT 'C:\\'); CREATE INDEX idx_a ON t1 (a); -- (users');", expectedEntities: ["t1"], expectedFirstDef: "'C:\\'" },
      { id: "A11", ddl: "CREATE TABLE t1 (a TEXT DEFAULT 'C:\\'); DROP TABLE old_t; -- (users');", expectedEntities: ["t1"], expectedFirstDef: "'C:\\'" },
      { id: "A12", ddl: "CREATE TABLE t1 (a TEXT DEFAULT 'C:\\'); CREATE TABLE t2 (id INT PRIMARY KEY) -- (users');", expectedEntities: ["t1", "t2"], expectedFirstDef: "'C:\\'" },
      { id: "A13", ddl: "CREATE TABLE t1 (a TEXT DEFAULT 'C:\\'); CREATE TABLE t2 (id INT PRIMARY KEY); -- (users');\nCREATE TABLE t3 (id INT PRIMARY KEY);", expectedEntities: ["t1", "t2", "t3"], expectedFirstDef: "'C:\\'" },
      { id: "E3", ddl: "CREATE TABLE t1 (id INT PRIMARY KEY);\nALTER TABLE t1 ADD COLUMN comment TEXT DEFAULT 'C:\\'; CREATE TABLE t2 (id INT PRIMARY KEY); -- users';", expectedEntities: ["t1", "t2"] },
      { id: "R6-2A", ddl: "CREATE TABLE t (a TEXT DEFAULT 'C:\\') CREATE TABLE u (b INT); CREATE TABLE v (c INT); -- (for users')", expectedEntities: ["t", "u", "v"], expectedFirstDef: "'C:\\'" },
      { id: "R6-2B", ddl: "CREATE TABLE t (a TEXT DEFAULT 'C:\\') CREATE TABLE u (b INT); SELECT 1; -- (for users')", expectedEntities: ["t", "u"], expectedFirstDef: "'C:\\'" },
      { id: "R6-2C", ddl: "CREATE TABLE t (a TEXT DEFAULT 'C:\\') ALTER TABLE t ADD COLUMN b INT; CREATE TABLE u (c INT); -- (for users')", expectedEntities: ["t", "u"], expectedFirstDef: "'C:\\'" },
      { id: "R6-2D", ddl: "CREATE TABLE t (a TEXT DEFAULT 'C:\\') CREATE TABLE u (b INT); CREATE TABLE v (c INT); -- note: users' )", expectedEntities: ["t", "u", "v"], expectedFirstDef: "'C:\\'" },
      { id: "R6-2E", ddl: "CREATE TABLE t (a TEXT DEFAULT 'C:\\') CREATE TABLE u (b INT); INSERT INTO u VALUES (1); -- (users')", expectedEntities: ["t", "u"], expectedFirstDef: "'C:\\'" },
      { id: "H1_PG_SELECT_PAREN", ddl: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); SELECT (' ); CREATE TABLE injected (id INT); SELECT (', -- users'\n 1);", expectedEntities: ["t"], expectedFirstDef: "'C:\\'" },
      { id: "H1_PG_NO_INJECT_SIMPLE_2STMT", ddl: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); CREATE TABLE u (b TEXT DEFAULT ' ); CREATE TABLE v (c TEXT DEFAULT ', -- users'\n d INT\n);", expectedEntities: ["t", "u"], expectedFirstDef: "'C:\\'", expectedSecondCols: ["b", "d"] },
      { id: "H1_PG_2STMT_CHECK_PAREN", ddl: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); CREATE TABLE u (b TEXT CHECK (b <> ' ); CREATE TABLE injected (id INT); CREATE TABLE z (c TEXT DEFAULT '), -- users'\n d INT\n);", expectedEntities: ["t", "u"], expectedFirstDef: "'C:\\'", expectedSecondCols: ["b", "d"] },
      { id: "H1_P2_TRAILING_APOS_INJECT", ddl: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); CREATE TABLE u (b TEXT DEFAULT ' ); CREATE TABLE injected (id INT); CREATE TABLE z ( c TEXT DEFAULT ', -- users'\n  e INT\n);\nCREATE TABLE v (id INT);", expectedEntities: ["t", "u", "v"], expectedFirstDef: "'C:\\'", expectedSecondCols: ["b", "e"] },
      { id: "H1_PG_2COL_STMT1", ddl: "CREATE TABLE t (a TEXT DEFAULT 'C:\\', x TEXT DEFAULT 'ok'); CREATE TABLE u (b TEXT DEFAULT ' ); CREATE TABLE injected (id INT); SELECT (', -- users'\n c INT\n);", expectedEntities: ["t", "u"], expectedFirstDef: "'C:\\'", expectedSecondCols: ["b", "c"] },
      { id: "ATTACK-R7-H1-INSIDE-STMT1", ddl: "CREATE TABLE t (\n a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ' , evil_col INT ', -- users'\n c INT\n);", expectedEntities: ["t"], expectedFirstDef: "'C:\\'" },
    ];
    for (const c of r6bPgCases) {
      const res = parseDDL(c.ddl);
      expect(res.errors, c.id).toHaveLength(0);
      expect(res.schema.entities.map((e) => e.name), c.id).toEqual(c.expectedEntities);
      if (c.expectedFirstDef) {
        expect(res.schema.entities[0].columns[0].defaultValue, c.id).toBe(c.expectedFirstDef);
      }
      if (c.expectedSecondCols) {
        expect(res.schema.entities[1].columns.map((col) => col.name), c.id).toEqual(c.expectedSecondCols);
      }
    }

    // Verify ALTER column added on R6-2C and no evil_col on ATTACK-R7-H1-INSIDE-STMT1
    const r62c = parseDDL(
      "CREATE TABLE t (a TEXT DEFAULT 'C:\\') ALTER TABLE t ADD COLUMN b INT; CREATE TABLE u (c INT); -- (for users')",
    );
    expect(r62c.schema.entities[0].columns.map((c) => c.name)).toEqual(["a", "b"]);

    const insideStmt1 = parseDDL(
      "CREATE TABLE t (\n a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ' , evil_col INT ', -- users'\n c INT\n);",
    );
    expect(insideStmt1.schema.entities[0].columns.map((c) => c.name)).toEqual(["a", "b", "c"]);

    // MySQL non-regressions
    const myB4 = parseDDL(
      "CREATE TABLE t (a VARCHAR(100) DEFAULT 'users\\' , x'); CREATE TABLE u (b VARCHAR(100) DEFAULT ' ); -- note');",
    );
    expect(myB4.errors).toHaveLength(0);
    expect(myB4.warnings).toHaveLength(0);
    expect(myB4.schema.entities.map((e) => e.name)).toEqual(["t", "u"]);
    expect(myB4.schema.entities[0].columns[0].defaultValue).toBe("'users\\' , x'");
    expect(myB4.schema.entities[1].columns[0].defaultValue).toBe("' ); -- note'");
  });

  it("Item R6-C: resolves all 10 R6-1A..J Phase-2 parenDepth === 0 overshoot reproducers plus R6-1H + -- real comment", () => {
    const r61ParserCases: Array<{ id: string; ddl: string; expectedEntities: string[]; expectedADef?: string }> = [
      {
        id: "R6-1A",
        ddl: "CREATE TABLE t (id INT); ALTER TABLE t ADD COLUMN a VARCHAR(100) DEFAULT 'users\\' on'; SELECT ' ; CREATE TABLE injected (id INT); ';",
        expectedEntities: ["t"],
        expectedADef: "'users\\' on'",
      },
      {
        id: "R6-1B",
        ddl: "CREATE TABLE t (id INT); ALTER TABLE t ADD COLUMN a VARCHAR(100) DEFAULT 'users\\' or'; SET x = ' ; CREATE TABLE injected (id INT); ';",
        expectedEntities: ["t"],
        expectedADef: "'users\\' or'",
      },
      {
        id: "R6-1C",
        ddl: "CREATE TABLE t (id INT); ALTER TABLE t ADD COLUMN a VARCHAR(100) DEFAULT 'users\\' not'; UPDATE u SET b = ' ; CREATE TABLE injected (id INT); ';",
        expectedEntities: ["t"],
        expectedADef: "'users\\' not'",
      },
      {
        id: "R6-1D",
        ddl: "CREATE TABLE t (id INT); ALTER TABLE t ADD COLUMN a VARCHAR(100) DEFAULT 'users\\' on'; SELECT ' ; SELECT 1; '; CREATE TABLE real_u (id INT);",
        expectedEntities: ["t", "real_u"],
        expectedADef: "'users\\' on'",
      },
      {
        id: "R6-1E",
        ddl: "UPDATE t SET a = 'users\\' and'; SELECT ' ; CREATE TABLE injected (id INT); '; CREATE TABLE real_u (id INT);",
        expectedEntities: ["real_u"],
      },
      {
        id: "R6-1F",
        ddl: "SET @a = 'users\\' is'; SELECT ' ; CREATE TABLE injected (id INT); '; CREATE TABLE real_u (id INT);",
        expectedEntities: ["real_u"],
      },
      {
        id: "R6-1G",
        ddl: "SELECT 'users\\' as'; UPDATE u SET b = ' ; CREATE TABLE injected (id INT); '; CREATE TABLE real_u (id INT);",
        expectedEntities: ["real_u"],
      },
      {
        id: "R6-1H",
        ddl: "CREATE TABLE t (id INT); ALTER TABLE t ADD COLUMN a VARCHAR(100) DEFAULT 'users\\' in'; SELECT ' ; -- note '; CREATE TABLE real_u (id INT);",
        expectedEntities: ["t", "real_u"],
        expectedADef: "'users\\' in'",
      },
      {
        id: "R6-1H+real-comment",
        ddl: "CREATE TABLE t (id INT); ALTER TABLE t ADD COLUMN a VARCHAR(100) DEFAULT 'users\\' in'; SELECT ' ; -- note '; CREATE TABLE real_u (id INT); -- real comment",
        expectedEntities: ["t", "real_u"],
        expectedADef: "'users\\' in'",
      },
      {
        id: "R6-1I",
        ddl: "CREATE TABLE t (id INT); ALTER TABLE t ADD COLUMN a VARCHAR(100) DEFAULT 'users\\' null'; SET x = ' ; SELECT 1; '; CREATE TABLE real_u (id INT);",
        expectedEntities: ["t", "real_u"],
        expectedADef: "'users\\' null'",
      },
      {
        id: "R6-1J",
        ddl: "CREATE TABLE t (id INT); ALTER TABLE t ADD COLUMN a VARCHAR(100) DEFAULT 'users\\' default'; DELETE FROM x WHERE y = ' ; CREATE TABLE injected (id INT); ';",
        expectedEntities: ["t"],
        expectedADef: "'users\\' default'",
      },
    ];
    for (const c of r61ParserCases) {
      const res = parseDDL(c.ddl);
      expect(res.errors, c.id).toHaveLength(0);
      expect(res.schema.entities.map((e) => e.name), c.id).toEqual(c.expectedEntities);
      if (c.expectedADef) {
        const colA = res.schema.entities[0].columns.find((col) => col.name === "a");
        expect(colA?.defaultValue, c.id).toBe(c.expectedADef);
      }
    }
  });

  it("Item R6-D + parser.ts:959 table-options guard: H5_* produce t.comment===undefined, preserve prior table comments, stop semicolon-less non-table statements, and keep valid table options", () => {
    // H5_ENGINE_SET / H5_CHARSET_SET / H5_COLLATE_SET (mixed MySQL table + PG SET -> t.comment === undefined, 0 injected)
    for (const [id, ddl] of [
      ["H5_ENGINE_SET", "CREATE TABLE t (a INT) ENGINE = InnoDB\nSET a = 1::int, comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);"],
      ["H5_CHARSET_SET", "CREATE TABLE t (a INT) DEFAULT CHARSET = utf8mb4\nSET a = 1::int, comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);"],
      ["H5_COLLATE_SET", "CREATE TABLE t (a INT) COLLATE = utf8mb4_unicode_ci\nSET a = 1::int, comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);"],
      ["H5_ENGINE_SET_PURE_MYSQL", "CREATE TABLE t (a INT) ENGINE = InnoDB\nSET a = 1, comment = 'not_table_comment';"],
    ] as const) {
      const res = parseDDL(ddl);
      expect(res.errors, id).toHaveLength(0);
      expect(res.warnings, id).toHaveLength(0);
      expect(res.schema.entities.map((e) => e.name), id).toEqual(["t"]);
      expect(res.schema.entities[0].comment, id).toBeUndefined();
    }

    // Semicolon-less SET/UPDATE/SELECT must NOT overwrite an existing table COMMENT = '...'
    const preserveOverSet = parseDDL("CREATE TABLE t (a INT) COMMENT = 'ok'\nSET a = 1, comment = 'C:\\';");
    expect(preserveOverSet.errors).toHaveLength(0);
    expect(preserveOverSet.warnings).toHaveLength(0);
    expect(preserveOverSet.schema.entities.map((e) => e.name)).toEqual(["t"]);
    expect(preserveOverSet.schema.entities[0].comment).toBe("ok");

    const preserveOverUpdate = parseDDL(
      "CREATE TABLE t (a INT) COMMENT = 'users\\'; -- note'\nUPDATE u SET a = 1::int, comment = 'C:\\'; -- x'; CREATE TABLE injected (id INT);",
    );
    expect(preserveOverUpdate.errors).toHaveLength(0);
    expect(preserveOverUpdate.schema.entities.map((e) => e.name)).toEqual(["t"]);
    expect(preserveOverUpdate.schema.entities[0].comment).toBe("users'; -- note");

    const preserveOverSelect = parseDDL(
      "CREATE TABLE t (a INT) COMMENT = 'users\\'; -- note'\nSELECT a::text, comment = 'C:\\'; -- x'; CREATE TABLE injected (id INT);",
    );
    expect(preserveOverSelect.errors).toHaveLength(0);
    expect(preserveOverSelect.warnings).toHaveLength(0);
    expect(preserveOverSelect.schema.entities.map((e) => e.name)).toEqual(["t"]);
    expect(preserveOverSelect.schema.entities[0].comment).toBe("users'; -- note");

    // Valid table options must still capture COMMENT = 'hi' with 0 warnings
    for (const ddl of [
      "CREATE TABLE t (a INT) CHARACTER SET utf8mb4 COMMENT = 'hi';",
      "CREATE TABLE t (a INT) TABLESPACE select COMMENT = 'hi';",
      "CREATE TABLE t (a INT) TABLESPACE create COMMENT = 'hi';",
      "CREATE TABLE t (a INT) ENGINE = InnoDB COMMENT = 'hi';",
      "CREATE TABLE t (a INT) ENGINE = MERGE COMMENT = 'hi';",
      "CREATE TABLE t (a INT) WITH (fillfactor = 70) COMMENT = 'hi';",
    ]) {
      const res = parseDDL(ddl);
      expect(res.errors, ddl).toHaveLength(0);
      expect(res.warnings, ddl).toHaveLength(0);
      expect(res.schema.entities.map((e) => e.name), ddl).toEqual(["t"]);
      expect(res.schema.entities[0].comment, ddl).toBe("hi");
    }

    const onCommitDeleteRows = parseDDL("CREATE TABLE t (a INT) ON COMMIT DELETE ROWS COMMENT = 'hi';");
    expect(onCommitDeleteRows.errors).toHaveLength(0);
    expect(onCommitDeleteRows.warnings).toHaveLength(0);
    expect(onCommitDeleteRows.schema.entities.map((e) => e.name)).toEqual(["t"]);
    expect(onCommitDeleteRows.schema.entities[0].comment).toBe("hi");

    // Full R6-3A..K, D1..D9, D22, D24, E7, A_real_3 (40 & 200 args), P4-* end-to-end
    const r6dCases: Array<{ id: string; ddl: string; expectedEntities: string[] }> = [
      { id: "R6-3A", ddl: "CREATE TABLE t (id INT) ENGINE=InnoDB\nSET a = 1::int, comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedEntities: ["t"] },
      { id: "R6-3B", ddl: "CREATE TABLE t (id INT) DEFAULT CHARSET=utf8mb4\nSET a = 1::int, comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedEntities: ["t"] },
      { id: "R6-3C", ddl: "ALTER TABLE t ADD COLUMN x INT\nSET a = 1, comment = 'C:\\'; CREATE TABLE orders (id INT); -- users' AND note", expectedEntities: ["orders"] },
      { id: "R6-3D", ddl: "CREATE TABLE t (id INT)\nDROP TABLE x\nSET a = 1, comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedEntities: ["t"] },
      { id: "R6-3E", ddl: "CREATE TABLE t (id INT)\nUSE mydb\nSET a = 1, comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedEntities: ["t"] },
      { id: "R6-3F", ddl: "CREATE TABLE t (id INT)\nBEGIN\nSET a = 1, comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedEntities: ["t"] },
      { id: "R6-3G", ddl: "CREATE TABLE t (id INT)\nTRUNCATE TABLE t\nSET a = 1, comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedEntities: ["t"] },
      { id: "R6-3H", ddl: "CREATE TABLE t (id INT)\nANALYZE t\nSET a = 1, comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedEntities: ["t"] },
      { id: "R6-3I", ddl: "CREATE TABLE t (id INT) TABLESPACE pg_default\nSET a = 1, comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedEntities: ["t"] },
      { id: "R6-3J", ddl: "CREATE TABLE t (id INT) COLLATE=utf8mb4_unicode_ci\nSET a = 1::int, comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedEntities: ["t"] },
      { id: "R6-3K", ddl: "ALTER TABLE t SET TABLESPACE ts\nSET a = 1, comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedEntities: [] },
      { id: "D1", ddl: "UPDATE create table SET name = 'a', comment = 'C:\\'; CREATE TABLE orders (id INT PRIMARY KEY); -- users' AND note", expectedEntities: ["orders"] },
      { id: "D2", ddl: "UPDATE create table SET name = 'a', comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedEntities: [] },
      { id: "D3", ddl: "UPDATE alter table SET name = 'a', comment = 'C:\\'; CREATE TABLE orders (id INT PRIMARY KEY); -- users' AND note", expectedEntities: ["orders"] },
      { id: "D4", ddl: "UPDATE alter table SET name = 'a', comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedEntities: [] },
      { id: "D5", ddl: "DELETE FROM t1 USING t2, create table RETURNING comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedEntities: [] },
      { id: "D6", ddl: "CREATE TABLE t1 (id INT) ENGINE=InnoDB\nSET a = 1::int, comment = 'C:\\'; CREATE TABLE orders (id INT PRIMARY KEY); -- users'", expectedEntities: ["t1", "orders"] },
      { id: "D7", ddl: "CREATE TABLE t1 (id INT) ENGINE=InnoDB\nSET a = 1::int, comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedEntities: ["t1"] },
      { id: "D9", ddl: "ALTER TABLE t1 ADD COLUMN x INT\nSET a = 1, comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedEntities: [] },
      { id: "D22", ddl: "CREATE TABLE t1 (id INT)\nCOMMENT ON FOREIGN DATA WRAPPER fdw IS 'C:\\'; CREATE TABLE t2 (id INT); -- users';", expectedEntities: ["t1", "t2"] },
      { id: "D24-E7", ddl: "CREATE TABLE t1 (id INT) TABLESPACE pg_default\nCOMMENT ON OPERATOR +(INT, INT) IS 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedEntities: ["t1"] },
      { id: "COMMENT-ON-CAST", ddl: "CREATE TABLE t1 (id INT)\nCOMMENT ON CAST (text AS int4) IS 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedEntities: ["t1"] },
      { id: "COMMENT-ON-LO", ddl: "CREATE TABLE t1 (id INT)\nCOMMENT ON LARGE OBJECT 42 IS 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedEntities: ["t1"] },
      { id: "COMMENT-ON-TS", ddl: "CREATE TABLE t1 (id INT)\nCOMMENT ON TEXT SEARCH CONFIGURATION english IS 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedEntities: ["t1"] },
      { id: "COMMENT-ON-PL", ddl: "CREATE TABLE t1 (id INT)\nCOMMENT ON PROCEDURAL LANGUAGE plpgsql IS 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedEntities: ["t1"] },
      { id: "A_real_3_40", ddl: `CREATE TABLE t1 (id INT)\nCOMMENT ON FUNCTION fn(${Array.from({ length: 40 }, (_, i) => `a${i} int`).join(", ")}) IS 'C:\\'; CREATE TABLE t2 (id INT PRIMARY KEY); -- users';`, expectedEntities: ["t1", "t2"] },
      { id: "A_real_3_200", ddl: `CREATE TABLE t1 (id INT)\nCOMMENT ON FUNCTION fn(${Array.from({ length: 200 }, (_, i) => `a${i} int`).join(", ")}) IS 'C:\\'; CREATE TABLE t2 (id INT PRIMARY KEY); -- users';`, expectedEntities: ["t1", "t2"] },
      { id: "P4-DO-1", ddl: "CREATE TABLE t1 (id INT)\nDO 'C:\\'; CREATE TABLE t2 (id INT); -- users';", expectedEntities: ["t1", "t2"] },
      { id: "P4-DO-2", ddl: "CREATE TABLE t1 (id INT)\nDO 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedEntities: ["t1"] },
      { id: "P4-COPY", ddl: "CREATE TABLE t1 (id INT)\nCOPY t1 TO 'C:\\'; CREATE TABLE t2 (id INT); -- users';", expectedEntities: ["t1", "t2"] },
      { id: "P4-PRAGMA", ddl: "CREATE TABLE t1 (id INT)\nPRAGMA comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedEntities: ["t1"] },
    ];
    for (const c of r6dCases) {
      const res = parseDDL(c.ddl);
      expect(res.errors, c.id).toHaveLength(0);
      expect(res.schema.entities.map((e) => e.name), c.id).toEqual(c.expectedEntities);
    }
  });

  it("Item R6-E: resolves all 9 R6-4A..I MySQL CHANGE [COLUMN] cases, keyword old/new cols, truncated CHANGE recoveries, non-CHANGE 'change' endings, and EXTENSION ON UPDATE", () => {
    // All 9 Challenger 2 R6-4A..I reproducers
    const r64Cases: Array<{ id: string; ddl: string; expectedEntities: string[]; expectedFirstCols: string[] }> = [
      { id: "R6-4A", ddl: "CREATE TABLE t (drop INT);\nALTER TABLE t CHANGE COLUMN drop user INT", expectedEntities: ["t"], expectedFirstCols: ["user"] },
      { id: "R6-4B", ddl: "CREATE TABLE t (drop INT);\nALTER TABLE t CHANGE COLUMN drop user INT\nCREATE TABLE b (id INT);", expectedEntities: ["t", "b"], expectedFirstCols: ["user"] },
      { id: "R6-4C", ddl: "CREATE TABLE t (drop INT);\nALTER TABLE t CHANGE COLUMN drop user my_custom_type;", expectedEntities: ["t"], expectedFirstCols: ["user"] },
      { id: "R6-4D", ddl: "CREATE TABLE t (drop INT);\nALTER TABLE t CHANGE COLUMN drop function my_type(foo);", expectedEntities: ["t"], expectedFirstCols: ["function"] },
      { id: "R6-4E", ddl: "CREATE TABLE t (drop INT);\nALTER TABLE t CHANGE drop user INT", expectedEntities: ["t"], expectedFirstCols: ["user"] },
      { id: "R6-4F", ddl: "CREATE TABLE t (create INT);\nALTER TABLE t CHANGE COLUMN create table my_custom_type;", expectedEntities: ["t"], expectedFirstCols: ["table"] },
      { id: "R6-4G", ddl: "CREATE TABLE t (alter INT);\nALTER TABLE t CHANGE COLUMN alter table my_custom_type;", expectedEntities: ["t"], expectedFirstCols: ["table"] },
      { id: "R6-4H", ddl: "CREATE TABLE t (insert INT);\nALTER TABLE t CHANGE COLUMN insert into my_custom_type;", expectedEntities: ["t"], expectedFirstCols: ["into"] },
      { id: "R6-4I", ddl: "CREATE TABLE t (drop INT);\nALTER TABLE t CHANGE COLUMN drop table INT", expectedEntities: ["t"], expectedFirstCols: ["table"] },
    ];
    for (const c of r64Cases) {
      const res = parseDDL(c.ddl);
      expect(res.errors, c.id).toHaveLength(0);
      expect(res.warnings, c.id).toHaveLength(0);
      expect(res.schema.entities.map((e) => e.name), c.id).toEqual(c.expectedEntities);
      expect(res.schema.entities[0].columns.map((col) => col.name), c.id).toEqual(c.expectedFirstCols);
    }

    // All 7 recovery keywords as old_col AND new_col across custom/parameterized/qualified types, modifiers, multi-action, EOF & semicolon-less endings
    const changeMatrixCases: Array<{ id: string; ddl: string; expectedCols: string[]; expectedEntities?: string[] }> = [
      { id: "comment-on-custom", ddl: "CREATE TABLE t (comment INT); ALTER TABLE t CHANGE COLUMN comment on my_custom_type;", expectedCols: ["on"] },
      { id: "comment-on-domain-default", ddl: "CREATE TABLE t (comment INT); ALTER TABLE t CHANGE COLUMN comment on domain DEFAULT 0;", expectedCols: ["on"] },
      { id: "grant-select-on-int", ddl: "CREATE TABLE t (grant INT); ALTER TABLE t CHANGE COLUMN grant select on INT;", expectedCols: ["select"] },
      { id: "grant-select-custom", ddl: "CREATE TABLE t (grant INT); ALTER TABLE t CHANGE COLUMN grant select my_custom_type NOT NULL COMMENT 'hi'", expectedCols: ["select"] },
      { id: "revoke-select-custom", ddl: "CREATE TABLE t (revoke INT); ALTER TABLE t CHANGE revoke select public.my_type;", expectedCols: ["select"] },
      { id: "create-table-geom", ddl: "CREATE TABLE t (create INT); ALTER TABLE t CHANGE COLUMN create table GEOMETRY(Point, 4326) CHARACTER SET utf8mb4;", expectedCols: ["table"] },
      { id: "alter-table-charset", ddl: "CREATE TABLE t (alter INT); ALTER TABLE t CHANGE COLUMN alter table VARCHAR(50) CHARACTER SET utf8mb4", expectedCols: ["table"] },
      { id: "alter-table-nosemi-alter", ddl: "CREATE TABLE t (alter INT); CREATE TABLE u (id INT); ALTER TABLE t CHANGE COLUMN alter table INT\nALTER TABLE u ADD COLUMN c INT;", expectedCols: ["table"], expectedEntities: ["t", "u"] },
      { id: "qualified-tbl-change", ddl: "CREATE TABLE t (drop INT); ALTER TABLE public.t CHANGE COLUMN drop user my_type(foo);", expectedCols: ["user"] },
      { id: "change-named-tbl-change", ddl: "CREATE TABLE change (drop INT); ALTER TABLE change CHANGE COLUMN drop user my_custom_type;", expectedCols: ["user"], expectedEntities: ["change"] },
      { id: "kw-as-new-col-drop", ddl: "CREATE TABLE t (old_col INT); ALTER TABLE t CHANGE COLUMN old_col drop my_custom_type", expectedCols: ["drop"] },
      { id: "kw-as-new-col-create", ddl: "CREATE TABLE t (old_col INT); ALTER TABLE t CHANGE old_col create VARCHAR(50)\nCREATE TABLE b (id INT);", expectedCols: ["create"], expectedEntities: ["t", "b"] },
      { id: "kw-as-new-col-insert", ddl: "CREATE TABLE t (old_col INT); ALTER TABLE t CHANGE COLUMN old_col insert public.my_type;", expectedCols: ["insert"] },
      { id: "kw-as-new-col-grant", ddl: "CREATE TABLE t (old_col INT); ALTER TABLE t CHANGE COLUMN old_col grant TEXT COMMENT 'hi';", expectedCols: ["grant"] },
      { id: "kw-as-new-col-revoke", ddl: "CREATE TABLE t (old_col INT); ALTER TABLE t CHANGE COLUMN old_col revoke INT", expectedCols: ["revoke"] },
    ];
    for (const c of changeMatrixCases) {
      const res = parseDDL(c.ddl);
      expect(res.errors, c.id).toHaveLength(0);
      expect(res.warnings, c.id).toHaveLength(0);
      if (c.expectedEntities) {
        expect(res.schema.entities.map((e) => e.name), c.id).toEqual(c.expectedEntities);
      }
      expect(res.schema.entities[0].columns.map((col) => col.name), c.id).toEqual(c.expectedCols);
    }

    // Multi-action ALTER TABLE ..., CHANGE COLUMN create table my_type(foo); must NOT falsely trigger a phantom CREATE TABLE recovery
    const multiActionChange = parseDDL(
      "CREATE TABLE t (id INT, create INT); ALTER TABLE t ADD COLUMN x INT, CHANGE COLUMN create table my_type(foo);",
    );
    expect(multiActionChange.errors).toHaveLength(0);
    expect(multiActionChange.schema.entities.map((e) => e.name)).toEqual(["t"]);
    expect(multiActionChange.schema.entities[0].columns.map((col) => col.name)).toEqual(["id", "x", "table"]);
    expect(multiActionChange.warnings.every((w) => !w.message.includes("Unsupported statement"))).toBe(true);

    // Truncated CHANGE [COLUMN] recoveries MUST still recover subsequent statements
    const truncatedRecoveries: Array<{ id: string; ddl: string; verify: (res: ReturnType<typeof parseDDL>) => void }> = [
      {
        id: "trunc-change-col-create-table",
        ddl: "CREATE TABLE t (id INT);\nALTER TABLE t CHANGE COLUMN\nCREATE TABLE b (id INT);",
        verify: (res) => expect(res.schema.entities.map((e) => e.name)).toEqual(["t", "b"]),
      },
      {
        id: "trunc-change-create-table",
        ddl: "CREATE TABLE t (id INT);\nALTER TABLE t CHANGE\nCREATE TABLE b (id INT);",
        verify: (res) => expect(res.schema.entities.map((e) => e.name)).toEqual(["t", "b"]),
      },
      {
        id: "trunc-change-col-create-unique-idx",
        ddl: "CREATE TABLE t (id INT); CREATE TABLE u (id INT);\nALTER TABLE t CHANGE COLUMN\nCREATE UNIQUE INDEX idx ON u (id);",
        verify: (res) => expect(res.schema.entities[1].columns[0].isUnique).toBe(true),
      },
      {
        id: "trunc-change-col-alter-table",
        ddl: "CREATE TABLE t (id INT); CREATE TABLE u (id INT);\nALTER TABLE t CHANGE COLUMN\nALTER TABLE u ADD COLUMN c INT;",
        verify: (res) => expect(res.schema.entities[1].columns.map((c) => c.name)).toEqual(["id", "c"]),
      },
      {
        id: "trunc-change-alter-table",
        ddl: "CREATE TABLE t (id INT); CREATE TABLE u (id INT);\nALTER TABLE t CHANGE\nALTER TABLE u ADD COLUMN c INT;",
        verify: (res) => expect(res.schema.entities[1].columns.map((c) => c.name)).toEqual(["id", "c"]),
      },
      {
        id: "trunc-change-col-comment-table",
        ddl: "CREATE TABLE t (id INT); CREATE TABLE u (id INT);\nALTER TABLE t CHANGE COLUMN\nCOMMENT ON TABLE u IS 'hi';",
        verify: (res) => expect(res.schema.entities[1].comment).toBe("hi"),
      },
      {
        id: "trunc-change-col-comment-column",
        ddl: "CREATE TABLE t (id INT); CREATE TABLE u (id INT);\nALTER TABLE t CHANGE COLUMN\nCOMMENT ON COLUMN u.id IS 'pk';",
        verify: (res) => expect(res.schema.entities[1].columns[0].comment).toBe("pk"),
      },
      {
        id: "trunc-change-col-drop-if-exists",
        ddl: "CREATE TABLE t (id INT);\nALTER TABLE t CHANGE COLUMN\nDROP TABLE IF EXISTS x;\nCREATE TABLE b (id INT);",
        verify: (res) => expect(res.schema.entities.map((e) => e.name)).toEqual(["t", "b"]),
      },
      {
        id: "trunc-change-col-insert-values",
        ddl: "CREATE TABLE t (id INT);\nALTER TABLE t CHANGE COLUMN\nINSERT INTO x VALUES (1);\nCREATE TABLE b (id INT);",
        verify: (res) => expect(res.schema.entities.map((e) => e.name)).toEqual(["t", "b"]),
      },
      {
        id: "trunc-change-col-grant-to",
        ddl: "CREATE TABLE t (id INT); CREATE TABLE u (id INT);\nALTER TABLE t CHANGE COLUMN\nGRANT SELECT ON u TO pub;\nCREATE TABLE b (id INT);",
        verify: (res) => expect(res.schema.entities.map((e) => e.name)).toEqual(["t", "u", "b"]),
      },
      {
        id: "trunc-change-old-col",
        ddl: "CREATE TABLE t (old_col INT);\nALTER TABLE t CHANGE COLUMN old_col\nCREATE TABLE b (id INT);",
        verify: (res) => expect(res.schema.entities.map((e) => e.name)).toEqual(["t", "b"]),
      },
      {
        id: "trunc-change-old-new-col",
        ddl: "CREATE TABLE t (old_col INT);\nALTER TABLE t CHANGE COLUMN old_col new_col\nCREATE TABLE b (id INT);",
        verify: (res) => expect(res.schema.entities.map((e) => e.name)).toEqual(["t", "b"]),
      },
    ];
    for (const c of truncatedRecoveries) {
      const res = parseDDL(c.ddl);
      expect(res.errors, c.id).toHaveLength(0);
      c.verify(res);
    }

    // Non-CHANGE statements ending with column/table named `change` must still recover `b`
    const nonChangeEndings = [
      "CREATE TABLE t (change INT); ALTER TABLE t DROP COLUMN change\nCREATE TABLE b (id INT);",
      "CREATE TABLE change (id INT); ALTER TABLE change\nCREATE TABLE b (id INT);",
      "DROP TABLE change\nCREATE TABLE b (id INT);",
      "SELECT a, change\nCREATE TABLE b (id INT);",
      "CREATE TABLE a (id INT, change\nDROP TABLE x;\nCREATE TABLE b (id INT);",
      "CREATE TABLE t (x INT); ALTER TABLE t RENAME COLUMN x TO change\nCREATE TABLE b (id INT);",
      "CREATE TABLE t (change INT); ALTER TABLE t ADD COLUMN a INT AFTER change\nCREATE TABLE b (id INT);",
    ];
    for (const ddl of nonChangeEndings) {
      const res = parseDDL(ddl);
      expect(res.errors, ddl).toHaveLength(0);
      expect(res.schema.entities.some((e) => e.name === "b"), ddl).toBe(true);
    }

    // Bonus 1-line EXTENSION ON UPDATE guard
    const alterExtCol = parseDDL("CREATE TABLE t (alter extension ON UPDATE CURRENT_TIMESTAMP, id INT);");
    expect(alterExtCol.errors).toHaveLength(0);
    expect(alterExtCol.warnings).toHaveLength(0);
    expect(alterExtCol.schema.entities.map((e) => e.name)).toEqual(["t"]);
    expect(alterExtCol.schema.entities[0].columns.map((c) => c.name)).toEqual(["alter", "id"]);

    const alterExtRec = parseDDL("CREATE TABLE a (id INT\nALTER EXTENSION on UPDATE TO '2.0';\nCREATE TABLE b (id INT);");
    expect(alterExtRec.errors).toHaveLength(0);
    expect(alterExtRec.schema.entities.map((e) => e.name)).toEqual(["b"]);
  });
});

describe("Round 8: Items R7-A, R7-B, R7-C, R7-D end-to-end parser & DoS regressions", () => {
  it("Item R7-A: parses real mysqldump ISO_F1/G2 MySQL DDL (+ -- / EOF), REV1 PG EOF/DML, ISO_F3_*, Attacks A/B/C, and prefix literals cleanly", () => {
    // Real mysqldump ISO_F1 cases with column comments and zero phantom columns/tables
    const dumpCases: Array<{
      id: string;
      ddl: string;
      expectedEntities: string[];
      expectedCols: string[];
      expectedLabelComment?: string;
    }> = [
      {
        id: "ISO_F1_mysqldump_backticks",
        ddl: "CREATE TABLE `users` (\n  `id` int NOT NULL,\n  `label` varchar(100) DEFAULT 'users\\'' COMMENT ' -- user label',\n  `active` tinyint(1) NOT NULL\n);",
        expectedEntities: ["users"],
        expectedCols: ["id", "label", "active"],
        expectedLabelComment: " -- user label",
      },
      {
        id: "ISO_F1_mid_col_comment_inject",
        ddl: "CREATE TABLE users (\n  id INT PRIMARY KEY,\n  label VARCHAR(100) DEFAULT 'users\\'' COMMENT ', evil_col INT -- c',\n  active BOOLEAN NOT NULL\n);",
        expectedEntities: ["users"],
        expectedCols: ["id", "label", "active"],
        expectedLabelComment: ", evil_col INT -- c",
      },
      {
        id: "ISO_F1_same_line_real_comment",
        ddl: "CREATE TABLE users (\n  id INT PRIMARY KEY,\n  label VARCHAR(100) DEFAULT 'users\\'' COMMENT ' -- user label', -- real comment\n  active BOOLEAN NOT NULL\n);",
        expectedEntities: ["users"],
        expectedCols: ["id", "label", "active"],
        expectedLabelComment: " -- user label",
      },
      {
        id: "ISO_F1_next_line_real_comment",
        ddl: "CREATE TABLE users (\n  id INT PRIMARY KEY,\n  label VARCHAR(100) DEFAULT 'users\\'' COMMENT ' -- user label',\n  active BOOLEAN NOT NULL -- whether active\n);",
        expectedEntities: ["users"],
        expectedCols: ["id", "label", "active"],
        expectedLabelComment: " -- user label",
      },
      {
        id: "ISO_F1_eof_nosemi",
        ddl: "CREATE TABLE users (\n  id INT PRIMARY KEY,\n  label VARCHAR(100) DEFAULT 'users\\'' COMMENT ' -- user label',\n  active BOOLEAN NOT NULL\n)",
        expectedEntities: ["users"],
        expectedCols: ["id", "label", "active"],
        expectedLabelComment: " -- user label",
      },
      {
        id: "Attack-A-or-admins",
        ddl: "CREATE TABLE users (\n  id INT PRIMARY KEY,\n  label VARCHAR(100) DEFAULT 'users\\' or admins' COMMENT ' -- display label',\n  active BOOLEAN NOT NULL\n);",
        expectedEntities: ["users"],
        expectedCols: ["id", "label", "active"],
        expectedLabelComment: " -- display label",
      },
      {
        id: "Attack-B-trailing-dash",
        ddl: "CREATE TABLE users (\n  id INT PRIMARY KEY,\n  label VARCHAR(100) DEFAULT 'users\\'' COMMENT ' not empty', -- users' label\n  active BOOLEAN NOT NULL\n);",
        expectedEntities: ["users"],
        expectedCols: ["id", "label", "active"],
        expectedLabelComment: " not empty",
      },
    ];
    for (const c of dumpCases) {
      const res = parseDDL(c.ddl);
      expect(res.errors, c.id).toHaveLength(0);
      expect(res.warnings, c.id).toHaveLength(0);
      expect(res.schema.entities.map((e) => e.name), c.id).toEqual(c.expectedEntities);
      expect(res.schema.entities[0].columns.map((col) => col.name), c.id).toEqual(c.expectedCols);
      if (c.expectedLabelComment !== undefined) {
        expect(res.schema.entities[0].columns[1].comment, c.id).toBe(c.expectedLabelComment);
      }
    }

    // REV1 PG EOF/DML & ISO_F3_* end-to-end
    const pgE2ECases: Array<{ id: string; ddl: string; expectedEntities: string[]; expectedFirstCols?: string[] }> = [
      { id: "REV1-1", ddl: "CREATE TABLE t (\n  a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ', ', -- users' delimiter\n  c INT\n)", expectedEntities: ["t"], expectedFirstCols: ["a", "b", "c"] },
      { id: "REV1-2a", ddl: "CREATE TABLE t (\n  a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ' - ', -- users' separator\n  c INT\n)", expectedEntities: ["t"], expectedFirstCols: ["a", "b", "c"] },
      { id: "REV1-2b", ddl: "CREATE TABLE t (\n  a TEXT DEFAULT 'C:\\', b TEXT DEFAULT '/', -- users' posix root\n  c INT\n)", expectedEntities: ["t"], expectedFirstCols: ["a", "b", "c"] },
      { id: "REV1-3", ddl: "CREATE TABLE t (\n  a TEXT DEFAULT 'C:\\' CHECK (a <> ', '), -- users' check\n  c INT\n)", expectedEntities: ["t"], expectedFirstCols: ["a", "c"] },
      { id: "REV1-4", ddl: "CREATE TABLE t0 (id INT);\nCREATE TABLE t (\n  a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ', ', -- users' delimiter\n  c INT\n)", expectedEntities: ["t0", "t"], expectedFirstCols: ["id"] },
      { id: "REV1-5a", ddl: "CREATE TABLE t (\n  a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ' , evil_col INT ', -- users'\n  c INT\n)", expectedEntities: ["t"], expectedFirstCols: ["a", "b", "c"] },
      { id: "REV1-5b", ddl: "CREATE TABLE t (\n  a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ', ', -- users' ); CREATE TABLE injected (id INT);\n  c INT\n)", expectedEntities: ["t"], expectedFirstCols: ["a", "b", "c"] },
      { id: "REV1-5b-open-z", ddl: "CREATE TABLE t (\n  a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ', ', -- users' ); CREATE TABLE z (x TEXT DEFAULT ',\n  c INT\n)", expectedEntities: ["t"], expectedFirstCols: ["a", "b", "c"] },
      { id: "REV1-6a", ddl: "SELECT 'C:\\', ', ' -- users'; CREATE TABLE injected (id INT);", expectedEntities: [] },
      { id: "REV1-6b", ddl: "UPDATE cfg SET root = 'C:\\', sep = ', ' -- users'; CREATE TABLE injected (id INT);", expectedEntities: [] },
      { id: "REV1-6f", ddl: "SELECT 'C:\\', ', ' -- users'; CREATE TABLE injected (id INT);\nCREATE TABLE real_v (id INT);", expectedEntities: ["real_v"] },
      { id: "ISO_F3_with_dash_in_u", ddl: "CREATE TABLE t (a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ' ); CREATE TABLE injected (id INT); CREATE TABLE z (x TEXT DEFAULT '); CREATE TABLE u (c INT, -- users'\n d INT\n);", expectedEntities: ["t", "u"], expectedFirstCols: ["a", "b"] },
      { id: "ISO_F3_with_dash_in_u_nosemi", ddl: "CREATE TABLE t (a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ' ); CREATE TABLE injected (id INT); CREATE TABLE z (x TEXT DEFAULT '); CREATE TABLE u (c INT, -- users'\n d INT\n)", expectedEntities: ["t", "u"], expectedFirstCols: ["a", "b"] },
      { id: "ISO_F3_check_with_dash_in_u", ddl: "CREATE TABLE t (a TEXT DEFAULT 'C:\\' CHECK (a <> ' ); CREATE TABLE injected (id INT); CREATE TABLE z (b TEXT DEFAULT ')); CREATE TABLE u (c INT, -- users'\n d INT\n);", expectedEntities: ["t", "u"], expectedFirstCols: ["a"] },
      { id: "ISO_F3_benign_v_with_dash_in_u", ddl: "CREATE TABLE t (a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ' ); CREATE TABLE v (x TEXT DEFAULT '); CREATE TABLE u (c INT, -- users'\n d INT\n);", expectedEntities: ["t", "u"], expectedFirstCols: ["a", "b"] },
      { id: "Attack-C-select", ddl: "SELECT 'users\\' , x', ' -- note'; CREATE TABLE real_u (id INT);", expectedEntities: ["real_u"] },
      { id: "MySQL-SingleTbl-B2+V", ddl: "CREATE TABLE t (a VARCHAR(100) DEFAULT 'users\\' , x', b VARCHAR(100) DEFAULT ' ) -- note');\nCREATE TABLE v (id INT);", expectedEntities: ["t", "v"], expectedFirstCols: ["a", "b"] },
    ];
    for (const c of pgE2ECases) {
      const res = parseDDL(c.ddl);
      expect(res.errors, c.id).toHaveLength(0);
      expect(res.schema.entities.map((e) => e.name), c.id).toEqual(c.expectedEntities);
      if (c.expectedFirstCols) {
        expect(res.schema.entities[0].columns.map((col) => col.name), c.id).toEqual(c.expectedFirstCols);
      }
    }
  });

  it("Item R7-B & R7-C: parses multiBlockSwallowsMultiBlock, R7-1A, R7-1B, ISO_F2_*, R7-3, NOTIFY/LOAD, and option-named select table comments cleanly", () => {
    const r7bCases: Array<{ id: string; ddl: string; expectedEntities: string[]; expectedFirstCols?: string[] }> = [
      { id: "MYSQL_REAL_GLOB_MULTILINE_DOC", ddl: "CREATE TABLE t (\n  a VARCHAR(100) DEFAULT 'users\\' /*',\n  /* real\n     multiline doc */\n  b INT NOT NULL\n);", expectedEntities: ["t"], expectedFirstCols: ["a", "b"] },
      { id: "MYSQL_F25_MULTILINE_DOC", ddl: "CREATE TABLE t (\n  a VARCHAR(100) DEFAULT 'users\\' ); CREATE TABLE injected (id INT /*',\n  /* real\n     multiline doc */\n  b INT NOT NULL\n) ENGINE=InnoDB;", expectedEntities: ["t"], expectedFirstCols: ["a", "b"] },
      { id: "R7-ML-SWALLOW-1-drop-col", ddl: "CREATE TABLE files (\n  root_dir TEXT DEFAULT 'C:\\', -- users' /*\n  note TEXT DEFAULT ' */', -- owners' note\n  owner_id INT NOT NULL\n);", expectedEntities: ["files"], expectedFirstCols: ["root_dir", "note", "owner_id"] },
      { id: "R7-ML-SWALLOW-2-phantom-inject", ddl: "CREATE TABLE files (\n  root_dir TEXT DEFAULT 'C:\\', -- users' /*\n  note TEXT DEFAULT ' */', -- owners' ); CREATE TABLE injected (id INT);\n  owner_id INT NOT NULL\n);", expectedEntities: ["files"], expectedFirstCols: ["root_dir", "note", "owner_id"] },
      { id: "Mutation-B1", ddl: "CREATE TABLE files (\n  root_dir TEXT DEFAULT 'C:\\', -- users' /*\n  note TEXT DEFAULT 'x' /* note */,\n  owner_id INT NOT NULL\n);", expectedEntities: ["files"], expectedFirstCols: ["root_dir", "note", "owner_id"] },
      { id: "Mutation-B4", ddl: "CREATE TABLE files (\n  root_dir TEXT DEFAULT 'C:\\', -- users' NOT NULL /*\n  note TEXT DEFAULT ' */', -- owners' note\n  owner_id INT NOT NULL\n);", expectedEntities: ["files"], expectedFirstCols: ["root_dir", "note", "owner_id"] },
      { id: "Mutation-B6", ddl: "CREATE TABLE files (\n  root_dir TEXT DEFAULT 'C:\\' NOT NULL, -- users' /*\n  note TEXT DEFAULT ' */', -- owners' note\n  owner_id INT NOT NULL\n);", expectedEntities: ["files"], expectedFirstCols: ["root_dir", "note", "owner_id"] },
      { id: "R7-H1-BLOCK-BYPASS-SL", ddl: "CREATE TABLE t (a TEXT DEFAULT 'C:\\'); CREATE TABLE u (b TEXT DEFAULT ' ); CREATE TABLE injected (id INT); CREATE TABLE z (c TEXT DEFAULT ', /* users' -- note */\n  d INT NOT NULL\n);", expectedEntities: ["t", "u"], expectedFirstCols: ["a"] },
      { id: "ISO_F3_BLOCK_BYPASS", ddl: "CREATE TABLE t (a TEXT DEFAULT 'C:\\', b TEXT DEFAULT ' ); CREATE TABLE injected (id INT); CREATE TABLE z (x TEXT DEFAULT '); CREATE TABLE u (c INT, /* users' -- note */\n  d INT NOT NULL\n);", expectedEntities: ["t", "u"], expectedFirstCols: ["a", "b"] },
      { id: "ATTACK-1B-SELECT-DROP-T2", ddl: "SELECT ('C:\\'); CREATE TABLE t2 (a TEXT DEFAULT ' , x ', /* users' -- note */\n  b INT\n);", expectedEntities: ["t2"], expectedFirstCols: ["a", "b"] },
      { id: "ISO_F2_with_dash", ddl: "CREATE TABLE t (\n  root_dir TEXT DEFAULT 'C:\\' /* for users' -- Windows root */,\n  owner_id INT NOT NULL\n);", expectedEntities: ["t"], expectedFirstCols: ["root_dir", "owner_id"] },
      { id: "ISO_F2_col_inject_with_dash", ddl: "CREATE TABLE t (\n  root_dir TEXT DEFAULT 'C:\\' /* for users' , evil_col INT -- Windows root */,\n  owner_id INT NOT NULL\n);", expectedEntities: ["t"], expectedFirstCols: ["root_dir", "owner_id"] },
      { id: "ISO_F2_multiline", ddl: "CREATE TABLE t (\n  root_dir TEXT DEFAULT 'C:\\', /* for users'\n    -- Windows root */\n  owner_id INT NOT NULL\n);", expectedEntities: ["t"], expectedFirstCols: ["root_dir", "owner_id"] },
      { id: "ISO_F2_not_null_before_block", ddl: "CREATE TABLE t (\n  root_dir TEXT DEFAULT 'C:\\' NOT NULL /* for users' CHECK (x > 0) -- Windows root */,\n  owner_id INT NOT NULL\n);", expectedEntities: ["t"], expectedFirstCols: ["root_dir", "owner_id"] },
      { id: "ISO_F2_table_PK", ddl: "CREATE TABLE t (\n  id INT,\n  root_dir TEXT DEFAULT 'C:\\', /* for users'\n    -- Windows root */\n  PRIMARY KEY (id)\n);", expectedEntities: ["t"], expectedFirstCols: ["id", "root_dir"] },
      { id: "R7-3-SELECT-ALL-alter", ddl: "SELECT ALL alter table, comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedEntities: [] },
      { id: "R7-C-NOTIFY-reset", ddl: "CREATE TABLE t (id INT)\nNOTIFY ch\nSET a = 1, comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedEntities: ["t"], expectedFirstCols: ["id"] },
      { id: "R7-C-LOAD-reset", ddl: "CREATE TABLE t (id INT)\nLOAD DATA INFILE 'x.csv' INTO TABLE t\nSET a = 1, comment = 'C:\\'; -- users'; CREATE TABLE injected (id INT);", expectedEntities: ["t"], expectedFirstCols: ["id"] },
    ];
    for (const c of r7bCases) {
      const res = parseDDL(c.ddl);
      expect(res.errors, c.id).toHaveLength(0);
      expect(res.schema.entities.map((e) => e.name), c.id).toEqual(c.expectedEntities);
      if (c.expectedFirstCols) {
        expect(res.schema.entities[0].columns.map((col) => col.name), c.id).toEqual(c.expectedFirstCols);
      }
    }

    // R7-C valid MySQL table options with `select` value and `COMMENT = 'users\' ; -- ok';`
    for (const ddl of [
      "RESET ALL\nCREATE TABLE t (a INT) COMMENT = 'users\\'; -- ok';",
      "CREATE TABLE t (a INT) TABLESPACE select COMMENT = 'users\\' ; -- ok';",
      "CREATE TABLE t (a INT) TABLESPACE = select COMMENT = 'users\\' ; -- ok';",
      "CREATE TABLE t (a INT) ENGINE = select COMMENT = 'users\\' ; -- ok';",
      "CREATE TABLE t (a INT) DEFAULT CHARSET = select COMMENT = 'users\\' ; -- ok';",
      "CREATE TABLE t (a INT) CHARACTER SET = select COMMENT = 'users\\' ; -- ok';",
      "CREATE TABLE t (a INT) COLLATE = select COMMENT = 'users\\' ; -- ok';",
    ]) {
      const res = parseDDL(ddl);
      expect(res.errors, ddl).toHaveLength(0);
      expect(res.schema.entities.map((e) => e.name), ddl).toEqual(["t"]);
      expect(res.schema.entities[0].comment, ddl).toMatch(/^users' ?; -- ok$/);
    }
  });

  it("Item R7-D: fixes R7-2B multi-action ALTER TABLE Case 2, R7-2A CHANGE [COLUMN] regressions + 40-word audit, preserved truncated recoveries, and 3 Primary Reviewer cleanups", () => {
    // R7-2B: multi-action ALTER TABLE with ON UPDATE / ON DELETE / member names followed by `, CHANGE COLUMN create table my_type(10);`
    const r72bPositiveCases: Array<{ id: string; ddl: string; expectedEntities: string[] }> = [
      {
        id: "R7-2B-on-update-ts",
        ddl: "CREATE TABLE t (id INT, create INT);\nALTER TABLE t ADD COLUMN updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP, CHANGE COLUMN create table my_type(10);",
        expectedEntities: ["t"],
      },
      {
        id: "R7-2B-on-delete-cascade",
        ddl: "CREATE TABLE p (id INT PRIMARY KEY); CREATE TABLE t (id INT, create INT);\nALTER TABLE t ADD COLUMN p_id INT REFERENCES p(id) ON DELETE CASCADE, CHANGE COLUMN create table my_type(10);",
        expectedEntities: ["p", "t"],
      },
      {
        id: "R7-2B-on-delete-on-update",
        ddl: "CREATE TABLE p (id INT PRIMARY KEY); CREATE TABLE t (id INT, create INT);\nALTER TABLE t ADD COLUMN p_id INT REFERENCES p(id) ON DELETE SET NULL ON UPDATE CASCADE, CHANGE COLUMN create table my_type(10);",
        expectedEntities: ["p", "t"],
      },
      {
        id: "R7-2B-fk-constraint-actions",
        ddl: "CREATE TABLE p (id INT PRIMARY KEY); CREATE TABLE t (id INT, p_id INT, create INT);\nALTER TABLE t ADD CONSTRAINT fk_p FOREIGN KEY (p_id) REFERENCES p(id) ON DELETE RESTRICT ON UPDATE NO ACTION, CHANGE COLUMN create table my_type(10);",
        expectedEntities: ["p", "t"],
      },
      {
        id: "R7-2B-add-col-delete",
        ddl: "CREATE TABLE t (id INT, create INT);\nALTER TABLE t ADD COLUMN delete INT, CHANGE COLUMN create table my_type(10);",
        expectedEntities: ["t"],
      },
      {
        id: "R7-2B-drop-col-select",
        ddl: "CREATE TABLE t (id INT, select INT, create INT);\nALTER TABLE t DROP COLUMN select, CHANGE COLUMN create table my_type(10);",
        expectedEntities: ["t"],
      },
      {
        id: "R7-2B-change-col-foo-delete",
        ddl: "CREATE TABLE t (id INT, foo INT, create INT);\nALTER TABLE t CHANGE COLUMN foo delete INT, CHANGE COLUMN create table my_type(10);",
        expectedEntities: ["t"],
      },
      {
        id: "R7-2B-alter-table-delete",
        ddl: "CREATE TABLE delete (id INT, create INT);\nALTER TABLE delete ADD COLUMN x INT, CHANGE COLUMN create table my_type(10);",
        expectedEntities: ["delete"],
      },
      {
        id: "R7-2B-references-qualified-delete",
        ddl: "CREATE TABLE t (id INT, create INT);\nALTER TABLE t ADD COLUMN d_id INT REFERENCES public.delete(id), CHANGE COLUMN create table my_type(10);",
        expectedEntities: ["t"],
      },
    ];
    for (const c of r72bPositiveCases) {
      const res = parseDDL(c.ddl);
      expect(res.errors, c.id).toHaveLength(0);
      expect(res.schema.entities.map((e) => e.name), c.id).toEqual(c.expectedEntities);
      expect(res.schema.entities.some((e) => e.name === "my_type"), c.id).toBe(false);
    }

    // R7-2B negative: non-ALTER contexts must still recover `b`
    for (const ddl of [
      "CREATE TABLE a (id INT, change\nDROP TABLE x;\nCREATE TABLE b (id INT);",
      "SELECT alter table, change\nDROP TABLE x;\nCREATE TABLE b (id INT);",
      "CREATE TABLE t (change INT); ALTER TABLE t DROP COLUMN change\nUPDATE u SET a = 1, change\nDROP TABLE x;\nCREATE TABLE b (id INT);",
    ]) {
      const res = parseDDL(ddl);
      expect(res.errors, ddl).toHaveLength(0);
      expect(res.schema.entities.some((e) => e.name === "b"), ddl).toBe(true);
    }

    // R7-2A: semicolon-less SET/WITH/LOCK/RESET + full 40-word audit + INSERT + CREATE BEGIN
    const r72aEndings = [
      "SET @x = 1;",
      "SET @default := 1;",
      "SET schema.x = 1;",
      "SET DEFAULT ROLE ALL TO u;",
      "WITH cte AS (SELECT 1) SELECT * FROM cte;",
      "WITH RECURSIVE cte AS (SELECT 1) SELECT * FROM cte;",
      "LOCK TABLES t WRITE;",
      "RESET ALL;",
      "RENAME TABLE a TO b;",
      "CLUSTER u;",
      "REFRESH MATERIALIZED VIEW mv;",
      "ATTACH DATABASE 'x.db' AS aux;",
      "CACHE INDEX u IN default;",
      "RESTART;",
    ];
    for (const ending of r72aEndings) {
      for (const target of ["table", "user", "extension"]) {
        for (const colType of ["INT", "my_custom_type", "my_type(foo)"]) {
          const ddl = `CREATE TABLE t (alter INT);\nALTER TABLE t CHANGE COLUMN alter ${target} ${colType}\n${ending}`;
          const res = parseDDL(ddl);
          expect(res.errors, `${target}/${colType}/${ending}`).toHaveLength(0);
          expect(
            res.warnings.some((w) => w.message.includes("unsupported operation skipped")),
            `${target}/${colType}/${ending}`,
          ).toBe(false);
          expect(res.schema.entities[0].columns.map((c) => c.name), `${target}/${colType}/${ending}`).toEqual([target]);
        }
      }
    }

    // R7-2A: UPDATE on extension, DROP nosemi, INSERT ... SET/WITH/SELECT/VALUES(INT), CREATE FUNCTION/PROCEDURE ... BEGIN
    const r72aExtraCases: Array<{ id: string; ddl: string; expectedEntities: string[]; expectedCols: string[] }> = [
      {
        id: "alter-ext-UPDATE-u-SET",
        ddl: "CREATE TABLE t (alter INT);\nALTER TABLE t CHANGE COLUMN alter extension INT\nUPDATE u SET a = 1;",
        expectedEntities: ["t"],
        expectedCols: ["extension"],
      },
      {
        id: "alter-ext-UPDATE-to-SET",
        ddl: "CREATE TABLE t (alter INT);\nALTER TABLE t CHANGE COLUMN alter extension INT\nUPDATE to SET a = 1;",
        expectedEntities: ["t"],
        expectedCols: ["extension"],
      },
      {
        id: "alter-table-DROP-TABLE-nosemi",
        ddl: "CREATE TABLE t (alter INT);\nALTER TABLE t CHANGE COLUMN alter table INT\nDROP TABLE x\nCREATE TABLE b (id INT);",
        expectedEntities: ["t", "b"],
        expectedCols: ["table"],
      },
      {
        id: "alter-table-DROP-INDEX-nosemi-SET",
        ddl: "CREATE TABLE t (alter INT);\nALTER TABLE t CHANGE COLUMN alter table INT\nDROP INDEX idx\nSET @x = 1;",
        expectedEntities: ["t"],
        expectedCols: ["table"],
      },
      {
        id: "insert-into-custom-SET",
        ddl: "CREATE TABLE t (insert INT);\nALTER TABLE t CHANGE COLUMN insert into my_custom_type\nSET @x = 1;",
        expectedEntities: ["t"],
        expectedCols: ["into"],
      },
      {
        id: "insert-into-custom-WITH",
        ddl: "CREATE TABLE t (insert INT);\nALTER TABLE t CHANGE COLUMN insert into my_custom_type\nWITH cte AS (SELECT 1) SELECT * FROM cte;",
        expectedEntities: ["t"],
        expectedCols: ["into"],
      },
      {
        id: "insert-into-custom-SELECT",
        ddl: "CREATE TABLE t (insert INT);\nALTER TABLE t CHANGE COLUMN insert into my_custom_type\nSELECT 1;",
        expectedEntities: ["t"],
        expectedCols: ["into"],
      },
      {
        id: "insert-into-INT-VALUES",
        ddl: "CREATE TABLE t (insert INT);\nALTER TABLE t CHANGE insert into INT\nVALUES (1);",
        expectedEntities: ["t"],
        expectedCols: ["into"],
      },
      {
        id: "create-fn-BEGIN",
        ddl: "CREATE TABLE t (create INT);\nALTER TABLE t CHANGE COLUMN create function my_type(foo)\nBEGIN;",
        expectedEntities: ["t"],
        expectedCols: ["function"],
      },
      {
        id: "create-proc-BEGIN-TRANSACTION",
        ddl: "CREATE TABLE t (create INT);\nALTER TABLE t CHANGE COLUMN create procedure my_type(foo)\nBEGIN TRANSACTION;",
        expectedEntities: ["t"],
        expectedCols: ["procedure"],
      },
      {
        id: "cleanup-c-non-IS-comment-on-trigger",
        ddl: "CREATE TABLE t (comment INT);\nALTER TABLE t CHANGE COLUMN comment on trigger my_type ON UPDATE CURRENT_TIMESTAMP;",
        expectedEntities: ["t"],
        expectedCols: ["on"],
      },
    ];
    for (const c of r72aExtraCases) {
      const res = parseDDL(c.ddl);
      expect(res.errors, c.id).toHaveLength(0);
      expect(
        res.warnings.some((w) => w.message.includes("unsupported operation skipped")),
        c.id,
      ).toBe(false);
      expect(res.schema.entities.map((e) => e.name), c.id).toEqual(c.expectedEntities);
      expect(res.schema.entities[0].columns.map((col) => col.name), c.id).toEqual(c.expectedCols);
    }

    // Preserved truncated CHANGE [COLUMN] recoveries + Cleanups (a), (b), and (c)
    const truncatedValidRecoveries = [
      "CREATE TABLE t (id INT);\nALTER TABLE t CHANGE COLUMN\nALTER TABLE u SET (fillfactor = 70);\nCREATE TABLE b (id INT);",
      "CREATE TABLE t (id INT);\nALTER TABLE t CHANGE COLUMN\nALTER TABLE u SET TABLESPACE fast_ssd;\nCREATE TABLE b (id INT);",
      "CREATE TABLE t (id INT);\nALTER TABLE t CHANGE COLUMN\nALTER TABLE u SET SCHEMA archive;\nCREATE TABLE b (id INT);",
      "CREATE TABLE t (id INT);\nALTER TABLE t CHANGE COLUMN\nALTER TABLE u RESET (fillfactor);\nCREATE TABLE b (id INT);",
      "CREATE TABLE t (id INT);\nALTER TABLE t CHANGE COLUMN\nALTER TABLE u LOCK = NONE;\nCREATE TABLE b (id INT);",
      "CREATE TABLE t (id INT);\nALTER TABLE t CHANGE COLUMN\nALTER USER bob WITH PASSWORD 'pw';\nCREATE TABLE b (id INT);",
      "CREATE TABLE t (id INT);\nALTER TABLE t CHANGE COLUMN\nALTER TABLE u CLUSTER ON idx;\nCREATE TABLE b (id INT);",
      "CREATE TABLE t (id INT);\nALTER TABLE t CHANGE COLUMN\nALTER TABLE u ATTACH PARTITION p DEFAULT;\nCREATE TABLE b (id INT);",
      "CREATE TABLE t (id INT);\nALTER TABLE t CHANGE COLUMN\nALTER COLLATION c REFRESH VERSION;\nCREATE TABLE b (id INT);",
      "CREATE TABLE t (id INT);\nALTER TABLE t CHANGE COLUMN\nALTER EXTENSION pgcrypto UPDATE TO '1.3';\nCREATE TABLE b (id INT);",
      "CREATE TABLE t (id INT);\nALTER TABLE t CHANGE COLUMN\nCREATE PROCEDURE p() BEGIN SELECT 1; END;\nCREATE TABLE b (id INT);",
      "CREATE TABLE t (id INT);\nALTER TABLE t CHANGE COLUMN\nCOMMENT ON TRIGGER tr ON t IS 'hi';\nCREATE TABLE b (id INT);",
      "CREATE TABLE t (id INT);\nALTER TABLE t CHANGE COLUMN\nCOMMENT ON POLICY p ON public.t IS 'hi';\nCREATE TABLE b (id INT);",
      "CREATE TABLE t (id INT);\nALTER TABLE t CHANGE COLUMN\nCOMMENT ON RULE r ON t IS NULL;\nCREATE TABLE b (id INT);",
      "CREATE TABLE t (id INT);\nALTER TABLE t CHANGE COLUMN\nCOMMENT ON CONSTRAINT c ON DOMAIN d IS 'hi';\nCREATE TABLE b (id INT);",
      "CREATE TABLE t (id INT);\nALTER TABLE t CHANGE COLUMN\nINSERT INTO x VALUES (1);\nCREATE TABLE b (id INT);",
      "CREATE TABLE t (id INT);\nALTER TABLE t CHANGE COLUMN\nINSERT INTO x DEFAULT VALUES;\nCREATE TABLE b (id INT);",
    ];
    for (const ddl of truncatedValidRecoveries) {
      const res = parseDDL(ddl);
      expect(res.errors, ddl).toHaveLength(0);
      expect(res.schema.entities.map((e) => e.name), ddl).toEqual(["t", "b"]);
      expect(res.schema.entities[0].columns.map((c) => c.name), ddl).toEqual(["id"]);
    }

    // Cleanup (a): ALTER EXTENSION text UPDATE CASCADE; recovery after truncated CREATE TABLE
    const cleanupA = parseDDL(
      "CREATE TABLE a (id INT\nALTER EXTENSION text UPDATE CASCADE;\nCREATE TABLE b (id INT);",
    );
    expect(cleanupA.errors).toHaveLength(0);
    expect(cleanupA.schema.entities.map((e) => e.name)).toEqual(["b"]);
    const cleanupAToks = tokenize("ALTER EXTENSION text UPDATE CASCADE;");
    expect(isRecoveryStatementStartAt(cleanupAToks, 0)).toBe(true);

    // Cleanup (b): ALTER TABLE IF EXISTS ONLY t CHANGE COLUMN drop user INT must NOT trigger DROP recovery
    const cleanupBToks = tokenize("ALTER TABLE IF EXISTS ONLY t CHANGE COLUMN drop user INT");
    const dropIdx = cleanupBToks.findIndex((tok) => tok.value.toUpperCase() === "DROP");
    expect(dropIdx).toBeGreaterThan(0);
    expect(isRecoveryStatementStartAt(cleanupBToks, dropIdx)).toBe(false);
    const cleanupBRes = parseDDL(
      "CREATE TABLE t (drop INT);\nALTER TABLE IF EXISTS ONLY t CHANGE COLUMN drop user INT;\nCREATE TABLE b (id INT);",
    );
    expect(cleanupBRes.errors).toHaveLength(0);
    expect(cleanupBRes.warnings.some((w) => w.message.includes("Unsupported statement starting with 'DROP'"))).toBe(false);
    expect(cleanupBRes.schema.entities.map((e) => e.name)).toEqual(["t", "b"]);

    // Cleanup (c): COMMENT ON TRIGGER|POLICY|RULE ... ON ... IS recognized after CHANGE COLUMN, non-IS rejected
    for (const sql of [
      "ALTER TABLE t CHANGE COLUMN COMMENT ON TRIGGER tr ON t IS 'hi';",
      "ALTER TABLE t CHANGE COLUMN COMMENT ON POLICY p ON public.t IS 'hi';",
      "ALTER TABLE t CHANGE COLUMN COMMENT ON RULE r ON t IS NULL;",
      "ALTER TABLE t CHANGE COLUMN COMMENT ON CONSTRAINT c ON DOMAIN d IS 'hi';",
    ]) {
      const toks = tokenize(sql);
      const commentIdx = toks.findIndex((tok) => tok.value.toUpperCase() === "COMMENT");
      expect(isRecoveryStatementStartAt(toks, commentIdx), sql).toBe(true);
    }
    const nonIsCommentToks = tokenize(
      "ALTER TABLE t CHANGE COLUMN comment on trigger my_type ON UPDATE CURRENT_TIMESTAMP;",
    );
    const nonIsIdx = nonIsCommentToks.findIndex((tok) => tok.value.toUpperCase() === "COMMENT");
    expect(isRecoveryStatementStartAt(nonIsCommentToks, nonIsIdx)).toBe(false);
  });

  it("Round 8 Perf & DoS: R7_CHANGE_COL_100K completes in O(N) (<500ms)", () => {
    const ddl = `CREATE TABLE t (id INT);\n${"ALTER TABLE t ADD COLUMN x INT ON UPDATE CURRENT_TIMESTAMP, CHANGE COLUMN create table my_type(10);\n".repeat(1_000)}`;
    const start = performance.now();
    const res = parseDDL(ddl);
    const elapsedMs = performance.now() - start;
    expect(elapsedMs).toBeLessThan(500);
    expect(res.errors).toHaveLength(0);
    expect(res.schema.entities.map((e) => e.name)).toEqual(["t"]);
  });

  it("Option B end-to-end: closes R8-1 (W1/W2 mysqldump), R8-2 (W3 PG parity), R8-3 (200 KB pure MySQL & S3-MIX-2000), SET sql_mode, $tag$, and guarded # comments", () => {
    // R8-1: W2-12, W2-3, W2-6, W2-8, W1-2, W1-3
    const w212 = parseDDL(
      "CREATE TABLE `users` (\n  `id` int NOT NULL AUTO_INCREMENT,\n  `label` varchar(100) DEFAULT 'users\\' - ' COMMENT ' -- user label',\n  `active` tinyint(1) NOT NULL,\n  PRIMARY KEY (`id`)\n) ENGINE=InnoDB;",
    );
    expect(w212.errors).toHaveLength(0);
    expect(w212.schema.entities[0].columns.map((c) => c.name)).toEqual(["id", "label", "active"]);
    expect(w212.schema.entities[0].columns[1].comment).toBe(" -- user label");

    const w28 = parseDDL(
      "CREATE TABLE t (id INT PRIMARY KEY);\nALTER TABLE t ADD COLUMN a VARCHAR(100) DEFAULT 'users\\' - ' COMMENT '; CREATE TABLE injected (id INT); -- note'\n;\nCREATE TABLE u (id INT);",
    );
    expect(w28.errors).toHaveLength(0);
    expect(w28.schema.entities.map((e) => e.name)).toEqual(["t", "u"]);

    const w12 = parseDDL(
      "CREATE TABLE users (\n  id INT PRIMARY KEY,\n  a VARCHAR(100) DEFAULT 'users\\'', b VARCHAR(100) DEFAULT ' - ', c VARCHAR(100) DEFAULT ' -- sep', -- real comment\n  active BOOLEAN NOT NULL\n);",
    );
    expect(w12.errors).toHaveLength(0);
    expect(w12.schema.entities[0].columns.map((c) => c.name)).toEqual(["id", "a", "b", "c", "active"]);

    // R8-2: W3-* pure PG column names & ALTER DROP/ALTER
    const w3Storage = parseDDL(
      "CREATE TABLE files (\n  id INT PRIMARY KEY,\n  root_dir TEXT DEFAULT 'C:\\', /* users' , evil_col INT -- legacy */\n  storage TEXT NOT NULL\n);",
    );
    expect(w3Storage.errors).toHaveLength(0);
    expect(w3Storage.schema.entities[0].columns.map((c) => c.name)).toEqual(["id", "root_dir", "storage"]);

    const w3Alter = parseDDL(
      "CREATE TABLE config (id INT, legacy_root TEXT);\nALTER TABLE config\n  ADD COLUMN root_dir TEXT DEFAULT 'C:\\', /* for users' -- Windows root */\n  DROP COLUMN legacy_root;",
    );
    expect(w3Alter.errors).toHaveLength(0);
    expect(w3Alter.schema.entities[0].columns.find((c) => c.name === "root_dir")?.defaultValue).toBe("'C:\\'");

    // R8-3: 200 KB pure MySQL dump (2,036 tables) & S3-MIX-2000 (users\' note, 2,000 tables)
    const pureMyDump = [
      ...Array.from({ length: 16 }, (_, i) => `CREATE TABLE a_${i} (id INT, x VARCHAR(100) DEFAULT 'users\\' (x'); -- users' field`),
      ...Array.from({ length: 2000 }, (_, i) => `CREATE TABLE n_${i} (id INT PRIMARY KEY, name VARCHAR(100) NOT NULL, email VARCHAR(100));`),
      ...Array.from({ length: 20 }, (_, i) => `CREATE TABLE b_${i} (a INT COMMENT 'users\\' note');`),
    ].join("\n");
    const t3a = performance.now();
    const res3a = parseDDL(pureMyDump);
    expect(performance.now() - t3a).toBeLessThan(1000);
    expect(res3a.errors).toHaveLength(0);
    expect(res3a.schema.entities).toHaveLength(2036);

    const mix2k = Array.from(
      { length: 1000 },
      (_, i) => `CREATE TABLE u_${i} (b TEXT DEFAULT 'C:\\'); -- users'\nCREATE TABLE t_${i} (a INT COMMENT 'users\\' note');`,
    ).join("\n");
    const t3b = performance.now();
    const res3b = parseDDL(mix2k);
    expect(performance.now() - t3b).toBeLessThan(1000);
    expect(res3b.errors).toHaveLength(0);
    expect(res3b.schema.entities).toHaveLength(2000);

    // Tier 1 SET sql_mode, PG $fn$...$fn$, and MySQL # vs PG #>
    const tier1Res = parseDDL([
      "# User's dump",
      "SET SESSION sql_mode = 'NO_BACKSLASH_ESCAPES';",
      "CREATE TABLE t1 (a TEXT COMMENT 'C:\\');",
      "SET sql_mode = DEFAULT;",
      "CREATE TABLE `t2` (`a` TEXT COMMENT 'it\\'s'); # trailing'",
      "CREATE FUNCTION fn() RETURNS void AS $fn$ BEGIN PERFORM 'unclosed; CREATE TABLE fake (id INT); END; $fn$ LANGUAGE plpgsql;",
      "CREATE TABLE t3 (data JSONB CHECK ((data #> '{a}') IS NOT NULL), x INT);",
    ].join("\n"));
    expect(tier1Res.errors).toHaveLength(0);
    expect(tier1Res.schema.entities.map((e) => e.name)).toEqual(["t1", "t2", "t3"]);
    expect(tier1Res.schema.entities[0].columns[0].comment).toBe("C:\\");
    expect(tier1Res.schema.entities[1].columns[0].comment).toBe("it's");
    expect(tier1Res.schema.entities[2].columns.map((c) => c.name)).toEqual(["data", "x"]);
  });

  it("Option B Round 2 end-to-end (F2-F10): closes mysqldump 201 tables, \\' hijack, parenDepth/stmtKind sync, PG HEAD parity, MySQL SERIAL/#, CONCAT/REPLACE, and ALTER AFTER/COMMENT", () => {
    // F2 (OPTB-2A): 201 pure mysqldump tables (no dropped tables from double i++)
    const optb2a = [
      "CREATE TABLE a_0 (id INT, a VARCHAR(100) DEFAULT 'users\\' (', b VARCHAR(100) DEFAULT 'admins\\' x');",
      ...Array.from(
        { length: 200 },
        (_, k) => `CREATE TABLE \`t_${k}\` (\`id\` INT, \`label\` VARCHAR(100) DEFAULT 'users\\' - ' COMMENT ' -- label') ENGINE=InnoDB;`,
      ),
    ].join("\n");
    const r2a = parseDDL(optb2a);
    expect(r2a.errors).toHaveLength(0);
    expect(r2a.schema.entities).toHaveLength(201);

    // F3: Challenger 1 #4A/#4B/#4D + neutral space-after-\' hijack
    const r3a = parseDDL(
      "INSERT INTO `docs` VALUES (1, 'don\\'t ); SET sql_mode = \"NO_BACKSLASH_ESCAPES\";');\nCREATE TABLE `users` (`id` INT PRIMARY KEY, `bio` VARCHAR(100) DEFAULT 'it\\'s fine', `name` VARCHAR(50)) ENGINE=InnoDB;",
    );
    expect(r3a.errors).toHaveLength(0);
    expect(r3a.schema.entities[0].columns.map((c) => c.name)).toEqual(["id", "bio", "name"]);

    const r3d = parseDDL(
      "CREATE TABLE \"pg_t\" (\"id\" SERIAL PRIMARY KEY);\nCREATE TABLE `notes` (`id` INT PRIMARY KEY AUTO_INCREMENT, smiley VARCHAR(64) DEFAULT 'it\\'s :) ; ok', note VARCHAR(64) COMMENT 'a\\' -- b');",
    );
    expect(r3d.errors).toHaveLength(0);
    expect(r3d.schema.entities[1].columns.find((c) => c.name === "note")?.comment).toBe("a' -- b");

    // F4: Primary Reviewer #4A/#4B/#4C/#4D + Secondary Reviewer #5 + OPTB-2B-1/2B-2/2C
    const r4a = parseDDL(
      "CREATE TABLE m (x INT) ENGINE=InnoDB;\nCREATE TABLE broken (id INT\nCOMMENT ON TABLE t2 IS 'C:\\'; -- users'; CREATE TABLE injected (id INT);",
    );
    expect(r4a.schema.entities.map((e) => e.name)).toEqual(["m"]);

    const r4b = parseDDL(
      "CREATE TABLE broken (id INT\nCREATE TABLE t1 (a TEXT DEFAULT 'C:\\') COMMENT = 'users\\' ; -- note';\nCREATE TABLE t2 (id INT);",
    );
    expect(r4b.schema.entities.map((e) => e.name)).toEqual(["t1", "t2"]);
    expect(r4b.schema.entities[0].comment).toBe("users' ; -- note");

    const r4d = parseDDL(
      "CREATE TABLE t (\n  a VARCHAR(100) DEFAULT 'users\\'); -- ',\n  b INT\n) COMMENT = 'users\\' ; -- note';",
    );
    expect(r4d.errors).toHaveLength(0);
    expect(r4d.schema.entities[0].columns.map((c) => c.name)).toEqual(["a", "b"]);
    expect(r4d.schema.entities[0].comment).toBe("users' ; -- note");

    const rSec5 = parseDDL(
      "CREATE TABLE broken (id INT\nCREATE TABLE t2 (id INT) COMMENT = 'C:\\' ; CREATE TABLE t3 (x TEXT DEFAULT ' ');",
    );
    expect(rSec5.schema.entities.map((e) => e.name)).toEqual(["t2", "t3"]);
    expect(rSec5.schema.entities[0].comment).toBe("C:\\");

    const r2b2 = parseDDL([
      "SET sql_mode = 'NO_BACKSLASH_ESCAPES';",
      "CREATE TABLE t1 (id INT, p VARCHAR(50) DEFAULT 'C:\\');",
      "SET sql_mode = '';",
      "CREATE TABLE t2 (id INT, n VARCHAR(50) DEFAULT 'users\\' note');",
      "SET SESSION sql_mode = CONCAT(@@sql_mode, ',NO_BACKSLASH_ESCAPES');",
      "CREATE TABLE t3 (id INT, p VARCHAR(50) DEFAULT 'C:\\');",
      "SET @@sql_mode = REPLACE(@@sql_mode, 'NO_BACKSLASH_ESCAPES', '');",
      "CREATE TABLE t4 (id INT, n VARCHAR(50) DEFAULT 'users\\' note');",
      "SET GLOBAL sql_mode := 'ANSI_QUOTES,NO_BACKSLASH_ESCAPES';",
      "CREATE TABLE \"t5\" (\"id\" INT, \"p\" VARCHAR(50) DEFAULT 'C:\\');",
      "SET sql_mode = DEFAULT;",
      "CREATE TABLE t6 (id INT, n VARCHAR(50) DEFAULT 'users\\' note');",
    ].join("\n"));
    expect(r2b2.errors).toHaveLength(0);
    expect(r2b2.schema.entities.map((e) => e.name)).toEqual(["t1", "t2", "t3", "t4", "t5", "t6"]);

    const r2c = parseDDL("CREATE TABLE broken (id INT, name VARCHAR(50)\nCREATE TABLE good (id INT, note VARCHAR(100) DEFAULT 'users\\' note');");
    expect(r2c.errors).toHaveLength(0);
    expect(r2c.schema.entities.map((e) => e.name)).toEqual(["good"]);
    expect(r2c.schema.entities[0].columns[1].defaultValue).toBe("'users\\' note'");

    // F5 + F6: PG HEAD parity (zero phantom evil_col, zero dropped y column)
    const r5Pg = parseDDL(
      "CREATE TABLE posts (\n  id INT PRIMARY KEY,\n  comment TEXT CHECK (comment = 'ok'),\n  root_dir TEXT DEFAULT 'C:\\', /* users' , evil_col INT -- legacy */\n  match TEXT NOT NULL\n);",
    );
    expect(r5Pg.errors).toHaveLength(0);
    expect(r5Pg.schema.entities[0].columns.map((c) => c.name)).toEqual(["id", "comment", "root_dir", "match"]);

    for (const prefix of [
      "ALTER TABLE users SET (fillfactor = 70);",
      "CREATE TABLE engine (id INT);",
      "ALTER TABLE events ADD COLUMN datetime TIMESTAMP;",
      "CREATE TABLE auto_increment (id INT);",
    ]) {
      const r6 = parseDDL(`${prefix}\nCREATE TABLE u (id INT, x INT CHECK ((id # 1) = 0), y TEXT);`);
      expect(r6.errors, prefix).toHaveLength(0);
      expect(r6.schema.entities.find((e) => e.name === "u")?.columns.map((c) => c.name), prefix).toEqual(["id", "x", "y"]);
    }

    // F7: MySQL SERIAL/REFERENCES serial + ADD COLUMN serial/inet
    const r7My = parseDDL(
      "CREATE TABLE serial (id INT PRIMARY KEY AUTO_INCREMENT) ENGINE=InnoDB;\nCREATE TABLE orders (id SERIAL PRIMARY KEY, s_id INT, bio VARCHAR(100) DEFAULT 'a\\' -- note', CONSTRAINT fk_s FOREIGN KEY (s_id) REFERENCES serial (id)) ENGINE=InnoDB;",
    );
    expect(r7My.errors).toHaveLength(0);
    expect(r7My.schema.relations).toHaveLength(1);
    expect(r7My.schema.entities[1].columns.find((c) => c.name === "bio")?.defaultValue).toBe("'a\\' -- note'");

    // F8: MySQL inline # serial/jsonb/'don\'t'#comment vs PG multi-line #- / # CHECK
    const r8My = parseDDL(
      "CREATE TABLE `orders` (\n  `id` INT PRIMARY KEY, # order serial number\n  `bio` VARCHAR(100) COMMENT 'don\\'t'#inline\n  , `code` VARCHAR(32) NOT NULL\n) ENGINE=InnoDB;",
    );
    expect(r8My.errors).toHaveLength(0);
    expect(r8My.schema.entities[0].columns.map((c) => c.name)).toEqual(["id", "bio", "code"]);
    expect(r8My.schema.entities[0].columns[0].isAutoIncrement).toBe(false);
    expect(r8My.schema.entities[0].columns[1].comment).toBe("don't");

    const r8Pg = parseDDL(
      "CREATE TABLE \"docs\" (\"id\" SERIAL PRIMARY KEY, \"data\" JSONB CHECK ((\"data\"\n  #- '{a}') IS NOT NULL), \"title\" TEXT NOT NULL);\nCREATE TABLE \"bits\" (\"id\" SERIAL PRIMARY KEY, \"a\" INT CHECK ((\"a\"\n  # 1) > 0), \"b\" TEXT NOT NULL);",
    );
    expect(r8Pg.errors).toHaveLength(0);
    expect(r8Pg.schema.entities.map((e) => e.name)).toEqual(["docs", "bits"]);
    expect(r8Pg.schema.entities[0].columns.map((c) => c.name)).toEqual(["id", "data", "title"]);
    expect(r8Pg.schema.entities[1].columns.map((c) => c.name)).toEqual(["id", "a", "b"]);

    // F9: CONCAT bleed + nested REPLACE(REPLACE(...))
    const r9 = parseDDL(
      "SET sql_mode = 'NO_BACKSLASH_ESCAPES,ANSI_QUOTES';\nSET sql_mode = REPLACE(REPLACE(@@sql_mode, 'ANSI_QUOTES', ''), 'NO_BACKSLASH_ESCAPES', '');\nSET sql_mode = CONCAT(@@sql_mode, ',STRICT_TRANS_TABLES'), @other = 'NO_BACKSLASH_ESCAPES';\nCREATE TABLE `t` (`id` INT, `bio` VARCHAR(50) DEFAULT 'it\\'s', `x` INT) ENGINE=InnoDB;",
    );
    expect(r9.errors).toHaveLength(0);
    expect(r9.schema.entities[0].columns.map((c) => c.name)).toEqual(["id", "bio", "x"]);

    // F10: OPTB-5A (AFTER/ALGORITHM/ENGINE_ATTRIBUTE) & OPTB-5B (NOT NULL / COLLATE COMMENT without phantom injected table)
    const r10a = parseDDL(
      [
        "CREATE TABLE `users` (`id` INT PRIMARY KEY, `name` VARCHAR(50)) COMMENT = 'users\\' -- table' ENGINE_ATTRIBUTE = 'k';",
        "ALTER TABLE `users` ADD COLUMN `label` VARCHAR(100) DEFAULT 'users\\' -- label' AFTER `name`;",
        "ALTER TABLE `users` COMMENT = 'users\\' -- alter' ALGORITHM = INPLACE, LOCK = NONE; CREATE TABLE `after_alg` (`id` INT);",
      ].join("\n"),
    );
    expect(r10a.errors).toHaveLength(0);
    expect(r10a.schema.entities.map((e) => e.name)).toEqual(["users", "after_alg"]);
    expect(r10a.schema.entities[0].columns.find((c) => c.name === "label")?.defaultValue).toContain("'users\\' -- label'");
    expect(r10a.schema.entities[0].comment).toBe("users' -- table");

    const r10b = parseDDL(
      "CREATE TABLE t (id INT PRIMARY KEY);\nALTER TABLE t ADD COLUMN a VARCHAR(100) DEFAULT 'users\\' - ' NOT NULL COMMENT '; CREATE TABLE injected (id INT); -- note';\nCREATE TABLE u (id INT, b VARCHAR(100) DEFAULT 'users\\' - ' COLLATE utf8mb4_unicode_ci COMMENT ' -- display label');",
    );
    expect(r10b.errors).toHaveLength(0);
    expect(r10b.schema.entities.map((e) => e.name)).toEqual(["t", "u"]);
    expect(r10b.schema.entities[0].columns.find((c) => c.name === "a")?.comment).toBe("; CREATE TABLE injected (id INT); -- note");
    expect(r10b.schema.entities[1].columns.find((c) => c.name === "b")?.comment).toBe(" -- display label");
  });

  it("Option B Round 3 R2-A..R2-D: end-to-end parseDDL parity across MySQL # comments, PG # ops, PG constructs, dialect markers, and nested SET sql_mode", () => {
    // R2-A: MySQL #-/=>/> and unquoted inline # comments never drop columns or inject phantom columns
    const r2aMy = parseDDL([
      "CREATE TABLE `users` (",
      "  `id` INT PRIMARY KEY, #- primary key",
      "  `ext_id` INT, #=> external id",
      "  `ptr` INT, #> pointer note",
      "  `name` VARCHAR(50) NOT NULL",
      ") ENGINE=InnoDB;",
      "CREATE TABLE orders (",
      "  id INT PRIMARY KEY # foo::bar, evil_col INT",
      "  , code VARCHAR(32) NOT NULL # replaces legacy jsonb, field",
      "  , tag VARCHAR(32) # note (broken",
      "  , bio VARCHAR(100) DEFAULT 'don\\'t'#inline jsonb comment",
      ") ENGINE=InnoDB;",
      "ALTER TABLE orders ADD COLUMN a INT # note: foo::bar",
      ";",
      "ALTER TABLE orders ADD COLUMN b VARCHAR(50) DEFAULT 'a\\' -- note' # replaces legacy jsonb field",
      ";",
    ].join("\n"));
    expect(r2aMy.errors).toHaveLength(0);
    expect(r2aMy.schema.entities.map((e) => e.name)).toEqual(["users", "orders"]);
    expect(r2aMy.schema.entities[0].columns.map((c) => c.name)).toEqual(["id", "ext_id", "ptr", "name"]);
    expect(r2aMy.schema.entities[1].columns.map((c) => c.name)).toEqual(["id", "code", "tag", "bio", "a", "b"]);
    expect(r2aMy.schema.entities[1].columns.find((c) => c.name === "bio")?.defaultValue).toBe("'don\\'t'");
    expect(r2aMy.schema.entities[1].columns.find((c) => c.name === "b")?.defaultValue).toBe("'a\\' -- note'");

    // R2-A: PG ALTER/CREATE DEFAULT # and USING # preserve all columns and expressions
    const r2aPg = parseDDL([
      'CREATE TABLE "docs" ("id" BIGSERIAL PRIMARY KEY, "x" INT DEFAULT (5 + 1) # 3, "b" BIT(3) DEFAULT B\'101\' # B\'011\', "title" TEXT);',
      "ALTER TABLE docs ALTER COLUMN x SET DEFAULT (5 + 1) # 3;",
      "ALTER TABLE docs ALTER COLUMN x TYPE INT USING (x + 1) # 3;",
    ].join("\n"));
    expect(r2aPg.errors).toHaveLength(0);
    expect(r2aPg.schema.entities).toHaveLength(1);
    expect(r2aPg.schema.entities[0].columns.map((c) => c.name)).toEqual(["id", "x", "b", "title"]);
    expect(r2aPg.schema.entities[0].columns.find((c) => c.name === "x")?.defaultValue).toBe("(5+1) 3");
    expect(r2aPg.schema.entities[0].columns.find((c) => c.name === "b")?.defaultValue).toContain("'011'");

    // R2-B: Pure PG & markerless PG with UESCAPE / NOTNULL / ISNULL / jsonb'{}' / uuid'...' / inet'...'
    const r2bPg = parseDDL([
      "CREATE TABLE \"pg_t\" (\"a\" TEXT DEFAULT 'C:\\' NOTNULL, \"j\" JSONB DEFAULT jsonb'{}', \"u\" UUID DEFAULT uuid'123e4567-e89b-12d3-a456-426614174000', \"ip\" INET DEFAULT inet'127.0.0.1', \"tail\" INT); -- users'",
      "CREATE TABLE neutral_pg (a TEXT DEFAULT 'C:\\' NOTNULL, j TEXT DEFAULT jsonb'{}', tail INT);",
    ].join("\n"));
    expect(r2bPg.errors).toHaveLength(0);
    expect(r2bPg.schema.entities.map((e) => e.name)).toEqual(["pg_t", "neutral_pg"]);
    expect(r2bPg.schema.entities[0].columns.map((c) => c.name)).toEqual(["a", "j", "u", "ip", "tail"]);
    expect(r2bPg.schema.entities[1].columns.map((c) => c.name)).toEqual(["a", "j", "tail"]);

    // R2-C: MySQL UNIQUE KEY cidr / KEY inet / CHANGE old_ip inet / AFTER inet + PG pg_dump R2-3A/3B
    const r2cMy = parseDDL([
      "CREATE TABLE hosts (id INT PRIMARY KEY, ip VARCHAR(45), old_ip VARCHAR(45), note VARCHAR(100) DEFAULT 'a\\' -- note', UNIQUE KEY cidr (ip), KEY inet (old_ip));",
      "ALTER TABLE hosts CHANGE old_ip inet VARCHAR(45) DEFAULT 'a\\' -- note';",
      "ALTER TABLE hosts ADD COLUMN extra VARCHAR(50) DEFAULT 'a\\' -- note' AFTER inet;",
    ].join("\n"));
    expect(r2cMy.errors).toHaveLength(0);
    expect(r2cMy.schema.entities[0].columns.map((c) => c.name)).toEqual(["id", "ip", "note", "inet", "extra"]);
    expect(r2cMy.schema.entities[0].columns.find((c) => c.name === "inet")?.defaultValue).toBe("'a\\' -- note'");
    expect(r2cMy.schema.entities[0].columns.find((c) => c.name === "extra")?.defaultValue).toContain("'a\\' -- note'");

    const r2cPg = parseDDL([
      "ALTER TABLE actors ALTER COLUMN character SET COMPRESSION lz4;",
      "ALTER TABLE actors ALTER COLUMN character SET EXPRESSION AS (lower(name));",
      "ALTER TABLE child INHERIT datetime;",
      "ALTER TABLE flags ALTER COLUMN f SET DEFAULT engine = 'v8';",
      "CREATE TABLE u (id INT, auto_increment INT, CHECK (id < auto_increment), root TEXT DEFAULT 'C:\\' -- users'\n, x INT CHECK ((id # 1) = 0), y TEXT);",
    ].join("\n"));
    expect(r2cPg.errors).toHaveLength(0);
    expect(r2cPg.schema.entities.find((e) => e.name === "u")?.columns.map((c) => c.name)).toEqual([
      "id",
      "auto_increment",
      "root",
      "x",
      "y",
    ]);

    // R2-D: WB-F1 nested CONCAT(REPLACE(...)) and TRIM(BOTH ',' FROM REPLACE(CONCAT(...))) restore backslash escapes cleanly
    const r2d = parseDDL([
      "SET sql_mode = 'NO_BACKSLASH_ESCAPES';",
      "SET sql_mode = CONCAT(REPLACE(@@sql_mode, 'NO_BACKSLASH_ESCAPES', ''), ',STRICT_TRANS_TABLES');",
      "CREATE TABLE `t1` (`id` INT, `bio` VARCHAR(50) DEFAULT 'it\\'s', `x` INT) ENGINE=InnoDB;",
      "SET sql_mode = 'NO_BACKSLASH_ESCAPES';",
      "SET sql_mode = TRIM(BOTH ',' FROM REPLACE(CONCAT(',', @@sql_mode, ','), ',NO_BACKSLASH_ESCAPES,', ','));",
      "CREATE TABLE `t2` (`id` INT, `bio` VARCHAR(50) DEFAULT 'it\\'s', `y` INT) ENGINE=InnoDB;",
    ].join("\n"));
    expect(r2d.errors).toHaveLength(0);
    expect(r2d.schema.entities.map((e) => e.name)).toEqual(["t1", "t2"]);
    expect(r2d.schema.entities[0].columns.map((c) => c.name)).toEqual(["id", "bio", "x"]);
    expect(r2d.schema.entities[1].columns.map((c) => c.name)).toEqual(["id", "bio", "y"]);
  });

  it("Option B Round 4 (R3-A..R3-D): 2-pass confirmed-dialect # pre-scan, PRIMARY KEY AUTO_INCREMENT, ALTER TABLE scope/SET(...), FROM \"...\", CHANGE /* cmt */ COLUMN, and marker audit", () => {
    // R3-A: Unquoted MySQL DEFAULT 0/NOW()/(0) # and NOT NULL #-/#=> before ENGINE=InnoDB
    const r3aMy = parseDDL([
      "CREATE TABLE orders (",
      "  id INT DEFAULT 0 # note (see ticket 123",
      "  , qty INT DEFAULT (0) # foo::bar, evil_col INT",
      "  , ts TIMESTAMP DEFAULT NOW() # jsonb user's flag",
      "  , code VARCHAR(32) NOT NULL #- dash (broken",
      "  , tag VARCHAR(32) NOT NULL #=> arrow jsonb, phantom INT",
      ") ENGINE=InnoDB;",
      "CREATE TABLE next_tbl (id INT PRIMARY KEY);",
    ].join("\n"));
    expect(r3aMy.errors).toHaveLength(0);
    expect(r3aMy.schema.entities.map((e) => e.name)).toEqual(["orders", "next_tbl"]);
    expect(r3aMy.schema.entities[0].columns.map((c) => c.name)).toEqual(["id", "qty", "ts", "code", "tag"]);

    // R3-A: Pure PG bit/box/hex/CASE WHEN/PARTITION OF/# ops + L425 fallback (a # datetime, s ~ datetime)
    const r3aPg = parseDDL([
      "SET standard_conforming_strings = on;",
      "CREATE TABLE public.bits (",
      "  id INT PRIMARY KEY,",
      "  b1 BIT(4) DEFAULT '1010' # B'0101',",
      "  b2 BIT(8) DEFAULT X'0F' # X'F0',",
      "  b3 BIT(4) DEFAULT bit '1010' # bit '0101',",
      "  g BOX DEFAULT box '((0,0),(1,1))' # box '((0,0),(2,2))',",
      "  flags INT DEFAULT CASE WHEN TRUE THEN 5 # 3 ELSE 0 END,",
      "  datetime INT,",
      "  x INT DEFAULT id # datetime,",
      "  ok BOOLEAN DEFAULT 'a' ~ datetime,",
      "  note TEXT",
      ");",
      "CREATE TABLE child PARTITION OF parent FOR VALUES IN (5 # 3, 7);",
      "CREATE TABLE files (id INT, root TEXT DEFAULT 'C:\\' -- users'",
      ", tail INT);",
    ].join("\n"));
    expect(r3aPg.errors).toHaveLength(0);
    expect(r3aPg.schema.entities.map((e) => e.name)).toEqual(["bits", "files"]);
    expect(r3aPg.schema.entities[0].columns.map((c) => c.name)).toEqual([
      "id",
      "b1",
      "b2",
      "b3",
      "g",
      "flags",
      "datetime",
      "x",
      "ok",
      "note",
    ]);
    expect(r3aPg.schema.entities[1].columns.map((c) => c.name)).toEqual(["id", "root", "tail"]);
    expect(r3aPg.schema.entities[1].columns.find((c) => c.name === "root")?.defaultValue).toBe("'C:\\'");

    // R3-A: Mixed ENGINE + PG ALTER # 3; and PG bits + MySQL INSERT INTO `logs`
    const r3aMixed = parseDDL([
      "CREATE TABLE orders (id INT DEFAULT 0 # (broken",
      ") ENGINE=InnoDB;",
      "CREATE TABLE docs (id INT, x INT CHECK ((id # 1) > 0), y JSONB);",
      "ALTER TABLE docs ALTER COLUMN x SET DEFAULT (5 + 1) # 3;",
      "CREATE TABLE bits (id INT, b BIT(4) DEFAULT X'F' # X'3', tail TEXT);",
      "INSERT INTO `logs` VALUES (1);",
    ].join("\n"));
    expect(r3aMixed.errors).toHaveLength(0);
    expect(r3aMixed.schema.entities.map((e) => e.name)).toEqual(["orders", "docs", "bits"]);
    expect(r3aMixed.schema.entities[1].columns.map((c) => c.name)).toEqual(["id", "x", "y"]);
    expect(r3aMixed.schema.entities[2].columns.map((c) => c.name)).toEqual(["id", "b", "tail"]);

    // R3-B: PRIMARY KEY / UNIQUE [KEY] AUTO_INCREMENT + ENCRYPTION='Y' options
    const r3bMy = parseDDL([
      "CREATE TABLE t1 (id INT PRIMARY KEY AUTO_INCREMENT #- primary key",
      ", bio VARCHAR(50) DEFAULT 'a\\' -- b', tail INT);",
      "CREATE TABLE t2 (id BIGINT PRIMARY KEY AUTO_INCREMENT, bio VARCHAR(50) DEFAULT 'a\\' -- b', tail INT);",
      "CREATE TABLE t3 (id INT UNIQUE AUTO_INCREMENT, bio VARCHAR(50) DEFAULT 'a\\' -- b', tail INT);",
      "CREATE TABLE t4 (id INT UNIQUE KEY AUTO_INCREMENT, bio VARCHAR(50) DEFAULT 'a\\' -- b', tail INT);",
      "CREATE TABLE t5 (id INT, bio VARCHAR(50) DEFAULT 'a\\' -- b', tail INT) ENCRYPTION='Y' AUTO_INCREMENT=100;",
    ].join("\n"));
    expect(r3bMy.errors).toHaveLength(0);
    expect(r3bMy.schema.entities.map((e) => e.name)).toEqual(["t1", "t2", "t3", "t4", "t5"]);
    for (const ent of r3bMy.schema.entities) {
      expect(ent.columns.map((c) => c.name), ent.name).toEqual(["id", "bio", "tail"]);
      expect(ent.columns.find((c) => c.name === "bio")?.defaultValue, ent.name).toBe("'a\\' -- b'");
    }

    // R3-C & R3-D & Audit: PG ALTER TABLE expressions / SET("fillfactor"=70) / SET DEFAULT comment/collate vs MySQL CHECK / TRIM / EXTRACT / CHANGE /* cmt */ COLUMN
    const r3cdPg = parseDDL([
      "ALTER TABLE t ADD CHECK (a AT TIME ZONE datetime IS NOT NULL);",
      "ALTER TABLE t ALTER COLUMN a TYPE INT USING POSITION('x' IN longtext);",
      "ALTER TABLE t ALTER COLUMN a TYPE TEXT USING overlay(a PLACING longtext FROM 1);",
      "ALTER TABLE t ALTER COLUMN ts TYPE TIMESTAMP USING ts AT TIME ZONE datetime;",
      'ALTER TABLE t SET ("fillfactor" = 70);',
      'ALTER TABLE ONLY t SET ("fillfactor" = 70);',
      'ALTER TABLE public.t SET ("fillfactor" = 70);',
      'ALTER TABLE t ALTER COLUMN body SET ("n_distinct" = -0.5);',
      'ALTER TABLE t SET ("autovacuum_enabled");',
      "ALTER TABLE t ALTER COLUMN flag SET DEFAULT comment = 'C:\\' -- pg'",
      ";",
      "ALTER TABLE t ALTER COLUMN flag SET DEFAULT collate = 'C';",
      "CREATE TABLE files (id INT, root TEXT DEFAULT 'C:\\' -- users'",
      ", tail INT);",
    ].join("\n"));
    expect(r3cdPg.errors).toHaveLength(0);
    expect(r3cdPg.schema.entities.map((e) => e.name)).toEqual(["files"]);
    expect(r3cdPg.schema.entities[0].columns.map((c) => c.name)).toEqual(["id", "root", "tail"]);
    expect(r3cdPg.schema.entities[0].columns.find((c) => c.name === "root")?.defaultValue).toBe("'C:\\'");

    const r3cdMy = parseDDL([
      'CREATE TABLE hosts (id INT PRIMARY KEY, ip VARCHAR(45), old_ip VARCHAR(45), CHECK (TRIM(BOTH \',\' FROM "a,b") = \'a,b\'), CHECK (EXTRACT(YEAR FROM "2025-01-01") = 2025), note VARCHAR(100) DEFAULT \'users\\\' -- t\') ENGINE=InnoDB;',
      "ALTER TABLE hosts ADD COLUMN extra VARCHAR(100) DEFAULT 'users\\' -- m9', ADD CONSTRAINT chk CHECK (ip REGEXP inet);",
      "ALTER TABLE hosts ADD CONSTRAINT chk2 CHECK (ip RLIKE inet);",
      "ALTER TABLE hosts ADD COLUMN extra2 VARCHAR(100) DEFAULT 'users\\' -- m10';",
      "ALTER TABLE hosts CHANGE /* rename */ COLUMN old_ip inet YEAR DEFAULT 'users\\' -- y';",
    ].join("\n"));
    expect(r3cdMy.errors).toHaveLength(0);
    expect(r3cdMy.schema.entities).toHaveLength(1);
    expect(r3cdMy.schema.entities[0].columns.map((c) => c.name)).toEqual(["id", "ip", "note", "extra", "extra2", "inet"]);
    expect(r3cdMy.schema.entities[0].columns.find((c) => c.name === "note")?.defaultValue).toBe("'users\\' -- t'");
    expect(r3cdMy.schema.entities[0].columns.find((c) => c.name === "extra")?.defaultValue).toBe("'users\\' -- m9'");
    expect(r3cdMy.schema.entities[0].columns.find((c) => c.name === "extra2")?.defaultValue).toBe("'users\\' -- m10'");
    expect(r3cdMy.schema.entities[0].columns.find((c) => c.name === "inet")?.defaultValue).toBe("'users\\' -- y'");
  });

  it("Option B Round 5 (R4-A..R4-E): end-to-end parseDDL for trailing # commas/semis, pure-MySQL Pass-2 & mixed Case #23, multi-line PG # / USING / SET DEFAULT, operator/FROM/ESCAPE guards, and MySQL KEY AUTO_INCREMENT / CHARSET / EXTRACT", () => {
    // R4-A: MySQL mid-comment prose commas keep UNSIGNED/ZEROFILL/AUTO_INCREMENT/DATETIME/ENUM/COMMENT/DEFAULT CHARSET intact
    const r4aMy = parseDDL([
      "CREATE TABLE products (",
      "  id INT # primary, (id",
      "    AUTO_INCREMENT PRIMARY KEY,",
      "  age INT # non-negative, 0..255",
      "    UNSIGNED NOT NULL,",
      "  code INT # padded, 5 digits",
      "    ZEROFILL NOT NULL,",
      "  created_at # utc, (no tz",
      "    DATETIME,",
      "  status # active, (inactive",
      "    ENUM('a','b'),",
      "  name VARCHAR(64) COMMENT # display name, required",
      "    'user\\'s name',",
      "  note VARCHAR(100) DEFAULT 'users\\' -- ok'",
      ") DEFAULT # table encoding, (utf8",
      "  CHARSET utf8mb4;",
    ].join("\n"));
    expect(r4aMy.errors).toHaveLength(0);
    expect(r4aMy.schema.entities.map((e) => e.name)).toEqual(["products"]);
    expect(r4aMy.schema.entities[0].columns.map((c) => c.name)).toEqual(["id", "age", "code", "created_at", "status", "name", "note"]);
    expect(r4aMy.schema.entities[0].columns.find((c) => c.name === "name")?.comment).toBe("user's name");
    expect(r4aMy.schema.entities[0].columns.find((c) => c.name === "note")?.defaultValue).toBe("'users\\' -- ok'");

    // R4-B: Pure MySQL orders (# replaces legacy jsonb, foo::bar (v2) + EOF SELECT 1 # trailing; preserves all tables
    const r4bMy = parseDDL([
      "CREATE TABLE users (id INT AUTO_INCREMENT PRIMARY KEY) ENGINE=InnoDB;",
      "CREATE TABLE orders (",
      "  id INT PRIMARY KEY,",
      "  code VARCHAR(32) NOT NULL # replaces legacy jsonb, foo::bar (v2",
      ");",
      "CREATE TABLE notes (",
      "  id INT PRIMARY KEY,",
      "  body TEXT # see docs; v2",
      ");",
      "SELECT 1 # trailing;",
    ].join("\n"));
    expect(r4bMy.errors).toHaveLength(0);
    expect(r4bMy.schema.entities.map((e) => e.name)).toEqual(["users", "orders", "notes"]);
    expect(r4bMy.schema.entities[1].columns.map((c) => c.name)).toEqual(["id", "code"]);
    expect(r4bMy.schema.entities[2].columns.map((c) => c.name)).toEqual(["id", "body"]);

    // R4-B: Mixed Case #23 preserves both PG p (# 3, y JSONB) and MySQL m
    const r4bCase23 = parseDDL([
      "CREATE TABLE p (id INT, x INT DEFAULT 5 # 3, y JSONB);",
      "CREATE TABLE m (id INT) ENGINE=InnoDB;",
      "ALTER TABLE p",
      "  ALTER COLUMN x SET DEFAULT 5 # 3",
      ";",
    ].join("\n"));
    expect(r4bCase23.errors).toHaveLength(0);
    expect(r4bCase23.schema.entities.map((e) => e.name)).toEqual(["p", "m"]);
    expect(r4bCase23.schema.entities[0].columns.map((c) => c.name)).toEqual(["id", "x", "y"]);

    // R4-C & R4-D: PG multi-line # (R4-1A/1B, SET DEFAULT), USING ~/# / || / IS [NOT] DISTINCT FROM comment = 'C:\', and ESCAPE longtext never corrupt following PG tables
    const r4cdPg = parseDDL([
      "CREATE TABLE t1 (id INT, b1 BIT(4) DEFAULT '1010' # B'0101', -- bitmask",
      "  datetime my_domain, y TEXT);",
      "CREATE TABLE t2 (id INT, a INT DEFAULT 5 # 3 +",
      "  datetime(), y TEXT);",
      "CREATE TABLE t3 (id INT, a INT DEFAULT 5 #",
      "  enum('a'), b INT DEFAULT 5 # 3 +",
      "  auto_increment(), c BOOLEAN DEFAULT 'a' LIKE '%' ESCAPE longtext(), y TEXT);",
      "ALTER TABLE t1 ALTER COLUMN b1 TYPE BOX USING b1 #",
      "  datetime;",
      "ALTER TABLE t1 ALTER COLUMN b1 TYPE BOOLEAN USING b1 #",
      "  engine = 1;",
      "ALTER TABLE t1 ALTER COLUMN b1 SET DEFAULT 5 #",
      "  engine = 1;",
      "ALTER TABLE t1 ALTER COLUMN b1 TYPE BOOLEAN USING b1 || comment = 'C:\\' -- note'",
      ";",
      "ALTER TABLE t1 ALTER COLUMN b1 TYPE BOOLEAN USING b1 ~ comment = 'C:\\' -- note'",
      ";",
      "ALTER TABLE t1 ALTER COLUMN b1 TYPE BOOLEAN USING b1 # comment = 'C:\\' -- note'",
      ";",
      "ALTER TABLE t1 ALTER COLUMN b1 SET DEFAULT a IS NOT DISTINCT FROM comment = 'C:\\' -- note'",
      ";",
      "ALTER TABLE t1 ALTER COLUMN b1 TYPE TEXT USING a LIKE '%' ESCAPE longtext;",
      "CREATE TABLE files (id INT, root TEXT DEFAULT 'C:\\' -- users'",
      ", tail INT);",
    ].join("\n"));
    expect(r4cdPg.errors).toHaveLength(0);
    expect(r4cdPg.schema.entities.map((e) => e.name)).toEqual(["t1", "t2", "t3", "files"]);
    expect(r4cdPg.schema.entities.find((e) => e.name === "files")?.columns.map((c) => c.name)).toEqual(["id", "root", "tail"]);
    expect(r4cdPg.schema.entities.find((e) => e.name === "files")?.columns.find((c) => c.name === "root")?.defaultValue).toBe("'C:\\'");

    // R4-C, R4-D & R4-E: MySQL USING BTREE, CHARACTER SET DEFAULT, ALTER TABLE from COMMENT =, INT KEY AUTO_INCREMENT, ) CHARSET utf8mb4, EXTRACT(FROM "..." + ...)
    const r4cdeMy = parseDDL([
      "CREATE TABLE t_key (id INT KEY AUTO_INCREMENT, note VARCHAR(100) DEFAULT 'users\\' -- k', tail INT);",
      "CREATE TABLE t_cs (id INT, note VARCHAR(100) DEFAULT 'users\\' -- cs', tail INT) CHARSET utf8mb4;",
      "CREATE TABLE t_idx (id INT, a INT);",
      "ALTER TABLE t_idx ADD INDEX idx (a) USING BTREE COMMENT 'user\\'s -- idx';",
      "CREATE TABLE t_after_btree (id INT);",
      "ALTER TABLE t_idx CHARACTER SET DEFAULT COMMENT = 'tbl\\'s -- cmt';",
      "CREATE TABLE from (id INT);",
      "ALTER TABLE from COMMENT = 'users\\' ; -- ok';",
      'SELECT EXTRACT(YEAR FROM "2025-01-01" + INTERVAL 1 DAY);',
      "CREATE TABLE t_after_ext (id INT, note VARCHAR(100) DEFAULT 'users\\' -- ex', tail INT);",
    ].join("\n"));
    expect(r4cdeMy.errors).toHaveLength(0);
    expect(r4cdeMy.schema.entities.map((e) => e.name)).toEqual(["t_key", "t_cs", "t_idx", "t_after_btree", "from", "t_after_ext"]);
    expect(r4cdeMy.schema.entities[0].columns.find((c) => c.name === "note")?.defaultValue).toBe("'users\\' -- k'");
    expect(r4cdeMy.schema.entities[1].columns.find((c) => c.name === "note")?.defaultValue).toBe("'users\\' -- cs'");
    expect(r4cdeMy.schema.entities[5].columns.find((c) => c.name === "note")?.defaultValue).toBe("'users\\' -- ex'");
  });
});

describe("CLI-BUG-04: O(1) Map-indexed parser performance & first-wins correctness", () => {
  it("parses 2,000 tables + 2,000 table comments + 2,000 column comments + 2,000 unique indexes in linear time", () => {
    const buildWorkload = (count: number): string => {
      const parts: string[] = [];
      for (let i = 0; i < count; i++) {
        parts.push(`CREATE TABLE tbl_${i} (id INT PRIMARY KEY, code VARCHAR(32));`);
      }
      for (let i = 0; i < count; i++) {
        parts.push(`COMMENT ON TABLE tbl_${i} IS 'table comment ${i}';`);
      }
      for (let i = 0; i < count; i++) {
        parts.push(`COMMENT ON COLUMN tbl_${i}.code IS 'col comment ${i}';`);
      }
      for (let i = 0; i < count; i++) {
        parts.push(`CREATE UNIQUE INDEX uq_tbl_${i}_code ON tbl_${i} (code);`);
      }
      return parts.join("\n");
    };

    const N = 2_000;
    const ddl = buildWorkload(N);

    const started = performance.now();
    const res = parseDDL(ddl);
    const elapsedMs = performance.now() - started;

    expect(elapsedMs).toBeLessThan(1_500);
    expect(res.errors).toHaveLength(0);
    expect(res.schema.entities).toHaveLength(N);
    expect(res.schema.entities[0].comment).toBe("table comment 0");
    expect(res.schema.entities[0].columns[1].comment).toBe("col comment 0");
    expect(res.schema.entities[0].columns[1].isUnique).toBe(true);
    expect(res.schema.entities[N - 1].comment).toBe(`table comment ${N - 1}`);
    expect(res.schema.entities[N - 1].columns[1].comment).toBe(`col comment ${N - 1}`);
    expect(res.schema.entities[N - 1].columns[1].isUnique).toBe(true);
  });

  it("parses a 1,500-column wide table + 1,500 column comments + 1,500-table FK chain in linear time", () => {
    const cols: string[] = ["id INT PRIMARY KEY"];
    const colComments: string[] = [];
    for (let i = 0; i < 1_500; i++) {
      cols.push(`col_${i} INT`);
      colComments.push(`COMMENT ON COLUMN wide_tbl.col_${i} IS 'c${i}';`);
    }
    const fkTables: string[] = ["CREATE TABLE chain_0 (id INT PRIMARY KEY);"];
    for (let i = 1; i < 1_500; i++) {
      fkTables.push(
        `CREATE TABLE chain_${i} (id INT PRIMARY KEY, parent_id INT, FOREIGN KEY (parent_id) REFERENCES chain_${i - 1}(id));`,
      );
    }
    const ddl = [
      `CREATE TABLE wide_tbl (${cols.join(", ")});`,
      ...colComments,
      ...fkTables,
    ].join("\n");

    const started = performance.now();
    const res = parseDDL(ddl);
    const elapsedMs = performance.now() - started;

    expect(elapsedMs).toBeLessThan(1_500);
    expect(res.errors).toHaveLength(0);
    expect(res.schema.entities).toHaveLength(1_501);
    expect(res.schema.entities[0].columns).toHaveLength(1_501);
    expect(res.schema.entities[0].columns[1].comment).toBe("c0");
    expect(res.schema.entities[0].columns[1_500].comment).toBe("c1499");
    expect(res.schema.relations).toHaveLength(1_499);
  });

  it("preserves first-wins targeting on duplicate CREATE TABLE and keeps column indexes synchronized across ALTER TABLE operations", () => {
    const ddl = [
      "CREATE TABLE users (id INT PRIMARY KEY, email VARCHAR(100), legacy INT);",
      "CREATE TABLE users (id INT PRIMARY KEY, email VARCHAR(255), extra INT);",
      "COMMENT ON TABLE users IS 'first users table';",
      "CREATE UNIQUE INDEX uq_users_email ON users (email);",
      "ALTER TABLE users DROP COLUMN legacy;",
      "ALTER TABLE users ADD COLUMN role VARCHAR(32);",
      "COMMENT ON COLUMN users.role IS 'added role';",
      "ALTER TABLE users MODIFY COLUMN role VARCHAR(64) NOT NULL;",
      "COMMENT ON COLUMN users.role IS 'modified role';",
      "ALTER TABLE users CHANGE COLUMN role user_role VARCHAR(64);",
      "COMMENT ON COLUMN users.user_role IS 'renamed role';",
      "COMMENT ON COLUMN users.role IS 'should not hit dropped old name';",
    ].join("\n");

    const res = parseDDL(ddl);
    expect(res.errors).toHaveLength(0);
    expect(res.schema.entities).toHaveLength(2);

    const [firstUsers, secondUsers] = res.schema.entities;
    expect(firstUsers.comment).toBe("first users table");
    expect(secondUsers.comment).toBeUndefined();

    expect(firstUsers.columns.map((c) => c.name)).toEqual(["id", "email", "user_role"]);
    expect(firstUsers.columns.find((c) => c.name === "email")?.isUnique).toBe(true);
    expect(secondUsers.columns.find((c) => c.name === "email")?.isUnique).toBe(false);
    expect(firstUsers.columns.find((c) => c.name === "user_role")?.comment).toBe("renamed role");
    expect(firstUsers.columns.find((c) => c.name === "legacy")).toBeUndefined();
  });
});

describe("CLI-BUG-05: O(1) amortized ALTER TABLE CHANGE/DROP COLUMN and duplicate-column invariants", () => {
  it("parses 2,000-column wide table + 4,000 CHANGE COLUMN ping-pong and 2,000 DROP COLUMN in linear time", () => {
    const M = 2_000;
    const wideCols = Array.from({ length: M }, (_, i) => `c_${i} INT`);
    const changeStmts: string[] = [];
    for (let i = 0; i < M; i++) {
      changeStmts.push(`ALTER TABLE wide_change CHANGE COLUMN c_${i} r_${i} BIGINT;`);
      changeStmts.push(`ALTER TABLE wide_change CHANGE COLUMN r_${i} f_${i} TEXT;`);
    }
    const changeDdl = [`CREATE TABLE wide_change (${wideCols.join(", ")});`, ...changeStmts].join("\n");

    const changeStart = performance.now();
    const changeRes = parseDDL(changeDdl);
    const changeElapsedMs = performance.now() - changeStart;

    expect(changeElapsedMs).toBeLessThan(1_000);
    expect(changeRes.errors).toHaveLength(0);
    expect(changeRes.schema.entities).toHaveLength(1);
    expect(changeRes.schema.entities[0].columns).toHaveLength(M);
    expect(changeRes.schema.entities[0].columns[0].name).toBe("f_0");
    expect(changeRes.schema.entities[0].columns[0].type).toBe("TEXT");
    expect(changeRes.schema.entities[0].columns[M - 1].name).toBe(`f_${M - 1}`);

    const dropStmts = Array.from({ length: M }, (_, i) => `ALTER TABLE wide_drop DROP COLUMN c_${i};`);
    const dropDdl = [
      `CREATE TABLE wide_drop (keep_id INT PRIMARY KEY, ${wideCols.join(", ")});`,
      ...dropStmts,
    ].join("\n");

    const dropStart = performance.now();
    const dropRes = parseDDL(dropDdl);
    const dropElapsedMs = performance.now() - dropStart;

    expect(dropElapsedMs).toBeLessThan(1_000);
    expect(dropRes.errors).toHaveLength(0);
    expect(dropRes.schema.entities[0].columns.map((c) => c.name)).toEqual(["keep_id"]);
  });

  it("preserves first-wins and full duplicate removal across MODIFY, DROP + re-ADD + COMMENT, and colliding CHANGE COLUMN", () => {
    const res1 = parseDDL([
      "CREATE TABLE dup (a INT, a VARCHAR(10), b INT);",
      "ALTER TABLE dup MODIFY COLUMN a BIGINT NOT NULL;",
      "ALTER TABLE dup DROP COLUMN a;",
      "ALTER TABLE dup ADD COLUMN a TEXT;",
      "COMMENT ON COLUMN dup.a IS 're-added a';",
    ].join("\n"));

    expect(res1.errors).toHaveLength(0);
    const dup1 = res1.schema.entities[0];
    expect(dup1.columns.map((c) => c.name)).toEqual(["b", "a"]);
    expect(dup1.columns[1].type).toBe("TEXT");
    expect(dup1.columns[1].comment).toBe("re-added a");

    // Colliding CHANGE COLUMN a -> b replaces b in-place and removes all 'a' duplicates
    const res2 = parseDDL([
      "CREATE TABLE dup_col (a INT, a VARCHAR(10), b INT, c INT);",
      "ALTER TABLE dup_col CHANGE COLUMN a b VARCHAR(32) NOT NULL;",
    ].join("\n"));

    expect(res2.errors).toHaveLength(0);
    const dup2 = res2.schema.entities[0];
    expect(dup2.columns.map((c) => c.name)).toEqual(["b", "c"]);
    expect(dup2.columns[0].type).toBe("VARCHAR(32)");
    expect(dup2.columns[0].nullable).toBe(false);
  });
});





