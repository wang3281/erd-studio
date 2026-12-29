import { beforeAll, describe, expect, it, vi } from "vitest";
import { applyDiff, diffSchema, findLostRelations, isAllUnchanged, prepareSmartMergeInput } from "../index";
import { parseDDL } from "../../parser/index";
import { generateDDL } from "../../generator/ddl";
import { createRelation } from "../../model/factory";
import type { ERDSchema, Relation } from "../../model/types";

// SQL of a database that is already on the canvas, imported again.

beforeAll(() => {
  vi.stubGlobal("document", {
    createElement: () => ({ getContext: () => ({ measureText: (text: string) => ({ width: text.length * 8 }) }) }),
  });
});

const load = (ddl: string) => parseDDL(ddl).schema;

/** The steps of the import dialog in Smart Merge mode. */
function smartMerge(current: ERDSchema, ddl: string, deletedNames: string[] = []) {
  const parsed = parseDDL(ddl);
  expect(parsed.errors).toEqual([]);
  const prepared = prepareSmartMergeInput(current, parsed);
  const diff = diffSchema(current, prepared.incoming, prepared.diffOptions);
  const removeEntityIds = diff.leftOut.filter(({ name }) => deletedNames.includes(name)).map(({ id }) => id);
  return {
    diff,
    isUnchanged: isAllUnchanged(diff),
    warnings: [...prepared.warnings, ...diff.warnings],
    schema: applyDiff(current, prepared.incoming, diff, { removeEntityIds }).schema,
  };
}

function links(schema: ERDSchema): string[] {
  const byId = new Map(schema.entities.map((entity) => [entity.id, entity]));
  const end = (entityId: string, columnId: string) =>
    `${byId.get(entityId)?.name}.${byId.get(entityId)?.columns.find((column) => column.id === columnId)?.name}`;
  return schema.relations.map((rel) => [
    `${end(rel.sourceEntityId, rel.sourceColumnId)}->${end(rel.targetEntityId, rel.targetColumnId)}`,
    rel.cardinality, rel.source, ...(rel.onDelete ? [rel.onDelete] : []),
  ].join(" "));
}

const marks = (schema: ERDSchema) => schema.entities.flatMap(({ name, columns }) => (
  columns.filter(({ isForeignKey }) => isForeignKey).map((column) => `${name}.${column.name}`)
));

/** Adds a relation that was made in the app, as `orders.user_id->users.id`. */
function draw(schema: ERDSchema, ends: string, rest: Pick<Relation, "cardinality" | "source"> & Partial<Relation>): ERDSchema {
  const [source, target] = ends.split("->").map((end) => {
    const [table, column] = end.split(".");
    const entity = schema.entities.find(({ name }) => name === table)!;
    return { entityId: entity.id, columnId: entity.columns.find(({ name }) => name === column)!.id };
  });
  return {
    ...schema,
    relations: [...schema.relations, createRelation({
      sourceEntityId: source.entityId, sourceColumnId: source.columnId,
      targetEntityId: target.entityId, targetColumnId: target.columnId, ...rest,
    })],
  };
}

const PARENTS = "CREATE TABLE users (id BIGINT PRIMARY KEY); CREATE TABLE accounts (id BIGINT PRIMARY KEY);";
const orders = (rest = "") => `CREATE TABLE orders (id BIGINT PRIMARY KEY, user_id BIGINT${rest});`;
const TO_USERS = ", CONSTRAINT fk_owner FOREIGN KEY (user_id) REFERENCES users(id)";
const TO_ACCOUNTS = ", CONSTRAINT fk_owner FOREIGN KEY (user_id) REFERENCES accounts(id)";

