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

describe("tables of the same name in several schemas", () => {
  const links = (ddl: string) => {
    const result = read(ddl);
    const end = (entityId: string, columnId: string) => {
      const index = result.schema.entities.findIndex((candidate) => candidate.id === entityId);
      return `${index}.${result.schema.entities[index].columns.find((candidate) => candidate.id === columnId)?.name}`;
    };
    return {
      ...result,
      links: result.schema.relations.map((rel) =>
        `${end(rel.sourceEntityId, rel.sourceColumnId)}->${end(rel.targetEntityId, rel.targetColumnId)}`),
      marks: result.schema.entities.map(({ columns }) => ({
        primary: getPrimaryKeyColumns(columns).map(({ name }) => name).join(),
        unique: columns.filter(({ isUnique }) => isUnique).map(({ name }) => name).join(),
        foreign: columns.filter(({ isForeignKey }) => isForeignKey).map(({ name }) => name).join(),
      })),
    };
  };

  it("draws the foreign keys of the table that declares them", () => {
    const { links: found, marks, warnings } = links(`
      CREATE TABLE a.users (id INT PRIMARY KEY);
      CREATE TABLE a.logs (id INT PRIMARY KEY, user_id INT);
      CREATE TABLE b.users (id INT PRIMARY KEY, boss_id INT REFERENCES b.users (id));
      CREATE TABLE b.logs (id INT PRIMARY KEY, user_id INT, FOREIGN KEY (user_id) REFERENCES b.users (id), owner INT REFERENCES users);`);
    expect(warnings).toEqual([]);
    expect(found.sort()).toEqual(["2.boss_id->2.id", "3.owner->2.id", "3.user_id->2.id"]);
    expect(marks.map(({ foreign }) => foreign)).toEqual(["", "", "boss_id", "user_id,owner"]);
  });

  it("puts keys that follow the tables on the right one", () => {
    const { links: found, marks, warnings } = links(`
      CREATE TABLE archive.orders (id INT NOT NULL, user_id INT);
      CREATE TABLE auth.users (id INT NOT NULL, email TEXT);
      CREATE TABLE public.orders (id INT NOT NULL, user_id INT);
      CREATE TABLE public.users (id INT NOT NULL, email TEXT);
      ALTER TABLE ONLY auth.users ADD CONSTRAINT k PRIMARY KEY (id);
      ALTER TABLE ONLY public.orders ADD CONSTRAINT k PRIMARY KEY (id, user_id);
      ALTER TABLE ONLY public.users ADD CONSTRAINT k PRIMARY KEY (id);
      CREATE UNIQUE INDEX i ON public.users USING btree (email);
      ALTER TABLE ONLY public.orders ADD CONSTRAINT f FOREIGN KEY (user_id) REFERENCES public.users(id);
      COMMENT ON TABLE public.users IS 'people';`);
    expect(warnings).toEqual([]);
    expect(found).toEqual(["2.user_id->3.id"]);
    expect(marks).toEqual([
      { primary: "", unique: "", foreign: "" },
      { primary: "id", unique: "", foreign: "" },
      { primary: "id,user_id", unique: "", foreign: "user_id" },
      { primary: "id", unique: "email", foreign: "" },
    ]);
  });

  it("names the columns of a foreign key that it cannot draw, if it can read them", () => {
    const unread = (key: string) => links(`CREATE TABLE t (a INT, b INT, ${key});`).unreadKeys;
    expect(unread("FOREIGN KEY (a, b) REFERENCES u (a, b)")).toEqual([{ tableName: "t", key: "foreign", columnNames: ["a", "b"] }]);
    expect(unread("FOREIGN KEY (a) REFERENCES (id)")).toEqual([{ tableName: "t", key: "foreign", columnNames: ["a"] }]);
    expect(unread("FOREIGN KEY a REFERENCES u (id)")).toEqual([{ tableName: "t", key: "foreign" }]);
  });

  it("finds a table that only one of the statements names with its schema", () => {
    expect(read("CREATE TABLE users (id INT); ALTER TABLE public.users ADD PRIMARY KEY (id);").keyOf("users")).toEqual(["id"]);
    expect(read("CREATE TABLE public.users (id INT); ALTER TABLE users ADD PRIMARY KEY (id);").keyOf("users")).toEqual(["id"]);
    const { marks } = links("CREATE TABLE auth.users (id INT); CREATE TABLE users (id INT); ALTER TABLE public.users ADD PRIMARY KEY (id);");
    expect(marks.map(({ primary }) => primary)).toEqual(["", "id"]);
  });

  it("skips a statement that could mean several tables, and says so", () => {
    const { marks, messages, unreadKeys } = links(
      "CREATE TABLE a.users (id INT); CREATE TABLE b.users (id INT); ALTER TABLE users ADD PRIMARY KEY (id), ADD x INT;",
    );
    expect(marks.map(({ primary }) => primary)).toEqual(["", ""]);
    expect(messages).toEqual(["ALTER TABLE users: tables in several schemas have this name - skipped"]);
    expect(unreadKeys.map(({ key }) => key)).toEqual(["primary", "unique", "foreign"]);
    expect(links("CREATE TABLE a.t (id INT); CREATE TABLE b.t (id INT); COMMENT ON TABLE t IS 'x'; COMMENT ON COLUMN t.id IS 'y';").messages)
      .toEqual(["TABLE", "COLUMN"].map((kind) => `COMMENT ON ${kind} t: tables in several schemas have this name - skipped`));
  });

  it.each(["public", "dbo"])("reads a name without a schema as the table in %s", (schema) => {
    const { links: found, column, schema: { entities }, warnings } = links(`
      CREATE TABLE app.users (id INT PRIMARY KEY);
      CREATE TABLE ${schema}.users (id INT PRIMARY KEY);
      CREATE TABLE app.orders (user_id INT REFERENCES users (id));
      ALTER TABLE users ADD x INT;
      COMMENT ON TABLE users IS 'hi';`);
    expect(warnings).toEqual([]);
    expect(found).toEqual(["2.user_id->1.id"]);
    expect(entities.map(({ columns, comment }) => [columns.length, comment])).toEqual([[1, undefined], [2, "hi"], [1, undefined]]);
    expect(column("orders", "user_id").isForeignKey).toBe(true);
  });

  it("does not take a table for one of another schema that is not in the SQL", () => {
    const starter = links(`
      create table users (id uuid references auth.users not null primary key);
      create table customers (id uuid references auth.users (id) not null primary key);
      create table notes (user_id uuid references public.users);`);
    expect(starter.links).toEqual(["2.user_id->0.id"]);
    expect(starter.messages).toEqual(Array(2).fill("FOREIGN KEY ignored: auth.users is not in this SQL"));
    expect(starter.foreignKeys.map(({ targetEntityId }) => targetEntityId)).toEqual([null, null, starter.schema.entities[0].id]);

    const { marks, messages, schema } = links(
      "CREATE TABLE archive.orders (id INT); ALTER TABLE public.orders ADD at INT; ALTER TABLE public.orders ADD PRIMARY KEY (id);",
    );
    expect(schema.entities[0].columns).toHaveLength(1);
    expect(marks[0].primary).toBe("");
    expect(messages).toEqual(Array(2).fill("ALTER TABLE public.orders: the table of this name is in another schema - skipped"));
  });

  it("follows USE and SET search_path", () => {
    const mysql = links(`
      USE \`shop\`;
      CREATE TABLE \`users\` (\`id\` int NOT NULL, PRIMARY KEY (\`id\`));
      CREATE TABLE \`carts\` (\`user_id\` int, \`lead_id\` int, CONSTRAINT \`a\` FOREIGN KEY (\`user_id\`) REFERENCES \`users\` (\`id\`),
        CONSTRAINT \`b\` FOREIGN KEY (\`lead_id\`) REFERENCES \`crm\`.\`users\` (\`id\`));
      USE \`crm\`;
      CREATE TABLE \`users\` (\`id\` int NOT NULL, PRIMARY KEY (\`id\`));
      CREATE TABLE \`notes\` (\`user_id\` int, CONSTRAINT \`c\` FOREIGN KEY (\`user_id\`) REFERENCES \`users\` (\`id\`));`);
    expect(mysql.links).toEqual(["1.user_id->0.id", "1.lead_id->2.id", "3.user_id->2.id"]);

    const { marks, warnings } = links(`
      SET search_path = auth, pg_catalog;
      CREATE TABLE users (id int NOT NULL, email text);
      SET SESSION search_path TO "$user", 'public';
      CREATE TABLE users (id int NOT NULL, name text);
      ALTER TABLE ONLY users ADD CONSTRAINT users_pkey PRIMARY KEY (id);
      ALTER TABLE ONLY users ADD CONSTRAINT users_name_key UNIQUE (name);
      SET search_path = auth;
      ALTER TABLE ONLY users ADD CONSTRAINT users_email_key UNIQUE (email);
      SET search_path TO DEFAULT;
      ALTER TABLE users ADD x INT REFERENCES auth.users (email);`);
    expect(warnings).toEqual([]);
    expect(marks).toEqual([{ primary: "", unique: "email", foreign: "" }, { primary: "id", unique: "name", foreign: "x" }]);
  });

  it.each([
    "RESET search_path;", "RESET ALL;", "SET search_path TO DEFAULT;",
  ])("goes back to tables without a schema after %s", (reset) => {
    const { links: found, warnings } = links(`
      SET search_path TO tenant;
      CREATE TABLE items (id INT PRIMARY KEY);
      ${reset}
      CREATE TABLE users (id INT PRIMARY KEY);
      CREATE TABLE orders (user_id INT REFERENCES public.users (id), item_id INT REFERENCES tenant.items);`);
    expect(warnings).toEqual([]);
    expect(found).toEqual(["2.user_id->1.id", "2.item_id->0.id"]);
  });

  it("keeps SET LOCAL up to the end of the transaction", () => {
    const { links: found, warnings } = links(`
      SET search_path TO app;
      BEGIN;
      SET LOCAL search_path TO tenant;
      SET LOCAL search_path TO tenant2;
      CREATE TABLE users (id INT PRIMARY KEY);
      COMMIT;
      CREATE TABLE users (id INT PRIMARY KEY, tenant_user INT REFERENCES tenant2.users);
      CREATE TABLE orders (user_id INT REFERENCES app.users);`);
    expect(warnings).toEqual([]);
    expect(found).toEqual(["1.tenant_user->0.id", "2.user_id->1.id"]);
  });

  it.each([
    ["\\c shop\nSET search_path TO app;", "app"],
    ["SET SCHEMA 'app';", "app"],
    ["USE main.app;", "app"],
    ["USE DATABASE shop; USE SCHEMA app;", "app"],
    ["USE shop;", "public"],
  ])("knows the schema after %j", (start, schema) => {
    const { links: found, warnings } = links(`${start}
      CREATE TABLE users (id INT);
      ALTER TABLE ${schema}.users ADD PRIMARY KEY (id);
      CREATE TABLE orders (user_id INT REFERENCES ${schema}.users (id));`);
    expect(warnings.filter(({ message }) => !message.startsWith("Unsupported statement"))).toEqual([]);
    expect(found).toEqual(["1.user_id->0.id"]);
  });

  it("looks in every schema of the search path, and in the database of the table with the key", () => {
    const path = links(`
      SET search_path TO app, shared;
      CREATE TABLE public.users (id INT PRIMARY KEY);
      CREATE TABLE shared.users (id INT PRIMARY KEY);
      CREATE TABLE orders (user_id INT REFERENCES users (id));
      ALTER TABLE users ADD x INT;`);
    expect(path.links).toEqual(["2.user_id->1.id"]);
    expect(path.schema.entities.map(({ columns }) => columns.length)).toEqual([1, 2, 1]);

    expect(links(`
      CREATE TABLE shop.users (id INT PRIMARY KEY);
      CREATE TABLE crm.users (id INT PRIMARY KEY);
      USE shop;
      CREATE TABLE crm.orders (user_id INT, FOREIGN KEY (user_id) REFERENCES users (id));
      CREATE TABLE orders (user_id INT, FOREIGN KEY (user_id) REFERENCES users (id));`).links)
      .toEqual(["2.user_id->1.id", "3.user_id->0.id"]);
  });

  it("knows a table by its database after USE in SQL Server", () => {
    expect(read("USE shop\nGO\nCREATE TABLE Users (Id int)\nGO\nALTER TABLE dbo.Users ADD PRIMARY KEY (Id)\nALTER TABLE [shop].[dbo].[Users] ADD Name int").entity("Users"))
      .toMatchObject({ columns: [{ isPrimaryKey: true }, { name: "Name" }] });
  });
});

