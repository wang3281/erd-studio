import { describe, it } from "vitest";
import { portable, startMySQL, startPostgres } from "../lib/judges";
import { expectAtLeast, expectOnlyKnown } from "../lib/known";
import { describeSchema, readSQL } from "../product/sql";
import { frame, NAMES, readCatalogue } from "./catalogue";
import { listBelow, without } from "./reading";
import { readTokens } from "./tokens";

const url = process.env.GUARDS_MYSQL_URL;
const unquote = (name: string) => name.replace(/^["`]|["`]$/g, "");

const listLines = (sql: string) => readSQL(sql).messages.map(({ line }) => line);

/** Law: a statement about a table or column that does not exist cannot do what it says, so the import says so, beside that statement. */
describe("a name that does not exist", { timeout: 600_000 }, () => {
  for (const dialect of ["postgresql", "mysql"] as const) {
    it.skipIf(dialect === "mysql" && !url && !process.env.CI)(`gets a message in every place of ${dialect}`, async () => {
      let places = 0;
      const silent = readCatalogue(dialect).filter(({ section }) => section === "element" || section === "statement").flatMap(({ section, title, before, own, lines: [first, last] }) => {
        const tokens = readTokens(before + own, dialect);
        const usual = listLines(before + own);
        // A diagram does not hold the names in a check or an index.
        const [with_, without_] = [own, section === "element" ? frame(dialect, section, "check (1 = 1)").own : ""].map((text) => describeSchema(readSQL(before + text).schema).map(portable));
        const held = new Set([...without(with_, without_), ...without(without_, with_)].join(" ").toLowerCase().match(/\w+/g));
        return tokens.flatMap(({ kind, text, line }, at) => {
          if (line < first || line > last || (kind !== "word" && kind !== "name") || !NAMES.test(unquote(text)) || !held.has(unquote(text).toLowerCase())) return [];
          places++;
          const sql = tokens.map((token, index) => token.gap + (index === at ? "nowhere" : token.text)).join("");
          const lines = without(listLines(sql), usual);
          if (lines.some((own) => own >= first && own <= last) || (lines.length === 0 && readSQL(sql).notes.length > 0)) return [];
          return [{ section, title, sql, name: unquote(text), place: lines.length > 0 ? " (a message beside another statement)" : "" }];
        });
      });
      expectAtLeast(150, "names", places);

      // A name that is new does not have to exist before.
      const database = await (dialect === "mysql" ? startMySQL(url!) : startPostgres());
      const found: [string, string][] = [];
      for (const { section, title, sql, name, place } of silent) {
        const isRefused = await database.describe(sql).then(() => false, () => true);
        if (isRefused) found.push([section === "element" ? "a line of CREATE TABLE" : "another statement", `${title.replace(/\s*\n\s*/g, " ")} > ${name}${place}`]);
      }
      await database.stop();
      await expectOnlyKnown(`missing-${dialect}`, listBelow(found));
    });
  }
});
