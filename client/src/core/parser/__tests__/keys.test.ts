import { describe, expect, it } from "vitest";
import type { Column } from "../../model/types";
import { getPrimaryKeyColumns } from "../../model/keys";
import { parseDDL } from "../index";

/** Shape of what `pg_dump --schema-only` writes: every key follows the tables. */
const PG_DUMP = `
SET standard_conforming_strings = on;

CREATE TABLE public."User" (
    "userId" integer NOT NULL,
    "firstName" character varying(50) NOT NULL,
    email text,
    tags text[] DEFAULT '{}'::text[] NOT NULL
);

ALTER TABLE public."User" OWNER TO postgres;

CREATE SEQUENCE public."User_userId_seq" AS integer START WITH 1 INCREMENT BY 1 CACHE 1;

CREATE TABLE public.lines (
    tenant integer NOT NULL,
    order_id bigint NOT NULL,
    line_no integer NOT NULL,
    status public.order_status
);

CREATE TABLE public.orders (
    id bigint NOT NULL,
    "userId" integer NOT NULL,
    ref bigint
);

ALTER TABLE public.orders ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.orders_id_seq
    START WITH 1
    CACHE 1
);

ALTER TABLE ONLY public."User" ALTER COLUMN "userId" SET DEFAULT nextval('public."User_userId_seq"'::regclass);

ALTER TABLE ONLY public."User"
    ADD CONSTRAINT "User_pkey" PRIMARY KEY ("userId");

ALTER TABLE ONLY public."User"
    ADD CONSTRAINT "User_email_key" UNIQUE (email);

ALTER TABLE ONLY public.lines
    ADD CONSTRAINT lines_pkey PRIMARY KEY (order_id, line_no, tenant);

ALTER TABLE ONLY public.orders
    ADD CONSTRAINT orders_pkey PRIMARY KEY (id);

CREATE UNIQUE INDEX ix_ref ON public.orders USING btree (ref);

ALTER TABLE ONLY public.lines
    ADD CONSTRAINT lines_order_id_fkey FOREIGN KEY (order_id) REFERENCES public.orders(id) ON UPDATE RESTRICT ON DELETE CASCADE;

ALTER TABLE ONLY public.orders
    ADD CONSTRAINT "orders_userId_fkey" FOREIGN KEY ("userId") REFERENCES public."User"("userId") ON DELETE SET NULL;
`;

function read(ddl: string) {
  const result = parseDDL(ddl);
  const entity = (name: string) => result.schema.entities.find((candidate) => candidate.name === name)!;
  const column = (table: string, name: string): Column => entity(table).columns.find((candidate) => candidate.name === name)!;
  const keyOf = (table: string) => getPrimaryKeyColumns(entity(table).columns).map(({ name }) => name);
  return { ...result, entity, column, keyOf, messages: result.warnings.map(({ message }) => message) };
}

