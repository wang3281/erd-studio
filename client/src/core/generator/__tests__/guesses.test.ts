import { describe, expect, it } from "vitest";
import { createColumn, createEntity, createRelation, createSchema } from "../../model/factory";
import type { ERDSchema, Relation } from "../../model/types";
import { parseDDL } from "../../parser";
import { generateDBML } from "../dbml";
import { generateDDL, type SQLDialect } from "../ddl";
import { generateMermaid } from "../mermaid";

const SQL_NOTE = "-- Inferred FK (based on matching column name) left out: ";

const OUTPUTS = [
  {
    format: "PostgreSQL",
    generate: (schema: ERDSchema) => generateDDL(schema, { dialect: "postgresql" }),
    note: SQL_NOTE,
    guesses: [`order_items."user id" and Users."user id"`, `"order items"."user id" and Users."user id"`],
  },
  {
    format: "MySQL",
    generate: (schema: ERDSchema) => generateDDL(schema, { dialect: "mysql" }),
    note: SQL_NOTE,
    guesses: ["order_items.`user id` and Users.`user id`", "`order items`.`user id` and Users.`user id`"],
  },
  {
    format: "DBML",
    generate: generateDBML,
    note: "// Inferred ref (based on matching column name) left out: ",
    guesses: [`order_items."user id" and Users."user id"`, `"order items"."user id" and Users."user id"`],
  },
  {
    format: "Mermaid",
    generate: generateMermaid,
    note: "%% Inferred relation (based on matching column name) left out: ",
    guesses: ["order_items.user_id and Users.user_id", "order_items_2.user_id and Users.user_id"],
  },
];

const isGuess = ({ source, cardinality, onDelete, onUpdate }: Relation) =>
  source === "inferred" && cardinality === "N:1" && !onDelete && !onUpdate;

function createRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648;
  };
}

/** A few tables, with relations that often share their columns or their names, or miss an end. */
function createRandomSchema(random: () => number): ERDSchema {
  const pick = <T>(...items: T[]) => items[Math.floor(random() * items.length)];
  const repeat = <T>(count: number, create: (index: number) => T) => Array.from({ length: count }, (_, i) => create(i));
  const entities = repeat(pick(2, 3), (i) => createEntity({
    name: `t${i}`,
    columns: repeat(pick(1, 2, 3), (j) => createColumn({
      name: `c${j}`,
      type: pick("INT", "BIGINT UNSIGNED", "SERIAL", "TINYINT(1)", "TEXT", "VARCHAR(20)", "UUID"),
      nullable: pick(true, false),
      isPrimaryKey: pick(true, false),
      isForeignKey: pick(true, false),
      isUnique: pick(true, false),
      isAutoIncrement: pick(true, false),
    })),
  }));
  const relations = repeat(pick(0, 3, 6, 9), () => {
    const [source, target] = [pick(...entities), pick(...entities)];
    return createRelation({
      sourceEntityId: source.id,
      sourceColumnId: pick(...source.columns.map(({ id }) => id), "gone"),
      targetEntityId: target.id,
      targetColumnId: pick(...target.columns.map(({ id }) => id), "gone"),
      cardinality: pick("N:1", "N:1", "N:1", "1:N", "1:1", "N:M"),
      source: pick("inferred", "inferred", "inferred", "ddl", "manual", "ai"),
      name: pick(undefined, "fk_t0_c0", "fk_t1_c0"),
      onDelete: pick(undefined, undefined, undefined, "SET NULL"),
      onUpdate: pick(undefined, undefined, undefined, "CASCADE"),
    });
  });
  return { ...createSchema({ name: "random" }), entities, relations };
}

describe.each(OUTPUTS)("guessed relations in $format", ({ generate, note, guesses }) => {
  it("become one comment each after everything else, unless their columns have another relation", () => {
    const { schema } = parseDDL(`
      CREATE TABLE Users ("user id" int PRIMARY KEY);
      CREATE TABLE order_items (id int PRIMARY KEY, "user id" bigint);
      CREATE TABLE "order items" (id int PRIMARY KEY, "user id" bigint);
      CREATE TABLE logs (id int PRIMARY KEY, "user id" int REFERENCES Users ("user id"));
      CREATE TABLE carts (id int PRIMARY KEY, "user id" int);
      CREATE TABLE visits (id int PRIMARY KEY, "user id" int);
      COMMENT ON TABLE visits IS 'Page views';
    `);
    const [declared, first, second, cart, visit] = schema.relations;
    const drawn = createRelation({ ...cart, source: "manual" });
    const suggested = createRelation({
      sourceEntityId: visit.targetEntityId, sourceColumnId: visit.targetColumnId,
      targetEntityId: visit.sourceEntityId, targetColumnId: visit.sourceColumnId,
      cardinality: "1:N", source: "ai",
    });
    // The first one has the name that the declared relation gets.
    const named = { ...first, name: "fk_logs_user id" };
    const withoutColumn = { ...first, id: "x", sourceColumnId: "gone" };
    const mixed = { ...schema, relations: [named, drawn, cart, declared, withoutColumn, visit, suggested, second] };
    const before = structuredClone(mixed);

    const output = generate(mixed);
    expect(output).toBe(generate({ ...schema, relations: [drawn, declared, suggested] }) + guesses.map((guess) => `${note}${guess}\n`).join(""));
    expect(generate(mixed)).toBe(output);
    expect(mixed).toEqual(before);
  });

  it("change nothing else in the export of any schema", () => {
    const random = createRandom(1);
    for (let i = 0; i < 200; i++) {
      const schema = createRandomSchema(random);
      const nameOf = (entityId: string, columnId: string) => {
        const entity = schema.entities.find(({ id }) => id === entityId)!;
        const column = entity.columns.find(({ id }) => id === columnId);
        return column && `${entity.name}.${column.name}`;
      };
      const getPair = (relation: Relation) =>
        [`${relation.sourceEntityId} ${relation.sourceColumnId}`, `${relation.targetEntityId} ${relation.targetColumnId}`].sort().join();
      const confirmed = schema.relations.filter((relation) => !isGuess(relation));
      const settled = new Set(confirmed.map(getPair));
      const comments = schema.relations.filter((relation) => isGuess(relation) && !settled.has(getPair(relation))).map((guess) => {
        const [child, parent] = [nameOf(guess.sourceEntityId, guess.sourceColumnId), nameOf(guess.targetEntityId, guess.targetColumnId)];
        return child && parent ? `${note}${child} and ${parent}\n` : "";
      });
      expect(generate(schema)).toBe(generate({ ...schema, relations: confirmed }) + comments.join(""));
    }
  });
});