describe("a foreign key that is no longer in the DDL", () => {
  const current = load(PARENTS + orders(TO_USERS));

  it("is replaced by the one that its column has now", () => {
    const { schema, diff, warnings } = smartMerge(current, PARENTS + orders(TO_ACCOUNTS));
    expect(diff.stats).toMatchObject({ relationsAdded: 1, relationsRemoved: 1, entitiesModified: 0 });
    expect(warnings).toEqual([]);
    expect(links(schema)).toEqual(["orders.user_id->accounts.id N:1 ddl"]);
    expect(marks(schema)).toEqual(["orders.user_id"]);
  });

  it("is replaced also when only its table is in the DDL, or when the key comes in an ALTER", () => {
    expect(links(smartMerge(current, orders(TO_ACCOUNTS)).schema)).toEqual(["orders.user_id->accounts.id N:1 ddl"]);
    const dump = `${PARENTS}${orders()} ALTER TABLE ONLY orders ADD CONSTRAINT fk_owner FOREIGN KEY (user_id) REFERENCES accounts(id);`;
    expect(links(smartMerge(current, dump).schema)).toEqual(["orders.user_id->accounts.id N:1 ddl"]);
  });

  it("goes together with the mark of its column", () => {
    const { schema, diff } = smartMerge(current, PARENTS + orders());
    expect(diff.stats).toMatchObject({ relationsAdded: 0, relationsRemoved: 1, entitiesModified: 1 });
    expect(links(schema)).toEqual([]);
    expect(marks(schema)).toEqual([]);
  });

  it("stays if the DDL does not create its table", () => {
    for (const ddl of [PARENTS, "ALTER TABLE orders ADD COLUMN note TEXT;", `${PARENTS} ALTER TABLE orders ADD COLUMN note TEXT;`]) {
      const { schema, diff } = smartMerge(current, ddl);
      expect(diff.stats.relationsRemoved).toBe(0);
      expect(links(schema)).toEqual(["orders.user_id->users.id N:1 ddl"]);
      expect(marks(schema)).toEqual(["orders.user_id"]);
    }
  });

  it.each([
    ["with two columns", orders(", FOREIGN KEY (id, user_id) REFERENCES users(a, id)")],
    ["to a table that does not exist", orders(", FOREIGN KEY (user_id) REFERENCES other.people(id)")],
    ["to a column that does not exist", orders(", FOREIGN KEY (user_id) REFERENCES users(uid)")],
    ["that was not understood", orders(", FOREIGN KEY (user_id) REFERENCES (id)")],
    ["whose columns cannot be read", orders(", FOREIGN KEY user_id REFERENCES users(id)")],
    ["with a name that was not understood", orders(", CONSTRAINT dbo.fk FOREIGN KEY (user_id) REFERENCES users(id)")],
    ["in a form of ALTER that is not read", `${orders()} ALTER TABLE orders ADD CONSTRAINT IF NOT EXISTS fk FOREIGN KEY (user_id) REFERENCES users(id);`],
    ["in a DO block", `${orders()} DO $$ BEGIN ALTER TABLE "orders" ADD CONSTRAINT "fk" FOREIGN KEY ("user_id") REFERENCES "users"("id"); EXCEPTION WHEN duplicate_object THEN null; END $$;`],
    ["in a string that gets executed", `${orders()} EXEC('ALTER TABLE orders ADD FOREIGN KEY (user_id) REFERENCES users(id)');`],
  ])("stays if the column has a key %s", (_, ddl) => {
    const { schema, diff, isUnchanged } = smartMerge(current, PARENTS + ddl);
    expect(diff.stats.relationsRemoved).toBe(0);
    expect(isUnchanged).toBe(true);
    expect(links(schema)).toEqual(links(current));
    expect(marks(schema)).toEqual(["orders.user_id"]);
  });

  it("is still there in the script of SQL Server Management Studio", () => {
    const script = (parent: string) => `${PARENTS}${orders()}
ALTER TABLE [dbo].[orders]  WITH CHECK ADD  CONSTRAINT [fk_owner] FOREIGN KEY([user_id])
REFERENCES [dbo].[${parent}] ([id])
GO
ALTER TABLE [dbo].[orders] CHECK CONSTRAINT [fk_owner]
GO`;
    expect(smartMerge(current, script("users")).isUnchanged).toBe(true);
    expect(links(smartMerge(current, script("accounts")).schema)).toEqual(["orders.user_id->accounts.id N:1 ddl"]);
  });

  it("goes also when it referred to the second of two tables with one name", () => {
    const twins = load(`CREATE TABLE auth.users (id BIGINT PRIMARY KEY); CREATE TABLE app.users (id BIGINT PRIMARY KEY);
      ${orders(", FOREIGN KEY (user_id) REFERENCES app.users(id)")}`);
    expect(links(twins)).toHaveLength(1);
    const { schema } = smartMerge(twins, `CREATE TABLE auth.users (id BIGINT PRIMARY KEY); CREATE TABLE app.users (id BIGINT PRIMARY KEY); ${orders()}`);
    expect(links(schema)).toEqual([]);
    expect(marks(schema)).toEqual([]);
  });

  it("stays with its mark if it was made N:M in the app", () => {
    const manyToMany = { ...current, relations: current.relations.map((rel) => ({ ...rel, cardinality: "N:M" as const })) };
    const { schema, isUnchanged } = smartMerge(manyToMany, PARENTS + orders());
    expect(isUnchanged).toBe(true);
    expect(links(schema)).toEqual(["orders.user_id->users.id N:M ddl"]);
    expect(marks(schema)).toEqual(["orders.user_id"]);
  });

  it("is not kept by a key of other columns that was not understood", () => {
    const { schema } = smartMerge(current, PARENTS +
      "CREATE TABLE orders (id BIGINT PRIMARY KEY, user_id BIGINT, a INT, b INT, FOREIGN KEY (a, b) REFERENCES accounts(a, b));");
    expect(links(schema)).toEqual([]);
    expect(marks(schema)).toEqual([]);
  });
});

