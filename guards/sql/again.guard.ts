import { describe, it } from "vitest";
import { compare, type Fact } from "../lib/judges";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { describeSchema, exportSQL, readSQL, type Schema } from "../product/sql";
import { readCatalogue } from "./catalogue";
import { foldOrder, report } from "./reading";
import { TEXTS } from "./texts";

/** An export writes the names of the types that its database has, and a diagram guesses again. */
const readFacts = (schema: Schema): Fact[] => describeSchema(schema).filter(({ fact }) => !fact.startsWith("guess")).map(({ fact }) => ({ fact, detail: "" }));

const DIALECTS = ["postgresql", "mysql"] as const;

/** Law: what the app writes, it reads as the same diagram, and it finds nothing to complain about. */
describe("the app reads its own export", () => {
  for (const dialect of DIALECTS) {
    it(`of the catalogue for ${dialect}`, async () => {
      const cases = readCatalogue(dialect);
      expectAtLeast(400, "scripts", cases.length);
      await expectOnlyKnown(`again-${dialect}`, cases.flatMap(({ title, sql }) => {
        const { schema } = readSQL(sql);
        const again = readSQL(exportSQL(schema, dialect));
        const [before, after] = [schema, again.schema].map((one) => readFacts(one).map(toOneLine).map(({ fact, detail }) => ({
          // Names in MySQL keep their capitals without quotes, those in PostgreSQL do not.
          fact: dialect === "mysql" ? fact.toLowerCase() : fact, detail,
        })));
        return report(title, [...foldOrder(compare(before, after)), ...(again.messages.length > 0 ? ["a message about the export"] : [])]);
      }));
    });

    it(`with every text as a comment for ${dialect}`, async () => {
      const { schema } = readSQL("create table t (id integer primary key, b integer);");
      const wrong = TEXTS.filter((text) => {
        const commented = { ...schema, entities: schema.entities.map((table) => ({ ...table, comment: text, columns: table.columns.map((column) => ({ ...column, comment: text })) })) };
        const twice = readSQL(exportSQL(readSQL(exportSQL(commented, dialect)).schema, dialect));
        return compare(readFacts(commented).map(toOneLine), readFacts(twice.schema).map(toOneLine)).length > 0;
      });
      await expectOnlyKnown(`again-comments-${dialect}`, wrong.map((text) => JSON.stringify(text.slice(0, 60))));
    });
  }
});

/** The app keeps a comment on one line, without blanks at its ends. */
const toOneLine = ({ fact }: Fact): Fact => {
  const [head, ...text] = fact.split(" -- ");
  const comment = text.join(" -- ").replace(/\s+/g, " ").trim();
  return { fact: comment ? `${head} -- ${comment}` : head, detail: "" };
};
