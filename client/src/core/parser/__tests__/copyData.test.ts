import { describe, expect, it } from "vitest";
import { blankCopyData } from "../copyData";
import { parseDDL } from "../index";

const COPY = "COPY t FROM stdin;\n1\tit's image/*\n\n2\t\\N\n\\.";
const TABLE = "CREATE TABLE t (id int PRIMARY KEY);";
const KEY = "ALTER TABLE t ADD FOREIGN KEY (id) REFERENCES t (id);";
const WARNING = "DROP TABLE x;";
const ERROR = "CREATE TABLE ;";

describe("the rows of a dump", () => {
  it("become as many spaces, and the line breaks stay", () => {
    const rows = "1\tit's image/*\r\n\r\n주문\t😀\n\n x\ry\n";
    const blanks = rows.replace(/[^\r\n]/g, " ");
    const dump = (block: string) => `${TABLE}\nCOPY t (id) FROM stdin;\n${block}\n${KEY}`;
    expect(blankCopyData(dump(`${rows}\\.  `) + dump(`${rows}\\.`))).toBe(dump(`${blanks}    `) + dump(`${blanks}  `));
  });

  it.each([
    ["right before and after a block", [TABLE, ERROR, WARNING, KEY, COPY, KEY, WARNING, ERROR]],
    ["around two blocks in a row", [WARNING, COPY, COPY, KEY, COPY, ERROR, TABLE, KEY]],
    ["after an empty block", [TABLE, "COPY t FROM stdin;\n\\.", ERROR, WARNING, KEY]],
    ["after options", ["COPY t (id) FROM stdin WITH (FORMAT csv, NULL '\\N');\n1\n\\.  ", ERROR, WARNING, TABLE, KEY]],
    ["before a block without an end", [TABLE, COPY, KEY, ERROR, WARNING, "COPY t FROM stdin;\n1\n2"]],
    ["before a block at the end", [TABLE, COPY, KEY, ERROR, WARNING, COPY]],
  ])("leave the line numbers right %s", (_, statements) => {
    for (const lineBreak of ["\n", "\r\n"]) {
      const ddl = statements.join("\n").replaceAll("\n", lineBreak);
      const { errors, warnings, foreignKeys } = parseDDL(ddl);
      const textOf = ({ line }: { line: number }) => ddl.split(lineBreak)[line - 1];
      expect(errors.map(textOf)).toEqual(statements.filter((statement) => statement === ERROR));
      expect(warnings.map(textOf)).toEqual(statements.filter((statement) => statement === WARNING));
      expect(foreignKeys.map(textOf)).toEqual(statements.filter((statement) => statement === KEY));
    }
  });
});