describe("a relation that was made in the app and that the DDL has too", () => {
  const bare = load(PARENTS + orders());
  const DDL = PARENTS + orders(`${TO_USERS} ON DELETE CASCADE`);

  it.each(["N:1", "1:1"] as const)("is not drawn a second time (%s)", (cardinality) => {
    const { schema, diff } = smartMerge(draw(bare, "orders.user_id->users.id", { cardinality, source: "manual" }), DDL);
    expect(diff.stats).toMatchObject({ relationsAdded: 0, relationsModified: 1, relationsRemoved: 0 });
    expect(links(schema)).toEqual([`orders.user_id->users.id ${cardinality} manual CASCADE`]);
    expect(schema.relations[0].name).toBe("fk_owner");
  });

  it("is not drawn a second time when it was drawn from the parent", () => {
    const oneToMany = smartMerge(draw(bare, "users.id->orders.user_id", { cardinality: "1:N", source: "manual" }), DDL);
    expect(links(oneToMany.schema)).toEqual(["users.id->orders.user_id 1:N manual CASCADE"]);
    expect(oneToMany.diff.stats.relationsAdded).toBe(0);
    // A relation that is 1:1 does not say which end holds the key, and the DDL does.
    const oneToOne = smartMerge(draw(bare, "users.id->orders.user_id", { cardinality: "1:1", source: "ai" }), DDL);
    expect(links(oneToOne.schema)).toEqual(["orders.user_id->users.id 1:1 ddl CASCADE"]);
    expect(generateDDL(oneToOne.schema, { dialect: "postgresql" })).toMatch(/ALTER TABLE orders [^;]*REFERENCES users/);
  });

  it.each(["ai", "inferred"] as const)("is confirmed if it was a suggestion (%s)", (source) => {
    const current = draw(bare, "orders.user_id->users.id", { cardinality: "N:1", source });
    const { schema, diff } = smartMerge(current, DDL);
    expect(diff.stats).toMatchObject({ relationsAdded: 0, relationsModified: 1, relationsRemoved: 0 });
    expect(links(schema)).toEqual(["orders.user_id->users.id N:1 ddl CASCADE"]);
    expect(schema.relations[0].id).toBe(current.relations[0].id);
    // From here on it follows the DDL like any other foreign key.
    expect(links(smartMerge(schema, PARENTS + orders()).schema)).toEqual([]);
  });

  it.each(["ai", "inferred"] as const)("counts as changed when the DDL confirms it (%s)", (source) => {
    const current = draw(bare, "orders.user_id->users.id", { cardinality: "N:1", source });
    const { diff, schema } = smartMerge(current, PARENTS + orders(TO_USERS));
    expect(diff.stats).toMatchObject({ relationsAdded: 0, relationsModified: 1 });
    expect(links(schema)).toEqual(["orders.user_id->users.id N:1 ddl"]);
  });

  // The marks of both columns tell which end of such a relation holds the key.
  describe("as 1:1, drawn by hand between two keys", () => {
    const table = (name: string, rest = "") => `CREATE TABLE ${name} (id BIGINT PRIMARY KEY${rest}, user_id BIGINT UNIQUE REFERENCES users(id));`;
    const chain = (rest = "") => `CREATE TABLE users (id BIGINT PRIMARY KEY); CREATE TABLE profiles (id BIGINT PRIMARY KEY REFERENCES users(id)); CREATE TABLE avatars (id BIGINT PRIMARY KEY${rest});`;

    it.each(["manual", "ai"] as const)("points where the DDL says, although the marks say otherwise (%s)", (source) => {
      for (const ends of ["avatars.id->profiles.id", "profiles.id->avatars.id"]) {
        const current = draw(load(chain()), ends, { cardinality: "1:1", source });
        const { schema, diff } = smartMerge(current, chain(" REFERENCES profiles(id)"));
        expect(diff.stats).toMatchObject({ relationsAdded: 0, relationsRemoved: 0 });
        expect(schema.relations).toHaveLength(2);
        const sql = generateDDL(schema, { dialect: "postgresql" });
        expect(sql).toMatch(/ALTER TABLE avatars [^;]*REFERENCES profiles/);
        expect(sql).not.toMatch(/ALTER TABLE profiles [^;]*REFERENCES avatars/);
        expect(smartMerge(schema, sql).isUnchanged).toBe(true);
      }
    });

    it("comes from the DDL if the marks cannot say it", () => {
      const ddl = (rest = "") => `CREATE TABLE users (id BIGINT PRIMARY KEY); ${table("profiles")} ${table("avatars", rest)}`;
      const current = draw(load(ddl()), "avatars.id->profiles.user_id", { cardinality: "1:1", source: "manual" });
      const { schema } = smartMerge(current, ddl(" REFERENCES profiles(user_id)"));
      expect(links(schema)).toContain("avatars.id->profiles.user_id 1:1 ddl");
      expect(generateDDL(schema, { dialect: "postgresql" })).toMatch(/ALTER TABLE avatars [^;]*REFERENCES profiles/);
    });

    it("is listed as changed when it gets turned, and gives its old mark back", () => {
      const current = draw(load(chain()), "profiles.id->avatars.id", { cardinality: "1:1", source: "manual" });
      const ddl = "CREATE TABLE profiles (id BIGINT PRIMARY KEY); CREATE TABLE avatars (id BIGINT PRIMARY KEY REFERENCES profiles(id));";
      const { schema, diff } = smartMerge(current, ddl);
      expect(diff.relations.filter(({ kind }) => kind === "modified").map(({ isReversed }) => isReversed)).toEqual([true]);
      expect(marks(schema)).toEqual(["avatars.id"]);
      expect(smartMerge(schema, ddl).isUnchanged).toBe(true);
    });

    it("stays next to a foreign key in the other direction", () => {
      const both = `CREATE TABLE a (id BIGINT PRIMARY KEY); CREATE TABLE b (id BIGINT PRIMARY KEY REFERENCES a(id)); ALTER TABLE a ADD FOREIGN KEY (id) REFERENCES b(id);`;
      const current = draw(load("CREATE TABLE a (id BIGINT PRIMARY KEY); CREATE TABLE b (id BIGINT PRIMARY KEY);"), "b.id->a.id", { cardinality: "1:1", source: "manual" });
      const { schema, warnings } = smartMerge(current, both);
      expect(warnings).toEqual([]);
      expect(links(schema).map((link) => link.split(" ")[0])).toEqual(["b.id->a.id", "a.id->b.id"]);
      expect(smartMerge(schema, both).isUnchanged).toBe(true);
    });
  });

  it("stays if the DDL does not have it", () => {
    const current = draw(bare, "orders.user_id->users.id", { cardinality: "N:1", source: "manual" });
    const { schema, isUnchanged } = smartMerge(current, PARENTS + orders());
    expect(isUnchanged).toBe(true);
    expect(links(schema)).toEqual(links(current));
  });

  it("stays, with a warning, if the DDL links its column to another table", () => {
    const current = draw(bare, "orders.user_id->users.id", { cardinality: "N:1", source: "manual" });
    const { schema, warnings } = smartMerge(current, PARENTS + orders(TO_ACCOUNTS));
    expect(links(schema)).toEqual(["orders.user_id->users.id N:1 manual", "orders.user_id->accounts.id N:1 ddl"]);
    expect(warnings).toEqual([
      "The DDL links orders.user_id to accounts.id. The relation to users.id was drawn in the app and stays.",
    ]);
  });

  it("gets no warning if the DDL links its column to its table and to another one", () => {
    const current = draw(bare, "orders.user_id->users.id", { cardinality: "N:1", source: "manual" });
    for (const keys of [TO_USERS + TO_ACCOUNTS, TO_ACCOUNTS + TO_USERS]) {
      const { schema, warnings } = smartMerge(current, PARENTS + orders(keys));
      expect(warnings).toEqual([]);
      expect(links(schema)).toEqual(expect.arrayContaining(["orders.user_id->users.id N:1 manual", "orders.user_id->accounts.id N:1 ddl"]));
    }
  });

  it("does not stand for a foreign key if it is N:M", () => {
    const current = draw(bare, "orders.user_id->users.id", { cardinality: "N:M", source: "manual" });
    expect(links(smartMerge(current, DDL).schema))
      .toEqual(["orders.user_id->users.id N:M manual", "orders.user_id->users.id N:1 ddl CASCADE"]);
  });

  it("is still the same foreign key if the DDL renames its column", () => {
    const current = draw(bare, "orders.user_id->users.id", { cardinality: "N:1", source: "manual" });
    const { schema, diff } = smartMerge(current, "ALTER TABLE orders CHANGE COLUMN user_id owner_id BIGINT; ALTER TABLE orders ADD FOREIGN KEY (owner_id) REFERENCES users(id);");
    expect(findLostRelations(current, diff)).toEqual([]);
    expect(links(schema)).toEqual(["orders.owner_id->users.id N:1 manual"]);
  });

  it("matches only one of two relations between the same columns", () => {
    let current = draw(bare, "orders.user_id->users.id", { cardinality: "N:1", source: "inferred" });
    current = draw(current, "orders.user_id->users.id", { cardinality: "1:1", source: "manual" });
    expect(links(smartMerge(current, DDL).schema)).toEqual([
      "orders.user_id->users.id N:1 inferred", "orders.user_id->users.id 1:1 manual CASCADE",
    ]);
  });
});

