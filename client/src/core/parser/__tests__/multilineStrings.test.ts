import { describe, expect, it } from "vitest";
import { parseDDL } from "../index";
import { tokenize } from "../tokenizer";

/** Reads a table `t` with a table `after` behind it, which a string that swallows too much would take along. */
function read(sql: string) {
  const { schema, errors } = parseDDL(`${sql}\nCREATE TABLE after (id INT);`);
  expect(errors).toEqual([]);
  expect(schema.entities.map(({ name }) => name)).toEqual(["t", "after"]);
  const [{ comment, columns }] = schema.entities;
  return { comment, column: columns.at(-1)! };
}

describe("a string with a line break", () => {
  it("is read in the comments of PostgreSQL", () => {
    const { comment, column } = read(`CREATE TABLE t (status INT);
      COMMENT ON TABLE t IS 'Orders.
It''s one row per order; CREATE TABLE fake (id INT);

-- not a comment';
      COMMENT ON COLUMN t.status IS '1: new\r\n2: paid';`);
    expect(comment).toBe("Orders.\nIt's one row per order; CREATE TABLE fake (id INT);\n\n-- not a comment");
    expect(column.comment).toBe("1: new\r\n2: paid");
  });

  it("is read in the comments of MySQL, also with escaped quotes and backslashes", () => {
    const { comment, column } = read(
      "CREATE TABLE t (`id` INT, `status` INT COMMENT '1: it\\'s new\n2: ''paid'', C:\\\\\n') ENGINE=InnoDB COMMENT='it\\'s\nhere';",
    );
    expect(comment).toBe("it's\nhere");
    expect(column.comment).toBe("1: it's new\n2: 'paid', C:\\\n");
  });

  it("is read in a default, a check and an E'' string", () => {
    expect(read("CREATE TABLE t (note TEXT DEFAULT 'a\nb' NOT NULL);").column).toMatchObject({ defaultValue: "'a\nb'", nullable: false });
    expect(read("CREATE TABLE t (id INT, CHECK (note <> 'a\n), b INT'), note TEXT);").column.name).toBe("note");
    expect(read("CREATE TABLE t (note TEXT DEFAULT E'it\\'s\nhere');").column.defaultValue).toContain("s\nhere'");
  });

  it("is skipped in the rows of a dump", () => {
    const { column } = read(`CREATE TABLE t (id INT, note TEXT);
      INSERT INTO t VALUES (1, 'first line
CREATE TABLE fake (id INT);
it''s the last line'), (2, 'a\\nb');`);
    expect(column.name).toBe("note");
  });
});

describe("a string whose closing quote is missing", () => {
  it.each([
    ["CREATE TABLE t (a TEXT DEFAULT 'oops, b INT);\nCREATE TABLE after (c TEXT DEFAULT 'x', d INT);", "'oops, b INT);"],
    ["CREATE TABLE t (a TEXT COMMENT 'it\\'s, b INT);\nCREATE TABLE after (c TEXT COMMENT 'it\\'s');", "'it\\'s, b INT);"],
  ])("takes only its own line along: %s", (sql, lost) => {
    const { schema, errors } = parseDDL(sql);
    expect(tokenize(sql).filter(({ unterminated }) => unterminated).map(({ value }) => value)).toEqual([lost]);
    expect(errors.map(({ message }) => message)).toEqual(["Unterminated string literal"]);
    expect(schema.entities.map(({ name }) => name)).toContain("after");
  });

  it("does not take longer than the length of the text", () => {
    const start = performance.now();
    for (const line of ["'a\nb", "'\\'a\n", "'a\\\nb'c", "\\\\\n'a", "'E'\n", "COMMENT 'x\n\\'y", "a TEXT DEFAULT 'x\\'\n,"]) {
      expect(tokenize(line.repeat(100_000 / line.length)).length).toBeGreaterThan(0);
    }
    expect(performance.now() - start).toBeLessThan(2_000);
  });
});