describe("keys that follow the tables", () => {
  it("reads every key of a pg_dump file", () => {
    const { column, keyOf, schema, errors, messages, foreignKeys } = read(PG_DUMP);
    expect(errors).toEqual([]);
    expect(messages.filter((message) => message.startsWith("ALTER TABLE"))).toEqual([]);
    expect(schema.entities.map(({ name }) => name)).toEqual(["User", "lines", "orders"]);

    expect(keyOf("User")).toEqual(["userId"]);
    expect(keyOf("orders")).toEqual(["id"]);
    expect(keyOf("lines")).toEqual(["order_id", "line_no", "tenant"]);
    expect(column("User", "email").isUnique).toBe(true);
    expect(column("orders", "ref").isUnique).toBe(true);
    expect(column("orders", "id").isAutoIncrement).toBe(true);
    expect(column("User", "userId")).toMatchObject({ isAutoIncrement: true, defaultValue: undefined });

    expect(foreignKeys.map((key) => [key.sourceTable, key.targetTable, key.onDelete, key.onUpdate])).toEqual([
      ["lines", "orders", "CASCADE", "RESTRICT"],
      ["orders", "User", "SET NULL", undefined],
    ]);
    expect(schema.relations.map(({ name, onDelete, onUpdate }) => ({ name, onDelete, onUpdate }))).toEqual([
      { name: "lines_order_id_fkey", onDelete: "CASCADE", onUpdate: "RESTRICT" },
      { name: "orders_userId_fkey", onDelete: "SET NULL", onUpdate: undefined },
    ]);
  });

  it.each([
    "ALTER TABLE t ADD PRIMARY KEY (b, a)",
    "ALTER TABLE ONLY t ADD CONSTRAINT p PRIMARY KEY (b, a)",
    "ALTER TABLE IF EXISTS ONLY public.t ADD PRIMARY KEY USING btree (b, a)",
    "ALTER TABLE t * ADD PRIMARY KEY (b ASC, a DESC)",
  ])("%s", (statement) => {
    const { keyOf, warnings } = read(`CREATE TABLE t (a INT, b INT); ${statement};`);
    expect(keyOf("t")).toEqual(["b", "a"]);
    expect(warnings).toEqual([]);
  });

  it("still knows a table that is called only", () => {
    expect(read("CREATE TABLE only (id INT); ALTER TABLE only ADD PRIMARY KEY (id);").keyOf("only")).toEqual(["id"]);
  });

  it.each([
    ["CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS i ON ONLY t USING btree (b) INCLUDE (a) WITH (fillfactor = 70) TABLESPACE s", true],
    ["CREATE UNIQUE INDEX i USING BTREE ON t (b) COMMENT 'x'", true],
    ["CREATE UNIQUE INDEX i ON t (b) NULLS NOT DISTINCT", true],
    ["CREATE UNIQUE INDEX i ON t (b) WHERE a > 0", false],
    ["CREATE UNIQUE INDEX i ON t (lower(b))", false],
  ])("%s", (statement, isUnique) => {
    const { column, warnings, unreadKeys } = read(`CREATE TABLE t (a INT, b INT); ${statement};`);
    expect(Boolean(column("t", "b").isUnique)).toBe(isUnique);
    expect(warnings).toHaveLength(isUnique ? 0 : 1);
    expect(unreadKeys).toEqual(isUnique ? [] : [{ tableName: "t", key: "unique" }]);
  });

  it("reports a key that it cannot read", () => {
    const { unreadKeys, warnings } = read("CREATE TABLE t (a INT); ALTER TABLE t ADD CONSTRAINT p PRIMARY KEY USING INDEX i;");
    expect(unreadKeys).toEqual([{ tableName: "t", key: "primary" }]);
    expect(warnings).toHaveLength(1);
  });

  it("applies every action of one ALTER TABLE", () => {
    const { entity, messages } = read(`
      CREATE TABLE t (id INT, old INT);
      ALTER TABLE t ADD (a INT, b INT), ADD c DECIMAL(10,2) DEFAULT 1, DROP COLUMN IF EXISTS old,
        ADD INDEX ix (a, b), ALTER COLUMN a SET NOT NULL, ALTER c DROP DEFAULT, ADD UNIQUE (b);
      CREATE TABLE next (id INT);
    `);
    expect(entity("t").columns.map(({ name, nullable, isUnique, defaultValue }) => [name, nullable, Boolean(isUnique), defaultValue])).toEqual([
      ["id", true, false, undefined],
      ["a", false, false, undefined],
      ["b", true, true, undefined],
      ["c", true, false, undefined],
    ]);
    expect(entity("next")).toBeDefined();
    expect(messages).toEqual(["ALTER TABLE t: unsupported ADD INDEX skipped"]);
  });

  it("keeps the keys of a column that MODIFY defines again", () => {
    const { column } = read("CREATE TABLE t (id INT PRIMARY KEY, b INT UNIQUE); ALTER TABLE t MODIFY id BIGINT, MODIFY b BIGINT;");
    expect(column("t", "id")).toMatchObject({ type: "BIGINT", isPrimaryKey: true, nullable: false });
    expect(column("t", "b")).toMatchObject({ type: "BIGINT", isUnique: true });
  });
});