// Versions up to 0.1.0-alpha.3 drew a relation a second time when the DDL had it too.
describe("a relation next to a foreign key between the same columns", () => {
  const CASCADE = `${TO_USERS} ON DELETE CASCADE`;
  /** In both orders. */
  const pairs = (source: Relation["source"]) => {
    const schema = draw(load(PARENTS + orders(CASCADE)), "orders.user_id->users.id", { cardinality: "N:1", source });
    return [schema, { ...schema, relations: [...schema.relations].reverse() }];
  };

  it.each(["manual", "ai"] as const)("does not hide that ON DELETE changed (%s)", (source) => {
    for (const current of pairs(source)) {
      const { schema, diff } = smartMerge(current, PARENTS + orders(TO_USERS));
      expect(diff.stats).toMatchObject({ relationsAdded: 0, relationsModified: 1, relationsRemoved: 0 });
      expect(links(schema).sort()).toEqual([`orders.user_id->users.id N:1 ${source}`, "orders.user_id->users.id N:1 ddl"].sort());
    }
  });

  it("stays as it is when the DDL has both", () => {
    for (const current of pairs("manual")) {
      for (const ddl of [generateDDL(current, { dialect: "postgresql" }), PARENTS + orders(TO_USERS + CASCADE.replace("fk_owner", "fk_2"))]) {
        expect(smartMerge(current, ddl).isUnchanged).toBe(true);
      }
    }
  });

  it("is not made from a DDL that has the key twice", () => {
    const { schema, isUnchanged } = smartMerge(load(PARENTS + orders(CASCADE)), PARENTS + orders(`${TO_USERS}${CASCADE.replace("fk_owner", "fk_2")}`));
    expect(isUnchanged).toBe(true);
    expect(links(schema)).toEqual(["orders.user_id->users.id N:1 ddl CASCADE"]);
    expect(links(smartMerge(load(PARENTS + orders()), PARENTS + orders(`${CASCADE}${TO_USERS.replace("fk_owner", "fk_2")}`)).schema))
      .toEqual(["orders.user_id->users.id N:1 ddl CASCADE"]);
  });
});

