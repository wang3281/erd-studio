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

  it.each(["Dear users,\n1, 2,", "states:\nactive =", "sizes\n(", "what it\nis ", "by\ndefault"])("can end like the text before a string: %j", (text) => {
    expect(read(`CREATE TABLE t (a TEXT CHECK (a <> '${text}'), b TEXT DEFAULT '${text}');`).column.defaultValue).toBe(`'${text}'`);
    expect(read(`CREATE TABLE t (id INT);\nCOMMENT ON TABLE t IS '${text}';`).comment).toBe(text);
    expect(read(`CREATE TABLE t (id INT);\nINSERT INTO t VALUES ('${text}'), ('${text}', NULL);`).column.name).toBe("id");
  });

  it.each([
    ["a TEXT DEFAULT 'Dear user,\nthank you,'::text NOT NULL", "'Dear user,\nthank you,'::text"],
    ["a TEXT DEFAULT 'Dear user,\nthank you,' COMMENT '#x'", "'Dear user,\nthank you,'"],
    ["a TEXT[] DEFAULT ARRAY['x\ny,']", "ARRAY['x\ny,']"],
    ["a TEXT DEFAULT 'x\ny,' || '/img/a.png'", "'x\ny,'||'/img/a.png'"],
    ["a TEXT DEFAULT 'x\ny,' -- it's ours\n", "'x\ny,'"],
  ])("can end like that also if something else follows on its line: %j", (definition, defaultValue) => {
    expect(read(`CREATE TABLE t (id INT, ${definition});`).column).toMatchObject({ name: "a", defaultValue });
    expect(read("CREATE TABLE t (id INT);\nINSERT INTO t VALUES ('<p>a\n</p>', '<p>b\n</p>'), ('Hello,\nsee you,', '/img/a.png');").column.name).toBe("id");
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

  // A later string can start with a character that also may follow a string.
  it.each(["'#ffffff'", "'/img/a.png'", "','", "' '", "'- x'", "'%Y'"])("does not end at the start of a later string: %s", (later) => {
    const { schema, errors } = parseDDL(
      `CREATE TABLE t (\n  a TEXT DEFAULT 'oops,\n  b INT\n);\nCREATE TABLE u (id INT);\nCREATE TABLE after (\n  c TEXT CHECK (c IN (${later}, 'x')),\n  d TEXT DEFAULT ${later},\n  e INT\n);`,
    );
    expect(errors.map(({ line, message }) => [line, message])).toEqual([[2, "Unterminated string literal"]]);
    expect(schema.entities.map(({ name }) => name)).toEqual(["t", "u", "after"]);
    expect(schema.entities[2].columns.map(({ name }) => name)).toEqual(["c", "d", "e"]);
  });

  it.each(["c <> ', '", "c <> ', ' -- it's\n", "c || ', '", "c BETWEEN ', ' AND 'x'", "c > 1 OR ', ' < c", "CASE WHEN c THEN ', ' END", "CASE c WHEN ', ' THEN 1 ELSE 'x' END", "c LIKE d ESCAPE ', '"])(
    "does not end at the start of a later string in %s", (check) => {
      const { schema, errors } = parseDDL(`CREATE TABLE t (a TEXT DEFAULT 'oops,\n b INT);\nCREATE TABLE u (id INT);\nCREATE TABLE after (c TEXT CHECK (${check}));`);
      expect(errors.map(({ line }) => line)).toEqual([1]);
      expect(schema.entities.map(({ name }) => name)).toEqual(["t", "u", "after"]);
    });

  it("is reported for two of them, and for apostrophes in a text that is no comment", () => {
    const lines = (sql: string) => parseDDL(sql).errors.map(({ line }) => line);
    expect(lines("CREATE TABLE a (s TEXT DEFAULT 'x,\n b INT);\nCREATE TABLE c (id INT);\nCREATE TABLE d (s TEXT DEFAULT '#fff,\n z INT);")).toEqual([1, 4]);
    expect(lines("PROMPT Creating the users' table\nCREATE TABLE a (id INT);\nPROMPT Creating the orders' table\nCREATE TABLE b (id INT);")).toEqual([1, 3]);
  });

  it("is not reported for an escaped quote in a file that names no database", () => {
    const { schema, errors } = parseDDL(`CREATE TABLE books (id INT);
INSERT INTO books VALUES (1, 'Users\\' guide');
CREATE TABLE authors (
  id INT PRIMARY KEY,
  field_0 VARCHAR(100) NOT NULL,
  field_1 VARCHAR(100) NOT NULL,
  field_2 VARCHAR(100) NOT NULL
);`);
    expect(errors).toEqual([]);
    expect(schema.entities.map(({ columns }) => columns.length)).toEqual([1, 4]);
  });

  // Without backslashes as escapes, '\'' would go on to the next quote.
  it.each([
    "SELECT '\\'';\nSELECT ';';\nCREATE TABLE t (id INT);",
    "UPDATE t SET name = 'users\\'' WHERE id = 1;\nSELECT GROUP_CONCAT(email SEPARATOR ';') FROM users;\nCREATE TABLE t (id INT);",
    "ALTER TABLE x ADD q CHAR(1) DEFAULT '\\'';\nCREATE TABLE t (id INT, a TEXT CHECK (a <> ';'));",
    "SELECT '\\'';\nCREATE TABLE t (id INT, a TEXT CHECK (a > ';'));",
    "INSERT INTO x SELECT ':', '\\'' FROM y;\nCREATE TABLE t (id INT, a TEXT CHECK (a BETWEEN '#' AND '; '), b TEXT CHECK (b IN (':', '\\'\\\\')));",
  ])("is not seen where each string is on one line: %s", (sql) => {
    const { schema, errors } = parseDDL(sql);
    expect(errors).toEqual([]);
    expect(schema.entities.map(({ name }) => name)).toEqual(["t"]);
  });

  it("can be followed by a long string or many values", () => {
    const start = "INSERT INTO m VALUES (1, 'Hello,\nKind regards,', ";
    const table = ");\nCREATE TABLE t (id INT);\nINSERT INTO m VALUES (1, ' word');";
    for (const rest of [`'${"word ".repeat(120)}'`, Array(250).fill("100").join(", ")]) {
      const { schema, errors } = parseDDL(start + rest + table);
      expect(errors).toEqual([]);
      expect(schema.entities.map(({ name }) => name)).toEqual(["t"]);
    }
  });

  it("does not hide the tables before a long string", () => {
    const { schema, errors } = parseDDL(`CREATE TABLE a (s TEXT DEFAULT 'oops, b INT);\nCREATE TABLE t (id INT);\nINSERT INTO m VALUES (1, '${" word".repeat(120)}');`);
    expect(errors.map(({ line }) => line)).toEqual([1]);
    expect(schema.entities.map(({ name }) => name)).toContain("t");
  });

  it("does not take longer than the length of the text", () => {
    const start = performance.now();
    const n = 200_000;
    expect(tokenize(`SELECT ${"\\'a\\' ".repeat(n / 12)}x' '\n${"b ".repeat(n / 4)}`).length).toBeGreaterThan(0);
    expect(tokenize(`'\\'\n${"\\'\n".repeat(n / 6)}`).length).toBeGreaterThan(0);
    expect(tokenize(`'a\n${"(\\'".repeat(n / 6)}('${"b".repeat(n / 2)}`).length).toBeGreaterThan(0);
    expect(tokenize(`SELECT ${"--\\'\\\n,' (' \\'".repeat(n / 14)} '--*/''`).length).toBeGreaterThan(0);
    for (const line of ["'a\nb", "'\\'a\n", "'a\\\nb'c", "\\\\\n'a", "'E'\n", "COMMENT 'x\n\\'y", "a TEXT DEFAULT 'x\\'\n,"]) {
      expect(tokenize(line.repeat(100_000 / line.length)).length).toBeGreaterThan(0);
    }
    expect(performance.now() - start).toBeLessThan(2_000);
  });
});