describe("other statements around the keys", () => {
  it.each([
    "/*\nCOPY t FROM stdin;\n*/",
    "CREATE FUNCTION f() RETURNS void AS $body$\nCOPY t (id) FROM stdin;\n$body$ LANGUAGE sql;",
    "COMMENT ON SCHEMA s IS 'it''s\nCOPY t FROM stdin;\n';",
    "SELECT E'\\'\nCOPY t FROM stdin;\n';",
    "-- it's $$ and /*",
  ])("reads the tables after a COPY line that is no statement: %j", (text) => {
    const { keyOf, column } = read(`${text}
CREATE TABLE t (id int, x text);
copy t (id, x) from stdin;
1\t/* ' $$
\\.
ALTER TABLE ONLY t ADD PRIMARY KEY (id);`);
    expect(keyOf("t")).toEqual(["id"]);
    expect(column("t", "x").type).toBe("text");
  });

  it("sees the end of a SQL Server batch after PRIMARY KEY", () => {
    expect(read(`CREATE TABLE Users (Name nvarchar(50))
GO
ALTER TABLE Users ADD Id int IDENTITY(1,1) NOT NULL PRIMARY KEY
EXEC sp_rename 'Users.FullName', 'DisplayName', 'COLUMN'
GO
ALTER TABLE Users DROP COLUMN [Add]
GO
sp_rename 'a', 'b', 'COLUMN'
GO`).messages.filter((message) => message.startsWith("ALTER TABLE"))).toEqual([]);
  });

  it.each([
    "ALTER TABLE t ADD (\n  name varchar(50),\n  execute tinyint(1)\n), ADD x int, ADD PRIMARY KEY (id);",
    "ALTER TABLE t ADD name int, ADD\n  execute int,\n  ADD x int, ADD PRIMARY KEY (id);",
  ])("reads a column called execute at the start of a line: %j", (alter) => {
    const { keyOf, entity } = read(`CREATE TABLE t (id int);\n${alter}`);
    expect(entity("t").columns.map(({ name }) => name)).toEqual(["id", "name", "execute", "x"]);
    expect(keyOf("t")).toEqual(["id"]);
  });

  it("skips the rows in a dump with data", () => {
    const { keyOf, column, errors, warnings, schema } = read([
      "CREATE TABLE public.routes (id integer NOT NULL, path text);",
      "CREATE TABLE public.hits (id integer NOT NULL, route_id integer);",
      "COPY public.routes (id, path) FROM stdin;",
      "1\t/api/*",
      "2\t27\" monitor; it's \\N",
      "\\.",
      "",
      "COPY public.hits (id, route_id) FROM stdin;",
      "\\.",
      "ALTER TABLE ONLY public.hits ADD CONSTRAINT hits_pkey PRIMARY KEY (id);",
      "ALTER TABLE ONLY public.routes ADD CONSTRAINT routes_pkey PRIMARY KEY (id);",
      "ALTER TABLE ONLY public.routes ADD CONSTRAINT routes_path_key UNIQUE (path);",
      "ALTER TABLE ONLY public.hits ADD CONSTRAINT f FOREIGN KEY (route_id) REFERENCES public.routes(id);",
      "ALTER TABLE ONLY public.hits ADD CONSTRAINT p PRIMARY KEY USING INDEX i;",
    ].join("\n"));
    expect(errors).toEqual([]);
    expect(keyOf("routes")).toEqual(["id"]);
    expect(keyOf("hits")).toEqual(["id"]);
    expect(column("routes", "path").isUnique).toBe(true);
    expect(schema.relations).toHaveLength(1);
    expect(warnings.map(({ line }) => line)).toEqual([14]);
  });

  it("reads keys in the list of ADD (...)", () => {
    const { entity, keyOf, column, schema, messages } = read(`
      CREATE TABLE p (id INT PRIMARY KEY);
      CREATE TABLE t (x INT);
      ALTER TABLE t ADD (id INT NOT NULL, p_id INT, PRIMARY KEY (id), UNIQUE KEY u (p_id), KEY k (x),
        CONSTRAINT fk FOREIGN KEY (p_id) REFERENCES p (id) ON DELETE CASCADE), ADD y INT;
      ALTER TABLE t ADD ( CONSTRAINT c CHECK (x > 0) );`);
    expect(entity("t").columns.map(({ name }) => name)).toEqual(["x", "id", "p_id", "y"]);
    expect(keyOf("t")).toEqual(["id"]);
    expect(column("t", "p_id")).toMatchObject({ isUnique: true, isForeignKey: true });
    expect(schema.relations[0]).toMatchObject({ name: "fk", onDelete: "CASCADE" });
    expect(messages).toEqual(["ALTER TABLE t: unsupported ADD KEY skipped", "ALTER TABLE t: unsupported ADD CONSTRAINT skipped"]);
  });

  it("ends ALTER TABLE at the end of a SQL Server batch", () => {
    const { messages, keyOf, column } = read(`CREATE TABLE [dbo].[Orders] ([Id] int NOT NULL)
GO
ALTER TABLE [dbo].[Orders] ADD CONSTRAINT [PK] PRIMARY KEY CLUSTERED ([Id])
GO
ALTER TABLE [dbo].[Orders] ADD
  go int, Paid bit
GO
EXEC sys.sp_addextendedproperty @name=N'MS_Description', @value=N'x', @level0type=N'SCHEMA'
GO`);
    expect(keyOf("Orders")).toEqual(["Id"]);
    // "go int" is a column. The second one of the list is not read, and that gives the only warning.
    expect(column("Orders", "go").type).toBe("int");
    expect(messages).toEqual(["ALTER TABLE Orders: unsupported operation skipped"]);
  });

  it.each([
    ["DROP key", ["id", "index"]],
    ["DROP index CASCADE", ["id", "key"]],
    ["DROP KEY k", ["id", "key", "index"]],
    ["DROP INDEX k, DROP key", ["id", "index"]],
  ])("ALTER TABLE t %s", (action, expected) => {
    const { entity } = read(`CREATE TABLE t (id INT, "key" TEXT, "index" TEXT); ALTER TABLE t ${action};`);
    expect(entity("t").columns.map(({ name }) => name)).toEqual(expected);
  });

  it("keeps the place of a renamed column in the primary key", () => {
    const { keyOf } = read(`CREATE TABLE t (a INT, b INT, c INT, PRIMARY KEY (a, b, c));
      ALTER TABLE t CHANGE b b2 BIGINT; ALTER TABLE t CHANGE a a2 BIGINT;`);
    expect(keyOf("t")).toEqual(["a2", "b2", "c"]);
  });

  it("reads PostgreSQL strings with escapes", () => {
    const { column, entity, warnings } = read(String.raw`
      CREATE TABLE t (a TEXT DEFAULT E'C:\\temp\'s', b TEXT DEFAULT e'x'::text);
      COMMENT ON TABLE t IS E'one\\two\n''three\x41';`);
    expect(column("t", "a").defaultValue).toBe(String.raw`'C:\temp''s'`);
    expect(column("t", "b").defaultValue).toBe("'x'::text");
    expect(entity("t").comment).toBe("one\\two\n'threeA");
    expect(warnings).toEqual([]);

    const comment = (text: string) => read(`CREATE TABLE t (id INT); COMMENT ON TABLE t IS E'${text}';`).entity("t").comment;
    expect(comment(String.raw`\U0001F600 \xE2\x9C\x93 \342\234\223 \u2713 \uD83D\uDE00`)).toBe("😀 ✓ ✓ ✓ 😀");
    expect(comment(String.raw`\X41 \U7FFFFFFF`)).toBe("X41 \ufffd");
  });

  it("reads many keys on one wide table in reasonable time", () => {
    const columns = Array.from({ length: 10_000 }, (_, index) => `c${index} INT`).join(", ");
    const started = performance.now();
    parseDDL(`CREATE TABLE w (z INT PRIMARY KEY, ${columns});
      ${"ALTER TABLE w ADD PRIMARY KEY (z);".repeat(10_000)}
      CREATE TABLE r (${Array.from({ length: 10_000 }, (_, index) => `c${index} INT REFERENCES w`).join(", ")});`);
    expect(performance.now() - started).toBeLessThan(3_000);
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

describe("columns called key or index", () => {
  const columnsOf = (ddl: string) => parseDDL(ddl).schema.entities[0].columns.map(({ name, type }) => `${name} ${type}`);

  it("reads them as pg_dump writes them, without quotes", () => {
    const { schema, warnings } = parseDDL(`
      CREATE TABLE public.settings (key character varying(20) NOT NULL, index integer DEFAULT 0 NOT NULL, value jsonb);
      CREATE TABLE public.items (id bigint, key text, index numeric(10,2) UNIQUE);
      ALTER TABLE ONLY public.settings ADD CONSTRAINT settings_pkey PRIMARY KEY (key, index);
      ALTER TABLE ONLY public.items ADD CONSTRAINT items_key UNIQUE (key);`);
    expect(warnings).toEqual([]);
    const [settings, items] = schema.entities;
    expect(settings.columns.map(({ name, type, isPrimaryKey, defaultValue }) => [name, type, isPrimaryKey, defaultValue])).toEqual([
      ["key", "character varying(20)", true, undefined],
      ["index", "integer", true, "0"],
      ["value", "jsonb", false, undefined],
    ]);
    expect(items.columns.map(({ name, isUnique }) => [name, isUnique])).toEqual([["id", false], ["key", true], ["index", true]]);
  });

  it.each([
    ["key text primary key", "key text"],
    ["key enum('a','b')", "key enum('a','b')"],
    ["index timestamp(3) with time zone", "index timestamp(3) with time zone"],
    ["key public.mood", "key public.mood"],
    ["fulltext tsvector", "fulltext tsvector"],
    ["index geometry(Point, 4326)", "index geometry(Point,4326)"],
    ["spatial varchar(10)", "spatial varchar(10)"],
    ["spatial geometry(Point)", "spatial geometry(Point)"],
    ["key varchar(5) UNIQUE USING INDEX TABLESPACE pg_default", "key varchar(5)"],
    ["fulltext nvarchar(max) NULL", "fulltext nvarchar(max)"],
    ["fulltext text UNIQUE USING INDEX TABLESPACE pg_default", "fulltext text"],
    ["[FullText] [nvarchar](max) NULL", "FullText nvarchar(max)"],
    ["fulltext [nvarchar](max) NOT NULL", "fulltext nvarchar(max)"],
    ["key NUMBER(*)", "key NUMBER(*)"],
    ["[Spatial] int UNIQUE NONCLUSTERED", "Spatial int"],
    ["`fulltext` enum('a','b')", "fulltext enum('a','b')"],
    ["`index` varchar(5)", "index varchar(5)"],
  ])("reads %s as a column", (definition, column) => {
    expect(columnsOf(`CREATE TABLE t (id int, ${definition}, last int);`)).toEqual(["id int", column, "last int"]);
    expect(columnsOf(`CREATE TABLE t (id int, last int); ALTER TABLE t ADD ${definition};`)).toEqual(["id int", "last int", column]);
  });

  it.each([
    "KEY (id)", "KEY k (id)", "INDEX k (id, last)", "INDEX k USING BTREE (id)", "KEY USING HASH (id)", "KEY k (name(10))",
    "KEY k (id) USING BTREE COMMENT 'x'", "KEY k ((lower(name)))", "KEY varchar (id DESC)",
    "FULLTEXT KEY k (name)", "SPATIAL INDEX k (area)", "FULLTEXT k (name)", "FULLTEXT (name)",
    "INDEX k NONCLUSTERED (id)", "INDEX k UNIQUE CLUSTERED (id)", "INDEX k UNIQUE (id)",
    "INDEX k NONCLUSTERED HASH (id) WITH (BUCKET_COUNT = 64)", "INDEX k HASH (id)", "INDEX k UNIQUE HASH (id)", "INDEX k COLUMNSTORE (id)",
    "KEY k TYPE BTREE (id)", "KEY k (2fa)", "KEY k (id, 2fa)", "KEY 2fa_idx (id)", "KEY `text` (id)", "KEY geometry (`point`)", "KEY k (max)", "VECTOR INDEX k (id)",
  ])("still skips %s", (definition) => {
    const { schema, warnings } = parseDDL(`CREATE TABLE t (id int, ${definition}, last int);`);
    expect(schema.entities[0].columns.map(({ name }) => name)).toEqual(["id", "last"]);
    expect(warnings).toHaveLength(1);
    expect(columnsOf(`CREATE TABLE t (id int, last int); ALTER TABLE t ADD ${definition};`)).toEqual(["id int", "last int"]);
  });
});

it("reads many unfinished indexes in linear time", () => {
  const started = performance.now();
  parseDDL("CREATE TABLE t (KEY a ( ".repeat(20_000));
  parseDDL("ALTER TABLE t ADD KEY a ( ;".repeat(20_000));
  expect(performance.now() - started).toBeLessThan(3_000);
});

it("does not take ADD INDEX IF NOT EXISTS for a column", () => {
  const { schema, warnings } = parseDDL(`CREATE TABLE logs (id int, index int NOT NULL, a int);
    ALTER TABLE logs ADD INDEX IF NOT EXISTS ix_a (a), ADD KEY IF NOT EXISTS ix_b (a);`);
  expect(schema.entities[0].columns.map(({ name, type, nullable }) => [name, type, nullable])).toEqual([
    ["id", "int", true], ["index", "int", false], ["a", "int", true],
  ]);
  expect(warnings.map(({ message }) => message)).toEqual([
    "ALTER TABLE logs: unsupported ADD INDEX skipped", "ALTER TABLE logs: unsupported ADD KEY skipped",
  ]);
});

it("reads the next value of a sequence as auto-increment in CREATE TABLE too", () => {
  const { schema } = parseDDL(`CREATE TABLE t (id integer DEFAULT nextval('public.t_id_seq'::regclass) NOT NULL,
    old integer DEFAULT nextval(('s'::text)::regclass) NOT NULL, code text DEFAULT nextval('s') NOT NULL,
    pos integer DEFAULT nextval('s'), sum integer DEFAULT nextval('a') * nextval('b') NOT NULL);`);
  expect(schema.entities[0].columns.map(({ isAutoIncrement, nullable, defaultValue }) => [isAutoIncrement, nullable, defaultValue])).toEqual([
    [true, false, undefined],
    [true, false, undefined],
    [false, false, "nextval('s')"],
    // One that can be NULL stays that way.
    [false, true, "nextval('s')"],
    [false, false, "nextval('a')*nextval('b')"],
  ]);
});

it.each([
  ["CREATE TABLE b PARTITION OF a FOR VALUES IN (1);", "CREATE TABLE b: no list of columns - skipped"],
  ["CREATE TABLE b LIKE a;", "CREATE TABLE b: no list of columns - skipped"],
  ["CREATE TABLE b (LIKE app.other, name TEXT);", "CREATE TABLE b: could not copy the columns for LIKE - skipped"],
  ["CREATE TABLE b (name TEXT, LIKE other INCLUDING ALL);", "CREATE TABLE b: could not copy the columns for LIKE - skipped"],
  ["DO $$ BEGIN ALTER TABLE a ADD FOREIGN KEY (id) REFERENCES a(id); END $$;", "FOREIGN KEY inside a string or a code block - skipped"],
  ["EXEC('ALTER TABLE a ADD FOREIGN KEY (id) REFERENCES a(id)');", "FOREIGN KEY inside a string or a code block - skipped"],
])("says that it skips %s", (statement, message) => {
  const { schema, warnings } = parseDDL(`CREATE TABLE a (id INT);\n${statement}`);
  expect(schema.entities.map(({ name }) => name)).toEqual(["a"]);
  expect(warnings).toMatchObject([{ line: 2, message }]);
});

it.each(["2fa_codes", ":name"])("skips a temporary table called %s without an error", (name) => {
  const { schema, errors } = parseDDL(`CREATE TABLE a (id INT);\nCREATE TEMPORARY TABLE ${name} (id INT);\nCREATE TABLE z (id INT);`);
  expect(errors).toEqual([]);
  expect(schema.entities.map(({ name }) => name)).toEqual(["a", "z"]);
});

describe("LIKE in the columns of CREATE TABLE", () => {
  const SOURCE = `CREATE TABLE a (y INT NOT NULL, x VARCHAR(20) DEFAULT 'n' UNIQUE, old INT, up INT REFERENCES a(x), PRIMARY KEY (x, y));
    COMMENT ON COLUMN a.y IS 'Year'; ALTER TABLE a DROP COLUMN old;`;
  const copy = (columns: string) => {
    const { schema, warnings } = parseDDL(`${SOURCE} CREATE TABLE b (${columns});`);
    expect(warnings).toEqual([]);
    const [a, b] = schema.entities;
    expect(b.columns.map(({ id }) => id)).not.toEqual(expect.arrayContaining([a.columns[0].id]));
    return { schema, columns: b.columns };
  };

  it("copies the columns of a table in the same SQL, next to others", () => {
    const { schema, columns } = copy("id INT PRIMARY KEY, LIKE a, a_x INT REFERENCES a(x)");
    expect(columns).toMatchObject([
      { name: "id", isPrimaryKey: true },
      { name: "y", type: "INT", nullable: false, isPrimaryKey: false },
      { name: "x", type: "VARCHAR(20)", nullable: false, isPrimaryKey: false, isUnique: false },
      { name: "up", isForeignKey: false },
      { name: "a_x", isForeignKey: true },
    ]);
    expect(columns.map(({ defaultValue, comment }) => defaultValue ?? comment)).toEqual(Array(5).fill(undefined));
    expect(schema.relations).toHaveLength(2);
  });

  it("copies keys, default values and comments only if it says so", () => {
    for (const options of ["INCLUDING ALL", "INCLUDING DEFAULTS INCLUDING COMMENTS EXCLUDING STATISTICS INCLUDING INDEXES"]) {
      const { columns } = copy(`LIKE a ${options}`);
      expect(getPrimaryKeyColumns(columns).map(({ name }) => name)).toEqual(["x", "y"]);
      expect(columns).toMatchObject([{ comment: "Year" }, { isUnique: true, defaultValue: "'n'" }, { isForeignKey: false }]);
    }
    const counters = parseDDL("CREATE TABLE a (id SERIAL); CREATE TABLE b (LIKE a INCLUDING IDENTITY); CREATE TABLE c (LIKE a);").schema.entities;
    expect(counters.map((entity) => entity.columns[0].isAutoIncrement)).toEqual([true, true, false]);
    const { columns } = copy("LIKE a INCLUDING ALL EXCLUDING INDEXES");
    expect(columns).toMatchObject([{ comment: "Year", isPrimaryKey: false }, { isUnique: false, defaultValue: "'n'" }, {}]);
  });

  it("is a column called like if a type follows, as SQLite allows", () => {
    const names = (sql: string) => parseDDL(sql).schema.entities.at(-1)?.columns.map(({ name, type }) => `${name} ${type}`);
    expect(names("CREATE TABLE t (like INTEGER NOT NULL, dislike INTEGER);")).toEqual(["like INTEGER", "dislike INTEGER"]);
    expect(names("CREATE TABLE t (id INT, like INTEGER);")).toEqual(["id INT", "like INTEGER"]);
    expect(names("CREATE TABLE t (like TEXT);")).toEqual(["like TEXT"]);
    expect(names('CREATE TABLE a (id INT); CREATE TABLE t ("like" a);')).toEqual(["like a"]);
  });

  it("does not copy without end", () => {
    const doubled = Array.from({ length: 30 }, (_, i) => `CREATE TABLE t${i + 1} (LIKE t${i}, LIKE t${i});`).join("\n");
    const { warnings } = parseDDL(`CREATE TABLE t0 (id INT);\n${doubled}`);
    expect(warnings.at(-1)?.message).toContain("could not copy the columns for LIKE");
  });
});

describe("CREATE OR REPLACE TABLE", () => {
  const PARENT = "CREATE TABLE p (id INT PRIMARY KEY); CREATE TABLE q (id INT PRIMARY KEY);";

  it("takes the place of the table that the same SQL created before", () => {
    const { schema, warnings } = parseDDL(`${PARENT} CREATE TABLE t (id INT, p_id INT REFERENCES p(id));
      CREATE TABLE child (t_id INT REFERENCES t(id)); CREATE OR REPLACE TABLE t (id INT, q_id INT REFERENCES q(id));
      ALTER TABLE t ADD COLUMN last INT;`);
    expect(warnings).toEqual([]);
    expect(schema.entities.map(({ name, columns }) => `${name}: ${columns.map((column) => column.name)}`)).toEqual([
      "p: id", "q: id", "child: t_id", "t: id,q_id,last",
    ]);
    const nameOf = new Map(schema.entities.map(({ id, name }) => [id, name]));
    expect(schema.relations.map((rel) => `${nameOf.get(rel.sourceEntityId)}->${nameOf.get(rel.targetEntityId)}`)).toEqual(["child->t", "t->q"]);
  });

  it("leaves a table of another schema alone", () => {
    const { schema } = parseDDL("CREATE TABLE a.t (id INT); CREATE TABLE b.t (id INT); CREATE OR REPLACE TABLE b.t (id INT, x INT); CREATE OR REPLACE TABLE c.t (y INT);");
    expect(schema.entities.map(({ columns }) => columns.map(({ name }) => name).join())).toEqual(["id", "id,x", "y"]);
  });
});

it("keeps the name of a foreign key that stands with its column", () => {
  const named = (definition: string) => {
    const { schema, warnings } = parseDDL(`CREATE TABLE p (id INT PRIMARY KEY); CREATE TABLE t (a INT ${definition});`);
    expect(warnings).toEqual([]);
    return schema.relations.map(({ name, onDelete }) => [name, onDelete]);
  };
  expect(named("CONSTRAINT nn NOT NULL CONSTRAINT fk REFERENCES p(id) ON DELETE CASCADE CONSTRAINT u UNIQUE")).toEqual([["fk", "CASCADE"]]);
  expect(named("CONSTRAINT [fk] FOREIGN KEY REFERENCES p(id)")).toEqual([["fk", undefined]]);
  expect(named("CONSTRAINT nn NOT NULL REFERENCES p(id)")).toEqual([[undefined, undefined]]);
  expect(named("CONSTRAINT REFERENCES p(id)")).toEqual([[undefined, undefined]]);
  expect(named("CONSTRAINT fk REFERENCES p(id)); ALTER TABLE t DROP CONSTRAINT fk; CREATE TABLE z (id INT")).toEqual([]);
});

it("follows the column of the table that a foreign key belongs to in the end", () => {
  // The table of the same name in database b comes after the foreign key.
  const { schema } = parseDDL(`USE a; CREATE TABLE users (id INT PRIMARY KEY);
    USE b; CREATE TABLE orders (user_id INT, FOREIGN KEY (user_id) REFERENCES users(id)); CREATE TABLE users (id INT PRIMARY KEY);
    ALTER TABLE a.users CHANGE id uid INT;`);
  expect(schema.relations.map(({ targetEntityId }) => targetEntityId)).toEqual([schema.entities[2].id]);
});

it("keeps the mark of a column until its last foreign key is dropped", () => {
  const sql = `CREATE TABLE p (id INT PRIMARY KEY); CREATE TABLE t (a INT, CONSTRAINT x FOREIGN KEY (a) REFERENCES p(id), CONSTRAINT y FOREIGN KEY (a) REFERENCES p(id));
    ALTER TABLE t DROP CONSTRAINT x;`;
  const mark = (ddl: string) => parseDDL(ddl).schema.entities[1].columns[0].isForeignKey;
  expect(mark(sql)).toBe(true);
  expect(mark(`${sql} ALTER TABLE t DROP CONSTRAINT y;`)).toBe(false);
});

it("reads many keys and changes of them in linear time", () => {
  const table = "CREATE TABLE p (id INT PRIMARY KEY); CREATE TABLE t (id INT, a0 INT);";
  const started = performance.now();
  parseDDL(table + "ALTER TABLE t ADD CONSTRAINT k FOREIGN KEY (id) REFERENCES p(id); ALTER TABLE t DROP CONSTRAINT k;".repeat(10_000));
  parseDDL(`${table}ALTER TABLE t ADD FOREIGN KEY (a0) REFERENCES p(id);${Array.from({ length: 10_000 }, (_, i) => `ALTER TABLE t CHANGE COLUMN a${i} a${i + 1} INT;`).join("")}`);
  parseDDL(`SELECT '${"FOREIGN KEY a a a (".repeat(20_000)}', '${"FOREIGN KEY".padEnd(200_000)}', '${"FOREIGN ".repeat(20_000)}';`);
  parseDDL("INSERT INTO t.a.b.c VALUES (1);".repeat(20_000));
  parseDDL("CREATE TABLE p (id INT PRIMARY KEY);" + "CREATE OR REPLACE TABLE t (a0 INT REFERENCES p(id));".repeat(10_000));
  parseDDL(table + "ALTER TABLE t ADD a1 INT REFERENCES p(id); ALTER TABLE t DROP COLUMN a1;".repeat(5_000));
  for (const part of ["FOREIGN KEY /* ", "FOREIGN KEY -- (\n", "FOREIGN KEY (a) + N", "FOREIGN KEY (a) ''"]) {
    parseDDL(`SELECT '${part.repeat(200_000 / part.length)}';`);
  }
  expect(performance.now() - started).toBeLessThan(3_000);
});