describe("the SQL that the app exported", () => {
  const TABLES = `
    CREATE TABLE users (id BIGINT PRIMARY KEY, boss_id BIGINT, note TEXT);
    CREATE TABLE orders (id BIGINT PRIMARY KEY, user_id BIGINT, payer_id BIGINT, CONSTRAINT fk_payer FOREIGN KEY (payer_id) REFERENCES users(id) ON DELETE SET NULL);
  `;
  const CASES = (["postgresql", "mysql"] as const).flatMap((dialect) => (
    (["ddl", "manual", "ai", "inferred"] as const).flatMap((source) => (
      (["N:1", "1:N", "1:1", "N:M"] as const).map((cardinality) => ({ dialect, source, cardinality }))
    ))
  ));

  it.each(CASES)("gives back the same relations: $dialect, $source, $cardinality", ({ dialect, source, cardinality }) => {
    const base = load(TABLES);
    const own = cardinality === "1:N" ? ["users.id->orders.user_id", "users.id->users.boss_id"] : ["orders.user_id->users.id", "users.boss_id->users.id"];
    const current = own.reduce((schema, ends) => draw(schema, ends, { cardinality, source, onDelete: "CASCADE" }), base);

    const once = smartMerge(current, generateDDL(current, { dialect }));
    expect(once.diff.stats).toMatchObject({ relationsAdded: 0, relationsRemoved: 0, entitiesAdded: 0, entitiesRemoved: 0 });
    expect(once.diff.leftOut).toEqual([]);
    const ends = (schema: ERDSchema) => links(schema).map((link) => link.replace(/ (manual|ai|inferred|ddl)/, "")).sort();
    expect(ends(once.schema)).toEqual(ends(current));

    const twice = smartMerge(once.schema, generateDDL(once.schema, { dialect }));
    expect(twice.isUnchanged).toBe(true);
    expect(twice.schema.relations.map(({ id }) => id).sort()).toEqual(current.relations.map(({ id }) => id).sort());
  });

  it("keeps the line breaks of a comment that the export writes in one line", () => {
    const current = load(`CREATE TABLE t (id INT, status INT);
      COMMENT ON TABLE t IS 'first\nsecond'; COMMENT ON COLUMN t.status IS '1: new\n2: paid';`);
    const { schema, isUnchanged } = smartMerge(current, generateDDL(current, { dialect: "postgresql" }));
    expect(isUnchanged).toBe(true);
    expect(schema.entities[0].comment).toBe("first\nsecond");

    const changed = smartMerge(current, "CREATE TABLE t (id INT, status BIGINT); COMMENT ON TABLE t IS 'third'; COMMENT ON COLUMN t.status IS '1: new 2: paid';");
    expect(changed.schema.entities[0].comment).toBe("third");
    expect(changed.schema.entities[0].columns[1]).toMatchObject({ type: "BIGINT", comment: "1: new\n2: paid" });
  });
});