describe("REFERENCES without a column", () => {
  it.each([
    "CREATE TABLE users (id INT PRIMARY KEY); CREATE TABLE orders (user_id INT REFERENCES users ON DELETE CASCADE);",
    "CREATE TABLE orders (user_id INT REFERENCES users ON DELETE CASCADE); CREATE TABLE users (id INT PRIMARY KEY);",
    "CREATE TABLE users (id INT PRIMARY KEY); CREATE TABLE orders (user_id INT, FOREIGN KEY (user_id) REFERENCES users ON DELETE CASCADE);",
    `CREATE TABLE users (id INT); CREATE TABLE orders (user_id INT);
     ALTER TABLE orders ADD FOREIGN KEY (user_id) REFERENCES users ON DELETE CASCADE; ALTER TABLE users ADD PRIMARY KEY (id);`,
  ])("refers to the primary key: %s", (ddl) => {
    const { schema, column, warnings } = read(ddl);
    expect(warnings).toEqual([]);
    expect(schema.relations).toHaveLength(1);
    expect(schema.relations[0]).toMatchObject({
      sourceColumnId: column("orders", "user_id").id,
      targetColumnId: column("users", "id").id,
      onDelete: "CASCADE",
    });
  });

  it("warns when the primary key has several columns", () => {
    const { schema, warnings } = read(`CREATE TABLE a (x INT, y INT, PRIMARY KEY (x, y));
CREATE TABLE b (a_id INT REFERENCES a);`);
    expect(schema.relations).toEqual([]);
    expect(warnings).toEqual([
      expect.objectContaining({ line: 2, message: "FOREIGN KEY ignored: a has no primary key of one column to refer to" }),
    ]);
  });
});

describe("types and names", () => {
  it.each([
    ["text[]", "text[]"],
    ["integer[3][3]", "integer[3][3]"],
    ["character varying(20)[]", "character varying(20)[]"],
    ["timestamp(3) without time zone[]", "timestamp(3) without time zone[]"],
    ["public.order_status", "public.order_status"],
    ["public.order_status[]", "public.order_status[]"],
  ])("keeps the type %s", (type, expected) => {
    const { column, errors, warnings } = read(`CREATE TABLE t (id INT, c ${type} NOT NULL, z INT);`);
    expect(column("t", "c")).toMatchObject({ type: expected, nullable: false });
    expect(column("t", "z").type).toBe("INT");
    expect([...errors, ...warnings]).toEqual([]);
  });

  it("reads array expressions and names in square brackets", () => {
    const { schema, column, errors } = read(`
      CREATE TABLE [dbo].[Order Items] ([Id] INT PRIMARY KEY, [Name] NVARCHAR(20));
      CREATE TABLE t (roles text[] DEFAULT ARRAY['a', 'b'], c text, CHECK (c ~ ANY (ARRAY['^[a-z]+$', 'x])'])), z INT);
    `);
    expect(errors).toEqual([]);
    expect(schema.entities.map(({ name }) => name)).toEqual(["Order Items", "t"]);
    expect(column("t", "roles").defaultValue?.replace(/\s+/g, "")).toBe("ARRAY['a','b']");
    expect(column("t", "z")).toBeDefined();
  });

  it.each([
    ["DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)", "CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)"],
    ["timestamp NOT NULL ON UPDATE NOW() DEFAULT NOW() COMMENT 'x'", "NOW() ON UPDATE NOW()"],
    ["datetime DEFAULT NULL ON UPDATE current_timestamp()", "NULL ON UPDATE current_timestamp()"],
    ["datetime ON UPDATE CURRENT_TIMESTAMP", "NULL ON UPDATE CURRENT_TIMESTAMP"],
  ])("keeps MySQL's ON UPDATE: %s", (definition, defaultValue) => {
    const { column, errors, warnings } = read(`CREATE TABLE t (c ${definition}, z INT);`);
    expect(column("t", "c").defaultValue).toBe(defaultValue);
    expect(column("t", "z")).toBeDefined();
    expect([...errors, ...warnings]).toEqual([]);
  });

  it("warns about an ON UPDATE that it cannot keep", () => {
    const { column, messages } = read("CREATE TABLE t (c DATETIME NOT NULL DEFAULT '2020-01-01' ON UPDATE CURRENT_TIMESTAMP);");
    expect(column("t", "c").defaultValue).toBe("'2020-01-01'");
    expect(messages).toEqual(["Column c: ON UPDATE CURRENT_TIMESTAMP skipped"]);
  });

  it("remembers which names with capitals had no quotes", () => {
    const { entity } = read('CREATE TABLE Users (userId INT, "firstName" TEXT, `lastName` TEXT, [eMail] TEXT, plain INT); CREATE TABLE "Orders" (id INT);');
    expect(entity("Users").unquotedName).toBe("Users");
    expect(entity("Users").columns.map(({ unquotedName }) => unquotedName)).toEqual(["userId", undefined, undefined, undefined, undefined]);
    expect(entity("Orders").unquotedName).toBeUndefined();
  });

  it("reads long unfinished brackets in reasonable time", () => {
    const started = performance.now();
    parseDDL("ARRAY[[] ".repeat(40_000));
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
