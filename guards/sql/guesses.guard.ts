import { describe, expect, it } from "vitest";
import { startPostgres } from "../lib/judges";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { describeSchema, readSQL } from "../product/sql";
import { readCatalogue } from "./catalogue";

/** Every part that a table can have in the lines about members: its own key, a key it shares, a column with or without a declared key. */
const TABLES: Record<string, string> = {
  members: "create table members (member_id integer primary key, name text);",
  member_profile: "create table member_profile (member_id integer primary key, bio text);",
  orders: "create table orders (order_id integer primary key, member_id integer);",
  visits: "create table visits (visit_id integer primary key, member_id integer);",
  roles: "create table roles (member_id integer, role_name text, primary key (member_id, role_name));",
  friends: "create table friends (id integer primary key, member_id integer, other_id integer);",
};
const KEYS: Record<string, string> = {
  member_profile: "alter table member_profile add foreign key (member_id) references members (member_id);",
  orders: "alter table orders add foreign key (member_id) references members (member_id);",
  roles: "alter table roles add foreign key (member_id) references members (member_id);",
  friends: "alter table friends add foreign key (other_id) references members (member_id);",
};

const orders = (names: string[]): string[][] => (names.length < 2 ? [names] : names.flatMap((name) => orders(names.filter((other) => other !== name)).map((rest) => [name, ...rest])));
const readLinks = (sql: string) => describeSchema(readSQL(sql).schema).map(({ fact }) => fact).filter((fact) => /^(?:guess|foreign key)/.test(fact));
/** Guesses for a column that a foreign key speaks about already. */
const findNeedless = (links: string[]) => links.filter((link) => link.startsWith("guess ") && links.some((other) => other.startsWith(link.replace(/^guess (.*\)) to .*$/, "foreign key $1 to "))));

describe("the lines that the import guesses", () => {
  /** Law: where a table stands in the file says nothing about what its columns mean. */
  it("are the same in every order of the tables", async () => {
    const found = [{}, ...Object.keys(KEYS).map((name) => ({ [name]: KEYS[name] })), KEYS].flatMap((keys: Record<string, string>) => {
      const results = new Map<string, string[]>();
      for (const names of orders(Object.keys(TABLES))) {
        const script = [...names.map((name) => TABLES[name]), ...Object.values(keys)].join("\n");
        const links = readLinks(script).filter((link) => link.startsWith("guess")).join("; ");
        results.set(links, [...(results.get(links) ?? []), names.join()]);
      }
      expectAtLeast(720, "orders", [...results.values()].flat().length);
      const title = `declared: ${Object.keys(keys).join(", ") || "nothing"}`;
      return results.size > 1 ? [[title, ...[...results.keys()].map((links) => `    ${links}`).sort()].join("\n")] : [];
    });
    await expectOnlyKnown("guesses-order", found);
  });

  /** Law: a column with a declared foreign key needs no guess. */
  it("are not about a column with a declared key", async () => {
    const pairs = Object.keys(TABLES).flatMap((one) => Object.keys(TABLES).filter((other) => other !== one).map((other) => [one, other]));
    const found = pairs.flatMap((start) => Object.entries(KEYS).flatMap(([name, key]) => {
      const rest = Object.keys(TABLES).filter((other) => !start.includes(other));
      return findNeedless(readLinks([...start, ...rest].map((table) => TABLES[table]).join("\n") + key)).map((link) => `${name}: ${link}`);
    }));
    for (const dialect of ["postgresql", "mysql"] as const) {
      found.push(...readCatalogue(dialect).flatMap(({ title, sql }) => findNeedless(readLinks(sql)).map((link) => `${title}: ${link}`)));
    }
    await expectOnlyKnown("guesses-declared", [[...new Set(found)].sort().join("\n")]);
  });

  /** Law: a guess is a foreign key that somebody forgot to declare, so a database would accept it. */
  it("could be foreign keys", async () => {
    const members = (type: string) => `create table members (member_id ${type} primary key);\n`;
    const orders = (type: string, index: number) => `create table orders_${index} (order_id integer primary key, member_id ${type});\n`;
    const database = await startPostgres();
    const found: string[] = [];
    let guesses = 0;
    for (const type of TYPES) {
      const keys = await database.describeMany(members(type), TYPES.map((other, index) => `${orders(other, index)}alter table orders_${index} add foreign key (member_id) references members (member_id);`));
      const guessed = TYPES.map((other, index) => readLinks(members(type) + orders(other, index)).length > 0);
      guesses += guessed.filter(Boolean).length;
      const wrong = TYPES.filter((_, index) => guessed[index] && keys[index].refusal);
      if (wrong.length > 0) found.push(`${type}: ${wrong.join(", ")}`);
    }
    await database.stop();
    expectAtLeast(TYPES.length, "guesses", guesses);
    await expectOnlyKnown("guesses-types", found);
  });

  /** Law: a general word does not say which table a column belongs to. */
  it("are not about general words", async () => {
    const wrong = GENERAL_WORDS.filter((word) => {
      return readLinks(`create table settings (\`${word}\` varchar(20) primary key, note text); create table items (id integer primary key, \`${word}\` varchar(20));`).length > 0;
    });
    expect(wrong).not.toContain("id");
    await expectOnlyKnown("guesses-general-words", [wrong.join(" ")]);
  });
});

/** One type of every kind that a key can have. */
const TYPES = ["smallint", "integer", "bigint", "numeric(10,0)", "real", "varchar(20)", "char(8)", "text", "uuid", "date", "timestamp", "timestamptz", "boolean", "bytea", "inet", "integer[]"];

/** What a column is called whatever its table is about. */
const GENERAL_WORDS = [
  "id", "uuid", "key", "index", "no", "number", "code", "name", "title", "label", "type", "kind", "category", "status", "state", "value", "text", "description",
  "date", "day", "month", "year", "time", "created_at", "updated_at", "version", "position", "level", "order", "sequence", "path", "url", "email", "slug", "hash", "token", "language", "count", "data",
];