describe("canvas tables that the DDL leaves out", () => {
  const current = draw(load(PARENTS + orders(TO_USERS)), "accounts.id->orders.id", { cardinality: "1:1", source: "manual" });
  const names = (schema: ERDSchema) => schema.entities.map(({ name }) => name);

  it("are listed and stay", () => {
    const { schema, diff, isUnchanged } = smartMerge(current, "CREATE TABLE accounts (id BIGINT PRIMARY KEY);");
    expect(diff.leftOut.map(({ name }) => name)).toEqual(["users", "orders"]);
    expect(isUnchanged).toBe(true);
    expect(diff.stats.entitiesRemoved).toBe(0);
    expect(names(schema)).toEqual(["users", "accounts", "orders"]);
    expect(links(schema)).toHaveLength(2);
  });

  it("go with their relations if the user deletes them", () => {
    const { schema } = smartMerge(current, "CREATE TABLE accounts (id BIGINT PRIMARY KEY, note TEXT);", ["orders"]);
    expect(names(schema)).toEqual(["users", "accounts"]);
    expect(schema.entities[1].columns).toHaveLength(2);
    expect(links(schema)).toEqual([]);
  });

  it("are not listed if the DDL alters them or refers to them, or if it creates no table", () => {
    const leftOut = (ddl: string) => smartMerge(current, ddl).diff.leftOut.map(({ name }) => name);
    expect(leftOut("ALTER TABLE accounts ADD COLUMN note TEXT;")).toEqual([]);
    expect(leftOut("CREATE TABLE a (id INT); ALTER TABLE accounts ADD COLUMN note TEXT;")).toEqual(["users", "orders"]);
    expect(leftOut("CREATE TABLE a (user_id BIGINT REFERENCES users(id));")).toEqual(["accounts", "orders"]);
    expect(leftOut("CREATE TABLE a (user_id BIGINT REFERENCES users(nope));")).toEqual(["accounts", "orders"]);
    expect(leftOut("CREATE TABLE a (x INT, y INT, FOREIGN KEY (x, y) REFERENCES users(id, y));")).toEqual(["accounts", "orders"]);
  });

  it.each([
    "ALTER TABLE users OWNER TO me;",
    "ALTER TABLE users ADD CONSTRAINT c CHECK (id > 0);",
    "ALTER TABLE users RENAME COLUMN id TO uid;",
    "CREATE INDEX i ON users (id);",
    "COMMENT ON TABLE users IS 'x';",
    "COMMENT ON COLUMN app.users.id IS 'x';",
    "CREATE UNLOGGED TABLE users (id BIGINT PRIMARY KEY);",
    "CREATE FOREIGN TABLE users (id BIGINT) SERVER s OPTIONS (table_name 'users');",
    "CREATE TEMPORARY TABLE users (id BIGINT);",
    "CREATE TABLE users PARTITION OF accounts FOR VALUES FROM (1) TO (2);",
    "CREATE TABLE users LIKE accounts;",
    "CREATE TABLE users AS SELECT * FROM accounts;",
  ])("are not listed if a statement names them: %s", (statement) => {
    const { diff } = smartMerge(current, `CREATE TABLE a (id INT); ${statement}`);
    expect(diff.leftOut.map(({ name }) => name)).toEqual(["accounts", "orders"]);
  });

  it("are listed if the DDL drops them or names a schema like them", () => {
    expect(smartMerge(current, "USE users; CREATE TABLE a (id INT); DROP TABLE users;").diff.leftOut).toHaveLength(3);
  });

  it("take their own relations along when another table has the same name", () => {
    const sql = "CREATE TABLE a.items (id INT PRIMARY KEY, user_id INT REFERENCES users(id)); CREATE TABLE b.items (id INT PRIMARY KEY, user_id INT REFERENCES users(id));";
    const twins = load(`CREATE TABLE users (id INT PRIMARY KEY); ${sql}`);
    const [first, second] = twins.entities.slice(1);
    const prepared = prepareSmartMergeInput(twins, parseDDL("CREATE TABLE users (id INT PRIMARY KEY);"));
    const diff = diffSchema(twins, prepared.incoming, prepared.diffOptions);
    for (const [gone, kept] of [[first, second], [second, first]]) {
      const { schema, removedRelationIds } = applyDiff(twins, prepared.incoming, diff, { removeEntityIds: [gone.id] });
      expect(schema.relations.map(({ sourceEntityId }) => sourceEntityId)).toEqual([kept.id]);
      expect(removedRelationIds).toEqual(twins.relations.filter(({ sourceEntityId }) => sourceEntityId === gone.id).map(({ id }) => id));
    }
  });

  it("can share a name, and only the chosen one goes", () => {
    const twins = { ...current, entities: [...current.entities, ...load("CREATE TABLE users (id INT);").entities] };
    const ddl = "CREATE TABLE accounts (id BIGINT PRIMARY KEY);";
    const prepared = prepareSmartMergeInput(twins, parseDDL(ddl));
    const diff = diffSchema(twins, prepared.incoming, prepared.diffOptions);
    const [first, , second] = diff.leftOut;
    const without = (id: string) => applyDiff(twins, prepared.incoming, diff, { removeEntityIds: [id] }).schema.entities.map((entity) => entity.id);
    expect(without(first.id)).toEqual(twins.entities.map(({ id }) => id).filter((id) => id !== first.id));
    expect(without(second.id)).toEqual(twins.entities.map(({ id }) => id).filter((id) => id !== second.id));
  });
});
