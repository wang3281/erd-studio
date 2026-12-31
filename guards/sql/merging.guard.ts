import { describe, it } from "vitest";
import { compare, type Fact } from "../lib/judges";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { describeSchema, importSQL, mergeSQL, type Schema } from "../product/sql";
import { frame, readCatalogue } from "./catalogue";
import { makeMistakes } from "./mistakes";
import { FRAME, readPairs } from "./others";
import { foldOrder, listBelow, report } from "./reading";
import { readTokens } from "./tokens";

/** A merge keeps the guesses of the diagram, so only what the scripts say is compared. */
const read = (schema: Schema): Fact[] => describeSchema(schema).filter(({ fact }) => !fact.startsWith("guess"));

describe("Smart Merge of a script", () => {
  for (const dialect of ["postgresql", "mysql"] as const) {
    const cases = readCatalogue(dialect).filter(({ section }) => section === "statement");

    /** Law: a script in two parts, the second merged into the diagram of the first, gives the same as in one part. */
    it(`in two parts for ${dialect}`, async () => {
      expectAtLeast(100, "statements", cases.length);
      await expectOnlyKnown(`merging-parts-${dialect}`, cases.flatMap(({ title, before, own }) => {
        const whole = importSQL(before + own);
        const { schema, messages, notes } = mergeSQL(importSQL(before).schema, own);
        const differences = foldOrder(compare(read(whole.schema), read(schema)));
        return report(title, differences.length > 0 && messages.length + notes.length === 0 ? ["not a word about this:", ...differences] : differences);
      }));
    });

    /** Law: a table that the script names in any statement is not offered for deletion. */
    it(`that names a table for ${dialect}`, async () => {
      const found = cases.filter(({ title }) => !/^(?:drop|rename) table/.test(title)).flatMap(({ title, before, own }) => {
        const words = new Set(readTokens(own, dialect).filter(({ kind }) => kind === "word" || kind === "name").map(({ text }) => text.replace(/["`]/g, "")));
        const { leftOut } = mergeSQL(importSQL(before).schema, `create table fresh (id integer);\n${own}`);
        const wrong = leftOut.filter((name) => words.has(name));
        return wrong.length > 0 ? [`${title}: ${wrong.join(", ")}`] : [];
      });
      await expectOnlyKnown(`merging-names-${dialect}`, found);
    });
  }

  /** Law: a foreign key that the script has, but nobody can read, is not one that it lacks. */
  it("keeps a foreign key that is written with a mistake", async () => {
    const readKeys = (schema: Schema) => read(schema).map(({ fact }) => fact).filter((fact) => fact.startsWith("foreign key "));
    for (const dialect of ["postgresql", "mysql"] as const) {
      const keys = readCatalogue(dialect).filter(({ section, title }) => section === "element" && /\breferences\b/i.test(title));
      expectAtLeast(10, "foreign keys", keys.length);
      const count = (sql: string) => sql.match(/\breferences\b/gi)?.length;
      const found = keys.flatMap((key) => [key, frame(dialect, "statement", `alter table t add ${key.title}`)]).flatMap((entry) => {
        const { schema } = importSQL(entry.sql);
        // Before the key itself, a mistake can turn the line into one about something else.
        return makeMistakes(entry, dialect, entry.section === "statement" ? 5 : 1).flatMap(({ what, title, sql }): [string, string][] => {
          const isLost = readKeys(mergeSQL(schema, sql).schema).length < readKeys(schema).length;
          return isLost && count(sql) === count(entry.sql) ? [[what, title]] : [];
        });
      });
      await expectOnlyKnown(`merging-mistakes-${dialect}`, listBelow(found));
    }
  });

  /** Law: a script takes nothing away from a diagram that holds just what the script means, also where it cannot be read. */
  it("into a diagram that has it all", async () => {
    const pairs = readPairs();
    expectAtLeast(100, "scripts", pairs.length);
    await expectOnlyKnown("merging-again", pairs.flatMap(({ script, meaning, end }) => {
      const put = (text: string, by: string) => [...FRAME, text].join(by) + by;
      const diagram = importSQL(put(meaning, ";\n")).schema;
      const lost = compare(read(diagram), read(mergeSQL(diagram, put(script, end)).schema), ({ fact }) => fact);
      return report(script, foldOrder(lost).filter((line) => /^- (?:table|foreign key|primary key|unique)/.test(line)));
    }));
  });
});
