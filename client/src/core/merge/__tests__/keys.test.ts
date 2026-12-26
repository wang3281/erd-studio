import { describe, expect, it, vi, beforeAll } from "vitest";
import { applyDiff, diffSchema, isAllUnchanged, prepareSmartMergeInput } from "../index";
import { parseDDL } from "../../parser/index";
import { generateDDL } from "../../generator/ddl";
import { getPrimaryKeyColumns } from "../../model/keys";
import type { ERDSchema } from "../../model/types";

beforeAll(() => {
  vi.stubGlobal("document", {
    createElement: () => ({ getContext: () => ({ measureText: (text: string) => ({ width: text.length * 8 }) }) }),
  });
});

/** The steps of the import dialog in Smart Merge mode. */
function smartMerge(current: ERDSchema, ddl: string) {
  const prepared = prepareSmartMergeInput(current, parseDDL(ddl));
  const diff = diffSchema(current, prepared.incoming, { mode: "partial", touchedEntityKeys: prepared.touchedEntityKeys });
  return {
    schema: applyDiff(current, prepared.incoming, diff).schema,
    diff,
    isUnchanged: isAllUnchanged(diff),
    warnings: prepared.warnings,
  };
}

/** Keys and relations as text, without ids. */
function keys(schema: ERDSchema) {
  const byId = new Map(schema.entities.map((entity) => [entity.id, entity]));
  const end = (entityId: string, columnId: string) =>
    `${byId.get(entityId)?.name}.${byId.get(entityId)?.columns.find((column) => column.id === columnId)?.name}`;
  return {
    tables: schema.entities.map((entity) => ({
      name: entity.name,
      primary: getPrimaryKeyColumns(entity.columns).map(({ name }) => name),
      unique: entity.columns.filter(({ isUnique }) => isUnique).map(({ name }) => name),
      foreign: entity.columns.filter(({ isForeignKey }) => isForeignKey).map(({ name }) => name),
    })),
    relations: schema.relations.map((rel) =>
      `${end(rel.sourceEntityId, rel.sourceColumnId)}->${end(rel.targetEntityId, rel.targetColumnId)} ${rel.onDelete ?? "-"} ${rel.onUpdate ?? "-"}`),
  };
}

const INLINE = `
  CREATE TABLE users (id BIGINT PRIMARY KEY, email TEXT UNIQUE);
  CREATE TABLE orders (id BIGINT, tenant BIGINT, user_id BIGINT NOT NULL, PRIMARY KEY (tenant, id),
    CONSTRAINT fk_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE);
`;
const TABLES_ONLY = `
  CREATE TABLE users (id BIGINT NOT NULL, email TEXT);
  CREATE TABLE orders (id BIGINT NOT NULL, tenant BIGINT NOT NULL, user_id BIGINT NOT NULL);
`;
const KEYS_AFTER = `
  ALTER TABLE ONLY users ADD CONSTRAINT users_pkey PRIMARY KEY (id);
  ALTER TABLE ONLY orders ADD CONSTRAINT orders_pkey PRIMARY KEY (tenant, id);
  CREATE UNIQUE INDEX users_email ON users USING btree (email);
  ALTER TABLE ONLY orders ADD CONSTRAINT fk_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE;
`;

