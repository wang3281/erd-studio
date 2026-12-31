import { describe, it } from "vitest";
import { product, SIGNS } from "./drawings";
import { expectSteadyGrowth } from "../lib/growth";
import { draw, writeDBML, writeMermaid, writeSelects, writeSQL, type DrawnColumn, type DrawnRelation, type DrawnTable, type Schema } from "../product/export";

const EXPORTERS: Record<string, (schema: Schema) => unknown> = {
  PostgreSQL: (schema) => writeSQL(schema, "postgresql"),
  MySQL: (schema) => writeSQL(schema, "mysql"),
  DBML: writeDBML,
  Mermaid: writeMermaid,
  "the queries": (schema) => [writeSelects(schema, "postgresql"), writeSelects(schema, "mysql")],
};

const range = <T>(length: number, get: (index: number) => T): T[] => Array.from({ length }, (_, index) => get(index));
const table = (name: string, more: Partial<DrawnColumn> = {}): DrawnTable => ({
  name, comment: "A table", key: [0], columns: [{ name: "id", type: "integer", ...more }, { name: "ref", type: "integer", isUnique: true, comment: "Refers" }],
});
const relation = (from: number, to: number, more: Partial<DrawnRelation> = {}): DrawnRelation =>
  ({ from: [from, 1], to: [to, 0], cardinality: "N:1", source: "manual", ...more });
const LONG = "a_long_name_".repeat(20);

/** Diagrams that have many of one thing, up to what the app opens. */
const MANY: Record<string, { largest: number; make: (size: number) => Schema }> = {
  "tables": { largest: 2000, make: (size) => draw({ tables: range(size, (index) => table(`table_${index}`)), relations: range(size, (index) => relation(index, index >> 1)) }) },
  "tables with the same name": { largest: 2000, make: (size) => draw({ tables: range(size, () => table(LONG)), relations: range(size, (index) => relation(index, 0)) }) },
  "tables with names that a number makes different": { largest: 2000, make: (size) => draw({ tables: range(size, (index) => table(index % 2 ? "a" : `a_${index}`)), relations: [] }) },
  "columns": { largest: 500, make: (size) => draw({ tables: [{ name: "wide", key: range(size, (index) => size - index - 1), columns: range(size, (index) => ({ name: `column_${index}`, type: "text", isUnique: true, comment: "x" })) }], relations: [] }) },
  ...Object.fromEntries(product(["a", LONG], ["manual", "inferred"] as const, [undefined, "same name"]).map(([name, source, own]) => [
    `relations between two columns, ${source}, ${own ?? "without a name"}, ${name.length} characters`,
    { largest: 10_000, make: (size: number) => draw({ tables: [table(name), table(`${name}b`)], relations: range(size, () => relation(0, 1, { source, name: own })) }) },
  ])),
  "relations in a row": { largest: 10_000, make: (size) => draw({ tables: range(Math.ceil(size / 5), (index) => table(`t${index}`)), relations: range(size, (index) => relation(index % Math.ceil(size / 5), (index * 7) % Math.ceil(size / 5))) }) },
};

/** Texts that repeat one part, where a reader that tries every way to split them never ends. */
const PARTS = [...SIGNS, " ", "a", "a ", "1", "1+", "1 ", "0.", "'a',", "''", "' '", "(1", "1,", "[1]", "[]", "::text", "ARRAY[]::", "ON UPDATE ", "주", "A", "_", "a.", "\\\\'"];
const PLACES: Record<string, (text: string) => { column?: Partial<DrawnColumn>; table?: Partial<DrawnTable>; relation?: Partial<DrawnRelation> }> = {
  "name of a table": (text) => ({ table: { name: text } }),
  "comment of a table": (text) => ({ table: { comment: text } }),
  "name of a column": (text) => ({ column: { name: text } }),
  "comment of a column": (text) => ({ column: { comment: text } }),
  "type": (text) => ({ column: { type: text } }),
  "parameter of a type": (text) => ({ column: { type: `varchar(${text})` } }),
  "enum": (text) => ({ column: { type: `enum('a',${text}'b')` } }),
  "default": (text) => ({ column: { defaultValue: text } }),
  "default in quotes": (text) => ({ column: { type: "text", defaultValue: `'${text}'` } }),
  "default in parentheses": (text) => ({ column: { defaultValue: `(${text})` } }),
  "name of a relation": (text) => ({ relation: { name: text } }),
};

/** Law: every exporter takes time in proportion to the diagram, so that no diagram freezes the page. */
describe.each(Object.entries(EXPORTERS))("The time of the export grows with the diagram: %s", (_, write) => {
  it.each(Object.entries(MANY))("many %s", (what, { make, largest }) => {
    expectSteadyGrowth(what, make, write, largest);
  });

  it.each(Object.entries(PLACES))("a long %s", (place, put) => {
    for (const part of PARTS) {
      expectSteadyGrowth(`${place}: ${JSON.stringify(part)}`, (size) => {
        const own = put(part.repeat(size));
        return draw({ tables: [{ ...table("a", own.column), ...own.table }, table("b")], relations: [relation(1, 0, own.relation)] });
      }, write, 20_000);
    }
  });
});