describe("a guessed relation that somebody has edited", () => {
  const convert = (childType: string, dialect: SQLDialect, changes: Partial<Relation>) => {
    const { schema } = parseDDL(`CREATE TABLE users (user_id INT PRIMARY KEY);
      CREATE TABLE events (id INT PRIMARY KEY, user_id ${childType});`);
    const [guess] = schema.relations;
    const generate = (relation: Relation) => generateDDL({ ...schema, relations: [relation] }, { dialect });
    return { edited: generate({ ...guess, ...changes }), untouched: generate(guess) };
  };

  it.each(["TEXT", "VARCHAR(20)", "UUID"])("stays a comment if no foreign key can join %s and INT", (childType) => {
    for (const dialect of ["postgresql", "mysql"] as const) {
      for (const changes of [{ onDelete: "CASCADE" }, { cardinality: "1:1" }] satisfies Partial<Relation>[]) {
        const { edited, untouched } = convert(childType, dialect, changes);
        expect(untouched).toContain(`\n${SQL_NOTE}events.user_id and users.user_id\n`);
        expect(edited).toBe(untouched.replace(" left out: ", " left out, the types differ: "));
      }
    }
  });

  it("becomes a foreign key between types that fit", () => {
    const foreignKey = "ALTER TABLE events ADD CONSTRAINT fk_events_user_id FOREIGN KEY (user_id) REFERENCES users (user_id) ON DELETE CASCADE;";
    expect(convert("BIGINT", "postgresql", { onDelete: "CASCADE" }).edited).toContain(foreignKey);
    expect(convert("INT", "mysql", { onDelete: "CASCADE" }).edited).toContain(foreignKey);
  });

  it("is a relation in every format", () => {
    const { schema } = parseDDL("CREATE TABLE users (user_id INT PRIMARY KEY); CREATE TABLE orders (id INT PRIMARY KEY, user_id INT);");
    const edit = (changes: Partial<Relation>) => ({ ...schema, relations: [{ ...schema.relations[0], ...changes }] });

    const cascading = edit({ onDelete: "CASCADE" });
    expect(generateDBML(cascading).match(/^(?:Ref|\/\/).*/gm)).toEqual(["Ref: orders.user_id > users.user_id [delete: cascade]"]);
    expect(generateMermaid(cascading).match(/^.*(?:--|%%).*/gm)).toEqual(['  orders }o--|| users : "user_id"']);
    for (const dialect of ["postgresql", "mysql"] as const) {
      expect(generateDDL(edit({ cardinality: "N:M" }), { dialect }).match(/^(?:--|ALTER).*/gm)).toEqual([
        "-- N:M between orders.user_id and users.user_id: no foreign key, this needs a join table",
      ]);
    }
  });
});

describe("guessed relations between tables with hostile names", () => {
  const texts = ["\n", "\r", "\u0085", "\u2028", "\u2029", "*/", "--", ";", "'", '"', "`", "\\", "%%{"];
  const users = createEntity({ name: "users", columns: [createColumn({ name: "id", type: "INT", isPrimaryKey: true })] });
  const orders = createEntity({ name: "orders", columns: [createColumn({ name: "user_id", type: "INT" })] });
  const hostile = texts.map((text) => {
    const name = `a${text}; ALTER TABLE orders ADD FOREIGN KEY (user_id) REFERENCES users (id);`;
    return createEntity({ name, columns: [createColumn({ name, type: "INT" })] });
  });
  const schema = {
    ...createSchema({ name: "hostile" }),
    entities: [users, orders, ...hostile],
    relations: hostile.map((child, i) => {
      const parent = hostile.at(i - 1)!;
      return createRelation({
        sourceEntityId: child.id, sourceColumnId: child.columns[0].id,
        targetEntityId: parent.id, targetColumnId: parent.columns[0].id,
        cardinality: "N:1", source: "inferred",
      });
    }),
  };

  it.each(OUTPUTS)("take one line each in $format", ({ generate, note }) => {
    const rest = generate({ ...schema, relations: [] });
    const output = generate(schema);
    expect(output.slice(0, rest.length)).toBe(rest);
    const lines = output.slice(rest.length).split(/[\n\r\u0085\u2028\u2029]/);
    expect(lines.map((line) => line.slice(0, note.length))).toEqual([...texts.map(() => note), ""]);
  });

  it.each(["postgresql", "mysql"] as const)("declare no foreign key when the SQL is read again (%s)", (dialect) => {
    const { relations } = parseDDL(generateDDL(schema, { dialect })).schema;
    expect(relations.filter(({ source }) => source === "ddl")).toEqual([]);
  });
});