describe("Smart Merge and keys", () => {
  const current = parseDDL(INLINE).schema;

  it("finds nothing to change in a dump of the same tables", () => {
    const result = smartMerge(current, TABLES_ONLY + KEYS_AFTER);
    expect(result.isUnchanged).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(keys(result.schema)).toEqual(keys(current));
  });

  it("applies keys to tables that are only on the canvas", () => {
    const bare = parseDDL(TABLES_ONLY).schema;
    const result = smartMerge(bare, KEYS_AFTER);
    expect(result.warnings).toEqual([]);
    expect(keys(result.schema)).toEqual(keys(current));
  });

  it("keeps the marks of keys that it cannot read", () => {
    const result = smartMerge(current, `${TABLES_ONLY}
      ALTER TABLE users ADD CONSTRAINT p PRIMARY KEY USING INDEX i;
      ALTER TABLE orders ADD CONSTRAINT p PRIMARY KEY USING INDEX i2;
      CREATE UNIQUE INDEX u ON users (lower(email));`);
    expect(keys(result.schema)).toEqual(keys(current));
  });

  it("removes a primary key and a unique mark that the DDL no longer has", () => {
    const { tables, relations } = keys(smartMerge(current, TABLES_ONLY).schema);
    expect(tables[0]).toMatchObject({ primary: [], unique: [] });
    // The relation stays in a partial import, and so does the mark of its column.
    expect(tables[1].foreign).toEqual(["user_id"]);
    expect(relations).toEqual(keys(current).relations);
  });

  it("resolves REFERENCES without a column against the canvas", () => {
    const users = parseDDL("CREATE TABLE users (id BIGINT PRIMARY KEY);").schema;
    const added = smartMerge(users, "CREATE TABLE orders (user_id BIGINT REFERENCES users ON UPDATE CASCADE);");
    expect(keys(added.schema).relations).toEqual(["orders.user_id->users.id - CASCADE"]);

    const composite = parseDDL("CREATE TABLE users (a INT, b INT, PRIMARY KEY (a, b));").schema;
    const refused = smartMerge(composite, "CREATE TABLE orders (user_id BIGINT REFERENCES users);");
    expect(keys(refused.schema).relations).toEqual([]);
    expect(refused.warnings.join()).toContain("users has no primary key of one column to refer to");
  });

  it("shows and applies a change of ON DELETE or ON UPDATE only", () => {
    const result = smartMerge(current, INLINE.replace("ON DELETE CASCADE", "ON DELETE SET NULL ON UPDATE CASCADE"));
    expect(result.diff.stats).toMatchObject({ entitiesModified: 0, relationsAdded: 0, relationsModified: 1, relationsRemoved: 0 });
    expect(result.isUnchanged).toBe(false);
    expect(keys(result.schema).relations).toEqual(["orders.user_id->users.id SET NULL CASCADE"]);
    expect(result.schema.relations[0].id).toBe(current.relations[0].id);
  });

  it("shows and applies another order of the same primary key", () => {
    const result = smartMerge(current, INLINE.replace("(tenant, id)", "(id, tenant)"));
    expect(result.isUnchanged).toBe(false);
    expect(keys(result.schema).tables[1].primary).toEqual(["id", "tenant"]);
  });

  it("notices a primary key whose columns moved together with the table", () => {
    const seats = parseDDL("CREATE TABLE seats (hall INT, row_no INT, PRIMARY KEY (hall, row_no));").schema;
    const result = smartMerge(seats, "CREATE TABLE seats (row_no INT, hall INT, PRIMARY KEY (row_no, hall));");
    expect(result.isUnchanged).toBe(false);
    expect(keys(result.schema).tables[0].primary).toEqual(["row_no", "hall"]);
  });

  it("compares only the key columns that both sides have", () => {
    const table = (key: string) => `CREATE TABLE seats (hall INT, row_no INT, seat INT, PRIMARY KEY (${key}));`;
    const seats = parseDDL(table("seat, hall, row_no")).schema;
    const [hall] = seats.entities[0].columns;
    hall.isPrimaryKey = false;
    hall.nullable = true;
    expect(smartMerge(seats, "CREATE TABLE seats (hall INT, row_no INT, seat INT, PRIMARY KEY (seat, row_no));").isUnchanged).toBe(true);

    const result = smartMerge(seats, table("hall, seat, row_no"));
    const changed = result.diff.entities[0].columns.filter(({ kind }) => kind === "modified").map(({ incoming }) => incoming?.name);
    expect(changed).toEqual(["hall"]);
    expect(keys(result.schema).tables[0].primary).toEqual(["hall", "seat", "row_no"]);
  });

  it("keeps the place of a renamed column in the primary key", () => {
    const result = smartMerge(current, "ALTER TABLE orders CHANGE COLUMN tenant tenant_no BIGINT;");
    expect(keys(result.schema).tables[1].primary).toEqual(["tenant_no", "id"]);
  });

  it("does not mix up tables that share a name", () => {
    const ddl = `
      CREATE TABLE auth.users (id INT PRIMARY KEY, tenant_id INT);
      CREATE TABLE shop.users (id INT, tenant_id INT);
      CREATE TABLE tenants (id INT PRIMARY KEY);
      ALTER TABLE ONLY shop.users ADD PRIMARY KEY (tenant_id, id);
      ALTER TABLE ONLY shop.users ADD FOREIGN KEY (tenant_id) REFERENCES tenants (id);`;
    const canvas = parseDDL(ddl).schema;
    expect(keys(canvas).tables.map(({ primary, foreign }) => [primary.join(), foreign.join()])).toEqual([
      ["id", ""], ["tenant_id,id", "tenant_id"], ["id", ""],
    ]);
    for (const text of [ddl, "CREATE TABLE auth.users (id INT PRIMARY KEY, tenant_id INT);"]) {
      const result = smartMerge(canvas, text);
      expect(result.isUnchanged).toBe(true);
      expect(keys(result.schema)).toEqual(keys(canvas));
    }
  });

  it("does not tie a foreign key to another table of the same name", () => {
    const orders = "CREATE TABLE app.orders (login_id INT REFERENCES auth.users (id));";
    for (const [tables, warning] of [
      ["CREATE TABLE app.users (id INT PRIMARY KEY); CREATE TABLE auth.users (id INT PRIMARY KEY);", ["Line 1: FOREIGN KEY unresolved (another table is called users too)."]],
      ["CREATE TABLE app.users (id INT PRIMARY KEY);", []],
    ] as const) {
      const parsed = parseDDL(`${tables} ${orders}`);
      const prepared = prepareSmartMergeInput(parseDDL("CREATE TABLE z (id INT);").schema, parsed);
      expect(prepared.incoming.relations).toEqual([]);
      expect(prepared.warnings).toEqual(warning);
      expect(prepared.unresolvedForeignKeys).toHaveLength(1);
    }
  });

  it("keeps the quotes of names that stay the same", () => {
    const unquoted = "CREATE TABLE Users (userId INT PRIMARY KEY, fullName VARCHAR(20), Type INT);";
    const quoted = 'CREATE TABLE "Users" ("userId" INT PRIMARY KEY, "fullName" VARCHAR(20), "Type" INT);';
    for (const [before, after] of [[unquoted, quoted], [quoted, unquoted]]) {
      const { schema } = parseDDL(before);
      const merged = smartMerge(schema, after.replace("20", "200")).schema;
      expect(generateDDL(merged)).toBe(generateDDL(parseDDL(before.replace("20", "200")).schema));
      // The export writes "type" for Type, which is still the same column.
      expect(smartMerge(schema, generateDDL(schema)).isUnchanged).toBe(true);
    }
  });

  it("warns about a column that is not there", () => {
    expect(smartMerge(current, "ALTER TABLE users ALTER COLUMN gone SET NOT NULL;").warnings).toEqual([
      "ALTER TABLE users: no column gone - skipped.",
    ]);
  });
});
